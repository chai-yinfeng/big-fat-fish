import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { eventFromDriver, wechatRequestId, FACTS, LOW_CONFIDENCE } from '../source.js';
import { DriverClient } from '../driver-client.js';
import { forget } from '../dispatch-forget.js';
import { forgetRecords as forgetRecordsBy } from '../../channels/forget.js';
import { validate, load } from '../config.js';
import { startFakeDriver } from './fake-driver.mjs';
import { teardown } from './fixture.mjs';
import { SCREEN_OCR_MIN_CONFIDENCE } from '../../../authority/src/policies.js';

const temp = after => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-')); after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };

test('a text marked "may be misread" is exactly one Authority will not take as the person\'s own words', () => {
  assert.equal(LOW_CONFIDENCE, SCREEN_OCR_MIN_CONFIDENCE);
});

test('driver events: only remark-coded accounts, the exact eventId, a known kind; texts carry their confidence, the rest fixed lines', () => {
  const at = '2026-12-02T08:00:00.000Z', now = Date.parse(at);
  const text = eventFromDriver({ seq: 7, eventId: 'wechat:Z07:7', account: 'Z07', kind: 'text', text: ' 你好\r\n吃了吗 ', ocrConfidence: 0.91, at }, { now });
  assert.deepEqual(text.message.observation, { eventId: 'wechat:Z07:7', streamId: 'wechat:private:Z07', actorId: 'wechat:user:Z07', role: 'user', at: now, text: '你好\n吃了吗', origin: 'screen-ocr', confidence: 0.91 });
  assert.deepEqual([text.message.line, text.message.low, text.message.chars], ['你好\n吃了吗', false, 6]);
  const low = eventFromDriver({ seq: 8, eventId: 'wechat:Z07:8', account: 'Z07', kind: 'text', text: '好', ocrConfidence: LOW_CONFIDENCE - 0.01, at }, { now });
  assert.equal(low.message.line, `好\n${FACTS.lowConfidence}`);
  // A confidence outside 0..1 is no confidence (and counts as low); a bad time is the bridge's clock.
  const odd = eventFromDriver({ seq: 9, eventId: 'wechat:Z07:9', account: 'Z07', kind: 'text', text: '好', ocrConfidence: 7, at: 'yesterday' }, { now: 5 });
  assert.deepEqual([odd.message.observation.confidence, odd.message.low, odd.at], [undefined, true, 5]);
  assert.deepEqual(eventFromDriver({ seq: 3, eventId: 'wechat:Z01:3', account: 'Z01', kind: 'gap', at }, { now }), { seq: 3, account: 'Z01', kind: 'gap', at: now, fact: FACTS.gap });
  assert.equal(eventFromDriver({ seq: 4, eventId: 'wechat:Z01:4', account: 'Z01', kind: 'voice', voiceSeconds: 61, at }).message.line, '[对方发了一条语音，未转写]');
  assert.deepEqual(eventFromDriver({ seq: 5, eventId: 'wechat:*:5', account: '*', kind: 'gap', at }, { now }), { seq: 5, account: '*', kind: 'gap', at: now, fact: FACTS.gapAll, channelWide: true });
  for (const kind of ['text', 'image', 'recall']) assert.equal(eventFromDriver({ seq: 5, eventId: 'wechat:*:5', account: '*', kind, text: 'x', at }), null, kind);
  for (const bad of [null, [], { seq: 0, eventId: 'wechat:Z01:0', account: 'Z01', kind: 'text', text: 'x' }, { seq: 1, eventId: 'wechat:Z01:2', account: 'Z01', kind: 'text', text: 'x' }, { seq: 1, eventId: 'wechat:妈妈:1', account: '妈妈', kind: 'text', text: 'x' },
    { seq: 1, eventId: 'wechat:Z01:1', account: 'Z01', kind: 'link' }, { seq: 1, eventId: 'wechat:Z01:1', account: 'Z01', kind: 'text', text: 'x'.repeat(4001) }, { seq: 1.5, eventId: 'wechat:Z01:1.5', account: 'Z01', kind: 'image' }]) assert.equal(eventFromDriver(bad), null, JSON.stringify(bad)?.slice(0, 80));
  assert.match(wechatRequestId({ streamId: 'wechat:private:Z01', eventId: 'wechat:Z01:1' }), /^wechat-message-[a-f0-9]{64}$/);
});

test('the driver client speaks DRIVER-API.md to a driver and refuses answers of another shape', async t => {
  const after = teardown(t), dir = temp(after), socketPath = path.join(dir, 'd.sock'), driver = await startFakeDriver({ socketPath, seq: 5 });
  after(() => driver.close());
  const client = new DriverClient({ socketPath });
  assert.deepEqual(await client.health(), { ok: true, version: 'fake-0', files: false });
  assert.equal((await client.state()).lastEventSeq, 5);
  const event = driver.inject({ account: 'Z01', kind: 'image' });
  assert.deepEqual(await client.events({ after: 5, wait: 0 }), { events: [event], lastEventSeq: 6 });
  // A long poll answers as soon as something comes.
  const waiting = client.events({ after: 6, wait: 5 }); setTimeout(() => driver.inject({ account: 'Z01', kind: 'card' }), 20);
  assert.equal((await waiting).events[0].kind, 'card');
  assert.deepEqual(await client.send({ account: 'Z01', text: '好', sendId: 'a'.repeat(32) }), { sendId: 'a'.repeat(32), status: 'sent' });
  driver.sendResult({ status: 'failed', reason: 'mismatch' });
  // The same sendId again: the first result, nothing typed again.
  assert.deepEqual(await client.send({ account: 'Z01', text: '好', sendId: 'a'.repeat(32) }), { sendId: 'a'.repeat(32), status: 'sent' });
  assert.deepEqual(await client.send({ account: 'Z01', text: '好', sendId: 'b'.repeat(32) }), { sendId: 'b'.repeat(32), status: 'failed', reason: 'mismatch' });
  assert.equal(driver.sent.length, 1); assert.equal(driver.calls.length, 3);
  driver.setState('POPUP'); driver.sendResult('sent');
  assert.deepEqual(await client.send({ account: 'Z01', text: '好', sendId: 'c'.repeat(32) }), { sendId: 'c'.repeat(32), status: 'failed', reason: 'not_logged_in' });
  for (const bad of [{ after: -1 }, { after: 0, wait: 31 }, { after: 0.5 }]) await assert.rejects(client.events(bad), { code: 'DRIVER_REQUEST_INVALID' });
  await assert.rejects(client.send({ account: 'Z01', text: '好', sendId: 'short' }), { code: 'DRIVER_UNAVAILABLE' });
  assert.throws(() => new DriverClient({ socketPath: 'relative.sock' }), { code: 'WECHAT_DRIVER_CONFIG' });
  await driver.close();
  await assert.rejects(client.state(), { code: 'DRIVER_UNAVAILABLE' });
});

test('forgetting the bridge\'s records: in its process and offline, tombstones only, the same plan again changes nothing', t => {
  const forgetRecords = (records, sourceEvents) => forgetRecordsBy(records, sourceEvents, wechatRequestId);
  const base = temp(teardown(t)), file = path.join(base, 'wechat-data/dispatch.json');
  const source = { streamId: 'wechat:private:Z01', eventId: 'wechat:Z01:4' }, id = wechatRequestId(source);
  const records = { [id]: { status: 'sent', receipts: ['x'] }, keep: { status: 'sent' } };
  assert.equal(forgetRecords(records, [source]), 1); assert.deepEqual(records[id], { status: 'forgotten' });
  assert.throws(() => forgetRecords(records, [{ streamId: 1 }]), { code: 'EXECUTION_PLAN_INVALID' });
  const inside = (root, candidate) => { assert.ok(candidate.startsWith(root + path.sep)); return candidate; };
  assert.deepEqual(forget({ sourceEvents: [source] }, { base, inside }), { dispatchForgotten: 0 });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ cursor: 3, records: { [id]: { status: 'sent' }, keep: { status: 'sent' } }, sends: {} }));
  assert.deepEqual(forget({ sourceEvents: [source] }, { base, inside, dryRun: true }), { dispatchForgotten: 1 });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).records[id].status, 'sent');
  assert.deepEqual(forget({ sourceEvents: [source] }, { base, inside }), { dispatchForgotten: 1 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).records, { [id]: { status: 'forgotten' }, keep: { status: 'sent' } });
});

const GOOD = { authority: { socketPath: '/a.sock', tokenFile: '/a.token' }, conversation: { socketPath: '/c.sock', tokenFile: '/c.token' }, controlSocket: '/w/control.sock', driverSocket: '/w/driver.sock', operatorTokenHash: 'a'.repeat(64), settingsFile: '/w/settings.json', stateFile: '/w/dispatch.json' };
test('wechat-bridge.json: required keys and ranges; unknown keys left out (refused when strict); the example file is valid', t => {
  assert.deepEqual(validate(GOOD), { config: GOOD, unknown: [] });
  assert.deepEqual(validate({ ...GOOD, extra: 1, pacing: { burstQuietMs: 1000, odd: 1 } }).unknown, ['extra', 'pacing.odd']);
  for (const bad of [{ driverSocket: 'relative' }, { operatorTokenHash: 'x' }, { authority: null }, { initiationPollMs: 10 }, { sendHoldMs: -1 }, { pacing: { burstQuietMs: -1 } }]) assert.throws(() => validate({ ...GOOD, ...bad }), { code: 'CONFIG_INVALID' }, JSON.stringify(bad));
  for (const key of ['controlSocket', 'driverSocket', 'settingsFile', 'stateFile']) { const { [key]: _, ...rest } = GOOD; assert.throws(() => validate(rest), { code: 'CONFIG_INVALID' }, key); }
  const example = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../wechat-bridge.example.json', import.meta.url)), 'utf8'));
  assert.deepEqual(validate(example).unknown, []);
  const dir = temp(teardown(t)), file = path.join(dir, 'wechat-bridge.json');
  fs.writeFileSync(file, JSON.stringify({ ...GOOD, extra: 1 }), { mode: 0o600 });
  const warned = []; assert.deepEqual(load(file, { warn: line => warned.push(line) }), GOOD); assert.deepEqual(warned, ['wechat-bridge.json: ignoring unknown keys extra']);
  assert.throws(() => load(file, { strict: true }), { code: 'CONFIG_UNKNOWN_KEY' });
  fs.chmodSync(file, 0o644); assert.throws(() => load(file), { code: 'CONFIG_PERMISSIONS' });
});

test('main.mjs without its configuration file (not prepared yet) stays up idle and stops cleanly', async t => {
  const after = teardown(t), dir = temp(after);
  const child = spawn(process.execPath, [fileURLToPath(new URL('../main.mjs', import.meta.url)), '--config', path.join(dir, 'wechat-bridge.json')], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise(resolve => child.once('exit', resolve)); after(() => { child.kill('SIGKILL'); return exited; });
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
  for (let i = 0; i < 200 && !stderr.includes('idle'); i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(stderr, 'WeChat transport not configured yet (no wechat-bridge.json); idle until restarted.\n');
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(child.exitCode, null);
  child.kill('SIGTERM');
  assert.equal(await new Promise(resolve => child.once('exit', code => resolve(code))), 0);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('main.mjs starts on its configuration and answers only the operator on its control socket', async t => {
  const after = teardown(t), dir = temp(after), token = randomBytes(32).toString('base64url'), driverSocket = path.join(dir, 'driver.sock'), controlSocket = path.join(dir, 'control.sock');
  const driver = await startFakeDriver({ socketPath: driverSocket }); after(() => driver.close());
  for (const name of ['authority.token', 'caller.token']) fs.writeFileSync(path.join(dir, name), randomBytes(32).toString('base64url') + '\n', { mode: 0o600 });
  const config = path.join(dir, 'wechat-bridge.json');
  fs.writeFileSync(config, JSON.stringify({ ...GOOD, authority: { socketPath: path.join(dir, 'none.sock'), tokenFile: path.join(dir, 'authority.token') }, conversation: { socketPath: path.join(dir, 'none2.sock'), tokenFile: path.join(dir, 'caller.token') },
    controlSocket, driverSocket, operatorTokenHash: createHash('sha256').update(token).digest('hex'), settingsFile: path.join(dir, 'settings.json'), stateFile: path.join(dir, 'dispatch.json') }), { mode: 0o600 });
  const child = spawn(process.execPath, [fileURLToPath(new URL('../main.mjs', import.meta.url)), '--config', config], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise(resolve => child.once('exit', resolve)); after(() => { child.kill('SIGKILL'); return exited; });
  await new Promise((resolve, reject) => { child.stdout.on('data', chunk => { if (String(chunk).includes('ready')) resolve(); }); child.once('exit', code => reject(new Error('exited ' + code))); });
  const call = (route, auth, body) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: controlSocket, path: route, method: body ? 'POST' : 'GET', headers: { authorization: auth } }, res => { let raw = ''; res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw) })); });
    req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  assert.equal((await call('/wechat/people', 'Bearer ' + 'x'.repeat(43))).status, 401);
  assert.deepEqual(await call('/wechat/people', 'Bearer ' + token), { status: 200, body: { ok: true, value: { admitted: 0, active: 0, waiting: 0, conversationsQueued: 0 } } });
  // Configuring needs Authority (here unreachable): refused, nothing written.
  assert.equal((await call('/wechat', 'Bearer ' + token, { ownerAccount: 'Z00' })).status, 409);
  assert.equal(fs.existsSync(path.join(dir, 'settings.json')), false);
  assert.equal(fs.statSync(controlSocket).mode & 0o777, 0o600);
  // It has read the driver: the cursor is set at the driver's newest event.
  for (let i = 0; i < 100 && !fs.existsSync(path.join(dir, 'dispatch.json')); i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'dispatch.json'), 'utf8')).cursor, 0);
});
