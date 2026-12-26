// Run against an extracted VSIX, not the source checkout, so development
// dependencies cannot hide missing files in the distributed extension.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

// Run only in the isolated extension test window. The picker has one result.
async function acceptFixturePick(vscode, pending) {
    let timeout;
    const accept = setInterval(() => {
        void vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
    }, 250);
    try {
        return await Promise.race([pending, new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error('Overleaf picker timed out')), 5000);
        })]);
    } finally {
        clearInterval(accept);
        clearTimeout(timeout);
    }
}

// Only the server is simulated. Use the packaged provider, real host text
// model, file change delivery, WorkspaceEdit, save and OT reconciliation.
async function checkCollaboration(vscode, packagedRequire, history, bridge, firstSave) {
    const { GlobalStateManager } = packagedRequire('./out/utils/globalStateManager');
    const { AgentEditor } = packagedRequire('./out/core/agentEditing');
    const ot = packagedRequire('./out/core/historyOt');
    const {applyTextOperations} = packagedRequire('./out/core/documentUpdate');
    const project = (history ? 'history' : 'sharejs') + (firstSave ? '-' + firstSave : '');
    const uri = vscode.Uri.from({
        scheme: 'overleaf-workshop', authority: 'test.invalid',
        path: '/Example-' + project + '/test.txt', query: 'user=test-user&project=' + project,
    });
    const doc = {_id: 'test-doc', name: 'test.txt', _type: 'doc'};
    const sender = {publicId: 'test-sender', generation: 1};
    const paste = firstSave === 'paste';
    let snapshot = {content: paste ? '  中文\ntarget\nlast' : 'one two three'};
    let version = 1;
    let submissions = 0;
    let handlers;
    let vfs;
    let client;
    const socket = {
        generation: 1, isConnected: true, dispose() {},
        projectSession: {...sender, permissionsLevel: 'owner', protocolVersion: 2},
        waitUntilConnected: async () => socket.generation,
        updateEventHandlers(value) { handlers = value; },
        joinDoc: async () => history
            ? {otType: 'history-ot', snapshot, version, updates: [], ranges: {}}
            : {otType: 'sharejs-text-ot', docLines: snapshot.content.split('\n'), version, updates: [], ranges: {}},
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
        // A host may stat a previous fixture's tab after its VFS is gone.
        // Never let another project replace this socket's event handlers.
        GlobalStateManager.initSocketIOAPI = (_context, server, id) =>
            server === uri.authority && id === project
                ? {socket, api: {}, serverUrl: 'https://test.invalid', userId: 'test-user'}
                : undefined;
        GlobalStateManager.getAuthenticatedUserId = () => 'test-user';
        vfs = await vscode.commands.executeCommand('remoteFileSystem.prefetch', uri);
        vfs.root = {_id: project, members: [], settings: {learnedWords: []}, spellCheckLanguage: '', owner: {_id: 'test-user'},
            rootFolder: [{_id: 'root', docs: [doc], folders: [], fileRefs: []}]};
        vfs.ensureChangesUsers = vfs.ensureCommentThreads = async () => undefined;
        handlers.onProjectJoined(socket.projectSession);
        if (firstSave) {
            // The host can stat a cold document before readFile has joined it.
            // No collaborator changes it between open and the first save.
            const join = socket.joinDoc;
            socket.joinDoc = async () => {
                await new Promise(resolve => setTimeout(resolve, 100));
                return join();
            };
            const document = await vscode.workspace.openTextDocument(uri);
            const editor = await vscode.window.showTextDocument(document);
            if (paste) {
                // Exercise the real text model without changing the system clipboard.
                const {copyLineAsText} = packagedRequire('./out/extension');
                let text;
                editor.selection = new vscode.Selection(0, 2, 0, 2);
                await copyLineAsText(editor, {writeText(value) { text = value; }});
                assert.equal(text, '  中文');
                editor.selection = new vscode.Selection(1, 3, 1, 3);
                await vscode.commands.executeCommand('paste', {text, pasteOnNewLine: false, multicursorText: null, mode: null});
                assert.equal(document.getText(), '  中文\ntar  中文get\nlast');
            } else {
                assert.equal(document.getText(), 'one two three');
                assert.ok(await editor.edit(edit => edit.insert(document.positionAt(3), ' 初')));
            }
            if (firstSave === 'after-ack') {
                const until = Date.now() + 5000;
                while ((!submissions || vfs.documentWrites.size) && Date.now() < until) {
                    await new Promise(resolve => setTimeout(resolve, 20));
                }
                assert.equal(submissions, 1);
            }
            assert.equal(await document.save(), true, 'first save on cold open: ' + project);
            assert.equal(document.isDirty, false);
            assert.equal(snapshot.content, paste ? '  中文\ntar  中文get\nlast' : 'one 初 two three');
            assert.equal(snapshot.content, document.getText());
            assert.equal(submissions, 1);
            const tab = vscode.window.tabGroups.all.flatMap(group => group.tabs)
                .find(tab => tab.input?.uri?.toString() === uri.toString());
            assert.ok(tab);
            assert.ok(await vscode.window.tabGroups.close(tab));
            console.log('PACKAGED_FIRST_SAVE_OK', vscode.env.appName, project);
            return;
        }
        if (!history) {
            const folder = vfs.root.rootFolder[0];
            const bib = {_type:'doc', _id:'bib', name:'papers.bib',
                remoteCache: '@article{Guo:2025-test, author="Jane Doe", title={Nested {QCD}}, year=2025}\n@misc{used,}'};
            folder.folders.push({_id:'refs', name:'refs', _type:'folder', folders:[], fileRefs:[], docs:[bib]});
            const lines = ['\\cite{ }', '\\citep[see][p. 2]{used, doe}', '\\cite{Guo:20-old}'];
            const cite = {_type:'doc', _id:'cite', name:'cite.tex', remoteCache:lines.join('\n')};
            folder.docs.push(cite);
            vfs.root.rootDoc_id = cite._id;
            const input = await vscode.workspace.openTextDocument(vfs.pathToUri(cite.name));
            const complete = async (line, extra = 0) => {
                const at = new vscode.Position(line, lines[line].indexOf('}', lines[line].indexOf('{')) - extra);
                const list = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', input.uri, at);
                return list.items.filter(i => i.kind === vscode.CompletionItemKind.Reference);
            };
            assert.deepEqual((await complete(0)).map(i => i.insertText).sort(), ['Guo:2025-test', 'used']);
            const [hit] = await complete(1);
            assert.equal(hit.insertText, 'Guo:2025-test');
            assert.match(hit.detail, /Jane Doe.*2025/);
            assert.equal(hit.label.description, 'Nested QCD');
            assert.equal(input.getText(hit.range.replacing ?? hit.range), 'doe');
            const [middle] = await complete(2, 4);
            assert.equal(input.getText(middle.range.replacing ?? middle.range), 'Guo:20-old');
            bib.remoteCache = '@article{NewKey, title={Replacement}}';
            assert.deepEqual((await complete(0)).map(i => i.insertText), ['NewKey']);
            // An open text model must win over a different, cached server snapshot.
            const openBib = await vscode.workspace.openTextDocument(vfs.pathToUri('refs', bib.name));
            assert.match(openBib.getText(), /NewKey/);
            bib.remoteCache = '@article{stale,}';
            assert.deepEqual((await complete(0)).map(i => i.insertText), ['NewKey']);
            console.log('PACKAGED_CITATIONS_OK', vscode.env.appName);
            const chapter = {_type:'doc', _id:'chapter', name:'math.tex',
                remoteCache: '\\begin{align}\n A &= B \\label{eq:a-b.1}\\\\\n T &= VGT \\label{kernel}\n\\end{align}'};
            const chapterText = chapter.remoteCache;
            delete chapter.remoteCache;
            const openFile = vfs.openFile.bind(vfs);
            let chapterReads = 0;
            vfs.openFile = async (resource, purpose) => {
                if (resource.path.endsWith('/refs/math.tex')) {
                    if (!chapter.remoteCache) { assert.equal(purpose, 'index'); }
                    chapterReads++;
                    chapter.remoteCache ??= chapterText;
                    return new TextEncoder().encode(chapter.remoteCache);
                }
                return openFile(resource, purpose);
            };
            folder.folders[0].docs.push(chapter);
            folder.docs.push({_type:'doc', _id:'unread', name:'extra.tex'});
            let requests = 0;
            vfs.metadata = async () => {
                requests++;
                return {
                    chapter: {labels:['old-key'], packages:{}},
                    unread: {labels:['tab:other', 'plot'], packages:{}},
                };
            };
            const refs = [
                '\\eqref{}', 'Fig.~\\ref{ }', '\\ref{eq:a-wrong}', '\\Cref{plot, VGT}',
                '\\section{Data}\\label{sec:data}',
                '\\begin{figure}\\caption{Line shapes}\\label{plot}\\end{figure}',
                '\\input{refs/math}',
            ];
            folder.docs.push({_type:'doc', _id:'refs-main', name:'refs.tex', remoteCache:refs.join('\n')});
            const main = await vscode.workspace.openTextDocument(vfs.pathToUri('refs.tex'));
            const suggestions = async (line, extra = 0) => {
                const position = new vscode.Position(line, refs[line].indexOf('}') - extra);
                const result = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', main.uri, position);
                return result.items.filter(item => item.kind === vscode.CompletionItemKind.Reference)
                    .sort((a, b) => a.sortText.localeCompare(b.sortText));
            };
            const eqs = await suggestions(0);
            assert.deepEqual(eqs.slice(0, 2).map(item => item.insertText), ['eq:a-b.1', 'kernel']);
            assert.deepEqual(eqs.map(item => item.insertText).sort(), ['eq:a-b.1','kernel','plot','sec:data','tab:other']);
            assert.equal(eqs[1].detail, 'refs/math.tex:3');
            assert.match(eqs[1].documentation.value, /T &= VGT/);
            const [fig] = await suggestions(1);
            assert.equal(fig.insertText, 'plot');
            assert.equal(fig.label.description, 'Line shapes');
            const [middleRef] = await suggestions(2, 6);
            assert.equal(middleRef.insertText, 'eq:a-b.1');
            assert.equal(main.getText(middleRef.range.replacing ?? middleRef.range), 'eq:a-wrong');
            assert.deepEqual((await suggestions(3)).map(i => i.insertText), ['kernel']);
            assert.equal(requests, 1);
            assert.equal(chapterReads, 1);
            chapter.remoteCache = '\\begin{equation} E=mc^2 \\label{energy}\\end{equation}';
            const refreshed = await suggestions(0);
            assert.equal(refreshed[0].insertText, 'energy');
            assert.ok(!refreshed.some(i => ['kernel', 'eq:a-b.1', 'old-key'].includes(i.insertText)));
            const openMath = await vscode.workspace.openTextDocument(vfs.pathToUri('refs', chapter.name));
            assert.match(openMath.getText(), /energy/);
            chapter.remoteCache = '\\label{stale-server-label}';
            const live = await suggestions(0);
            assert.equal(live[0].insertText, 'energy');
            assert.ok(!live.some(i => i.insertText === 'stale-server-label'));
            vfs.openFile = openFile;
            // Test accepting a command snippet also requests the label menu.
            folder.docs = folder.docs.filter(item => item._id !== 'unread');
            const commands = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider',
                main.uri, new vscode.Position(0, 5));
            for (const name of ['\\ref{}', '\\eqref{}']) {
                const snippet = commands.items.find(item => item.label === name);
                assert.equal(snippet?.command?.command, 'editor.action.triggerSuggest', name);
            }
            console.log('PACKAGED_REFERENCES_OK', vscode.env.appName);
        }
        if (history && bridge.server) {
            // The second fixture has never been opened or shared. Reuse the
            // already-discovered server just as a new chat in this window can.
            const {AgentFileAccess} = packagedRequire('./out/core/agentEditing');
            const proto = AgentFileAccess.prototype;
            const {workspaceRoot, confirm} = proto;
            const coldClient = await connectAgent(bridge.server);
            try {
                assert.ok(!vscode.workspace.textDocuments.some(d => d.uri.toString() === uri.toString()));
                proto.workspaceRoot = () => uri.with({path: '/Example-' + project});
                proto.confirm = async () => true;
                // Exercise the native Quick Pick with the fixture's only document.
                const named = await acceptFixturePick(vscode, coldClient.request('tools/call', {
                    name: 'overleaf_read', arguments: {pick: true},
                }));
                assert.ok(!named.isError, named.content[0].text);
                assert.equal(JSON.parse(named.content[0].text).text, snapshot.content);
                assert.ok(vscode.window.visibleTextEditors.some(e => e.document.uri.toString() === uri.toString()));
                console.log('PACKAGED_AGENT_OPEN_OK', vscode.env.appName, project);
                assert.equal(await acceptFixturePick(vscode,
                    vscode.commands.executeCommand('overleaf-workshop.pickAgentFile')), 'chat-requested');
                console.log('PACKAGED_AGENT_PICKER_OK', vscode.env.appName, project);
            } finally {
                Object.assign(proto, {workspaceRoot, confirm});
                coldClient.close();
            }
        }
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
        // The picker can transfer focus to Agent chat asynchronously. A real
        // right-click share starts in the source editor after OT settles.
        const readyBy = Date.now() + 5000;
        while (!vfs.agentEditBasis(document) && Date.now() < readyBy) {
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        assert.ok(vfs.agentEditBasis(document), 'remote refresh did not establish an editable revision');
        if (vscode.window.activeTextEditor !== editor) {
            console.log('Restoring source focus after chat attachment', project);
            await vscode.window.showTextDocument(document, {preserveFocus: false});
        }
        assert.ok(vscode.window.activeTextEditor === editor, 'fixture editor must have focus before sharing');
        editor.selection = new vscode.Selection(0, 7, 0, 10);
        let target;
        if (vscode.cursor?.mcp?.registerServer) {
            assert.equal(await vscode.commands.executeCommand('overleaf-workshop.shareWithAgent'), 'chat-requested');
            assert.ok(bridge.server, 'Grok Build Agent tools were not registered');
            // Check native discovery before the independent stdio test client
            // can request the tool list itself. Some offline hosts lack MCP.
            if (!history && process.env.OVERLEAF_TEST_NATIVE_MCP === '1') {
                const deadline = Date.now() + 60000;
                while (!bridge.discovered && Date.now() < deadline) {
                    await new Promise(resolve => setTimeout(resolve, 100));
                }
                assert.ok(bridge.discovered, 'Grok Build did not request Overleaf tools');
                console.log('PACKAGED_NATIVE_MCP_DISCOVERY_OK', vscode.env.appName);
            }
            client = await connectAgent(bridge.server);
            target = {
                async read(file) {
                    const result = await client.request('tools/call', {name: 'overleaf_read', arguments: {file}});
                    if (result.isError) { throw new Error(result.content[0].text); }
                    return JSON.parse(result.content[0].text);
                },
                async replace(revision, oldText, newText) {
                    const result = await client.request('tools/call', {
                        name: 'overleaf_replace', arguments: {revision, oldText, newText},
                    });
                    assert.ok(!result.isError, result.content[0].text);
                    assert.match(result.content[0].text, /confirmed by Overleaf/);
                },
            };
        } else {
            target = new AgentEditor(document, editor.selection, vfs);
        }
        if (client) {
            const blocked = await client.request('tools/call', {name: 'overleaf_read', arguments: {pick: true}});
            assert.ok(blocked.isError);
            assert.match(blocked.content[0].text, /right-click share/);
            await assert.rejects(target.read('other.tex'), /right-click share/);
            assert.equal((await target.read('test.txt')).scope, 'selection');
        }
        const read = await target.read();
        assert.equal(read.text, 'two');
        await target.replace(read.revision, 'two', '中文');
        assert.equal(snapshot.content, 'TSRone 中文 three');
        assert.equal(document.getText(), snapshot.content);
        if (vscode.cursor?.mcp?.registerServer) {
            const active = await vscode.window.showTextDocument(document);
            active.selection = new vscode.Selection(0, 0, 0, 0);
            assert.equal(await vscode.commands.executeCommand('overleaf-workshop.shareWithAgent'), 'chat-requested');
            const file = await target.read();
            assert.equal(file.scope, 'file');
            assert.equal(file.text, document.getText());
            await target.replace(file.revision, 'three', 'three edited');
            assert.equal(document.getText(), 'TSRone 中文 three edited');
            assert.equal(snapshot.content, document.getText());
            console.log('PACKAGED_CHAT_COMMANDS_OK', vscode.env.appName, project);
        }
        await vscode.commands.executeCommand('overleaf-workshop.stopAgentEditing');
        if (client) {
            await assert.rejects(target.read(), /No Overleaf text/);
            console.log('PACKAGED_MCP_EDITOR_OK', vscode.env.appName, project);
        }
        insert('!', true);
        await vfs.documentRemoteUpdateQueues.get(doc._id);
        assert.equal(document.getText(), client ? 'TSRone 中文 three edited!' : 'TSRone 中文 three!');
        assert.equal(await document.save(), true);
        assert.equal(document.isDirty, false);
        assert.equal(submissions, client ? 2 : 1);
        if (!history) {
            // A collaborator can send the next revision as soon as our
            // operation commits, before our local save promise has settled.
            const initial = snapshot.content;
            const sent = submissions;
            const normalApply = socket.applyOtUpdate;
            socket.applyOtUpdate = async (...args) => {
                await normalApply(...args);
                insert('remote ');
                await vfs.documentRemoteUpdateQueues.get(doc._id);
                socket.applyOtUpdate = normalApply;
            };
            assert.ok(await editor.edit(edit => edit.insert(document.positionAt(initial.length), ' local')));
            const until = Date.now() + 10000;
            while ((submissions === sent || vfs.documentWrites.size) && Date.now() < until) {
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            assert.ok(await editor.edit(edit => edit.insert(document.positionAt(document.getText().length), ' more')));
            const saved = await document.save();
            assert.equal(saved, true, 'save after a collaborator edit immediately following ACK');
            assert.equal(document.getText(), 'remote ' + initial + ' local more');
            assert.equal(snapshot.content, document.getText());
            assert.equal(submissions, sent + 2);
            assert.equal(document.isDirty, false);
            console.log('PACKAGED_CONCURRENT_SAVE_OK', vscode.env.appName);
            const { SocketRequestError } = packagedRequire('./out/api/socketRequest');
            const apply = socket.applyOtUpdate;
            const append = text => editor.edit(edit => edit.insert(document.positionAt(document.getText().length), text));
            // Simulate the transport reconnect while keeping the actual host
            // model, change events, provider stat checks and save participants.
            vfs.forceFreshConnection = () => {
                vfs.invalidateDocumentSessions(vfs.root);
                socket.generation++;
                vfs.publicId = 'reconnected-' + socket.generation;
                socket.projectSession = {...socket.projectSession, generation: socket.generation, publicId: vfs.publicId};
            };
            for (const reload of [false, true]) {
                const before = submissions;
                const expected = snapshot.content + ' α';
                socket.applyOtUpdate = async (id, update) => {
                    assert.equal(id, doc._id);
                    assert.equal(update.v, version);
                    snapshot = {content: applyTextOperations(snapshot.content, update.op)};
                    submissions++;
                    version++;
                    throw new SocketRequestError('timeout', 'simulated lost confirmation', true);
                };
                assert.ok(await append(' α'));
                const deadline = Date.now() + 10000;
                while ((submissions === before || vfs.documentWrites.size) && Date.now() < deadline) {
                    await new Promise(resolve => setTimeout(resolve, 20));
                }
                assert.equal(snapshot.content, expected);
                assert.equal(vfs.pendingDocumentUpdates.size, 1);
                socket.applyOtUpdate = apply;
                if (reload) {
                    await vfs.reloadRemoteDocument(document);
                    assert.equal(vfs.pendingDocumentUpdates.size, 0);
                }
                assert.equal(submissions, before + 1);
                assert.ok(await append(' β'));
                assert.equal(await document.save(), true);
                assert.equal(document.isDirty, false);
                assert.equal(snapshot.content, expected + ' β');
                assert.equal(document.getText(), snapshot.content);
                assert.equal(submissions, before + 2);
                assert.equal(vfs.pendingDocumentUpdates.size, 0);
                console.log('PACKAGED_RECONNECT_OK', vscode.env.appName, {reload});
            }
        }
        if (client) {
            // Supply the fixture project and simulate the modal button only.
            // Requests still traverse stdio, the registered tools and the live editor.
            const { AgentFileAccess } = packagedRequire('./out/core/agentEditing');
            const proto = AgentFileAccess.prototype;
            const {workspaceRoot, confirm} = proto;
            let prompts = 0;
            proto.workspaceRoot = () => uri.with({path: '/Example-' + project});
            proto.confirm = async (resource, file) => {
                assert.equal(resource.toString(), uri.toString());
                assert.equal(file, 'test.txt');
                return ++prompts > 1;
            };
            try {
                await assert.rejects(target.read('test.txt'), /denied/);
                const named = await target.read('test.txt');
                assert.equal(named.scope, 'file');
                assert.equal(named.text, snapshot.content);
                const expected = named.text.replace('中文', '改写');
                await target.replace(named.revision, '中文', '改写');
                assert.equal(snapshot.content, expected);
                assert.equal((await target.read('test.txt')).text, expected);
                assert.equal(prompts, 2);
                assert.equal(await document.save(), true);
                await vscode.commands.executeCommand('overleaf-workshop.stopAgentEditing');
                await target.read('test.txt');
                assert.equal(prompts, 3);
                const tab = vscode.window.tabGroups.all.flatMap(group => group.tabs)
                    .find(tab => tab.input?.uri?.toString() === uri.toString());
                assert.ok(tab);
                assert.ok(await vscode.window.tabGroups.close(tab));
                proto.confirm = async () => false;
                await assert.rejects(target.read('test.txt'), /denied/);
                await vscode.commands.executeCommand('overleaf-workshop.stopAgentEditing');
                console.log('PACKAGED_AGENT_FILE_OK', vscode.env.appName, project);
            } finally {
                Object.assign(proto, {workspaceRoot, confirm});
            }
        }
        console.log('PACKAGED_COLLABORATION_OK', vscode.env.appName, project);
    } finally {
        client?.close();
        vfs?.dispose();
        GlobalStateManager.initSocketIOAPI = initSocketIOAPI;
        GlobalStateManager.getAuthenticatedUserId = getAuthenticatedUserId;
    }
}

async function connectAgent(server) {
    const { command, args, env } = server;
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
        const hello = await request('initialize', {protocolVersion: '2025-06-18'});
        assert.ok(hello.capabilities.tools);
        assert.match(hello.instructions, /overleaf_read and overleaf_replace/);
        child.stdin.write(JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'}) + '\n');
        const {tools} = await request('tools/list');
        assert.deepEqual(tools.map(tool => tool.name), ['overleaf_read', 'overleaf_replace']);
        assert.equal(tools[0].inputSchema.properties.file.type, 'string');
        assert.equal(tools[0].inputSchema.properties.pick.type, 'boolean');
        return {request, close() { clearTimeout(timeout); child.kill(); }};
    } catch (error) {
        clearTimeout(timeout);
        child.kill();
        throw error;
    }
}

async function checkAgentTransport(packagedRequire) {
    const { startAgentTransport } = packagedRequire('./out/core/agentTransport');
    let config;
    let unregistered;
    let text = 'abc';
    const states = [];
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
    }, ready => states.push(ready));
    assert.deepEqual(states, []);
    const {request, close} = await connectAgent(config.server);
    try {
        assert.deepEqual(states, [true]);
        const read = await request('tools/call', {name: 'overleaf_read'});
        assert.equal(JSON.parse(read.content[0].text).text, 'abc');
        const replaced = await request('tools/call', {
            name: 'overleaf_replace', arguments: {revision: '1', oldText: 'abc', newText: '中文\nabc'},
        });
        assert.equal(replaced.content[0].text, 'ok');
        assert.equal(text, '中文\nabc');
    } finally {
        close();
        transport.dispose();
    }
    assert.equal(unregistered, config.name);
    if (process.platform !== 'win32') { assert.equal(fs.existsSync(path.dirname(config.server.args[1])), false); }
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
    assert.ok(commands.includes('overleaf-workshop.copyLineAsText'));
    assert.ok(commands.includes('overleaf-workshop.shareWithAgent'));
    assert.ok(commands.includes('overleaf-workshop.stopAgentEditing'));
    await checkAgentTransport(packagedRequire);
    console.log('PACKAGED_AGENT_STDIO_OK', vscode.env.appName, typeof vscode.cursor?.mcp?.registerServer);
    // Capture the actual stdio launch config without replacing the editor tools.
    const transport = packagedRequire('./out/core/agentTransport');
    const original = transport.startAgentTransport;
    const bridge = {};
    transport.startAgentTransport = (mcp, tools, onDiscovery) => original({
        registerServer(config) {
            assert.ok(!bridge.server, 're-registered tools between shares');
            bridge.server = config.server;
            return mcp.registerServer(config);
        },
        unregisterServer: name => mcp.unregisterServer(name),
    }, tools, ready => {
        bridge.discovered = ready;
        onDiscovery(ready);
    });
    try {
        for (const history of [false, true]) {
            for (const timing of ['immediate', 'after-ack', 'paste']) {
                await checkCollaboration(vscode, packagedRequire, history, bridge, timing);
            }
        }
        await checkCollaboration(vscode, packagedRequire, false, bridge);
        await checkCollaboration(vscode, packagedRequire, true, bridge);
    } finally {
        transport.startAgentTransport = original;
    }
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
