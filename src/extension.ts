import * as vscode from 'vscode';
import { ROOT_NAME, ELEGANT_NAME } from './consts';

import { RemoteFileSystemProvider, VirtualFileSystem } from './core/remoteFileSystemProvider';
import { registerAgentEditing } from './core/agentEditing';
import { ProjectManagerProvider } from './core/projectManagerProvider';
import { PdfViewEditorProvider } from './core/pdfViewEditorProvider';
import { CompileManager } from './compile/compileManager';
import { LangIntellisenseProvider } from './intellisense';
import { LocalReplicaSCMProvider } from './scm/localReplicaSCM';

let activeRemoteFileSystemProvider: RemoteFileSystemProvider | undefined;

// Native whole-line copy marks the clipboard for insertion above the target
// line. Copy only the line text, leaving paste, undo and OT to the editor.
export function copyLineAsText(editor: vscode.TextEditor | undefined, clipboard: vscode.Clipboard) {
    if (!editor || editor.document.uri.scheme !== ROOT_NAME
        || editor.selections.length !== 1 || !editor.selection.isEmpty) {
        return vscode.commands.executeCommand('editor.action.clipboardCopyAction');
    }
    const line = editor.document.lineAt(editor.selection.active.line);
    return clipboard.writeText(line.text || '\n');
}

export function activate(context: vscode.ExtensionContext) {
    // Register: [core] RemoteFileSystemProvider
    const remoteFileSystemProvider = new RemoteFileSystemProvider(context);
    activeRemoteFileSystemProvider = remoteFileSystemProvider;
    context.subscriptions.push(registerAgentEditing(remoteFileSystemProvider));
    context.subscriptions.push(vscode.commands.registerCommand(ROOT_NAME + '.copyLineAsText',
        () => copyLineAsText(vscode.window.activeTextEditor, vscode.env.clipboard)));
    context.subscriptions.push( ...remoteFileSystemProvider.triggers );

    // Register: [core] ProjectManagerProvider on Activitybar
    const projectManagerProvider = new ProjectManagerProvider(context);
    context.subscriptions.push( ...projectManagerProvider.triggers );

    // Register: [core] PdfViewEditorProvider
    const pdfViewEditorProvider = new PdfViewEditorProvider(context);
    context.subscriptions.push( ...pdfViewEditorProvider.triggers );

    // Register: [compile] CompileManager on Statusbar
    const compileManager = new CompileManager(remoteFileSystemProvider);
    context.subscriptions.push( ...compileManager.triggers );

    // Register: [intellisense] LangIntellisenseProvider
    const langIntellisenseProvider = new LangIntellisenseProvider(context, remoteFileSystemProvider);
    context.subscriptions.push( ...langIntellisenseProvider.triggers );

    // Start only after the PDF provider and compile commands are registered.
    // Do not await restoration from activate: VS Code may need activation to
    // finish before it can resolve an existing custom editor.
    context.subscriptions.push(pdfViewEditorProvider.restoreOpenEditors());

    // activate vfs for local replica
    LocalReplicaSCMProvider.readSettings()
    .then(async setting => {
        if (setting?.uri) {
            const uri = vscode.Uri.parse(setting.uri);
            if (uri.scheme===ROOT_NAME) {
                // activate vfs
                const vfs = (await (await vscode.commands.executeCommand('remoteFileSystem.prefetch', uri))) as VirtualFileSystem;
                await vfs.init();
                vscode.commands.executeCommand('setContext', `${ROOT_NAME}.activate`, true);
                // activate compile & preview
                if (setting?.enableCompileNPreview) {
                    vscode.commands.executeCommand('setContext', `${ROOT_NAME}.activateCompile`, true);
                }
            }
        }
    });
}

export async function deactivate() {
    await Promise.all([
        vscode.commands.executeCommand('setContext', `${ROOT_NAME}.activate`, false),
        vscode.commands.executeCommand('setContext', `${ROOT_NAME}.activateCompile`, false),
        activeRemoteFileSystemProvider?.flushProvenance(),
    ]);
    activeRemoteFileSystemProvider = undefined;
}
