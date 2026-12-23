import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeDriver } from './fake-driver.mjs';
import { fixture, OWNER, teardown } from './fixture.mjs';

const MAIN = fileURLToPath(new URL('../main.mjs', import.meta.url));
const until = async (check, what) => { for (let i = 0; i < 500; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 10)); } assert.fail('waited too long: ' + what); };

/** The bridge as its own process (main.mjs) against the fake driver, with an Authority and an executor that answer only
 * what one private turn needs. reply: hers; gapMs: the pause between two of its messages, firstMs: before the first;
 * reports: 'fail' | 'hang': what /delivered does instead of recording. `asked`: the bodies of the calls, by route.
 * `stop()`: SIGTERM -> { code, signal, ms }. */
async function processes(t, { driver: withDriver = true, reply = '好', gapMs = 0, firstMs = 0, reports } = {}) {
  // AF_UNIX paths are short (104 bytes on macOS).
  const after = teardown(t), dir = fs.realpathSync(fs.mkdtempSync('/tmp/wxs-')), file = name => path.join(dir, name);
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const driver = withDriver ? await startFakeDriver({ socketPath: file('d.sock') }) : null;
  if (driver) after(() => driver.close());
  const asked = { '/execute': [], '/delivered': [], '/v1/observations': [] };
  const answers = {
    '/v1/health': { world: { paused: false, revision: 1 } }, '/v1/context': { entityId: 'entity:test', memoryEpoch: 0 },
    '/v1/observations': { observationId: 'observation-1' }, '/v1/groups': { groups: [], callNames: [] }, '/execute': { text: reply }, '/delivered': { recorded: true },
  };
  for (const name of ['a.sock', 'e.sock']) {
    const server = http.createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      asked[req.url]?.push(JSON.parse(raw));
      if (req.url === '/delivered' && reports === 'hang') return;
      const value = req.url === '/delivered' && reports === 'fail' ? undefined : answers[req.url];
      res.writeHead(value ? 200 : 404, { 'content-type': 'application/json' }); res.end(JSON.stringify(value ? { ok: true, value } : { ok: false }));
    });
    await new Promise(resolve => server.listen(file(name), resolve));
    after(() => { server.closeAllConnections(); server.close(); });
  }
  const write = (name, value) => fs.writeFileSync(file(name), value, { mode: 0o600 });
  write('token', 'x'.repeat(43)); write('settings.json', JSON.stringify({ ownerAccount: OWNER }));
  write('bridge.json', JSON.stringify({
    authority: { socketPath: file('a.sock'), tokenFile: file('token') }, conversation: { socketPath: file('e.sock'), tokenFile: file('token') },
    controlSocket: file('c.sock'), driverSocket: file('d.sock'), operatorTokenHash: '0'.repeat(64), settingsFile: file('settings.json'), stateFile: file('dispatch.json'),
    pacing: { burstQuietMs: 500, burstMaxWaitMs: 1000, gapBaseMs: 0, gapPerLogMs: 0, gapJitterMs: 0, gapMinMs: gapMs, gapMaxMs: gapMs, firstMinMs: firstMs, firstMaxMs: firstMs },
  }));
  const start = () => {
    const child = spawn(process.execPath, [MAIN, '--config', file('bridge.json')], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
    const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
    after(() => { child.kill('SIGKILL'); return exited; });
    return { output: () => output, async stop() { const at = Date.now(); child.kill('SIGTERM'); return { ...await exited, ms: Date.now() - at }; } };
  };
  return { driver, asked, start, state: () => JSON.parse(fs.readFileSync(file('dispatch.json'), 'utf8')) };
}
const quick = ({ code, signal, ms }) => { assert.deepEqual({ code, signal }, { code: 0, signal: null }); assert.ok(ms < 2000, `${ms} ms`); };

test('SIGTERM while the long poll waits: the bridge exits with 0 at once, and what comes meanwhile is read by the next start', async t => {
  const f = await processes(t);
  const first = f.start();
  await until(() => f.driver.polls === 1, 'the long poll');
  quick(await first.stop());
  const { cursor } = f.state();
  const { seq } = f.driver.inject({ account: OWNER, kind: 'recall' });
  assert.ok(cursor < seq);
  const second = f.start();
  await until(() => f.state().cursor === seq, 'the event after the restart');
  quick(await second.stop());
});

test('SIGTERM while the bridge waits to ask an absent driver again: it exits with 0 at once', async t => {
  const f = await processes(t, { driver: false }), bridge = f.start();
  await until(() => bridge.output().includes('transport ready'), 'the start');
  await new Promise(resolve => setTimeout(resolve, 200));
  quick(await bridge.stop());
});

const THREE = '第一句话。\n\n第二句话。\n\n第三句话。';
const statuses = f => ({ turns: Object.values(f.state().records).map(item => item.status), sends: Object.values(f.state().sends).map(send => send.status) });
/** The bridge started, and the owner's messages in; -> the process once `check` holds. */
async function sending(f, check, what, texts = ['在吗']) {
  const bridge = f.start();
  await until(() => f.driver.polls === 1, 'the long poll');
  for (const text of texts) f.driver.inject({ account: OWNER, kind: 'text', text, ocrConfidence: 0.95 });
  await until(check, what);
  return bridge;
}
/** The next start, given time to answer anything it would: an event after it makes the bridge write its state. */
async function restarted(f) {
  const bridge = f.start();
  await until(() => f.driver.polls === 1, 'the next long poll');
  const { seq } = f.driver.inject({ account: OWNER, kind: 'recall' });
  await until(() => f.state().cursor === seq, 'the event after the restart');
  await new Promise(resolve => setTimeout(resolve, 1500));
  return bridge;
}
const parts = f => f.asked['/delivered'].map(report => report.delivery.parts.map(part => part.status));

test('SIGTERM during the first /send of three: its result is waited for and recorded, the rest is reported unsent, and nothing more is sent', async t => {
  const f = await processes(t, { reply: THREE });
  f.driver.sendDelayMs = 3000;
  const { code, signal, ms } = await (await sending(f, () => f.driver.calls.length === 1, 'the send')).stop();
  assert.deepEqual({ code, signal }, { code: 0, signal: null }); assert.ok(ms > 2000 && ms < 6000, `${ms} ms`);
  assert.deepEqual(statuses(f), { turns: ['partial'], sends: ['sent'] });
  assert.deepEqual(parts(f), [['sent', 'unsent', 'unsent']]);
  // Hers, observed: the message that arrived, and what did not go out.
  assert.equal(f.asked['/v1/observations'].filter(value => value.role === 'assistant').length, 2);
  f.driver.sendDelayMs = 0;
  const second = await restarted(f);
  assert.deepEqual(statuses(f), { turns: ['partial'], sends: ['sent'] });
  assert.equal(f.driver.calls.length, 1); assert.equal(f.asked['/execute'].length, 1); assert.equal(parts(f).length, 1);
  quick(await second.stop());
});

test('SIGTERM between two messages of a reply: the turn ends at once as partial, and the rest is never sent', async t => {
  const f = await processes(t, { reply: THREE, gapMs: 20000 });
  const first = await sending(f, () => Object.values(f.state().records).some(item => item.receipts?.length), 'the first receipt');
  await new Promise(resolve => setTimeout(resolve, 300));
  quick(await first.stop());
  assert.deepEqual(statuses(f), { turns: ['partial'], sends: ['sent'] });
  assert.deepEqual(parts(f), [['sent', 'unsent', 'unsent']]);
  const second = await restarted(f);
  assert.equal(f.driver.calls.length, 1); assert.equal(f.asked['/execute'].length, 1);
  quick(await second.stop());
});

test('SIGTERM before the first message of a reply: nothing is sent or reported, and the next start answers once', async t => {
  const f = await processes(t, { firstMs: 1500 });
  quick(await (await sending(f, () => f.asked['/execute'].length === 1, 'the reply')).stop());
  assert.deepEqual(statuses(f), { turns: ['processing'], sends: [] }); assert.deepEqual(parts(f), []);
  const second = f.start();
  await until(() => parts(f).length === 1, 'the answer after the restart');
  assert.deepEqual(parts(f), [['sent']]); assert.equal(f.driver.calls.length, 1);
  quick(await second.stop());
});

for (const reports of ['fail', 'hang']) test(`SIGTERM while /delivered is unavailable (${reports}): the bridge still exits with 0 in time, and what was sent stays recorded`, async t => {
  const f = await processes(t, { reply: THREE, reports });
  f.driver.sendDelayMs = 500;
  const { code, signal, ms } = await (await sending(f, () => f.driver.calls.length === 1, 'the send')).stop();
  assert.deepEqual({ code, signal }, { code: 0, signal: null }); assert.ok(ms < (reports === 'fail' ? 2000 : 12000), `${ms} ms`);
  assert.deepEqual(statuses(f), { turns: ['partial'], sends: ['sent'] }); assert.equal(f.driver.calls.length, 1);
});

test('SIGTERM during a /send the driver never answers: exit after about 10 s, the record says sending, the next start makes it unknown, and nothing is sent again', async t => {
  const f = await processes(t);
  f.driver.sendResult('hang');
  const { code, signal, ms } = await (await sending(f, () => f.driver.calls.length === 1, 'the send')).stop();
  assert.deepEqual({ code, signal }, { code: 0, signal: null }); assert.ok(ms > 9000 && ms < 12000, `${ms} ms`);
  assert.deepEqual(statuses(f).sends, ['sending']);
  f.driver.sendResult('sent');
  const second = await restarted(f);
  assert.deepEqual(statuses(f), { turns: ['unknown'], sends: ['unknown'] });
  assert.equal(f.driver.calls.length, 1); assert.equal(f.driver.sent.length, 1);
  quick(await second.stop());
});

test('two messages answered by one turn, stopped during a /send the driver never answers: both are unknown after the restart, and neither is answered again', async t => {
  const f = await processes(t);
  f.driver.sendResult('hang');
  const { code } = await (await sending(f, () => f.driver.calls.length === 1, 'the send', ['第一条', '第二条'])).stop();
  assert.equal(code, 0); assert.equal(f.asked['/execute'].length, 1);
  assert.deepEqual(statuses(f), { turns: ['sending', 'sending'], sends: ['sending'] });
  f.driver.sendResult('sent');
  const second = await restarted(f);
  assert.deepEqual(statuses(f), { turns: ['unknown', 'unknown'], sends: ['unknown'] });
  assert.equal(f.asked['/execute'].length, 1); assert.equal(f.driver.calls.length, 1);
  quick(await second.stop());
});

test('two messages answered by one turn, stopped before anything was handed over: the next start answers them once, together', async t => {
  const f = await processes(t, { firstMs: 1500 });
  quick(await (await sending(f, () => f.asked['/execute'].length === 1, 'the reply', ['第一条', '第二条'])).stop());
  assert.deepEqual(statuses(f), { turns: ['processing', 'processing'], sends: [] });
  const second = f.start();
  await until(() => parts(f).length === 1, 'the answer after the restart');
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(f.asked['/execute'].length, 2); assert.equal(f.driver.calls.length, 1);
  assert.match(f.asked['/execute'][1].input.text, /第一条[^]*第二条/);
  assert.deepEqual(statuses(f), { turns: ['sent', 'sent'], sends: ['sent'] });
  quick(await second.stop());
});

test('a stopped wait is no failure of the driver; events not begun when the stop came keep their place', async t => {
  const f = await fixture(t), stopping = new AbortController();
  const cursor = f.bridge.state.cursor;
  const waiting = f.bridge.pollEvents(25, stopping.signal);
  await until(() => f.driver.polls === 1, 'the long poll');
  stopping.abort();
  await assert.rejects(waiting, { code: 'DRIVER_ABORTED' });
  assert.equal(f.bridge.connected, true); assert.equal(f.bridge.state.cursor, cursor);
  f.say(OWNER, '一'); f.say(OWNER, '二');
  assert.deepEqual(await f.bridge.takeEvents(f.driver.events, stopping.signal), []);
  assert.equal(f.bridge.state.cursor, cursor); assert.equal(f.records().length, 0);
  await f.poll();
  assert.equal(f.bridge.state.cursor, cursor + 2); assert.equal(f.records().length, 2);
});
