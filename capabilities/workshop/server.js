// The workshop's door: one private Unix socket, one bearer token of its own (the content service's way,
// ../media/server.mjs). One route, POST /workshop, `{ action, ... }` (service.js).
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { createHash, timingSafeEqual } from 'node:crypto';
import { failure } from './service.js';

/** The most a request may be: the files handed in, as JSON (a control character takes six bytes there). */
const BODY_BYTES = 13 * 1024 * 1024;
/** Makes way for a socket at `socketPath`: one nobody answers on goes, anything else there refuses the start. */
export async function clearSocket(socketPath) {
  let previous; try { previous = fs.lstatSync(socketPath); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!previous.isSocket()) throw failure('WORKSHOP_SOCKET');
  await new Promise((resolve, reject) => {
    const probe = net.createConnection(socketPath);
    probe.once('connect', () => { probe.destroy(); reject(failure('WORKSHOP_ACTIVE')); });
    probe.once('error', error => {
      if (error.code !== 'ECONNREFUSED') { reject(failure('WORKSHOP_SOCKET')); return; }
      fs.unlinkSync(socketPath); resolve();
    });
  });
}
/** Listens on a private socket (0600, in a directory of 0700). `shared`: the companion's account reaches it too, through
 * the group of a directory that is made beforehand (deploy/workshop): this account's own, 2750 and nothing wider, so the
 * socket gets that group and is 0660. */
export async function listen(server, socketPath, { shared = false } = {}) {
  const dir = path.dirname(socketPath);
  if (shared) {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o2750) throw failure('WORKSHOP_SOCKET_DIRECTORY');
  } else fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  await clearSocket(socketPath);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, () => { server.off('error', reject); resolve(); }); });
  fs.chmodSync(socketPath, shared ? 0o660 : 0o600);
}
async function bodyOf(req) {
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > BODY_BYTES) throw failure('WORKSHOP_REQUEST'); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw failure('WORKSHOP_REQUEST'); }
}
export function createWorkshopServer({ socketPath, tokenFile, service, shared = false }) {
  const digest = value => createHash('sha256').update(value).digest();
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) throw failure('WORKSHOP_CONFIG');
  const credential = digest(token);
  const server = http.createServer(async (req, res) => {
    const send = (status, body) => { if (!res.destroyed && !res.headersSent) { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); } };
    try {
      const match = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(req.headers.authorization || '');
      if (!match || !timingSafeEqual(credential, digest(match[1]))) { send(401, { ok: false, error: { code: 'WORKSHOP_AUTH_REQUIRED' } }); return; }
      if (req.method !== 'POST' || req.url !== '/workshop' || req.headers['content-type']?.split(';')[0] !== 'application/json') throw failure('WORKSHOP_REQUEST');
      send(200, { ok: true, value: await service.call(await bodyOf(req)) });
    } catch (error) {
      const code = ['WORKSHOP_REQUEST', 'WORKSHOP_UNKNOWN'].includes(error?.code) ? error.code : 'WORKSHOP_UNAVAILABLE';
      send(code === 'WORKSHOP_UNAVAILABLE' ? 503 : 400, { ok: false, error: { code } });
    } finally { req.resume(); }
  });
  server.requestTimeout = 15000; server.headersTimeout = 5000; server.keepAliveTimeout = 1000; server.maxConnections = 8;
  return {
    start: () => listen(server, socketPath, { shared }),
    async close() { server.closeIdleConnections(); await new Promise(resolve => server.close(resolve)); },
  };
}
