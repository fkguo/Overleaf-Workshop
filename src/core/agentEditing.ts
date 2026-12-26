import * as vscode from 'vscode';
import {randomUUID} from 'crypto';
import {readFileSync} from 'fs';
import {join} from 'path';
import {ROOT_NAME} from '../consts';
import {AgentEditError, AgentTools, CursorMcp, startAgentTransport} from './agentTransport';
import {hasUnsupportedOverleafTextInsertion} from './documentUpdate';
import {parseUri, RemoteFileSystemProvider, VirtualFileSystem} from './remoteFileSystemProvider';

type EditSession = Pick<VirtualFileSystem, 'agentEditBasis' | 'flushEditorChangesForPresence'>;

/** One approved document or selection, bound to a synchronized editor. */
export class AgentEditor implements AgentTools {
    private receipt?: {revision: string, version: number, basis: object, text: string};
    private editing = false;
    private range?: {start: number, end: number, version: number};

    constructor(
        readonly document: vscode.TextDocument,
        selection: vscode.Selection | undefined,
        private readonly session: EditSession,
    ) {
        if (selection && !selection.isEmpty) {
            this.range = {
                start: document.offsetAt(selection.start), end: document.offsetAt(selection.end),
                version: document.version,
            };
        }
    }

    // Keep a selection anchored across unrelated typing. Even if the range
    // survives, any outstanding edit still requires a new read.
    observeChange(event: vscode.TextDocumentChangeEvent): boolean {
        if (this.editing || event.document !== this.document || !this.range) { return true; }
        const {start, end, version} = this.range;
        if (event.document.version === version) { return true; }
        if (event.document.version !== version + 1 || !event.contentChanges.length) { return false; }
        let shift = 0;
        for (const change of event.contentChanges) {
            if (change.rangeOffset + change.rangeLength <= start) {
                shift += change.text.length - change.rangeLength;
            } else if (change.rangeOffset < end) {
                return false;
            }
        }
        this.range = {start: start + shift, end: end + shift, version: event.document.version};
        return true;
    }

    get label() {
        const file = parseUri(this.document.uri).pathParts.join('/');
        if (!this.range) { return file; }
        const first = this.document.positionAt(this.range.start).line + 1;
        const last = this.document.positionAt(Math.max(this.range.start, this.range.end - 1)).line + 1;
        return file + (first === last ? `:${first}` : `:${first}–${last}`);
    }

    ownsRevision(revision: string) { return this.receipt?.revision === revision; }

    read() {
        const document = this.document;
        const basis = this.session.agentEditBasis(document);
        if (this.editing || !basis) {
            throw new AgentEditError('Wait for Overleaf synchronization or check the editor before reading.');
        }
        if (this.range && this.range.version !== document.version) {
            throw new AgentEditError('The document changed. Ask the user to share the selection again.');
        }
        const text = this.range ? document.getText().slice(this.range.start, this.range.end) : document.getText();
        const revision = randomUUID();
        this.receipt = {revision, version: document.version, basis, text};
        return {file: parseUri(document.uri).pathParts.join('/'), scope: this.range ? 'selection' : 'file', revision, text};
    }

    async replace(revision: string, oldText: string, newText: string): Promise<string> {
        const document = this.document;
        const receipt = this.receipt;
        if (this.editing || !receipt || receipt.revision !== revision
            || receipt.version !== document.version || this.session.agentEditBasis(document) !== receipt.basis) {
            throw new AgentEditError('Stale Overleaf edit. Read the current text before editing.');
        }
        const index = receipt.text.indexOf(oldText);
        if (index < 0 || index !== receipt.text.lastIndexOf(oldText)
            || (!oldText && receipt.text.length > 0) || oldText === newText) {
            throw new AgentEditError('Specify one exact, unique passage and a different replacement.');
        }
        if (hasUnsupportedOverleafTextInsertion([{p: 0, i: newText}]) || newText.includes('\r')) {
            throw new AgentEditError('Use LF line endings and BMP characters without NUL.');
        }
        const start = (this.range?.start ?? 0) + index;
        const end = start + oldText.length;
        const before = document.getText();
        if (before.slice(start, end) !== oldText) { throw new AgentEditError('Read the shared text again.'); }
        const expected = before.slice(0, start) + newText + before.slice(end);
        // No await between checking the read revision and sending the versioned WorkspaceEdit.
        const edit = new vscode.WorkspaceEdit();
        edit.replace(document.uri, new vscode.Range(document.positionAt(start), document.positionAt(end)), newText);
        this.receipt = undefined;
        this.editing = true;
        try {
            if (!await vscode.workspace.applyEdit(edit)) {
                throw new AgentEditError('The editor rejected this change. Read the current text again.');
            }
            if (document.isClosed || document.version !== receipt.version + 1 || document.getText() !== expected) {
                throw new AgentEditError('The editor changed during the edit. Inspect it before retrying.');
            }
            if (this.range) {
                this.range.end += newText.length - oldText.length;
                this.range.version = document.version;
            }
            const synced = await this.session.flushEditorChangesForPresence(document).catch(() => false);
            if (!synced || document.getText() !== expected) {
                throw new AgentEditError('The editor was modified, but the online result is unconfirmed. Check it before retrying.');
            }
            return 'The edit is visible in the editor and confirmed by Overleaf.';
        } finally {
            this.editing = false;
        }
    }
}

// Grok Build's current-chat commands are optional. Never substitute a whole
// file for a selection, synthesize keystrokes, or submit a chat message.
export async function attachToAgentChat(document: vscode.TextDocument, selection: vscode.Selection | undefined, stillShared: () => boolean) {
    // Attach the routing note as actual inline context. A virtual file mention
    // alone looks like an absolute disk path to Grok Build's local tools.
    const file = join(__dirname, '../../resources/Overleaf-Tools.md');
    const guide = readFileSync(file, 'utf8').trimEnd();
    const lines = guide.split('\n');
    const codeSelections = [{
        uri: vscode.Uri.file(file), rawText: guide, text: '```markdown\n' + guide + '\n```',
        range: {
            selectionStartLineNumber: 1, selectionStartColumn: 1,
            positionLineNumber: lines.length, positionColumn: lines[lines.length - 1].length + 1,
        },
    }];
    if (selection && !selection.isEmpty) {
        const {start, end} = selection;
        const rawText = document.getText(selection);
        codeSelections.push({
            uri: document.uri, rawText, text: '```' + document.languageId + '\n' + rawText + '\n```',
            range: {
                selectionStartLineNumber: start.line + 1, selectionStartColumn: start.character + 1,
                positionLineNumber: end.line + 1, positionColumn: end.character + 1,
            },
        });
    }
    await vscode.commands.executeCommand('composer.addsymbolstocomposer', {codeSelections});
    if ((!selection || selection.isEmpty) && stillShared()) {
        await vscode.commands.executeCommand('composer.addfilestocomposer', document.uri, {useExactResource: true});
    }
}

const noShare = 'No Overleaf text is currently shared. Pass the exact project-relative file to overleaf_read to request access.';
const unsafeDisplay = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

function validFile(file: string) {
    return file.length <= 1024 && !unsafeDisplay.test(file) && !/[\\:%?#*]/.test(file)
        && file.split('/').every(part => part && part !== '.' && part !== '..' && part.trim() === part);
}

/** Grants belong to this window and the exact open document, never just its basename. */
export class AgentFileAccess {
    private readonly grants = new Map<string, AgentEditor>();
    private pending?: {uri: vscode.Uri};

    constructor(private readonly provider: Pick<RemoteFileSystemProvider, 'prefetch'>) {}

    workspaceRoot() {
        const folders = vscode.workspace.workspaceFolders;
        return folders?.length === 1 ? folders[0].uri : undefined;
    }

    private projectRoot() {
        const root = this.workspaceRoot();
        if (vscode.workspace.isTrusted && root?.scheme === ROOT_NAME && !root.fragment) {
            const {projectName, serverName, pathParts} = parseUri(root);
            if (projectName && !unsafeDisplay.test(projectName + serverName) && !pathParts.some(Boolean)) {
                return root;
            }
        }
        throw new AgentEditError('Open one trusted Overleaf project as the workspace to request files by name.');
    }

    private fileUri(file: string) {
        const root = this.projectRoot();
        return root.with({path: root.path.replace(/\/+$/, '') + '/' + file});
    }

    async confirm(uri: vscode.Uri, file: string) {
        const {projectName, serverName} = parseUri(uri);
        const allow = 'Allow File';
        return await vscode.window.showWarningMessage('Allow Grok Build Agent to read and edit this Overleaf file?', {
            modal: true,
            detail: `Server: ${serverName}\nProject: ${projectName}\nFile: ${file}\n\nEdits go live to collaborators. All Agent chats in this window can access this file until you close it or stop sharing.`,
        }, allow) === allow;
    }

    get labels() { return [...this.grants.keys()]; }

    clear() {
        this.pending = undefined;
        this.grants.clear();
    }

    close(uri: vscode.Uri) {
        if (this.pending?.uri.toString() === uri.toString()) { this.pending = undefined; }
        for (const [file, editor] of this.grants) {
            if (editor.document.uri.toString() === uri.toString()) { return this.grants.delete(file); }
        }
        return false;
    }

    private check(editor: AgentEditor, uri: vscode.Uri) {
        if (editor.document.isClosed || editor.document.uri.toString() !== uri.toString()) {
            throw new AgentEditError('This Overleaf file is no longer shared.');
        }
        return editor;
    }

    forRevision(revision: string) {
        for (const [file, editor] of this.grants) {
            if (editor.ownsRevision(revision)) { return this.check(editor, this.fileUri(file)); }
        }
        throw new AgentEditError(this.grants.size ? 'Stale Overleaf edit. Read the current text before editing.' : noShare);
    }

    // Only the local picker sees the file list. Fetch no document bodies here.
    private async pick() {
        if (this.pending) { throw new AgentEditError('Wait for the current Overleaf file request to finish.'); }
        const root = this.projectRoot();
        const {projectName} = parseUri(root);
        const request = {uri: root};
        const check = () => {
            if (this.pending !== request || this.projectRoot().toString() !== root.toString()) {
                throw new AgentEditError('Overleaf file selection was cancelled.');
            }
        };
        this.pending = request;
        try {
            const vfs = await this.provider.prefetch(root);
            check();
            await vfs.init();
            check();
            const items = vfs.walk(entity => entity._type === 'doc')
                .map(({path}) => path.slice(1))
                .filter(validFile)
                .sort((a, b) => a.localeCompare(b))
                .map(file => ({
                    label: file.slice(file.lastIndexOf('/') + 1),
                    description: file.includes('/') ? file : undefined,
                    file,
                }));
            if (!items.length) { throw new AgentEditError('No Overleaf text files to choose from.'); }
            const selected = await vscode.window.showQuickPick(items, {
                title: `Choose an Overleaf file for Grok Build Agent — ${projectName}`,
                placeHolder: 'Search by file or folder name',
                matchOnDescription: true,
            });
            check();
            return selected?.file;
        } finally {
            if (this.pending === request) { this.pending = undefined; }
        }
    }

    read(file: string) {
        return this.access(file, editor => editor.read());
    }

    async pickAndRead() {
        const file = await this.pick();
        if (!file) { throw new AgentEditError('File selection cancelled. Do not retry.'); }
        return this.read(file);
    }

    async pickForChat() {
        const file = await this.pick();
        if (file) { return this.access(file, editor => editor.document); }
    }

    isShared(document: vscode.TextDocument) {
        return !document.isClosed && this.grants.get(parseUri(document.uri).pathParts.join('/'))?.document === document;
    }

    private async access<T>(file: string, use: (editor: AgentEditor) => T) {
        if (!validFile(file)) { throw new AgentEditError('Use an exact project-relative path such as sections/intro.tex.'); }
        const uri = this.fileUri(file);
        const existing = this.grants.get(file);
        if (existing) { return use(this.check(existing, uri)); }
        if (this.pending) { throw new AgentEditError('Wait for the current Overleaf file request to finish.'); }

        const request = {uri};
        this.pending = request;
        const checkRequest = () => {
            if (request !== this.pending || this.fileUri(file).toString() !== uri.toString()) {
                throw new AgentEditError('Overleaf file access was cancelled.');
            }
        };
        try {
            if (!await this.confirm(uri, file)) { throw new AgentEditError('File access denied. Do not retry.'); }
            checkRequest();
            const vfs = await this.provider.prefetch(uri);
            checkRequest();
            const resolved = await vfs._resolveUri(uri).catch(() => undefined);
            if (resolved?.fileType !== 'doc') {
                throw new AgentEditError('No editable Overleaf text document at that path. Ask the user for the exact path.');
            }
            checkRequest();
            const document = await vscode.workspace.openTextDocument(uri);
            checkRequest();
            const editor = this.check(new AgentEditor(document, undefined, vfs), uri);
            await vscode.window.showTextDocument(document, {preview: false, preserveFocus: true});
            checkRequest();
            if (!vfs.agentEditBasis(document)) {
                throw new AgentEditError('Wait for Overleaf synchronization or check the editor before sharing.');
            }
            const result = use(this.check(editor, uri));
            this.grants.set(file, editor);
            return result;
        } finally {
            if (this.pending === request) { this.pending = undefined; }
        }
    }
}

export function registerAgentEditing(provider: RemoteFileSystemProvider): vscode.Disposable {
    const mcp = (vscode as typeof vscode & {cursor?: {mcp?: CursorMcp}}).cursor?.mcp;
    const available = Boolean(mcp?.registerServer && mcp.unregisterServer);
    void vscode.commands.executeCommand('setContext', ROOT_NAME + '.agentAvailable', available);
    const files = new AgentFileAccess(provider);
    let sharingManually = false;
    let target: AgentEditor | undefined;
    let transport: ReturnType<typeof startAgentTransport> | undefined;
    let generation = 0;
    let discovered = false;
    let warning: NodeJS.Timeout | undefined;
    const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 20);
    status.command = ROOT_NAME + '.stopAgentEditing';
    status.name = 'Overleaf Agent sharing';
    const updateStatus = () => {
        clearTimeout(warning);
        const labels = target ? [target.label] : files.labels;
        if (!labels.length) { status.hide(); return; }
        const label = labels.length === 1 ? labels[0] : `${labels.length} files`;
        const state = discovered ? '$(stop-circle) Sharing ' : '$(sync~spin) Waiting for MCP: ';
        status.text = state + label.replace(/\$\(/g, '\\$(');
        status.tooltip = (discovered
            ? 'Grok Build requested the Overleaf tools. Use overleaf_read and overleaf_replace.'
            : 'Waiting for Grok Build to request the Overleaf tools. Check MCP settings.')
            + '\n' + labels.join('\n') + '\nClick to stop all sharing. Remove chat attachments separately.';
        status.show();
        if (!discovered) {
            warning = setTimeout(() => {
                if (!discovered) {
                    void vscode.window.showWarningMessage(
                        'Grok Build has not requested the Overleaf tools. Check Overleaf Workshop in MCP settings, then start a new Agent chat and share again.',
                    );
                }
            }, 10000);
        }
    };
    const stop = () => {
        generation++;
        target = undefined;
        sharingManually = false;
        files.clear();
        updateStatus();
    };
    // Agent conversations can snapshot the available tools before the first
    // share. Keep the tool names stable, but revoke access immediately on stop.
    const connect = () => {
        if (!mcp || !vscode.workspace.isTrusted) { throw new Error('Grok Build MCP unavailable'); }
        if (!transport) {
            transport = startAgentTransport(mcp, {
                read: async (file, pick) => {
                    if (target) {
                        if (pick || (file !== undefined && file !== parseUri(target.document.uri).pathParts.join('/'))) {
                            throw new AgentEditError('Only the right-click share is available. Stop sharing before requesting another file.');
                        }
                        return target.read();
                    }
                    if (sharingManually || (!pick && file === undefined)) { throw new AgentEditError(noShare); }
                    const result = file === undefined ? await files.pickAndRead() : await files.read(file);
                    updateStatus();
                    return result;
                },
                replace: async (...args) => {
                    const shared = target ?? files.forRevision(args[0]);
                    const result = await shared.replace(...args);
                    if (target === shared) { updateStatus(); }
                    return result;
                },
            }, ready => {
                discovered = ready;
                updateStatus();
            }).catch(error => {
                transport = undefined;
                throw error;
            });
        }
        return transport;
    };
    const warmup = () => {
        void vscode.commands.executeCommand('setContext', ROOT_NAME + '.agentProject',
            available && vscode.workspace.isTrusted && files.workspaceRoot()?.scheme === ROOT_NAME);
        if (available && vscode.workspace.isTrusted &&
            vscode.workspace.workspaceFolders?.some(folder => folder.uri.scheme === ROOT_NAME)) {
            void connect().catch(() => {}); // Retry on an explicit share.
        }
    };
    warmup();
    const share = async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.document.uri.scheme !== ROOT_NAME) { return; }
        if (!available || !vscode.workspace.isTrusted) {
            void vscode.window.showWarningMessage('Agent editing requires a trusted Grok Build window with the Cursor MCP API.');
            return;
        }
        if (editor.selections.length !== 1) {
            void vscode.window.showWarningMessage('Select a single passage or clear the selection to share the file.');
            return;
        }
        const {document, selection} = editor;
        const version = document.version;
        stop();
        const request = generation;
        sharingManually = true;
        try {
            const vfs = await provider.prefetch(document.uri);
            if (request !== generation) { return; }
            if (document.isClosed || document.version !== version || !vfs.agentEditBasis(document)) {
                throw new Error('The editor is not synchronized.');
            }
            await connect();
            if (request !== generation) { return; }
            if (document.isClosed || document.version !== version || !vfs.agentEditBasis(document)) {
                throw new Error('The editor changed during registration.');
            }
            target = new AgentEditor(document, selection, vfs);
            updateStatus();
            try {
                await attachToAgentChat(document, selection, () => request === generation);
                // These commands acknowledge dispatch only, not rendering or sending.
                return 'chat-requested';
            } catch {
                if (request === generation && target) {
                    void vscode.window.showWarningMessage(
                        `Sharing ${target.label} via MCP. Could not add it to the chat draft. Ask the Agent to use overleaf_read.`,
                    );
                    return 'mcp-only';
                }
            }
        } catch {
            if (request !== generation) { return; }
            stop();
            void vscode.window.showWarningMessage('Could not share this editor. Check the Overleaf connection and wait for pending edits to sync.');
        }
    };
    const pickForChat = async () => {
        if (!available || !vscode.workspace.isTrusted) { return; }
        if (sharingManually) {
            void vscode.window.showWarningMessage('Stop the right-click share in the status bar before choosing another file.');
            return;
        }
        const request = generation;
        try {
            await connect();
            if (request !== generation) { return; }
            const document = await files.pickForChat();
            if (!document || request !== generation || !files.isShared(document)) { return; }
            updateStatus();
            await attachToAgentChat(document, undefined, () => request === generation && files.isShared(document));
            return 'chat-requested';
        } catch (error) {
            if (request !== generation) { return; }
            if (error instanceof AgentEditError) {
                void vscode.window.showWarningMessage(error.message);
            } else {
                void vscode.window.showWarningMessage('Could not add the Overleaf file. Check Agent chat and the sharing indicator.');
            }
        }
    };
    const close = (uri: vscode.Uri) => {
        if (target?.document.uri.toString() === uri.toString()) { stop(); }
        else if (files.close(uri)) { updateStatus(); }
    };
    return vscode.Disposable.from(
        vscode.commands.registerCommand(ROOT_NAME + '.pickAgentFile', pickForChat),
        vscode.commands.registerCommand(ROOT_NAME + '.shareWithAgent', share),
        vscode.commands.registerCommand(ROOT_NAME + '.stopAgentEditing', stop),
        vscode.workspace.onDidChangeTextDocument(event => {
            if (!target || target.document !== event.document) { return; }
            if (!target.observeChange(event)) { stop(); }
            else { updateStatus(); }
        }),
        vscode.workspace.onDidCloseTextDocument(document => close(document.uri)),
        vscode.window.tabGroups.onDidChangeTabs(event => {
            // Closing the last tab can precede disposal of the text model.
            const groups = vscode.window.tabGroups.all;
            for (const {input} of event.closed) {
                if (!(input instanceof vscode.TabInputText) || input.uri.scheme !== ROOT_NAME) { continue; }
                if (!groups.some(group => group.tabs.some(tab => tab.input instanceof vscode.TabInputText
                    && tab.input.uri.toString() === input.uri.toString()))) { close(input.uri); }
            }
        }),
        vscode.workspace.onDidGrantWorkspaceTrust(warmup),
        vscode.workspace.onDidChangeWorkspaceFolders(() => { stop(); warmup(); }),
        new vscode.Disposable(() => {
            stop();
            void transport?.then(server => server.dispose()).catch(() => {});
        }), status,
    );
}
