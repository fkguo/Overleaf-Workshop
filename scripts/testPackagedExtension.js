// Run against an extracted VSIX, not the source checkout, so development
// dependencies cannot hide missing files in the distributed extension.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

// Only the server is simulated. Use the packaged provider, real host text
// model, file change delivery, WorkspaceEdit, save and OT reconciliation.
async function checkCollaboration(vscode, packagedRequire, history) {
    const { GlobalStateManager } = packagedRequire('./out/utils/globalStateManager');
    const { AgentEditor } = packagedRequire('./out/core/agentEditing');
    const ot = packagedRequire('./out/core/historyOt');
    const {applyTextOperations} = packagedRequire('./out/core/documentUpdate');
    const project = history ? 'history' : 'sharejs';
    const uri = vscode.Uri.from({
        scheme: 'overleaf-workshop', authority: 'test.invalid',
        path: '/Example-' + project + '/test.txt', query: 'user=test-user&project=' + project,
    });
    const doc = {_id: 'test-doc', name: 'test.txt', _type: 'doc'};
    const sender = {publicId: 'test-sender', generation: 1};
    let snapshot = {content: 'one two three'};
    let version = 1;
    let submissions = 0;
    let handlers;
    let vfs;
    const socket = {
        generation: 1, isConnected: true, dispose() {},
        projectSession: {...sender, permissionsLevel: 'owner', protocolVersion: 2},
        waitUntilConnected: async () => 1,
        updateEventHandlers(value) { handlers = value; },
        joinDoc: async () => history
            ? {otType: 'history-ot', snapshot, version, updates: [], ranges: {}}
            : {otType: 'sharejs-text-ot', docLines: [snapshot.content], version, updates: [], ranges: {}},
        async applyOtUpdate(id, update, witness) {
            assert.equal(id, doc._id);
            assert.equal(update.v, version);
            snapshot = {content: applyTextOperations(snapshot.content, update.op)};
            submissions++;
            handlers.onFileChanged({doc: id, v: version++}, witness);
        },
        async applyHistoryOtUpdate(id, envelope, intent, token, session, witness) {
            assert.equal(id, doc._id);
            assert.equal(envelope.v, version);
            session.assertPendingSubmission(1, token, envelope, intent);
            session.markWireAttempted(1, token);
            snapshot = ot.applyHistoryOtOperations(snapshot, envelope.op).raw;
            submissions++;
            await vfs.applyHistoryOtDocumentUpdate({doc: id, v: version++}, witness);
        },
    };
    const {initSocketIOAPI, getAuthenticatedUserId} = GlobalStateManager;
    try {
        GlobalStateManager.initSocketIOAPI = () =>
            ({socket, api: {}, serverUrl: 'https://test.invalid', userId: 'test-user'});
        GlobalStateManager.getAuthenticatedUserId = () => 'test-user';
        vfs = await vscode.commands.executeCommand('remoteFileSystem.prefetch', uri);
        vfs.root = {_id: project, members: [], owner: {_id: 'test-user'},
            rootFolder: [{_id: 'root', docs: [doc], folders: [], fileRefs: []}]};
        vfs.ensureChangesUsers = vfs.ensureCommentThreads = async () => undefined;
        handlers.onProjectJoined(socket.projectSession);
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);
        assert.equal(document.getText(), 'one two three');
        function insert(text, atEnd = false) {
            const op = history
                ? [{textOperation: atEnd ? [snapshot.content.length, text] : [text, snapshot.content.length]}]
                : [{p: atEnd ? snapshot.content.length : 0, i: text}];
            snapshot = history ? ot.applyHistoryOtOperations(snapshot, op).raw
                : {content: applyTextOperations(snapshot.content, op)};
            handlers.onFileChanged({doc: doc._id, v: version++, op, meta: {source: 'other'}}, sender);
        }
        for (const text of ['R', 'S', 'T']) { insert(text); }
        const start = Date.now();
        while (document.getText() !== 'TSRone two three' && Date.now() - start < 5000) {
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        assert.equal(document.getText(), 'TSRone two three');
        assert.equal(document.isDirty, false);
        editor.selection = new vscode.Selection(0, 7, 0, 10);
        let target;
        if (vscode.cursor?.mcp?.registerServer) {
            const transport = packagedRequire('./out/core/agentTransport');
            const start = transport.startAgentTransport;
            try {
                transport.startAgentTransport = async (mcp, tools) => {
                    const registered = await start(mcp, tools);
                    target = tools;
                    return registered;
                };
                await vscode.commands.executeCommand('overleaf-workshop.shareWithAgent');
                assert.ok(target, 'Grok Build Agent tools were not registered');
            } finally {
                transport.startAgentTransport = start;
            }
        } else {
            target = new AgentEditor(document, editor.selection, vfs);
        }
        const read = target.read();
        assert.equal(read.text, 'two');
        await target.replace(read.revision, 'two', '中文');
        assert.equal(snapshot.content, 'TSRone 中文 three');
        assert.equal(document.getText(), snapshot.content);
        await vscode.commands.executeCommand('overleaf-workshop.stopAgentEditing');
        insert('!', true);
        await vfs.documentRemoteUpdateQueues.get(doc._id);
        assert.equal(document.getText(), 'TSRone 中文 three!');
        assert.equal(await document.save(), true);
        assert.equal(document.isDirty, false);
        assert.equal(submissions, 1);
        console.log('PACKAGED_COLLABORATION_OK', vscode.env.appName, project);
    } finally {
        vfs?.dispose();
        GlobalStateManager.initSocketIOAPI = initSocketIOAPI;
        GlobalStateManager.getAuthenticatedUserId = getAuthenticatedUserId;
    }
}

async function checkAgentTransport(packagedRequire) {
    const { startAgentTransport } = packagedRequire('./out/core/agentTransport');
    let config;
    let unregistered;
    let text = 'abc';
    const transport = await startAgentTransport({
        registerServer(value) { config = value; },
        unregisterServer(name) { unregistered = name; },
    }, {
        read() { return { revision: '1', text }; },
        async replace(revision, oldText, newText) {
            assert.equal(revision, '1');
            assert.equal(oldText, text);
            text = newText;
            return 'ok';
        },
    });
    const { command, args, env } = config.server;
    const child = spawn(command, args, {env: {...process.env, ...env}, stdio: ['pipe', 'pipe', 'inherit']});
    const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
    let id = 0;
    async function request(method, params) {
        child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: ++id, method, params}) + '\n');
        const line = await lines.next();
        assert.equal(line.done, false, 'Agent stdio exited before replying');
        const response = JSON.parse(line.value);
        assert.equal(response.id, id);
        assert.equal(response.error, undefined);
        return response.result;
    }
    const timeout = setTimeout(() => child.kill(), 10000);
    try {
        assert.ok((await request('initialize', {protocolVersion: '2025-06-18'})).capabilities.tools);
        child.stdin.write(JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'}) + '\n');
        assert.deepEqual((await request('tools/list')).tools.map(tool => tool.name), ['overleaf_read', 'overleaf_replace']);
        const read = await request('tools/call', {name: 'overleaf_read'});
        assert.equal(JSON.parse(read.content[0].text).text, 'abc');
        const replaced = await request('tools/call', {
            name: 'overleaf_replace', arguments: {revision: '1', oldText: 'abc', newText: '中文\nabc'},
        });
        assert.equal(replaced.content[0].text, 'ok');
        assert.equal(text, '中文\nabc');
    } finally {
        clearTimeout(timeout);
        transport.dispose();
        child.kill();
    }
    assert.equal(unregistered, config.name);
    if (process.platform !== 'win32') { assert.equal(fs.existsSync(path.dirname(args[1])), false); }
}

exports.run = async function () {
    const vscode = require('vscode');
    const extension = vscode.extensions.getExtension('iamhyc.overleaf-workshop');
    assert.ok(extension, 'Packaged extension was not discovered');
    const expectedRoot = fs.realpathSync(process.env.OVERLEAF_TEST_EXTENSION_PATH);
    assert.equal(fs.realpathSync(extension.extensionPath), expectedRoot);

    // This is unbundled TypeScript output: every production dependency must
    // resolve inside the package, not from a parent checkout or another IDE.
    const packagedRequire = createRequire(path.join(expectedRoot, 'package.json'));
    for (const name of Object.keys(extension.packageJSON.dependencies)) {
        const resolved = fs.realpathSync(packagedRequire.resolve(name));
        assert.ok(resolved.startsWith(expectedRoot + path.sep),
            `${name} resolved outside the packaged extension: ${resolved}`);
    }

    let timer;
    try {
        await Promise.race([
            extension.activate(),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('Activation timed out')), 20000);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
    assert.equal(extension.isActive, true);
    const [major, minor] = process.versions.node.split('.').map(Number);
    assert.ok(major > 22 || (major === 22 && minor >= 19), 'Node.js 22.19 or later is required');
    assert.ok(packagedRequire.cache[packagedRequire.resolve('undici')]?.loaded,
        `Missing HTTP client for Node.js ${process.versions.node}`);
    console.log('PACKAGED_HTTP_CLIENT_OK', vscode.env.appName, process.versions.node,
        packagedRequire('undici/package.json').version);
    const socketRequire = createRequire(packagedRequire.resolve('socket.io-client'));
    const ws = socketRequire.resolve('ws');
    assert.ok(fs.realpathSync(ws).startsWith(expectedRoot + path.sep), 'WebSocket transport missing from VSIX');
    assert.equal(socketRequire('ws/package.json').version, extension.packageJSON.overrides['socket.io-client'].ws);
    const commands = await vscode.commands.getCommands(true);
    assert.ok(commands.includes('overleaf-workshop.projectManager.addServer'));
    assert.ok(commands.includes('remoteFileSystem.prefetch'));
    assert.ok(commands.includes('overleaf-workshop.remoteFileSystem.reloadRemote'));
    assert.ok(commands.includes('overleaf-workshop.shareWithAgent'));
    assert.ok(commands.includes('overleaf-workshop.stopAgentEditing'));
    await checkAgentTransport(packagedRequire);
    console.log('PACKAGED_AGENT_STDIO_OK', vscode.env.appName, typeof vscode.cursor?.mcp?.registerServer);
    await checkCollaboration(vscode, packagedRequire, false);
    await checkCollaboration(vscode, packagedRequire, true);
    const spell = vscode.workspace.getConfiguration('cSpell');
    if (vscode.extensions.getExtension('streetsidesoftware.code-spell-checker')) {
        const schemes = spell.get('enabledSchemes');
        assert.equal(schemes['overleaf-workshop'], true);
        assert.equal(schemes.file, true);
        console.log('PACKAGED_CSPELL_OK', vscode.env.appName);
    } else {
        assert.equal(spell.inspect('enabledSchemes')?.globalValue, undefined);
    }
    for (const command of ['compile', 'viewPdf', 'refreshPdf', 'syncCode', 'syncPdf', 'syncCodeFromPdf']) {
        assert.ok(commands.includes(`overleaf-workshop.compileManager.${command}`), `${command} was not registered`);
    }
    assert.ok(extension.packageJSON.contributes.customEditors.some(editor =>
        editor.viewType === 'overleaf-workshop.pdfViewer'));
    const reload = extension.packageJSON.contributes.menus['editor/title'].find(
        item => item.command === 'overleaf-workshop.remoteFileSystem.reloadRemote');
    assert.equal(reload?.when, 'resourceScheme == overleaf-workshop && resourceExtname == .tex');
    await vscode.commands.executeCommand('overleaf-workshop.remoteFileSystem.reloadRemote',
        vscode.Uri.file(path.join(vscode.workspace.workspaceFolders[0].uri.fsPath, 'local.tex')));
    assert.equal(vscode.workspace.fs.isWritableFileSystem('overleaf-workshop'), true,
        'Overleaf file system provider was not registered');
    console.log(`PACKAGED_ACTIVATION_OK ${vscode.env.appName} ${extension.packageJSON.version}`);
};

if (require.main === module) {
    const [extensionPath, executablePath] = process.argv.slice(2);
    if (!extensionPath || !executablePath) {
        console.error('Usage: npm run test:packaged -- <extracted-extension-dir> <IDE-executable>');
        process.exit(1);
    }
    // Never reuse the user's profile, credentials, projects or other extensions.
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'overleaf-activation-'));
    const workspace = path.join(profile, 'workspace');
    fs.mkdirSync(workspace);
    console.log(`Isolated test profile: ${profile}`);
    require('@vscode/test-electron').runTests({
        vscodeExecutablePath: path.resolve(executablePath),
        extensionDevelopmentPath: path.resolve(extensionPath),
        extensionTestsPath: __filename,
        extensionTestsEnv: { OVERLEAF_TEST_EXTENSION_PATH: path.resolve(extensionPath) },
        launchArgs: [
            workspace,
            '--user-data-dir', path.join(profile, 'user'),
            '--extensions-dir', path.join(profile, 'extensions'),
        ],
    }).catch(error => {
        console.error(error);
        process.exitCode = 1;
    });
}
