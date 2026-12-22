import * as vscode from 'vscode';
import { OUTPUT_FOLDER_NAME, ROOT_NAME } from '../consts';
import { SnippetItemSchema } from '../api/base';
import { IntellisenseProvider } from '.';
import { DocumentEntity, RemoteFileSystemProvider, VirtualFileSystem, parseUri } from '../core/remoteFileSystemProvider';
import { Citation, citationArgument, parseBibItems, parseBibTeX } from './citations';
import { CompletionIndex, openProjectDocuments } from './completionSource';
import { keyRank } from './completionKeys';
import { indexTex, labelKind, referenceArgument, referenceSort, TexLabel } from './references';
import { TexDocumentSymbolProvider, resolvePathFromFile } from './texDocumentSymbolProvider';

type SnippetItemMap = {[K:string]: SnippetItemSchema};
type FilePathCompletionType = 'text' | 'image' | 'bib';

export class CommandCompletionProvider extends IntellisenseProvider implements vscode.CompletionItemProvider {
    protected readonly contextPrefix = [['']];
    private constantData?: SnippetItemMap;
    private customData: {
        [K:string]: {
            metadata: SnippetItemMap,
            commands: Map<string, SnippetItemMap>,
        }
    } = {};

    constructor(
        protected readonly vfsm: RemoteFileSystemProvider,
        private readonly extensionUri: vscode.Uri) {
        super(vfsm);
    }

    protected get contextRegex() {
        return /\\\w*/;
    }

    private async loadJson(path: string) {
        const uri = vscode.Uri.joinPath(this.extensionUri, path);
        const data = (await vscode.workspace.fs.readFile(uri)).toString();
        return JSON.parse(data);
    }

    private async loadMetadata(uri: vscode.Uri): Promise<SnippetItemMap> {
        const vfs = await this.vfsm.prefetch(uri);
        const res = await vfs.metadata().catch(() => undefined);
        if (res===undefined) { return {}; };

        let metadata:SnippetItemMap = {};
        Object.values(res).forEach((data) => {
            Object.values(data.packages).forEach((items) => {
                items.forEach(item => {
                    const {caption,snippet,meta,score} = item;
                    metadata[caption] = {caption, snippet, meta, score};
                });
            });
        });

        return metadata;
    }

    private async loadCommands(uri: vscode.Uri): Promise<SnippetItemMap> {
        const regex = /\\(?:newcommand|renewcommand)\{\\(\w+)\}(\[(\d)\])?(\[(\d)\])?/g;
        const vfs = await this.vfsm.prefetch(uri);
        const content = new TextDecoder().decode( await vfs.openFile(uri, 'index') );

        let commands: SnippetItemMap = {};
        let match: RegExpExecArray | null;
        while (match = regex.exec(content)) {
            const caption = match[1];
            const argc = Number(match[3]) || 0;
            let args = '';
            for (let i=1; i<=argc; i++) {
                args += `{$${i}}`;
            }
            const title = `\\${caption}${'{}'.repeat(argc)}`;
            const snippet = `\\${caption}${args}`;
            const meta = 'cmd';
            const score = 0.1;
            commands[title] = {caption, snippet, meta, score};
        }

        return commands;
    }

    private async reloadCommands(uri: vscode.Uri): Promise<Map<string, SnippetItemMap>> {
        const vfs = await this.vfsm.prefetch(uri);
        const rootFiles = await vfs.list(vfs.pathToUri('/'));

        let commands: Map<string, SnippetItemMap> = new Map();
        for (const [name, type] of rootFiles) {
            if (type===vscode.FileType.File && name.endsWith('.tex')) {
                const custom = await this.loadCommands(vfs.pathToUri(name)).catch(() => undefined);
                if (custom) { commands.set(name, custom); }
            }
        }
        return commands;
    }

    private async load(uri: vscode.Uri, force: boolean = false) {
        if (this.constantData===undefined) {
            this.constantData = {};
            const snippetsArray = await this.loadJson('data/latex/top-hundred-snippets.json') as any[];
            for (const item of snippetsArray) {
                const {caption,snippet,meta,score} = item;
                this.constantData[caption] = {caption, snippet, meta, score};
            }
        }

        const {identifier} = parseUri(uri);
        if (this.customData[identifier]===undefined || force) {
            this.customData[identifier] = {
                metadata: await this.loadMetadata(uri) || {},
                commands: await this.reloadCommands(uri) || {},
            };
        }
    }

    private async getCompletionItems(uri:vscode.Uri, partial:string, wholeRange:vscode.Range): Promise<vscode.CompletionItem[]> {
        await this.load(uri);
        const {identifier} = parseUri(uri);

        let commands:SnippetItemMap = {};
        this.customData[identifier].commands.forEach((item) => {
            commands = {...item, ...commands};
        });

        const snippets = {
                    ...this.constantData,
                    ...this.customData[identifier].metadata,
                    ...commands,
                };
        return Object.entries(snippets)
                .map(([key, value]) => {
                    const item = new vscode.CompletionItem(key, vscode.CompletionItemKind.Method);
                    item.insertText = new vscode.SnippetString(value.snippet);
                    item.additionalTextEdits = [vscode.TextEdit.delete(wholeRange)];
                    if (/\\[a-z]*cite[a-z]*\*?\{\$1\}/i.test(value.snippet)) {
                        item.command = {command: 'editor.action.triggerSuggest', title: 'Suggest citations'};
                    } else if (/\\(?:eq)?ref\*?\{(?:\$1|\$\{1(?::[^}]*)?\})\}/i.test(value.snippet)) {
                        item.command = {command: 'editor.action.triggerSuggest', title: 'Suggest labels'};
                    }
                    item.detail = value.meta;
                    item.sortText = value.score.toFixed(15).toString();
                    return item;
                });
    }

    provideCompletionItems(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken, context: vscode.CompletionContext): vscode.ProviderResult<vscode.CompletionItem[]> {
        const wordRange = document.getWordRangeAtPosition(position, this.contextRegex);
        if (wordRange) {
            const partial = document.getText(wordRange);
            const pos = partial.search(/\\/); 
            const delRange = pos !== -1 ? new vscode.Range(wordRange.start.translate(0,pos), wordRange.start.translate(0, pos + 1)) : wordRange;
            return this.getCompletionItems(document.uri, partial, delRange);
        }
        return Promise.resolve([]);
    }

    get triggers(): vscode.Disposable[] {
        return [
            vscode.languages.registerCompletionItemProvider(this.selector, this, '\\'),
            // trigger on document save
            vscode.workspace.onDidSaveTextDocument(async doc => {
                if (doc.uri.scheme === ROOT_NAME && doc.uri.path.endsWith('.tex')) {
                    const {identifier} = parseUri(doc.uri);
                    const commands = await this.loadCommands(doc.uri);
                    this.customData[identifier]?.commands.set(doc.uri.path, commands);
                }
            }),
        ];
    }
}

export class ConstantCompletionProvider extends IntellisenseProvider implements vscode.CompletionItemProvider {
    private readonly constantData = new Array(4);
    protected readonly contextPrefix = [
        // group 0, class names
        ['documentclass'],
        // group 1, bibliography styles
        ['bibliographystyle'],
        // group 2, environments
        ['begin'],
        // group 3, package names
        ['usepackage'],
    ];

    constructor(
        protected readonly vfsm: RemoteFileSystemProvider,
        private readonly extensionUri: vscode.Uri) {
        super(vfsm);
    }

    private async loadJson(path: string) {
        const uri = vscode.Uri.joinPath(this.extensionUri, path);
        const data = (await vscode.workspace.fs.readFile(uri)).toString();
        return JSON.parse(data);
    }

    private async load(idx: number, force: boolean = false) {
        if (!force && this.constantData[idx]!==undefined) { return; }
        switch (idx) {
            case 0:
                const classNames = await this.loadJson('data/latex/class-names.json') as string[];
                this.constantData[0] = classNames;
                break;
            case 1:
                const bibStyles = (await this.loadJson('data/latex/bibliography-styles.json') as any)['biblatex'] as string[];
                this.constantData[1] = bibStyles;
                break;
            case 3:
                const packageNames = await this.loadJson('data/latex/package-names.json') as string[];
                this.constantData[3] = packageNames;
                break;
            case 2:
                const environments = await this.loadJson('data/latex/environments.json') as any;
                this.constantData[2] = environments['expanded'] as {[K:string]:string};
                (environments['common'] as string[]).forEach(x => {
                    this.constantData[2][x] = `\\begin{${x}}\n\t$1\n\\end{${x}}`;
                });
                break;
            default:
                break;
        }
    }

    private parseMatch(match: RegExpMatchArray) {
        const keywords = match.slice(1, -1);
        const partial = match.at(-1) as string;
        const index = keywords.findIndex(x => x!==undefined);
        const length = match[0].length;
        return {index, partial, length};
    }

    private async getCompletionItems(idx: number, partial:string, wordRange:vscode.Range, wholeRange:vscode.Range): Promise<vscode.CompletionItem[]> {
        await this.load(idx);
        const constants = this.constantData[idx];
        switch (idx) {
            case 0:case 1:case 3:
                return (constants as string[])
                        .map(x => new vscode.CompletionItem(x, vscode.CompletionItemKind.Module));
            case 2:
                return Object.entries(constants as {[K:string]:string})
                        .filter(([key, value]) => key.startsWith(partial))
                        .map(([key, value]) => {
                            const item = new vscode.CompletionItem(key, vscode.CompletionItemKind.Snippet);
                            item.insertText = new vscode.SnippetString(value);
                            item.range = wordRange;
                            item.additionalTextEdits = [vscode.TextEdit.delete(wholeRange)];
                            return item;
                        });
            default:
                return [];
        }
    }

    provideCompletionItems(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken, context: vscode.CompletionContext): vscode.ProviderResult<vscode.CompletionItem[]> {
        const wordRange = document.getWordRangeAtPosition(position, this.contextRegex);
        if (wordRange) {
            const match = document.getText(wordRange).match(this.contextRegex);
            const {index, partial, length} = this.parseMatch(match as RegExpMatchArray);
            const afterRange = new vscode.Range(position, wordRange.end);
            const wholeRange = new vscode.Range(wordRange.start, wordRange.start.translate(0, length-1));
            return this.getCompletionItems(index, partial, afterRange, wholeRange);
        }
        return Promise.resolve([]);
    }

    get triggers(): vscode.Disposable[] {
        return [
            vscode.languages.registerCompletionItemProvider(this.selector, this, '{'),
        ];
    }
}

export class FilePathCompletionProvider extends IntellisenseProvider implements vscode.CompletionItemProvider, vscode.DocumentLinkProvider {
    private readonly fileRegex:{[K in FilePathCompletionType]:RegExp} = {
        'text': /\.(?:tex|txt)$/,
        'image': /\.(eps|jpe?g|gif|png|tiff?|pdf|svg)$/,
        'bib': /\.bib$/
    };
    protected readonly contextPrefix = [
        // group 0: text file
        ['include', 'input'],
        // group 1: image file
        ['includegraphics'],
        // group 2: bib file
        ['bibliography', 'addbibresource'],
    ];

    private parseMatch(match: RegExpMatchArray) {
        const keywords = match.slice(1, -1);
        const path = match.at(-1) as string;
        const [type,postfix]: [FilePathCompletionType,string] = (()=>{
            if (keywords[0]) {
                return path.endsWith('.tex') ? ['text', ''] : ['text', '.tex'];
            }
            if (keywords[2]) {
                return path.endsWith('.bib') ? ['bib', ''] : ['bib', '.bib'];
            }
            return ['image', ''];
        })();
        const offset = '\\'.length
                        + (keywords[0]||keywords[1]||keywords[2]||'').length
                        + (keywords.at(-1)||'').length
                        +'{'.length;
        return {path, type, offset, postfix};
    }

    private async getCompletionItems(uri:vscode.Uri, path: string, type: FilePathCompletionType): Promise<vscode.CompletionItem[]> {
        const matches = path.split(/(.*)\/([^\/]*)/);
        const [parent, child] = (()=>{
            if (matches.length === 1) {
                return ['', matches[0]];
            } else {
                return [matches[1], matches[2]];
            }
        })();
        const _regex = this.fileRegex[type];

        const vfs = await this.vfsm.prefetch(uri);
        const parentUri = vfs.pathToUri( ...parent.split('/') );
        const files = await vfs.list(parentUri);

        return files.map(([name, _type]) => {
            if (_type===vscode.FileType.Directory && name!==OUTPUT_FOLDER_NAME) {
                const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.Folder);
                item.sortText = '\0' + name;
                return item;
            } else if (_regex.test(name)) {
                const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.File);
                item.sortText = '\0' + name;
                return item;
            }
        }).filter(x => x) as vscode.CompletionItem[];
    }

    private async getDocumentLinks(uri:vscode.Uri, document: vscode.TextDocument): Promise<vscode.DocumentLink[]> {
        const text = document.getText();
        const regex = new RegExp(this.contextRegex, 'mg');
        const vfs = await this.vfsm.prefetch(uri);

        const links:vscode.DocumentLink[] = [];
        let match: RegExpExecArray | null;
        while (match = regex.exec(text)) {
            const {path,offset,postfix} = this.parseMatch(match);
            const uri = vfs.pathToUri(path + postfix);
            try {
                await vfs.resolve(uri);
                const range = new vscode.Range(
                    document.positionAt(match.index + offset),
                    document.positionAt(match.index + offset + path.length)
                );
                links.push(new vscode.DocumentLink(range, uri));
            } catch {}
        }
        return links;
    }

    provideCompletionItems(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken, context: vscode.CompletionContext): vscode.ProviderResult<vscode.CompletionItem[]> {
        const wordRange = document.getWordRangeAtPosition(position, this.contextRegex);
        if (wordRange) {
            const match = document.getText(wordRange).match(this.contextRegex);
            const {path, type} = this.parseMatch(match as RegExpMatchArray);
            return this.getCompletionItems(document.uri, path, type);
        }
        return Promise.resolve([]);
    }

    provideDocumentLinks(document: vscode.TextDocument, token: vscode.CancellationToken): vscode.ProviderResult<vscode.DocumentLink[]> {
        return this.getDocumentLinks(document.uri, document);
    }

    get triggers(): vscode.Disposable[] {
        const selector = {...this.selector, pattern: '**/*.{tex,txt}'};
        return [
            // register completion provider
            vscode.languages.registerCompletionItemProvider(selector, this, '{', '/'),
            // register document link provider
            vscode.languages.registerDocumentLinkProvider(selector, this),
        ];
    }
}

export class ReferenceCompletionProvider extends IntellisenseProvider implements vscode.CompletionItemProvider {
    protected readonly contextPrefix = [];
    private readonly bibIndex = new CompletionIndex(parseBibTeX);
    private readonly texIndex = new CompletionIndex(indexTex);
    private metadataCache = new WeakMap<VirtualFileSystem, {until: number, data: ReturnType<VirtualFileSystem['metadata']>}>();

    constructor(vfsm: RemoteFileSystemProvider, private readonly texSymbolProvider: TexDocumentSymbolProvider) {
        super(vfsm);
    }

    private async citations(document: vscode.TextDocument, token: vscode.CancellationToken) {
        const vfs = await this.vfsm.prefetch(document.uri);
        await vfs.init();
        const open = openProjectDocuments(document);

        // The outline may not have run yet. The VFS already has a project tree,
        // including nested folders and externally linked bibliography files.
        const files = vfs.walk(e => (e._type === 'doc' || e._type === 'file') && /\.bib$/i.test(e.name));
        const declared = new Set(this.texSymbolProvider.bibPathsFor(document.uri));
        const linked = files.filter(file => declared.has(file.path.slice(1)));
        const sources = declared.size > 0 && linked.length === declared.size ? linked : files;
        const entries = new Map<string, Citation>();
        for (const {entity, path} of sources) {
            if (token.isCancellationRequested) { return []; }
            const name = path.slice(1);
            const results = await this.bibIndex.read(vfs, name, entity, open.get(name)).catch(() => []);
            for (const entry of results) {
                if (!entries.has(entry.key)) { entries.set(entry.key, entry); }
            }
        }
        if (!entries.size && !token.isCancellationRequested) {
            try {
                const uri = vfs.pathToUri(OUTPUT_FOLDER_NAME, 'output.bbl');
                const bbl = new TextDecoder().decode(await vfs.openFile(uri, 'index'));
                for (const entry of parseBibItems(bbl)) { entries.set(entry.key, entry); }
            } catch { /* The first compilation may not have run yet. */ }
        }
        return [...entries.values()];
    }

    private async remainingMetadata(vfs: VirtualFileSystem, hasLocalResults: boolean) {
        let cached = this.metadataCache.get(vfs);
        if (!cached || cached.until < Date.now()) {
            cached = {until: Date.now() + 30000, data: vfs.metadata().catch(() => undefined)};
            this.metadataCache.set(vfs, cached);
        }
        if (!hasLocalResults) { return cached.data; }
        // Don't hold local suggestions behind a slow metadata request. The next
        // keystroke reuses the same promise and picks up any additional labels.
        let timer: NodeJS.Timeout | undefined;
        try {
            return await Promise.race([
                cached.data,
                new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 120); }),
            ]);
        } finally {
            clearTimeout(timer);
        }
    }

    private async references(document: vscode.TextDocument, token: vscode.CancellationToken,
        arg: NonNullable<ReturnType<typeof referenceArgument>>, range: vscode.Range) {
        const vfs = await this.vfsm.prefetch(document.uri);
        await vfs.init();
        const current = parseUri(document.uri).pathParts.join('/');
        const open = openProjectDocuments(document);
        const files = new Map(vfs.walk(e => (e._type === 'doc' || e._type === 'file') && /\.(tex|ltx|ctx)$/i.test(e.name))
            .map(({entity, path}) => [path.slice(1), entity]));
        const root = vfs.getRootDocName().replace(/^\//, '');
        const queue = new Set([current, root]);
        // Use other local snapshots immediately. Do not join every document
        // in a project just because the user typed a reference.
        for (const [path, entity] of files) {
            if (open.has(path) || (entity as DocumentEntity).remoteCache !== undefined) { queue.add(path); }
        }
        const indexed = new Set<string>();
        const seen = new Set<string>();
        const items: vscode.CompletionItem[] = [];
        const add = (label: TexLabel, path: string) => {
            const {key, kind, preview, line} = label;
            if (arg.used.has(key) || seen.has(key)) { return; }
            const sort = referenceSort(label, path, current, arg.prefix, arg.prefer);
            if (sort === undefined) { return; }
            seen.add(key);
            const location = path ? path + (line ? ':' + line : '') : 'Overleaf';
            const item = new vscode.CompletionItem({
                label: key, detail: ' · ' + kind, description: preview || location,
            }, vscode.CompletionItemKind.Reference);
            item.range = range;
            item.insertText = key;
            item.filterText = arg.prefix || key;
            item.sortText = sort;
            item.detail = location;
            if (preview) { item.documentation = new vscode.MarkdownString().appendCodeblock(preview, 'latex'); }
            items.push(item);
        };

        // Iteration over a Set also visits newly discovered includes, once each.
        for (const path of queue) {
            if (token.isCancellationRequested) { return []; }
            const entity = files.get(path);
            if (!entity) { continue; }
            const index = await this.texIndex.read(vfs, path, entity, open.get(path)).catch(() => undefined);
            if (!index) { continue; }
            indexed.add(entity._id);
            indexed.add(path);
            for (const label of index.labels) { add(label, path); }
            for (const child of index.includes) {
                for (const base of [path, root, '']) {
                    const name = resolvePathFromFile(base, child, '.tex');
                    if (files.has(name)) { queue.add(name); break; }
                }
            }
        }

        // Metadata can lag an edit. Only use it for files without a current snapshot.
        if (!token.isCancellationRequested && (!files.size || [...files.values()].some(file => !indexed.has(file._id)))) {
            const metadata = await this.remainingMetadata(vfs, items.length > 0);
            const paths = new Map([...files].map(([path, file]) => [file._id, path]));
            for (const [id, data] of Object.entries(metadata ?? {})) {
                if (indexed.has(id) || indexed.has(id.replace(/^\//, ''))) { continue; }
                for (const key of data.labels ?? []) {
                    add({key, kind: labelKind(key), preview: '', line: 0}, paths.get(id) ?? '');
                }
            }
        }
        return token.isCancellationRequested ? [] : new vscode.CompletionList(items, true);
    }

    async provideCompletionItems(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken) {
        const start = new vscode.Position(Math.max(0, position.line - 8), 0);
        const before = document.getText(new vscode.Range(start, position));
        const after = document.lineAt(position).text.slice(position.character);
        const arg = /cite/i.test(before) ? citationArgument(before, after) : undefined;
        if (arg) {
            const range = new vscode.Range(position.translate(0, -arg.prefix.length), position.translate(0, arg.suffix.length));
            const entries = await this.citations(document, token);
            if (token.isCancellationRequested) { return []; }
            const items: vscode.CompletionItem[] = [];
            for (const entry of entries) {
                if (arg.used.has(entry.key)) { continue; }
                const {key, author, title, year, publication, doi, eprint} = entry;
                const fields = [key, title, author, year, publication, doi, eprint].filter(Boolean) as string[];
                const score = keyRank(fields, arg.prefix);
                if (score === undefined) { continue; }
                const item = new vscode.CompletionItem({
                    label: key,
                    detail: year ? ' (' + year + ')' : undefined,
                    description: title || author,
                }, vscode.CompletionItemKind.Reference);
                item.range = range;
                item.insertText = key;
                item.detail = [author, publication, year].filter(Boolean).join(' · ');
                item.documentation = [title, author, [publication, year].filter(Boolean).join(' '),
                    doi && 'DOI ' + doi, eprint && 'arXiv ' + eprint].filter(Boolean).join('\n');
                // Keep metadata hits even when the typed fragment isn't in the key.
                item.filterText = arg.prefix || key;
                item.sortText = score + key.toLowerCase();
                items.push(item);
            }
            return new vscode.CompletionList(items, true);
        }

        if (!/ref/i.test(before)) { return []; }
        const ref = referenceArgument(before, after);
        if (!ref) { return []; }
        const range = new vscode.Range(position.translate(0, -ref.prefix.length), position.translate(0, ref.suffix.length));
        return this.references(document, token, ref, range);
    }

    get triggers(): vscode.Disposable[] {
        return [
            vscode.languages.registerCompletionItemProvider(this.selector, this, '{', ',', ' ', ':'),
            this.vfsm.onDidChangeFile(events => {
                if (events.some(event => /\.bib$/i.test(event.uri.path))) { this.bibIndex.invalidateFiles(); }
                if (events.some(event => /\.(tex|ltx|ctx)$/i.test(event.uri.path))) {
                    this.texIndex.invalidateFiles();
                    if (events.some(event => event.type !== vscode.FileChangeType.Changed)) {
                        this.metadataCache = new WeakMap();
                    }
                }
            }),
        ];
    }
}
