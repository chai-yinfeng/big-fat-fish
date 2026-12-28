// End to end: the real Python screen driver (capabilities/wechat/screen, `main.py --fake`: its real main loop, socket
// server, send ledger and event store on a synthetic WeChat drawn with numpy) driven through the bridge's own
// driver-client.js. Interpreter: $PYTHON, else python3; without numpy the test is skipped and says SKIP.
// Everything on the fake screen is synthetic test text.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { DriverClient, DRIVER_VERSION, SEND_FILE } from '../driver-client.js';
import { eventFromDriver } from '../source.js';

const MAIN = fileURLToPath(new URL('../screen/main.py', import.meta.url));
const PYTHON = process.env.PYTHON || 'python3';
const probe = spawnSync(PYTHON, ['-I', '-c', 'import numpy'], { stdio: 'ignore' });
const SKIP = probe.status === 0 ? false : `SKIP wxscreen e2e: ${PYTHON} has no numpy (set PYTHON to a venv with screen/requirements.txt)`;
if (SKIP) console.log(SKIP);

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function startDriver(t, extra = {}) {
  // AF_UNIX paths are short (104 bytes on macOS).
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wxe-'));
  if (dir.length > 80) { fs.rmSync(dir, { recursive: true, force: true }); dir = fs.mkdtempSync('/tmp/wxe-'); }
  const key = path.join(dir, 'hmac.key');
  fs.writeFileSync(key, 'k'.repeat(32), { mode: 0o600 });
  const socketPath = path.join(dir, 's.sock');
  const config = path.join(dir, 'wxscreen.json');
  fs.writeFileSync(config, JSON.stringify({ socket_path: socketPath, state_dir: path.join(dir, 'state'), shot_dir: path.join(dir, 'shots'), hmac_key_path: key, ...extra }));
  const child = spawn(PYTHON, ['-I', MAIN, '--fake', '--config', config], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d; });
  const exited = new Promise(r => child.on('exit', r));
  // The directory goes only once the driver has stopped: it writes there until then.
  t.after(async () => { child.stdin.end(); child.kill('SIGTERM'); await exited; fs.rmSync(dir, { recursive: true, force: true }); });
  const dumps = [];
  readline.createInterface({ input: child.stdout }).on('line', line => dumps.push(JSON.parse(line)));
  const command = cmd => child.stdin.write(JSON.stringify(cmd) + '\n');
  const dump = async title => {
    const n = dumps.length; command({ op: 'dump', title });
    for (let i = 0; i < 200 && dumps.length === n; i++) await sleep(20);
    assert.ok(dumps.length > n, 'the fake driver answered the dump');
    return dumps[n];
  };
  const client = new DriverClient({ socketPath });
  // Up once the socket answers and the first tick has seen the (fake) logged-in window.
  for (let i = 0; ; i++) {
    try { if ((await client.state()).state === 'LOGGED_IN') break; } catch {}
    if (i > 150 || child.exitCode !== null) throw new Error('driver did not start: ' + stderr.slice(-2000));
    await sleep(50);
  }
  return { client, command, dump, socketPath, stderr: () => stderr };
}

// The raw /state answer (DriverClient keeps only the fields the bridge uses).
const rawState = socketPath => new Promise((resolve, reject) => {
  http.get({ socketPath, path: '/state', agent: false }, res => {
    let body = ''; res.setEncoding('utf8');
    res.on('data', d => { body += d; }); res.on('end', () => resolve(JSON.parse(body)));
  }).on('error', reject);
});

async function nextEvents(client, after) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const r = await client.events({ after, wait: 5 });
    if (r.events.length) return r;
  }
  throw new Error('no event');
}

test('the Python driver: a new message becomes a text event, a send shows a right bubble and is sent, the same sendId again sends nothing', { skip: SKIP }, async t => {
  const { client, command, dump, stderr } = await startDriver(t);
  assert.deepEqual(await client.health(), { ok: true, version: DRIVER_VERSION });
  const state = await client.state();
  assert.equal(state.state, 'LOGGED_IN');
  assert.equal(state.lastEventSeq, 0);

  command({ op: 'add_chat', title: 'Z01 测试', msgs: [{ side: 'left', text: '很早以前的合成消息' }] });
  command({ op: 'incoming', title: 'Z01 测试', msgs: [{ text: '合成消息晚上吃什么' }] });
  const got = await nextEvents(client, 0);
  assert.equal(got.events.length, 1);
  const [event] = got.events;
  assert.equal(event.seq, 1);
  assert.equal(event.eventId, 'wechat:Z01:1');
  assert.equal(event.account, 'Z01');
  assert.equal(event.kind, 'text');
  assert.equal(event.text, '合成消息晚上吃什么');
  assert.equal(event.ocrConfidence, 0.97);
  assert.match(event.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.equal(got.lastEventSeq, 1);

  const sendId = 'e2e-send-0000000001';
  const sent = await client.send({ account: 'Z01', text: '合成回复七点吧', sendId });
  assert.deepEqual(sent, { sendId, status: 'sent' });
  let chat = await dump('Z01 测试');
  assert.deepEqual(chat.msgs.at(-1), { side: 'right', kind: 'text', text: '合成回复七点吧' });
  assert.equal(chat.enterCount, 1);

  assert.deepEqual(await client.send({ account: 'Z01', text: '合成回复七点吧', sendId }), { sendId, status: 'sent' });
  chat = await dump('Z01 测试');
  assert.equal(chat.enterCount, 1, 'the same sendId is never typed again');
  assert.equal(chat.msgs.filter(m => m.side === 'right').length, 1);

  // Our own bubble is not reported back as anything; the acknowledged seq stays 1.
  assert.deepEqual((await client.events({ after: 1, wait: 1 })).events, []);
  // The driver never writes message text into its log.
  assert.ok(!stderr().includes('合成'), 'no message text in the driver log');
});

test('the Python driver in a group: the event names the group, the speaker and an @ of us; a send to the group is sent', { skip: SKIP }, async t => {
  const { client, command, dump, socketPath, stderr } = await startDriver(t, { self_nicknames: ['合成小鱼'] });
  command({ op: 'add_chat', title: '合成家人群(4)', msgs: [{ speaker: '合成甲', text: '很早以前' }] });
  command({ op: 'incoming', title: '合成家人群(4)', msgs: [{ speaker: '合成乙', text: '@合成小鱼 晚上来吗' }] });
  const { events: [event] } = await nextEvents(client, 0);
  assert.equal(event.account, 'group:合成家人群');
  assert.equal(event.eventId, 'wechat:group:合成家人群:1');
  assert.equal(event.kind, 'text');
  assert.equal(event.text, '@合成小鱼 晚上来吗');
  assert.deepEqual(event.group, { title: '合成家人群', speaker: '合成乙', mentionsSelf: true, system: false, memberCount: 4 });
  const { groups } = await rawState(socketPath);
  assert.deepEqual(groups.map(({ lastSeen, ...g }) => g), [{ account: 'group:合成家人群', title: '合成家人群', memberCount: 4 }]);
  assert.match(groups[0].lastSeen, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);

  const sendId = 'e2e-group-000000001';
  assert.deepEqual(await client.send({ account: 'group:合成家人群', text: '合成回复来的', sendId }), { sendId, status: 'sent' });
  const chat = await dump('合成家人群(4)');
  assert.deepEqual(chat.msgs.at(-1), { side: 'right', kind: 'text', text: '合成回复来的' });
  assert.equal(chat.enterCount, 1);
  assert.ok(!stderr().includes('合成'), 'no title, nickname or text in the driver log');
});

test('the Python driver and the bridge\'s reading: a voice comes with its transcript, a card with what it shows, a file with its name and size', { skip: SKIP }, async t => {
  const { client, command, stderr } = await startDriver(t);
  command({ op: 'add_chat', title: 'Z01 测试', msgs: [{ side: 'left', text: '很早以前的合成消息' }] });
  command({ op: 'incoming', title: 'Z01 测试', msgs: [{ kind: 'voice', seconds: 3, status: 'new', transcript: '合成转写一句' },
    { kind: 'card', card: { type: 'link', title: '合成标题', source: '合成来源' } }, { kind: 'card', card: { type: 'file', title: '合成文件.pdf', size: '12.5K' } }] });
  let events = [];
  for (let after = 0; events.length < 3;) { const got = await nextEvents(client, after); events = events.concat(got.events); after = got.lastEventSeq; }
  assert.deepEqual(events.map(event => event.kind), ['voice', 'card', 'card']);
  assert.deepEqual(events[0].transcript, { text: '合成转写一句', ocrConfidence: 0.97 });
  const lines = events.map(event => eventFromDriver(event).message.line);
  assert.equal(lines[0], '[对方发了一条 3 秒语音（微信自动转写，可能听错）：合成转写一句]');
  assert.match(lines[1], /^\[对方发了一张链接卡片（[^\n]*）标题：合成标题；来源：合成来源\]$/);
  assert.match(lines[2], /^\[对方发了一个文件（[^\n]*）文件名：合成文件\.pdf；大小：12\.5K\]$/);
  assert.ok(!stderr().includes('合成'), 'no text in the driver log');
});

test('the Python driver: an image and a sticker carry a mediaId whose PNG is answered once; a quote rides on its text', { skip: SKIP }, async t => {
  const { client, command, socketPath, stderr } = await startDriver(t);
  command({ op: 'add_chat', title: 'Z01 测试', msgs: [{ side: 'left', text: '很早以前的合成消息' }] });
  command({ op: 'incoming', title: 'Z01 测试', msgs: [{ kind: 'image' }, { kind: 'sticker' }, { text: '合成回复', quote: '合成甲：合成原话' }] });
  let events = [];
  for (let after = 0; events.length < 3;) { const got = await nextEvents(client, after); events = events.concat(got.events); after = got.lastEventSeq; }
  const [image, sticker, text] = events;
  assert.deepEqual([image.kind, sticker.kind, text.kind], ['image', 'sticker', 'text']);
  assert.match(image.mediaId, /^[0-9a-f]{32}$/);
  const png = await client.media(image.mediaId);
  assert.ok(Buffer.isBuffer(png));
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(await client.media(image.mediaId), null, 'answered once');
  assert.ok((await client.media(sticker.mediaId)).length > 8);
  await assert.rejects(client.media('../state'), { code: 'DRIVER_REQUEST_INVALID' });
  assert.equal(text.text, '合成回复');
  assert.deepEqual(text.quote, { text: '合成甲：合成原话', ocrConfidence: 0.95 });
  const { media } = await rawState(socketPath);
  assert.equal(media.held, 0);
  assert.equal(media.taken, 2);
  assert.ok(!stderr().includes('合成'), 'no text in the driver log');
});

test('a file: the largest one reaches the Python driver, which refuses it for good without touching the screen; a driver without the call is a sure "not sent"; what may not be sent is not asked', { skip: SKIP }, async t => {
  const { client, command, dump, stderr } = await startDriver(t);
  command({ op: 'add_chat', title: 'Z01 测试', msgs: [{ side: 'left', text: '很早以前的合成消息' }] });
  const file = { account: 'Z01', name: '合成表.xlsx', data: Buffer.alloc(SEND_FILE.maxBytes, 1), sendId: 'file-1' };
  const refused = { sendId: 'file-1', status: 'failed', reason: 'not_calibrated' };
  assert.deepEqual(await client.sendFile(file), refused);
  assert.deepEqual(await client.sendFile({ ...file, data: Buffer.from('x') }), refused);
  assert.equal((await dump('Z01 测试')).enterCount, 0);
  for (const bad of [{ name: 'a.exe' }, { name: 'pdf ' + 'x' }, { name: null }, { data: Buffer.alloc(0) }, { data: Buffer.alloc(SEND_FILE.maxBytes + 1) }, { data: 'text' }]) await assert.rejects(client.sendFile({ ...file, ...bad }), { code: 'DRIVER_REQUEST_INVALID' });
  assert.ok(!stderr().includes('合成'), 'no name in the driver log');

  const old = path.join(fs.mkdtempSync('/tmp/wxo-'), 's.sock'), server = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.statusCode = 404; res.end('{"error":"not_found"}'); }); });
  await new Promise(resolve => server.listen(old, resolve));
  t.after(() => { server.close(); fs.rmSync(path.dirname(old), { recursive: true, force: true }); });
  const before = new DriverClient({ socketPath: old });
  assert.deepEqual(await before.sendFile({ ...file, data: Buffer.from('x') }), { ...refused, reason: 'unsupported' });
  await assert.rejects(before.send({ account: 'Z01', text: '好', sendId: 'x' }), { code: 'DRIVER_UNAVAILABLE' });
  const python = fs.readFileSync(new URL('../screen/outfile.py', import.meta.url), 'utf8');
  assert.deepEqual([...SEND_FILE.extensions], [.../^EXTENSIONS = \((.*)\)$/m.exec(python)[1].matchAll(/'(\w+)'/g)].map(m => m[1]));
});
