import { strict as assert } from 'assert';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { BaseAPI } from '../api/base';

type Connect = (url: string, options: any) => any;

describe('BaseAPI realtime transport configuration', () => {
    const socketIOClient = require('socket.io-client') as {
        connect: Connect;
        util: {request: () => any};
    };
    const originalConnect = socketIOClient.connect;
    const originalRequest = socketIOClient.util.request;
    const identity = {csrfToken: 'csrf', cookies: 'session=cookie'};

    afterEach(() => {
        socketIOClient.connect = originalConnect;
        socketIOClient.util.request = originalRequest;
    });

    it('passes the v2 project query through socket options', () => {
        let capturedUrl: string | undefined;
        let capturedOptions: any;
        const transport = {connected: false};
        socketIOClient.connect = (url, options) => {
            capturedUrl = url;
            capturedOptions = options;
            return transport;
        };

        const api = new BaseAPI('https://www.overleaf.com/');
        const result = api._initSocketV0(identity, '?projectId=project-id&t=123');

        assert.strictEqual(result, transport);
        assert.equal(capturedUrl, 'https://www.overleaf.com');
        assert.equal(capturedOptions.query, 'projectId=project-id&t=123');
        assert.equal(capturedOptions.extraHeaders.Origin, 'https://www.overleaf.com');
        assert.equal(capturedOptions.extraHeaders.Cookie, identity.cookies);
        assert.equal(capturedOptions.reconnect, false);
        assert.equal(capturedOptions['auto connect'], false);
    });

    it('keeps the legacy self-host fallback queryless', () => {
        let capturedOptions: any;
        socketIOClient.connect = (_url, options) => {
            capturedOptions = options;
            return {connected: false};
        };

        const api = new BaseAPI('https://latex.example.test/');
        assert.doesNotThrow(() => api._initSocketV0(identity));
        assert.equal(capturedOptions.query, '');
    });

    it('does not forward the session to another origin on an HTTP redirect', async () => {
        const requests: string[] = [];
        const target = createServer((_req, res) => {
            requests.push('redirect target');
            res.writeHead(403).end('unexpected redirect');
        });
        const gateway = createServer((_req, res) => {
            requests.push('handshake');
            res.writeHead(302, {location: address(target)}).end('redirect blocked');
        });
        function address(server: ReturnType<typeof createServer>) {
            const addr = server.address();
            assert.ok(addr && typeof addr === 'object');
            return `http://127.0.0.1:${addr.port}`;
        }
        try {
            for (const server of [target, gateway]) {
                server.listen(0, '127.0.0.1');
                await once(server, 'listening');
            }
            const socket = new BaseAPI(address(gateway))._initSocketV0(identity, 'projectId=test');
            const error = new Promise(resolve => socket.on('error', resolve));
            socket.socket.connect();
            assert.equal(await error, 'redirect blocked');
            assert.deepEqual(requests, ['handshake']);
        } finally {
            gateway.close();
            target.close();
        }
    });

    it('puts projectId on the real 0.9 handshake and exposes a 502 as an error', async () => {
        let handshakeUrl = '';
        const handshakeHeaders: Record<string, string> = {};
        class FakeXHR {
            readyState = 0;
            status = 0;
            responseText = '';
            onreadystatechange?: () => void;

            open(_method: string, url: string) {
                handshakeUrl = url;
            }

            setDisableHeaderCheck() {}
            setRequestHeader(key: string, value: string) {
                handshakeHeaders[key] = value;
            }
            getAllResponseHeaders() { return ''; }

            send() {
                this.readyState = 4;
                this.status = 502;
                this.responseText = 'Bad Gateway';
                setImmediate(() => this.onreadystatechange?.());
            }
        }
        socketIOClient.util.request = () => new FakeXHR();

        const api = new BaseAPI('https://www.overleaf.com/');
        const socket = api._initSocketV0(identity, 'projectId=0123456789abcdef01234567');
        const error = new Promise<unknown>(resolve => socket.on('error', resolve));

        assert.equal(handshakeUrl, '');
        socket.socket.connect();
        assert.equal(await error, 'Bad Gateway');

        const parsed = new URL(handshakeUrl);
        assert.equal(parsed.searchParams.get('projectId'), '0123456789abcdef01234567');
        assert.ok(parsed.searchParams.has('t'));
        assert.equal(handshakeHeaders.Origin, 'https://www.overleaf.com');
        assert.equal(handshakeHeaders.Cookie, identity.cookies);
        assert.equal(socket.socket.options.reconnect, false);
    });
});
