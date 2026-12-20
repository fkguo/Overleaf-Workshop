import { strict as assert } from 'node:assert';
import { EventEmitter, once } from 'node:events';
import { createServer, IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import type WebSocket = require('ws');
import { BaseAPI } from '../api/base';
import { SocketIOAPI } from '../api/socketio';

// Use the same ws installation as the patched Socket.IO client. The local
// endpoint speaks Socket.IO 0.9 packets, independently of the client parser.
const ws = createRequire(require.resolve('socket.io-client'))('ws') as typeof WebSocket;
const project = {_id: 'test-project', rootFolder: []};
const identity = {csrfToken: 'test', cookies: 'session=test; route=old'};

function event(name: string, ...args: unknown[]) {
    return '5:::' + JSON.stringify({name, args});
}

function welcome(publicId: string) {
    return [
        '1::',
        event('connectionAccepted', null, publicId),
        event('joinProjectResponse', {publicId, project, permissionsLevel: 'owner', protocolVersion: 2}),
    ];
}

async function acknowledge(peer: WebSocket, method: string, ...response: unknown[]) {
    const [frame] = await once(peer, 'message');
    const match = /^5:(\d+)\+::(.+)$/.exec(frame.toString());
    assert.ok(match, `expected a Socket.IO request with ACK, got ${frame}`);
    const {name, args} = JSON.parse(match[2]);
    assert.equal(name, method);
    peer.send(`6:::${match[1]}+${JSON.stringify([null, ...response])}`);
    return args;
}

describe('Overleaf realtime transport on loopback', function () {
    this.timeout(6000);
    let origin: string;
    let client: SocketIOAPI;
    let server: ReturnType<typeof createServer>;
    let sockets: WebSocket.Server;
    let handshakes: IncomingMessage[];
    let polls: IncomingMessage[];
    let rejectUpgrade: boolean;

    beforeEach(async () => {
        rejectUpgrade = false;
        handshakes = [];
        polls = [];
        sockets = new ws.WebSocketServer({noServer: true});
        server = createServer((req, res) => {
            const path = new URL(req.url!, origin).pathname;
            if (path === '/socket.io/1/') {
                handshakes.push(req);
                const sid = 'sid' + handshakes.length;
                res.setHeader('Set-Cookie', [`route=${sid}; Path=/`, 'affinity=abc:123=; HttpOnly']);
                res.end(`${sid}:10:15:websocket,xhr-polling`);
            } else if (path.startsWith('/socket.io/1/xhr-polling/')) {
                if (req.method === 'POST') { res.end('1'); return; }
                polls.push(req);
                if (polls.length === 1) {
                    res.end(welcome('polling').map(packet => `\ufffd${packet.length}\ufffd${packet}`).join(''));
                }
                // Keep the next long poll pending until the client disconnects.
            } else {
                res.writeHead(404).end();
            }
        });
        server.on('upgrade', (req, stream, head) => {
            if (rejectUpgrade) {
                stream.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
                return;
            }
            sockets.handleUpgrade(req, stream, head, ws => sockets.emit('connection', ws, req));
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        origin = `http://127.0.0.1:${address.port}`;
        client = new SocketIOAPI(origin, new BaseAPI(origin), identity, project._id);
    });

    afterEach(() => {
        client.dispose();
        for (const peer of sockets.clients) { peer.terminate(); }
        sockets.close();
        server.close();
        server.closeAllConnections();
    });

    async function join(sid: string) {
        const [peer, request] = await once(sockets, 'connection') as [WebSocket, IncomingMessage];
        const url = new URL(request.url!, origin);
        assert.equal(url.pathname, '/socket.io/1/websocket/' + sid);
        assert.equal(request.headers.origin, origin);
        assert.equal(request.headers.cookie, `session=test; route=${sid}; affinity=abc:123=`);
        const handshake = handshakes.at(-1)!;
        assert.equal(handshake.headers.cookie, identity.cookies);
        for (const req of [handshake, request]) {
            const params = new URL(req.url!, origin).searchParams;
            assert.equal(params.get('projectId'), project._id);
            assert.equal(params.get('esh'), '1');
            assert.equal(params.get('ssp'), '1');
        }
        for (const packet of welcome(sid)) { peer.send(packet); }
        assert.deepEqual(await client.joinProject(project._id), project);
        assert.equal(client.projectSession?.publicId, sid);
        return peer;
    }

    it('preserves heartbeats, document ACKs and collaborator updates across a reconnect', async () => {
        const events = new EventEmitter();
        client.updateEventHandlers({
            onDisconnected: () => events.emit('disconnected'),
            onFileChanged: (update, sender) => events.emit('update', update, sender),
        });
        const peer = await join('sid1');
        const sender = client.projectSession!;
        const pong = once(peer, 'pong');
        peer.ping();
        await pong;
        peer.send('2::');
        assert.equal((await once(peer, 'message'))[0].toString(), '2::');
        peer.send(event('serverPing', 1, 2, 3, 4));
        assert.equal((await once(peer, 'message'))[0].toString(),
            event('clientPong', 1, 2, 3, 4, 'websocket', 'sid1'));

        const plain = client.joinDoc('doc');
        assert.deepEqual(await acknowledge(peer, 'joinDoc', ['hello'], 1, [], {}, 'sharejs-text-ot'),
            ['doc', {encodeRanges: true, supportsHistoryOT: true}]);
        assert.equal((await plain).otType, 'sharejs-text-ot');
        const edit = {doc: 'doc', v: 1, op: [{p: 5, i: '中文'}]};
        const saved = client.applyOtUpdate('doc', edit, sender);
        assert.deepEqual(await acknowledge(peer, 'applyOtUpdate'), ['doc', edit]);
        await saved;

        const disconnected = once(events, 'disconnected');
        peer.terminate();
        await disconnected;
        assert.ok(client.needsReinit);
        client.init();
        const next = await join('sid2');
        assert.notEqual(client.generation, sender.generation);
        const history = client.joinDoc('history');
        await acknowledge(next, 'joinDoc', {content: '中文'}, 2, [], {}, 'history-ot');
        assert.equal((await history).otType, 'history-ot');
        const remote = {doc: 'history', v: 2, op: [{textOperation: [2, '!']}]};
        next.send(event('otUpdateApplied', remote));
        assert.deepEqual(await once(events, 'update'), [remote, {publicId: 'sid2', generation: client.generation}]);
    });

    it('discards a 502 session, polls once with a fresh handshake, then restores WebSocket', async () => {
        rejectUpgrade = true;
        const manager = (client as any).socket.socket;
        await assert.rejects(client.waitUntilConnected(2000), {code: 'disconnected'});
        assert.ok(client.needsReinit);
        assert.equal(manager.connectTimeoutTimer, undefined);
        rejectUpgrade = false;
        client.init();
        assert.deepEqual(await client.joinProject(project._id), project);
        assert.equal(client.projectSession?.publicId, 'polling');
        assert.equal(polls[0].headers.origin, origin);
        assert.equal(polls[0].headers.cookie, 'session=test; route=sid2; affinity=abc:123=');
        client.init();
        await join('sid3');
        assert.equal(handshakes.length, 3);
        assert.ok(polls.every(req => new URL(req.url!, origin).pathname === '/socket.io/1/xhr-polling/sid2'));
    });
});
