import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { Authority } from '../src/engine.js';
import { createAuthorityServer } from '../src/server.js';
import { createOperatorServer } from '../src/operator.js';
import { AuthorityClient } from '../src/client.js';
import { CEILINGS, CEILING_DAYS, CEILING_NAMES, ceilingLine } from '../src/ceilings.js';
import { renderContinuation, renderPortrait, renderProfile } from '../src/context.js';

const DAY = 86400000;
const hash = value => createHash('sha256').update(value).digest('hex');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-ceilings-'));
  // 2027-01-15 16:00 in Beijing.
  const clock = { now: 1_800_000_000_000 }, lines = [];
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now, log: line => lines.push(line) });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { a, clock, root, lines };
}

test('the ceiling record: names, counts and times only, per Beijing day, the newest days kept; one log line with the numbers', t => {
  const { a, clock, lines } = fixture(t);
  assert.deepEqual(a.ceilingsView().rows, []);
  a.ceilingHit('context.profile', { skipped: 2, entries: 9 });
  a.ceilingHit('context.profile', { skipped: 1, entries: 9 });
  assert.deepEqual(lines, ['ceiling reached: context.profile skipped=2 entries=9', 'ceiling reached: context.profile skipped=1 entries=9']);
  // A name outside Authority's own list, met in process, writes nothing and never throws.
  a.ceilingHit('qq.inbound_text', { chars: 1 }); a.ceilingHit('nonsense');
  assert.equal(lines.length, 2);
  let view = a.ceilingsView();
  assert.equal(view.day, '2027-01-15'); assert.equal(view.keptDays, CEILING_DAYS);
  assert.deepEqual(view.rows, [{ name: 'context.profile', today: 2, days: 2, lastAt: new Date(clock.now).toISOString() }]);
  clock.now += DAY;
  a.ceilingHit('context.profile');
  view = a.ceilingsView();
  assert.deepEqual(view.rows.map(row => [row.name, row.today, row.days]), [['context.profile', 1, 3]]);
  // Only the newest CEILING_DAYS days are kept.
  for (let day = 0; day < CEILING_DAYS + 2; day++) { clock.now += DAY; a.ceilingHit('wake.essays', { essays: 1 }); }
  const stored = JSON.parse(a.store.db.prepare("SELECT value FROM metadata WHERE key='ceilings'").get().value);
  assert.equal(Object.keys(stored.days).length, CEILING_DAYS);
  view = a.ceilingsView();
  assert.deepEqual(view.rows.map(row => [row.name, row.today, row.days]), [['wake.essays', 1, CEILING_DAYS]]);
  // Nothing but names, counts and times is stored.
  assert.deepEqual(Object.keys(Object.values(stored.days)[0]), ['wake.essays']);
  assert.deepEqual(Object.keys(Object.values(Object.values(stored.days)[0])[0]).sort(), ['count', 'lastAt']);
});

test('reported ceilings: each party its own names; anything else is refused', t => {
  const { a } = fixture(t);
  assert.deepEqual(a.ceilingReport('channel', { name: 'qq.inbound_text' }), { recorded: true });
  assert.deepEqual(a.ceilingReport('maintenance', { name: 'consolidation.summary' }), { recorded: true });
  for (const [party, input] of [['channel', { name: 'consolidation.summary' }], ['maintenance', { name: 'qq.inbound_text' }], ['channel', { name: 'context.profile' }],
    ['channel', { name: 'qq.inbound_text', text: 'x' }], ['channel', {}], ['channel', { name: 7 }], ['room', { name: 'qq.inbound_text' }]])
    assert.throws(() => a.ceilingReport(party, input), { code: 'VALIDATION_ERROR' }, JSON.stringify([party, input]));
  assert.deepEqual(a.ceilingsView().rows.map(row => row.name).sort(), ['consolidation.summary', 'qq.inbound_text']);
  // Every name is unique, a short code, and on exactly one list.
  assert.equal(new Set(CEILING_NAMES).size, CEILING_NAMES.length);
  for (const name of CEILING_NAMES) assert.match(name, /^[a-z]+\.[a-z_]+$/);
  assert.equal(CEILING_NAMES.length, CEILINGS.authority.length + CEILINGS.maintenance.length + CEILINGS.content.length + CEILINGS.channel.length);
  assert.equal(ceilingLine('qq.inbound_text', { chars: 9000, max: 'x', 'bad key': 1 }), 'ceiling reached: qq.inbound_text chars=9000');
});

test('the routes: a channel and the memory worker report by name over their own credential', async t => {
  const { a, root } = fixture(t);
  const tokens = { capability: randomBytes(32).toString('hex'), maintenance: randomBytes(32).toString('hex'), admin: randomBytes(32).toString('hex') };
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  const socketPath = path.join(root, 'api.sock');
  const app = createAuthorityServer({ authority: a, socketPath, credentials: [
    { hash: hash(tokens.capability), role: 'capability', capabilityId: 'qq' }, { hash: hash(tokens.maintenance), role: 'maintenance', entityId: a.health().entityId }, { hash: hash(tokens.admin), role: 'admin' },
  ] });
  await app.start();
  t.after(() => app.close());
  const request = (url, credential, body) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method: 'POST', path: url, headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' } }, res => {
      let value = ''; res.on('data', chunk => { value += chunk; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(value) }));
    });
    req.on('error', reject); req.end(JSON.stringify(body));
  });
  assert.equal((await request('/v1/ceilings/hit', tokens.capability, { name: 'conversation.window' })).status, 200);
  assert.equal((await request('/v1/maintenance/ceilings/hit', tokens.maintenance, { name: 'memory.persona' })).status, 200);
  assert.equal((await request('/v1/ceilings/hit', tokens.capability, { name: 'memory.persona' })).status, 400);
  assert.equal((await request('/v1/ceilings/hit', tokens.capability, { name: 'conversation.window', text: 'x' })).status, 400);
  assert.equal((await request('/v1/ceilings/hit', tokens.maintenance, { name: 'conversation.window' })).status, 403);
  assert.equal((await request('/v1/maintenance/ceilings/hit', tokens.capability, { name: 'memory.persona' })).status, 403);
  assert.equal((await request('/v1/ceilings/hit', tokens.admin, { name: 'conversation.window' })).status, 403);
  assert.deepEqual(a.ceilingsView().rows.map(row => [row.name, row.today]).sort(), [['conversation.window', 1], ['memory.persona', 1]]);
});

test('the renderers say what did not fit', () => {
  const entry = (id, value) => ({ id, collection: 'facts', attribution: 'reported', key: 'MOCK', value, personId: 'person:x' });
  assert.equal(renderProfile([entry('a', 'x'.repeat(600)), entry('b', 'y'.repeat(600))]).skipped, 1);
  assert.equal(renderProfile([entry('a', 'x')]).skipped, undefined);
  const long = renderPortrait({ id: 'p', sentences: [{ text: '字'.repeat(2000) }] }, [entry('a', 'x')]);
  assert.equal(long.cut, true); assert.equal(long.skipped, 1);
  assert.equal(renderPortrait({ id: 'p', sentences: [{ text: 'MOCK' }] }).cut, undefined);
  const digest = (id, n) => ({ id, summary: 's'.repeat(n), toAt: 0 });
  assert.equal(renderContinuation([digest('a', 500), digest('b', 500)]).skipped, 1);
});

test('the operator reads the record (GET /ceilings) and cannot write it', async t => {
  const { a, root } = fixture(t);
  const token = randomBytes(32).toString('hex');
  const operator = createOperatorServer({ authority: a, socketPath: path.join(root, 'op.sock'), tokenHash: hash(token), origins: [] });
  await operator.start(); t.after(() => operator.close());
  const op = (route, body) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(root, 'op.sock'), path: route, method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, res => {
      let value = ''; res.on('data', chunk => { value += chunk; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(value) }));
    });
    req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  a.ceilingHit('wake.essays', { essays: 2 });
  const read = await op('/ceilings');
  assert.equal(read.status, 200);
  assert.deepEqual(read.body.value.rows.map(row => [row.name, row.today]), [['wake.essays', 1]]);
  assert.notEqual((await op('/ceilings', { name: 'wake.essays' })).status, 200);
});

test('ceilings the content service met come with its list of untold jobs, by name; a name that is not its own is passed over', async t => {
  const { a, root } = fixture(t), token = randomBytes(32).toString('hex');
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  const answers = [{ jobs: [], ceilings: ['task.run_time', 'qq.inbound_text', 7, 'task.output'] }, { jobs: [], ceilings: 'task.run_time' }, { jobs: [] }];
  const app = createAuthorityServer({ authority: a, socketPath: path.join(root, 'api.sock'), contentJobs: async () => answers.shift() ?? { jobs: [] }, credentials: [{ hash: hash(token), role: 'capability', capabilityId: 'qq' }] });
  await app.start(); t.after(() => app.close());
  const file = path.join(root, 'cap.token'); fs.writeFileSync(file, token, { mode: 0o600 });
  const client = new AuthorityClient({ socketPath: path.join(root, 'api.sock'), tokenFile: file });
  for (let n = 0; n < 3; n++) assert.equal((await client.initiationNext()).initiation, null);
  assert.deepEqual(a.ceilingsView().rows.map(row => [row.name, row.today]).sort(), [['task.output', 1], ['task.run_time', 1]]);
});
