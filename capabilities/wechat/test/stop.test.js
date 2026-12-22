import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeDriver } from './fake-driver.mjs';
import { fixture, OWNER } from './fixture.mjs';

const MAIN = fileURLToPath(new URL('../main.mjs', import.meta.url));
const until = async (check, what) => { for (let i = 0; i < 500; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 10)); } assert.fail('waited too long: ' + what); };

/** The bridge as its own process (main.mjs) against the fake driver, with an Authority and an executor that answer only
 * what one private turn needs. `stop()`: SIGTERM -> { code, signal, ms }. */
async function processes(t, { driver: withDriver = true } = {}) {
  // AF_UNIX paths are short (104 bytes on macOS).
  const dir = fs.realpathSync(fs.mkdtempSync('/tmp/wxs-')), file = name => path.join(dir, name);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const driver = withDriver ? await startFakeDriver({ socketPath: file('d.sock') }) : null;
  if (driver) t.after(() => driver.close());
  const answers = {
    '/v1/health': { world: { paused: false, revision: 1 } }, '/v1/context': { entityId: 'entity:test', memoryEpoch: 0 },
    '/v1/observations': { observationId: 'observation-1' }, '/v1/groups': { groups: [], callNames: [] }, '/execute': { text: '好' }, '/delivered': { recorded: true },
  };
  for (const name of ['a.sock', 'e.sock']) {
    const server = http.createServer((req, res) => {
      req.resume(); const value = answers[req.url];
      res.writeHead(value ? 200 : 404, { 'content-type': 'application/json' }); res.end(JSON.stringify(value ? { ok: true, value } : { ok: false }));
    });
    await new Promise(resolve => server.listen(file(name), resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
  }
  const write = (name, value) => fs.writeFileSync(file(name), value, { mode: 0o600 });
  write('token', 'x'.repeat(43)); write('settings.json', JSON.stringify({ ownerAccount: OWNER }));
  write('bridge.json', JSON.stringify({
    authority: { socketPath: file('a.sock'), tokenFile: file('token') }, conversation: { socketPath: file('e.sock'), tokenFile: file('token') },
    controlSocket: file('c.sock'), driverSocket: file('d.sock'), operatorTokenHash: '0'.repeat(64), settingsFile: file('settings.json'), stateFile: file('dispatch.json'),
    pacing: { burstQuietMs: 500, burstMaxWaitMs: 1000, gapBaseMs: 0, gapPerLogMs: 0, gapJitterMs: 0, gapMinMs: 0, gapMaxMs: 0, firstMinMs: 0, firstMaxMs: 0 },
  }));
  const start = () => {
    const child = spawn(process.execPath, [MAIN, '--config', file('bridge.json')], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
    const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
    t.after(() => { child.kill('SIGKILL'); return exited; });
    return { output: () => output, async stop() { const at = Date.now(); child.kill('SIGTERM'); return { ...await exited, ms: Date.now() - at }; } };
  };
  return { driver, start, state: () => JSON.parse(fs.readFileSync(file('dispatch.json'), 'utf8')) };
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

test('SIGTERM during a /send: the record says sending, the next start makes it unknown, and nothing is sent again', async t => {
  const f = await processes(t), first = f.start();
  await until(() => f.driver.polls === 1, 'the long poll');
  f.driver.sendResult('hang');
  f.driver.inject({ account: OWNER, kind: 'text', text: '在吗', ocrConfidence: 0.95 });
  await until(() => f.driver.calls.length === 1, 'the send');
  await until(() => f.driver.polls === 1, 'the long poll beside the send');
  quick(await first.stop());
  assert.deepEqual(Object.values(f.state().sends).map(send => send.status), ['sending']);
  f.driver.sendResult('sent');
  const second = f.start();
  // An event after the restart makes the bridge write its state; the old message must not be answered again meanwhile.
  await until(() => f.driver.polls === 1, 'the next long poll');
  const { seq } = f.driver.inject({ account: OWNER, kind: 'recall' });
  await until(() => f.state().cursor === seq, 'the event after the restart');
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.deepEqual(Object.values(f.state().sends).map(send => send.status), ['unknown']);
  assert.equal(f.driver.calls.length, 1); assert.equal(f.driver.sent.length, 1);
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
