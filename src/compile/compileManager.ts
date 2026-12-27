import * as vscode from 'vscode';
import { RemoteFileSystemProvider, VirtualFileSystem, parseUri } from '../core/remoteFileSystemProvider';
import { ROOT_NAME, ELEGANT_NAME, OUTPUT_FOLDER_NAME } from '../consts';
import { PdfDocument } from '../core/pdfViewEditorProvider';
import { LatexParser, ErrorSchema } from './compileLogParser';
import { EventBus } from '../utils/eventBus';
import { LocalReplicaSCMProvider } from '../scm/localReplicaSCM';
import { SyncCodeResponseSchema } from '../api/base';
import {
    LatestRequestGate,
    normalizeSynctexResultPath,
    SynctexSourceLocation,
    toSynctexSourceLocation,
} from './synctex';
import { resolveCompileRootDocId } from './compileTarget';
import { CompileRunGate, requireSavedCompileInputs, SingleFlightGate } from './compileRun';
import {
    CompileOutcome,
    CompileRequestKind,
    CompileStatus,
    CompileTrigger,
    compileRequestKindForTrigger,
    hasDirtyCompileSource,
} from './compileResult';
import { projectConnectionKey } from '../core/projectUri';

// map string level to severity
const severityMap: Record<string, vscode.DiagnosticSeverity> = {
    error: vscode.DiagnosticSeverity.Error,
    warning: vscode.DiagnosticSeverity.Warning,
    information: vscode.DiagnosticSeverity.Information,
};

type PdfViewRecord = {
    doc: PdfDocument,
    webviewPanel: vscode.WebviewPanel,
    ready: boolean,
    syncableGeneration?: number,
    reloadRequested?: boolean,
};

const pdfViewRecord: {
    [key: string]: {
        [key: string]: PdfViewRecord,
    }
} = {};
const unsyncablePdfProjects = new Set<string>();

type PendingPdfSync = {
    result: SyncCodeResponseSchema,
    requestGeneration: number,
    expectedRecord: PdfViewRecord,
    pdfGeneration: number,
    isStillApplicable?: () => boolean,
};

const pendingPdfSync: {[key: string]: PendingPdfSync} = {};
const pendingSourceSync: {
    [key: string]: {
        source: ManualSourceSync,
        requestGeneration: number,
    } | undefined,
} = {};
const sourceSyncRequests = new LatestRequestGate();
const pdfRefreshRequests = new LatestRequestGate();
const compiledPdfBuildRequests = new LatestRequestGate();

function pdfRecordKey(identifier: string, filePath: string): string {
    return `${identifier}\n${filePath}`;
}

function commandResourceUri(value: unknown): vscode.Uri | undefined {
    if (!value || typeof value !== 'object') { return undefined; }
    const uri = value as Partial<vscode.Uri>;
    return typeof uri.scheme === 'string' && typeof uri.authority === 'string'
        && typeof uri.path === 'string' && typeof uri.query === 'string'
        && typeof uri.with === 'function' ? uri as vscode.Uri : undefined;
}

function isPdfGenerationSyncable(record: PdfViewRecord, generation: number | undefined): boolean {
    return Boolean(
        Number.isSafeInteger(generation) &&
        (generation as number) > 0 &&
        record.doc.generation === generation &&
        record.syncableGeneration === generation
    );
}

type PendingSourceSync = SynctexSourceLocation & {
    projectUri: vscode.Uri,
    identifier: string,
};

type ManualSourceSync = PendingSourceSync & {
    sourceDocument: vscode.TextDocument,
    sourceUri: vscode.Uri,
    sourceDocumentVersion: number,
};

type CapturedCompileSourceSync = PendingSourceSync & {
    automaticCompileSource: true,
    sourceDocument: vscode.TextDocument,
    sourceUri: vscode.Uri,
    sourceDocumentVersion: number,
    selectionLine: number,
    selectionCharacter: number,
    sourceDocuments: ReadonlyArray<{
        document: vscode.TextDocument,
        version: number,
    }>,
};

type PdfCompileTransition = {
    buildGeneration: number,
    autoSourceGeneration: number,
    priorBuildUnverified: boolean,
    previousRecord?: PdfViewRecord,
    previousSyncableGeneration?: number,
    buildMayHaveChanged: boolean,
    outputIdentityMutationMayHaveStarted: boolean,
    outputIdentityVfs?: VirtualFileSystem,
    outputIdentityGeneration?: number,
    targetChanged?: boolean,
};

type PendingCompiledPdfRefresh = {
    buildGeneration: number,
    capturedSourcePromise?: Promise<CapturedCompileSourceSync | undefined>,
    autoSourceGeneration?: number,
    refreshGeneration?: number,
    refreshRecord?: PdfViewRecord,
    refreshPromise?: Promise<void>,
};

const pendingCompiledPdfRefresh: {
    [identifier: string]: PendingCompiledPdfRefresh | undefined,
} = {};

type SourceSyncDeliveryGuard = {
    requestGeneration?: number,
    expectedRecord?: PdfViewRecord,
    expectedPdfGeneration?: number,
    isStillApplicable?: () => boolean,
};

type PdfNavigationRequest = {
    pdfGeneration: number,
    uri: vscode.Uri,
    webviewPanel: vscode.WebviewPanel,
};

class CompileDiagnosticProvider {
    private diagnosticCollection = vscode.languages.createDiagnosticCollection(`${ROOT_NAME}.compile`);
    constructor(private readonly vfsm: RemoteFileSystemProvider) {};

    private async getRange(log: ErrorSchema, path: string, vfs: any) {
        let textDoc: vscode.TextDocument;
        try {
            textDoc = (await vscode.workspace.openTextDocument(vfs.pathToUri(path)));
        }
        catch (error) {
            return null;
        }
        if (log.line !== null) {
            const _range = new vscode.Range(
                new vscode.Position(log.line - 1, 0),
                new vscode.Position(log.line, 0),
            );
            const lineContent = textDoc.getText(_range);
            const lineMatch = lineContent.match(/^\s*(.*?)\s*$/)?.[1] || '';
            const lineStart = lineContent.indexOf(lineMatch);
            const lineEnd = lineStart + lineMatch.length;
            return new vscode.Range(
                new vscode.Position(log.line - 1, lineStart),
                new vscode.Position(log.line - 1, lineEnd),
            );
        }
        else {
            return new vscode.Range(
                new vscode.Position(0, 0),
                new vscode.Position(1, 0),
            );
        }
    }
    private validatePath(path: string) {
        const outputRegex = new RegExp(/\.\/(output.(aux|bbl|toc|lof|lot|bbl|bst|ttt|fff))\b/);
        const match = outputRegex.exec(path);
        if (match) {
            return path.replace(match[0], `${OUTPUT_FOLDER_NAME}/${match[1]}`);
        }
        return path;
    }

    private async updateDiagnostics(uri: vscode.Uri, isCurrent: () => boolean = () => true) {
        const vfs = await this.vfsm.prefetch(uri);
        if (!isCurrent()) { return false; }
        const logPath = `${OUTPUT_FOLDER_NAME}/output.log`;
        const _uri = vfs.pathToUri(logPath);
        let content ='';
        content = new TextDecoder().decode(await vfs.openFile(_uri));
        if (!isCurrent()) { return false; }
        const logs = new LatexParser(content).parse();
        if (logs === undefined) {
            if (isCurrent()) {
                this.diagnosticCollection.clear();
            }
            return content === ''? true :false;
        }
        let hasError = false;
        const diagnosticsRecorder: { [key: string]: vscode.Diagnostic[] } = {};
        for (const log of logs.all) {
            if (!log.file.startsWith('./')) { continue; }
            const path = this.validatePath(log.file);
            const range = await this.getRange(log, path, vfs);
            if (!isCurrent()) { return false; }
            if (range === null) {
                continue;
            }
            if (!diagnosticsRecorder[path]) {
                diagnosticsRecorder[path] = [];
            }
            const diagnostic = new vscode.Diagnostic(range, log.message, severityMap[log.level]);
            diagnostic.source = vscode.l10n.t('Compile Checker');
            diagnosticsRecorder[path].push(diagnostic);

            if (log.level === 'error') {
                hasError = true;
            }
        }
        if (!isCurrent()) { return false; }
        this.diagnosticCollection.clear();
        for (const file in diagnosticsRecorder) {
            const diagnostics = diagnosticsRecorder[file];
            const _uri = vfs.pathToUri(file);
            this.diagnosticCollection.set(_uri, diagnostics);
        }
        return hasError;
    }

    clearDiagnostics(isCurrent: () => boolean = () => true) {
        if (isCurrent()) {
            this.diagnosticCollection.clear();
        }
    }

    get triggers() {
        return [
            this.diagnosticCollection,
            vscode.commands.registerCommand(`${ROOT_NAME}.compileManager.compileErrorCheck`, async (uri, isCurrent?) => {
                return await this.updateDiagnostics(uri, isCurrent);
            }),
        ];
    }
}

export class CompileManager {
    readonly status: vscode.StatusBarItem;
    private readonly compileRunGate = new CompileRunGate();
    private diagnosticProvider: CompileDiagnosticProvider;
    private diagnosticsRevision = 0;
    private readonly pdfWillOpenTrigger: vscode.Disposable;
    private readonly pdfViewerReadyTrigger: vscode.Disposable;
    private readonly pdfViewDisposedTrigger: vscode.Disposable;
    private readonly sourceDocumentChangedTrigger: vscode.Disposable;
    private readonly sourceDocumentClosedTrigger: vscode.Disposable;
    private readonly sourceEditorChangedTrigger: vscode.Disposable;
    private lastSourceEditor?: vscode.TextEditor;
    private compileAsDraft: boolean = false;
    private compileStopOnFirstError: boolean = false;
    private activeCompileUri?: vscode.Uri;
    private activeCompileVfs?: VirtualFileSystem;
    private activeServerCompile = false;
    private stoppingCompile = false;
    private readonly stopGate = new SingleFlightGate();
    private pendingCompileForce?: boolean;
    private pendingCompileRequestKind?: CompileRequestKind;
    private pendingCompileTrigger?: CompileTrigger;
    private pendingCompileUri?: vscode.Uri;
    private pendingCompileSourcePromise?: Promise<CapturedCompileSourceSync | undefined>;
    private activePdfTransition?: {
        identifier: string,
        transition: PdfCompileTransition,
    };
    private suppressCompileOnSave = 0;
    private readonly savingInputs = new Set<vscode.TextDocument>();
    private readonly rootSelectionRequests = new LatestRequestGate();
    private readonly previewRoots = new Map<string, {uri: vscode.Uri, rootDocId: string}>();
    private readonly compiledRoots = new Map<string, string | undefined>();
    private readonly automaticPreviewAttempts = new Set<string>();

    constructor(
        private vfsm: RemoteFileSystemProvider,
    ) {
        this.vfsm = vfsm;
        this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, -1);
        this.status.command = `${ROOT_NAME}.compilerManager.settings`;
        this.diagnosticProvider = new CompileDiagnosticProvider(vfsm);
        this.lastSourceEditor = vscode.window.activeTextEditor;
        this.sourceEditorChangedTrigger = vscode.window.onDidChangeActiveTextEditor(editor => {
            // Clicking a webview clears activeTextEditor. Keep the last source
            // editor, but only use it while still visible in the same project.
            if (editor && /\.(tex|ltx|ctx)$/i.test(editor.document.uri.path)) {
                this.lastSourceEditor = editor;
                void this.followActiveRoot(editor).catch(error => {
                    console.warn('Unable to select the Overleaf preview main document.', error);
                    this.reportPreviewProblem(editor.document.uri,
                        'Unable to inspect the main document. Retry View Compiled PDF when the connection is available.');
                });
            }
        });
        this.sourceDocumentChangedTrigger = vscode.workspace.onDidChangeTextDocument(event => {
            this.invalidatePendingSourceForDocument(event.document);
        });
        this.sourceDocumentClosedTrigger = vscode.workspace.onDidCloseTextDocument(document => {
            this.invalidatePendingSourceForDocument(document);
        });
        // listen pdf open event
        this.pdfWillOpenTrigger = EventBus.on('pdfWillOpenEvent', ({uri, doc, webviewPanel}) => {
            const {identifier,pathParts} = parseUri(uri);
            const filePath = pathParts.join('/');
            const recordKey = pdfRecordKey(identifier, filePath);
            const previousRecord = pdfViewRecord[identifier]?.[filePath];
            if (previousRecord && previousRecord.webviewPanel !== webviewPanel) {
                previousRecord.syncableGeneration = undefined;
                previousRecord.doc.invalidateRefresh();
                const pendingRefresh = pendingCompiledPdfRefresh[identifier];
                if (pendingRefresh?.refreshRecord === previousRecord) {
                    pendingRefresh.capturedSourcePromise = undefined;
                    pendingRefresh.autoSourceGeneration = undefined;
                    pendingRefresh.refreshGeneration = undefined;
                    pendingRefresh.refreshRecord = undefined;
                }
                delete pendingPdfSync[recordKey];
                delete pendingSourceSync[recordKey];
                sourceSyncRequests.invalidate(recordKey);
                pdfRefreshRequests.invalidate(recordKey);
            }
            const initialGeneration = doc.generation;
            const syncableGeneration = !unsyncablePdfProjects.has(identifier) &&
                Number.isSafeInteger(initialGeneration) && initialGeneration > 0 ?
                initialGeneration : undefined;
            const record = {doc, webviewPanel, ready: false, syncableGeneration};
            if (pdfViewRecord[identifier]) {
                pdfViewRecord[identifier][filePath] = record;
            } else {
                pdfViewRecord[identifier] = {[filePath]:record};
            }
            const pendingRefresh = pendingCompiledPdfRefresh[identifier];
            if (
                filePath === `${OUTPUT_FOLDER_NAME}/output.pdf` &&
                pendingRefresh &&
                compiledPdfBuildRequests.isCurrent(identifier, pendingRefresh.buildGeneration)
            ) {
                this.startCompiledPdfRefresh(identifier, record, pendingRefresh);
            }
            const pendingSource = pendingSourceSync[recordKey];
            if (
                pendingSource &&
                sourceSyncRequests.isCurrent(recordKey, pendingSource.requestGeneration) &&
                isPdfGenerationSyncable(record, record.doc.generation)
            ) {
                delete pendingSourceSync[recordKey];
                void this.requestSourceSync(pendingSource.source, {
                    requestGeneration: pendingSource.requestGeneration,
                    expectedRecord: record,
                    expectedPdfGeneration: record.doc.generation,
                }).catch(error => {
                    console.warn('Unable to forward-sync the opened Overleaf PDF.', error);
                });
            }
        });
        this.pdfViewerReadyTrigger = EventBus.on('pdfViewerReadyEvent', ({uri, webviewPanel}) => {
            const {identifier, pathParts} = parseUri(uri);
            const filePath = pathParts.join('/');
            const record = pdfViewRecord[identifier]?.[filePath];
            if (!record || record.webviewPanel !== webviewPanel) { return; }
            record.ready = true;
            const pendingKey = pdfRecordKey(identifier, filePath);
            const pending = pendingPdfSync[pendingKey];
            if (pending) {
                delete pendingPdfSync[pendingKey];
                if (
                    sourceSyncRequests.isCurrent(pendingKey, pending.requestGeneration) &&
                    pending.expectedRecord === record &&
                    isPdfGenerationSyncable(record, pending.pdfGeneration) &&
                    (!pending.isStillApplicable || pending.isStillApplicable())
                ) {
                    void record.webviewPanel.webview.postMessage({
                        type: 'syncCode',
                        content: pending.result,
                        pdfGeneration: pending.pdfGeneration,
                    });
                }
            }
        });
        this.pdfViewDisposedTrigger = EventBus.on('pdfViewDisposedEvent', ({uri, webviewPanel}) => {
            const {identifier, pathParts} = parseUri(uri);
            const filePath = pathParts.join('/');
            const record = pdfViewRecord[identifier]?.[filePath];
            if (!record || record.webviewPanel !== webviewPanel) { return; }
            record.syncableGeneration = undefined;
            record.doc.invalidateRefresh();
            const pendingRefresh = pendingCompiledPdfRefresh[identifier];
            if (pendingRefresh?.refreshRecord === record) {
                pendingRefresh.capturedSourcePromise = undefined;
                pendingRefresh.autoSourceGeneration = undefined;
                pendingRefresh.refreshGeneration = undefined;
                pendingRefresh.refreshRecord = undefined;
            }
            delete pdfViewRecord[identifier][filePath];
            const recordKey = pdfRecordKey(identifier, filePath);
            delete pendingPdfSync[recordKey];
            delete pendingSourceSync[recordKey];
            sourceSyncRequests.invalidate(recordKey);
            pdfRefreshRequests.invalidate(recordKey);
            if (Object.keys(pdfViewRecord[identifier]).length === 0) {
                delete pdfViewRecord[identifier];
            }
        });
    }

    public get inCompiling() {
        return this.compileRunGate.active;
    }

    private reportPreviewProblem(uri: vscode.Uri, message: string) {
        if (uri.scheme !== ROOT_NAME) { return; }
        const identifier = parseUri(uri).identifier;
        pdfViewRecord[identifier]?.[`${OUTPUT_FOLDER_NAME}/output.pdf`]?.doc.reportLoadFailure();
        void vscode.window.showWarningMessage(vscode.l10n.t(message));
    }

    private inspectRoot(vfs: VirtualFileSystem, uri: vscode.Uri, strict = false) {
        return resolveCompileRootDocId(uri.path,
            () => vfs._resolveUri(uri), () => vfs.openFile(uri), error => {
                if (strict) { throw error; }
                console.warn(`Unable to inspect compile target '${uri.toString()}'; compiling the configured main document.`, error);
            });
    }

    private async followActiveRoot(editor: vscode.TextEditor) {
        const uri = editor.document.uri;
        if (uri.scheme !== ROOT_NAME) { return; }
        const identifier = parseUri(uri).identifier;
        const selection = this.rootSelectionRequests.begin(identifier);
        // Only an existing side preview needs to follow editor navigation.
        const record = pdfViewRecord[identifier]?.[`${OUTPUT_FOLDER_NAME}/output.pdf`];
        if (!record) { return; }
        let rootDocId: string | undefined;
        try {
            const vfs = await this.vfsm.prefetch(uri);
            rootDocId = await this.inspectRoot(vfs, uri, true);
        } catch (error) {
            if (!this.rootSelectionRequests.isCurrent(identifier, selection)
                || vscode.window.activeTextEditor !== editor) { return; }
            throw error;
        }
        if (!rootDocId || !this.rootSelectionRequests.isCurrent(identifier, selection)
            || vscode.window.activeTextEditor !== editor
            || pdfViewRecord[identifier]?.[`${OUTPUT_FOLDER_NAME}/output.pdf`] !== record) { return; }
        if (this.previewRoots.get(identifier)?.rootDocId === rootDocId) { return; }
        this.previewRoots.set(identifier, {uri, rootDocId});
        // Fence both VFS publication and downloads as soon as the target changes,
        // before waiting for the old server request to vacate the compile slot.
        if (this.inCompiling && (!this.activeCompileUri
            || parseUri(this.activeCompileUri).identifier === identifier)) {
            this.compileRunGate.cancel();
        }
        this.invalidateCompiledPdf(identifier);
        await this.compile(true, 'active-root', uri);
    }

    private async previewTarget(vfs: VirtualFileSystem, uri: vscode.Uri, isCurrent: () => boolean) {
        const identifier = parseUri(uri).identifier;
        const selected = this.previewRoots.get(identifier);
        const sourceUri = this.compileSourceEditor(identifier, this.lastSourceEditor?.document)?.document.uri ?? selected?.uri ?? uri;
        const rootDocId = await this.inspectRoot(vfs, sourceUri, true);
        if (rootDocId && isCurrent()) { this.previewRoots.set(identifier, {uri: sourceUri, rootDocId}); }
        return rootDocId ? {uri: sourceUri, rootDocId} : selected ?? {uri: sourceUri, rootDocId};
    }

    private allowAutomaticPreviewCompile(uri: vscode.Uri, rootDocId: string | undefined): boolean {
        if (this.hasDirtyProjectDocument(uri)) {
            this.reportPreviewProblem(uri,
                'No verified PDF is available. Save or resolve the unsaved project drafts, then compile the project.');
            return false;
        }
        const key = JSON.stringify([parseUri(uri).identifier, rootDocId]);
        if (this.automaticPreviewAttempts.has(key)) { return false; }
        this.automaticPreviewAttempts.add(key);
        return true;
    }

    static async check(uri?: vscode.Uri) {
        // check if supported vfs
        uri = uri || vscode.window.activeTextEditor?.document.uri;
        uri = uri || vscode.workspace.workspaceFolders?.[0].uri;
        if (uri?.scheme === ROOT_NAME) {
            return uri;
        }
        // check if supported local replica
        const localSetting = await LocalReplicaSCMProvider.readSettings();
        if (localSetting?.uri && localSetting?.enableCompileNPreview===true) {
            return vscode.Uri.parse(localSetting.uri);
        }
        // otherwise return undefined
        return undefined;
    }

    async update(
        status: CompileStatus|'compiling'|'idle'|'alert'|'unsaved',
        projectUri?: vscode.Uri,
        isCurrent: () => boolean = () => true,
    ) {
        const uri = projectUri ?? await CompileManager.check();
        if (uri) {
            const vfs = await this.vfsm.prefetch(uri);
            if (!isCurrent()) { return uri; }
            const selectedRoot = this.previewRoots.get(parseUri(uri).identifier);
            const rootDocName = selectedRoot ? parseUri(selectedRoot.uri).pathParts.join('/') : vfs.getRootDocName().slice(1);
            const compilerName = vfs.getCompiler()?.name || '';
            this.status.tooltip = new vscode.MarkdownString();
            switch (status) {
                case 'unsaved':
                    this.status.text = `$(warning) ${vscode.l10n.t('Unsaved changes')}`;
                    this.status.tooltip.appendMarkdown(vscode.l10n.t(
                        'Compilation paused. Save the pending project changes and resolve any conflicts. The preview shows the previous build.',
                    ));
                    this.status.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
                    break;
                case 'idle':
                    this.status.text = `${compilerName}`;
                    this.status.tooltip.appendMarkdown(`\`${rootDocName}\``);
                    this.status.backgroundColor = undefined;
                    break;
                case 'success':
                    this.status.text = `${compilerName}`;
                    this.status.tooltip.appendMarkdown(`\`${rootDocName}\` **${vscode.l10n.t('Compile Success')}**`);
                    this.status.backgroundColor = undefined;
                    break;
                case 'compiling':
                    this.status.text = `${compilerName} $(sync~spin)`;
                    this.status.tooltip.appendMarkdown(`\`${rootDocName}\` **${vscode.l10n.t('Compiling')}**`);
                    this.status.backgroundColor = undefined;
                    break;
                case 'stopped-on-first-error':
                    this.status.text = `${compilerName} $(error)`;
                    this.status.tooltip.appendMarkdown(`\`${rootDocName}\` **${vscode.l10n.t('Compilation stopped on the first error')}**`);
                    this.status.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
                    break;
                case 'timedout':
                    this.status.text = `${compilerName} $(clock)`;
                    this.status.tooltip.appendMarkdown(`\`${rootDocName}\` **${vscode.l10n.t('Compilation timed out')}**`);
                    this.status.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
                    break;
                case 'rate-limited':
                    this.status.text = `${compilerName} $(watch)`;
                    this.status.tooltip.appendMarkdown(`\`${rootDocName}\` **${vscode.l10n.t('Compilation is temporarily rate limited')}**`);
                    this.status.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
                    break;
                case 'autocompile-backoff':
                case 'autocompile-disabled':
                    this.status.text = `${compilerName} $(debug-pause)`;
                    this.status.tooltip.appendMarkdown(`\`${rootDocName}\` **${vscode.l10n.t('Automatic compilation is temporarily paused')}**`);
                    this.status.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
                    break;
                case 'validation-problems':
                case 'validation-fail':
                    this.status.text = `${compilerName} $(warning)`;
                    this.status.tooltip.appendMarkdown(`\`${rootDocName}\` **${vscode.l10n.t('Compilation settings or main document are invalid')}**`);
                    this.status.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
                    break;
                case 'compile-in-progress':
                    this.status.text = `${compilerName} $(sync~spin)`;
                    this.status.tooltip.appendMarkdown(`\`${rootDocName}\` **${vscode.l10n.t('Another compilation is already in progress')}**`);
                    this.status.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
                    break;
                case 'unavailable':
                case 'clsi-maintenance':
                case 'clsi-unavailable':
                    this.status.text = `${compilerName} $(cloud-offline)`;
                    this.status.tooltip.appendMarkdown(`\`${rootDocName}\` **${vscode.l10n.t('The compilation service is temporarily unavailable')}**`);
                    this.status.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
                    break;
                case 'project-too-large':
                    this.status.text = `${compilerName} $(files)`;
                    this.status.tooltip.appendMarkdown(`\`${rootDocName}\` **${vscode.l10n.t('The project is too large to compile')}**`);
                    this.status.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
                    break;
                case 'too-recently-compiled':
                    this.status.text = `${compilerName} $(watch)`;
                    this.status.tooltip.appendMarkdown(`\`${rootDocName}\` **${vscode.l10n.t('The project was compiled too recently; please retry shortly')}**`);
                    this.status.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
                    break;
                case 'conflict':
                case 'missing-updates':
                    this.status.text = `${compilerName} $(warning)`;
                    this.status.tooltip.appendMarkdown(`\`${rootDocName}\` **${vscode.l10n.t('The server has not received all document changes')}**`);
                    this.status.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
                    break;
                case 'terminated':
                    this.status.text = `${compilerName} $(circle-slash)`;
                    this.status.tooltip.appendMarkdown(`\`${rootDocName}\` **${vscode.l10n.t('Compilation was stopped')}**`);
                    this.status.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
                    break;
                case 'failure':
                case 'error':
                case 'exited':
                    this.status.text = `${compilerName} $(x)`;
                    this.status.tooltip.appendMarkdown(`\`${rootDocName}\` **${vscode.l10n.t('Compile Failed')}**`);
                    this.status.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
                    break;
                case 'validation-pass':
                    this.status.text = `${compilerName}`;
                    this.status.tooltip.appendMarkdown(`\`${rootDocName}\` **${vscode.l10n.t('Compile Success')}**`);
                    this.status.backgroundColor = undefined;
                    break;
                case 'alert':
                    this.status.text = `$(alert)`;
                    this.status.tooltip.appendMarkdown(`\`${rootDocName}\` **${vscode.l10n.t('Not Connected')}**`);
                    this.status.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
                    break;
            }
            this.status.tooltip.appendMarkdown(`\n\n*${vscode.l10n.t('Click to manage compile settings.')}*`);
            this.status.show();
        } else {
            this.status.hide();
        }
        return uri;
    }

    private async commitCompileOutcome(
        outcome: CompileOutcome,
        compileUri: vscode.Uri,
        isCurrent: () => boolean,
        pdfTransition: PdfCompileTransition,
        capturedSourcePromise?: Promise<CapturedCompileSourceSync | undefined>,
    ) {
        if (outcome.successful) {
            // The VFS installs a successful build identity before this commit
            // path runs. From here on, the pre-compile PDF cannot be restored
            // as SyncTeX-compatible even if a later diagnostic read fails.
            pdfTransition.buildMayHaveChanged = true;
            // The output identity is already committed. Fetch the PDF immediately,
            // in parallel with the log and any source lookups for diagnostics.
            this.scheduleCompiledPdfRefresh(
                parseUri(compileUri).identifier,
                pdfTransition.buildGeneration,
                pdfTransition.autoSourceGeneration,
                capturedSourcePromise,
            );
        } else {
            this.restorePdfSyncability(parseUri(compileUri).identifier, pdfTransition);
        }
        await this.update(outcome.successful ? 'success' : outcome.status, compileUri, isCurrent);
        if (!isCurrent()) { return; }
        if (outcome.validationProblems) {
            console.warn('Overleaf compile validation problems.', outcome.validationProblems);
        }
        if (!outcome.outputsUpdated) { return; }
        if (!outcome.hasLog) {
            this.diagnosticProvider.clearDiagnostics(isCurrent);
            return;
        }

        // Parsing output.log may involve network reads for many source files.
        // It must not hold the compile gate. A newer run (even one with no
        // outputs), stop or disposal revokes the right to publish these results.
        const revision = this.diagnosticsRevision;
        const currentDiagnostics = () => this.diagnosticsRevision === revision;
        void this.publishDiagnostics(compileUri, outcome.successful, currentDiagnostics).catch(error => {
            if (currentDiagnostics()) {
                this.diagnosticProvider.clearDiagnostics(currentDiagnostics);
                console.warn('Unable to load Overleaf compile diagnostics.', error);
            }
        });
    }

    private async publishDiagnostics(uri: vscode.Uri, successful: boolean, isCurrent: () => boolean) {
        const hasErrors = await vscode.commands.executeCommand<boolean>(
            `${ROOT_NAME}.compileManager.compileErrorCheck`, uri, isCurrent,
        );
        if (successful && hasErrors && isCurrent()) {
            await this.update('failure', uri, isCurrent);
        }
    }

    private scheduleCompiledPdfRefresh(
        identifier: string,
        buildGeneration: number,
        autoSourceGeneration: number,
        capturedSourcePromise: Promise<CapturedCompileSourceSync | undefined> | undefined,
    ) {
        if (!compiledPdfBuildRequests.isCurrent(identifier, buildGeneration)) { return; }
        const pdfPath = `${OUTPUT_FOLDER_NAME}/output.pdf`;
        const record = pdfViewRecord[identifier]?.[pdfPath];
        const pendingRefresh: PendingCompiledPdfRefresh = {
            buildGeneration,
            // Only a viewer which was already registered when the compile
            // committed receives the automatic cursor jump. A viewer whose
            // earlier open read is still pending must first reload this build.
            capturedSourcePromise: record ? capturedSourcePromise : undefined,
            autoSourceGeneration: record && capturedSourcePromise ? autoSourceGeneration : undefined,
        };
        pendingCompiledPdfRefresh[identifier] = pendingRefresh;
        if (!record) { return; }

        this.startCompiledPdfRefresh(identifier, record, pendingRefresh);
    }

    private startCompiledPdfRefresh(
        identifier: string,
        record: PdfViewRecord,
        pendingRefresh: PendingCompiledPdfRefresh,
    ) {
        if (
            pendingCompiledPdfRefresh[identifier] !== pendingRefresh ||
            !compiledPdfBuildRequests.isCurrent(identifier, pendingRefresh.buildGeneration)
        ) { return; }
        if (pendingRefresh.refreshRecord === record && pendingRefresh.refreshPromise) {
            return pendingRefresh.refreshPromise;
        }
        record.reloadRequested = false;
        pendingRefresh.refreshRecord = record;
        const pdfPath = `${OUTPUT_FOLDER_NAME}/output.pdf`;
        const recordKey = pdfRecordKey(identifier, pdfPath);
        const refreshGeneration = pdfRefreshRequests.begin(recordKey);
        pendingRefresh.refreshGeneration = refreshGeneration;
        const refreshing = this.refreshCompiledPdf(
            identifier,
            record,
            refreshGeneration,
            pendingRefresh,
        ).catch(error => {
            // PDF navigation is auxiliary to compilation. Keep the previous
            // visible PDF unsyncable, but do not turn a successful build into
            // a compile failure.
            console.warn('Unable to refresh the compiled Overleaf PDF.', error);
        }).finally(() => {
            if (
                pendingCompiledPdfRefresh[identifier] === pendingRefresh &&
                pendingRefresh.refreshRecord === record &&
                pendingRefresh.refreshGeneration === refreshGeneration
            ) {
                delete pendingSourceSync[recordKey];
                pendingRefresh.refreshGeneration = undefined;
                pendingRefresh.refreshPromise = undefined;
            }
        });
        pendingRefresh.refreshPromise = refreshing;
        return refreshing;
    }

    private async refreshCompiledPdf(
        identifier: string,
        record: PdfViewRecord,
        refreshGeneration: number,
        pendingRefresh: PendingCompiledPdfRefresh,
    ) {
        const pdfPath = `${OUTPUT_FOLDER_NAME}/output.pdf`;
        const recordKey = pdfRecordKey(identifier, pdfPath);
        const refreshedPdf = await record.doc.refresh(true);
        // PdfDocument deliberately retains the previous visible PDF when the
        // replacement cannot be downloaded. Never apply the new build's
        // SyncTeX coordinates to that older document.
        if (refreshedPdf.byteLength === 0) { return; }
        const pdfGeneration = record.doc.generation;

        if (
            pendingCompiledPdfRefresh[identifier] !== pendingRefresh ||
            !compiledPdfBuildRequests.isCurrent(identifier, pendingRefresh.buildGeneration) ||
            !pdfRefreshRequests.isCurrent(recordKey, refreshGeneration) ||
            pdfViewRecord[identifier]?.[pdfPath] !== record ||
            !Number.isSafeInteger(pdfGeneration) ||
            pdfGeneration <= 0
        ) { return; }

        delete pendingCompiledPdfRefresh[identifier];
        record.syncableGeneration = pdfGeneration;
        unsyncablePdfProjects.delete(identifier);

        // A manual request made after the compile began is newer than the
        // captured compile cursor and takes precedence when the PDF becomes
        // usable.
        if (this.resumePendingSourceSync(identifier, record, pdfGeneration)) { return; }

        const capturedSourcePromise = pendingRefresh.capturedSourcePromise;
        const requestGeneration = pendingRefresh.autoSourceGeneration;
        if (
            !capturedSourcePromise ||
            requestGeneration === undefined ||
            !sourceSyncRequests.isCurrent(recordKey, requestGeneration)
        ) { return; }

        // Source resolution is optional navigation work and must not extend the
        // compile run. The generation, record and editor witnesses below keep
        // the detached request bound to this exact PDF refresh.
        void capturedSourcePromise.then(async capturedSource => {
            if (!capturedSource || capturedSource.identifier !== identifier) { return; }
            const isCurrent = () => pdfViewRecord[identifier]?.[pdfPath] === record
                && isPdfGenerationSyncable(record, pdfGeneration)
                && compiledPdfBuildRequests.isCurrent(identifier, pendingRefresh.buildGeneration)
                && pdfRefreshRequests.isCurrent(recordKey, refreshGeneration)
                && sourceSyncRequests.isCurrent(recordKey, requestGeneration);
            // Choose the current viewport, not the cursor captured before the
            // build. One follow-up handles navigation during the SyncTeX read;
            // never poll continuously or supersede a newer manual request.
            for (let attempt = 0; attempt < 2 && isCurrent(); attempt += 1) {
                const source = await this.refreshCompileSourceSync(capturedSource);
                if (!source || !isCurrent()) { return; }
                await this.requestSourceSync(source, {
                    requestGeneration,
                    expectedRecord: record,
                    expectedPdfGeneration: pdfGeneration,
                    isStillApplicable: () => this.isCapturedCompileSourceStillApplicable(source),
                });
                if (this.isCapturedCompileSourceStillApplicable(source)) { return; }
            }
        }).catch(error => {
            // SyncTeX is an optional navigation aid. A missing map or transient
            // proxy failure must not turn a successful compile into a failure.
            console.warn('Unable to forward-sync the compiled Overleaf PDF.', error);
        });
    }

    private invalidateCompiledPdf(identifier: string): PdfCompileTransition {
        const pdfPath = `${OUTPUT_FOLDER_NAME}/output.pdf`;
        const recordKey = pdfRecordKey(identifier, pdfPath);
        const record = pdfViewRecord[identifier]?.[pdfPath];
        const generation = record?.doc.generation;
        const transition: PdfCompileTransition = {
            buildGeneration: compiledPdfBuildRequests.begin(identifier),
            autoSourceGeneration: sourceSyncRequests.begin(recordKey),
            priorBuildUnverified: unsyncablePdfProjects.has(identifier),
            previousRecord: record,
            previousSyncableGeneration: record && isPdfGenerationSyncable(record, generation) ?
                generation : undefined,
            buildMayHaveChanged: false,
            outputIdentityMutationMayHaveStarted: false,
        };
        unsyncablePdfProjects.add(identifier);
        if (record) {
            record.syncableGeneration = undefined;
            record.doc.invalidateRefresh();
        }
        delete pendingPdfSync[recordKey];
        delete pendingSourceSync[recordKey];
        delete pendingCompiledPdfRefresh[identifier];
        pdfRefreshRequests.invalidate(recordKey);
        return transition;
    }

    private captureOutputIdentityWitness(
        transition: PdfCompileTransition,
        vfs: VirtualFileSystem,
    ) {
        transition.outputIdentityMutationMayHaveStarted = true;
        const generation = vfs.outputIdentityGeneration;
        if (!Number.isSafeInteger(generation) || generation < 0) { return; }
        transition.outputIdentityVfs = vfs;
        transition.outputIdentityGeneration = generation;
    }

    private isOutputIdentityUnchanged(transition: PdfCompileTransition): boolean {
        if (!transition.outputIdentityMutationMayHaveStarted) { return true; }
        return Boolean(
            transition.outputIdentityVfs &&
            transition.outputIdentityGeneration !== undefined &&
            transition.outputIdentityVfs.outputIdentityGeneration === transition.outputIdentityGeneration
        );
    }

    private restorePdfSyncability(identifier: string, transition: PdfCompileTransition) {
        if (!compiledPdfBuildRequests.isCurrent(identifier, transition.buildGeneration)) { return; }
        if (transition.targetChanged) { return; }
        if (
            transition.priorBuildUnverified ||
            transition.buildMayHaveChanged ||
            !this.isOutputIdentityUnchanged(transition)
        ) {
            // Never certify the visible PDF from a build whose identity is not
            // causally proven current. Re-read the current output instead; no
            // captured cursor survives this recovery path.
            this.scheduleCompiledPdfRefresh(
                identifier,
                transition.buildGeneration,
                transition.autoSourceGeneration,
                undefined,
            );
            return;
        }
        const pdfPath = `${OUTPUT_FOLDER_NAME}/output.pdf`;
        const record = pdfViewRecord[identifier]?.[pdfPath];
        if (!record) {
            unsyncablePdfProjects.delete(identifier);
            return;
        }

        let generation: number | undefined;
        if (record === transition.previousRecord) {
            if (record.doc.generation !== transition.previousSyncableGeneration) { return; }
            generation = transition.previousSyncableGeneration;
        } else {
            // This document completed its initial read during a run which is
            // now known not to have changed the VFS build identity.
            generation = record.doc.generation;
        }
        if (!Number.isSafeInteger(generation) || (generation as number) <= 0) { return; }
        record.syncableGeneration = generation;
        unsyncablePdfProjects.delete(identifier);
        this.resumePendingSourceSync(identifier, record, generation as number);
    }

    private resumePendingSourceSync(
        identifier: string,
        record: PdfViewRecord,
        pdfGeneration: number,
    ): boolean {
        const recordKey = pdfRecordKey(identifier, `${OUTPUT_FOLDER_NAME}/output.pdf`);
        const pendingSource = pendingSourceSync[recordKey];
        if (
            !pendingSource ||
            !sourceSyncRequests.isCurrent(recordKey, pendingSource.requestGeneration)
        ) { return false; }

        delete pendingSourceSync[recordKey];
        if (!this.isManualSourceStillApplicable(pendingSource.source)) {
            sourceSyncRequests.invalidate(recordKey);
            return true;
        }
        void this.requestSourceSync(pendingSource.source, {
            requestGeneration: pendingSource.requestGeneration,
            expectedRecord: record,
            expectedPdfGeneration: pdfGeneration,
            isStillApplicable: () => this.isManualSourceStillApplicable(pendingSource.source),
        }).catch(error => {
            console.warn('Unable to forward-sync the opened Overleaf PDF.', error);
        });
        return true;
    }

    private async saveForCompile(project: vscode.Uri, localReplica: boolean, isCurrent: () => boolean) {
        if (localReplica) {
            // Local replicas still rely on the host's workspace save participants.
            this.suppressCompileOnSave += 1;
            try {
                requireSavedCompileInputs(await vscode.workspace.saveAll());
            } finally {
                this.suppressCompileOnSave -= 1;
            }
            return;
        }
        const key = projectConnectionKey(project.authority, project.query);
        for (const document of vscode.workspace.textDocuments) {
            if (!isCurrent()) { return; }
            if (!document.isDirty || document.isClosed || this.projectKey(document.uri) !== key) { continue; }
            this.savingInputs.add(document);
            try {
                requireSavedCompileInputs(await document.save());
            } finally {
                this.savingInputs.delete(document);
            }
        }
        // A save participant or concurrent edit may leave a new dirty version.
        requireSavedCompileInputs(!this.hasDirtyProjectDocument(project));
    }

    private projectKey(uri: vscode.Uri) {
        if (uri.scheme !== ROOT_NAME) { return undefined; }
        try { return projectConnectionKey(uri.authority, uri.query); }
        catch { return undefined; }
    }

    private discardPendingSaveCoveredByCurrentRun(project: vscode.Uri) {
        if (this.pendingCompileForce === false && this.pendingCompileTrigger === 'save'
            && this.pendingCompileUri && this.projectKey(this.pendingCompileUri) === this.projectKey(project)) {
            this.pendingCompileForce = undefined;
            this.pendingCompileRequestKind = undefined;
            this.pendingCompileTrigger = undefined;
            this.pendingCompileUri = undefined;
            this.pendingCompileSourcePromise = undefined;
        }
    }

    private hasDirtyProjectDocument(projectUri: vscode.Uri) {
        const projectKey = projectConnectionKey(projectUri.authority, projectUri.query);
        return hasDirtyCompileSource(projectKey, vscode.workspace.textDocuments.map(document => ({
            isDirty: document.isDirty && !document.isClosed,
            projectKey: this.projectKey(document.uri),
        })));
    }

    async compile(
        force:boolean=false,
        trigger:CompileTrigger='command',
        requestedUri?: vscode.Uri,
        requestedSourcePromise?: Promise<CapturedCompileSourceSync | undefined>,
    ) {
        const requestKind = compileRequestKindForTrigger(trigger);
        const previewOnly = trigger === 'initial-project' || trigger === 'preview' || trigger === 'active-root';
        // Pin source identities at the trigger boundary, including queued runs.
        // The viewport is selected later, after this build's PDF is refreshed.
        let capturedSourcePromise = requestedSourcePromise ??
            this.captureCompileSourceSync(requestedUri).catch(() => undefined);
        if (this.compileRunGate.active || this.stoppingCompile) {
            // Prefetch can emit initial-project during a read-only preview
            // restore. Never turn that notification into a queued save/build.
            if (trigger === 'initial-project') { return; }
            // Coalesce every trigger which arrives during an active run. In
            // particular, a save during the initial cache probe must result in
            // a fresh build after that probe finishes.
            const previousRequestKind = this.pendingCompileRequestKind;
            if (trigger === 'active-root' || requestKind === 'manual' || previousRequestKind !== 'manual') {
                this.pendingCompileForce = this.pendingCompileForce === true || force;
                this.pendingCompileRequestKind = requestKind;
                this.pendingCompileTrigger = trigger;
                this.pendingCompileUri = requestedUri;
                this.pendingCompileSourcePromise = capturedSourcePromise;
            }
            return;
        }

        await this.compileRunGate.run(async (isCurrent) => {
            let uri: vscode.Uri | undefined;
            let pdfTransition: PdfCompileTransition | undefined;
            let automaticAttemptKey: string | undefined;
            try {
                const origin = requestedUri ?? vscode.window.activeTextEditor?.document.uri
                    ?? vscode.workspace.workspaceFolders?.[0]?.uri;
                uri = await CompileManager.check(origin);
                if (!isCurrent()) { return; }
                this.activeCompileUri = uri;
                this.diagnosticsRevision++;
                if (!uri) {
                    this.status.hide();
                    return;
                }
                const compileUri = uri;
                // A compile can replace the VFS build identity before its PDF
                // refresh is committed. Invalidate requests from the previous
                // build at run start so a delayed response cannot be resolved
                // against the new build and delivered to the old PDF.
                const identifier = parseUri(compileUri).identifier;
                pdfTransition = this.invalidateCompiledPdf(identifier);
                this.activePdfTransition = {identifier, transition: pdfTransition};

                // Preview restoration is read-only. A remote compile should
                // neither save nor depend on unrelated windows or projects.
                if (!previewOnly) {
                    try {
                        await this.saveForCompile(compileUri, origin?.scheme !== ROOT_NAME, isCurrent);
                    } catch (error) {
                        if (!isCurrent()) { return; }
                        this.restorePdfSyncability(identifier, pdfTransition);
                        console.warn('Overleaf compile stopped before submission.', error);
                        await this.update('unsaved', compileUri, isCurrent);
                        return;
                    }
                    if (!isCurrent()) { return; }
                    this.discardPendingSaveCoveredByCurrentRun(compileUri);
                }

                await this.update('compiling', compileUri, isCurrent);
                if (!isCurrent()) { return; }
                const vfs = await this.vfsm.prefetch(compileUri);
                if (!isCurrent()) { return; }
                this.activeCompileVfs = vfs;
                this.captureOutputIdentityWitness(pdfTransition, vfs);
                const target = previewOnly ? await this.previewTarget(vfs, compileUri, isCurrent) : undefined;
                const inspectedRoot = target ? target.rootDocId : await this.inspectRoot(vfs, compileUri);
                const rootDocId = inspectedRoot ?? this.previewRoots.get(identifier)?.rootDocId;
                if (!isCurrent()) { return; }
                pdfTransition.targetChanged = rootDocId !== this.compiledRoots.get(identifier);
                if (inspectedRoot && !previewOnly) {
                    this.previewRoots.set(identifier, {uri: compileUri, rootDocId: inspectedRoot});
                }
                if (previewOnly) {
                    // Display a verified remote build without treating it as a
                    // build of an unsaved/hot-exit draft or clearing source dirt.
                    const cachedOutcome = await vfs.adoptCachedCompile(
                            this.compileAsDraft,
                            this.compileStopOnFirstError,
                            rootDocId,
                            isCurrent,
                            false,
                        );
                    if (!isCurrent()) { return; }
                    if (cachedOutcome) {
                        this.compiledRoots.set(identifier, rootDocId);
                        try {
                            await this.commitCompileOutcome(
                                cachedOutcome,
                                compileUri,
                                isCurrent,
                                pdfTransition,
                                capturedSourcePromise,
                            );
                        } catch (error) {
                            console.error('Cached compile adoption failed unexpectedly.', error);
                            if (!isCurrent()) { return; }
                            try {
                                // Cached startup is read-only and has no safe
                                // reason to fall through to a fresh compile.
                                // Invalidate any partially published PDF work.
                                this.invalidateCompiledPdf(identifier);
                            } catch (invalidationError) {
                                console.error(
                                    'Unable to invalidate PDF state after cached compile failure.',
                                    invalidationError,
                                );
                            }
                            try {
                                await this.update('error', compileUri, isCurrent);
                            } catch (statusError) {
                                console.error(
                                    'Unable to update cached compile failure status.',
                                    statusError,
                                );
                            }
                        }
                        return;
                    }
                    if (!this.allowAutomaticPreviewCompile(compileUri, rootDocId)) {
                        await this.update('idle', compileUri, isCurrent);
                        return;
                    }
                    automaticAttemptKey = JSON.stringify([identifier, rootDocId]);
                }
                // Save participants may have changed the source before the
                // request. Pin the clean document versions actually submitted,
                // without allowing a reopened editor to inherit an old identity.
                capturedSourcePromise = this.pinCompileSourceVersions(capturedSourcePromise);
                const result = await vfs.compile(
                    force || previewOnly || trigger === 'command',
                    this.compileAsDraft,
                    this.compileStopOnFirstError,
                    rootDocId,
                    requestKind,
                    isCurrent,
                    () => {
                        if (isCurrent()) {
                            this.activeServerCompile = true;
                        }
                    },
                );
                this.activeServerCompile = false;
                if (!isCurrent()) { return; }
                if (result === undefined) {
                    this.restorePdfSyncability(parseUri(compileUri).identifier, pdfTransition);
                    await this.update('success', compileUri, isCurrent);
                    return;
                }
                if (result.successful) {
                    this.compiledRoots.set(identifier, rootDocId);
                    this.automaticPreviewAttempts.delete(JSON.stringify([identifier, rootDocId]));
                }
                await this.commitCompileOutcome(
                    result,
                    compileUri,
                    isCurrent,
                    pdfTransition,
                    capturedSourcePromise,
                );
                if (previewOnly && !result.successful) {
                    this.reportPreviewProblem(compileUri, 'Unable to create the PDF preview. Check the compile status and retry Compile Project.');
                }
            } catch (error) {
                if (!isCurrent()) { return; }
                if (uri && pdfTransition && !previewOnly) {
                    this.restorePdfSyncability(parseUri(uri).identifier, pdfTransition);
                }
                console.error('Compile failed unexpectedly.', error);
                if (previewOnly && uri) {
                    this.reportPreviewProblem(uri, 'Unable to load the PDF preview. Check the connection and retry View Compiled PDF.');
                }
                if (uri) {
                    try {
                        await this.update('error', uri, isCurrent);
                    } catch (statusError) {
                        console.error('Unable to update compile failure status.', statusError);
                    }
                }
            } finally {
                if (automaticAttemptKey && !isCurrent()) {
                    this.automaticPreviewAttempts.delete(automaticAttemptKey);
                }
                if (this.activePdfTransition?.transition === pdfTransition) {
                    this.activePdfTransition = undefined;
                }
                if (this.activeCompileUri === uri) {
                    this.activeCompileUri = undefined;
                    this.activeCompileVfs = undefined;
                    this.activeServerCompile = false;
                }
            }
        });

        await this.runPendingCompile();
        await this.resumeRequestedPdfReloads();
    }

    private async resumeRequestedPdfReloads() {
        if (this.inCompiling || this.stoppingCompile) { return; }
        for (const records of Object.values(pdfViewRecord)) {
            for (const record of Object.values(records)) {
                if (record.reloadRequested) { await this.refreshPdf(record.doc); }
            }
        }
    }

    /** Restore a verified preview, compiling a missing build once without saving editors. */
    async refreshPdf(doc: PdfDocument, retry = false): Promise<void> {
        if (doc?.uri?.scheme !== ROOT_NAME) { return; }
        const {identifier, pathParts} = parseUri(doc.uri);
        const filePath = pathParts.join('/');
        if (filePath !== `${OUTPUT_FOLDER_NAME}/output.pdf`) { return; }
        const record = pdfViewRecord[identifier]?.[filePath];
        if (!record || record.doc !== doc) { return; }
        if (retry) {
            for (const key of this.automaticPreviewAttempts) {
                if (JSON.parse(key)[0] === identifier) { this.automaticPreviewAttempts.delete(key); }
            }
        }
        const pending = pendingCompiledPdfRefresh[identifier];
        if (pending?.refreshRecord === record && pending.refreshPromise) {
            await pending.refreshPromise;
            // Readiness can arrive while the first startup download is still
            // running. If it fails, retry that verified build once in this tab.
            if (pdfViewRecord[identifier]?.[filePath] === record
                && pendingCompiledPdfRefresh[identifier] === pending
                && compiledPdfBuildRequests.isCurrent(identifier, pending.buildGeneration)) {
                await this.startCompiledPdfRefresh(identifier, record, pending);
            }
            return;
        }
        // Startup/cache adoption and a real compile own the output identity
        // while running. Defer, rather than racing or turning this into a save.
        if (this.inCompiling || this.stoppingCompile) {
            record.reloadRequested = true;
            return;
        }
        record.reloadRequested = false;
        await this.compileRunGate.run(async isRunCurrent => {
            const isCurrent = () => isRunCurrent() && pdfViewRecord[identifier]?.[filePath] === record;
            if (!isCurrent()) { return; }
            const queued = pendingCompiledPdfRefresh[identifier];
            if (queued && compiledPdfBuildRequests.isCurrent(identifier, queued.buildGeneration)) {
                await this.startCompiledPdfRefresh(identifier, record, queued);
                return;
            }
            const transition = this.invalidateCompiledPdf(identifier);
            let automaticAttemptKey: string | undefined;
            try {
                this.activeCompileUri = doc.uri;
                const vfs = await this.vfsm.prefetch(doc.uri);
                if (!isCurrent()) { return; }
                this.activeCompileVfs = vfs;
                this.activePdfTransition = {identifier, transition};
                this.captureOutputIdentityWitness(transition, vfs);
                const target = await this.previewTarget(vfs, doc.uri, isCurrent);
                if (!isCurrent()) { return; }
                transition.targetChanged = target.rootDocId !== this.compiledRoots.get(identifier);
                // Dirty/hot-exit TeX does not prevent displaying a remote PDF;
                // preserve source dirt and never claim it is that draft's build.
                const hasCurrentBuild = !transition.priorBuildUnverified
                    && transition.previousSyncableGeneration !== undefined
                    && vfs.outputIdentityGeneration > 0
                    && this.compiledRoots.get(identifier) === target.rootDocId;
                // A known current build is stronger than an optional cache
                // endpoint, which can still lag a just-completed compilation.
                const cached = hasCurrentBuild ? undefined : await vfs.adoptCachedCompile(
                    this.compileAsDraft, this.compileStopOnFirstError, target.rootDocId, isCurrent, false,
                );
                if (!isCurrent()) { return; }
                if (cached?.successful || (hasCurrentBuild && this.isOutputIdentityUnchanged(transition))) {
                    if (cached?.successful) { this.diagnosticsRevision++; }
                    this.compiledRoots.set(identifier, target.rootDocId);
                    this.scheduleCompiledPdfRefresh(identifier, transition.buildGeneration,
                        transition.autoSourceGeneration, undefined);
                    await pendingCompiledPdfRefresh[identifier]?.refreshPromise;
                } else if (this.allowAutomaticPreviewCompile(target.uri, target.rootDocId)) {
                    this.diagnosticsRevision++;
                    automaticAttemptKey = JSON.stringify([identifier, target.rootDocId]);
                    await this.update('compiling', target.uri, isCurrent);
                    if (!isCurrent()) { return; }
                    const outcome = await vfs.compile(true, this.compileAsDraft, this.compileStopOnFirstError,
                        target.rootDocId, 'automatic', isCurrent, () => { this.activeServerCompile = true; });
                    this.activeServerCompile = false;
                    if (!isCurrent()) { return; }
                    if (outcome) {
                        if (outcome.successful) {
                            this.compiledRoots.set(identifier, target.rootDocId);
                            this.automaticPreviewAttempts.delete(JSON.stringify([identifier, target.rootDocId]));
                        }
                        await this.commitCompileOutcome(outcome, target.uri, isCurrent, transition);
                        await pendingCompiledPdfRefresh[identifier]?.refreshPromise;
                    }
                    if (!outcome?.successful) {
                        this.reportPreviewProblem(doc.uri, 'Unable to create the PDF preview. Check the compile status and retry Compile Project.');
                    }
                }
            } catch (error) {
                // Keep old bytes visible but never attach an unverified build's
                // coordinates. A later reload can retry the read-only probe.
                console.warn('Unable to restore the Overleaf PDF preview.', error);
                if (isCurrent()) {
                    this.reportPreviewProblem(doc.uri, 'Unable to load the PDF preview. Check the connection and retry the PDF download.');
                }
            } finally {
                if (automaticAttemptKey && !isCurrent()) {
                    this.automaticPreviewAttempts.delete(automaticAttemptKey);
                }
                this.activeCompileUri = undefined;
                this.activeCompileVfs = undefined;
                this.activePdfTransition = undefined;
                this.activeServerCompile = false;
            }
        });
        await this.runPendingCompile();
        await this.resumeRequestedPdfReloads();
    }

    private async runPendingCompile() {
        if (this.compileRunGate.active || this.stoppingCompile) { return; }
        const pendingForce = this.pendingCompileForce;
        const pendingTrigger = this.pendingCompileTrigger;
        const pendingUri = this.pendingCompileUri;
        const pendingSourcePromise = this.pendingCompileSourcePromise;
        this.pendingCompileForce = undefined;
        this.pendingCompileRequestKind = undefined;
        this.pendingCompileTrigger = undefined;
        this.pendingCompileUri = undefined;
        this.pendingCompileSourcePromise = undefined;
        if (pendingForce !== undefined) {
            await this.compile(
                pendingForce,
                pendingTrigger ?? 'command',
                pendingUri,
                pendingSourcePromise,
            );
        }
    }

    async stopCompile(): Promise<void> {
        if (!this.inCompiling && !this.stopGate.active) { return; }
        return this.stopGate.run(() => this.stopActiveCompile());
    }

    private async stopActiveCompile() {
        this.stoppingCompile = true;
        this.diagnosticsRevision++;
        this.compileRunGate.cancel();
        const uri = this.activeCompileUri;
        const vfs = this.activeCompileVfs;
        const shouldStopServerCompile = this.activeServerCompile;
        if (uri) {
            // The stop endpoint has no build/output fence. Keep every PDF from
            // the cancelled run unsyncable until a later verified refresh.
            this.invalidateCompiledPdf(parseUri(uri).identifier);
        }
        try {
            if (vfs && shouldStopServerCompile) {
                await vfs.stopCompile();
            }
        } finally {
            try {
                if (uri) {
                    await this.update('terminated', uri);
                }
            } finally {
                this.stoppingCompile = false;
                void this.runPendingCompile().catch(error => {
                    console.error('Unable to start the queued compile.', error);
                });
            }
        }
    }

    private async resolveSourceSync(
        sourceUri: vscode.Uri,
        position: {line: number, character: number},
    ): Promise<PendingSourceSync | undefined> {
        const projectUri = await CompileManager.check(sourceUri);
        if (!projectUri) { return undefined; }

        const project = parseUri(projectUri);
        let filePath: string | undefined;
        if (sourceUri.scheme === ROOT_NAME) {
            const source = parseUri(sourceUri);
            if (source.identifier !== project.identifier) { return undefined; }
            filePath = source.pathParts.join('/');
        } else {
            const workspaceFolder = vscode.workspace.getWorkspaceFolder(sourceUri);
            if (sourceUri.scheme !== 'file' || !workspaceFolder) { return undefined; }
            filePath = await LocalReplicaSCMProvider.uriToPath(sourceUri);
        }
        if (!filePath) { return undefined; }

        const vfs = await this.vfsm.prefetch(projectUri);
        return {
            projectUri,
            identifier: project.identifier,
            ...toSynctexSourceLocation(filePath, position, vfs.getRootDocName()),
        };
    }

    private async captureSourceSync(editor = vscode.window.activeTextEditor): Promise<ManualSourceSync | undefined> {
        if (!editor) { return undefined; }
        // Snapshot everything which can change before the first asynchronous
        // settings/VFS lookup.
        const sourceDocument = editor.document;
        const sourceUri = sourceDocument.uri;
        const sourceDocumentVersion = sourceDocument.version;
        const source = await this.resolveSourceSync(sourceUri, {
            line: editor.selection.active.line,
            character: editor.selection.active.character,
        });
        if (!source) { return undefined; }
        const capturedSource: ManualSourceSync = {
            ...source,
            sourceDocument,
            sourceUri,
            sourceDocumentVersion,
        };
        return this.isManualSourceStillApplicable(capturedSource) ? capturedSource : undefined;
    }

    private compileSourceEditor(identifier?: string, preferred?: vscode.TextDocument): vscode.TextEditor | undefined {
        const isTex = (editor: vscode.TextEditor) => editor.document.uri.scheme === ROOT_NAME
            && editor.document.uri.path.toLowerCase().endsWith('.tex');
        const active = vscode.window.activeTextEditor;
        // Do not move another project's PDF while the user is working in TeX.
        if (active?.document.uri.scheme === ROOT_NAME && identifier
            && parseUri(active.document.uri).identifier !== identifier) { return undefined; }
        if (active && isTex(active)) {
            return !identifier || parseUri(active.document.uri).identifier === identifier ? active : undefined;
        }
        const visible = vscode.window.visibleTextEditors.filter(editor => isTex(editor)
            && (!identifier || parseUri(editor.document.uri).identifier === identifier));
        const preferredEditors = visible.filter(editor => editor.document === preferred);
        return preferredEditors.length === 1 ? preferredEditors[0] : visible.length === 1 ? visible[0] : undefined;
    }

    private visibleSourcePosition(editor: vscode.TextEditor): {line: number, character: number} {
        const position = editor.selection.active;
        const ranges = editor.visibleRanges;
        if (!ranges?.length || ranges.some(range =>
            (position.line > range.start.line || (position.line === range.start.line && position.character >= range.start.character))
            && (position.line < range.end.line || (position.line === range.end.line && position.character <= range.end.character))
        )) { return {line: position.line, character: position.character}; }
        const first = ranges[0];
        const lastLine = first.end.line > first.start.line && first.end.character === 0 ? first.end.line - 1 : first.end.line;
        return {line: Math.floor((first.start.line + lastLine) / 2), character: 0};
    }

    private async captureCompileSourceSync(requestedUri?: vscode.Uri): Promise<CapturedCompileSourceSync | undefined> {
        const identifier = requestedUri?.scheme === ROOT_NAME ? parseUri(requestedUri).identifier : undefined;
        const editor = this.compileSourceEditor(identifier);
        if (!editor) { return undefined; }
        const sourceDocument = editor.document;
        const sourceUri = sourceDocument.uri;
        const sourceIdentifier = parseUri(sourceUri).identifier;
        const sourceDocuments = vscode.workspace.textDocuments.filter(document =>
            document.uri.scheme === ROOT_NAME && document.uri.path.toLowerCase().endsWith('.tex')
            && parseUri(document.uri).identifier === sourceIdentifier,
        ).map(document => ({document, version: document.version}));
        const position = this.visibleSourcePosition(editor);
        const selectionLine = position.line;
        const selectionCharacter = position.character;
        const sourceDocumentVersion = sourceDocument.version;
        const source = await this.resolveSourceSync(sourceUri, {
            line: selectionLine,
            character: selectionCharacter,
        });
        return source && {
            ...source,
            automaticCompileSource: true,
            sourceDocument,
            sourceUri,
            sourceDocumentVersion,
            selectionLine,
            selectionCharacter,
            sourceDocuments,
        };
    }

    private pinCompileSourceVersions(sourcePromise: Promise<CapturedCompileSourceSync | undefined>) {
        const versions = new Map(vscode.workspace.textDocuments.filter(document => !document.isDirty && !document.isClosed)
            .map(document => [document, document.version]));
        return sourcePromise.then(source => source && ({
            ...source,
            sourceDocuments: source.sourceDocuments.filter(entry => versions.has(entry.document))
                .map(entry => ({document: entry.document, version: versions.get(entry.document)!})),
        }));
    }

    private async refreshCompileSourceSync(source: CapturedCompileSourceSync): Promise<CapturedCompileSourceSync | undefined> {
        const editor = this.compileSourceEditor(source.identifier, source.sourceDocument);
        const witness = editor && source.sourceDocuments.find(entry => entry.document === editor.document);
        if (!editor || !witness || editor.document.isClosed || editor.document.isDirty
            || editor.document.version !== witness.version
            || !vscode.workspace.textDocuments.includes(editor.document)) {
            console.debug('Overleaf automatic PDF sync skipped: no visible source with an unchanged compiled version.');
            return undefined;
        }
        const position = this.visibleSourcePosition(editor);
        const location = await this.resolveSourceSync(editor.document.uri, position);
        return location && location.identifier === source.identifier ? {
            ...source, ...location,
            sourceDocument: editor.document,
            sourceUri: editor.document.uri,
            sourceDocumentVersion: witness.version,
            selectionLine: position.line,
            selectionCharacter: position.character,
        } : undefined;
    }

    private isCapturedCompileSourceStillApplicable(source: CapturedCompileSourceSync): boolean {
        const editor = this.compileSourceEditor(source.identifier, source.sourceDocument);
        const position = editor && this.visibleSourcePosition(editor);
        return Boolean(
            editor &&
            editor.document === source.sourceDocument &&
            !editor.document.isClosed && !editor.document.isDirty &&
            editor.document.uri.toString() === source.sourceUri.toString() &&
            editor.document.version === source.sourceDocumentVersion &&
            vscode.workspace.textDocuments.includes(source.sourceDocument) &&
            position?.line === source.selectionLine &&
            position.character === source.selectionCharacter
        );
    }

    private isManualSourceSync(source: PendingSourceSync): source is ManualSourceSync {
        const candidate = source as Partial<ManualSourceSync>;
        return Boolean(
            (candidate as Partial<CapturedCompileSourceSync>).automaticCompileSource !== true &&
            candidate.sourceDocument &&
            candidate.sourceUri &&
            Number.isSafeInteger(candidate.sourceDocumentVersion)
        );
    }

    private isManualSourceStillApplicable(source: PendingSourceSync): source is ManualSourceSync {
        return this.isManualSourceSync(source) &&
            source.sourceDocument.uri.toString() === source.sourceUri.toString() &&
            source.sourceDocument.version === source.sourceDocumentVersion &&
            vscode.workspace.textDocuments.includes(source.sourceDocument);
    }

    private invalidatePendingSourceForDocument(document: vscode.TextDocument) {
        for (const [recordKey, pending] of Object.entries(pendingSourceSync)) {
            if (pending?.source.sourceDocument !== document) { continue; }
            delete pendingSourceSync[recordKey];
            sourceSyncRequests.invalidate(recordKey);
        }
    }

    private currentPendingBuildRefresh(
        identifier: string,
        record: PdfViewRecord,
    ): PendingCompiledPdfRefresh | undefined {
        const pendingRefresh = pendingCompiledPdfRefresh[identifier];
        const refreshGeneration = pendingRefresh?.refreshGeneration;
        const recordKey = pdfRecordKey(identifier, `${OUTPUT_FOLDER_NAME}/output.pdf`);
        return pendingRefresh &&
            pendingRefresh.refreshRecord === record &&
            refreshGeneration !== undefined &&
            compiledPdfBuildRequests.isCurrent(identifier, pendingRefresh.buildGeneration) &&
            pdfRefreshRequests.isCurrent(recordKey, refreshGeneration) ?
            pendingRefresh : undefined;
    }

    private deliverSourceSync(
        identifier: string,
        result: SyncCodeResponseSchema,
        guard: Required<Pick<SourceSyncDeliveryGuard, 'requestGeneration'>> & SourceSyncDeliveryGuard,
    ) {
        const pdfPath = `${OUTPUT_FOLDER_NAME}/output.pdf`;
        const record = pdfViewRecord[identifier]?.[pdfPath];
        const recordKey = pdfRecordKey(identifier, pdfPath);
        const pdfGeneration = guard.expectedPdfGeneration ?? record?.doc.generation;
        if (
            !record ||
            !Number.isSafeInteger(pdfGeneration) ||
            (pdfGeneration as number) <= 0 ||
            !sourceSyncRequests.isCurrent(recordKey, guard.requestGeneration) ||
            (guard.expectedRecord && guard.expectedRecord !== record) ||
            !isPdfGenerationSyncable(record, pdfGeneration) ||
            (guard.isStillApplicable && !guard.isStillApplicable())
        ) { return; }
        if (!record.ready) {
            pendingPdfSync[recordKey] = {
                result,
                requestGeneration: guard.requestGeneration,
                expectedRecord: record,
                pdfGeneration: pdfGeneration as number,
                isStillApplicable: guard.isStillApplicable,
            };
            return;
        }
        void record.webviewPanel.webview.postMessage({
            type: 'syncCode',
            content: result,
            pdfGeneration,
        });
    }

    private async requestSourceSync(
        source: PendingSourceSync,
        guard: SourceSyncDeliveryGuard = {},
    ) {
        const pdfPath = `${OUTPUT_FOLDER_NAME}/output.pdf`;
        const recordKey = pdfRecordKey(source.identifier, pdfPath);
        const record = pdfViewRecord[source.identifier]?.[pdfPath];
        const manualSource = this.isManualSourceSync(source) ? source : undefined;
        if (manualSource && !this.isManualSourceStillApplicable(manualSource)) { return; }
        const requestGeneration = guard.requestGeneration ?? sourceSyncRequests.begin(recordKey);
        if (!record) {
            if (
                !manualSource ||
                !sourceSyncRequests.isCurrent(recordKey, requestGeneration)
            ) { return; }
            delete pendingPdfSync[recordKey];
            pendingSourceSync[recordKey] = {source: manualSource, requestGeneration};
            return;
        }
        const deliveryGuard: SourceSyncDeliveryGuard = {
            ...guard,
            expectedRecord: guard.expectedRecord ?? record,
            expectedPdfGeneration: guard.expectedPdfGeneration ?? record.doc.generation,
            isStillApplicable: guard.isStillApplicable ?? (manualSource ?
                () => this.isManualSourceStillApplicable(manualSource) : undefined),
        };
        if (
            !isPdfGenerationSyncable(record, deliveryGuard.expectedPdfGeneration)
        ) {
            if (
                manualSource &&
                this.currentPendingBuildRefresh(source.identifier, record) &&
                sourceSyncRequests.isCurrent(recordKey, requestGeneration)
            ) {
                delete pendingPdfSync[recordKey];
                pendingSourceSync[recordKey] = {source: manualSource, requestGeneration};
            }
            return;
        }
        // A newly requested cursor location supersedes any older result which
        // was waiting for the PDF viewer to become ready.
        delete pendingPdfSync[recordKey];
        delete pendingSourceSync[recordKey];
        if (
            !sourceSyncRequests.isCurrent(recordKey, requestGeneration) ||
            pdfViewRecord[source.identifier]?.[pdfPath] !== deliveryGuard.expectedRecord ||
            !isPdfGenerationSyncable(record, deliveryGuard.expectedPdfGeneration) ||
            (deliveryGuard.isStillApplicable && !deliveryGuard.isStillApplicable())
        ) { return; }
        const vfs = await this.vfsm.prefetch(source.projectUri);
        if (
            !sourceSyncRequests.isCurrent(recordKey, requestGeneration) ||
            pdfViewRecord[source.identifier]?.[pdfPath] !== deliveryGuard.expectedRecord ||
            !isPdfGenerationSyncable(record, deliveryGuard.expectedPdfGeneration) ||
            (deliveryGuard.isStillApplicable && !deliveryGuard.isStillApplicable())
        ) { return; }
        const result = await vfs.syncCode(
            source.file,
            source.line,
            source.column,
            manualSource !== undefined,
        );
        if (result?.length && sourceSyncRequests.isCurrent(recordKey, requestGeneration)) {
            this.deliverSourceSync(source.identifier, result, {
                ...deliveryGuard,
                requestGeneration,
            });
        }
    }

    async openPdf() {
        // Opening the custom editor changes activeTextEditor. Capture the TeX
        // source and cursor first so View Compiled PDF can forward-sync reliably.
        const source = await this.captureSourceSync();
        const uri = source?.projectUri ?? await CompileManager.check();
        if (uri) {
            const rootPath = uri.path.split('/', 2)[1];
            const pdfUri = uri.with({
                path: `/${rootPath}/${OUTPUT_FOLDER_NAME}/output.pdf`,
            });
            await vscode.commands.executeCommand('vscode.openWith', pdfUri,
                `${ROOT_NAME}.pdfViewer`,
                { preview: false, viewColumn: vscode.ViewColumn.Beside }
            );
            const record = pdfViewRecord[parseUri(uri).identifier]?.[`${OUTPUT_FOLDER_NAME}/output.pdf`];
            if (record) { await this.refreshPdf(record.doc, true); }
            if (source) {
                await this.requestSourceSync(source);
            }
        }
    }

    async syncCode() {
        const source = await this.captureSourceSync();
        if (!source) { return; }
        const pdfPath = `${OUTPUT_FOLDER_NAME}/output.pdf`;
        if (!pdfViewRecord[source.identifier]?.[pdfPath]) {
            await this.openPdf();
            return;
        }
        await this.requestSourceSync(source);
    }

    async syncCodeFromPdf(r: PdfNavigationRequest) {
        if (!r || r.uri?.scheme !== ROOT_NAME) { return; }
        const {identifier, pathParts} = parseUri(r.uri);
        const filePath = pathParts.join('/');
        if (filePath !== `${OUTPUT_FOLDER_NAME}/output.pdf`) { return; }
        const record = pdfViewRecord[identifier]?.[filePath];
        const isCurrentPdf = () => Boolean(record && record.ready
            && record.webviewPanel === r.webviewPanel && record.doc.uri.toString() === r.uri.toString()
            && pdfViewRecord[identifier]?.[filePath] === record
            && isPdfGenerationSyncable(record, r.pdfGeneration));
        if (!isCurrentPdf()) { this.showPdfNavigationUnavailable(); return; }
        const recordKey = pdfRecordKey(identifier, filePath);
        const requestGeneration = sourceSyncRequests.begin(recordKey);
        delete pendingSourceSync[recordKey];
        delete pendingPdfSync[recordKey];
        const isCurrentRequest = () => isCurrentPdf() && sourceSyncRequests.isCurrent(recordKey, requestGeneration);
        const preferred = vscode.window.activeTextEditor ?? this.lastSourceEditor;
        const candidates = vscode.window.visibleTextEditors.filter(editor => !editor.document.isClosed
            && /\.(tex|ltx)$/i.test(editor.document.uri.path)
            && (editor.document.uri.scheme === ROOT_NAME
                ? parseUri(editor.document.uri).identifier === identifier : editor.document.uri.scheme === 'file'));
        try {
            const sources = await Promise.all(candidates.map(async editor => ({
                editor, position: {line: editor.selection.active.line, character: editor.selection.active.character},
                source: await this.captureSourceSync(editor),
            })));
            if (!isCurrentRequest()) { return; }
            const matching = sources.filter(item => item.source?.identifier === identifier);
            const chosen = matching.find(item => item.editor === preferred)
                ?? (matching.length === 1 ? matching[0] : undefined);
            if (!chosen?.source) {
                void vscode.window.showWarningMessage(vscode.l10n.t(
                    'Select a visible TeX source editor from this PDF project, then click Jump to PDF again.',
                ));
                return;
            }
            const {source, editor, position} = chosen;
            await this.requestSourceSync(source, {
                requestGeneration, expectedRecord: record, expectedPdfGeneration: r.pdfGeneration,
                isStillApplicable: () => isCurrentRequest() && this.isManualSourceStillApplicable(source)
                    && !editor.document.isClosed && vscode.window.visibleTextEditors.includes(editor)
                    && editor.selection.active.line === position.line
                    && editor.selection.active.character === position.character,
            });
        } catch (error) {
            console.warn('Unable to navigate from the TeX cursor to the Overleaf PDF.', error);
            if (isCurrentRequest()) { this.showPdfNavigationUnavailable(); }
        }
    }

    private showPdfNavigationUnavailable() {
        void vscode.window.showWarningMessage(vscode.l10n.t(
            'PDF navigation is unavailable. Wait for the preview to load, or compile the project to obtain matching SyncTeX data.',
        ));
    }

    private _revealSelectionInEditor(editor: vscode.TextEditor, targetLine: number, identifier?: string) {
        // targetLine is 1-based from the syncTeX result
        const lineIndex = targetLine - 1;

        if (!Number.isSafeInteger(targetLine) || lineIndex < 0 || lineIndex >= editor.document.lineCount) {
            console.warn(`${ELEGANT_NAME}: Invalid line number ${targetLine} for revealing in editor. Document has ${editor.document.lineCount} lines.`);
            // Optionally, just focus the editor if the line is invalid
            vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn, preserveFocus: false });
            return;
        }

        const lineText = editor.document.lineAt(lineIndex).text;
        // PDF text is a literal hint, not a regular expression. SyncTeX's line
        // remains usable when a formula/blank area has no matching text hint.
        const pattern = typeof identifier === 'string' ? identifier
            .replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+') : '';
        const match = pattern ? lineText.match(new RegExp(pattern)) : undefined;
        const matchIndex = match?.index ?? 0;

        let newSelections: vscode.Selection[];
        const newSelection = new vscode.Selection(lineIndex, matchIndex, lineIndex, matchIndex);
        if (editor.selections.length > 0) {
            newSelections = editor.selections.map((sel, index) =>
                index === 0 ? newSelection : sel
            );
        } else {
            newSelections = [newSelection];
        }
        editor.selections = newSelections;

        editor.revealRange(new vscode.Range(lineIndex, matchIndex, lineIndex, matchIndex), vscode.TextEditorRevealType.InCenter);
    }

    async syncPdf(r: {
        page: number,
        h: number,
        v: number,
        identifier: string,
        pdfGeneration: number,
        uri: vscode.Uri,
        webviewPanel: vscode.WebviewPanel,
        fromButton?: boolean,
    }) {
        if (!r || r.uri?.scheme !== ROOT_NAME || !Number.isSafeInteger(r.pdfGeneration) || r.pdfGeneration <= 0) {
            return;
        }
        try {
            const {identifier, pathParts, projectName} = parseUri(r.uri);
            const filePath = pathParts.join('/');
            if (filePath !== `${OUTPUT_FOLDER_NAME}/output.pdf`) { return; }
            const record = pdfViewRecord[identifier]?.[filePath];
            const isCurrentPdf = () => Boolean(
                record &&
                record.ready &&
                record.webviewPanel === r.webviewPanel &&
                record.doc.uri.toString() === r.uri.toString() &&
                pdfViewRecord[identifier]?.[filePath] === record &&
                isPdfGenerationSyncable(record, r.pdfGeneration)
            );
            if (!isCurrentPdf()) {
                if (r.fromButton) { this.showPdfNavigationUnavailable(); }
                return;
            }

            // A double-click is a new navigation intent, just like Jump to PDF.
            // Neither an older forward response nor an older double-click may
            // move the user back after this request.
            const recordKey = pdfRecordKey(identifier, filePath);
            const requestGeneration = sourceSyncRequests.begin(recordKey);
            delete pendingSourceSync[recordKey];
            delete pendingPdfSync[recordKey];
            const isCurrentRequest = () => isCurrentPdf()
                && sourceSyncRequests.isCurrent(recordKey, requestGeneration);
            const vfs = await this.vfsm.prefetch(r.uri);
            if (!isCurrentRequest()) { return; }
            const res = await vfs.syncPdf(r.page, r.h, r.v);
            if (!res || !isCurrentRequest()) { return; }

            const { file, line } = res;
            const normalizedFile = normalizeSynctexResultPath(file);
            if (!normalizedFile) {
                console.warn(`${ELEGANT_NAME}: Ignored unsafe SyncTeX path: ${file}`);
                return;
            }
            const outputFile = normalizedFile.match(/output\.[^\.]+$/) ?
                `${OUTPUT_FOLDER_NAME}/${normalizedFile}` : normalizedFile;
            const fileUri = r.uri.with({ path: `/${projectName}/${outputFile}` });
            const existingEditor = vscode.window.visibleTextEditors.find(
                editor => editor.document.uri.toString() === fileUri.toString()
            );
            const viewColumnToUse = existingEditor?.viewColumn ??
                vscode.window.visibleTextEditors.at(-1)?.viewColumn ?? vscode.ViewColumn.Beside;

            if (!isCurrentRequest()) { return; }
            const openedEditor = await vscode.window.showTextDocument(
                fileUri,
                {viewColumn: viewColumnToUse, preserveFocus: false},
            );
            if (openedEditor && isCurrentRequest()) {
                this._revealSelectionInEditor(openedEditor, line, r.identifier);
            }
        } catch (error) {
            console.error(`${ELEGANT_NAME}: Error in syncPdf:`, error);
        }
    }

    async setCompiler() {
        const uri = await CompileManager.check();
        const vfs = uri && await this.vfsm.prefetch(uri);
        const currentCompiler = vfs?.getCompiler();
        const compilers = vfs?.getAllCompilers();
        compilers && vscode.window.showQuickPick(compilers.map((item) => {
            return {
                label: item.name,
                description: item.code,
                picked: item.code === currentCompiler?.code,
            };
        }), {
            canPickMany: false,
            placeHolder: vscode.l10n.t('Select Compiler'),
        }).then(async (option) => {
            option && await vfs?.updateSettings({ compiler: option.description }) && this.compile(true);
        });
    }

    async setRootDoc() {
        const uri = await CompileManager.check();
        const vfs = uri && await this.vfsm.prefetch(uri);
        const currentRootDoc = vfs?.getRootDocName();
        const rootDocs = vfs?.getValidMainDocs();
        rootDocs && vscode.window.showQuickPick(rootDocs.map((item) => {
            return {
                id: item.entity._id,
                label: item.path,
                picked: item.path === currentRootDoc,
            };
        }), {
            canPickMany: false,
            placeHolder: vscode.l10n.t('Select Main Document'),
        }).then(async (option) => {
            option && await vfs?.updateSettings({ rootDocId: option.id }) && this.compile(true);
        });
    }

    async compileSettings() {
        const uri = await CompileManager.check();
        const vfs = uri && await this.vfsm.prefetch(uri);
        const currentCompiler = vfs?.getCompiler();
        const currentRootDoc = vfs?.getRootDocName();

        const currentDraftMode = this.compileAsDraft ? vscode.l10n.t('Draft Mode') : vscode.l10n.t('Normal Mode');
        const currentStopOnError = this.compileStopOnFirstError ? vscode.l10n.t('Stop on first error') : vscode.l10n.t('Try to compile despite errors');
        const settingItems = [
            {label: vscode.l10n.t('Compile Mode'), description: currentDraftMode},
            {label: vscode.l10n.t('Compile Error Handling'), description: currentStopOnError},
            {label: '', kind: vscode.QuickPickItemKind.Separator},
            {label: vscode.l10n.t('Setting: Compiler'), description: currentCompiler?.name, },
            {label: vscode.l10n.t('Setting: Main Document'), description: currentRootDoc, },
        ];
        if (this.inCompiling) {
            settingItems.unshift({label: vscode.l10n.t('Stop compilation'), description: undefined});
        }

        const setting = await vscode.window.showQuickPick(settingItems);
        switch (setting?.label) {
            case vscode.l10n.t('Setting: Compiler'):
                this.setCompiler();
                break;
            case vscode.l10n.t('Setting: Main Document'):
                this.setRootDoc();
                break;
            case vscode.l10n.t('Stop compilation'):
                this.stopCompile();
                break;
            case vscode.l10n.t('Compile Mode'):
                this.compileAsDraft = !this.compileAsDraft;
                this.compileSettings();
                break;
            case vscode.l10n.t('Compile Error Handling'):
                this.compileStopOnFirstError = !this.compileStopOnFirstError;
                this.compileSettings();
                break;
            default:
                break;
        }
    }

    get triggers() {
        return [
            // register status bar
            this.status,
            {dispose: () => { this.diagnosticsRevision++; }},
            this.pdfWillOpenTrigger,
            this.pdfViewerReadyTrigger,
            this.pdfViewDisposedTrigger,
            this.sourceDocumentChangedTrigger,
            this.sourceDocumentClosedTrigger,
            this.sourceEditorChangedTrigger,
            // register compile commands
            vscode.commands.registerCommand(
                `${ROOT_NAME}.compileManager.compile`,
                (argument?: unknown, context?: unknown) => this.compile(
                    true,
                    argument === 'initial-project' ? argument : 'command',
                    commandResourceUri(argument) ?? commandResourceUri(context),
                ),
            ),
            vscode.commands.registerCommand(`${ROOT_NAME}.compileManager.viewPdf`, () =>  this.openPdf()),
            vscode.commands.registerCommand(`${ROOT_NAME}.compileManager.syncCode`, () => this.syncCode()),
            vscode.commands.registerCommand(`${ROOT_NAME}.compileManager.syncCodeFromPdf`, (r) => this.syncCodeFromPdf(r)),
            vscode.commands.registerCommand(`${ROOT_NAME}.compileManager.syncPdf`, (r) => this.syncPdf(r)),
            vscode.commands.registerCommand(`${ROOT_NAME}.compileManager.refreshPdf`, (doc: PdfDocument, retry?: boolean) => this.refreshPdf(doc, retry)),
            vscode.commands.registerCommand(`${ROOT_NAME}.compilerManager.settings`, ()=> this.compileSettings()),
            vscode.commands.registerCommand(`${ROOT_NAME}.compileManager.setCompiler`, () => this.setCompiler()),
            vscode.commands.registerCommand(`${ROOT_NAME}.compileManager.setRootDoc`, () => this.setRootDoc()),
            // register compile conditions
            vscode.workspace.onDidSaveTextDocument(async (e) => {
                if (this.suppressCompileOnSave > 0 || this.savingInputs.has(e)) { return; }
                const uri = await CompileManager.check.bind(this)(e.uri);
                const vfs = uri && await this.vfsm.prefetch(uri);
                const compileCondition = vscode.workspace.getConfiguration(`${ROOT_NAME}.compileOnSave`).get('enabled', true);
                const postfixCondition = e.fileName.match(/\.tex$|\.sty$|\.cls$|\.bib$/i);
                if (compileCondition && postfixCondition && vfs?.isInvisibleMode===false) {
                    this.compile(false, 'save', e.uri);
                }
            }),
            EventBus.on('compilerUpdateEvent', () => {
                this.compile(true, 'project-setting-event');
            }),
            EventBus.on('rootDocUpdateEvent', () => {
                this.compile(true, 'project-setting-event');
            }),
            // register diagnostics triggers
            ...this.diagnosticProvider.triggers,
        ];
    }
}
