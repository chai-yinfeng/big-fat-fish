// The one way out of the sandbox. The sandbox has no network of its own: its commands reach this proxy over a Unix
// socket (forward.mjs), and the proxy decides. CONNECT to port 443 and plain HTTP to port 80, nothing else; the name is
// resolved here, every address it has must be a public one, and the connection goes to the very address that was checked
// (a second lookup could answer otherwise). So neither this host, its network, the tailnet nor a cloud's metadata
// address can be reached from inside. Hosts under the configured suffixes go through an upstream proxy, after the same
// check; it is given the name (it resolves by its own rules), so those suffixes are the operator's trust.
// Bounds: connections at a time, time without traffic, bytes in all (one proxy serves one piece). Nothing about a
// request is logged.
import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { listen } from './server.js';

export const EGRESS = Object.freeze({ connections: 32, bytes: 1024 ** 3, connectMs: 15000, idleMs: 120000 });

const REFUSED = new net.BlockList();
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]) REFUSED.addSubnet(address, prefix, 'ipv4');
// Of IPv6 only global unicast is let through at all (so no loopback, link-local, unique local, multicast, IPv4-mapped or
// NAT64 address), and not its ranges for tunnels (an IPv4 address inside), protocols and documentation.
const GLOBAL = new net.BlockList();
GLOBAL.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) REFUSED.addSubnet(address, prefix, 'ipv6');

/** Is this address out on the public internet, and not on a network this host is itself on (`interfaces`)? */
export function publicAddress(address, interfaces = os.networkInterfaces()) {
  const family = net.isIP(address);
  if (!family || address.includes('%')) return false;
  const type = family === 4 ? 'ipv4' : 'ipv6';
  if (REFUSED.check(address, type) || family === 6 && !GLOBAL.check(address, 'ipv6')) return false;
  const own = new net.BlockList();
  for (const item of Object.values(interfaces).flat()) if (item?.cidr && net.isIP(item.address) === family) own.addSubnet(item.address, Number(item.cidr.split('/')[1]), type);
  return !own.check(address, type);
}

/** `upstream` `{ host, port }` and `suffixes` as in the configuration; `lookup`, `interfaces` and `dial` for tests. */
export function createEgress({ socketPath, upstream = null, suffixes = [], limits = EGRESS, lookup = dns.promises.lookup, interfaces = os.networkInterfaces, dial = net.connect }) {
  let bytes = 0;
  const open = new Set(), refuse = () => Object.assign(new Error('EGRESS_REFUSED'), { code: 'EGRESS_REFUSED' });
  const spend = chunk => { bytes += chunk.length; if (bytes > limits.bytes) for (const socket of open) socket.destroy(); };
  /** Where a request to `host` goes: a checked address, or the upstream proxy. */
  async function route(host) {
    const name = host.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!name) throw refuse();
    const found = net.isIP(name) ? [{ address: name }] : await lookup(name, { all: true });
    if (!found.length || !found.every(item => publicAddress(item.address, interfaces()))) throw refuse();
    if (upstream && suffixes.some(suffix => name === suffix || name.endsWith('.' + suffix))) return { ...upstream, via: true };
    return { host: (found.find(item => net.isIP(item.address) === 4) ?? found[0]).address, via: false };
  }
  /** One connection outwards, counted and bounded. */
  async function connect(host, port) {
    if (bytes > limits.bytes || open.size >= limits.connections) throw refuse();
    // Its place is taken before the lookup, so many at once cannot slip past the bound.
    const place = { destroy() {} };
    open.add(place);
    try {
      const to = await route(host), socket = dial({ host: to.host, port: to.via ? to.port : port });
      open.add(socket); socket.once('close', () => open.delete(socket));
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { reject(refuse()); socket.destroy(); }, limits.connectMs);
        socket.once('connect', () => { clearTimeout(timer); resolve(); });
        socket.once('error', error => { clearTimeout(timer); reject(error); });
        socket.once('close', () => { clearTimeout(timer); reject(refuse()); });
      });
      socket.on('error', () => socket.destroy());
      socket.setTimeout(limits.idleMs, () => socket.destroy());
      return { socket, via: to.via };
    } finally { open.delete(place); }
  }
  /** Asks the upstream proxy for a tunnel to `target`; what came after its answer is given back to the socket. */
  const tunnel = (socket, target) => new Promise((resolve, reject) => {
    let head = Buffer.alloc(0);
    const done = error => { clearTimeout(timer); socket.off('data', read); socket.off('close', closed); if (error) { socket.destroy(); reject(error); } else resolve(); };
    const timer = setTimeout(() => done(refuse()), limits.connectMs), closed = () => done(refuse());
    const read = chunk => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) { if (head.length > 16384) done(refuse()); return; }
      socket.pause();
      if (!/^HTTP\/1\.[01] 200[ \r]/.test(head.toString('latin1', 0, 16))) { done(refuse()); return; }
      if (head.length > end + 4) socket.unshift(head.subarray(end + 4));
      done();
    };
    socket.on('data', read); socket.once('close', closed);
    socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  });
  const urlOf = value => { try { return new URL(value); } catch { throw refuse(); } };
  const answer = (client, status) => client.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);

  const server = http.createServer({ maxHeaderSize: 32768 }, async (req, res) => {
    let socket;
    req.on('error', () => {}); res.on('error', () => {});
    try {
      const url = urlOf(req.url);
      if (url.protocol !== 'http:' || url.port || url.username || url.password) throw refuse();
      const out = await connect(url.hostname, 80); socket = out.socket;
      if (res.destroyed) { socket.destroy(); return; }
      const headers = { ...req.headers, host: url.host, connection: 'close' };
      for (const name of [...String(req.headers.connection ?? '').toLowerCase().split(',').map(item => item.trim()), 'proxy-connection', 'proxy-authorization', 'keep-alive', 'upgrade', 'te', 'trailer']) if (!['connection', 'host'].includes(name)) delete headers[name];
      const forward = http.request({ createConnection: () => socket, method: req.method, path: out.via ? url.origin + url.pathname + url.search : url.pathname + url.search, headers });
      forward.on('response', response => {
        const { connection: _c, 'keep-alive': _k, 'proxy-authenticate': _p, ...rest } = response.headers;
        res.writeHead(response.statusCode, rest);
        response.on('data', spend); response.on('error', () => res.destroy()); response.pipe(res);
      });
      // An answer that switches protocols is no plain HTTP any more.
      forward.on('upgrade', () => { socket.destroy(); res.destroy(); });
      forward.on('error', () => { if (res.headersSent) res.destroy(); else { res.writeHead(502, { connection: 'close' }); res.end(); } });
      res.on('close', () => socket.destroy());
      req.on('data', spend); req.pipe(forward);
    } catch (error) {
      socket?.destroy(); req.resume();
      if (!res.headersSent && !res.destroyed) { res.writeHead(error?.code === 'EGRESS_REFUSED' ? 403 : 502, { connection: 'close' }); res.end(); }
    }
  });
  server.on('connect', async (req, client, head) => {
    let socket;
    client.on('error', () => client.destroy());
    client.on('close', () => socket?.destroy());
    try {
      const match = /^(\[[0-9A-Fa-f:.]+\]|[^\s:/@?#\\]+):(\d{1,5})$/.exec(req.url);
      if (!match || Number(match[2]) !== 443) throw refuse();
      // Through URL: an address written another way (0x7f.1, 2130706433) becomes the plain one that is checked.
      const { hostname } = urlOf(`https://${match[1]}/`), out = await connect(hostname, 443);
      socket = out.socket;
      if (out.via) await tunnel(socket, `${hostname}:443`);
      if (client.destroyed) { socket.destroy(); return; }
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      // What the other side sent before it closed still reaches the client.
      socket.on('close', () => { client.end(); client.resume(); });
      if (head.length) { spend(head); socket.write(head); }
      socket.on('data', spend); client.on('data', spend);
      socket.pipe(client); client.pipe(socket);
    } catch (error) { socket?.destroy(); answer(client, error?.code === 'EGRESS_REFUSED' ? '403 Forbidden' : '502 Bad Gateway'); }
  });
  server.on('clientError', (_error, client) => client.destroy());
  server.requestTimeout = 0; server.headersTimeout = 15000; server.maxConnections = limits.connections * 2;
  const clients = new Set();
  server.on('connection', client => { clients.add(client); client.once('close', () => clients.delete(client)); });
  return {
    start: () => listen(server, socketPath),
    async close() { for (const socket of [...open, ...clients]) socket.destroy(); await new Promise(resolve => server.close(resolve)); },
  };
}
