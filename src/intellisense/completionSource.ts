import * as vscode from 'vscode';
import {ROOT_NAME} from '../consts';
import {DocumentEntity, FileEntity, VirtualFileSystem, parseUri} from '../core/remoteFileSystemProvider';

export function openProjectDocuments(current: vscode.TextDocument) {
    const {identifier, pathParts} = parseUri(current.uri);
    const open = new Map<string, vscode.TextDocument>();
    for (const doc of vscode.workspace.textDocuments) {
        if (doc.uri.scheme !== ROOT_NAME || doc.isClosed) { continue; }
        const parsed = parseUri(doc.uri);
        if (parsed.identifier === identifier) { open.set(parsed.pathParts.join('/'), doc); }
    }
    open.set(pathParts.join('/'), current);
    return open;
}

// Open buffers take precedence over server snapshots. File references have
// no remoteCache, so share concurrent reads until a filesystem notification.
export class CompletionIndex<T> {
    private readonly documents = new WeakMap<FileEntity, {text: string, value: T}>();
    private files = new WeakMap<FileEntity, Promise<T>>();

    constructor(private readonly parse: (text: string) => T) {}

    invalidateFiles() {
        this.files = new WeakMap();
    }

    async read(vfs: VirtualFileSystem, path: string, entity: FileEntity, editor?: vscode.TextDocument) {
        const source = editor?.getText() ?? (entity as DocumentEntity).remoteCache;
        if (source !== undefined) {
            const cached = this.documents.get(entity);
            if (cached?.text === source) { return cached.value; }
            const value = this.parse(source);
            this.documents.set(entity, {text: source, value});
            return value;
        }
        const files = this.files;
        const pending = files.get(entity);
        if (pending) { return pending; }
        const load = vfs.openFile(vfs.pathToUri(path), 'index').then(bytes => {
            const text = new TextDecoder().decode(bytes);
            const value = this.parse(text);
            if (entity._type === 'doc') { this.documents.set(entity, {text, value}); }
            return value;
        });
        files.set(entity, load);
        try {
            return await load;
        } catch (error) {
            files.delete(entity);
            throw error;
        } finally {
            if (entity._type === 'doc') { files.delete(entity); }
        }
    }
}
