/* eslint-disable @typescript-eslint/naming-convention */
import {strict as assert} from 'assert';
import {createConnection} from 'net';
import {createInterface} from 'readline';
import {SocketRequestError} from '../api/socketRequest';
import {RealtimeFatalError} from '../api/socketio';
import {
    DocumentProvenanceIdentity,
    DocumentProvenanceStore,
    ProvenanceStorage,
} from '../core/documentProvenance';
import {HistoryOtSession} from '../core/historyOtSession';
import {
    applyHistoryOtOperations,
    getVisibleHistoryOtText,
    parseHistoryOtOperations,
    parseHistoryOtSnapshot,
    serializeHistoryOtSnapshot,
} from '../core/historyOt';

type RemoteModule = typeof import('../core/remoteFileSystemProvider');

interface ModuleLoader {
    _load(request: string, parent: NodeModule | null, isMain: boolean): unknown,
}

class DisposableStub {
    constructor(private readonly callback?: () => void) {}
    dispose(): void { this.callback?.(); }
    static from(...items: DisposableStub[]): DisposableStub {
        return new DisposableStub(() => items.forEach(item => item.dispose()));
    }
}

class EventEmitterStub {
    readonly event = () => new DisposableStub();
    fire(): void {}
    dispose(): void {}
}

class FileSystemErrorStub extends Error {
    static Unavailable(message?: string): FileSystemErrorStub {
        return new FileSystemErrorStub(message ?? 'Unavailable');
    }
    static NoPermissions(message?: string): FileSystemErrorStub {
        return new FileSystemErrorStub(message ?? 'NoPermissions');
    }
    static FileNotFound(): FileSystemErrorStub {
        return new FileSystemErrorStub('FileNotFound');
    }
    static FileExists(): FileSystemErrorStub {
        return new FileSystemErrorStub('FileExists');
    }
}

class ValueStub {
    constructor(..._args: unknown[]) {}
}

class RangeStub {
    constructor(readonly start: number, readonly end: number) {}
}

class WorkspaceEditStub {
    readonly replacements: Array<{
        uri: TestUri,
        range: RangeStub,
        text: string,
    }> = [];
    replace(uri: TestUri, range: RangeStub, text: string): void {
        this.replacements.push({uri, range, text});
    }
}

const openTextDocuments: any[] = [];

const vscodeStub = {
    Disposable: DisposableStub,
    EventEmitter: EventEmitterStub,
    FileSystemError: FileSystemErrorStub,
    FileType: {File: 1, Directory: 2},
    FilePermission: {Readonly: 1},
    FileChangeType: {Changed: 1, Created: 2, Deleted: 3},
    StatusBarAlignment: {Left: 1, Right: 2},
    TreeItemCollapsibleState: {None: 0},
    UIKind: {Desktop: 1},
    ProgressLocation: {Notification: 1},
    env: {uiKind: 1},
    l10n: {
        t: (message: string, values?: Record<string, unknown>) => message.replace(
            /\{([^}]+)\}/g,
            (_match, key: string) => String(values?.[key] ?? `{${key}}`),
        ),
    },
    TreeItem: ValueStub,
    ThemeIcon: ValueStub,
    ThemeColor: ValueStub,
    MarkdownString: ValueStub,
    Hover: ValueStub,
    Range: RangeStub,
    WorkspaceEdit: WorkspaceEditStub,
    Position: ValueStub,
    Selection: ValueStub,
    RelativePattern: ValueStub,
    Uri: {
        joinPath: (base: TestUri, ...parts: string[]) => makeUri(`${base.path}/${parts.join('/')}`),
        file: (path: string) => makeUri(path, 'file'),
        parse: (value: string) => makeUri(value),
        from: (parts: {scheme?: string, authority?: string, path?: string, query?: string}) =>
            makeUri(parts.path ?? '/', parts.scheme, parts.authority, parts.query),
    },
    workspace: {
        workspaceFolders: undefined,
        textDocuments: openTextDocuments,
        fs: {writeFile: async (..._args: any[]) => {}},
        applyEdit: async (..._args: any[]) => false,
        getConfiguration: () => ({get: (_key: string, fallback: unknown) => fallback}),
        onDidOpenTextDocument: () => new DisposableStub(),
        onDidChangeTextDocument: () => new DisposableStub(),
        onWillSaveTextDocument: () => new DisposableStub(),
        onDidSaveTextDocument: () => new DisposableStub(),
        onDidCloseTextDocument: () => new DisposableStub(),
        registerFileSystemProvider: () => new DisposableStub(),
        registerTextDocumentContentProvider: (..._args: any[]) => new DisposableStub(),
        createFileSystemWatcher: () => ({
            onDidCreate: () => new DisposableStub(),
            onDidChange: () => new DisposableStub(),
            onDidDelete: () => new DisposableStub(),
            dispose: () => {},
        }),
    },
    window: {
        tabGroups: {onDidChangeTabs: () => new DisposableStub()},
        activeTextEditor: undefined as any,
        showErrorMessage: async (..._args: any[]): Promise<any> => undefined,
        showWarningMessage: async (..._args: any[]): Promise<any> => undefined,
        showInformationMessage: async (..._args: any[]): Promise<any> => undefined,
        showSaveDialog: async (..._args: any[]): Promise<any> => undefined,
        showTextDocument: async (..._args: any[]): Promise<any> => undefined,
        withProgress: async (_options: unknown, task: () => Promise<unknown>) => task(),
        createStatusBarItem: () => ({show: () => {}, hide: () => {}, dispose: () => {}}),
        createTreeView: () => ({dispose: () => {}}),
    },
    commands: {
        executeCommand: async (..._args: any[]): Promise<any> => undefined,
        registerCommand: () => new DisposableStub(),
    },
    languages: {
        registerHoverProvider: () => new DisposableStub(),
        createDiagnosticCollection: () => ({set: () => {}, clear: () => {}, dispose: () => {}}),
    },
};

const moduleLoader = require('module') as ModuleLoader;
const originalLoad = moduleLoader._load;
const originalCacheKeys = new Set(Object.keys(require.cache));
let remoteModule: RemoteModule;
let agentModule: typeof import('../core/agentEditing');
moduleLoader._load = function(request, parent, isMain): unknown {
    if (request === 'vscode') { return vscodeStub; }
    return originalLoad.call(this, request, parent, isMain);
};
try {
    remoteModule = require('../core/remoteFileSystemProvider') as RemoteModule;
    agentModule = require('../core/agentEditing');
} finally {
    moduleLoader._load = originalLoad;
    for (const cacheKey of Object.keys(require.cache)) {
        if (!originalCacheKeys.has(cacheKey)) {
            delete require.cache[cacheKey];
        }
    }
}

type TestUri = {
    scheme: string,
    authority: string,
    path: string,
    query: string,
    fsPath: string,
    toString(): string,
    with(change: Partial<TestUri>): TestUri,
};

function makeUri(
    path: string,
    scheme = 'overleaf-workshop',
    authority = 'server',
    query = 'user=user-1&project=project-1',
): TestUri {
    const uri: TestUri = {
        scheme,
        authority,
        path,
        query,
        fsPath: path,
        toString: () => `${scheme}://${authority}${path}?${query}`,
        with: change => makeUri(
            change.path ?? path,
            change.scheme ?? scheme,
            change.authority ?? authority,
            change.query ?? query,
        ),
    };
    return uri;
}

class TestTextDocument {
    isDirty = false;
    isClosed = false;
    version = 1;
    saveHandler?: () => Promise<boolean>;
    private lastChanges: Array<{rangeOffset: number, rangeLength: number, text: string}> = [];

    constructor(readonly uri: TestUri, private text: string) {}

    getText(): string {
        return this.text;
    }

    setDirtyText(text: string): void {
        if (this.text !== text) {
            const before = this.text;
            let prefix = 0;
            while (prefix < before.length
                && prefix < text.length
                && before[prefix] === text[prefix]) {
                prefix += 1;
            }
            let suffix = 0;
            while (suffix < before.length - prefix
                && suffix < text.length - prefix
                && before[before.length - suffix - 1] === text[text.length - suffix - 1]) {
                suffix += 1;
            }
            this.lastChanges = [{
                rangeOffset: prefix,
                rangeLength: before.length - prefix - suffix,
                text: text.slice(prefix, text.length - suffix),
            }];
            this.text = text;
            this.version += 1;
        }
        this.isDirty = true;
    }

    setProviderText(text: string): void {
        this.setDirtyText(text);
        this.isDirty = false;
    }

    setProviderTextWithChanges(
        text: string,
        changes: Array<{rangeOffset: number, rangeLength: number, text: string}>,
        versionAdvance = 1,
    ): void {
        this.text = text;
        this.version += versionAdvance;
        this.lastChanges = changes.map(change => ({...change}));
        this.isDirty = false;
    }

    markClean(): void {
        this.isDirty = false;
        this.lastChanges = [];
    }

    takeContentChanges(): Array<{rangeOffset: number, rangeLength: number, text: string}> {
        const changes = this.lastChanges;
        this.lastChanges = [];
        return changes;
    }

    positionAt(offset: number): number {
        return offset;
    }

    offsetAt(position: number): number {
        return position;
    }

    save(): Promise<boolean> {
        return this.saveHandler?.() ?? Promise.resolve(false);
    }
}

class MemoryStorage implements ProvenanceStorage {
    readonly records = new Map<string, Uint8Array>();
    beforeWrite?: (name: string, content: Uint8Array) => void | Promise<void>;
    beforeDelete?: () => void | Promise<void>;
    afterWrite?: (name: string, content: Uint8Array) => void | Promise<void>;

    async list(): Promise<string[]> {
        return [...this.records.keys()];
    }
    async read(name: string): Promise<Uint8Array | undefined> {
        const value = this.records.get(name);
        return value && new Uint8Array(value);
    }
    async write(name: string, content: Uint8Array): Promise<void> {
        await this.beforeWrite?.(name, content);
        this.records.set(name, new Uint8Array(content));
        await this.afterWrite?.(name, content);
    }
    async delete(name: string): Promise<void> {
        await this.beforeDelete?.();
        this.records.delete(name);
    }
}

type HarnessOptions = {
    storage?: MemoryStorage,
    sessionId?: string,
    projectId?: string,
    userId?: string,
    docId?: string,
    protocolVersion?: number,
    remoteText?: string,
    remoteVersion?: number,
    applyError?: Error,
    applyBeforeError?: boolean,
    versionError?: Error,
    confirmationVersion?: number,
};

type Harness = {
    vfs: any,
    uri: TestUri,
    document: TestTextDocument,
    doc: import('../core/remoteFileSystemProvider').DocumentEntity,
    identity: DocumentProvenanceIdentity,
    storage: MemoryStorage,
    store: DocumentProvenanceStore,
    submissions: Array<{docId: string, update: any}>,
    getRemoteText(): string,
    setRemoteText(value: string): void,
    setRemoteVersion(value: number): void,
};

function applyOperations(text: string, operations: Array<{p: number, i?: string, d?: string}>): string {
    let result = text;
    for (const operation of operations) {
        if (operation.d !== undefined) {
            assert.equal(result.slice(operation.p, operation.p + operation.d.length), operation.d);
            result = result.slice(0, operation.p) + result.slice(operation.p + operation.d.length);
        }
        if (operation.i !== undefined) {
            result = result.slice(0, operation.p) + operation.i + result.slice(operation.p);
        }
    }
    return result;
}

function makeHarness(options: HarnessOptions = {}): Harness {
    const storage = options.storage ?? new MemoryStorage();
    const store = new DocumentProvenanceStore(storage, {
        sessionId: options.sessionId ?? 'current-window',
        now: (() => {
            let tick = 100;
            return () => tick++;
        })(),
    });
    const projectId = options.projectId ?? 'project-1';
    const userId = options.userId ?? 'user-1';
    const docId = options.docId ?? 'doc-1';
    const protocolVersion = options.protocolVersion ?? 2;
    let remoteVersion = options.remoteVersion ?? 7;
    let remoteText = options.remoteText ?? 'remote text';
    const uri = makeUri(`/Project/main.tex`, 'overleaf-workshop', 'server',
        `user=${userId}&project=${projectId}`);
    const document = new TestTextDocument(uri, remoteText);
    openTextDocuments.push(document);
    const doc: import('../core/remoteFileSystemProvider').DocumentEntity = {
        _id: docId,
        name: 'main.tex',
        _type: 'doc',
        otType: 'sharejs-text-ot',
        version: remoteVersion,
        remoteCache: remoteText,
    };
    const rootFolder = {
        _id: 'root-folder',
        name: 'Project',
        docs: [doc],
        fileRefs: [],
        folders: [],
    };
    const project = {
        _id: projectId,
        owner: {_id: userId},
        members: [],
        rootFolder: [rootFolder],
    };
    const submissions: Array<{docId: string, update: any}> = [];
    const vfs = Object.create(remoteModule.VirtualFileSystem.prototype) as any;
    Object.assign(vfs, {
        context: {
            globalState: {
                get: () => ({
                    server: {login: {userId, identity: {cookies: {}}}},
                }),
            },
        },
        serverName: 'server',
        serverUrl: 'https://example.test',
        origin: uri.with({path: '/Project'}),
        userId,
        projectId,
        protocolVersion,
        publicId: 'public-1',
        sourceRevision: 0,
        isDirty: false,
        editorId: 'editor-session',
        synctexOutputIdentityGeneration: 0,
        root: project,
        previousRoot: project,
        joiningProject: undefined,
        documentVersionWaiters: new Map(),
        documentWrites: new Map(),
        documentJoinTasks: new Map(),
        joiningDocuments: new Map(),
        pendingDocumentUpdates: new Map(),
        stagedEditorBases: new Map(),
        pendingReadTickets: new Map(),
        providerReadWitnesses: new Map(),
        pendingConditionalDocumentUpdates: new Map(),
        conditionalRemoteAcceptances: new Map(),
        boundReadCandidates: new Map(),
        activeEditorBases: new Map(),
        remoteDocumentCausality: new Map(),
        documentIdsByPath: new Map([[uri.toString(), docId]]),
        editorBufferIds: new WeakMap(),
        editorBuffers: new Map(),
        editorSaveIntents: new Map(),
        unboundEditorSaveIntents: new WeakMap(),
        unboundEditorIncarnations: new WeakSet(),
        editorSaveReceipts: new Map(),
        liveEditorSubmissions: new Map(),
        recoveryNotifications: new Set(),
        freshConnectionRequested: false,
        wasDocumentOpenBeforeProviderRead: () => true,
        provenanceStore: store,
        notify: () => {},
        socket: {
            generation: 1,
            isConnected: true,
            isUsingAlternativeConnectionScheme: false,
            fatalError: undefined,
            init: () => {},
            projectSession: {
                publicId: 'public-1',
                permissionsLevel: 'owner',
                protocolVersion,
                generation: 1,
            },
            applyOtUpdate: async (submittedDocId: string, update: any) => {
                submissions.push({docId: submittedDocId, update});
                if (options.applyError && !options.applyBeforeError) { throw options.applyError; }
                remoteText = applyOperations(remoteText, update.op ?? []);
                remoteVersion = Math.max(remoteVersion, update.v + 1);
                if (options.applyError) { throw options.applyError; }
            },
        },
        _resolveUri: async () => ({fileType: 'doc', fileEntity: doc}),
        ensureDocumentSession: async () => {
            doc.version = remoteVersion;
            doc.remoteCache = remoteText;
            return {doc, content: remoteText};
        },
        waitForDocumentVersion: (_docId: string, expectedVersion: number) => ({
            promise: options.versionError ?
                Promise.reject(options.versionError) :
                Promise.resolve(options.confirmationVersion ?? expectedVersion),
            cancel: () => {},
        }),
        joinFreshDocumentSession: async () => {
            doc.version = remoteVersion;
            doc.remoteCache = remoteText;
            vfs.startRemoteCausality(docId, remoteVersion, remoteText, vfs.socket.generation);
            return {doc, content: remoteText};
        },
        showDocumentRecovery: () => {},
        startInitialization: async () => undefined,
    });
    vfs.startRemoteCausality(docId, remoteVersion, remoteText, 1);
    const identity: DocumentProvenanceIdentity = {
        canonicalServerUrl: 'https://example.test',
        userId,
        projectId,
        docId,
        canonicalEditorUri: JSON.stringify([
            'overleaf-workshop',
            'https://example.test',
            userId,
            projectId,
            docId,
        ]),
        otType: 'sharejs-text-ot',
        protocolVersion,
    };
    return {
        vfs,
        uri,
        document,
        doc,
        identity,
        storage,
        store,
        submissions,
        getRemoteText: () => remoteText,
        setRemoteText: value => { remoteText = value; },
        setRemoteVersion: value => { remoteVersion = value; },
    };
}

function makeHistoryWriteHarness(
    options: {
        remoteText?: string,
        remoteVersion?: number,
        remoteSnapshot?: unknown,
        permission?: 'owner' | 'readAndWrite' | 'review',
    } = {},
) {
    const initialSnapshot = options.remoteSnapshot ?? {content: options.remoteText ?? 'abc'};
    const initialVisibleText = getVisibleHistoryOtText(parseHistoryOtSnapshot(initialSnapshot));
    const harness = makeHarness({
        remoteText: initialVisibleText,
        remoteVersion: options.remoteVersion ?? 5,
    });
    let remoteVersion = options.remoteVersion ?? 5;
    let remoteSnapshot = parseHistoryOtSnapshot(initialSnapshot);
    const permission = options.permission ?? 'owner';
    const session = new HistoryOtSession('doc-1', 1, {
        level: permission,
        userId: 'user-1',
    });
    session.acceptJoin(1, {
        snapshot: serializeHistoryOtSnapshot(remoteSnapshot),
        version: remoteVersion,
        operations: [],
        ranges: {},
        otType: 'history-ot',
    });
    harness.doc.otType = 'history-ot';
    harness.doc.historyOtSession = session;
    harness.doc.historyOtSnapshot = serializeHistoryOtSnapshot(remoteSnapshot);
    harness.doc.historyOtEpoch = 'history-epoch-1';
    harness.vfs.waitForDocumentVersion = (docId: string, expectedVersion: number) =>
        (remoteModule.VirtualFileSystem.prototype as any).waitForDocumentVersion.call(
            harness.vfs,
            docId,
            expectedVersion,
            10,
        );
    harness.vfs.permissionsLevel = permission;
    harness.vfs.socket.projectSession.permissionsLevel = permission;
    const submissions: Array<{
        envelope: any,
        intent: any,
        submissionToken: string,
    }> = [];
    let nextSubmissionMode:
        'success' | 'deterministic-reject' | 'deterministic-wire-reject' | 'permission-downgrade'
        | 'unknown-unapplied' | 'unknown-applied' = 'success';
    const appliedSources = new Set<string>();
    let beforeNextAck: (() => Promise<void> | void) | undefined;
    let afterNextAck: (() => Promise<void> | void) | undefined;
    let joinCount = 0;
    const recoveryReasons: string[] = [];
    harness.vfs.showDocumentRecovery = (
        _uri: TestUri,
        _content: Uint8Array,
        reason: string,
    ) => { recoveryReasons.push(reason); };
    harness.vfs.socket.applyHistoryOtUpdate = async (
        docId: string,
        envelope: any,
        intent: any,
        submissionToken: string,
        submittedSession: HistoryOtSession,
        sender: {publicId: string, generation: number},
    ) => {
        assert.equal(docId, 'doc-1');
        assert.strictEqual(submittedSession, session);
        const mode = nextSubmissionMode;
        nextSubmissionMode = 'success';
        if (mode === 'permission-downgrade') {
            submittedSession.updatePermission(sender.generation, {
                level: 'readOnly',
                userId: 'user-1',
            });
            harness.vfs.permissionsLevel = 'readOnly';
            harness.vfs.socket.projectSession.permissionsLevel = 'readOnly';
            throw new SocketRequestError('server_error', 'History permission changed', false);
        }
        if (mode === 'deterministic-reject') {
            throw new SocketRequestError('server_error', 'History write rejected', false);
        }
        submittedSession.assertPendingSubmission(
            sender.generation,
            submissionToken,
            envelope,
            intent,
        );
        submittedSession.markWireAttempted(sender.generation, submissionToken);
        submissions.push({
            envelope: JSON.parse(JSON.stringify(envelope)),
            intent: JSON.parse(JSON.stringify(intent)),
            submissionToken,
        });
        if (mode === 'deterministic-wire-reject') {
            throw new SocketRequestError('server_error', 'History write rejected by ACK', false);
        }
        const source = envelope.meta.source as string;
        const duplicate = Array.isArray(envelope.dupIfSource)
            && envelope.dupIfSource.some((item: string) => appliedSources.has(item));
        const acknowledgedBase = envelope.v as number;
        if (mode !== 'unknown-unapplied' && !duplicate) {
            remoteSnapshot = applyHistoryOtOperations(
                remoteSnapshot,
                parseHistoryOtOperations(envelope.op),
            );
            remoteVersion += 1;
            appliedSources.add(source);
            harness.setRemoteVersion(remoteVersion);
            harness.setRemoteText(getVisibleHistoryOtText(remoteSnapshot));
        }
        if (mode !== 'success') {
            throw new SocketRequestError('timeout', 'History outcome unknown', true);
        }
        const beforeAck = beforeNextAck;
        beforeNextAck = undefined;
        await beforeAck?.();
        await harness.vfs.applyHistoryOtDocumentUpdate(
            {doc: 'doc-1', v: acknowledgedBase},
            sender,
        );
        const afterAck = afterNextAck;
        afterNextAck = undefined;
        await afterAck?.();
    };
    harness.vfs.joinFreshDocumentSession = async () => {
        joinCount += 1;
        const generation = harness.vfs.socket.generation;
        const joined = session.acceptJoin(generation, {
            snapshot: serializeHistoryOtSnapshot(remoteSnapshot),
            version: remoteVersion,
            operations: [],
            ranges: {},
            otType: 'history-ot',
        });
        assert.equal(joined.requiresRejoin, false);
        harness.doc.otType = 'history-ot';
        harness.doc.historyOtSession = session;
        harness.doc.historyOtSnapshot = serializeHistoryOtSnapshot(remoteSnapshot);
        harness.doc.historyOtEpoch = `history-epoch-${remoteVersion}`;
        harness.doc.version = remoteVersion;
        harness.doc.remoteCache = getVisibleHistoryOtText(remoteSnapshot);
        return {doc: harness.doc, content: harness.doc.remoteCache};
    };
    return {
        ...harness,
        historySession: session,
        historySubmissions: submissions,
        getRemoteSnapshot: () => serializeHistoryOtSnapshot(remoteSnapshot),
        setNextSubmissionMode: (
            mode: 'success' | 'deterministic-reject' | 'deterministic-wire-reject'
            | 'permission-downgrade'
            | 'unknown-unapplied' | 'unknown-applied',
        ) => { nextSubmissionMode = mode; },
        setBeforeNextAck: (hook: () => Promise<void> | void) => {
            beforeNextAck = hook;
        },
        setAfterNextAck: (hook: () => Promise<void> | void) => {
            afterNextAck = hook;
        },
        getJoinCount: () => joinCount,
        recoveryReasons,
        reconnectForRecovery: (
            generation = 2,
            publicId = 'public-2',
        ) => {
            session.reconnect(generation);
            session.updatePermission(generation, {level: permission, userId: 'user-1'});
            const joined = session.acceptJoin(generation, {
                snapshot: serializeHistoryOtSnapshot(remoteSnapshot),
                version: remoteVersion,
                operations: [],
                ranges: {},
                otType: 'history-ot',
            });
            assert.equal(joined.state.phase, 'recovery-ready');
            harness.vfs.socket.generation = generation;
            harness.vfs.socket.projectSession = {
                publicId,
                permissionsLevel: permission,
                protocolVersion: 2,
                generation,
            };
            harness.vfs.publicId = publicId;
            harness.doc.otType = 'history-ot';
            harness.doc.historyOtSession = session;
            harness.doc.historyOtSnapshot = serializeHistoryOtSnapshot(remoteSnapshot);
            harness.doc.historyOtEpoch = `history-recovery-epoch-${generation}`;
            harness.doc.version = remoteVersion;
            harness.doc.remoteCache = getVisibleHistoryOtText(remoteSnapshot);
        },
        reconnectAfterConfirmedAck: (
            generation = 2,
            publicId = 'public-2',
        ) => {
            const previousProject = harness.vfs.previousRoot;
            assert.ok(previousProject);
            const replacementDoc: import('../core/remoteFileSystemProvider').DocumentEntity = {
                _id: harness.doc._id,
                name: harness.doc.name,
                _type: 'doc',
                otType: 'history-ot',
            };
            const replacementProject = {
                _id: 'project-1',
                owner: {_id: 'user-1'},
                members: [],
                rootFolder: [{
                    _id: 'root-folder',
                    name: 'Project',
                    docs: [replacementDoc],
                    fileRefs: [],
                    folders: [],
                }],
            };
            harness.vfs.restoreDocumentRuntime(previousProject, replacementProject);
            assert.strictEqual(replacementDoc.historyOtSession, session);
            harness.vfs.root = replacementProject;
            harness.vfs.previousRoot = replacementProject;
            harness.doc = replacementDoc;
            harness.vfs._resolveUri = async () => ({
                fileType: 'doc',
                fileEntity: replacementDoc,
            });
            harness.vfs.ensureDocumentSession = async () => {
                if (Number.isSafeInteger(replacementDoc.version)
                    && replacementDoc.remoteCache !== undefined) {
                    return {doc: replacementDoc, content: replacementDoc.remoteCache};
                }
                return harness.vfs.joinFreshDocumentSession(replacementDoc._id);
            };
            session.reconnect(generation);
            session.updatePermission(generation, {level: permission, userId: 'user-1'});
            const joined = session.acceptJoin(generation, {
                snapshot: serializeHistoryOtSnapshot(remoteSnapshot),
                version: remoteVersion,
                operations: [],
                ranges: {},
                otType: 'history-ot',
            });
            assert.equal(joined.state.phase, 'ready');
            harness.vfs.socket.isConnected = true;
            harness.vfs.socket.generation = generation;
            harness.vfs.socket.projectSession = {
                publicId,
                permissionsLevel: permission,
                protocolVersion: 2,
                generation,
            };
            harness.vfs.publicId = publicId;
            harness.vfs.permissionsLevel = permission;
            harness.vfs.protocolVersion = 2;
            harness.vfs.freshConnectionRequested = false;
            harness.doc.otType = 'history-ot';
            harness.doc.historyOtSession = session;
            harness.doc.historyOtSnapshot = serializeHistoryOtSnapshot(remoteSnapshot);
            harness.doc.historyOtEpoch = `history-confirmed-epoch-${generation}`;
            harness.doc.version = remoteVersion;
            harness.doc.remoteCache = getVisibleHistoryOtText(remoteSnapshot);
        },
        applyCollaborator: async (operation: unknown, source = 'remote-source') => {
            const baseVersion = remoteVersion;
            remoteSnapshot = applyHistoryOtOperations(
                remoteSnapshot,
                parseHistoryOtOperations(operation),
            );
            remoteVersion += 1;
            harness.setRemoteVersion(remoteVersion);
            harness.setRemoteText(getVisibleHistoryOtText(remoteSnapshot));
            await harness.vfs.applyHistoryOtDocumentUpdate({
                doc: 'doc-1',
                v: baseVersion,
                op: operation,
                meta: {source},
            }, {
                publicId: harness.vfs.socket.projectSession.publicId,
                generation: harness.vfs.socket.generation,
            });
        },
        emitCollaborator: async (operation: unknown, source = 'remote-source') => {
            const baseVersion = remoteVersion;
            remoteSnapshot = applyHistoryOtOperations(
                remoteSnapshot,
                parseHistoryOtOperations(operation),
            );
            remoteVersion += 1;
            harness.setRemoteVersion(remoteVersion);
            harness.setRemoteText(getVisibleHistoryOtText(remoteSnapshot));
            const update = {
                doc: 'doc-1',
                v: baseVersion,
                op: operation,
                meta: {source},
            };
            const sender = {
                publicId: harness.vfs.socket.projectSession.publicId,
                generation: harness.vfs.socket.generation,
            };
            const deferred = harness.vfs.recordConfirmedHistoryCollaboratorUpdate(
                update,
                sender,
            );
            if (!deferred) {
                await harness.vfs.queueHistoryOtDocumentUpdate(update, sender);
            }
            return deferred;
        },
        advanceRemoteWithoutEvent: (operation: unknown) => {
            remoteSnapshot = applyHistoryOtOperations(
                remoteSnapshot,
                parseHistoryOtOperations(operation),
            );
            remoteVersion += 1;
            harness.setRemoteVersion(remoteVersion);
            harness.setRemoteText(getVisibleHistoryOtText(remoteSnapshot));
        },
        replaceRemoteSnapshotWithoutVersion: (snapshot: unknown) => {
            remoteSnapshot = parseHistoryOtSnapshot(snapshot);
            harness.setRemoteText(getVisibleHistoryOtText(remoteSnapshot));
        },
    };
}

async function write(harness: Harness, text: string): Promise<void> {
    harness.document.setDirtyText(text);
    const contentChanges = harness.document.takeContentChanges();
    if (contentChanges.length > 0) {
        harness.vfs.observeChangedTextDocument({document: harness.document, contentChanges});
    } else {
        harness.vfs.observeTextDocument(harness.document);
    }
    harness.vfs.observeWillSaveTextDocument(harness.document);
    await harness.vfs.writeFileNow(harness.uri, new TextEncoder().encode(text), false, true);
    harness.document.markClean();
    harness.vfs.observeTextDocument(harness.document);
}

function observeDirtyChange(harness: Harness): void {
    const contentChanges = harness.document.takeContentChanges();
    assert.equal(contentChanges.length, 1, 'the fixture must expose one actual editor change');
    harness.vfs.observeChangedTextDocument({document: harness.document, contentChanges});
}

async function applyFirstWorkspaceReplacement(
    harness: Harness,
    edit: WorkspaceEditStub,
): Promise<boolean> {
    const replacement = edit.replacements[0];
    assert.ok(replacement);
    const before = harness.document.getText();
    harness.document.setDirtyText(
        before.slice(0, replacement.range.start)
        + replacement.text
        + before.slice(replacement.range.end),
    );
    harness.vfs.observeChangedTextDocument({
        document: harness.document,
        contentChanges: harness.document.takeContentChanges(),
    });
    return true;
}

async function confirmBase(harness: Harness, text: string): Promise<string> {
    harness.vfs.stageEditorBase(harness.uri, harness.doc, text);
    assert.equal(await harness.vfs.confirmEditorBase(harness.document), true);
    const bufferId = harness.vfs.editorBufferIds.get(harness.document);
    assert.equal(typeof bufferId, 'string');
    return bufferId;
}

async function seedConditionalProviderPending(
    harness: Harness,
    baseVersion: number,
    baseText: string,
    desiredText: string,
): Promise<any> {
    const token = 'conditional-pending-token';
    const bufferIncarnationId = 'provider-conditional-read-token';
    const record = await harness.store.createOrUpdateCurrent({
        identity: harness.identity,
        bufferIncarnationId,
        baseVersion,
        baseText,
        dirtyText: desiredText,
    });
    const pending: any = {
        token,
        resourceKey: harness.uri.toString(),
        docId: harness.doc._id,
        update: {
            doc: harness.doc._id,
            v: baseVersion,
            op: [{p: baseText.length, i: desiredText.slice(baseText.length)}],
        },
        desiredContent: desiredText,
        mergedContent: desiredText,
        baseVersion,
        baseContent: baseText,
        publicId: 'retired-public-id',
        socketGeneration: 0,
        inflightView: [{p: baseText.length, i: desiredText.slice(baseText.length)}],
        identity: harness.identity,
        bufferIncarnationId,
        provenanceRecordName: record.recordName,
        durablePendingWrite: null,
    };
    pending.durablePendingWrite = harness.vfs.conditionalPendingWritePayload(pending);
    await harness.store.markPendingWrite(record.recordName, pending.durablePendingWrite);
    harness.vfs.pendingConditionalDocumentUpdates.set(harness.doc._id, pending);
    return pending;
}

function closeHarnessDocument(harness: Harness): void {
    harness.document.isClosed = true;
    harness.vfs.forgetTextDocument(harness.document);
    const index = openTextDocuments.indexOf(harness.document);
    if (index >= 0) { openTextDocuments.splice(index, 1); }
}

async function waitUntil(
    predicate: () => boolean,
    message: string,
    timeoutMs = 1000,
): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(predicate(), true, message);
}

describe('SyncTeX output identity generation', () => {
    it('adopts a preview build without clearing source dirt or submitting editor changes', async () => {
        const harness = makeHarness();
        harness.vfs.isDirty = true;
        harness.document.setDirtyText('local unsaved draft');
        harness.vfs.api = {getCachedCompile: async () => ({type: 'success', compile: {
            status: 'success', options: {rootResourcePath: null, draft: false, stopOnFirstError: false},
            outputFiles: [{path: 'output.pdf', url: '/build/editor-build/output/output.pdf', build: 'build', editorId: 'editor'}],
        }})};
        const outcome = await harness.vfs.adoptCachedCompile(false, false, undefined, () => true, false);
        assert.equal(outcome?.successful, true);
        assert.equal(harness.vfs.outputBuildId, 'build');
        assert.equal(harness.vfs.outputEditorId, 'editor');
        assert.equal(harness.vfs.isDirty, true);
        assert.equal(harness.document.isDirty, true);
        assert.equal(harness.document.getText(), 'local unsaved draft');
        assert.equal(harness.getRemoteText(), 'remote text');
        assert.deepEqual(harness.submissions, []);
    });

    it('advances before a later output-tree publication failure', () => {
        const harness = makeHarness();
        const before = harness.vfs.outputIdentityGeneration;
        harness.vfs.notify = () => { throw new Error('output publication failed'); };

        assert.throws(() => harness.vfs.updateOutputs([{
            path: 'output.pdf',
            url: '/build/editor-build/output/output.pdf',
            build: 'build',
            editorId: 'editor',
        }], true), /output publication failed/);

        assert.equal(harness.vfs.outputIdentityGeneration, before + 1);
        assert.equal(harness.vfs.outputBuildId, 'build');
        assert.equal(harness.vfs.outputEditorId, 'editor');
    });

    it('reports manual SyncTeX failures by default and suppresses automatic failures', async () => {
        const harness = makeHarness();
        const shownErrors: string[] = [];
        const originalShowErrorMessage = vscodeStub.window.showErrorMessage;
        vscodeStub.window.showErrorMessage = async (message: string) => {
            shownErrors.push(message);
            return undefined;
        };

        try {
            await harness.vfs.syncCode('main.tex', 1, 0);
            assert.deepEqual(shownErrors, [
                'SyncTeX is unavailable until the PDF has been compiled successfully.',
            ]);

            shownErrors.length = 0;
            await harness.vfs.syncCode('main.tex', 1, 0, false);
            assert.deepEqual(shownErrors, []);

            harness.vfs.outputBuildId = 'build';
            harness.vfs.outputEditorId = 'editor';
            harness.vfs.api = {
                proxySyncCode: async () => ({type: 'error', message: 'SyncTeX proxy failed'}),
            };

            await harness.vfs.syncCode('main.tex', 1, 0, false);
            assert.deepEqual(shownErrors, []);

            await harness.vfs.syncCode('main.tex', 1, 0);
            assert.deepEqual(shownErrors, ['SyncTeX proxy failed']);
        } finally {
            vscodeStub.window.showErrorMessage = originalShowErrorMessage;
        }
    });
});

async function seedColdRecord(
    storage: MemoryStorage,
    identity: DocumentProvenanceIdentity,
    sessionId: string,
    baseVersion: number,
    baseText: string,
    dirtyText: string,
): Promise<string> {
    const store = new DocumentProvenanceStore(storage, {sessionId, now: () => 50});
    const record = await store.createOrUpdateCurrent({
        identity,
        bufferIncarnationId: `${sessionId}-buffer`,
        baseVersion,
        baseText,
        dirtyText,
    });
    await store.flush();
    return record.recordName;
}

function makeHistoryJoinHarness(
    responses: unknown[],
    duringJoin?: (vfs: any, call: number) => void,
) {
    const doc = {
        _id: 'history-doc',
        name: 'main.tex',
        _type: 'doc',
    } as import('../core/remoteFileSystemProvider').DocumentEntity;
    const root = {
        _id: 'project-1',
        name: 'Project',
        owner: {_id: 'user-1'},
        members: [],
        rootFolder: [{
            _id: 'root-folder',
            name: 'Project',
            docs: [doc],
            fileRefs: [],
            folders: [],
        }],
    };
    const uri = makeUri('/Project/main.tex');
    const notifications: unknown[] = [];
    let joinCalls = 0;
    let metadataLoads = 0;
    const socket = {
        generation: 1,
        isConnected: true,
        fatalError: undefined,
        projectSession: {
            publicId: 'public-1',
            permissionsLevel: 'owner' as const,
            protocolVersion: 2,
            generation: 1,
        },
        waitUntilConnected: async () => 1,
        joinDoc: async () => {
            joinCalls += 1;
            duringJoin?.(vfs, joinCalls);
            const response = responses[joinCalls - 1];
            if (!response) { throw new Error('Missing deterministic join response'); }
            return JSON.parse(JSON.stringify(response));
        },
    };
    const vfs = Object.create(remoteModule.VirtualFileSystem.prototype) as any;
    Object.assign(vfs, {
        root,
        previousRoot: root,
        joiningProject: undefined,
        serverUrl: 'https://example.test',
        serverName: 'server',
        userId: 'user-1',
        projectId: 'project-1',
        publicId: 'public-1',
        permissionsLevel: 'owner',
        protocolVersion: 2,
        socket,
        documentJoinTasks: new Map(),
        joiningDocuments: new Map(),
        documentVersionWaiters: new Map(),
        pendingDocumentUpdates: new Map(),
        pendingReadTickets: new Map(),
        providerReadWitnesses: new Map(),
        pendingConditionalDocumentUpdates: new Map(),
        conditionalRemoteAcceptances: new Map(),
        boundReadCandidates: new Map(),
        activeEditorBases: new Map(),
        remoteDocumentCausality: new Map(),
        editorBuffers: new Map(),
        liveEditorSubmissions: new Map(),
        stagedEditorBases: new Map(),
        sourceRevision: 0,
        isDirty: false,
        historyOtThreadEvents: {events: []},
        appliedHistoryOtThreadEventCount: 0,
        changesUsersEpoch: 0,
        commentThreadsEpoch: 0,
        init: async () => root,
        _resolveById: (id: string) => id === doc._id
            ? {fileType: 'doc', fileEntity: doc, path: '/main.tex'}
            : undefined,
        pathToUri: () => uri,
        notify: (events: unknown[]) => { notifications.push(...events); },
        ensureCommentThreads: async () => {
            metadataLoads += 1;
            return undefined;
        },
        ensureChangesUsers: async () => {
            metadataLoads += 1;
            return undefined;
        },
    });
    return {
        vfs,
        doc,
        socket,
        notifications,
        get joinCalls() { return joinCalls; },
        get metadataLoads() { return metadataLoads; },
    };
}

function historyJoin(snapshot: unknown = {content: 'abc'}, version = 5) {
    return {
        otType: 'history-ot',
        snapshot,
        version,
        updates: [],
        ranges: {opaqueRangeState: {preserved: true}},
    };
}

function historyUpdate(version: number, operation: unknown, source = 'remote-source') {
    return {
        doc: 'history-doc',
        v: version,
        op: operation,
        meta: {source, user_id: 'remote-user', ts: 1770000000000},
    };
}

describe('History OT VFS join gate', () => {
    beforeEach(() => {
        openTextDocuments.length = 0;
    });

    it('installs the full authoritative snapshot and starts metadata loading after join', async () => {
        const harness = makeHistoryJoinHarness([historyJoin({
            content: 'abc',
            comments: [{id: 'c1', ranges: [{pos: 0, length: 1}], resolved: true}],
        })]);

        const joined = await harness.vfs.performDocumentJoin('history-doc');

        assert.equal(joined.content, 'abc');
        assert.equal(harness.doc.otType, 'history-ot');
        assert.equal(harness.doc.version, 5);
        assert.deepEqual(harness.doc.historyOtSnapshot, {
            content: 'abc',
            comments: [{id: 'c1', ranges: [{pos: 0, length: 1}], resolved: true}],
        });
        assert.deepEqual(
            harness.doc.historyOtSession?.getState().ranges,
            {opaqueRangeState: {preserved: true}},
        );
        assert.equal(harness.metadataLoads, 2);
    });

    it('replays a losslessly buffered collaborator update before publishing the join', async () => {
        const update = historyUpdate(5, [{textOperation: [1, 'X', 2]}]);
        const harness = makeHistoryJoinHarness([historyJoin()], (vfs) => {
            const joining = vfs.joiningDocuments.get('history-doc');
            joining.updates.push(vfs.snapshotReceivedDocumentUpdate(
                update,
                {publicId: 'public-1', generation: 1},
            ));
            (update.meta as {source: string}).source = 'mutated-after-buffer';
        });

        const joined = await harness.vfs.performDocumentJoin('history-doc');

        assert.equal(joined.content, 'aXbc');
        assert.equal(harness.doc.version, 6);
        assert.equal(harness.doc.historyOtPresentation?.visibleText, 'aXbc');
        assert.equal(harness.notifications.length, 2);
    });

    it('rejects a buffered event whose sender witness is not current', async () => {
        const harness = makeHistoryJoinHarness([historyJoin()], (vfs) => {
            vfs.joiningDocuments.get('history-doc').updates.push({
                update: historyUpdate(5, [{textOperation: [1, 'X', 2]}]),
                sender: {publicId: 'other-public-id', generation: 1},
            });
        });

        await assert.rejects(
            harness.vfs.performDocumentJoin('history-doc'),
            /unproven realtime generation/,
        );
        assert.equal(harness.doc.version, undefined);
        assert.equal(harness.doc.remoteCache, undefined);
    });

    it('retries exactly once after the official sender-only commit event', async () => {
        const harness = makeHistoryJoinHarness([historyJoin(), historyJoin()]);
        const session = new HistoryOtSession('history-doc', 1, {
            level: 'owner',
            userId: 'user-1',
        });
        const initial = historyJoin();
        session.acceptJoin(1, {
            snapshot: initial.snapshot,
            version: initial.version,
            operations: [],
            ranges: initial.ranges,
            otType: initial.otType,
        });
        const staged = session.stage(1, {
            operation: [{textOperation: [1, 'L', 2]}],
            intent: {kind: 'plain-write'},
            publicId: 'public-1',
        });
        assert.ok(staged.submissionToken);
        session.markWireAttempted(1, staged.submissionToken);
        harness.doc.otType = 'history-ot';
        harness.doc.historyOtSession = session;
        const originalJoin = harness.socket.joinDoc;
        harness.socket.joinDoc = async () => {
            const response = await originalJoin();
            if (harness.joinCalls === 1) {
                harness.vfs.joiningDocuments.get('history-doc').updates.push({
                    update: {doc: 'history-doc', v: 5},
                    sender: {publicId: 'public-1', generation: 1},
                });
            }
            return response;
        };

        const joined = await harness.vfs.performDocumentJoin('history-doc');

        assert.equal(joined.content, 'abc');
        assert.equal(harness.joinCalls, 2);
        assert.equal(harness.doc.historyOtSession?.getState().hasPendingOperation, false);
    });

    it('carries only one exact same-host pending History session across a project-tree replacement', () => {
        const harness = makeHistoryJoinHarness([historyJoin()]);
        const session = new HistoryOtSession('history-doc', 1, {
            level: 'owner',
            userId: 'user-1',
        });
        session.acceptJoin(1, {
            snapshot: {content: 'abc'},
            version: 5,
            operations: [],
            ranges: {},
            otType: 'history-ot',
        });
        const staged = session.stage(1, {
            operation: [{textOperation: [1, 'L', 2]}],
            intent: {kind: 'plain-write'},
            publicId: 'public-1',
        });
        assert.ok(staged.submissionToken);
        session.markWireAttempted(1, staged.submissionToken);
        harness.doc.otType = 'history-ot';
        harness.doc.historyOtSession = session;
        harness.vfs.pendingDocumentUpdates.set('buffer-one', {
            otType: 'history-ot',
            docId: 'history-doc',
            bufferId: 'buffer-one',
            provenanceRecordName: 'record-one',
            update: staged.envelope,
            desiredContent: 'aLbc',
            mergedContent: 'aLbc',
            baseVersion: 5,
            baseContent: 'abc',
            submittedPublicIds: ['public-1'],
            socketGeneration: 1,
            submissionToken: staged.submissionToken,
            historyIntent: {kind: 'plain-write'},
            historySession: session,
        });
        const replacement = JSON.parse(JSON.stringify(harness.vfs.root));
        const replacementDoc = replacement.rootFolder[0].docs[0];

        harness.vfs.restoreDocumentRuntime(harness.vfs.root, replacement);

        assert.strictEqual(replacementDoc.historyOtSession, session);
        assert.equal(replacementDoc.version, undefined);
        assert.equal(replacementDoc.remoteCache, undefined);

        const ambiguous = JSON.parse(JSON.stringify(harness.vfs.root));
        delete ambiguous.rootFolder[0].docs[0].historyOtSession;
        harness.vfs.pendingDocumentUpdates.set('buffer-two', {
            ...harness.vfs.pendingDocumentUpdates.get('buffer-one'),
            bufferId: 'buffer-two',
        });
        harness.vfs.restoreDocumentRuntime(harness.vfs.root, ambiguous);
        assert.equal(ambiguous.rootFolder[0].docs[0].historyOtSession, undefined);
    });

    it('submits one plain History operation and accepts only the exact fresh snapshot witness', async () => {
        const harness = makeHistoryWriteHarness({remoteText: 'abc', remoteVersion: 5});
        await confirmBase(harness, 'abc');

        await write(harness, 'aLbc');

        assert.equal(harness.historySubmissions.length, 1);
        assert.deepEqual(harness.historySubmissions[0].intent, {kind: 'plain-write'});
        assert.equal(harness.historySubmissions[0].envelope.v, 5);
        assert.equal(harness.getRemoteText(), 'aLbc');
        assert.equal(harness.doc.version, 6);
        assert.equal(harness.doc.remoteCache, 'aLbc');
        assert.equal(harness.historySession.getState().hasPendingOperation, false);
        const bufferId = harness.vfs.editorBufferIds.get(harness.document);
        const active = harness.vfs.activeEditorBases.get(bufferId);
        assert.equal(active.historyCausality.valid, true);
        assert.equal(active.historyCausality.authority, 'ready');
        assert.equal(active.historyCausality.remoteVersion, 6);
    });

    it('debounces rapid review edits into one tracked live History submission', async () => {
        const harness = makeHistoryWriteHarness({permission: 'review'});
        const bufferId = await confirmBase(harness, 'abc');
        harness.document.setDirtyText('abcL');
        observeDirtyChange(harness);
        const firstDescriptor = JSON.parse(JSON.stringify(
            harness.vfs.activeEditorBases.get(bufferId).historyCausality.pendingWriteDescriptor,
        ));
        harness.document.setDirtyText('abcLM');
        observeDirtyChange(harness);
        const secondDescriptor = harness.vfs.activeEditorBases.get(bufferId)
            .historyCausality.pendingWriteDescriptor;

        assert.deepEqual(secondDescriptor, firstDescriptor);
        await waitUntil(
            () => harness.historySubmissions.length === 1
                && harness.getRemoteText() === 'abcLM',
            'the debounced History submission did not settle',
        );

        assert.equal(harness.document.isDirty, true, 'live History OT must not save the editor');
        assert.deepEqual(harness.historySubmissions[0].intent, {kind: 'tracked-write'});
        assert.equal(typeof harness.historySubmissions[0].envelope.meta.tc, 'string');
        assert.match(JSON.stringify(harness.historySubmissions[0].envelope.op), /tracking/);
        assert.match(
            JSON.stringify(harness.historySubmissions[0].envelope.op),
            new RegExp(firstDescriptor.tracking.ts.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
        );
        closeHarnessDocument(harness);
    });

    it('flushes pending live History OT before Cmd+S without sending it twice', async () => {
        const harness = makeHistoryWriteHarness();
        await confirmBase(harness, 'abc');
        harness.document.setDirtyText('abcL');
        observeDirtyChange(harness);
        harness.vfs.observeWillSaveTextDocument(harness.document);

        await harness.vfs.writeFile(
            harness.uri,
            new TextEncoder().encode('abcL'),
            false,
            true,
        );

        assert.equal(harness.historySubmissions.length, 1);
        assert.equal(harness.getRemoteText(), 'abcL');
        assert.equal(harness.historySession.getState().hasPendingOperation, false);
        closeHarnessDocument(harness);
    });

    it('keeps the host etag stable through live History OT until Cmd+S succeeds', async () => {
        const harness = makeHistoryWriteHarness();
        harness.doc.providerMtime = 1000;
        harness.doc.providerSize = 3;
        const originalJoinFresh = harness.vfs.joinFreshDocumentSession;
        harness.vfs.joinFreshDocumentSession = async () => {
            const joined = await originalJoinFresh();
            harness.vfs.touchDocumentProviderStat(joined.doc, joined.content);
            return joined;
        };
        const bufferId = await confirmBase(harness, 'abc');
        const opened = await harness.vfs.resolve(harness.uri);

        harness.document.setDirtyText('abcL');
        observeDirtyChange(harness);
        await harness.vfs.flushLiveEditorSubmission(bufferId);

        const afterLive = await harness.vfs.resolve(harness.uri);
        assert.equal(afterLive.mtime, opened.mtime);
        assert.equal(afterLive.size, opened.size);
        assert.ok(harness.doc.providerMtime > opened.mtime);
        assert.equal(harness.doc.providerSize, 4);

        harness.vfs.observeWillSaveTextDocument(harness.document);
        await harness.vfs.writeFile(
            harness.uri,
            new TextEncoder().encode('abcL'),
            false,
            true,
        );

        const afterSave = await harness.vfs.resolve(harness.uri);
        assert.equal(afterSave.mtime, harness.doc.providerMtime);
        assert.equal(afterSave.size, 4);
        assert.equal(harness.historySubmissions.length, 1);
        closeHarnessDocument(harness);
    });

    it('keeps collaborator and later local input through sequential live History batches', async () => {
        const harness = makeHistoryWriteHarness();
        const bufferId = await confirmBase(harness, 'abc');
        harness.document.setDirtyText('abcL');
        observeDirtyChange(harness);
        harness.setAfterNextAck(async () => {
            harness.document.setDirtyText('abcL!');
            observeDirtyChange(harness);
            await harness.applyCollaborator([
                {textOperation: ['R', 4]},
            ]);
        });
        const originalApplyEdit = vscodeStub.workspace.applyEdit;
        try {
            vscodeStub.workspace.applyEdit = async (edit: WorkspaceEditStub) =>
                applyFirstWorkspaceReplacement(harness, edit);
            await harness.vfs.flushLiveEditorSubmission(bufferId);
        } finally {
            vscodeStub.workspace.applyEdit = originalApplyEdit;
        }

        assert.equal(harness.historySubmissions.length, 2);
        assert.equal(harness.historySubmissions[0].envelope.v, 5);
        assert.equal(harness.historySubmissions[1].envelope.v, 7);
        assert.equal(harness.getRemoteText(), 'RabcL!');
        assert.equal(harness.document.getText(), 'RabcL!');
        const active = harness.vfs.activeEditorBases.get(bufferId);
        assert.equal(active.historyCausality.valid, true);
        assert.equal(active.historyCausality.pending, undefined);
        closeHarnessDocument(harness);
    });

    it('fails closed instead of treating visible equality with tracked metadata as a no-op', async () => {
        const harness = makeHistoryWriteHarness({permission: 'review'});
        const bufferId = await confirmBase(harness, 'abc');
        harness.document.setDirtyText('abcX');
        observeDirtyChange(harness);
        harness.document.setDirtyText('abc');
        observeDirtyChange(harness);

        await assert.rejects(
            harness.vfs.flushLiveEditorSubmission(bufferId),
            /insertion must use insert tracking/i,
        );

        assert.equal(harness.historySubmissions.length, 0);
        assert.equal(harness.getRemoteText(), 'abc');
        const active = harness.vfs.activeEditorBases.get(bufferId);
        assert.equal(active.historyCausality.valid, true);
        assert.ok(active.historyCausality.pending);
        assert.notDeepEqual(
            serializeHistoryOtSnapshot(applyHistoryOtOperations(
                active.historyCausality.remoteSnapshot,
                active.historyCausality.pending,
            )),
            {content: 'abc'},
        );
        closeHarnessDocument(harness);
    });

    it('forces tracked History writes for review permission and keeps non-doc entities readonly', async () => {
        const harness = makeHistoryWriteHarness({permission: 'review'});
        await confirmBase(harness, 'abc');
        harness.vfs._resolveUri = async () => ({
            fileName: 'main.tex',
            fileType: 'doc',
            fileEntity: harness.doc,
        });
        assert.equal((await harness.vfs.resolve(harness.uri)).permissions, undefined);

        harness.document.setDirtyText('abLc');
        observeDirtyChange(harness);
        harness.vfs.observeWillSaveTextDocument(harness.document);
        await harness.vfs.writeFile(
            harness.uri,
            new TextEncoder().encode('abLc'),
            false,
            true,
        );

        assert.equal(harness.historySubmissions.length, 1);
        assert.deepEqual(harness.historySubmissions[0].intent, {kind: 'tracked-write'});
        assert.equal(typeof harness.historySubmissions[0].envelope.meta.tc, 'string');
        assert.match(JSON.stringify(harness.historySubmissions[0].envelope.op), /tracking/);

        harness.vfs._resolveUri = async () => ({
            fileName: 'figure.pdf',
            fileType: 'file',
            fileEntity: {
                _id: 'file-1',
                name: 'figure.pdf',
                _type: 'file',
                linkedFileData: null,
                created: new Date(0).toISOString(),
            },
        });
        assert.equal(
            (await harness.vfs.resolve(harness.uri)).permissions,
            vscodeStub.FilePermission.Readonly,
        );
    });

    it('uses the resource-scoped tracked-write opt-in for an owner', async () => {
        const harness = makeHistoryWriteHarness({permission: 'owner'});
        await confirmBase(harness, 'abc');
        const originalConfiguration = vscodeStub.workspace.getConfiguration;
        try {
            vscodeStub.workspace.getConfiguration = () => ({
                get: (key: string, fallback: unknown) =>
                    key === 'trackChanges.enabled' ? true : fallback,
            });
            await write(harness, 'abcL');
        } finally {
            vscodeStub.workspace.getConfiguration = originalConfiguration;
        }

        assert.deepEqual(harness.historySubmissions[0].intent, {kind: 'tracked-write'});
        assert.match(JSON.stringify(harness.historySubmissions[0].envelope.op), /tracking/);
    });

    it('blocks a History save when the authenticated account rotates after editor binding', async () => {
        const harness = makeHistoryWriteHarness();
        await confirmBase(harness, 'abc');
        harness.document.setDirtyText('abcL');
        observeDirtyChange(harness);
        harness.vfs.observeWillSaveTextDocument(harness.document);
        harness.vfs.context.globalState.get = () => ({
            server: {login: {userId: 'other-user', identity: {cookies: {}}}},
        });

        await assert.rejects(
            harness.vfs.writeFile(
                harness.uri,
                new TextEncoder().encode('abcL'),
                false,
                true,
            ),
            /authenticated Overleaf account changed/i,
        );
        assert.equal(harness.historySubmissions.length, 0);
        assert.equal(harness.document.isDirty, true);
        assert.equal(harness.getRemoteText(), 'abc');
    });

    it('rebases a collaborator operation through a dirty History editor with one targeted edit', async () => {
        const harness = makeHistoryWriteHarness();
        harness.doc.providerMtime = 1000;
        harness.doc.providerSize = 3;
        await confirmBase(harness, 'abc');
        const opened = await harness.vfs.resolve(harness.uri);
        harness.document.setDirtyText('abcL');
        observeDirtyChange(harness);
        const originalApplyEdit = vscodeStub.workspace.applyEdit;
        let targetedEdits = 0;
        try {
            vscodeStub.workspace.applyEdit = async (edit: WorkspaceEditStub) => {
                const replacement = edit.replacements[0];
                assert.ok(replacement);
                targetedEdits += 1;
                const before = harness.document.getText();
                harness.document.setDirtyText(
                    before.slice(0, replacement.range.start)
                    + replacement.text
                    + before.slice(replacement.range.end),
                );
                harness.vfs.observeChangedTextDocument({
                    document: harness.document,
                    contentChanges: harness.document.takeContentChanges(),
                });
                return true;
            };

            await harness.applyCollaborator([{textOperation: [1, 'R', 2]}]);
        } finally {
            vscodeStub.workspace.applyEdit = originalApplyEdit;
        }

        assert.equal(targetedEdits, 1);
        assert.equal(harness.document.getText(), 'aRbcL');
        assert.equal(harness.document.isDirty, true);
        assert.equal(harness.doc.remoteCache, 'aRbc');
        assert.equal(harness.doc.localCache, undefined);
        const active = harness.vfs.activeEditorBases.get(
            harness.vfs.editorBufferIds.get(harness.document),
        );
        assert.equal(active.historyCausality.valid, true);
        assert.equal(active.historyCausality.remoteVersion, 6);
        assert.equal(getVisibleHistoryOtText(active.historyCausality.remoteSnapshot), 'aRbc');
        const afterCollaborator = await harness.vfs.resolve(harness.uri);
        assert.equal(afterCollaborator.mtime, opened.mtime);
        assert.equal(afterCollaborator.size, opened.size);
        assert.ok(harness.doc.providerMtime > opened.mtime);
    });

    it('commits a metadata-only History revision without inventing an editor edit', async () => {
        const harness = makeHistoryWriteHarness({
            remoteSnapshot: {
                content: 'abc',
                comments: [{id: 'c', ranges: [{pos: 0, length: 1}], resolved: false}],
            },
        });
        await confirmBase(harness, 'abc');
        const originalApplyEdit = vscodeStub.workspace.applyEdit;
        let targetedEdits = 0;
        try {
            vscodeStub.workspace.applyEdit = async () => {
                targetedEdits += 1;
                return false;
            };
            await harness.applyCollaborator([{commentId: 'c', resolved: true}]);
        } finally {
            vscodeStub.workspace.applyEdit = originalApplyEdit;
        }

        assert.equal(targetedEdits, 0);
        assert.equal(harness.document.getText(), 'abc');
        assert.equal(harness.document.version, 1);
        const active = harness.vfs.activeEditorBases.get(
            harness.vfs.editorBufferIds.get(harness.document),
        );
        assert.equal(active.historyCausality.valid, true);
        assert.equal(active.historyCausality.remoteVersion, 6);
        assert.equal((harness.getRemoteSnapshot() as any).comments[0].resolved, true);
    });

    it('preserves the acknowledged session across the production History join and a second edit', async () => {
        const harness = makeHistoryWriteHarness();
        const {vfs} = harness;
        vfs.joinFreshDocumentSession = remoteModule.VirtualFileSystem.prototype['joinFreshDocumentSession'];
        vfs.socket.waitUntilConnected = async () => 1;
        vfs.socket.joinDoc = async () => historyJoin(harness.getRemoteSnapshot(), harness.historySubmissions.length + 5);
        vfs.ensureChangesUsers = vfs.ensureCommentThreads = async () => undefined;
        await confirmBase(harness, 'abc');
        await write(harness, 'abcd');
        assert.equal(harness.doc.historyOtSession, harness.historySession);
        assert.equal(vfs.pendingDocumentUpdates.size, 0);
        await write(harness, 'abcde');
        assert.equal(harness.getRemoteText(), 'abcde');
        assert.equal(harness.historySubmissions.length, 2);
        assert.equal(vfs.pendingDocumentUpdates.size, 0);
    });

    it('advertises tools in a trusted remote workspace before sharing but refuses access', async () => {
        const api = vscodeStub as any;
        const workspace = api.workspace;
        const original = {...workspace};
        let trust!: () => void;
        let folders!: () => void;
        let registrations = 0;
        let endpoint = '';
        let removed = '';
        api.cursor = {mcp: {
            registerServer(config: any) { registrations++; endpoint = config.server.args[1]; },
            unregisterServer(name: string) { removed = name; },
        }};
        workspace.isTrusted = false;
        workspace.workspaceFolders = [{uri: makeUri('/Example')}];
        workspace.onDidGrantWorkspaceTrust = (fn: () => void) => { trust = fn; return new DisposableStub(); };
        workspace.onDidChangeWorkspaceFolders = (fn: () => void) => { folders = fn; return new DisposableStub(); };
        const registration = agentModule.registerAgentEditing({} as any);
        const tick = () => new Promise(resolve => setImmediate(resolve));
        try {
            await tick();
            assert.equal(registrations, 0);
            workspace.workspaceFolders = [{uri: makeUri('/Example', 'file')}];
            workspace.isTrusted = true;
            trust();
            await tick();
            assert.equal(registrations, 0);
            workspace.workspaceFolders = [{uri: makeUri('/Example')}];
            folders();
            folders();
            await tick();
            assert.equal(registrations, 1);
            const client = createConnection(endpoint);
            try {
                const replies = createInterface({input: client})[Symbol.asyncIterator]();
                const request = async (method: string, params = {}) => {
                    client.write(JSON.stringify({jsonrpc: '2.0', id: 1, method, params}) + '\n');
                    return JSON.parse((await replies.next()).value).result;
                };
                assert.equal((await request('tools/list')).tools.length, 2);
                for (const args of [null, [], {file: false}, {path: 'a.tex'}, {file: 'a.tex', extra: 1},
                    {pick: false}, {pick: 'true'}, {file: 'a.tex', pick: true}]) {
                    client.write(JSON.stringify({jsonrpc: '2.0', id: 2, method: 'tools/call',
                        params: {name: 'overleaf_read', arguments: args}}) + '\n');
                    assert.equal(JSON.parse((await replies.next()).value).error.code, -32602);
                }
                const read = await request('tools/call', {name: 'overleaf_read'});
                assert.ok(read.isError);
                assert.match(read.content[0].text, /No Overleaf text/);
                const edit = await request('tools/call', {name: 'overleaf_replace',
                    arguments: {revision: 'fake', oldText: 'one', newText: 'two'}});
                assert.ok(edit.isError);
                assert.match(edit.content[0].text, /No Overleaf text/);
            } finally {
                client.destroy();
            }
        } finally {
            registration.dispose();
            delete api.cursor;
            for (const key of Object.keys(workspace)) {
                if (!(key in original)) { delete workspace[key]; }
            }
            Object.assign(workspace, original);
        }
        await tick();
        assert.equal(removed, 'overleaf-workshop');
    });

    describe('Agent file requests', () => {
        const workspace = vscodeStub.workspace as any;
        const originalShow = vscodeStub.window.showTextDocument;
        const originalWarning = vscodeStub.window.showWarningMessage;
        const root = makeUri('/Project/');
        let original: any;
        let requests: string[];
        let opened: string[];
        let allow: boolean;
        let files: InstanceType<typeof agentModule.AgentFileAccess>;
        beforeEach(() => {
            original = {...workspace};
            requests = [];
            opened = [];
            allow = true;
            workspace.isTrusted = true;
            workspace.workspaceFolders = [{uri: root}];
            workspace.openTextDocument = async (uri: TestUri) => {
                opened.push(uri.path);
                return new TestTextDocument(uri, uri.path);
            };
            vscodeStub.window.showWarningMessage = async (_message, options, button) => {
                assert.equal(options.modal, true);
                requests.push(options.detail);
                return allow ? button : undefined;
            };
            const basis = {};
            files = new agentModule.AgentFileAccess({prefetch: async () => ({
                init: async () => {},
                walk: (filter: (entity: object) => boolean) =>
                    ['/chapters/main.tex', '/appendix/main.tex', '/refs.bib', '/figure.pdf', '/../bad.tex']
                        .filter(path => filter({_type: path.endsWith('.pdf') ? 'file' : 'doc'})).map(path => ({path})),
                _resolveUri: async (uri: TestUri) => ({fileType: uri.path.endsWith('.tex') ? 'doc' : 'file'}),
                agentEditBasis: () => basis,
            } as any)});
        });
        afterEach(() => {
            delete (vscodeStub.window as any).showQuickPick;
            vscodeStub.window.showWarningMessage = originalWarning;
            for (const key of Object.keys(workspace)) {
                if (!(key in original)) { delete workspace[key]; }
            }
            Object.assign(workspace, original);
        });

        it('searches Agent files locally, disambiguates folders and opens only the approved document', async () => {
            (vscodeStub.window as any).showQuickPick = async (items: any[], options: any) => {
                assert.ok(options.matchOnDescription);
                assert.match(options.title, /Project/);
                assert.deepEqual(items.map(i => [i.label, i.description]), [
                    ['main.tex', 'appendix/main.tex'], ['main.tex', 'chapters/main.tex'], ['refs.bib', undefined],
                ]);
                return items[1];
            };
            const selected = await files.pickAndRead();
            assert.equal(selected.file, 'chapters/main.tex');
            assert.equal(selected.text, '/Project/chapters/main.tex');
            assert.equal((await files.pickForChat())?.getText(), selected.text);
            assert.equal(files.forRevision(selected.revision).document.getText(), selected.text);
            assert.deepEqual(opened, ['/Project/chapters/main.tex']);
            assert.equal(requests.length, 1);
        });

        it('does not grant Agent access on picker cancellation, refusal or workspace changes', async () => {
            const window = vscodeStub.window as any;
            window.showQuickPick = async () => undefined;
            assert.equal(await files.pickForChat(), undefined);
            await assert.rejects(files.pickAndRead(), /cancelled/);
            assert.equal(requests.length, 0);
            window.showQuickPick = async (items: any[]) => items[0];
            allow = false;
            await assert.rejects(files.pickAndRead(), /denied/);
            allow = true;
            window.showQuickPick = async (items: any[]) => {
                workspace.workspaceFolders = [{uri: makeUri('/Another')}];
                return items[0];
            };
            await assert.rejects(files.pickAndRead(), /cancelled/);
            assert.equal(requests.length, 1);
            assert.deepEqual(opened, []);
            assert.deepEqual(files.labels, []);
        });

        it('rejects ambiguous roots and non-relative paths before showing a prompt', async () => {
            for (const name of ['', '.', '..', '/a.tex', 'a//b.tex', 'a/../b.tex', 'a\\b.tex', 'a%2fb.tex',
                'file:a', 'a?user=x', 'a#b', 'a\nb.tex', 'a\u202eb.tex', 'a/ b.tex']) {
                await assert.rejects(files.read(name), /relative/);
            }
            for (const roots of [[], [root, root], [makeUri('/Project/sub')], [makeUri('/tmp', 'file')]]) {
                workspace.workspaceFolders = roots.map(uri => ({uri}));
                await assert.rejects(files.read('a.tex'), /trusted/);
            }
            workspace.workspaceFolders = [{uri: root}];
            workspace.isTrusted = false;
            await assert.rejects(files.read('a.tex'), /trusted/);
            assert.deepEqual(requests, []);
            assert.deepEqual(opened, []);
        });

        it('requires consent before opening, rejects non-documents and cancels pending access on stop', async () => {
            allow = false;
            await assert.rejects(files.read('正文/a b.tex'), /denied/);
            assert.match(requests[0], /Server: server\nProject: Project\nFile: 正文\/a b.tex\n/);
            assert.doesNotMatch(requests[0], /user-1|project-1/);
            allow = true;
            await assert.rejects(files.read('figure.pdf'), /No editable/);
            const pending = files.read('a.tex');
            await assert.rejects(files.read('b.tex'), /Wait/);
            files.clear();
            await assert.rejects(pending, /cancelled/);
            assert.deepEqual(opened, []);
            assert.deepEqual(files.labels, []);
        });

        it('cancels pending Agent access on close even when the host retains the document', async () => {
            vscodeStub.window.showTextDocument = async document => { files.close(document.uri); };
            try {
                await assert.rejects(files.read('a.tex'), /cancelled/);
                assert.deepEqual(files.labels, []);
            } finally {
                vscodeStub.window.showTextDocument = originalShow;
            }
        });

        it('binds each revision to its approved path and revokes access on close or project change', async () => {
            const a = await files.read('one/a.tex');
            const b = await files.read('two/a.tex');
            assert.equal(a.text, '/Project/one/a.tex');
            assert.equal(b.text, '/Project/two/a.tex');
            assert.equal(files.forRevision(a.revision).document.getText(), a.text);
            const again = await files.read('one/a.tex');
            assert.throws(() => files.forRevision(a.revision), /Stale/);
            assert.equal(requests.length, 2);
            assert.equal(opened.length, 2);
            files.close(makeUri('/Project/one/a.tex') as any);
            assert.throws(() => files.forRevision(again.revision), /Stale/);
            assert.equal(files.forRevision(b.revision).document.getText(), b.text);
            await files.read('one/a.tex');
            assert.equal(requests.length, 3);
            workspace.workspaceFolders = [{uri: root.with({query: 'user=user-2&project=project-1'})}];
            assert.throws(() => files.forRevision(b.revision), /no longer/);
            await assert.rejects(files.read('two/a.tex'), /no longer/);
            files.clear();
            assert.throws(() => files.forRevision(b.revision), /No Overleaf/);
        });
    });

    it('adds only the selected text or the exact remote file to the current Agent draft', async () => {
        const original = vscodeStub.commands.executeCommand;
        const calls: any[][] = [];
        vscodeStub.commands.executeCommand = async (...args) => { calls.push(args); };
        const uri = makeUri('/project/sections/test.tex');
        const selection = {isEmpty: false, start: {line: 2, character: 4}, end: {line: 3, character: 1}};
        const document = {uri, languageId: 'latex', getText: (range: any) => {
            assert.equal(range, selection);
            return 'one\n二';
        }};
        try {
            await agentModule.attachToAgentChat(document as any, selection as any, () => true);
            await agentModule.attachToAgentChat(document as any, {isEmpty: true} as any, () => true);
            await agentModule.attachToAgentChat(document as any, {isEmpty: true} as any, () => false);
            const [guide, selected] = calls[0][1].codeSelections;
            assert.equal(guide.uri.scheme, 'file');
            assert.match(guide.uri.path, /Overleaf-Tools[.]md$/);
            assert.match(guide.rawText, /virtual editor/);
            assert.match(guide.rawText, /overleaf_read/);
            assert.match(guide.rawText, /overleaf_replace/);
            assert.ok(!guide.rawText.includes('test.tex'));
            assert.deepEqual(selected, {
                uri, rawText: 'one\n二', text: '```latex\none\n二\n```',
                range: {selectionStartLineNumber: 3, selectionStartColumn: 5, positionLineNumber: 4, positionColumn: 2},
            });
            assert.deepEqual(calls.map(call => call[0]), [
                'composer.addsymbolstocomposer', 'composer.addsymbolstocomposer',
                'composer.addfilestocomposer', 'composer.addsymbolstocomposer',
            ]);
            assert.equal(calls[0][1].codeSelections.length, 2);
            for (const call of [calls[1], calls[3]]) {
                assert.deepEqual(call[1].codeSelections.map((item: any) => item.rawText), [guide.rawText]);
            }
            assert.deepEqual(calls[2], ['composer.addfilestocomposer', uri, {useExactResource: true}]);
        } finally {
            vscodeStub.commands.executeCommand = original;
        }
    });

    it('changes only the shared selection through a tracked History submission', async () => {
        const harness = makeHistoryWriteHarness({remoteText: 'abc abc', permission: 'review'});
        await confirmBase(harness, 'abc abc');
        const target = new agentModule.AgentEditor(harness.document as any,
            {isEmpty: false, start: 4, end: 7} as any, harness.vfs);
        const read = target.read();
        assert.equal(read.text, 'abc');
        assert.equal(read.file, 'main.tex');
        await assert.rejects(target.replace(read.revision, 'abc abc', 'x'), /unique/);
        await assert.rejects(target.replace(read.revision, 'abc', 'a\0c'), /NUL/);
        const original = vscodeStub.workspace.applyEdit;
        try {
            vscodeStub.workspace.applyEdit = edit => applyFirstWorkspaceReplacement(harness, edit);
            await target.replace(read.revision, 'abc', '新文本');
            assert.equal(harness.getRemoteText(), 'abc 新文本');
            assert.deepEqual(harness.historySubmissions[0].intent, {kind: 'tracked-write'});
            assert.equal(target.read().text, '新文本');
            await assert.rejects(target.replace(read.revision, 'abc', 'again'), /Stale/);
            assert.equal(harness.historySubmissions.length, 1);
        } finally {
            vscodeStub.workspace.applyEdit = original;
        }
    });

    it('blocks ambiguous Agent changes, stale revisions, and reads of a pending remote refresh', async () => {
        const harness = makeHistoryWriteHarness({remoteText: 'abc abc'});
        await confirmBase(harness, 'abc abc');
        const target = new agentModule.AgentEditor(harness.document as any, {isEmpty: true} as any, harness.vfs);
        const read = target.read();
        assert.equal(read.scope, 'file');
        await assert.rejects(target.replace(read.revision, 'abc', 'x'), /unique/);
        await harness.applyCollaborator([{textOperation: ['R', 7]}]);
        await assert.rejects(target.replace(read.revision, 'abc abc', 'x'), /Stale/);
        assert.throws(() => target.read(), /synchronization/);
        assert.equal(harness.historySubmissions.length, 0);
        assert.equal(harness.getRemoteText(), 'Rabc abc');
    });

    it('edits a unique passage in a shared ShareJS file while honoring read-only permission', async () => {
        const harness = makeHarness({remoteText: 'abc def'});
        await confirmBase(harness, 'abc def');
        const target = new agentModule.AgentEditor(harness.document as any, {isEmpty: true} as any, harness.vfs);
        harness.vfs.permissionsLevel = 'readOnly';
        assert.throws(() => target.read(), /synchronization/);
        harness.vfs.permissionsLevel = 'owner';
        const read = target.read();
        const original = vscodeStub.workspace.applyEdit;
        try {
            vscodeStub.workspace.applyEdit = edit => applyFirstWorkspaceReplacement(harness, edit);
            await target.replace(read.revision, 'def', 'xyz');
            assert.equal(harness.getRemoteText(), 'abc xyz');
            assert.equal(harness.submissions.length, 1);
        } finally {
            vscodeStub.workspace.applyEdit = original;
        }
    });

    it('keeps the History file timestamp stable for presentation-only refreshes', async () => {
        const harness = makeHistoryWriteHarness();
        harness.vfs.refreshHistoryOtRuntime(harness.doc);
        const mtime = harness.doc.providerMtime;
        harness.vfs.refreshHistoryOtRuntime(harness.doc);
        assert.equal(harness.doc.providerMtime, mtime);
    });

    it('does not ask to reload a confirmed History editor on repeated provider reads', async () => {
        const harness = makeHistoryWriteHarness();
        const id = await confirmBase(harness, 'abc');
        // A real History join does not create a ShareJS causal ledger.
        harness.vfs.activeEditorBases.get(id).causality.valid = false;
        const original = vscodeStub.window.showWarningMessage;
        let prompts = 0;
        try {
            vscodeStub.window.showWarningMessage = async () => { prompts++; };
            await harness.vfs.openFile(harness.uri);
            await harness.vfs.openFile(harness.uri);
            assert.equal(prompts, 0);
        } finally {
            vscodeStub.window.showWarningMessage = original;
        }
    });

    for (const intermediate of [false, true]) {
        it(`coalesces burst History edits with intermediate callback=${intermediate}`, async () => {
            const harness = makeHistoryWriteHarness();
            const id = await confirmBase(harness, 'abc');
            const refresh = (text: string) => {
                harness.document.setProviderText(text);
                harness.vfs.observeChangedTextDocument({
                    document: harness.document, contentChanges: harness.document.takeContentChanges(),
                });
            };
            await harness.applyCollaborator([{textOperation: [1, 'R', 2]}]);
            await harness.vfs.openFile(harness.uri);
            await harness.applyCollaborator([{textOperation: [2, 'S', 2]}]);
            if (intermediate) { refresh('aRbc'); }
            await harness.applyCollaborator([{textOperation: [3, 'T', 2]}]);
            const active = harness.vfs.activeEditorBases.get(id);
            assert.equal(active.historyCausality.valid, true);
            assert.equal(active.version, 5);
            await harness.vfs.openFile(harness.uri);
            assert.equal(harness.vfs.pendingReadTickets.get(harness.uri.toString())
                ?.requiresExplicitConfirmation, false);
            refresh('aRSTbc');
            assert.equal(active.historyCausality.valid, true);
            assert.equal(active.historyCausality.remoteVersion, 8);
            assert.equal(harness.document.isDirty, false);
            await write(harness, 'aRSTbcL');
            assert.equal(harness.getRemoteText(), 'aRSTbcL');
            assert.equal(harness.historySubmissions.length, 1);
            assert.equal(harness.historySubmissions[0].envelope.v, 8);
        });
    }

    it('commits a History burst that returns to the original clean text without a callback', async () => {
        const harness = makeHistoryWriteHarness();
        const id = await confirmBase(harness, 'abc');
        await harness.applyCollaborator([{textOperation: [1, 'R', 2]}]);
        await harness.applyCollaborator([{textOperation: [1, -1, 2]}]);
        const active = harness.vfs.activeEditorBases.get(id);
        assert.equal(active.historyCausality.valid, true);
        assert.equal(active.version, 7);
        assert.equal(harness.vfs.historyCleanEditorRefreshMap().size, 0);
        await write(harness, 'abcL');
        assert.equal(harness.getRemoteText(), 'abcL');
    });

    it('accepts a History save superseded by further acknowledged typing without resending it', async () => {
        const harness = makeHistoryWriteHarness();
        const id = await confirmBase(harness, 'abc');
        harness.vfs.activeEditorBases.get(id).causality.valid = false;
        harness.document.setDirtyText('abcL');
        observeDirtyChange(harness);
        harness.setBeforeNextAck(() => {
            harness.document.setDirtyText('abcLM');
            observeDirtyChange(harness);
        });
        await harness.vfs.writeFile(harness.uri, Buffer.from('abcL'), false, true);
        assert.equal(harness.getRemoteText(), 'abcLM');
        assert.equal(harness.historySubmissions.length, 2);
        assert.deepEqual(harness.recoveryReasons, []);
    });

    it('promotes a clean History provider refresh only after its exact editor callback', async () => {
        const harness = makeHistoryWriteHarness();
        await confirmBase(harness, 'abc');

        await harness.applyCollaborator([{textOperation: [1, 'R', 2]}]);

        const bufferId = harness.vfs.editorBufferIds.get(harness.document);
        assert.equal(harness.document.getText(), 'abc');
        assert.equal(harness.vfs.historyCleanEditorRefreshMap().has(bufferId), true);
        harness.vfs.stageProviderRead(harness.uri, harness.doc, 'aRbc');
        assert.equal(
            harness.vfs.pendingReadTickets.get(harness.uri.toString())
                ?.requiresExplicitConfirmation,
            false,
        );
        harness.document.setProviderText('aRbc');
        harness.vfs.observeChangedTextDocument({
            document: harness.document,
            contentChanges: harness.document.takeContentChanges(),
        });

        const active = harness.vfs.activeEditorBases.get(bufferId);
        assert.equal(active.historyCausality.valid, true);
        assert.equal(active.historyCausality.remoteVersion, 6);
        assert.equal(harness.document.getText(), 'aRbc');
        assert.equal(harness.document.isDirty, false);
        assert.equal(harness.doc.localCache, 'aRbc');
        assert.equal(harness.vfs.historyCleanEditorRefreshMap().has(bufferId), false);

        harness.document.setDirtyText('aRbcL');
        observeDirtyChange(harness);
        harness.vfs.observeWillSaveTextDocument(harness.document);
        await harness.vfs.writeFileNow(
            harness.uri,
            new TextEncoder().encode('aRbcL'),
            false,
            true,
        );
        assert.equal(harness.getRemoteText(), 'aRbcL');
    });

    for (const cleanReload of [
        {
            label: 'line replacement',
            changes: [{rangeOffset: 0, rangeLength: 3, text: 'aRbc'}],
            versionAdvance: 1,
        },
        {
            label: 'full setValue',
            changes: [{rangeOffset: 0, rangeLength: 7, text: 'aRbc\ndef'}],
            versionAdvance: 1,
        },
        {
            label: 'empty change list',
            changes: [],
            versionAdvance: 1,
        },
        {
            label: 'document version jump',
            changes: [{rangeOffset: 1, rangeLength: 0, text: 'R'}],
            versionAdvance: 4,
        },
    ]) {
        it(`accepts a clean History provider reload reported as ${cleanReload.label}`, async () => {
            const harness = makeHistoryWriteHarness({remoteText: 'abc\ndef'});
            await confirmBase(harness, 'abc\ndef');
            await harness.applyCollaborator([{textOperation: [1, 'R', 6]}]);
            const bufferId = harness.vfs.editorBufferIds.get(harness.document);

            harness.document.setProviderTextWithChanges(
                'aRbc\ndef',
                cleanReload.changes,
                cleanReload.versionAdvance,
            );
            harness.vfs.observeChangedTextDocument({
                document: harness.document,
                contentChanges: harness.document.takeContentChanges(),
            });

            const active = harness.vfs.activeEditorBases.get(bufferId);
            assert.equal(active.historyCausality.valid, true);
            assert.equal(active.historyCausality.remoteVersion, 6);
            assert.equal(active.historyCausality.documentVersion, harness.document.version);
            assert.equal(harness.vfs.historyCleanEditorRefreshMap().has(bufferId), false);
        });
    }

    it('rejects a clean History provider callback with the wrong final text', async () => {
        const harness = makeHistoryWriteHarness();
        await confirmBase(harness, 'abc');
        await harness.applyCollaborator([{textOperation: [1, 'R', 2]}]);
        const bufferId = harness.vfs.editorBufferIds.get(harness.document);

        harness.document.setProviderTextWithChanges(
            'wrong',
            [{rangeOffset: 0, rangeLength: 3, text: 'wrong'}],
        );
        harness.vfs.observeChangedTextDocument({
            document: harness.document,
            contentChanges: harness.document.takeContentChanges(),
        });

        assert.equal(
            harness.vfs.activeEditorBases.get(bufferId).historyCausality.valid,
            false,
        );
        assert.equal(harness.vfs.historyCleanEditorRefreshMap().has(bufferId), false);
    });

    it('rebases disjoint typing on a clean History editor before the provider callback', async () => {
        const harness = makeHistoryWriteHarness();
        const id = await confirmBase(harness, 'abc');
        await harness.applyCollaborator([{textOperation: [1, 'R', 2]}]);
        await harness.applyCollaborator([{textOperation: [2, 'S', 2]}]);
        const original = vscodeStub.workspace.applyEdit;
        try {
            vscodeStub.workspace.applyEdit = edit => applyFirstWorkspaceReplacement(harness, edit);
            harness.document.setDirtyText('abcL');
            observeDirtyChange(harness);
            await harness.vfs.remoteUpdateQueueMap().get('doc-1');
            assert.equal(harness.document.getText(), 'aRSbcL');
            assert.equal(harness.vfs.activeEditorBases.get(id).historyCausality.valid, true);
            await harness.vfs.writeFile(harness.uri, Buffer.from('aRSbcL'), false, true);
            assert.equal(harness.historySubmissions.length, 1);
            assert.equal(harness.getRemoteText(), 'aRSbcL');
        } finally {
            vscodeStub.workspace.applyEdit = original;
        }
    });

    it('keeps an overlapping local replacement out of the pending History refresh', async () => {
        const harness = makeHistoryWriteHarness();
        const id = await confirmBase(harness, 'abc');
        await harness.applyCollaborator([{textOperation: [1, 'R', 2]}]);
        harness.document.setDirtyText('aLc');
        observeDirtyChange(harness);
        assert.equal(harness.vfs.activeEditorBases.get(id).historyCausality.valid, false);
        assert.equal(harness.document.getText(), 'aLc');
        assert.equal(harness.getRemoteText(), 'aRbc');
        assert.equal(harness.historySubmissions.length, 0);
    });

    it('rejects a History provider refresh if the editor became dirty with the remote text', async () => {
        const harness = makeHistoryWriteHarness();
        await confirmBase(harness, 'abc');
        await harness.applyCollaborator([{textOperation: [1, 'R', 2]}]);
        const bufferId = harness.vfs.editorBufferIds.get(harness.document);

        harness.document.setDirtyText('aRbc');
        harness.vfs.observeChangedTextDocument({
            document: harness.document,
            contentChanges: harness.document.takeContentChanges(),
        });

        assert.equal(
            harness.vfs.activeEditorBases.get(bufferId).historyCausality.valid,
            false,
        );
    });

    it('rejects a History clean refresh after active-buffer or sender-generation rebinding', async () => {
        for (const mutation of ['active', 'generation'] as const) {
            const harness = makeHistoryWriteHarness();
            await confirmBase(harness, 'abc');
            await harness.applyCollaborator([{textOperation: [1, 'R', 2]}]);
            const bufferId = harness.vfs.editorBufferIds.get(harness.document);
            if (mutation === 'active') {
                const active = harness.vfs.activeEditorBases.get(bufferId);
                harness.vfs.activeEditorBases.set(bufferId, {...active});
            } else {
                harness.vfs.socket.generation += 1;
            }
            harness.document.setProviderText('aRbc');
            harness.vfs.observeChangedTextDocument({
                document: harness.document,
                contentChanges: harness.document.takeContentChanges(),
            });
            assert.equal(
                harness.vfs.activeEditorBases.get(bufferId).historyCausality.valid,
                false,
                mutation,
            );
        }
    });

    it('keeps dirty History WorkspaceEdit feedback shape-strict', async () => {
        const harness = makeHistoryWriteHarness();
        await confirmBase(harness, 'abc');
        harness.document.setDirtyText('abcL');
        observeDirtyChange(harness);
        const originalApplyEdit = vscodeStub.workspace.applyEdit;
        try {
            vscodeStub.workspace.applyEdit = async (edit: WorkspaceEditStub) => {
                const replacement = edit.replacements[0];
                assert.ok(replacement);
                const before = harness.document.getText();
                const after = before.slice(0, replacement.range.start)
                    + replacement.text
                    + before.slice(replacement.range.end);
                harness.document.setProviderTextWithChanges(after, [{
                    rangeOffset: 0,
                    rangeLength: before.length,
                    text: after,
                }]);
                harness.document.isDirty = true;
                harness.vfs.observeChangedTextDocument({
                    document: harness.document,
                    contentChanges: harness.document.takeContentChanges(),
                });
                return true;
            };
            await harness.applyCollaborator([{textOperation: [1, 'R', 2]}]);
        } finally {
            vscodeStub.workspace.applyEdit = originalApplyEdit;
        }

        const bufferId = harness.vfs.editorBufferIds.get(harness.document);
        assert.equal(
            harness.vfs.activeEditorBases.get(bufferId).historyCausality.valid,
            false,
        );
    });

    it('reconciles a confirmed History write through a contiguous advanced fresh join', async () => {
        const harness = makeHistoryWriteHarness();
        const bufferId = await confirmBase(harness, 'abc');
        harness.document.setDirtyText('abcL');
        observeDirtyChange(harness);
        harness.vfs.observeWillSaveTextDocument(harness.document);
        harness.setAfterNextAck(() => harness.applyCollaborator([
            {textOperation: ['R', 4]},
        ]));
        const originalApplyEdit = vscodeStub.workspace.applyEdit;
        try {
            vscodeStub.workspace.applyEdit = async (edit: WorkspaceEditStub) =>
                applyFirstWorkspaceReplacement(harness, edit);
            await harness.vfs.writeFileNow(
                harness.uri,
                new TextEncoder().encode('abcL'),
                false,
                true,
            );
        } finally {
            vscodeStub.workspace.applyEdit = originalApplyEdit;
        }

        const active = harness.vfs.activeEditorBases.get(bufferId);
        assert.equal(harness.historySubmissions.length, 1);
        assert.equal(harness.getJoinCount(), 1);
        assert.equal(harness.getRemoteText(), 'RabcL');
        assert.equal(harness.document.getText(), 'RabcL');
        assert.equal(harness.vfs.pendingDocumentUpdates.has(bufferId), false);
        assert.equal(active.historyCausality.valid, true);
        assert.equal(active.historyCausality.authority, 'ready');
        assert.equal(active.historyCausality.remoteVersion, 7);
        assert.deepEqual(harness.recoveryReasons, []);
        const record = await harness.store.resolveCurrentRecord(active.recordName, {
            identity: active.identity,
            bufferIncarnationId: bufferId,
            baseVersion: 7,
            baseText: 'RabcL',
            dirtyText: 'RabcL',
        });
        assert.equal(record.kind, 'valid');
        if (record.kind === 'valid') {
            assert.equal(record.record.pendingWrite, undefined);
        }

        harness.vfs.observeWillSaveTextDocument(harness.document);
        await harness.vfs.writeFileNow(
            harness.uri,
            new TextEncoder().encode('RabcL'),
            false,
            true,
        );
        assert.equal(harness.historySubmissions.length, 1);
    });

    it('hands a post-join History update across the durable reconciliation barrier exactly once', async () => {
        const harness = makeHistoryWriteHarness();
        const bufferId = await confirmBase(harness, 'abc');
        harness.document.setDirtyText('abcL');
        observeDirtyChange(harness);
        harness.vfs.observeWillSaveTextDocument(harness.document);

        const store = harness.store as any;
        const originalReplacePendingWrite = store.replacePendingWrite.bind(store);
        let releaseMarker!: () => void;
        let markerEntered!: () => void;
        const markerGate = new Promise<void>(resolve => { releaseMarker = resolve; });
        const entered = new Promise<void>(resolve => { markerEntered = resolve; });
        store.replacePendingWrite = async (...args: any[]) => {
            const record = await originalReplacePendingWrite(...args);
            markerEntered();
            await markerGate;
            return record;
        };

        const originalApplyEdit = vscodeStub.workspace.applyEdit;
        try {
            vscodeStub.workspace.applyEdit = async (edit: WorkspaceEditStub) =>
                applyFirstWorkspaceReplacement(harness, edit);
            const writePromise = harness.vfs.writeFileNow(
                harness.uri,
                new TextEncoder().encode('abcL'),
                false,
                true,
            );
            await entered;
            const activeAtMarker = harness.vfs.activeEditorBases.get(bufferId);
            const markerRecord = await harness.store.resolveCurrentRecord(activeAtMarker.recordName, {
                identity: activeAtMarker.identity,
                bufferIncarnationId: bufferId,
                baseVersion: 5,
                baseText: 'abc',
                dirtyText: 'abcL',
            });
            assert.equal(markerRecord.kind, 'valid');
            if (markerRecord.kind === 'valid') {
                assert.equal((markerRecord.record.pendingWrite as any)?.state, 'confirmed-reconciling');
                assert.equal(
                    (markerRecord.record.pendingWrite as any)?.historyConfirmationVersion,
                    5,
                );
            }

            await harness.applyCollaborator([{textOperation: ['R', 4]}]);
            releaseMarker();
            await writePromise;
        } finally {
            releaseMarker();
            vscodeStub.workspace.applyEdit = originalApplyEdit;
            store.replacePendingWrite = originalReplacePendingWrite;
        }

        const active = harness.vfs.activeEditorBases.get(bufferId);
        assert.equal(harness.historySubmissions.length, 1);
        assert.equal(harness.getJoinCount(), 1);
        assert.equal(harness.getRemoteText(), 'RabcL');
        assert.equal(harness.document.getText(), 'RabcL');
        assert.equal(harness.doc.version, 7);
        assert.equal(active.historyCausality.remoteVersion, 7);
        assert.equal(active.historyCausality.authority, 'ready');
        assert.equal(harness.vfs.pendingDocumentUpdates.has(bufferId), false);
        const record = await harness.store.resolveCurrentRecord(active.recordName, {
            identity: active.identity,
            bufferIncarnationId: bufferId,
            baseVersion: 7,
            baseText: 'RabcL',
            dirtyText: 'RabcL',
        });
        assert.equal(record.kind, 'valid');
        if (record.kind === 'valid') {
            assert.equal(record.record.pendingWrite, undefined);
        }
    });

    it('persists local dirty text against the new marker when marker replacement is in flight', async () => {
        const harness = makeHistoryWriteHarness();
        const bufferId = await confirmBase(harness, 'abc');
        harness.document.setDirtyText('abcL');
        observeDirtyChange(harness);
        harness.vfs.observeWillSaveTextDocument(harness.document);

        const store = harness.store as any;
        const originalReplacePendingWrite = store.replacePendingWrite.bind(store);
        const originalReconcilePendingWrite = store.reconcilePendingWrite.bind(store);
        let releaseReplace!: () => void;
        let replaceEntered!: () => void;
        let releaseReconcile!: () => void;
        let reconcileEntered!: () => void;
        const replaceGate = new Promise<void>(resolve => { releaseReplace = resolve; });
        const replaceStarted = new Promise<void>(resolve => { replaceEntered = resolve; });
        const reconcileGate = new Promise<void>(resolve => { releaseReconcile = resolve; });
        const reconcileStarted = new Promise<void>(resolve => { reconcileEntered = resolve; });
        store.replacePendingWrite = async (...args: any[]) => {
            replaceEntered();
            await replaceGate;
            return originalReplacePendingWrite(...args);
        };
        store.reconcilePendingWrite = async (...args: any[]) => {
            reconcileEntered();
            await reconcileGate;
            return originalReconcilePendingWrite(...args);
        };

        let writePromise!: Promise<void>;
        try {
            writePromise = harness.vfs.writeFileNow(
                harness.uri,
                new TextEncoder().encode('abcL'),
                false,
                true,
            );
            void writePromise.catch(() => {});
            await replaceStarted;
            harness.document.setDirtyText('abcL!');
            observeDirtyChange(harness);
            releaseReplace();
            await reconcileStarted;

            const activeAtMarker = harness.vfs.activeEditorBases.get(bufferId);
            const markerRecord = await harness.store.resolveCurrentRecord(activeAtMarker.recordName, {
                identity: activeAtMarker.identity,
                bufferIncarnationId: bufferId,
                baseVersion: 5,
                baseText: 'abc',
                dirtyText: 'abcL!',
            });
            assert.equal(markerRecord.kind, 'valid');
            if (markerRecord.kind === 'valid') {
                assert.equal((markerRecord.record.pendingWrite as any)?.state, 'confirmed-reconciling');
                assert.equal(
                    (markerRecord.record.pendingWrite as any)?.historyConfirmationVersion,
                    5,
                );
            }
            harness.document.setDirtyText('abcL!?');
            observeDirtyChange(harness);
            releaseReconcile();
            await writePromise;
        } finally {
            releaseReplace();
            releaseReconcile();
            store.replacePendingWrite = originalReplacePendingWrite;
            store.reconcilePendingWrite = originalReconcilePendingWrite;
        }

        const active = harness.vfs.activeEditorBases.get(bufferId);
        assert.equal(harness.historySubmissions.length, 1);
        assert.equal(harness.getJoinCount(), 1);
        assert.equal(harness.getRemoteText(), 'abcL');
        assert.equal(harness.document.getText(), 'abcL!?');
        assert.equal(active.historyCausality.remoteVersion, 6);
        assert.ok(active.historyCausality.pending);
        assert.equal(harness.vfs.pendingDocumentUpdates.has(bufferId), false);
        const record = await harness.store.resolveCurrentRecord(active.recordName, {
            identity: active.identity,
            bufferIncarnationId: bufferId,
            baseVersion: 6,
            baseText: 'abcL',
            dirtyText: 'abcL!?',
        });
        assert.equal(record.kind, 'valid');
        if (record.kind === 'valid') {
            assert.equal(record.record.pendingWrite, undefined);
        }
    });

    it('retains a confirmed-reconciling owner when authority disappears before finalization', async () => {
        const harness = makeHistoryWriteHarness();
        const bufferId = await confirmBase(harness, 'abc');
        harness.document.setDirtyText('abcL');
        observeDirtyChange(harness);
        harness.vfs.observeWillSaveTextDocument(harness.document);

        const originalEnqueue = harness.vfs.enqueueConfirmedHistoryDeferredBatch.bind(harness.vfs);
        let releasePhase!: () => void;
        let phaseEntered!: () => void;
        const phaseGate = new Promise<void>(resolve => { releasePhase = resolve; });
        const phaseStarted = new Promise<void>(resolve => { phaseEntered = resolve; });
        harness.vfs.enqueueConfirmedHistoryDeferredBatch = (...args: any[]) => {
            const handoff = originalEnqueue(...args);
            const pending = args[0];
            if ((pending.durablePendingWrite as any)?.state !== 'confirmed-reconciling') {
                return handoff;
            }
            return {
                ...handoff,
                beforeBarrier: handoff.beforeBarrier.then(async () => {
                    phaseEntered();
                    await phaseGate;
                }),
            };
        };

        let firstWrite!: Promise<void>;
        let originalEnvelope: unknown;
        let originalToken: string;
        try {
            firstWrite = harness.vfs.writeFileNow(
                harness.uri,
                new TextEncoder().encode('abcL'),
                false,
                true,
            );
            void firstWrite.catch(() => {});
            await phaseStarted;
            const pending = harness.vfs.pendingDocumentUpdates.get(bufferId);
            assert.ok(pending);
            originalEnvelope = JSON.parse(JSON.stringify(pending.update));
            originalToken = pending.submissionToken;
            assert.equal(pending.confirmationVersion, 5);
            assert.equal((pending.durablePendingWrite as any)?.state, 'confirmed-reconciling');
            assert.equal(
                (pending.durablePendingWrite as any)?.historyReconciliationVersion,
                6,
            );

            harness.vfs.forceFreshConnection();
            releasePhase();
            await assert.rejects(firstWrite, /lost its document authority/i);
        } finally {
            releasePhase();
            harness.vfs.enqueueConfirmedHistoryDeferredBatch = originalEnqueue;
        }

        const retained = harness.vfs.pendingDocumentUpdates.get(bufferId);
        assert.ok(retained);
        assert.deepEqual(retained.update, originalEnvelope);
        assert.equal(retained.submissionToken, originalToken);
        assert.equal((retained.durablePendingWrite as any)?.state, 'confirmed-reconciling');
        assert.equal(harness.historySubmissions.length, 1);
        let record = await harness.store.resolveCurrentRecord(
            retained.provenanceRecordName,
            {
                identity: retained.identity,
                bufferIncarnationId: bufferId,
                baseVersion: 5,
                baseText: 'abc',
                dirtyText: 'abcL',
            },
        );
        assert.equal(record.kind, 'valid');
        assert.equal((record.kind === 'valid' ? record.record.pendingWrite : undefined as any)?.state,
            'confirmed-reconciling');

        harness.reconnectAfterConfirmedAck();
        harness.vfs.observeWillSaveTextDocument(harness.document);
        await assert.rejects(
            harness.vfs.writeFileNow(
                harness.uri,
                new TextEncoder().encode('abcL'),
                false,
                true,
            ),
            /lost its original editor incarnation|incomplete collaborator ancestry/i,
        );

        assert.equal(harness.historySubmissions.length, 1);
        assert.equal(harness.vfs.pendingDocumentUpdates.has(bufferId), false);
        const active = harness.vfs.activeEditorBases.get(bufferId);
        record = await harness.store.resolveCurrentRecord(active.recordName, {
            identity: active.identity,
            bufferIncarnationId: bufferId,
            baseVersion: 6,
            baseText: 'abcL',
            dirtyText: 'abcL',
        });
        assert.equal(record.kind, 'valid');
        if (record.kind === 'valid') {
            assert.equal(record.record.pendingWrite, undefined);
        }

        harness.vfs.observeWillSaveTextDocument(harness.document);
        await harness.vfs.writeFileNow(
            harness.uri,
            new TextEncoder().encode('abcL'),
            false,
            true,
        );
        assert.equal(harness.historySubmissions.length, 1);
    });

    it('keeps a confirmed History owner during fatal realtime shutdown', async () => {
        const harness = makeHistoryWriteHarness();
        const bufferId = await confirmBase(harness, 'abc');
        harness.document.setDirtyText('abcL');
        observeDirtyChange(harness);
        harness.vfs.observeWillSaveTextDocument(harness.document);

        const originalEnqueue = harness.vfs.enqueueConfirmedHistoryDeferredBatch.bind(harness.vfs);
        let releasePhase!: () => void;
        let phaseEntered!: () => void;
        const phaseGate = new Promise<void>(resolve => { releasePhase = resolve; });
        const phaseStarted = new Promise<void>(resolve => { phaseEntered = resolve; });
        harness.vfs.enqueueConfirmedHistoryDeferredBatch = (...args: any[]) => {
            const handoff = originalEnqueue(...args);
            const pending = args[0];
            if ((pending.durablePendingWrite as any)?.state !== 'confirmed-reconciling') {
                return handoff;
            }
            return {
                ...handoff,
                beforeBarrier: handoff.beforeBarrier.then(async () => {
                    phaseEntered();
                    await phaseGate;
                }),
            };
        };

        try {
            const saving = harness.vfs.writeFileNow(
                harness.uri,
                new TextEncoder().encode('abcL'),
                false,
                true,
            );
            void saving.catch(() => {});
            await phaseStarted;
            const pending = harness.vfs.pendingDocumentUpdates.get(bufferId);
            assert.ok(pending);
            assert.equal((pending.durablePendingWrite as any)?.state, 'confirmed-reconciling');

            harness.vfs.handleFatalRealtime(
                new RealtimeFatalError('force_disconnect', 'maintenance'),
            );
            releasePhase();
            await assert.rejects(saving, /lost its document authority/i);

            assert.strictEqual(harness.vfs.pendingDocumentUpdates.get(bufferId), pending);
            assert.equal(harness.historySubmissions.length, 1);
            const record = await harness.store.resolveCurrentRecord(
                pending.provenanceRecordName,
                {
                    identity: pending.identity,
                    bufferIncarnationId: bufferId,
                    baseVersion: 5,
                    baseText: 'abc',
                    dirtyText: 'abcL',
                },
            );
            assert.equal(record.kind, 'valid');
            assert.equal(
                (record.kind === 'valid' ? record.record.pendingWrite : undefined as any)?.state,
                'confirmed-reconciling',
            );
        } finally {
            releasePhase();
            harness.vfs.enqueueConfirmedHistoryDeferredBatch = originalEnqueue;
        }
    });

    it('retries a confirmed-retiring owner idempotently across repeated authority loss', async () => {
        const harness = makeHistoryWriteHarness();
        const bufferId = await confirmBase(harness, 'abc');
        harness.document.setDirtyText('abcL');
        observeDirtyChange(harness);
        harness.vfs.observeWillSaveTextDocument(harness.document);
        harness.setAfterNextAck(() => {
            harness.advanceRemoteWithoutEvent([{textOperation: [4, 'X']}]);
        });

        const controls = Array.from({length: 2}, () => {
            let release!: () => void;
            let enter!: () => void;
            return {
                gate: new Promise<void>(resolve => { release = resolve; }),
                started: new Promise<void>(resolve => { enter = resolve; }),
                release: () => release(),
                enter: () => enter(),
            };
        });
        const originalEnqueue = harness.vfs.enqueueConfirmedHistoryDeferredBatch.bind(harness.vfs);
        const store = harness.store as any;
        const originalReplacePendingWrite = store.replacePendingWrite.bind(store);
        let injectedGenerationThreeUpdate = false;
        store.replacePendingWrite = async (...args: any[]) => {
            const record = await originalReplacePendingWrite(...args);
            const nextMarker = args[2];
            if (!injectedGenerationThreeUpdate
                && harness.vfs.socket.generation === 3
                && nextMarker?.state === 'confirmed-retiring') {
                injectedGenerationThreeUpdate = true;
                assert.equal(
                    await harness.emitCollaborator(
                        [{textOperation: [5, 'Y']}],
                        'remote-generation-3',
                    ),
                    true,
                );
            }
            return record;
        };
        let heldPhases = 0;
        harness.vfs.enqueueConfirmedHistoryDeferredBatch = (...args: any[]) => {
            const handoff = originalEnqueue(...args);
            const pending = args[0];
            if ((pending.durablePendingWrite as any)?.state !== 'confirmed-retiring'
                || heldPhases >= controls.length) {
                return handoff;
            }
            const control = controls[heldPhases++];
            return {
                ...handoff,
                beforeBarrier: handoff.beforeBarrier.then(async () => {
                    control.enter();
                    await control.gate;
                }),
            };
        };

        const attempt = async (controlIndex: number, text: string) => {
            harness.vfs.observeWillSaveTextDocument(harness.document);
            const saving = harness.vfs.writeFileNow(
                harness.uri,
                new TextEncoder().encode(text),
                false,
                true,
            );
            void saving.catch(() => {});
            await controls[controlIndex].started;
            const pending = harness.vfs.pendingDocumentUpdates.get(bufferId);
            assert.ok(pending);
            assert.equal((pending.durablePendingWrite as any)?.state, 'confirmed-retiring');
            assert.equal(
                (pending.durablePendingWrite as any)?.historyReconciliationVersion,
                7,
            );
            harness.vfs.forceFreshConnection();
            controls[controlIndex].release();
            await assert.rejects(saving, /lost its authoritative base/i);
            assert.strictEqual(harness.vfs.pendingDocumentUpdates.get(bufferId), pending);
            assert.equal(harness.historySubmissions.length, 1);
        };

        try {
            await attempt(0, 'abcL');
            harness.document.setDirtyText('abcL!');
            observeDirtyChange(harness);
            await harness.store.flush();
            harness.reconnectAfterConfirmedAck();

            await attempt(1, 'abcL!');
            harness.document.setDirtyText('abcL!?');
            observeDirtyChange(harness);
            await harness.store.flush();
            harness.reconnectAfterConfirmedAck(3, 'public-3');
            const generationThreePending = harness.vfs.pendingDocumentUpdates.get(bufferId);
            assert.ok(generationThreePending?.historyConfirmedAdvance);
            generationThreePending.historyConfirmedAdvance.invalidReason =
                'pre-join event belonged to the retired sender generation';

            harness.vfs.observeWillSaveTextDocument(harness.document);
            await assert.rejects(
                harness.vfs.writeFileNow(
                    harness.uri,
                    new TextEncoder().encode('abcL!?'),
                    false,
                    true,
                ),
                /lost its original editor incarnation|incomplete collaborator ancestry|retired sender generation/i,
            );
        } finally {
            controls.forEach(control => control.release());
            harness.vfs.enqueueConfirmedHistoryDeferredBatch = originalEnqueue;
            store.replacePendingWrite = originalReplacePendingWrite;
        }

        assert.equal(injectedGenerationThreeUpdate, true);
        assert.equal(harness.historySubmissions.length, 1);
        assert.equal(harness.vfs.pendingDocumentUpdates.has(bufferId), false);
        assert.equal(harness.document.getText(), 'abcL!?');
        assert.equal(harness.getRemoteText(), 'abcLXY');
        const active = harness.vfs.activeEditorBases.get(bufferId);
        assert.equal(active.historyCausality.valid, false);
        const record = await harness.store.resolveCurrentRecord(active.recordName, {
            identity: active.identity,
            bufferIncarnationId: bufferId,
            baseVersion: 8,
            baseText: 'abcLXY',
            dirtyText: 'abcL!?',
        });
        assert.equal(record.kind, 'valid');
        if (record.kind === 'valid') {
            assert.equal(record.record.pendingWrite, undefined);
        }
    });

    for (const gapCase of ['missing-first', 'missing-middle'] as const) {
        it(`retires a confirmed History write with ${gapCase} collaborator ancestry`, async () => {
            const harness = makeHistoryWriteHarness();
            const bufferId = await confirmBase(harness, 'abc');
            harness.document.setDirtyText('abcL');
            observeDirtyChange(harness);
            harness.vfs.observeWillSaveTextDocument(harness.document);
            if (gapCase === 'missing-first') {
                harness.setAfterNextAck(() => {
                    harness.advanceRemoteWithoutEvent([{textOperation: [4, 'X']}]);
                });
            } else {
                harness.setAfterNextAck(async () => {
                    await harness.applyCollaborator([{textOperation: [4, 'X']}], 'remote-one');
                    harness.advanceRemoteWithoutEvent([{textOperation: [5, 'Y']}]);
                    await harness.applyCollaborator([{textOperation: [6, 'Z']}], 'remote-two');
                });
            }

            await assert.rejects(
                harness.vfs.writeFileNow(
                    harness.uri,
                    new TextEncoder().encode('abcL'),
                    false,
                    true,
                ),
                /missing revision|incomplete collaborator ancestry/,
            );

            const active = harness.vfs.activeEditorBases.get(bufferId);
            const joinedVersion = harness.doc.version as number;
            const joinedText = harness.getRemoteText();
            assert.equal(harness.historySubmissions.length, 1);
            assert.equal(harness.getJoinCount(), 1);
            assert.equal(harness.document.getText(), 'abcL');
            assert.equal(harness.vfs.pendingDocumentUpdates.has(bufferId), false);
            assert.equal(active.historyCausality.valid, false);
            assert.equal(harness.recoveryReasons.length, 1);
            const record = await harness.store.resolveCurrentRecord(active.recordName, {
                identity: active.identity,
                bufferIncarnationId: bufferId,
                baseVersion: joinedVersion,
                baseText: joinedText,
                dirtyText: 'abcL',
            });
            assert.equal(record.kind, 'valid');
            if (record.kind === 'valid') {
                assert.equal(record.record.pendingWrite, undefined);
            }

            harness.vfs.observeWillSaveTextDocument(harness.document);
            await assert.rejects(harness.vfs.writeFileNow(
                harness.uri,
                new TextEncoder().encode('abcL'),
                false,
                true,
            ));
            assert.equal(harness.historySubmissions.length, 1);
            assert.equal(harness.getJoinCount(), 1);
        });
    }

    it('retires a confirmed History write when replayed ancestry mismatches the fresh snapshot', async () => {
        const harness = makeHistoryWriteHarness();
        const bufferId = await confirmBase(harness, 'abc');
        harness.document.setDirtyText('abcL');
        observeDirtyChange(harness);
        harness.vfs.observeWillSaveTextDocument(harness.document);
        harness.setAfterNextAck(async () => {
            await harness.applyCollaborator([{textOperation: [4, 'X']}]);
            harness.replaceRemoteSnapshotWithoutVersion({content: 'different'});
        });

        await assert.rejects(
            harness.vfs.writeFileNow(
                harness.uri,
                new TextEncoder().encode('abcL'),
                false,
                true,
            ),
            /does not match the fresh snapshot/,
        );

        const active = harness.vfs.activeEditorBases.get(bufferId);
        assert.equal(harness.historySubmissions.length, 1);
        assert.equal(harness.getJoinCount(), 1);
        assert.equal(harness.vfs.pendingDocumentUpdates.has(bufferId), false);
        assert.equal(active.historyCausality.valid, false);
        assert.equal(harness.recoveryReasons.length, 1);
        const record = await harness.store.resolveCurrentRecord(active.recordName, {
            identity: active.identity,
            bufferIncarnationId: bufferId,
            baseVersion: 7,
            baseText: 'different',
            dirtyText: 'abcL',
        });
        assert.equal(record.kind, 'valid');
        if (record.kind === 'valid') {
            assert.equal(record.record.pendingWrite, undefined);
        }
    });

    it('retires confirmed History recovery without grafting it onto a reopened editor', async () => {
        const harness = makeHistoryWriteHarness();
        const oldBufferId = await confirmBase(harness, 'abc');
        harness.document.setDirtyText('abcL');
        observeDirtyChange(harness);
        harness.vfs.observeWillSaveTextDocument(harness.document);
        const oldActive = harness.vfs.activeEditorBases.get(oldBufferId);
        await harness.store.flush();
        let replacement: TestTextDocument | undefined;
        harness.setAfterNextAck(async () => {
            await harness.applyCollaborator([{textOperation: ['R', 4]}]);
            closeHarnessDocument(harness);
            replacement = new TestTextDocument(harness.uri, 'replacement sentinel');
            openTextDocuments.push(replacement);
            harness.vfs.observeOpenedTextDocument(replacement);
        });

        await assert.rejects(
            harness.vfs.writeFileNow(
                harness.uri,
                new TextEncoder().encode('abcL'),
                false,
                true,
            ),
            /lost its original editor incarnation/,
        );

        assert.ok(replacement);
        const newBufferId = harness.vfs.editorBufferIds.get(replacement);
        assert.notEqual(newBufferId, oldBufferId);
        assert.equal(replacement.getText(), 'replacement sentinel');
        assert.equal(replacement.isDirty, false);
        assert.equal(harness.vfs.activeEditorBases.has(newBufferId), false);
        assert.equal(harness.vfs.pendingDocumentUpdates.has(oldBufferId), false);
        assert.equal(harness.historySubmissions.length, 1);
        assert.equal(harness.recoveryReasons.length, 1);
        const retired = await harness.store.resolveCurrentRecord(oldActive.recordName, {
            identity: oldActive.identity,
            bufferIncarnationId: oldBufferId,
            baseVersion: 7,
            baseText: 'RabcL',
            dirtyText: 'abcL',
        });
        assert.equal(retired.kind, 'valid');
        if (retired.kind === 'valid') {
            assert.equal(retired.record.pendingWrite, undefined);
        }
    });

    it('rebases a post-submit History edit through the advanced join and sends only the remainder', async () => {
        const harness = makeHistoryWriteHarness();
        const bufferId = await confirmBase(harness, 'abc');
        harness.document.setDirtyText('abcL');
        observeDirtyChange(harness);
        harness.vfs.observeWillSaveTextDocument(harness.document);
        harness.setBeforeNextAck(() => {
            harness.document.setDirtyText('abcL!');
            observeDirtyChange(harness);
        });
        harness.setAfterNextAck(() => harness.applyCollaborator([
            {textOperation: ['R', 4]},
        ]));
        const originalApplyEdit = vscodeStub.workspace.applyEdit;
        try {
            vscodeStub.workspace.applyEdit = async (edit: WorkspaceEditStub) =>
                applyFirstWorkspaceReplacement(harness, edit);
            await harness.vfs.writeFileNow(
                harness.uri,
                new TextEncoder().encode('abcL'),
                false,
                true,
            );
        } finally {
            vscodeStub.workspace.applyEdit = originalApplyEdit;
        }

        let active = harness.vfs.activeEditorBases.get(bufferId);
        assert.equal(harness.historySubmissions.length, 1);
        assert.equal(harness.getRemoteText(), 'RabcL');
        assert.equal(harness.document.getText(), 'RabcL!');
        assert.equal(active.historyCausality.valid, true);
        assert.equal(active.historyCausality.remoteVersion, 7);
        assert.ok(active.historyCausality.pending);
        let record = await harness.store.resolveCurrentRecord(active.recordName, {
            identity: active.identity,
            bufferIncarnationId: bufferId,
            baseVersion: 7,
            baseText: 'RabcL',
            dirtyText: 'RabcL!',
        });
        assert.equal(record.kind, 'valid');
        if (record.kind === 'valid') {
            assert.equal(record.record.pendingWrite, undefined);
        }

        harness.vfs.observeWillSaveTextDocument(harness.document);
        await harness.vfs.writeFileNow(
            harness.uri,
            new TextEncoder().encode('RabcL!'),
            false,
            true,
        );
        active = harness.vfs.activeEditorBases.get(bufferId);
        assert.equal(harness.historySubmissions.length, 2);
        assert.equal(harness.historySubmissions[1].envelope.v, 7);
        assert.equal(harness.getRemoteText(), 'RabcL!');
        assert.equal(active.historyCausality.remoteVersion, 8);
        assert.equal(active.historyCausality.pending, undefined);
    });

    for (const firstOutcome of ['unknown-unapplied', 'unknown-applied'] as const) {
        it(`recovers an ${firstOutcome} History submission exactly once with dupIfSource`, async () => {
            const harness = makeHistoryWriteHarness();
            await confirmBase(harness, 'abc');
            harness.document.setDirtyText('abcL');
            observeDirtyChange(harness);
            harness.vfs.observeWillSaveTextDocument(harness.document);
            harness.setNextSubmissionMode(firstOutcome);

            await assert.rejects(
                harness.vfs.writeFileNow(
                    harness.uri,
                    new TextEncoder().encode('abcL'),
                    false,
                    true,
                ),
                (error: unknown) => error instanceof SocketRequestError && error.outcomeUnknown,
            );
            const bufferId = harness.vfs.editorBufferIds.get(harness.document);
            assert.equal(harness.vfs.pendingDocumentUpdates.has(bufferId), true);
            assert.equal(harness.document.getText(), 'abcL');

            harness.reconnectForRecovery();
            harness.vfs.observeWillSaveTextDocument(harness.document);
            await harness.vfs.writeFileNow(
                harness.uri,
                new TextEncoder().encode('abcL'),
                false,
                true,
            );

            assert.equal(harness.historySubmissions.length, 2);
            assert.deepEqual(
                harness.historySubmissions[1].envelope.dupIfSource,
                ['public-1'],
            );
            assert.equal(harness.historySubmissions[1].envelope.meta.source, 'public-2');
            assert.equal(harness.historySubmissions[1].envelope.v, 5);
            assert.equal(harness.getRemoteText(), 'abcL');
            assert.equal(harness.doc.version, 6);
            assert.equal(harness.vfs.pendingDocumentUpdates.has(bufferId), false);
            assert.equal(harness.historySession.getState().hasPendingOperation, false);
            closeHarnessDocument(harness);
        });
    }

    it('rolls back only an exact zero-wire History rejection', async () => {
        const harness = makeHistoryWriteHarness();
        await confirmBase(harness, 'abc');
        harness.document.setDirtyText('abcL');
        observeDirtyChange(harness);
        harness.vfs.observeWillSaveTextDocument(harness.document);
        harness.setNextSubmissionMode('deterministic-reject');

        await assert.rejects(
            harness.vfs.writeFileNow(
                harness.uri,
                new TextEncoder().encode('abcL'),
                false,
                true,
            ),
            (error: unknown) => error instanceof SocketRequestError && !error.outcomeUnknown,
        );

        const bufferId = harness.vfs.editorBufferIds.get(harness.document);
        const active = harness.vfs.activeEditorBases.get(bufferId);
        assert.equal(harness.historySubmissions.length, 0);
        assert.equal(harness.vfs.pendingDocumentUpdates.has(bufferId), false);
        assert.equal(harness.historySession.getState().hasPendingOperation, false);
        assert.equal(active.historyCausality.valid, true);
        assert.equal(active.historyCausality.inflightWire, undefined);
        assert.ok(active.historyCausality.pending);
        assert.equal(harness.document.getText(), 'abcL');
        assert.equal(harness.getRemoteText(), 'abc');
    });

    it('clears an unsent History intent without resurrecting downgraded permission', async () => {
        const harness = makeHistoryWriteHarness();
        const bufferId = await confirmBase(harness, 'abc');
        harness.document.setDirtyText('abcL');
        observeDirtyChange(harness);
        harness.vfs.observeWillSaveTextDocument(harness.document);
        harness.setNextSubmissionMode('permission-downgrade');

        await assert.rejects(
            harness.vfs.writeFileNow(
                harness.uri,
                new TextEncoder().encode('abcL'),
                false,
                true,
            ),
            (error: unknown) => error instanceof SocketRequestError && !error.outcomeUnknown,
        );

        const active = harness.vfs.activeEditorBases.get(bufferId);
        const sessionState = harness.historySession.getState();
        assert.equal(harness.historySubmissions.length, 0);
        assert.equal(sessionState.hasPendingOperation, false);
        assert.equal(sessionState.phase, 'rejoin-required');
        assert.equal(sessionState.permission, 'readOnly');
        assert.equal(harness.vfs.pendingDocumentUpdates.has(bufferId), false);
        assert.equal(active.historyCausality.valid, true);
        const record = await harness.store.resolveCurrentRecord(active.recordName, {
            identity: active.identity,
            bufferIncarnationId: bufferId,
            baseVersion: 5,
            baseText: 'abc',
            dirtyText: 'abcL',
        });
        assert.equal(record.kind, 'valid');
        if (record.kind === 'valid') {
            assert.equal(record.record.pendingWrite, undefined);
        }
        assert.equal(harness.getRemoteText(), 'abc');
    });

    it('rolls back an exact History error ACK after the wire attempt', async () => {
        const harness = makeHistoryWriteHarness();
        const bufferId = await confirmBase(harness, 'abc');
        harness.document.setDirtyText('abcL');
        observeDirtyChange(harness);
        harness.vfs.observeWillSaveTextDocument(harness.document);
        harness.setNextSubmissionMode('deterministic-wire-reject');

        await assert.rejects(
            harness.vfs.writeFileNow(
                harness.uri,
                new TextEncoder().encode('abcL'),
                false,
                true,
            ),
            (error: unknown) => error instanceof SocketRequestError && !error.outcomeUnknown,
        );

        const active = harness.vfs.activeEditorBases.get(bufferId);
        assert.equal(harness.historySubmissions.length, 1);
        assert.equal(harness.vfs.pendingDocumentUpdates.has(bufferId), false);
        assert.equal(harness.historySession.getState().hasPendingOperation, false);
        assert.equal(active.historyCausality.valid, true);
        assert.equal(active.historyCausality.inflightWire, undefined);
        assert.ok(active.historyCausality.pending);
        const record = await harness.store.resolveCurrentRecord(active.recordName, {
            identity: active.identity,
            bufferIncarnationId: bufferId,
            baseVersion: 5,
            baseText: 'abc',
            dirtyText: 'abcL',
        });
        assert.equal(record.kind, 'valid');
        if (record.kind === 'valid') {
            assert.equal(record.record.pendingWrite, undefined);
        }
        assert.equal(harness.getRemoteText(), 'abc');
    });

    it('restores the original History pending intent after a rejected recovery error ACK', async () => {
        const harness = makeHistoryWriteHarness();
        const bufferId = await confirmBase(harness, 'abc');
        harness.document.setDirtyText('abcL');
        observeDirtyChange(harness);
        harness.vfs.observeWillSaveTextDocument(harness.document);
        harness.setNextSubmissionMode('unknown-unapplied');
        await assert.rejects(
            harness.vfs.writeFileNow(
                harness.uri,
                new TextEncoder().encode('abcL'),
                false,
                true,
            ),
            (error: unknown) => error instanceof SocketRequestError && error.outcomeUnknown,
        );
        const originalPending = harness.vfs.pendingDocumentUpdates.get(bufferId);
        assert.ok(originalPending);
        const active = harness.vfs.activeEditorBases.get(bufferId);
        const originalRecord = await harness.store.resolveCurrentRecord(active.recordName, {
            identity: active.identity,
            bufferIncarnationId: bufferId,
            baseVersion: 5,
            baseText: 'abc',
            dirtyText: 'abcL',
        });
        assert.equal(originalRecord.kind, 'valid');
        assert.ok(originalRecord.kind === 'valid');
        const originalPayload = originalRecord.record.pendingWrite;

        harness.reconnectForRecovery();
        harness.vfs.observeWillSaveTextDocument(harness.document);
        harness.setNextSubmissionMode('deterministic-wire-reject');
        await assert.rejects(
            harness.vfs.writeFileNow(
                harness.uri,
                new TextEncoder().encode('abcL'),
                false,
                true,
            ),
            (error: unknown) => error instanceof SocketRequestError && !error.outcomeUnknown,
        );

        assert.equal(harness.historySubmissions.length, 2);
        assert.deepEqual(harness.historySubmissions[1].envelope.dupIfSource, ['public-1']);
        const restoredPending = harness.vfs.pendingDocumentUpdates.get(bufferId);
        assert.deepEqual(restoredPending.submittedPublicIds, ['public-1']);
        assert.deepEqual(restoredPending.update, originalPending.update);
        const restoredRecord = await harness.store.resolveCurrentRecord(active.recordName, {
            identity: active.identity,
            bufferIncarnationId: bufferId,
            baseVersion: 5,
            baseText: 'abc',
            dirtyText: 'abcL',
        });
        assert.equal(restoredRecord.kind, 'valid');
        assert.ok(restoredRecord.kind === 'valid');
        assert.deepEqual(restoredRecord.record.pendingWrite, originalPayload);
        assert.equal(harness.getRemoteText(), 'abc');
    });
});

describe('remote document exact-base write gate', () => {
    beforeEach(() => {
        openTextDocuments.length = 0;
    });

    async function recoverWithUI(harness: Harness, options: {
        manual?: boolean,
        cancelConfirmation?: boolean,
        action?: string,
        replace?: boolean,
        cancelBackup?: boolean,
        backupFailure?: boolean,
        beforeBackup?: () => void,
        afterBackup?: () => void,
        beforeConfirm?: () => void,
        beforeEdit?: () => void,
        failEdit?: boolean,
        afterEdit?: () => void,
    } = {}) {
        const window = {...vscodeStub.window};
        const workspace = {...vscodeStub.workspace};
        const originalWrite = vscodeStub.workspace.fs.writeFile;
        const execute = vscodeStub.commands.executeCommand;
        const errors: string[] = [];
        const actions: string[][] = [];
        const comparisons: Array<{remote: string, draft: string}> = [];
        const backups: string[] = [];
        const providers = new Map<string, any>();
        let confirmations = 0;
        let edits = 0;
        let saves = 0;
        try {
            vscodeStub.window.showErrorMessage = async (message, ...items) => {
                errors.push(message);
                actions.push(items);
                return items.length ? options.action ?? 'Compare with Remote' : undefined;
            };
            vscodeStub.window.showInformationMessage = async (_message, ...items) =>
                options.replace ? items[0] : undefined;
            vscodeStub.window.showSaveDialog = async () => {
                options.beforeBackup?.();
                return options.cancelBackup ? undefined : makeUri('/recovery.tex', 'file', '', '');
            };
            vscodeStub.workspace.fs.writeFile = async (_target, bytes) => {
                if (options.backupFailure) { throw new Error('backup storage unavailable'); }
                backups.push(new TextDecoder().decode(bytes));
                options.afterBackup?.();
            };
            vscodeStub.window.showWarningMessage = async (_message, ...items) => {
                if (items.includes('Save Copy and Reload Remote') && !items[0]?.modal) {
                    return options.replace ? 'Save Copy and Reload Remote' : undefined;
                }
                confirmations += 1;
                options.beforeConfirm?.();
                return options.cancelConfirmation ? undefined : 'Reload Remote';
            };
            vscodeStub.window.showTextDocument = async (document: TestTextDocument) => {
                options.beforeEdit?.();
                return {
                    document,
                    edit: async (callback: (edit: {replace: (_range: unknown, text: string) => void}) => void) => {
                        if (options.failEdit) { return false; }
                        callback({replace: (_range, text) => document.setDirtyText(text)});
                        harness.vfs.observeChangedTextDocument({
                            document, contentChanges: document.takeContentChanges(),
                        });
                        edits += 1;
                        options.afterEdit?.();
                        return true;
                    },
                };
            };
            harness.document.saveHandler = async () => { saves += 1; return false; };
            vscodeStub.workspace.registerTextDocumentContentProvider = (scheme, provider) => {
                providers.set(scheme, provider);
                return new DisposableStub();
            };
            vscodeStub.commands.executeCommand = async (command, remote: TestUri, draft: TestUri) => {
                assert.equal(command, 'vscode.diff');
                assert.notEqual(remote.scheme, 'overleaf-workshop');
                assert.notEqual(draft.scheme, 'overleaf-workshop');
                comparisons.push({
                    remote: providers.get(remote.scheme).provideTextDocumentContent(remote),
                    draft: providers.get(draft.scheme).provideTextDocumentContent(draft),
                });
            };
            delete harness.vfs.showDocumentRecovery;
            if (options.manual) {
                await harness.vfs.reloadRemoteDocument(harness.document);
            } else {
                harness.vfs.showDocumentRecovery(harness.uri, new Uint8Array(), 'test blocked draft');
            }
            await waitUntil(() => harness.vfs.recoveryNotifications.size === 0, 'recovery UI completes');
            return {errors, actions, comparisons, backups, confirmations, edits, saves};
        } finally {
            Object.assign(vscodeStub.window, window);
            Object.assign(vscodeStub.workspace, workspace);
            vscodeStub.workspace.fs.writeFile = originalWrite;
            vscodeStub.commands.executeCommand = execute;
        }
    }

    function unboundRecoveryHarness(): Harness {
        const harness = makeHarness({remoteText: 'remote + collaborator', remoteVersion: 8});
        harness.document.setDirtyText('unbound hot-exit draft');
        harness.vfs.observeTextDocument(harness.document);
        assert.equal(harness.vfs.unboundEditorIncarnations.has(harness.document), true);
        assert.equal(harness.vfs.editorBufferIds.get(harness.document), undefined);
        return harness;
    }

    async function timedOutDraft(withTail = true) {
        const timeout = new SocketRequestError('timeout', 'lost version confirmation', true);
        const options: HarnessOptions = {remoteText: 'abc', remoteVersion: 942, versionError: timeout};
        const harness = makeHarness(options);
        harness.doc.providerMtime = 1000;
        harness.doc.providerSize = 3;
        const bufferId = await confirmBase(harness, 'abc');
        const providerStat = harness.vfs.activeEditorBases.get(bufferId).providerStat;
        await assert.rejects(write(harness, 'abc first'), error => error === timeout);
        options.versionError = undefined;
        harness.vfs.publicId = 'public-2';
        harness.vfs.socket.generation = 2;
        harness.vfs.socket.projectSession = {
            publicId: 'public-2', permissionsLevel: 'owner', protocolVersion: 2, generation: 2,
        };
        if (withTail) {
            harness.document.setDirtyText('abc first + tail');
            observeDirtyChange(harness);
        }
        assert.deepEqual(providerStat, {mtime: 1000, size: 3});
        assert.deepEqual(harness.vfs.dirtyEditorProviderStat(harness.uri, harness.doc), providerStat);
        return {harness, bufferId, providerStat};
    }

    it('rebinds an identical timed-out draft at the next revision without a replacement or save', async () => {
        const {harness, bufferId} = await timedOutDraft(false);
        const result = await recoverWithUI(harness, {action: 'Reload Remote'});
        assert.equal(result.edits + result.saves + result.confirmations + result.backups.length, 0);
        assert.equal(harness.vfs.pendingDocumentUpdates.has(bufferId), false);
        assert.equal((await harness.store.recoverCold(harness.identity, 'abc first')).kind, 'missing');
        await write(harness, 'abc first');
        assert.equal(harness.submissions.length, 1);
        await write(harness, 'abc first + next');
        assert.equal(harness.getRemoteText(), 'abc first + next');
    });

    it('lets a timed-out draft retry reload after a refused editor edit', async () => {
        const {harness, bufferId} = await timedOutDraft();
        await recoverWithUI(harness, {manual: true, replace: true, failEdit: true});
        assert.equal(harness.vfs.pendingDocumentUpdates.has(bufferId), true);
        assert.equal(harness.vfs.editorBufferIds.get(harness.document), bufferId);
        assert.equal(harness.document.getText(), 'abc first + tail');
        const retry = await recoverWithUI(harness, {manual: true, replace: true});
        assert.deepEqual(retry.errors, []);
        assert.equal(retry.edits, 1);
        assert.equal(harness.vfs.pendingDocumentUpdates.has(bufferId), false);
    });

    for (const manual of [false, true]) {
        it('reloads a timed-out draft without resubmitting, then saves in the same tab via '
            + (manual ? 'toolbar' : 'error popup'), async () => {
            const {harness, bufferId, providerStat} = await timedOutDraft();
            harness.setRemoteText('abc first + collaborator');
            harness.setRemoteVersion(944);
            harness.doc.providerMtime = 1234567;
            const result = await recoverWithUI(harness, {manual, action: 'Reload Remote', replace: true});
            assert.deepEqual(result.comparisons, [{draft: 'abc first + tail', remote: 'abc first + collaborator'}]);
            assert.deepEqual(result.backups, ['abc first + tail']);
            assert.equal(result.confirmations, 1);
            assert.equal(result.saves, 0);
            assert.equal(result.edits, 1);
            assert.equal(harness.submissions.length, 1);
            assert.equal(harness.vfs.pendingDocumentUpdates.has(bufferId), false);
            assert.equal(harness.document.getText(), 'abc first + collaborator');
            assert.deepEqual(harness.vfs.dirtyEditorProviderStat(harness.uri, harness.doc), providerStat);
            await write(harness, 'abc first + collaborator + next');
            assert.equal(harness.getRemoteText(), 'abc first + collaborator + next');
            assert.equal(harness.submissions.length, 2);
            assert.equal(harness.submissions[1].update.v, 944);
        });
    }

    for (const failure of ['cancel', 'backup failed', 'typing', 'remote moved', 'stale remote', 'marker changed']) {
        it('preserves the timed-out draft and pending intent on ' + failure, async () => {
            const {harness, bufferId} = await timedOutDraft();
            const pending = harness.vfs.pendingDocumentUpdates.get(bufferId);
            if (failure === 'stale remote') { harness.setRemoteVersion(942); }
            if (failure === 'marker changed') { await harness.store.clearPendingWrite(pending.provenanceRecordName); }
            const result = await recoverWithUI(harness, {
                action: 'Reload Remote', replace: true, cancelConfirmation: failure === 'cancel',
                backupFailure: failure === 'backup failed',
                beforeConfirm: () => {
                    if (failure === 'typing') { harness.document.setDirtyText('still typing'); }
                    if (failure === 'remote moved') { harness.setRemoteVersion(944); }
                },
            });
            assert.equal(result.edits, 0);
            assert.equal(result.saves, 0);
            assert.equal(harness.submissions.length, 1);
            assert.equal(harness.vfs.pendingDocumentUpdates.get(bufferId), pending);
            assert.equal(harness.document.getText(), failure === 'typing' ? 'still typing' : 'abc first + tail');
        });
    }

    it('toolbar reload reads a fresh clean remote head without saving or submitting a replacement', async () => {
        const harness = makeHarness({remoteText: 'old', remoteVersion: 7});
        await confirmBase(harness, 'old');
        harness.setRemoteText('remote + collaborator');
        harness.setRemoteVersion(8);
        const result = await recoverWithUI(harness, {manual: true});
        assert.deepEqual(result.errors, []);
        assert.equal(result.confirmations, 0);
        assert.equal(result.comparisons.length, 0);
        assert.equal(result.backups.length, 0);
        assert.equal(result.edits, 1);
        assert.equal(result.saves, 0);
        assert.equal(harness.document.getText(), 'remote + collaborator');
        assert.equal(harness.submissions.length, 0);
        assert.equal(harness.vfs.liveEditorSubmissions.size, 0, 'the remote replacement must not queue an OT edit');
        await write(harness, 'remote + collaborator');
        assert.equal(harness.submissions.length, 0);
        await write(harness, 'remote + collaborator + mine');
        assert.equal(harness.getRemoteText(), 'remote + collaborator + mine');
        assert.equal(harness.submissions.length, 1);
    });

    it('toolbar command uses its explicit tab URI, not a later active editor', async () => {
        const selected = makeHarness();
        const other = makeHarness({projectId: 'other-project'});
        const provider = Object.create(remoteModule.RemoteFileSystemProvider.prototype);
        const calls: unknown[] = [];
        provider.prefetch = async (uri: TestUri) => {
            assert.equal(uri, selected.uri);
            vscodeStub.window.activeTextEditor = {document: other.document};
            return {reloadRemoteDocument: async (document: TestTextDocument) => { calls.push(document); }};
        };
        try {
            await provider.reloadRemote(selected.uri);
            assert.deepEqual(calls, [selected.document]);
        } finally { vscodeStub.window.activeTextEditor = undefined; }
    });

    it('toolbar command rejects local files, PDF previews, and duplicate or changed editor instances', async () => {
        const harness = makeHarness();
        const provider = Object.create(remoteModule.RemoteFileSystemProvider.prototype);
        const errors: string[] = [];
        let reads = 0;
        let reloads = 0;
        const showError = vscodeStub.window.showErrorMessage;
        vscodeStub.window.showErrorMessage = async message => { errors.push(message); };
        provider.prefetch = async () => {
            reads++;
            harness.document.setDirtyText('changed before dispatch');
            return {reloadRemoteDocument: async () => { reloads++; }};
        };
        try {
            await provider.reloadRemote(makeUri('/local.tex', 'file'));
            await provider.reloadRemote(harness.uri.with({path: '/Project/.output/output.pdf'}));
            openTextDocuments.push(new TestTextDocument(harness.uri, 'duplicate'));
            await provider.reloadRemote(harness.uri);
            assert.equal(reads, 0);
            openTextDocuments.pop();
            await provider.reloadRemote(harness.uri);
            assert.equal(reads, 1);
            assert.equal(reloads, 0);
            assert.equal(errors.length, 2);
        } finally { vscodeStub.window.showErrorMessage = showError; }
    });

    it('toolbar reload cancels queued local sends before applying a remote replacement', async () => {
        const harness = makeHarness({remoteText: 'abc'});
        await confirmBase(harness, 'abc');
        harness.document.setDirtyText('abc + local');
        observeDirtyChange(harness);
        assert.equal(harness.vfs.liveEditorSubmissions.size, 1);
        const result = await recoverWithUI(harness, {manual: true, replace: true});
        assert.deepEqual(result.errors, []);
        assert.deepEqual(result.backups, ['abc + local']);
        assert.equal(harness.vfs.liveEditorSubmissions.size, 0);
        assert.equal(harness.document.getText(), 'abc');
        assert.equal(harness.submissions.length, 0);
    });

    it('toolbar reload refuses a path already reused by a different remote document', async () => {
        const harness = makeHarness();
        await confirmBase(harness, harness.document.getText());
        harness.doc._id = 'replacement-doc';
        const before = harness.document.getText();
        const result = await recoverWithUI(harness, {manual: true, replace: true});
        assert.match(result.errors[0], /cannot be uniquely identified/);
        assert.equal(result.edits, 0);
        assert.equal(result.saves, 0);
        assert.equal(harness.document.getText(), before);
    });

    for (const protocol of ['sharejs', 'history'] as const) {
        it(`toolbar reload of unchanged ${protocol} text is a no-edit, no-save operation`, async () => {
            const harness = protocol === 'history' ? makeHistoryWriteHarness() : makeHarness();
            await confirmBase(harness, harness.document.getText());
            const version = harness.document.version;
            const result = await recoverWithUI(harness, {manual: true});
            assert.deepEqual(result.errors, []);
            assert.equal(result.edits, 0);
            assert.equal(result.saves, 0);
            assert.equal(harness.document.isDirty, false);
            assert.equal(harness.document.version, version);
            assert.equal(harness.submissions.length, 0);
        });

        it(`toolbar reload backs up a dirty ${protocol} draft and enables only subsequent explicit edits`, async () => {
            const harness = protocol === 'history' ? makeHistoryWriteHarness() : makeHarness();
            const remote = harness.document.getText();
            await confirmBase(harness, remote);
            harness.document.setDirtyText('local draft');
            const result = await recoverWithUI(harness, {manual: true, replace: true});
            assert.deepEqual(result.errors, []);
            assert.deepEqual(result.comparisons, [{remote, draft: 'local draft'}]);
            assert.deepEqual(result.backups, ['local draft']);
            assert.equal(result.confirmations, 1);
            assert.equal(result.edits, 1);
            assert.equal(result.saves, 0);
            assert.equal(harness.document.getText(), remote);
            assert.equal(harness.vfs.liveEditorSubmissions.size, 0);
            await write(harness, remote + ' + next edit');
            assert.equal(harness.getRemoteText(), remote + ' + next edit');
        });
    }

    it('canceling a live draft comparison does not rejoin or reset its editing base', async () => {
        const harness = makeHistoryWriteHarness();
        const bufferId = await confirmBase(harness, harness.document.getText());
        harness.document.setDirtyText('abc + draft');
        observeDirtyChange(harness);
        const active = harness.vfs.activeEditorBases.get(bufferId);
        const historyEpoch = harness.doc.historyOtEpoch;
        let joins = 0;
        harness.vfs.joinFreshDocumentSession = async () => { joins++; throw new Error('unexpected rejoin'); };
        const result = await recoverWithUI(harness, {manual: true});
        assert.deepEqual(result.errors, []);
        assert.equal(result.edits, 0);
        assert.equal(result.saves, 0);
        assert.equal(joins, 0);
        assert.equal(harness.vfs.activeEditorBases.get(bufferId), active);
        assert.equal(harness.doc.historyOtEpoch, historyEpoch);
        assert.equal(harness.document.getText(), 'abc + draft');
        harness.vfs.cancelLiveEditorSubmissions();
    });

    for (const pending of [true, false]) {
        it(`toolbar reload preserves previous-window recovery records with pending=${pending}`, async () => {
            const harness = unboundRecoveryHarness();
            const previous = new DocumentProvenanceStore(harness.storage, {sessionId: 'previous-window'});
            const record = await previous.createOrUpdateCurrent({
                identity: harness.identity, bufferIncarnationId: 'previous-buffer', baseVersion: 7,
                baseText: 'old base', dirtyText: harness.document.getText(),
            });
            if (pending) { await previous.markPendingWrite(record.recordName, {token: 'unconfirmed', version: 7}); }
            const before = [...harness.storage.records.entries()];
            const result = await recoverWithUI(harness, {manual: true, replace: true});
            assert.deepEqual([...harness.storage.records.entries()], before);
            assert.equal(result.saves, 0);
            assert.equal(harness.submissions.length, 0);
            if (pending) {
                assert.equal(result.edits, 0);
                assert.match(result.errors[0], /unconfirmed write/);
                assert.equal(harness.document.getText(), 'unbound hot-exit draft');
            } else {
                assert.deepEqual(result.errors, []);
                assert.deepEqual(result.backups, ['unbound hot-exit draft']);
                assert.equal(result.edits, 1);
            }
        });
    }

    for (const failure of ['cancel backup', 'failed backup', 'typing before backup', 'typing during backup',
        'cancel confirmation', 'typing during confirmation', 'remote during confirmation',
        'session during confirmation', 'path reused during confirmation', 'new dirty alias',
        'reopened during confirmation', 'typing during focus', 'failed edit', 'remote during edit']) {
        it(`toolbar reload retains the draft or backup on ${failure}`, async () => {
            const harness = unboundRecoveryHarness();
            const result = await recoverWithUI(harness, {
                manual: true, replace: true,
                cancelBackup: failure === 'cancel backup',
                backupFailure: failure === 'failed backup',
                cancelConfirmation: failure === 'cancel confirmation',
                beforeBackup: failure === 'typing before backup' ? () => harness.document.setDirtyText('newer draft') : undefined,
                afterBackup: failure === 'typing during backup' ? () => harness.document.setDirtyText('newer draft') : undefined,
                beforeConfirm: () => {
                    if (failure === 'typing during confirmation') { harness.document.setDirtyText('newer draft'); }
                    if (failure === 'remote during confirmation') { harness.setRemoteText('newer remote'); harness.setRemoteVersion(9); }
                    if (failure === 'session during confirmation') { harness.vfs.socket.generation++; }
                    if (failure === 'path reused during confirmation') { harness.doc._id = 'new-doc'; }
                    if (failure === 'new dirty alias') {
                        const alias = new TestTextDocument(harness.uri, 'another draft');
                        alias.isDirty = true;
                        openTextDocuments.push(alias);
                    }
                    if (failure === 'reopened during confirmation') {
                        harness.document.isClosed = true;
                        openTextDocuments.splice(0, 1, new TestTextDocument(harness.uri, 'reopened draft'));
                    }
                },
                beforeEdit: failure === 'typing during focus' ? () => harness.document.setDirtyText('newer draft') : undefined,
                failEdit: failure === 'failed edit',
                afterEdit: failure === 'remote during edit' ? () => { harness.doc.version = 9; harness.doc.remoteCache = 'newer remote'; } : undefined,
            });
            assert.equal(result.edits, failure === 'remote during edit' ? 1 : 0);
            assert.equal(result.saves, 0);
            assert.equal(harness.submissions.length, 0);
            assert.equal(harness.vfs.activeEditorBases.size, 0);
            if (result.edits) { assert.deepEqual(result.backups, ['unbound hot-exit draft']); }
            else if (!harness.document.isClosed) { assert.match(harness.document.getText(), /draft/); }
        });
    }

    for (const pending of ['queued save', 'OT outcome', 'conditional outcome', 'live submission']) {
        it(`toolbar reload does not disturb a pending ${pending}`, async () => {
            const harness = makeHarness();
            const bufferId = await confirmBase(harness, harness.document.getText());
            if (pending === 'queued save') { harness.vfs.documentWrites.set('doc:doc-1', Promise.resolve()); }
            if (pending === 'OT outcome') { harness.vfs.pendingDocumentUpdates.set(bufferId, {docId: 'doc-1'}); }
            if (pending === 'conditional outcome') { harness.vfs.pendingConditionalDocumentUpdates.set('doc-1', {token: 'uncertain'}); }
            if (pending === 'live submission') { harness.vfs.liveEditorSubmissions.set(bufferId, {bufferId, running: Promise.resolve()}); }
            let joins = 0;
            harness.vfs.joinFreshDocumentSession = async () => { joins++; throw new Error('unexpected rejoin'); };
            const result = await recoverWithUI(harness, {manual: true, replace: true});
            assert.equal(joins, 0);
            assert.equal(result.edits, 0);
            assert.equal(result.saves, 0);
            assert.match(result.errors[0], /pending or unconfirmed/);
            assert.equal(harness.vfs.editorBufferIds.get(harness.document), bufferId);
        });
    }

    for (const failure of ['missing file', 'binary file', 'disconnected', 'changed account', 'typing during read', 'read failure']) {
        it(`toolbar reload makes no replacement on ${failure}`, async () => {
            const harness = makeHarness();
            await confirmBase(harness, harness.document.getText());
            if (failure === 'missing file') { harness.vfs._resolveUri = async () => ({}); }
            if (failure === 'binary file') { harness.vfs._resolveUri = async () => ({fileType: 'file', fileEntity: harness.doc}); }
            if (failure === 'disconnected') { harness.vfs.socket.isConnected = false; }
            if (failure === 'changed account') { harness.vfs.context.globalState.get = () => ({}); }
            if (failure === 'read failure') { harness.vfs.joinFreshDocumentSession = async () => { throw new Error('read failed'); }; }
            if (failure === 'typing during read') {
                const join = harness.vfs.joinFreshDocumentSession;
                harness.vfs.joinFreshDocumentSession = async () => {
                    harness.document.setDirtyText('typed during reload');
                    return join();
                };
            }
            const before = harness.document.getText();
            const result = await recoverWithUI(harness, {manual: true});
            assert.equal(result.edits, 0);
            assert.equal(result.saves, 0);
            assert.equal(harness.submissions.length, 0);
            assert.equal(harness.document.getText(), failure === 'typing during read' ? 'typed during reload' : before);
            assert.equal(result.errors.length, 1);
        });
    }

    it('offers read-only comparison, not Reload Remote, for an unbound draft with a project URI', async () => {
        const harness = unboundRecoveryHarness();
        const result = await recoverWithUI(harness);
        assert.deepEqual(result.actions[0], ['Save Recovery Copy...', 'Compare with Remote']);
        assert.deepEqual(result.comparisons, [{remote: 'remote + collaborator', draft: 'unbound hot-exit draft'}]);
        assert.equal(result.confirmations, 0);
        assert.equal(result.edits, 0);
        assert.equal(result.saves, 0);
        assert.equal(harness.submissions.length, 0);
        assert.equal(harness.document.getText(), 'unbound hot-exit draft');
        assert.equal(harness.vfs.unboundEditorIncarnations.has(harness.document), true);
        assert.equal(harness.vfs.activeEditorBases.size, 0);
    });

    it('backs up and explicitly replaces an unbound draft before granting a new edit base', async () => {
        const harness = unboundRecoveryHarness();
        const result = await recoverWithUI(harness, {replace: true});
        assert.deepEqual(result.backups, ['unbound hot-exit draft']);
        assert.equal(result.confirmations, 1);
        assert.equal(result.edits, 1);
        assert.equal(result.saves, 0, 'recovery must not run save participants or upload edits');
        assert.equal(harness.submissions.length, 0);
        assert.equal(harness.document.getText(), 'remote + collaborator');
        assert.equal(harness.vfs.unboundEditorIncarnations.has(harness.document), false);
        assert.equal(harness.vfs.activeEditorBases.size, 1);
        await write(harness, 'remote + collaborator');
        assert.equal(harness.submissions.length, 0, 'the first unchanged explicit save is a no-op');
        await write(harness, 'remote + collaborator + new local edit');
        assert.equal(harness.getRemoteText(), 'remote + collaborator + new local edit');
        assert.equal(harness.submissions.length, 1);
        assert.equal(harness.submissions[0].update.v, 8);
    });

    it('also establishes a fresh History OT base only after explicit draft replacement', async () => {
        const harness = makeHistoryWriteHarness({remoteText: 'remote + collaborator', remoteVersion: 8});
        harness.document.setDirtyText('unbound hot-exit draft');
        harness.vfs.observeTextDocument(harness.document);
        const result = await recoverWithUI(harness, {replace: true});
        assert.deepEqual(result.backups, ['unbound hot-exit draft']);
        assert.equal(result.edits, 1);
        assert.equal(result.saves, 0);
        assert.equal(harness.historySubmissions.length, 0);
        await write(harness, 'remote + collaborator');
        assert.equal(harness.historySubmissions.length, 0);
        await write(harness, 'remote + collaborator + new local edit');
        assert.equal(harness.historySubmissions.length, 1);
        assert.equal(harness.getRemoteText(), 'remote + collaborator + new local edit');
    });

    it('does not delete or adopt previous-window provenance while replacing an unbound draft', async () => {
        const harness = unboundRecoveryHarness();
        const previous = new DocumentProvenanceStore(harness.storage, {sessionId: 'previous-window'});
        await previous.createOrUpdateCurrent({
            identity: harness.identity,
            bufferIncarnationId: 'previous-buffer',
            baseVersion: 7,
            baseText: 'old base',
            dirtyText: 'unbound hot-exit draft',
        });
        const recordsBefore = [...harness.storage.records.entries()];
        const result = await recoverWithUI(harness, {replace: true});
        assert.equal(result.edits, 1);
        assert.deepEqual([...harness.storage.records.entries()], recordsBefore);
        assert.equal(harness.submissions.length, 0);
        const active = [...harness.vfs.activeEditorBases.values()] as any[];
        assert.equal(active.length, 1);
        assert.equal(active[0].content, 'remote + collaborator');
        assert.equal(active[0].version, 8);
        assert.equal(active[0].recordName, undefined);
    });

    for (const failure of ['missing file', 'binary file', 'read failure', 'disconnected', 'changed account']) {
        it(`does not offer a destructive confirmation when recovery has ${failure}`, async () => {
            const harness = unboundRecoveryHarness();
            if (failure === 'missing file') { harness.vfs._resolveUri = async () => ({}); }
            if (failure === 'binary file') { harness.vfs._resolveUri = async () => ({fileType: 'file', fileEntity: harness.doc}); }
            if (failure === 'read failure') { harness.vfs.joinFreshDocumentSession = async () => { throw new Error('join failed'); }; }
            if (failure === 'disconnected') { harness.vfs.socket.isConnected = false; }
            if (failure === 'changed account') { harness.vfs.context.globalState.get = () => ({}); }
            const result = await recoverWithUI(harness, {replace: true});
            assert.equal(result.confirmations, 0);
            assert.equal(result.comparisons.length, 0);
            assert.equal(result.edits, 0);
            assert.equal(harness.document.getText(), 'unbound hot-exit draft');
            assert.equal(harness.submissions.length, 0);
            if (failure === 'changed account') { assert.deepEqual(result.actions[0], ['Save Recovery Copy...']); }
        });
    }

    for (const failure of ['cancel backup', 'failed backup', 'typing before backup', 'typing during backup',
        'typing during confirmation', 'remote during confirmation', 'session during confirmation',
        'path reused during confirmation', 'new dirty alias', 'reopened during confirmation',
        'typing during focus', 'failed edit', 'remote during edit']) {
        it(`keeps recovery blocked on ${failure}`, async () => {
            const harness = unboundRecoveryHarness();
            const type = () => harness.document.setDirtyText('newer local draft');
            const moveRemote = () => { harness.doc.version! += 1; harness.doc.remoteCache = 'newer remote'; };
            const result = await recoverWithUI(harness, {
                replace: true,
                cancelBackup: failure === 'cancel backup',
                backupFailure: failure === 'failed backup',
                beforeBackup: failure === 'typing before backup' ? type : undefined,
                afterBackup: failure === 'typing during backup' ? type : undefined,
                beforeConfirm: () => {
                    if (failure === 'typing during confirmation') { type(); }
                    if (failure === 'remote during confirmation') { moveRemote(); }
                    if (failure === 'session during confirmation') { harness.vfs.socket.generation += 1; }
                    if (failure === 'path reused during confirmation') { harness.doc._id = 'replacement-doc'; }
                    if (failure === 'new dirty alias') {
                        const alias = new TestTextDocument(harness.uri, 'another draft');
                        alias.isDirty = true;
                        openTextDocuments.push(alias);
                    }
                    if (failure === 'reopened during confirmation') {
                        harness.document.isClosed = true;
                        openTextDocuments.splice(0, 1, new TestTextDocument(harness.uri, 'reopened draft'));
                    }
                },
                beforeEdit: failure === 'typing during focus' ? type : undefined,
                failEdit: failure === 'failed edit',
                afterEdit: failure === 'remote during edit' ? moveRemote : undefined,
            });
            assert.equal(result.edits, failure === 'remote during edit' ? 1 : 0);
            assert.equal(result.saves, 0);
            assert.equal(harness.submissions.length, 0);
            assert.equal(harness.vfs.activeEditorBases.size, 0);
            assert.equal(harness.vfs.unboundEditorIncarnations.has(harness.document), true);
            if (failure === 'remote during edit') {
                assert.deepEqual(result.backups, ['unbound hot-exit draft']);
            }
        });
    }

    it('rejects a bound target replaced at the same path before showing destructive confirmation', async () => {
        const harness = makeHarness();
        await confirmBase(harness, 'remote text');
        harness.document.setDirtyText('local draft');
        harness.vfs._resolveUri = async () => ({fileType: 'doc', fileEntity: {_id: 'different-doc'}});
        const result = await recoverWithUI(harness, {action: 'Reload Remote'});
        assert.ok(result.actions[0].includes('Reload Remote'));
        assert.equal(result.confirmations, 0);
        assert.equal(result.edits, 0);
        assert.equal(harness.document.getText(), 'local draft');
    });

    it('publishes a deletion caret early only on a proven unchanged prefix', async () => {
        const harness = makeHarness({remoteText: 'abc中文\nend'});
        const bufferId = await confirmBase(harness, 'abc中文\nend');
        const canPublish = (offset: number) =>
            harness.vfs.canPublishPendingDeletionCursor(harness.document, offset);
        assert.equal(canPublish(5), false, 'no pending deletion');
        harness.document.setDirtyText('abc中\nend');
        observeDirtyChange(harness);
        assert.equal(canPublish(4), true);
        assert.equal(canPublish(5), false, 'the deletion shifts this prefix');
        assert.equal(canPublish(-1), false);
        assert.equal(canPublish(99), false);
        harness.document.setDirtyText('abc\nend');
        observeDirtyChange(harness);
        assert.equal(canPublish(3), true, 'consecutive backspaces preserve the prefix');
        const active = harness.vfs.activeEditorBases.get(bufferId);
        active.causality.valid = false;
        assert.equal(canPublish(3), false);
        active.causality.valid = true;
        harness.vfs.socket.generation = 2;
        assert.equal(canPublish(3), false);
        harness.vfs.socket.generation = 1;
        harness.document.setDirtyText('abcX\nend');
        observeDirtyChange(harness);
        assert.equal(canPublish(4), false, 'an insertion must wait for confirmation');
        closeHarnessDocument(harness);
    });

    for (const deleted of ['中文测试', 'éñ', 'αβ', 'Ã©']) {
        it(`keeps received Unicode deletion payloads unchanged: ${deleted}`, () => {
            const harness = makeHarness();
            const op = [{p: 1, d: deleted}];
            assert.deepEqual(harness.vfs.normalizeRealtimeTextOperations({op}), op);
            closeHarnessDocument(harness);
        });
    }

    it('applies consecutive web Chinese deletions while preserving a pending local edit', async () => {
        const harness = makeHarness({remoteText: '中文测试\nend'});
        const bufferId = await confirmBase(harness, '中文测试\nend');
        harness.document.setDirtyText('中文测试\nend LOCAL');
        observeDirtyChange(harness);
        // Keep the local operation queued while exercising the incoming path.
        harness.vfs.cancelLiveEditorSubmissions();
        const originalApplyEdit = vscodeStub.workspace.applyEdit;
        try {
            vscodeStub.workspace.applyEdit = (edit: WorkspaceEditStub) =>
                applyFirstWorkspaceReplacement(harness, edit);
            for (const [index, deleted] of ['试', '测', '文'].entries()) {
                const version = 7 + index;
                const text = '中文测试'.slice(0, 3 - index) + '\nend';
                harness.setRemoteText(text);
                harness.setRemoteVersion(version + 1);
                await harness.vfs.applyDocumentUpdate({
                    doc: harness.doc._id, v: version,
                    op: [{p: 3 - index, d: deleted}], meta: {source: 'web-user'},
                }, {publicId: 'public-1', generation: 1});
                harness.vfs.cancelLiveEditorSubmissions();
                assert.equal(harness.document.getText(), text + ' LOCAL');
                assert.equal(harness.vfs.activeEditorBases.get(bufferId).causality.valid, true);
            }
            await write(harness, '中\nend LOCAL');
            assert.equal(harness.getRemoteText(), '中\nend LOCAL');
        } finally {
            vscodeStub.workspace.applyEdit = originalApplyEdit;
            closeHarnessDocument(harness);
        }
    });

    it('keeps unsupported ShareJS insertions unsent and permits exact undo to the confirmed head', async () => {
        const harness = makeHarness({remoteText: 'abc'});
        const bufferId = await confirmBase(harness, 'abc');
        harness.document.setDirtyText('abc🙂');
        observeDirtyChange(harness);
        await assert.rejects(harness.vfs.flushLiveEditorSubmission(bufferId), /non-BMP/);
        assert.equal(harness.getRemoteText(), 'abc');
        assert.equal(harness.vfs.pendingDocumentUpdates.size, 0);
        harness.document.setDirtyText('abc');
        observeDirtyChange(harness);
        await harness.vfs.flushLiveEditorSubmission(bufferId);
        assert.equal(harness.getRemoteText(), 'abc');
        harness.document.setDirtyText('abc中文');
        observeDirtyChange(harness);
        await harness.vfs.flushLiveEditorSubmission(bufferId);
        assert.equal(harness.getRemoteText(), 'abc中文');
        closeHarnessDocument(harness);
    });

    for (const protocol of ['sharejs', 'history'] as const) {
        for (const phase of ['provenance', 'write-ahead'] as const) {
            it(`retries a proven newer ${protocol} live edit during ${phase} persistence`, async () => {
                const harness = protocol === 'history' ? makeHistoryWriteHarness() : makeHarness({remoteText: 'abc'});
                const bufferId = await confirmBase(harness, 'abc');
                harness.document.setDirtyText('abcL');
                observeDirtyChange(harness);
                let advanced = false;
                const advance = () => {
                    if (advanced) { return; }
                    advanced = true;
                    harness.document.setDirtyText('abcLATEST');
                    observeDirtyChange(harness);
                };
                if (phase === 'provenance') {
                    const original = harness.vfs.resolveEditorProvenance.bind(harness.vfs);
                    harness.vfs.resolveEditorProvenance = async (...args: unknown[]) => {
                        const result = await original(...args);
                        advance();
                        return result;
                    };
                } else {
                    const original = harness.store.markPendingWrite.bind(harness.store);
                    harness.store.markPendingWrite = async (...args: Parameters<typeof original>) => {
                        const result = await original(...args);
                        advance();
                        return result;
                    };
                }
                await harness.vfs.flushLiveEditorSubmission(bufferId);
                assert.equal(advanced, true);
                assert.equal(harness.getRemoteText(), 'abcLATEST');
                assert.equal(await harness.vfs.flushEditorChangesForPresence(harness.document), true);
                assert.equal(harness.vfs.pendingDocumentUpdates.size, 0);
                closeHarnessDocument(harness);
            });
        }

        it(`keeps ${protocol} insert-then-delete valid while a live snapshot is persisted`, async () => {
            const harness = protocol === 'history' ? makeHistoryWriteHarness() : makeHarness({remoteText: 'abc'});
            const bufferId = await confirmBase(harness, 'abc');
            harness.document.setDirtyText('abcL');
            observeDirtyChange(harness);
            const original = harness.vfs.resolveEditorProvenance.bind(harness.vfs);
            let deleted = false;
            harness.vfs.resolveEditorProvenance = async (...args: unknown[]) => {
                const result = await original(...args);
                if (!deleted) {
                    deleted = true;
                    harness.document.setDirtyText('abc');
                    observeDirtyChange(harness);
                }
                return result;
            };
            await harness.vfs.flushLiveEditorSubmission(bufferId);
            assert.equal(harness.getRemoteText(), 'abc');
            assert.equal(await harness.vfs.flushEditorChangesForPresence(harness.document), true);
            closeHarnessDocument(harness);
        });
    }

    for (const refused of [true, false]) {
        it('retries a collaborator edit raced by local typing only on explicit refusal: ' + refused, async () => {
            const harness = makeHarness({remoteText: 'abc'});
            harness.doc.providerMtime = 1000;
            harness.doc.providerSize = 3;
            const bufferId = await confirmBase(harness, 'abc');
            harness.document.setDirtyText('abcL');
            observeDirtyChange(harness);
            const apply = vscodeStub.workspace.applyEdit;
            let calls = 0;
            try {
                vscodeStub.workspace.applyEdit = async (edit: WorkspaceEditStub) => {
                    if (++calls > 1) { return applyFirstWorkspaceReplacement(harness, edit); }
                    harness.document.setDirtyText('abcLβ');
                    observeDirtyChange(harness);
                    return !refused;
                };
                harness.setRemoteText('Rabc');
                harness.setRemoteVersion(8);
                await harness.vfs.applyDocumentUpdate(
                    {doc: 'doc-1', v: 7, op: [{p: 0, i: 'R'}], meta: {source: 'other'}},
                    {publicId: 'public-1', generation: 1},
                );
                if (!refused) {
                    assert.equal(calls, 1);
                    assert.equal(harness.vfs.activeEditorBases.get(bufferId).causality.valid, false);
                    await assert.rejects(write(harness, 'abcLβ'));
                    assert.equal(harness.submissions.length, 0);
                    return;
                }
                assert.equal(calls, 2);
                assert.equal(harness.document.getText(), 'RabcLβ');
                assert.equal((await harness.vfs.resolve(harness.uri)).mtime, 1000);
                await write(harness, 'RabcLβ');
                assert.equal(harness.getRemoteText(), 'RabcLβ');
                assert.equal(harness.submissions.length, 1);
                assert.equal(harness.submissions[0].update.v, 8);
            } finally {
                vscodeStub.workspace.applyEdit = apply;
                closeHarnessDocument(harness);
            }
        });
    }

    it('keeps the host etag stable through live ShareJS OT until Cmd+S succeeds', async () => {
        const harness = makeHarness({remoteText: 'abc'});
        harness.doc.providerMtime = 1000;
        harness.doc.providerSize = 3;
        const originalJoinFresh = harness.vfs.joinFreshDocumentSession;
        harness.vfs.joinFreshDocumentSession = async () => {
            const joined = await originalJoinFresh();
            harness.vfs.touchDocumentProviderStat(joined.doc, joined.content);
            return joined;
        };
        const bufferId = await confirmBase(harness, 'abc');
        const opened = await harness.vfs.resolve(harness.uri);

        harness.document.setDirtyText('abcL');
        observeDirtyChange(harness);
        await harness.vfs.flushLiveEditorSubmission(bufferId);

        const afterLive = await harness.vfs.resolve(harness.uri);
        assert.equal(afterLive.mtime, opened.mtime);
        assert.equal(afterLive.size, opened.size);
        assert.ok(harness.doc.providerMtime > opened.mtime);
        assert.equal(harness.doc.providerSize, 4);

        harness.vfs.observeWillSaveTextDocument(harness.document);
        await harness.vfs.writeFile(
            harness.uri,
            new TextEncoder().encode('abcL'),
            false,
            true,
        );

        const afterSave = await harness.vfs.resolve(harness.uri);
        assert.equal(afterSave.mtime, harness.doc.providerMtime);
        assert.equal(afterSave.size, 4);
        assert.equal(harness.submissions.length, 1);
        closeHarnessDocument(harness);
    });

    it('keeps ShareJS and create mutations blocked for review permission', async () => {
        const harness = makeHarness({remoteText: 'abc'});
        harness.vfs.permissionsLevel = 'review';
        harness.vfs.socket.projectSession.permissionsLevel = 'review';

        await assert.rejects(
            harness.vfs.writeFile(
                harness.uri,
                new TextEncoder().encode('abc'),
                false,
                true,
            ),
            /Track Changes sessions are read-only/i,
        );
        await assert.rejects(
            harness.vfs.writeFile(
                harness.uri,
                new TextEncoder().encode('new'),
                true,
                false,
            ),
            /Track Changes sessions are read-only/i,
        );
        assert.equal(harness.submissions.length, 0);
    });

    it('rejects a mismatched joined project before exposing state or compiling', async () => {
        const harness = makeHarness();
        let compileCommands = 0;
        const originalExecute = vscodeStub.commands.executeCommand;
        try {
            vscodeStub.commands.executeCommand = async (command: string) => {
                if (command === 'overleaf-workshop.compileManager.compile') {
                    compileCommands += 1;
                }
            };
            harness.vfs.disposed = false;
            harness.vfs.root = undefined;
            harness.vfs.joiningProject = undefined;
            harness.vfs.socket = {
                fatalError: undefined,
                needsReinit: false,
                generation: 1,
                isConnected: true,
                waitUntilConnected: async () => 1,
                joinProject: async () => ({_id: 'wrong-project', rootFolder: []}),
            };

            await assert.rejects(
                harness.vfs.connectWithRetry(),
                (error: unknown) => error instanceof RealtimeFatalError
                    && error.code === 'project_unavailable',
            );
            assert.equal(harness.vfs.root, undefined);
            assert.equal(harness.vfs.joiningProject, undefined);
            assert.equal(compileCommands, 0);
        } finally {
            vscodeStub.commands.executeCommand = originalExecute;
        }
    });

    it('serializes a path-key creation with a doc-key follow-up save', async () => {
        const harness = makeHarness();
        let resolveFirst!: () => void;
        let signalFirstStarted!: () => void;
        const holdFirst = new Promise<void>(resolve => { resolveFirst = resolve; });
        const firstStarted = new Promise<void>(resolve => { signalFirstStarted = resolve; });
        const executions: string[] = [];
        let resolutions = 0;
        harness.vfs._resolveUri = async () => {
            resolutions += 1;
            return resolutions === 1 ?
                {fileType: undefined, fileEntity: undefined} :
                {fileType: 'doc', fileEntity: harness.doc};
        };
        harness.vfs.writeFileNow = async (
            _uri: TestUri,
            content: Uint8Array,
        ) => {
            executions.push(new TextDecoder().decode(content));
            if (executions.length === 1) {
                signalFirstStarted();
                await holdFirst;
            }
        };

        const first = harness.vfs.writeFile(
            harness.uri,
            new TextEncoder().encode('initial create'),
            true,
            false,
        );
        await firstStarted;
        const second = harness.vfs.writeFile(
            harness.uri,
            new TextEncoder().encode('follow-up save'),
            false,
            true,
        );
        await new Promise(resolve => setImmediate(resolve));

        assert.deepEqual(executions, ['initial create']);
        resolveFirst();
        await Promise.all([first, second]);
        assert.deepEqual(executions, ['initial create', 'follow-up save']);
        assert.equal(harness.vfs.documentWrites.size, 0);
    });

    it('rejects a cold stale hot-exit buffer against newer remote text without submitting OT', async () => {
        const harness = makeHarness({remoteText: 'collaborator revision', remoteVersion: 12});
        await seedColdRecord(
            harness.storage,
            harness.identity,
            'pre-crash-window',
            11,
            'old remote text',
            'stale local buffer',
        );

        await assert.rejects(write(harness, 'stale local buffer'), /save blocked/i);

        assert.equal(harness.submissions.length, 0);
        assert.equal(harness.getRemoteText(), 'collaborator revision');
    });

    it('fails closed for missing, corrupt, and ambiguous cold provenance', async () => {
        const missing = makeHarness({sessionId: 'missing-reader'});
        await assert.rejects(write(missing, 'dirty text'));
        assert.equal(missing.submissions.length, 0);

        const corrupt = makeHarness({sessionId: 'corrupt-reader'});
        const corruptName = await seedColdRecord(
            corrupt.storage, corrupt.identity, 'corrupt-writer', 7, 'remote text', 'dirty text',
        );
        corrupt.storage.records.set(corruptName, new TextEncoder().encode('{not json'));
        await assert.rejects(write(corrupt, 'dirty text'));
        assert.equal(corrupt.submissions.length, 0);

        const ambiguous = makeHarness({sessionId: 'ambiguous-reader'});
        await seedColdRecord(
            ambiguous.storage, ambiguous.identity, 'window-a', 7, 'remote text', 'dirty text',
        );
        await seedColdRecord(
            ambiguous.storage, ambiguous.identity, 'window-b', 7, 'remote text', 'dirty text',
        );
        await assert.rejects(write(ambiguous, 'dirty text'));
        assert.equal(ambiguous.submissions.length, 0);

        const missingPath = makeHarness();
        missingPath.vfs._resolveUri = async () => ({fileType: undefined, fileEntity: undefined});
        let createCalls = 0;
        missingPath.vfs.createFile = async () => { createCalls += 1; };
        await assert.rejects(missingPath.vfs.writeFileNow(
            missingPath.uri,
            new TextEncoder().encode('restored stale document'),
            true,
            true,
        ));
        assert.equal(createCalls, 0);
        assert.equal(missingPath.submissions.length, 0);
    });

    it('rejects missing paths and never re-resolves non-document entities through upload creation', async () => {
        const missing = makeHarness();
        missing.vfs._resolveUri = async () => ({fileType: undefined, fileEntity: undefined});
        let missingCreateCalls = 0;
        missing.vfs.createFile = async () => { missingCreateCalls += 1; };
        await assert.rejects(
            missing.vfs.writeFileNow(
                missing.uri,
                new TextEncoder().encode('must not be created'),
                false,
                true,
            ),
            /FileNotFound/,
        );
        assert.equal(missingCreateCalls, 0);
        assert.equal(missing.submissions.length, 0);

        const binary = makeHarness();
        let binaryResolutions = 0;
        binary.vfs._resolveUri = async () => {
            binaryResolutions += 1;
            return binaryResolutions === 1 ? {
                fileType: 'file',
                fileEntity: {_id: 'binary-1', name: 'image.png', _type: 'file'},
            } : {
                fileType: undefined,
                fileEntity: undefined,
            };
        };
        let binaryCreateCalls = 0;
        binary.vfs.createFile = async () => { binaryCreateCalls += 1; };
        await assert.rejects(
            binary.vfs.writeFileNow(
                binary.uri,
                new TextEncoder().encode('must not overwrite'),
                true,
                true,
            ),
            /Only Overleaf text documents/i,
        );
        assert.equal(binaryResolutions, 1, 'the non-doc path must not be resolved again');
        assert.equal(binaryCreateCalls, 0);
        assert.equal(binary.submissions.length, 0);

        const binaryWithoutCreate = makeHarness();
        binaryWithoutCreate.vfs._resolveUri = async () => ({
            fileType: 'file',
            fileEntity: {_id: 'binary-2', name: 'image.png', _type: 'file'},
        });
        await assert.rejects(
            binaryWithoutCreate.vfs.writeFileNow(
                binaryWithoutCreate.uri,
                new TextEncoder().encode('must not overwrite'),
                false,
                true,
            ),
            /Only Overleaf text documents/i,
        );
        assert.equal(binaryWithoutCreate.submissions.length, 0);
    });

    it('writes recovery-copy bytes from the same editor at dialog completion', async () => {
        const harness = makeHarness({remoteText: 'authoritative'});
        harness.vfs.observeTextDocument(harness.document);
        harness.document.setDirtyText('initial blocked bytes');
        harness.vfs.observeTextDocument(harness.document);
        const target = makeUri('/recovery.tex', 'file', '', '');
        const writes: Array<{target: TestUri, content: Uint8Array}> = [];
        const originalError = vscodeStub.window.showErrorMessage;
        const originalSave = vscodeStub.window.showSaveDialog;
        const originalWrite = vscodeStub.workspace.fs.writeFile;
        try {
            vscodeStub.window.showErrorMessage = async () => 'Save Recovery Copy...';
            vscodeStub.window.showSaveDialog = async () => {
                harness.document.setDirtyText('latest bytes at dialog completion');
                return target;
            };
            vscodeStub.workspace.fs.writeFile = async (writtenTarget: TestUri, content: Uint8Array) => {
                writes.push({target: writtenTarget, content: new Uint8Array(content)});
            };
            delete harness.vfs.showDocumentRecovery;

            harness.vfs.showDocumentRecovery(
                harness.uri,
                new TextEncoder().encode('captured bytes must be ignored'),
                'test recovery',
            );
            for (let attempt = 0; attempt < 10 && writes.length === 0; attempt += 1) {
                await new Promise<void>(resolve => setImmediate(resolve));
            }

            assert.equal(writes.length, 1);
            assert.strictEqual(writes[0].target, target);
            assert.equal(
                new TextDecoder().decode(writes[0].content),
                'latest bytes at dialog completion',
            );
            assert.equal(harness.submissions.length, 0);
            assert.equal(harness.document.isDirty, true);
        } finally {
            vscodeStub.window.showErrorMessage = originalError;
            vscodeStub.window.showSaveDialog = originalSave;
            vscodeStub.workspace.fs.writeFile = originalWrite;
        }
    });

    it('does not let an old recovery prompt write a reopened buffer incarnation', async () => {
        const harness = makeHarness({remoteText: 'authoritative'});
        harness.vfs.observeTextDocument(harness.document);
        harness.document.setDirtyText('old blocked buffer');
        harness.vfs.observeTextDocument(harness.document);
        const target = makeUri('/must-not-write.tex', 'file', '', '');
        let writes = 0;
        let reopened: TestTextDocument | undefined;
        const originalError = vscodeStub.window.showErrorMessage;
        const originalSave = vscodeStub.window.showSaveDialog;
        const originalWrite = vscodeStub.workspace.fs.writeFile;
        try {
            vscodeStub.window.showErrorMessage = async () => 'Save Recovery Copy...';
            vscodeStub.window.showSaveDialog = async () => {
                harness.document.isClosed = true;
                openTextDocuments.splice(0, openTextDocuments.length);
                reopened = new TestTextDocument(harness.uri, 'new reopened buffer');
                openTextDocuments.push(reopened);
                return target;
            };
            vscodeStub.workspace.fs.writeFile = async () => { writes += 1; };
            delete harness.vfs.showDocumentRecovery;

            harness.vfs.showDocumentRecovery(
                harness.uri,
                new TextEncoder().encode('old blocked buffer'),
                'test reopened buffer',
            );
            for (let attempt = 0; attempt < 5; attempt += 1) {
                await new Promise<void>(resolve => setImmediate(resolve));
            }

            assert.equal(writes, 0);
            assert.equal(reopened?.getText(), 'new reopened buffer');
            assert.equal(reopened?.isDirty, false);
            assert.equal(harness.submissions.length, 0);
        } finally {
            vscodeStub.window.showErrorMessage = originalError;
            vscodeStub.window.showSaveDialog = originalSave;
            vscodeStub.workspace.fs.writeFile = originalWrite;
        }
    });

    it('does not let an old reload prompt revert a reopened buffer incarnation', async () => {
        const harness = makeHarness({remoteText: 'authoritative'});
        harness.vfs.observeTextDocument(harness.document);
        harness.document.setDirtyText('old blocked buffer');
        harness.vfs.observeTextDocument(harness.document);
        let reopened: TestTextDocument | undefined;
        let exactEditorEdits = 0;
        const originalError = vscodeStub.window.showErrorMessage;
        const originalWarning = vscodeStub.window.showWarningMessage;
        const originalShowDocument = vscodeStub.window.showTextDocument;
        const originalActive = vscodeStub.window.activeTextEditor;
        try {
            vscodeStub.window.showErrorMessage = async () => 'Reload Remote';
            vscodeStub.window.showWarningMessage = async () => 'Reload Remote';
            vscodeStub.window.showTextDocument = async () => {
                harness.document.isClosed = true;
                reopened = new TestTextDocument(harness.uri, 'new reopened buffer');
                openTextDocuments.splice(0, openTextDocuments.length, reopened);
                vscodeStub.window.activeTextEditor = {document: reopened};
                return {
                    document: reopened,
                    edit: async () => {
                        exactEditorEdits += 1;
                        return true;
                    },
                };
            };
            delete harness.vfs.showDocumentRecovery;

            harness.vfs.showDocumentRecovery(
                harness.uri,
                new TextEncoder().encode('old blocked buffer'),
                'test reopened reload',
            );
            for (let attempt = 0; attempt < 5; attempt += 1) {
                await new Promise<void>(resolve => setImmediate(resolve));
            }

            assert.equal(exactEditorEdits, 0);
            assert.equal(reopened?.getText(), 'new reopened buffer');
            assert.equal(reopened?.isDirty, false);
            assert.equal(harness.submissions.length, 0);
        } finally {
            vscodeStub.window.showErrorMessage = originalError;
            vscodeStub.window.showWarningMessage = originalWarning;
            vscodeStub.window.showTextDocument = originalShowDocument;
            vscodeStub.window.activeTextEditor = originalActive;
        }
    });

    it('does not retire an outcome-unknown provider write for an unrelated no-op write', async () => {
        const remote = 'base + collaborator';
        const harness = makeHarness({remoteText: remote, remoteVersion: 8});
        const pending = await seedConditionalProviderPending(harness, 7, 'base', 'base + local');

        await assert.rejects(
            harness.vfs.writeFileNow(
                harness.uri,
                new TextEncoder().encode(remote),
                false,
                true,
            ),
            /not exactly present/i,
        );

        assert.equal(harness.submissions.length, 0);
        assert.strictEqual(
            harness.vfs.pendingConditionalDocumentUpdates.get(harness.doc._id),
            pending,
        );
        const recovered = await harness.store.resolveCurrentRecord(
            pending.provenanceRecordName,
            {
                identity: pending.identity,
                bufferIncarnationId: pending.bufferIncarnationId,
                baseVersion: pending.baseVersion,
                baseText: pending.baseContent,
                dirtyText: pending.desiredContent,
            },
        );
        assert.equal(recovered.kind, 'valid');
        assert.ok(recovered.kind === 'valid');
        assert.deepEqual(recovered.record.pendingWrite, pending.durablePendingWrite);
    });

    it('retires a divergent provider outcome only through the exact confirmed Reload Remote save', async () => {
        const remote = 'base + collaborator';
        const local = 'base + local';
        const harness = makeHarness({remoteText: remote, remoteVersion: 8});
        await confirmBase(harness, remote);
        const pending = await seedConditionalProviderPending(harness, 7, 'base', local);
        harness.document.setDirtyText(local);
        observeDirtyChange(harness);
        const originalError = vscodeStub.window.showErrorMessage;
        const originalWarning = vscodeStub.window.showWarningMessage;
        const originalShowDocument = vscodeStub.window.showTextDocument;
        try {
            vscodeStub.window.showErrorMessage = async () => 'Reload Remote';
            vscodeStub.window.showWarningMessage = async () => 'Reload Remote';
            vscodeStub.window.showTextDocument = async (document: TestTextDocument) => ({
                document,
                edit: async (callback: (edit: {replace: (_range: unknown, text: string) => void}) => void) => {
                    let replacement: string | undefined;
                    callback({replace: (_range, text) => { replacement = text; }});
                    if (replacement === undefined) { return false; }
                    document.setDirtyText(replacement);
                    harness.vfs.observeChangedTextDocument({
                        document,
                        contentChanges: document.takeContentChanges(),
                    });
                    return true;
                },
            });
            harness.document.saveHandler = async () => {
                harness.vfs.observeWillSaveTextDocument(harness.document);
                try {
                    await harness.vfs.writeFile(
                        harness.uri,
                        new TextEncoder().encode(harness.document.getText()),
                        false,
                        true,
                    );
                } catch {
                    return false;
                }
                harness.document.markClean();
                harness.vfs.observeTextDocument(harness.document);
                return true;
            };
            delete harness.vfs.showDocumentRecovery;

            harness.vfs.showDocumentRecovery(
                harness.uri,
                new TextEncoder().encode(local),
                'test conditional provider recovery',
            );
            await waitUntil(
                () => !harness.vfs.pendingConditionalDocumentUpdates.has(harness.doc._id),
                'the explicit reload should retire the conditional pending write',
            );

            assert.equal(harness.document.getText(), remote);
            assert.equal(harness.document.isDirty, false);
            assert.equal(harness.submissions.length, 0);
            assert.equal(harness.vfs.conditionalRemoteAcceptances.size, 0);
            const recovered = await harness.store.resolveCurrentRecord(
                pending.provenanceRecordName,
                {
                    identity: pending.identity,
                    bufferIncarnationId: pending.bufferIncarnationId,
                },
            );
            assert.equal(recovered.kind, 'missing');
        } finally {
            vscodeStub.window.showErrorMessage = originalError;
            vscodeStub.window.showWarningMessage = originalWarning;
            vscodeStub.window.showTextDocument = originalShowDocument;
        }
    });

    it('blocks Reload Remote when the authoritative head moves during pending retirement', async () => {
        const remote = 'base + collaborator';
        const advanced = `${remote} + later`;
        const local = 'base + local';
        const harness = makeHarness({remoteText: remote, remoteVersion: 8});
        await confirmBase(harness, remote);
        const pending = await seedConditionalProviderPending(harness, 7, 'base', local);
        harness.document.setDirtyText(local);
        observeDirtyChange(harness);
        const originalError = vscodeStub.window.showErrorMessage;
        const originalWarning = vscodeStub.window.showWarningMessage;
        const originalShowDocument = vscodeStub.window.showTextDocument;
        let saveError: unknown;
        let moved = false;
        try {
            vscodeStub.window.showErrorMessage = async () => 'Reload Remote';
            vscodeStub.window.showWarningMessage = async () => 'Reload Remote';
            vscodeStub.window.showTextDocument = async (document: TestTextDocument) => ({
                document,
                edit: async (callback: (edit: {replace: (_range: unknown, text: string) => void}) => void) => {
                    let replacement: string | undefined;
                    callback({replace: (_range, text) => { replacement = text; }});
                    if (replacement === undefined) { return false; }
                    document.setDirtyText(replacement);
                    harness.vfs.observeChangedTextDocument({
                        document,
                        contentChanges: document.takeContentChanges(),
                    });
                    return true;
                },
            });
            harness.storage.beforeDelete = async () => {
                if (moved) { return; }
                moved = true;
                harness.setRemoteText(advanced);
                harness.setRemoteVersion(9);
                harness.doc.remoteCache = advanced;
                harness.doc.version = 9;
                harness.vfs.startRemoteCausality(harness.doc._id, 9, advanced, 1);
            };
            harness.document.saveHandler = async () => {
                harness.vfs.observeWillSaveTextDocument(harness.document);
                try {
                    await harness.vfs.writeFile(
                        harness.uri,
                        new TextEncoder().encode(harness.document.getText()),
                        false,
                        true,
                    );
                } catch (error) {
                    saveError = error;
                    return false;
                }
                harness.document.markClean();
                return true;
            };
            delete harness.vfs.showDocumentRecovery;

            harness.vfs.showDocumentRecovery(
                harness.uri,
                new TextEncoder().encode(local),
                'test moving conditional provider recovery',
            );
            await waitUntil(
                () => moved && harness.vfs.recoveryNotifications.size === 0,
                'the raced reload should finish without reporting a save',
            );

            assert.match(String(saveError), /changed while its recovery record was being retired/i);
            assert.equal(harness.document.getText(), remote);
            assert.equal(harness.document.isDirty, true);
            assert.equal(harness.getRemoteText(), advanced);
            assert.equal(harness.submissions.length, 0);
            assert.equal(harness.vfs.conditionalRemoteAcceptances.size, 0);
            assert.strictEqual(
                harness.vfs.pendingConditionalDocumentUpdates.get(harness.doc._id),
                pending,
            );
            const recovered = await harness.store.resolveCurrentRecord(
                pending.provenanceRecordName,
                {
                    identity: pending.identity,
                    bufferIncarnationId: pending.bufferIncarnationId,
                    baseVersion: pending.baseVersion,
                    baseText: pending.baseContent,
                    dirtyText: pending.desiredContent,
                },
            );
            assert.equal(recovered.kind, 'valid');
            assert.ok(recovered.kind === 'valid');
            assert.deepEqual(recovered.record.pendingWrite, pending.durablePendingWrite);
        } finally {
            vscodeStub.window.showErrorMessage = originalError;
            vscodeStub.window.showWarningMessage = originalWarning;
            vscodeStub.window.showTextDocument = originalShowDocument;
        }
    });

    it('freshly reloads only the exact blocked editor even if focus changes', async () => {
        const harness = makeHarness({remoteText: 'cached authoritative', remoteVersion: 7});
        harness.vfs.observeTextDocument(harness.document);
        harness.document.setDirtyText('blocked local bytes');
        harness.vfs.observeTextDocument(harness.document);
        harness.setRemoteText('fresh authoritative + collaborator');
        harness.setRemoteVersion(8);
        const unrelated = new TestTextDocument(makeUri('/unrelated.tex'), 'unrelated bytes');
        openTextDocuments.push(unrelated);
        let exactEditorEdits = 0;
        let globalReverts = 0;
        const originalError = vscodeStub.window.showErrorMessage;
        const originalWarning = vscodeStub.window.showWarningMessage;
        const originalShowDocument = vscodeStub.window.showTextDocument;
        const originalActive = vscodeStub.window.activeTextEditor;
        const originalExecute = vscodeStub.commands.executeCommand;
        try {
            vscodeStub.window.showErrorMessage = async () => 'Reload Remote';
            vscodeStub.window.showWarningMessage = async () => 'Reload Remote';
            vscodeStub.window.showTextDocument = async (document: TestTextDocument) => ({
                document,
                edit: async (callback: (edit: {replace: (_range: unknown, text: string) => void}) => void) => {
                    let replacement: string | undefined;
                    callback({replace: (_range, text) => { replacement = text; }});
                    if (replacement === undefined) { return false; }
                    exactEditorEdits += 1;
                    document.setDirtyText(replacement);
                    return true;
                },
            });
            const joinFresh = harness.vfs.joinFreshDocumentSession.bind(harness.vfs);
            harness.vfs.joinFreshDocumentSession = async (docId: string) => {
                const authoritative = await joinFresh(docId);
                vscodeStub.window.activeTextEditor = {document: unrelated};
                return authoritative;
            };
            harness.document.saveHandler = async () => {
                harness.document.markClean();
                return true;
            };
            vscodeStub.commands.executeCommand = async (command: string) => {
                if (command === 'workbench.action.files.revert') { globalReverts += 1; }
            };
            delete harness.vfs.showDocumentRecovery;

            harness.vfs.showDocumentRecovery(
                harness.uri,
                new TextEncoder().encode('blocked local bytes'),
                'test exact-object reload',
            );
            for (let attempt = 0; attempt < 10 && exactEditorEdits === 0; attempt += 1) {
                await new Promise<void>(resolve => setImmediate(resolve));
            }

            assert.equal(exactEditorEdits, 1);
            assert.equal(globalReverts, 0);
            assert.equal(harness.document.getText(), 'fresh authoritative + collaborator');
            assert.equal(harness.document.isDirty, false);
            assert.equal(unrelated.getText(), 'unrelated bytes');
            assert.equal(unrelated.isDirty, false);
        } finally {
            vscodeStub.window.showErrorMessage = originalError;
            vscodeStub.window.showWarningMessage = originalWarning;
            vscodeStub.window.showTextDocument = originalShowDocument;
            vscodeStub.window.activeTextEditor = originalActive;
            vscodeStub.commands.executeCommand = originalExecute;
        }
    });

    it('submits exactly one OT update from an exact acknowledged base and reconciles it', async () => {
        const harness = makeHarness({remoteText: 'hello', remoteVersion: 7});
        await confirmBase(harness, 'hello');

        await write(harness, 'hello world');

        assert.equal(harness.submissions.length, 1);
        assert.equal(harness.submissions[0].docId, 'doc-1');
        assert.equal(harness.submissions[0].update.v, 7);
        assert.equal(harness.getRemoteText(), 'hello world');
        assert.equal(harness.doc.localCache, 'hello world');
        assert.equal(harness.doc.remoteCache, 'hello world');
        const records = await harness.storage.list();
        assert.equal(records.length, 1);
        const reconciled = await harness.store.resolveCurrentRecord(records[0], {
            identity: harness.identity,
            bufferIncarnationId: harness.vfs.editorBufferIds.get(harness.document),
            baseVersion: 8,
            baseText: 'hello world',
            dirtyText: 'hello world',
        });
        assert.equal(reconciled.kind, 'valid');
        if (reconciled.kind === 'valid') {
            assert.equal(reconciled.record.pendingWrite, undefined);
        }
    });

    it('submits a multi-change editor transaction in exact host event order', async () => {
        const harness = makeHarness({remoteText: 'abc', remoteVersion: 7});
        await confirmBase(harness, 'abc');
        harness.document.setDirtyText('XabcY');
        harness.document.takeContentChanges();
        harness.vfs.observeChangedTextDocument({
            document: harness.document,
            contentChanges: [
                {rangeOffset: 3, rangeLength: 0, text: 'Y'},
                {rangeOffset: 0, rangeLength: 0, text: 'X'},
            ],
        });
        harness.vfs.observeWillSaveTextDocument(harness.document);

        await harness.vfs.writeFileNow(
            harness.uri,
            new TextEncoder().encode('XabcY'),
            false,
            true,
        );
        assert.equal(harness.submissions.length, 1);
        assert.deepEqual(harness.submissions[0].update.op, [
            {p: 3, i: 'Y'},
            {p: 0, i: 'X'},
        ]);
        assert.equal(harness.getRemoteText(), 'XabcY');
    });

    it('still blocks a multi-change event whose declared order cannot reproduce the editor', async () => {
        const harness = makeHarness({remoteText: 'abc', remoteVersion: 7});
        await confirmBase(harness, 'abc');
        harness.document.setDirtyText('XabcY');
        harness.document.takeContentChanges();
        harness.vfs.observeChangedTextDocument({
            document: harness.document,
            contentChanges: [
                {rangeOffset: 0, rangeLength: 0, text: 'X'},
                {rangeOffset: 3, rangeLength: 0, text: 'Y'},
            ],
        });
        harness.vfs.observeWillSaveTextDocument(harness.document);

        await assert.rejects(
            harness.vfs.writeFileNow(
                harness.uri,
                new TextEncoder().encode('XabcY'),
                false,
                true,
            ),
            /editor change events do not prove the exact local operation/i,
        );
        assert.equal(harness.submissions.length, 0);
        assert.equal(harness.getRemoteText(), 'abc');
        assert.equal(harness.document.isDirty, true);
    });

    it('blocks a missed editor version without sending OT', async () => {
        const harness = makeHarness({remoteText: 'abc', remoteVersion: 7});
        await confirmBase(harness, 'abc');
        harness.document.setDirtyText('abcL');
        const contentChanges = harness.document.takeContentChanges();
        harness.document.version += 1;
        harness.vfs.observeChangedTextDocument({document: harness.document, contentChanges});
        harness.vfs.observeWillSaveTextDocument(harness.document);

        await assert.rejects(
            harness.vfs.writeFileNow(
                harness.uri,
                new TextEncoder().encode('abcL'),
                false,
                true,
            ),
            /editor change events do not prove the exact local operation/i,
        );
        assert.equal(harness.submissions.length, 0);
        assert.equal(harness.getRemoteText(), 'abc');
        assert.equal(harness.document.isDirty, true);
    });

    it('promotes only an explicitly confirmed clean provider read and persists the later dirty editor text', async () => {
        const harness = makeHarness({remoteText: 'clean base', remoteVersion: 7});
        harness.vfs.stageEditorBase(harness.uri, harness.doc, 'clean base');
        harness.vfs.observeTextDocument(harness.document);
        const bufferId = harness.vfs.editorBufferIds.get(harness.document);
        assert.equal(harness.vfs.activeEditorBases.has(bufferId), false);
        assert.equal(await harness.vfs.confirmEditorBase(harness.document), true);
        harness.document.setDirtyText('dirty edit');
        observeDirtyChange(harness);
        await harness.store.flush();

        const active = harness.vfs.activeEditorBases.get(bufferId);
        assert.equal(active?.version, 7);
        assert.equal(active?.content, 'clean base');
        const persisted = await harness.store.resolveCurrentRecord(active.recordName, {
            identity: harness.identity,
            bufferIncarnationId: bufferId,
            baseVersion: 7,
            baseText: 'clean base',
            dirtyText: 'dirty edit',
        });
        assert.equal(persisted.kind, 'valid');

        await write(harness, 'dirty edit');
        assert.equal(harness.submissions.length, 1);
        assert.equal(harness.getRemoteText(), 'dirty edit');
    });

    it('keeps the host dirty when realtime advances during acknowledged cleanup', async () => {
        const harness = makeHarness({remoteText: 'hello', remoteVersion: 7});
        await confirmBase(harness, 'hello');
        let advanced = false;
        harness.storage.afterWrite = (_name, bytes) => {
            const record = JSON.parse(new TextDecoder().decode(bytes)) as {
                pendingWrite?: unknown,
                baseVersion?: number,
                baseText?: string,
            };
            if (advanced
                || record.pendingWrite !== undefined
                || record.baseVersion !== 8
                || record.baseText !== 'hello world') { return; }
            advanced = true;
            harness.setRemoteText('hello world + collaborator');
            harness.doc.version = 9;
            harness.doc.remoteCache = 'hello world + collaborator';
        };

        await assert.rejects(
            write(harness, 'hello world'),
            /confirmed with collaborator text absent from this editor/i,
        );

        assert.equal(harness.submissions.length, 1);
        assert.equal(harness.document.isDirty, true);
        assert.equal(harness.document.getText(), 'hello world');
        assert.equal(harness.doc.version, 9);
        assert.equal(harness.doc.remoteCache, 'hello world + collaborator');
        assert.equal(harness.getRemoteText(), 'hello world + collaborator');
    });

    it('rejects a fresh snapshot behind the observed transformed confirmation', async () => {
        const harness = makeHarness({
            remoteText: 'hello',
            remoteVersion: 7,
            confirmationVersion: 9,
        });
        const bufferId = await confirmBase(harness, 'hello');

        await assert.rejects(
            write(harness, 'hello world'),
            /authoritative revision is behind the observed sender confirmation/i,
        );

        assert.equal(harness.submissions.length, 1);
        assert.equal(harness.getRemoteText(), 'hello world');
        assert.equal(harness.document.isDirty, true);
        assert.equal(harness.document.getText(), 'hello world');
        const pending = harness.vfs.pendingDocumentUpdates.get(bufferId);
        assert.equal(pending?.confirmationVersion, 9);
        const records = await harness.storage.list();
        assert.equal(records.length, 1);
        const persisted = JSON.parse(new TextDecoder().decode(
            harness.storage.records.get(records[0])!,
        )) as {pendingWrite?: unknown};
        assert.notEqual(persisted.pendingWrite, undefined);
    });

    it('preserves the exact same-buffer edit observed during acknowledged cleanup', async () => {
        const harness = makeHarness({remoteText: 'hello', remoteVersion: 7});
        const bufferId = await confirmBase(harness, 'hello');
        const applyOtUpdate = harness.vfs.socket.applyOtUpdate.bind(harness.vfs.socket);
        harness.vfs.socket.applyOtUpdate = async (
            docId: string,
            update: {v: number},
            sender: {publicId: string, generation: number},
        ) => {
            await applyOtUpdate(docId, update, sender);
            await harness.vfs.applyDocumentUpdate({doc: docId, v: update.v}, sender);
        };
        harness.document.setDirtyText('hello world');
        observeDirtyChange(harness);
        harness.vfs.observeWillSaveTextDocument(harness.document);
        let advanced = false;
        harness.storage.afterWrite = (_name, bytes) => {
            const record = JSON.parse(new TextDecoder().decode(bytes)) as {
                pendingWrite?: unknown,
                baseVersion?: number,
                baseText?: string,
            };
            if (advanced
                || record.pendingWrite !== undefined
                || record.baseVersion !== 8
                || record.baseText !== 'hello world') { return; }
            advanced = true;
            harness.document.setDirtyText('hello world + next local edit');
            observeDirtyChange(harness);
        };

        await harness.vfs.writeFileNow(
            harness.uri,
            new TextEncoder().encode('hello world'),
            false,
            true,
        );

        assert.equal(harness.submissions.length, 1);
        assert.equal(harness.getRemoteText(), 'hello world');
        assert.equal(harness.document.isDirty, true);
        assert.equal(harness.document.getText(), 'hello world + next local edit');
        const active = harness.vfs.activeEditorBases.get(bufferId);
        assert.equal(active?.version, 8);
        assert.equal(active?.content, 'hello world');

        await harness.store.flush();
        assert.equal(typeof active?.recordName, 'string');
        const persisted = await harness.store.resolveCurrentRecord(active.recordName, {
            identity: harness.identity,
            bufferIncarnationId: bufferId,
            baseVersion: 8,
            baseText: 'hello world',
            dirtyText: 'hello world + next local edit',
        });
        assert.equal(persisted.kind, 'valid');

        harness.storage.afterWrite = undefined;
        await write(harness, 'hello world + next local edit');

        assert.equal(harness.submissions.length, 2);
        assert.deepEqual(harness.submissions[1].update.op, [{p: 11, i: ' + next local edit'}]);
        assert.equal(harness.getRemoteText(), 'hello world + next local edit');
        assert.equal(harness.document.isDirty, false);
        const finalActive = harness.vfs.activeEditorBases.get(bufferId);
        assert.equal(finalActive?.causality.valid, true);
        assert.equal(finalActive?.version, 9);
        assert.equal(finalActive?.content, 'hello world + next local edit');
    });

    it('keeps a newer edit durable when it arrives during follow-up reconciliation persistence', async () => {
        const harness = makeHarness({remoteText: 'hello', remoteVersion: 7});
        const bufferId = await confirmBase(harness, 'hello');
        const applyOtUpdate = harness.vfs.socket.applyOtUpdate.bind(harness.vfs.socket);
        harness.vfs.socket.applyOtUpdate = async (
            docId: string,
            update: {v: number},
            sender: {publicId: string, generation: number},
        ) => {
            await applyOtUpdate(docId, update, sender);
            await harness.vfs.applyDocumentUpdate({doc: docId, v: update.v}, sender);
        };
        harness.document.setDirtyText('hello world');
        observeDirtyChange(harness);
        harness.vfs.observeWillSaveTextDocument(harness.document);
        let injectedEdits = 0;
        harness.storage.afterWrite = (_name, bytes) => {
            const record = JSON.parse(new TextDecoder().decode(bytes)) as {
                pendingWrite?: unknown,
                baseVersion?: number,
                baseText?: string,
                dirtyText?: string,
            };
            if (record.pendingWrite !== undefined
                || record.baseVersion !== 8
                || record.baseText !== 'hello world') { return; }
            if (injectedEdits === 0 && record.dirtyText === 'hello world') {
                injectedEdits = 1;
                harness.document.setDirtyText('hello world + next');
                observeDirtyChange(harness);
            } else if (injectedEdits === 1
                && record.dirtyText === 'hello world + next') {
                injectedEdits = 2;
                harness.document.setDirtyText('hello world + next + final');
                observeDirtyChange(harness);
            }
        };

        await harness.vfs.writeFileNow(
            harness.uri,
            new TextEncoder().encode('hello world'),
            false,
            true,
        );
        await harness.store.flush();

        assert.equal(injectedEdits, 2);
        assert.equal(harness.document.getText(), 'hello world + next + final');
        const active = harness.vfs.activeEditorBases.get(bufferId);
        assert.equal(active?.causality.valid, true);
        assert.deepEqual(active?.causality.pendingOperations, [
            {p: 11, i: ' + next'},
            {p: 18, i: ' + final'},
        ]);
        const persisted = await harness.store.resolveCurrentRecord(active.recordName, {
            identity: harness.identity,
            bufferIncarnationId: bufferId,
            baseVersion: 8,
            baseText: 'hello world',
            dirtyText: 'hello world + next + final',
        });
        assert.equal(persisted.kind, 'valid');

        harness.storage.afterWrite = undefined;
        await write(harness, 'hello world + next + final');
        assert.equal(harness.submissions.length, 2);
        assert.deepEqual(harness.submissions[1].update.op, [
            {p: 11, i: ' + next'},
            {p: 18, i: ' + final'},
        ]);
        assert.equal(harness.getRemoteText(), 'hello world + next + final');
    });

    it('never replaces a newer active owner after confirmed-state persistence', async () => {
        const harness = makeHarness({remoteText: 'hello', remoteVersion: 7});
        const bufferId = await confirmBase(harness, 'hello');
        const applyOtUpdate = harness.vfs.socket.applyOtUpdate.bind(harness.vfs.socket);
        harness.vfs.socket.applyOtUpdate = async (
            docId: string,
            update: {v: number},
            sender: {publicId: string, generation: number},
        ) => {
            await applyOtUpdate(docId, update, sender);
            await harness.vfs.applyDocumentUpdate({doc: docId, v: update.v}, sender);
        };
        harness.document.setDirtyText('hello world');
        observeDirtyChange(harness);
        harness.vfs.observeWillSaveTextDocument(harness.document);
        let replacement: any;
        harness.storage.afterWrite = (_name, bytes) => {
            const record = JSON.parse(new TextDecoder().decode(bytes)) as {
                pendingWrite?: unknown,
                baseVersion?: number,
                baseText?: string,
            };
            if (replacement
                || record.pendingWrite !== undefined
                || record.baseVersion !== 8
                || record.baseText !== 'hello world') { return; }
            const current = harness.vfs.activeEditorBases.get(bufferId);
            replacement = {
                ...current,
                recordName: 'newer-active-owner',
                causality: {
                    ...current.causality,
                    pendingOperations: current.causality.pendingOperations.map(
                        (operation: unknown) => ({...(operation as object)}),
                    ),
                    localOperations: current.causality.localOperations.map(
                        (operation: unknown) => ({...(operation as object)}),
                    ),
                },
            };
            harness.vfs.activeEditorBases.set(bufferId, replacement);
        };

        await assert.rejects(
            harness.vfs.writeFileNow(
                harness.uri,
                new TextEncoder().encode('hello world'),
                false,
                true,
            ),
            /editor base changed during confirmed-state reconciliation/i,
        );

        assert.ok(replacement);
        assert.strictEqual(harness.vfs.activeEditorBases.get(bufferId), replacement);
        assert.equal(replacement.recordName, 'newer-active-owner');
        assert.equal(harness.vfs.pendingDocumentUpdates.has(bufferId), false);
        closeHarnessDocument(harness);
    });

    it('preserves an exact deletion observed while the preceding live insert becomes durable', async () => {
        const harness = makeHarness({remoteText: 'hello', remoteVersion: 7});
        harness.doc.providerMtime = 1000;
        harness.doc.providerSize = 5;
        const bufferId = await confirmBase(harness, 'hello');
        const opened = await harness.vfs.resolve(harness.uri);
        const applyOtUpdate = harness.vfs.socket.applyOtUpdate.bind(harness.vfs.socket);
        harness.vfs.socket.applyOtUpdate = async (
            docId: string,
            update: {v: number},
            sender: {publicId: string, generation: number},
        ) => {
            await applyOtUpdate(docId, update, sender);
            await harness.vfs.applyDocumentUpdate({doc: docId, v: update.v}, sender);
        };
        harness.document.setDirtyText('hello TEMP');
        observeDirtyChange(harness);
        harness.vfs.observeWillSaveTextDocument(harness.document);
        let deletedDuringCleanup = false;
        harness.storage.afterWrite = (_name, bytes) => {
            const record = JSON.parse(new TextDecoder().decode(bytes)) as {
                pendingWrite?: unknown,
                baseVersion?: number,
                baseText?: string,
            };
            if (deletedDuringCleanup
                || record.pendingWrite !== undefined
                || record.baseVersion !== 8
                || record.baseText !== 'hello TEMP') { return; }
            deletedDuringCleanup = true;
            harness.document.setDirtyText('hello');
            observeDirtyChange(harness);
        };

        await harness.vfs.writeFileNow(
            harness.uri,
            new TextEncoder().encode('hello TEMP'),
            false,
            true,
        );

        assert.equal(deletedDuringCleanup, true);
        assert.equal(harness.getRemoteText(), 'hello TEMP');
        assert.equal(harness.document.getText(), 'hello');
        const active = harness.vfs.activeEditorBases.get(bufferId);
        assert.equal(active?.causality.valid, true);
        assert.deepEqual(active?.causality.pendingOperations, [{p: 5, d: ' TEMP'}]);
        const dirtyStat = await harness.vfs.resolve(harness.uri);
        assert.equal(dirtyStat.mtime, opened.mtime);
        assert.equal(dirtyStat.size, opened.size);
        assert.equal(harness.doc.providerSize, 10);

        harness.storage.afterWrite = undefined;
        await write(harness, 'hello');

        assert.equal(harness.submissions.length, 2);
        assert.deepEqual(harness.submissions[1].update.op, [{p: 5, d: ' TEMP'}]);
        assert.equal(harness.getRemoteText(), 'hello');
        assert.equal(harness.document.isDirty, false);
        const finalActive = harness.vfs.activeEditorBases.get(bufferId);
        assert.equal(finalActive?.causality.valid, true);
        assert.equal(finalActive?.version, 9);
        assert.equal(finalActive?.content, 'hello');
        const savedStat = await harness.vfs.resolve(harness.uri);
        assert.equal(savedStat.mtime, harness.doc.providerMtime);
        assert.equal(savedStat.size, 5);
    });

    it('automatically drains an exact deletion observed during acknowledged live cleanup', async () => {
        const harness = makeHarness({remoteText: 'hello', remoteVersion: 7});
        const bufferId = await confirmBase(harness, 'hello');
        const applyOtUpdate = harness.vfs.socket.applyOtUpdate.bind(harness.vfs.socket);
        harness.vfs.socket.applyOtUpdate = async (
            docId: string,
            update: {v: number},
            sender: {publicId: string, generation: number},
        ) => {
            await applyOtUpdate(docId, update, sender);
            await harness.vfs.applyDocumentUpdate({doc: docId, v: update.v}, sender);
        };
        let deletedDuringCleanup = false;
        harness.storage.afterWrite = (_name, bytes) => {
            const record = JSON.parse(new TextDecoder().decode(bytes)) as {
                pendingWrite?: unknown,
                baseVersion?: number,
                baseText?: string,
            };
            if (deletedDuringCleanup
                || record.pendingWrite !== undefined
                || record.baseVersion !== 8
                || record.baseText !== 'hello TEMP') { return; }
            deletedDuringCleanup = true;
            harness.document.setDirtyText('hello');
            observeDirtyChange(harness);
        };

        harness.document.setDirtyText('hello TEMP');
        observeDirtyChange(harness);

        await waitUntil(
            () => harness.submissions.length === 2 && harness.getRemoteText() === 'hello',
            'the live drain did not submit the exact deletion after acknowledged cleanup',
        );

        assert.equal(deletedDuringCleanup, true);
        assert.deepEqual(harness.submissions[0].update.op, [{p: 5, i: ' TEMP'}]);
        assert.deepEqual(harness.submissions[1].update.op, [{p: 5, d: ' TEMP'}]);
        assert.equal(harness.document.getText(), 'hello');
        assert.equal(harness.document.isDirty, true, 'live OT must not mark the host editor saved');
        const active = harness.vfs.activeEditorBases.get(bufferId);
        assert.equal(active?.causality.valid, true);
        assert.deepEqual(active?.causality.pendingOperations, []);
        assert.equal(harness.vfs.pendingDocumentUpdates.has(bufferId), false);
        closeHarnessDocument(harness);
    });

    it('retries confirmed-state persistence without resending the acknowledged OT', async () => {
        const harness = makeHarness({remoteText: 'hello', remoteVersion: 7});
        const bufferId = await confirmBase(harness, 'hello');
        let failedReconciliation = false;
        harness.storage.beforeWrite = (_name, bytes) => {
            const record = JSON.parse(new TextDecoder().decode(bytes)) as {
                pendingWrite?: unknown,
                baseVersion?: number,
                baseText?: string,
            };
            if (failedReconciliation
                || record.pendingWrite !== undefined
                || record.baseVersion !== 8
                || record.baseText !== 'hello world') { return; }
            failedReconciliation = true;
            throw new Error('injected confirmed-state persistence failure');
        };

        await assert.rejects(
            write(harness, 'hello world'),
            /confirmed-state persistence failure/,
        );
        assert.equal(harness.submissions.length, 1);
        assert.equal(harness.getRemoteText(), 'hello world');
        assert.equal(harness.document.isDirty, true);
        const pending = harness.vfs.pendingDocumentUpdates.get(bufferId);
        assert.equal(pending?.confirmationVersion, 7);

        harness.storage.beforeWrite = undefined;
        await write(harness, 'hello world');
        assert.equal(harness.submissions.length, 1, 'confirmed recovery must emit zero duplicate OT');
        assert.equal(harness.document.isDirty, false);
        assert.equal(harness.vfs.pendingDocumentUpdates.has(bufferId), false);
        const active = harness.vfs.activeEditorBases.get(bufferId);
        const resolved = await harness.store.resolveCurrentRecord(active.recordName, {
            identity: harness.identity,
            bufferIncarnationId: bufferId,
            baseVersion: 8,
            baseText: 'hello world',
            dirtyText: 'hello world',
        });
        assert.equal(resolved.kind, 'valid', JSON.stringify(resolved));
        if (resolved.kind === 'valid') {
            assert.equal(resolved.record.pendingWrite, undefined);
        }
    });

    it('does not make record deletion part of acknowledged-write completion', async () => {
        const harness = makeHarness({remoteText: 'hello', remoteVersion: 7});
        await confirmBase(harness, 'hello');
        let deleteCalls = 0;
        harness.storage.beforeDelete = () => {
            deleteCalls += 1;
            throw new Error('injected delete failure');
        };

        await write(harness, 'hello world');

        assert.equal(deleteCalls, 0);
        assert.equal(harness.submissions.length, 1);
        assert.equal(harness.getRemoteText(), 'hello world');
        const records = await harness.storage.list();
        assert.equal(records.length, 1);
        const parsed = JSON.parse(new TextDecoder().decode(
            harness.storage.records.get(records[0])!,
        )) as {pendingWrite?: unknown};
        assert.equal(parsed.pendingWrite, undefined);
    });

    it('rechecks remote authority after durable provenance I/O and immediately before submission', async () => {
        const duringPending = makeHarness({remoteText: 'base', remoteVersion: 7});
        await confirmBase(duringPending, 'base');
        duringPending.storage.afterWrite = (_name, bytes) => {
            const record = JSON.parse(new TextDecoder().decode(bytes)) as {pendingWrite?: unknown};
            if (record.pendingWrite === undefined) { return; }
            duringPending.setRemoteText('base + collaborator');
            duringPending.doc.version = 8;
            duringPending.doc.remoteCache = 'base + collaborator';
        };

        await assert.rejects(write(duringPending, 'base + local'), /changed before/i);
        assert.equal(duringPending.submissions.length, 0);
        assert.equal(duringPending.getRemoteText(), 'base + collaborator');
        assert.equal(duringPending.vfs.sourceRevision, 0);
        closeHarnessDocument(duringPending);

        const resolutionRace = makeHarness({remoteText: 'base', remoteVersion: 7});
        await confirmBase(resolutionRace, 'base');
        let firstWrite = true;
        resolutionRace.storage.afterWrite = () => {
            if (!firstWrite) { return; }
            firstWrite = false;
            resolutionRace.setRemoteText('collaborator first');
            resolutionRace.doc.version = 8;
            resolutionRace.doc.remoteCache = 'collaborator first';
        };

        await assert.rejects(
            write(resolutionRace, 'base + local'),
            /provenance was being checked|remote text changed without a matching revision advance/i,
        );
        assert.equal(resolutionRace.submissions.length, 0);
        assert.equal(resolutionRace.getRemoteText(), 'collaborator first');
        closeHarnessDocument(resolutionRace);
    });

    it('does not duplicate a write after an unknown outcome in the same or a restarted window', async () => {
        const storage = new MemoryStorage();
        const unknown = new SocketRequestError('timeout', 'unknown acknowledgement', true);
        const first = makeHarness({storage, sessionId: 'submitting-window', applyError: unknown});
        await confirmBase(first, 'remote text');

        await assert.rejects(write(first, 'local edit'), error => error === unknown);
        assert.equal(first.submissions.length, 1);

        await assert.rejects(write(first, 'local edit'), /save blocked/i);
        assert.equal(first.submissions.length, 1);
        closeHarnessDocument(first);

        const restarted = makeHarness({storage, sessionId: 'restarted-window'});
        await assert.rejects(write(restarted, 'local edit'), /save blocked/i);
        assert.equal(restarted.submissions.length, 0);
        assert.equal(restarted.getRemoteText(), 'remote text');
        closeHarnessDocument(restarted);

        const waiterStorage = new MemoryStorage();
        const waiter = makeHarness({
            storage: waiterStorage,
            sessionId: 'waiter-disconnected-window',
            versionError: new Error('Document session disconnected'),
        });
        await confirmBase(waiter, 'remote text');
        await assert.rejects(write(waiter, 'local edit'), (error: unknown) =>
            error instanceof SocketRequestError && error.outcomeUnknown
        );
        assert.equal(waiter.submissions.length, 1);
        const retainedAfterPlainWaiterError = await waiter.store.recoverCold(
            waiter.identity,
            'local edit',
        );
        assert.equal(retainedAfterPlainWaiterError.kind, 'valid');
        if (retainedAfterPlainWaiterError.kind === 'valid') {
            assert.notEqual(retainedAfterPlainWaiterError.record.pendingWrite, undefined);
        }
        closeHarnessDocument(waiter);

        const appliedStorage = new MemoryStorage();
        const applied = makeHarness({
            storage: appliedStorage,
            sessionId: 'ack-lost-window',
            applyError: unknown,
            applyBeforeError: true,
        });
        await confirmBase(applied, 'remote text');
        await assert.rejects(write(applied, 'local edit'), error => error === unknown);
        assert.equal(applied.submissions.length, 1);
        assert.equal(applied.getRemoteText(), 'local edit');
        closeHarnessDocument(applied);

        const afterAckLoss = makeHarness({
            storage: appliedStorage,
            sessionId: 'after-ack-loss-window',
            remoteText: 'local edit',
            remoteVersion: 8,
        });
        afterAckLoss.vfs.stageEditorBase(
            afterAckLoss.uri,
            afterAckLoss.doc,
            'local edit',
        );
        await write(afterAckLoss, 'local edit');
        assert.equal(afterAckLoss.submissions.length, 0);
        const retainedForeignRecords = await appliedStorage.list();
        assert.equal(retainedForeignRecords.length, 1);
        const retained = await afterAckLoss.store.recoverCold(afterAckLoss.identity, 'local edit');
        assert.equal(retained.kind, 'valid');
        if (retained.kind === 'valid') {
            assert.notEqual(retained.record.pendingWrite, undefined);
        }
    });

    it('restores the original pending intent when a deduplicated retry is known to fail', async () => {
        const unknown = new SocketRequestError('timeout', 'original outcome unknown', true);
        const harness = makeHarness({applyError: unknown});
        const bufferId = await confirmBase(harness, 'remote text');
        await assert.rejects(write(harness, 'local edit'), error => error === unknown);
        const originalPending = harness.vfs.pendingDocumentUpdates.get(bufferId);
        assert.ok(originalPending);
        const originalRecord = await harness.store.recoverCold(harness.identity, 'local edit');
        assert.equal(originalRecord.kind, 'valid');
        assert.ok(originalRecord.kind === 'valid');
        const originalPayload = originalRecord.record.pendingWrite;

        harness.vfs.publicId = 'public-2';
        harness.vfs.socket.generation = 2;
        harness.vfs.socket.projectSession = {
            publicId: 'public-2',
            permissionsLevel: 'owner',
            protocolVersion: 2,
            generation: 2,
        };
        const knownRetryFailure = new SocketRequestError(
            'server_error',
            'deduplicated retry rejected',
            false,
        );
        const retryUpdates: any[] = [];
        harness.vfs.socket.applyOtUpdate = async (_docId: string, update: any) => {
            retryUpdates.push(update);
            throw knownRetryFailure;
        };

        await assert.rejects(write(harness, 'local edit'), error => error === knownRetryFailure);

        assert.equal(retryUpdates.length, 1);
        assert.deepEqual(retryUpdates[0].dupIfSource, ['public-1']);
        const restoredPending = harness.vfs.pendingDocumentUpdates.get(bufferId);
        assert.deepEqual(restoredPending.submittedPublicIds, ['public-1']);
        assert.deepEqual(restoredPending.update, originalPending.update);
        const restoredRecord = await harness.store.recoverCold(harness.identity, 'local edit');
        assert.equal(restoredRecord.kind, 'valid');
        assert.ok(restoredRecord.kind === 'valid');
        assert.deepEqual(restoredRecord.record.pendingWrite, originalPayload);
    });

    it('does not authorize with provenance from another server, account, project, document, protocol, or window', async () => {
        const dimensions: Array<keyof DocumentProvenanceIdentity> = [
            'canonicalServerUrl', 'userId', 'projectId', 'docId', 'canonicalEditorUri',
            'protocolVersion',
        ];
        for (const dimension of dimensions) {
            const harness = makeHarness({sessionId: `reader-${dimension}`});
            const foreignIdentity = {...harness.identity} as DocumentProvenanceIdentity;
            if (dimension === 'protocolVersion') {
                foreignIdentity.protocolVersion += 1;
            } else if (dimension === 'canonicalServerUrl') {
                foreignIdentity.canonicalServerUrl = 'https://foreign.example.test';
            } else {
                (foreignIdentity as any)[dimension] = `foreign-${dimension}`;
            }
            await seedColdRecord(
                harness.storage,
                foreignIdentity,
                `foreign-${dimension}`,
                7,
                'remote text',
                'local edit',
            );

            await assert.rejects(write(harness, 'local edit'));
            assert.equal(harness.submissions.length, 0, dimension);
        }

        const differentWindowBuffer = makeHarness({sessionId: 'reader-window'});
        await seedColdRecord(
            differentWindowBuffer.storage,
            differentWindowBuffer.identity,
            'other-window',
            7,
            'remote text',
            'another window edit',
        );
        await assert.rejects(write(differentWindowBuffer, 'local edit'));
        assert.equal(differentWindowBuffer.submissions.length, 0);

        const sharedCold = makeHarness({sessionId: 'cold-reader-a'});
        await seedColdRecord(
            sharedCold.storage,
            sharedCold.identity,
            'pre-crash-owner',
            7,
            'remote text',
            'local edit',
        );
        const otherCold = makeHarness({
            storage: sharedCold.storage,
            sessionId: 'cold-reader-b',
        });
        await Promise.all([
            assert.rejects(write(sharedCold, 'local edit')),
            assert.rejects(write(otherCold, 'local edit')),
        ]);
        assert.equal(sharedCold.submissions.length, 0);
        assert.equal(otherCold.submissions.length, 0);

        const unknownProtocol = makeHarness();
        await confirmBase(unknownProtocol, 'remote text');
        unknownProtocol.vfs.protocolVersion = undefined;
        await assert.rejects(write(unknownProtocol, 'local edit'));
        assert.equal(unknownProtocol.submissions.length, 0);

        const invisible = makeHarness();
        await confirmBase(invisible, 'remote text');
        invisible.vfs.socket.isUsingAlternativeConnectionScheme = true;
        await assert.rejects(write(invisible, 'local edit'));
        assert.equal(invisible.submissions.length, 0);
        closeHarnessDocument(invisible);
        invisible.vfs.dispose();
    });
});

describe('Compile preview cache and explicit root safety', () => {
    it('recovers from one cache timeout without posting a compile or clearing source dirt', async () => {
        const harness = makeHarness();
        let reads = 0;
        harness.vfs.isDirty = true;
        harness.vfs.api = {getCachedCompile: async () => ++reads === 1
            ? {type: 'error', message: 'This operation was aborted'}
            : {type: 'success', compile: {
                status: 'success', options: {rootResourcePath: null},
                outputFiles: [{path: 'output.pdf', url: '/build/current/output/output.pdf', build: 'current', editorId: 'editor'}],
            }}};
        await harness.vfs.adoptCachedCompile(false, false, undefined, () => true, false);
        assert.equal(reads, 2);
        assert.equal(harness.vfs.outputBuildId, 'current');
        assert.equal(harness.vfs.isDirty, true);
    });

    it('bounds cache timeout recovery and never retries a cancelled lookup', async () => {
        for (const cancel of [true, false]) {
            const harness = makeHarness();
            let reads = 0;
            harness.vfs.api = {getCachedCompile: async () => {
                reads++;
                return {type: 'error', message: 'This operation was aborted'};
            }};
            const result = harness.vfs.adoptCachedCompile(false, false, undefined, () => !cancel || !reads);
            if (cancel) { assert.equal(await result, undefined); }
            else { await assert.rejects(result, /Unable to query/); }
            assert.equal(reads, cancel ? 1 : 2);
            assert.equal(harness.vfs.outputIdentityGeneration, 0);
        }
    });

    for (const message of ['401: Unauthorized', '403: Forbidden', '503: Offline', 'fetch failed', 'invalid JSON']) {
        it(`does not misclassify a failed cache probe as missing output: ${message}`, async () => {
            const harness = makeHarness();
            harness.vfs.api = {getCachedCompile: async () => ({type: 'error', message})};
            await assert.rejects(harness.vfs.adoptCachedCompile(), /Unable to query/);
            assert.equal(harness.vfs.outputIdentityGeneration, 0);
            assert.deepEqual(harness.submissions, []);
        });
    }

    for (const message of ['404: Not Found', '410: Gone']) {
        it(`permits a missing compiled output to be built: ${message}`, async () => {
            const harness = makeHarness();
            harness.vfs.api = {getCachedCompile: async () => ({type: 'error', message})};
            assert.equal(await harness.vfs.adoptCachedCompile(), undefined);
            assert.equal(harness.vfs.outputIdentityGeneration, 0);
        });
    }

    it('rejects a cached build for another main file without publishing its PDF or SyncTeX identity', async () => {
        const harness = makeHarness();
        harness.vfs._resolveById = () => ({path: '/reply2.tex'});
        harness.vfs.api = {getCachedCompile: async () => ({type: 'success', compile: {
            status: 'success', options: {rootResourcePath: 'main.tex'},
            outputFiles: [{path: 'output.pdf', build: 'main-build', editorId: 'main-editor'}],
        }})};
        assert.equal(await harness.vfs.adoptCachedCompile(false, false, 'reply-id'), undefined);
        assert.equal(harness.vfs.outputIdentityGeneration, 0);
        assert.equal(harness.vfs.outputBuildId, undefined);
    });

    it('does not silently compile the default document when an explicit root no longer resolves', async () => {
        const harness = makeHarness();
        assert.throws(() => harness.vfs.compileRootResourcePath('missing-id'), /no longer available/);
        assert.deepEqual(harness.submissions, []);
    });

    it('surfaces a cache-publication failure instead of treating it as absent output', async () => {
        const harness = makeHarness();
        harness.vfs.api = {getCachedCompile: async () => ({type: 'success', compile: {
            status: 'success', options: {rootResourcePath: null},
            outputFiles: [{path: 'output.pdf', url: '/build/editor-build/output/output.pdf', build: 'build', editorId: 'editor'}],
        }})};
        harness.vfs.notify = () => { throw new Error('Failed to publish outputs'); };
        await assert.rejects(harness.vfs.adoptCachedCompile(), /Failed to publish/);
        assert.equal(harness.vfs.outputIdentityGeneration, 1);
        assert.deepEqual(harness.submissions, []);
    });

    it('publishes PDF and SyncTeX from the same latest root while a superseded compile returns late', async () => {
        const harness = makeHarness();
        harness.vfs.resolve = async () => undefined;
        harness.vfs._resolveById = (id: string) => ({path: `/${id}.tex`});
        let release!: () => void;
        const requests: string[] = [];
        harness.vfs.api = {compile: async (_identity: unknown, _project: string, rootPath: string) => {
            requests.push(rootPath);
            if (rootPath === 'main.tex') { await new Promise<void>(resolve => { release = resolve; }); }
            return {type: 'success', compile: {status: 'success', outputFiles: [{
                path: 'output.pdf', url: `/${rootPath}/output.pdf`, build: rootPath, editorId: `${rootPath}-editor`,
            }]}};
        }};
        let mainCurrent = true;
        const old = harness.vfs.compile(true, false, false, 'main', 'automatic', () => mainCurrent);
        await waitUntil(() => requests.length === 1, 'First compile did not start');
        mainCurrent = false;
        await harness.vfs.compile(true, false, false, 'reply2', 'automatic');
        release();
        await old;
        assert.deepEqual(requests, ['main.tex', 'reply2.tex']);
        assert.equal(harness.vfs.outputBuildId, 'reply2.tex');
        assert.equal(harness.vfs.outputEditorId, 'reply2.tex-editor');
        assert.equal(harness.vfs.outputIdentityGeneration, 1);
        const output = harness.vfs.root.rootFolder[0].folders.find((folder: any) => folder.name === '.output');
        assert.equal(output.outputs.find((file: any) => file.name === 'output.pdf').build, 'reply2.tex');
        assert.deepEqual(harness.submissions, []);
    });
});
