#!/usr/bin/env node
// Operator machine only, the WeChat counterpart of deploy/qq/open-login.mjs. Keep it running while scanning.
//   node deploy/wechat/open-login.mjs [host]           open the login window, tunnel 6080, open the browser;
//                                                      Ctrl-C closes the tunnel and the window (the password is void)
//   node deploy/wechat/open-login.mjs [host] --print   only print the commands it would run
// Both remote steps run `sudo docker exec` through `ssh -t` on this terminal: sudo asks for the owner's password,
// and the one-time VNC password is printed by the container straight to this terminal, never stored on this Mac.
// The browser gets http://127.0.0.1:6080/vnc.html without the password; type it in noVNC.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { PRODUCTION_HOST } from '../authority/companion-sudo.mjs';
import { CONTAINER, LOGIN_PORT } from './prepare.mjs';

export const remoteCommand = action => {
  if (!['start', 'stop', 'status'].includes(action)) throw Error('INVALID_ACTION');
  return `sudo docker exec ${CONTAINER} wx-vnc ${action}`;
};
export const tunnelArgs = host => ['-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=30', '-N', '-L', `127.0.0.1:${LOGIN_PORT}:127.0.0.1:${LOGIN_PORT}`, host];
export const loginUrl = () => `http://127.0.0.1:${LOGIN_PORT}/vnc.html?autoconnect=1&resize=scale`;
const quote = value => /^[A-Za-z0-9_./:=@-]+$/.test(value) ? value : `'${value}'`;

/** The exact commands, in order, for the owner who prefers to type them. */
export function printedCommands(host) {
  return [
    `ssh -t ${host} '${remoteCommand('start')}'      # prints the one-time password`,
    `ssh ${tunnelArgs(host).map(quote).join(' ')}      # keep running`,
    `open '${loginUrl()}'      # macOS; Linux: xdg-open`,
    `ssh -t ${host} '${remoteCommand('stop')}'       # after the scan: the password is void`,
  ];
}

function remote(host, action) {
  return new Promise(resolve => {
    const child = spawn('ssh', ['-t', host, remoteCommand(action)], { stdio: 'inherit' });
    child.on('error', () => resolve(255));
    child.on('close', code => resolve(code ?? 1));
  });
}

const occupied = () => new Promise(resolve => {
  const socket = net.connect(LOGIN_PORT, '127.0.0.1');
  socket.setTimeout(1000);
  socket.once('connect', () => { socket.destroy(); resolve(true); });
  socket.once('error', () => resolve(false));
  socket.once('timeout', () => { socket.destroy(); resolve(false); });
});

async function main(argv) {
  const print = argv.includes('--print');
  const rest = argv.filter(arg => arg !== '--print');
  const host = rest[0] || PRODUCTION_HOST;
  if (rest.length > 1 || !/^[A-Za-z0-9][A-Za-z0-9_.@-]*$/.test(host)) throw Error('INVALID_SSH_HOST');
  if (print) { process.stdout.write(printedCommands(host).join('\n') + '\n'); return; }
  if (!['darwin', 'linux'].includes(process.platform)) throw Error('UNSUPPORTED_OPERATOR_OS');
  if (await occupied()) throw Error(`PORT_${LOGIN_PORT}_OCCUPIED`);
  if (await remote(host, 'start') !== 0) throw Error('LOGIN_WINDOW_NOT_OPENED');
  let tunnel, closing = false;
  const close = async code => {
    if (closing) return;
    closing = true;
    tunnel?.kill('SIGTERM');
    process.stderr.write('Closing the login window on the host (sudo may ask again)...\n');
    const stopped = await remote(host, 'stop');
    if (stopped !== 0) process.stderr.write(`The login window may still be open: run  ssh -t ${host} '${remoteCommand('stop')}'\n`);
    process.exit(code || (stopped ? 1 : 0));
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => close(0));
  // Its own process group: Ctrl-C reaches only this script, which then closes the tunnel and the window in order.
  tunnel = spawn('ssh', tunnelArgs(host), { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
  tunnel.stderr.resume();
  tunnel.on('error', () => close(1));
  tunnel.on('exit', () => { if (!closing) { process.stderr.write('WeChat SSH tunnel closed.\n'); close(1); } });
  const deadline = Date.now() + 10000;
  while (!(await occupied())) {
    if (closing) return;
    if (Date.now() > deadline) { process.stderr.write('TUNNEL_UNAVAILABLE\n'); return close(1); }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  try { spawn(process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open', [loginUrl()], { stdio: 'ignore' }).on('error', () => {}); } catch {}
  process.stdout.write(`WeChat login window: ${loginUrl()} (type the one-time password above). Scan with the phone, confirm, then press Ctrl-C here to close the window.\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try { await main(process.argv.slice(2)); }
  catch (error) {
    process.stderr.write(`WeChat login could not open (${/^[A-Z][A-Z0-9_]+$/.test(error?.message || '') ? error.message : 'UNEXPECTED_ERROR'}). Check SSH, sudo, the running container ${CONTAINER} and whether local ${LOGIN_PORT} is free.\n`);
    process.exitCode = 1;
  }
}
