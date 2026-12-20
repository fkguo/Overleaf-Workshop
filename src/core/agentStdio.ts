// Cursor starts this process for the lifetime of its stdio MCP client.
// All document access stays inside the extension host.
import {createConnection} from 'net';

const connection = createConnection(process.argv[2]);
connection.once('connect', () => {
    process.stdin.pipe(connection);
    connection.pipe(process.stdout);
});
connection.on('error', () => { process.exitCode = 1; });
connection.once('close', () => {
    process.stdin.unpipe(connection);
    process.stdin.pause();
});
