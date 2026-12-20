import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { createServer, IncomingHttpHeaders } from 'node:http';
import { BaseAPI } from '../api/base';

interface Request {
    url: URL;
    headers: IncomingHttpHeaders;
    body: Buffer;
}

// Check the HTTP bytes at the receiving end, including multipart boundaries.
// A mocked fetch call cannot tell whether the client encoded a form correctly.
describe('BaseAPI over HTTP', () => {
    const identity = {cookies: 'session=one', csrfToken: 'token'};
    const bytes = Buffer.from([0x50, 0x4b, 0x00, 0xff, 0x0d, 0x0a, 0x01]);
    const requests: Request[] = [];
    let api: BaseAPI;
    const server = createServer(async (req, res) => {
        const url = new URL(req.url!, 'http://localhost/');
        const chunks: Buffer[] = [];
        for await (const chunk of req) { chunks.push(chunk); }
        requests.push({url, headers: req.headers, body: Buffer.concat(chunks)});
        switch (url.pathname) {
            case '/project':
                return res.end('<meta name="ol-user_id" content="m"><meta name="ol-csrfToken" content="token">');
            case '/socket.io/socket.io.js':
                res.setHeader('Set-Cookie', ['route=two; Path=/; HttpOnly', 'extra=three; Path=/']);
                return res.end();
            case '/project/p/doc':
                return res.end(JSON.stringify({_id: 'id', name: 'file.tex'}));
            case '/project/p/upload':
                return res.end('{"success":true,"entity_id":"id","entity_type":"file"}');
            case '/project/new/upload':
                return res.end('{"project_id":"created"}');
            case '/project/p/file/id': {
                const start = req.headers.range ? 3 : 0;
                const end = start ? bytes.length : 3;
                res.setHeader('Content-Range', `bytes ${start}-${end - 1}/${bytes.length}`);
                res.writeHead(206);
                return res.end(bytes.subarray(start, end));
            }
            default:
                return res.writeHead(404).end();
        }
    });

    before(async () => {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        api = new BaseAPI(`http://127.0.0.1:${address.port}/`);
    });

    beforeEach(() => { requests.length = 0; });

    after(() => {
        server.close();
        server.closeAllConnections();
    });

    it('passes session cookies and reads the routing cookie separately from its attributes', async () => {
        const result = await api.cookiesLogin(identity.cookies);
        assert.equal(result.type, 'success');
        assert.deepEqual(result.identity, {cookies: 'session=one; route=two', csrfToken: 'token'});
        assert.deepEqual(requests.map(r => r.headers.cookie), [identity.cookies, identity.cookies]);
    });

    it('keeps CSRF information and JSON bodies intact', async () => {
        const result = await api.addDoc(identity, 'p', 'folder', 'file.tex');
        assert.equal(result.entity?._id, 'id');
        const [{headers, body}] = requests;
        assert.equal(headers['content-type'], 'application/json');
        assert.equal(headers['x-csrf-token'], identity.csrfToken);
        const data = JSON.parse(body.toString());
        assert.equal(data._csrf, identity.csrfToken);
        assert.equal(data.parent_folder_id, 'folder');
        assert.equal(data.name, 'file.tex');
    });

    function checkFilePart(filename: string, type: string) {
        assert.equal(requests.length, 1);
        const [{headers, body}] = requests;
        assert.equal(headers.cookie, identity.cookies);
        const match = headers['content-type']?.match(/^multipart\/form-data; boundary=(.+)$/);
        assert.ok(match, 'expected a multipart upload');
        const part = Buffer.concat([
            Buffer.from(`--${match[1]}\r\nContent-Disposition: form-data; name="qqfile"; filename="${filename}"\r\n` +
                `Content-Type: ${type}\r\n\r\n`),
            bytes,
            Buffer.from(`\r\n--${match[1]}--`),
        ]);
        assert.ok(body.includes(part), 'multipart file bytes or metadata changed');
    }

    it('sends the target folder and binary file in the same form', async () => {
        const result = await api.uploadFile(identity, 'p', 'folder', '图.png', bytes);
        assert.equal(result.entity?._id, 'id');
        checkFilePart('图.png', 'image/png');
        assert.equal(requests[0].headers['x-csrf-token'], identity.csrfToken);
        assert.ok(requests[0].body.includes('name="targetFolderId"\r\n\r\nfolder\r\n'));
    });

    it('uploads a project with an intact archive and escaped filename', async () => {
        const name = 'a & b#1.zip';
        const result = await api.uploadProject(identity, name, bytes);
        assert.equal(result.message, 'created');
        checkFilePart(name, 'application/zip');
        assert.equal(requests[0].url.searchParams.get('qqfilename'), name);
        assert.equal(requests[0].url.searchParams.get('qqtotalfilesize'), String(bytes.length));
    });

    it('requests the next byte range and preserves binary data', async () => {
        const result = await api.getFile(identity, 'p', 'id');
        assert.deepEqual(Buffer.from(result.content), bytes);
        assert.deepEqual(requests.map(r => r.headers.range), [undefined, 'bytes=3-']);
    });
});
