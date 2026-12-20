import * as vscode from 'vscode';
import {randomUUID} from 'crypto';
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

export function registerAgentEditing(provider: RemoteFileSystemProvider): vscode.Disposable {
    const mcp = (vscode as typeof vscode & {cursor?: {mcp?: CursorMcp}}).cursor?.mcp;
    void vscode.commands.executeCommand('setContext', ROOT_NAME + '.agentAvailable',
        Boolean(mcp?.registerServer && mcp.unregisterServer));
    let target: AgentEditor | undefined;
    let transport: ReturnType<typeof startAgentTransport> | undefined;
    let generation = 0;
    const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 20);
    status.command = ROOT_NAME + '.stopAgentEditing';
    status.tooltip = 'Stop sharing with the Grok Build Agent';
    const stop = () => {
        generation++;
        target = undefined;
        status.hide();
        void transport?.then(server => server.dispose()).catch(() => {});
        transport = undefined;
    };
    const share = async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.document.uri.scheme !== ROOT_NAME) { return; }
        if (!mcp?.registerServer || !mcp.unregisterServer || !vscode.workspace.isTrusted) {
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
        status.hide();
        try {
            const vfs = await provider.prefetch(document.uri);
            if (request !== generation) { return; }
            if (document.isClosed || document.version !== version || !vfs.agentEditBasis(document)) {
                throw new Error('The editor is not synchronized.');
            }
            transport ??= startAgentTransport(mcp, {
                read: () => target!.read(),
                replace: (...args) => target!.replace(...args),
            });
            const starting = transport;
            await starting;
            if (request !== generation) { return; }
            if (document.isClosed || document.version !== version || !vfs.agentEditBasis(document)) {
                throw new Error('The editor changed during registration.');
            }
            target = new AgentEditor(document, selection, vfs);
            status.text = selection.isEmpty ? '$(stop-circle) Sharing Overleaf file' : '$(stop-circle) Sharing Overleaf selection';
            status.show();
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
            if (target && !target.observeChange(event)) { stop(); }
        }),
        vscode.workspace.onDidCloseTextDocument(document => { if (target?.document === document) { stop(); } }),
        new vscode.Disposable(stop), status,
    );
}
