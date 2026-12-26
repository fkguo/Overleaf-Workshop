import {randomUUID} from 'crypto';
import {mkdtempSync, rmdirSync} from 'fs';
import {createServer, Socket} from 'net';
import {tmpdir} from 'os';
import {join} from 'path';

export interface CursorMcp {
    registerServer(config: {
        name: string,
        server: {command: string, args: string[], env: Record<string, string>},
    }): void | PromiseLike<void>;
    unregisterServer(name: string): void | PromiseLike<void>;
}

const instructions = 'Overleaf is a virtual workspace. Use overleaf_read and overleaf_replace instead of local paths, shell or file tools. Pass the exact project-relative file named by the user to overleaf_read. Use pick=true if the user wants to choose a file interactively. Use {} for a right-click share. Never guess paths or retry denied requests.';

const tools = [
    {
        name: 'overleaf_read',
        description: 'Read a remote Overleaf text file by project-relative path, with user approval. Use pick=true to let the user choose a file. Use {} for a right-click share. Never use local file tools.',
        inputSchema: {
            type: 'object',
            properties: {
                pick: {type: 'boolean', enum: [true], description: 'Open the project file picker for the user. Never combine with file.'},
                file: {type: 'string', minLength: 1, description: 'Exact user-supplied path, e.g. main.tex or sections/intro.tex. No project prefix.'},
            },
            additionalProperties: false,
        },
        annotations: {readOnlyHint: true},
    },
    {
        name: 'overleaf_replace',
        description: 'Replace one unique, exact passage from overleaf_read. Changes go live to collaborators. Read again before each edit.',
        inputSchema: {
            type: 'object',
            properties: {
                revision: {type: 'string', description: 'Revision returned by overleaf_read'},
                oldText: {type: 'string', description: 'Exact text including whitespace, unique within the shared text'},
                newText: {type: 'string', description: 'Replacement text'},
            },
            required: ['revision', 'oldText', 'newText'],
            additionalProperties: false,
        },
    },
];

export interface AgentTools {
    read(file?: string, pick?: boolean): object | Promise<object>;
    replace(revision: string, oldText: string, newText: string): Promise<string>;
}

async function handleRequest(line: string, target: AgentTools) {
    let request;
    try {
        request = JSON.parse(line);
    } catch {
        return {id: null, error: {code: -32700, message: 'Invalid JSON'}};
    }
    if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
        return {id: null, error: {code: -32600, message: 'Invalid request'}};
    }
    const {id, method, params} = request;
    if (typeof id !== 'number' && typeof id !== 'string') { return; }
    switch (method) {
        case 'initialize':
            return {id, result: {
                protocolVersion: '2025-06-18', capabilities: {tools: {}}, instructions,
                serverInfo: {name: 'overleaf-workshop', version: '1.0.0'},
            }};
        case 'ping': return {id, result: {}};
        case 'tools/list': return {id, result: {tools}};
        case 'tools/call': {
            const args = params?.arguments;
            try {
                let text: string;
                if (params?.name === 'overleaf_read' && (args === undefined ||
                    (args && typeof args === 'object' && !Array.isArray(args)
                        && Object.keys(args).length <= 1
                        && Object.keys(args).every(key => (key === 'file' && typeof args.file === 'string')
                            || (key === 'pick' && args.pick === true))))) {
                    text = JSON.stringify(await target.read(args?.file, args?.pick));
                } else if (params?.name === 'overleaf_replace'
                    && typeof args?.revision === 'string' && typeof args.oldText === 'string'
                    && typeof args.newText === 'string' && Object.keys(args).length === 3) {
                    text = await target.replace(args.revision, args.oldText, args.newText);
                } else {
                    return {id, error: {code: -32602, message: 'Invalid tool or arguments'}};
                }
                return {id, result: {content: [{type: 'text', text}]}};
            } catch (error) {
                const text = error instanceof AgentEditError ? error.message : 'Check the Overleaf editor before retrying.';
                return {id, result: {isError: true, content: [{type: 'text', text}]}};
            }
        }
        default: return {id, error: {code: -32601, message: 'Unknown method'}};
    }
}

export class AgentEditError extends Error {}

/** Private IPC only. No text, login data or project URI in the launch configuration. */
export async function startAgentTransport(mcp: CursorMcp, target: AgentTools,
    onDiscovery?: (ready: boolean) => void) {
    const directory = process.platform === 'win32' ? undefined : mkdtempSync(join(tmpdir(), 'ow-'));
    const endpoint = directory ? join(directory, 'agent') : '\\\\.\\pipe\\ow-' + randomUUID();
    const clients = new Set<Socket>();
    const discovered = new Set<Socket>();
    const name = 'overleaf-workshop';
    let stopped = false;
    const server = createServer(socket => {
        clients.add(socket);
        socket.on('close', () => {
            clients.delete(socket);
            if (discovered.delete(socket) && !discovered.size && !stopped) { onDiscovery?.(false); }
        });
        socket.on('error', () => socket.destroy());
        socket.setEncoding('utf8');
        let buffer = '';
        socket.on('data', chunk => {
            buffer += chunk;
            if (buffer.length > 8 * 1024 * 1024) { socket.destroy(); return; }
            let end: number;
            while ((end = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, end);
                buffer = buffer.slice(end + 1);
                if (stopped || !line.trim()) { continue; }
                void handleRequest(line, target).then(response => {
                    if (response && !socket.destroyed) {
                        socket.write(JSON.stringify({jsonrpc: '2.0', ...response}) + '\n');
                        if (response.result && 'tools' in response.result && !discovered.has(socket)) {
                            discovered.add(socket);
                            if (discovered.size === 1) { onDiscovery?.(true); }
                        }
                    }
                }).catch(() => socket.destroy());
            }
        });
    });
    const close = () => {
        stopped = true;
        clients.forEach(client => client.destroy());
        server.close();
        if (directory) {
            try { rmdirSync(directory); } catch { /* Never remove unrelated files. */ }
        }
    };
    try {
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(endpoint, () => { server.off('error', reject); resolve(); });
        });
        await mcp.registerServer({
            name, server: {
                command: process.execPath, args: [join(__dirname, 'agentStdio.js'), endpoint],
                // eslint-disable-next-line @typescript-eslint/naming-convention
                env: {ELECTRON_RUN_AS_NODE: '1'},
            },
        });
    } catch (error) {
        close();
        throw error;
    }
    return {dispose() {
        if (stopped) { return; }
        close();
        void Promise.resolve(mcp.unregisterServer(name)).catch(() => {});
    }};
}
