// The way out of the sandbox: which addresses it goes to, that it goes to the very address it checked, the upstream, the
// bounds, and the forwarder inside in front of it. No real network: names and connections are pretend ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createEgress, publicAddress, EGRESS } from './egress.js';

const PUBLIC = '93.184.216.34', PUBLIC6 = '2606:4700::1111';
const local = async (t, server) => { await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => { server.closeAllConnections?.(); server.close(); }); return server.address().port; };
async function setup(t, { names = {}, target, ...options } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-')), socketPath = path.join(root, 'e.sock'), dialled = [], looked = [];
  const lookup = async name => { looked.push(name); const found = names[name]; const value = typeof found === 'function' ? found() : found; if (!value) throw Object.assign(new Error('x'), { code: 'ENOTFOUND' }); return [].concat(value).map(address => ({ address })); };
  // A connection to a public address lands on the pretend server of the test.
  const dial = to => { dialled.push(to); return net.connect({ host: '127.0.0.1', port: target }); };
  const egress = createEgress({ socketPath, lookup, interfaces: () => ({}), dial, ...options }); await egress.start();
  t.after(async () => { await egress.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const connect = to => new Promise((resolve, reject) => { const req = http.request({ socketPath, method: 'CONNECT', path: to }); req.on('connect', (res, socket, head) => resolve({ status: res.statusCode, socket, head })); req.on('error', reject); req.end(); });
  const get = (url, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => { const req = http.request({ socketPath, method, path: url, headers }, res => { let text = ''; res.on('data', chunk => { text += chunk; }); res.on('end', () => resolve({ status: res.statusCode, text })); res.on('error', reject); }); req.on('error', reject); req.end(body); });
  return { socketPath, dialled, looked, connect, get };
}
const say = (socket, text) => new Promise(resolve => { socket.once('data', data => resolve(data.toString())); if (text) socket.write(text); });

test('addresses: only public ones, in both families, and never one of a network this host is on', () => {
  const none = {};
  for (const address of [PUBLIC, '1.1.1.1', '100.63.255.255', '100.128.0.1', '172.32.0.1', PUBLIC6]) assert.equal(publicAddress(address, none), true, address);
  for (const address of ['127.0.0.1', '127.9.9.9', '0.0.0.0', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '100.100.100.100', '100.127.255.255', '192.0.0.8', '192.0.2.1', '198.18.0.1', '198.19.255.255', '203.0.113.9', '224.0.0.1', '239.1.1.1', '240.0.0.1', '255.255.255.255',
    '::', '::1', 'fe80::1', 'fe80::1%en0', 'fc00::1', 'fd7a:115c:a1e0::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', `::ffff:${PUBLIC}`, '::127.0.0.1', '64:ff9b::7f00:1', '2001::1', '2001:db8::1', '2002:7f00:1::', '3fff::1', 'nonsense', '']) assert.equal(publicAddress(address, none), false, address);
  const home = { en0: [{ address: '2606:4700:1:2::5', cidr: '2606:4700:1:2::5/64' }, { address: '93.184.216.10', cidr: '93.184.216.10/24' }] };
  assert.deepEqual([publicAddress('2606:4700:1:2::9', home), publicAddress('2606:4700:1:3::9', home), publicAddress(PUBLIC, home)], [false, true, false]);
});

test('CONNECT: port 443 of a public host only; one private address among several refuses the name; an address written another way is the same address', async t => {
  const target = await local(t, net.createServer(socket => { socket.on('error', () => {}); socket.on('data', data => socket.write('echo:' + data)); }));
  const f = await setup(t, { target, names: { 'ok.example': [PUBLIC], 'both.example': [PUBLIC, '10.0.0.5'], 'lan.example': ['192.168.1.2'], 'tail.example': ['100.101.1.1'], 'mapped.example': ['::ffff:127.0.0.1'], 'six.example': [PUBLIC6] } });
  const open = await f.connect('ok.example:443');
  assert.equal(open.status, 200); assert.equal(await say(open.socket, 'hi'), 'echo:hi'); open.socket.destroy();
  assert.deepEqual(f.dialled, [{ host: PUBLIC, port: 443 }]);
  assert.equal((await f.connect('six.example:443')).status, 200); assert.equal(f.dialled[1].host, PUBLIC6);
  for (const to of ['ok.example:80', 'ok.example:22', 'ok.example:8443', 'both.example:443', 'lan.example:443', 'tail.example:443', 'mapped.example:443', '127.0.0.1:443', '[::1]:443', '[::ffff:7f00:1]:443', '0x7f.1:443', '2130706433:443', '0177.0.0.1:443', '169.254.169.254:443', 'user@ok.example:443', 'nonsense']) assert.equal((await f.connect(to)).status, 403, to);
  assert.equal((await f.connect('unknown.example:443')).status, 502);
  assert.equal(f.dialled.length, 2);
});

test('the connection goes to the address that was checked: the name is looked up once, whatever it would answer next', async t => {
  const target = await local(t, net.createServer(socket => socket.on('error', () => {})));
  let asked = 0;
  const f = await setup(t, { target, names: { 'rebind.example': () => asked++ ? ['127.0.0.1'] : [PUBLIC] } });
  assert.equal((await f.connect('rebind.example:443')).status, 200);
  assert.deepEqual([asked, f.dialled], [1, [{ host: PUBLIC, port: 443 }]]);
  assert.equal((await f.connect('rebind.example:443')).status, 403);
  assert.equal(f.dialled.length, 1);
});

test('plain HTTP: absolute addresses on port 80; the host is the one that was asked for, the proxy\'s own headers stay here', async t => {
  let seen; const target = await local(t, http.createServer((req, res) => { let body = ''; req.on('data', chunk => { body += chunk; }); req.on('end', () => { seen = { method: req.method, url: req.url, headers: req.headers, body }; res.end('MOCK-PAGE'); }); }));
  const f = await setup(t, { target, names: { 'ok.example': [PUBLIC], 'lan.example': ['10.1.1.1'] } });
  assert.deepEqual(await f.get('http://ok.example/a?b=1', { method: 'POST', headers: { host: 'lan.example', 'proxy-authorization': 'MOCK', 'x-a': '1' }, body: 'hello' }), { status: 200, text: 'MOCK-PAGE' });
  assert.deepEqual([seen.method, seen.url, seen.headers.host, seen.headers['proxy-authorization'], seen.headers['x-a'], seen.body], ['POST', '/a?b=1', 'ok.example', undefined, '1', 'hello']);
  assert.deepEqual(f.dialled, [{ host: PUBLIC, port: 80 }]);
  for (const url of ['http://ok.example:8080/', 'http://lan.example/', 'http://127.0.0.1/', 'http://[::1]/', 'https://ok.example/', 'ftp://ok.example/', 'http://a:b@ok.example/', '/relative']) assert.equal((await f.get(url)).status, 403, url);
  assert.equal(f.dialled.length, 1);
});

test('the upstream proxy: for the listed suffixes only, after the same check, and it is given the name', async t => {
  const asked = [], upstream = http.createServer((req, res) => { asked.push(req.url); res.end('VIA'); });
  upstream.on('connect', (req, socket) => { asked.push(req.url); socket.on('error', () => {}); if (req.url.startsWith('no.')) { socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); return; } socket.write('HTTP/1.1 200 OK\r\n\r\nfirst'); });
  const target = await local(t, upstream), via = { host: '127.0.0.1', port: 7890 };
  const f = await setup(t, { target, upstream: via, suffixes: ['far.example'], names: { 'www.far.example': [PUBLIC], 'no.far.example': [PUBLIC], 'lan.far.example': ['10.0.0.1'], 'notfar.example': [PUBLIC] } });
  const open = await f.connect('www.far.example:443');
  assert.equal(open.status, 200); assert.equal(open.head.length ? open.head.toString() : await say(open.socket), 'first');
  assert.equal((await f.get('http://www.far.example/x')).text, 'VIA');
  assert.deepEqual([asked, f.dialled], [['www.far.example:443', 'http://www.far.example/x'], [via, via]]);
  assert.equal((await f.connect('lan.far.example:443')).status, 403);
  assert.equal((await f.connect('no.far.example:443')).status, 403);
  await f.connect('notfar.example:443');
  assert.deepEqual(f.dialled.at(-1), { host: PUBLIC, port: 443 });
});

test('bounds: connections at a time, and bytes in all, after which nothing goes out any more', async t => {
  const target = await local(t, net.createServer(socket => { socket.on('error', () => {}); socket.on('data', () => socket.write('x'.repeat(600))); }));
  const f = await setup(t, { target, names: { 'ok.example': [PUBLIC] }, limits: { ...EGRESS, connections: 2, bytes: 1000 } });
  const one = await f.connect('ok.example:443'), two = await f.connect('ok.example:443');
  assert.equal((await f.connect('ok.example:443')).status, 403);
  two.socket.destroy(); await new Promise(resolve => setTimeout(resolve, 30));
  const closed = new Promise(resolve => one.socket.once('close', resolve));
  await say(one.socket, 'a'); one.socket.write('b'); one.socket.resume(); await closed;
  assert.equal((await f.connect('ok.example:443')).status, 403);
});

test('the forwarder: a command inside reaches the proxy over 127.0.0.1 and its exit code comes out', async t => {
  const target = await local(t, http.createServer((_req, res) => res.end('MOCK-PAGE'.repeat(20000))));
  const f = await setup(t, { target, names: { 'ok.example': [PUBLIC] } }), forward = fileURLToPath(new URL('./forward.mjs', import.meta.url));
  const probe = net.createServer(); const port = await local(t, probe); await new Promise(resolve => probe.close(resolve));
  const script = `require('http').get({host:'127.0.0.1',port:${port},path:'http://ok.example/'},r=>{let n=0;r.on('data',c=>n+=c.length);r.on('end',()=>{console.log(n);process.exit(7)})})`;
  const child = spawn(process.execPath, [forward, f.socketPath, String(port), process.execPath, '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = ''; child.stdout.on('data', chunk => { out += chunk; });
  assert.deepEqual([await new Promise(resolve => child.on('close', resolve)), out.trim()], [7, String(9 * 20000)]);
});
