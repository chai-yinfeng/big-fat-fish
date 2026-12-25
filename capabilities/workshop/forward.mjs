// Runs inside the sandbox, which has no network but its own loopback: listens there, hands every connection to the
// egress proxy's Unix socket as it is, and runs one command meanwhile. Its end is the command's end.
//   node forward.mjs <socket> <port> <command> [arguments...]
import net from 'node:net';
import os from 'node:os';
import { spawn } from 'node:child_process';

const [socketPath, port, command, ...args] = process.argv.slice(2);
const server = net.createServer({ allowHalfOpen: true }, client => {
  const out = net.connect(socketPath);
  client.on('error', () => {}); out.on('error', () => {});
  client.on('close', () => out.destroy());
  // What came before the other side closed still reaches the client.
  out.on('close', () => { client.end(); client.resume(); });
  client.pipe(out); out.pipe(client);
});
server.on('error', () => process.exit(125));
server.listen(Number(port), '127.0.0.1', () => {
  const child = spawn(command, args, { stdio: 'inherit' });
  child.on('error', () => process.exit(127));
  child.on('exit', (code, signal) => process.exit(code ?? 128 + (os.constants.signals[signal] ?? 0)));
});
