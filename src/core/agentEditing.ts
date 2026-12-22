import * as vscode from 'vscode';
import {randomUUID} from 'crypto';
import {readFileSync} from 'fs';
import {join} from 'path';
import {ROOT_NAME} from '../consts';
import {AgentEditError, AgentTools, CursorMcp, startAgentTransport} from './agentTransport';
import {hasUnsupportedOverleafTextInsertion} from './documentUpdate';
import {parseUri, RemoteFileSystemProvider, VirtualFileSystem} from './remoteFileSystemProvider';

type EditSession = Pick<VirtualFileSystem, 'agentEditBasis' | 'flushEditorChangesForPresence'>;

/** Share only the range chosen by the user, never a path supplied by a tool. */
export class AgentEditor implements AgentTools {
    private receipt?: {revision: string, version: number, basis: object, text: string};
    private editing = false;
    private range?: {start: number, end: number, version: number};

    constructor(
        readonly document: vscode.TextDocument,
        selection: vscode.Selection,
        private readonly session: EditSession,
    ) {
        if (!selection.isEmpty) {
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
export async function attachToAgentChat(document: vscode.TextDocument, selection: vscode.Selection, stillShared: () => boolean) {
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
    if (!selection.isEmpty) {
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
    if (selection.isEmpty && stillShared()) {
        await vscode.commands.executeCommand('composer.addfilestocomposer', document.uri, {useExactResource: true});
    }
}

export function registerAgentEditing(provider: RemoteFileSystemProvider): vscode.Disposable {
    const mcp = (vscode as typeof vscode & {cursor?: {mcp?: CursorMcp}}).cursor?.mcp;
    const available = Boolean(mcp?.registerServer && mcp.unregisterServer);
    void vscode.commands.executeCommand('setContext', ROOT_NAME + '.agentAvailable', available);
    let target: AgentEditor | undefined;
    let transport: ReturnType<typeof startAgentTransport> | undefined;
    let generation = 0;
    let discovered = false;
    let warning: NodeJS.Timeout | undefined;
    const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 20);
    status.command = ROOT_NAME + '.stopAgentEditing';
    status.name = 'Overleaf Agent sharing';
    const updateStatus = (shared: AgentEditor) => {
        const label = shared.label;
        const state = discovered ? '$(stop-circle) Sharing ' : '$(sync~spin) Waiting for MCP: ';
        status.text = state + label.replace(/\$\(/g, '\\$(');
        status.tooltip = (discovered
            ? 'Grok Build requested the Overleaf tools. Use overleaf_read and overleaf_replace.'
            : 'Waiting for Grok Build to request the Overleaf tools. Check MCP settings.')
            + '\n' + label + '\nClick to stop sharing. Remove chat attachments separately.';
        clearTimeout(warning);
        if (!discovered) {
            warning = setTimeout(() => {
                if (target === shared && !discovered) {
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
        clearTimeout(warning);
        status.hide();
    };
    const activeTarget = () => {
        if (!target) { throw new AgentEditError('No Overleaf text is currently shared.'); }
        return target;
    };
    // Agent conversations can snapshot the available tools before the first
    // share. Keep the tool names stable, but revoke access immediately on stop.
    const connect = () => {
        if (!mcp || !vscode.workspace.isTrusted) { throw new Error('Grok Build MCP unavailable'); }
        if (!transport) {
            transport = startAgentTransport(mcp, {
                read: () => activeTarget().read(),
                replace: async (...args) => {
                    const shared = activeTarget();
                    const result = await shared.replace(...args);
                    if (target === shared) { updateStatus(shared); }
                    return result;
                },
            }, ready => {
                discovered = ready;
                if (target) { updateStatus(target); }
            }).catch(error => {
                transport = undefined;
                throw error;
            });
        }
        return transport;
    };
    const warmup = () => {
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
        const request = ++generation;
        target = undefined;
        clearTimeout(warning);
        status.hide();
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
            updateStatus(target);
            status.show();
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
    return vscode.Disposable.from(
        vscode.commands.registerCommand(ROOT_NAME + '.shareWithAgent', share),
        vscode.commands.registerCommand(ROOT_NAME + '.stopAgentEditing', stop),
        vscode.workspace.onDidChangeTextDocument(event => {
            if (!target || target.document !== event.document) { return; }
            if (!target.observeChange(event)) { stop(); }
            else { updateStatus(target); }
        }),
        vscode.workspace.onDidCloseTextDocument(document => { if (target?.document === document) { stop(); } }),
        vscode.workspace.onDidGrantWorkspaceTrust(warmup),
        vscode.workspace.onDidChangeWorkspaceFolders(warmup),
        new vscode.Disposable(() => {
            stop();
            void transport?.then(server => server.dispose()).catch(() => {});
        }), status,
    );
}
