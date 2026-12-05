import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { Authority } from '../src/engine.js';
import { opaquePerson } from '../src/context.js';
import { createAuthorityServer } from '../src/server.js';
import { createOperatorServer } from '../src/operator.js';
import { createModelControlClient } from '../src/model-control.js';
import { createModelGateway } from '../../model-gateway/server.mjs';

// Visibly fake accounts: 12 digits starting with 9999.
const SELF = '999900000001', OWNER = '999900000002', A = '999900000011', B = '999900000012';
const admit = uid => ({ uid, actorId: `qq:${SELF}:user:${uid}`, streamId: `qq:${SELF}:private:${uid}` });
const stream = uid => `qq:${SELF}:private:${uid}`;
const DAY = 86400000;
const hash = value => createHash('sha256').update(value).digest('hex');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-limits-'));
  // 2027-01-15 16:00 in Beijing (a Friday, peak price): outside the quiet hours.
  const clock = { now: 1_800_000_000_000 };
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' }); a.registerCapability({ id: 'wechat', policy: 'conversation.v1' }); a.registerCapability({ id: 'reader', policy: 'learning.v1' });
  a.bindActor({ capabilityId: 'qq', externalActorId: `qq:${SELF}:user:${OWNER}`, personId: 'person:owner' });
  a.bindStream({ capabilityId: 'qq', streamId: stream(OWNER), personId: 'person:owner', audience: 'private' });
  a.admitPerson('qq', admit(A)); a.admitPerson('qq', admit(B));
  a.bindActor({ capabilityId: 'wechat', externalActorId: 'wechat:user:Z01', personId: 'person:wechat:Z01' });
  a.bindStream({ capabilityId: 'wechat', streamId: 'wechat:private:Z01', personId: 'person:wechat:Z01', audience: 'private' });
  a.enableGroup({ capabilityId: 'qq', streamId: `qq:${SELF}:group:777` });
  const decisions = () => JSON.parse(a.store.db.prepare("SELECT value FROM metadata WHERE key='ownerDecisions'").get()?.value ?? '[]');
  const tagOf = uid => a.context('qq', { streamId: stream(uid), query: '', budgetChars: 1 }).scope.spendTag;
  return { a, clock, root, decisions, tagOf };
}

test('a cap report: one notice to the owner a Beijing day, whichever conversation reported it; an older release\'s decisions are left as they are', t => {
  const { a, clock, decisions } = fixture(t);
  // What an older release kept: not read, not changed.
  const old = [{ id: 'old-1', kind: 'person_share', day: '2027-01-15', personId: `person:qq:${A}`, status: 'open', createdAt: clock.now - 1000, noticed: false }];
  a.store.db.prepare("INSERT INTO metadata(key,value) VALUES('ownerDecisions',?)").run(JSON.stringify(old));
  assert.deepEqual(a.limitsHit('qq', { streamId: stream(A), kind: 'budget_exhausted' }), { recorded: true });
  assert.deepEqual(a.limitsHit('qq', { streamId: stream(OWNER), kind: 'budget_exhausted' }), { recorded: false });
  assert.deepEqual(a.limitsHit('wechat', { streamId: 'wechat:private:Z01', kind: 'budget_exhausted' }), { recorded: false });
  // One notice, to the owner's own conversation, the code its only content.
  const handed = [];
  for (let i = 0; i < 3; i++) { const { initiation } = a.initiationNext('qq'); if (!initiation) break; handed.push(initiation); a.initiationAck('qq', { id: initiation.id, outcome: 'sent' }); }
  assert.deepEqual(handed.map(item => [item.kind, item.notice, item.streamId, item.fields ?? null]), [['notice', 'budget_exhausted', stream(OWNER), null]]);
  // The next Beijing day: a new report is a new notice.
  clock.now += DAY;
  assert.deepEqual(a.limitsHit('qq', { streamId: stream(B), kind: 'budget_exhausted' }), { recorded: true });
  assert.equal(a.initiationNext('qq').initiation.notice, 'budget_exhausted');
  assert.deepEqual(decisions(), old);
  // Nothing of it reaches her context or the operator's list of requests beyond the code.
  assert.ok(!JSON.stringify(a.initiationLog()).includes(A));
});

test('a cap report names only a conversation of the caller\'s own channel; a person\'s share and a name are no longer reported', t => {
  const { a } = fixture(t);
  for (const [capabilityId, input, code] of [
    ['qq', { streamId: 'wechat:private:Z01', kind: 'budget_exhausted' }, 'FORBIDDEN'], ['reader', { streamId: stream(A), kind: 'budget_exhausted' }, 'FORBIDDEN'],
    ['nobody', { streamId: stream(A), kind: 'budget_exhausted' }, 'FORBIDDEN'], ['qq', { streamId: stream('999900000099'), kind: 'budget_exhausted' }, 'FORBIDDEN'],
    ['qq', { streamId: stream(A), kind: 'person_share' }, 'VALIDATION_ERROR'], ['qq', { streamId: stream(A), kind: 'budget_restricted' }, 'VALIDATION_ERROR'],
    ['qq', { streamId: stream(A) }, 'VALIDATION_ERROR'], ['qq', { streamId: stream(A), kind: 'budget_exhausted', name: '小明' }, 'VALIDATION_ERROR'],
  ]) assert.throws(() => a.limitsHit(capabilityId, input), { code }, JSON.stringify([capabilityId, input]));
  assert.deepEqual(a.initiationNext('qq'), { initiation: null, reason: 'idle' });
});

test('spend by person: today\'s tags matched to the people Authority knows; nobody untagged, another day or an unknown tag is anybody\'s', t => {
  const { a, clock, tagOf } = fixture(t);
  const label = uid => opaquePerson(`person:qq:${uid}`);
  // No tag made yet: everyone is at nothing, all of it is the rest.
  assert.deepEqual(a.spendByPerson({ day: '2027-01-15', capYuan: 5, totalYuan: 0.5, tags: [{ tag: 'Q'.repeat(22), yuan: 0.1 }] }).people.map(row => row.yuan), [0, 0, 0]);
  const tagA = tagOf(A), unknown = 'U'.repeat(22);
  const view = { day: '2027-01-15', capYuan: 5, totalYuan: 3.5, tags: [{ tag: tagA, yuan: 2 }, { tag: unknown, yuan: 0.25 }] };
  const spend = a.spendByPerson(view);
  assert.deepEqual(spend, { day: '2027-01-15', capYuan: 5, totalYuan: 3.5, unmatchedYuan: 0.25, rest: 1.25,
    people: [{ personId: `person:qq:${A}`, label: label(A), yuan: 2, percentOfCap: 40 },
      ...[[`person:qq:${B}`, label(B)], ['person:wechat:Z01', opaquePerson('person:wechat:Z01')]].sort((x, y) => x[1] < y[1] ? -1 : 1).map(([personId, l]) => ({ personId, label: l, yuan: 0, percentOfCap: 0 }))] });
  // Never the owner, never her, never a group.
  assert.equal(spend.people.some(row => ['person:owner', 'person:self'].includes(row.personId) || row.personId.startsWith('group:')), false);
  // The gateway's day decides which tags: yesterday's tag is nobody today.
  clock.now += DAY;
  assert.equal(a.spendByPerson(view).people[0].yuan, 2, 'the view names its own day');
  assert.deepEqual(a.spendByPerson({ ...view, day: '2027-01-16' }).people.map(row => row.yuan), [0, 0, 0]);
  assert.equal(a.spendByPerson({ ...view, day: '2027-01-16' }).unmatchedYuan, 2.25);
  // An older gateway's extra fields change nothing.
  assert.deepEqual(a.spendByPerson({ ...view, personPercent: 40, tags: view.tags.map(row => ({ ...row, grants: 0, over: true })) }).people[0], spend.people[0]);
  // Not a view: no numbers.
  for (const bad of [null, {}, { ...view, day: 'today' }, { ...view, capYuan: 0 }, { ...view, tags: [{ tag: 'short', yuan: 1 }] }, { ...view, tags: [{ tag: tagA, yuan: -1 }] }]) assert.equal(a.spendByPerson(bad), null);
});

test('operator: a person past the old per-person share is still answered and counted by person; only the day\'s cap stops anyone, and the owner hears of it once', async t => {
  const { a, clock, root, tagOf } = fixture(t);
  const operatorToken = 'operator'.repeat(6), inferenceToken = 'inference'.repeat(6), capabilityToken = 'capability'.repeat(4);
  await fs.promises.writeFile(path.join(root, 'model.json'), JSON.stringify({ model: 'deepseek-flash', apiKey: 'synthetic-key-not-a-real-secret' }), { mode: 0o600 });
  // Every call costs ¥0.01 at peak (1000 input tokens missed, 1000 output).
  const gateway = createModelGateway({ settingsFile: path.join(root, 'model.json'), inferenceSocket: path.join(root, 'infer.sock'), controlSocket: path.join(root, 'control.sock'), inferenceTokenHash: hash(inferenceToken), operatorTokenHash: hash(operatorToken),
    clock: () => clock.now, worldStatus: () => a.worldStatus(), fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: 'MOCK' } }], usage: { prompt_tokens: 1000, completion_tokens: 1000 } })) });
  await gateway.start();
  const app = createAuthorityServer({ authority: a, socketPath: path.join(root, 'api.sock'), credentials: [{ hash: hash(capabilityToken), role: 'capability', capabilityId: 'qq' }] });
  const operator = createOperatorServer({ authority: a, socketPath: path.join(root, 'op.sock'), tokenHash: hash(operatorToken), origins: [], modelControl: createModelControlClient(path.join(root, 'control.sock')) });
  await app.start(); await operator.start();
  t.after(async () => { await operator.close(); await app.close(); await gateway.close(); });
  const call = (socket, token, route, body, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(root, socket), path: route, method: body === undefined ? 'GET' : 'POST', agent: false, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers } }, res => { let raw = ''; res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve({ status: res.statusCode, raw, ...JSON.parse(raw) })); });
    req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const op = (route, body) => call('op.sock', operatorToken, route, body);
  const chat = tag => call('infer.sock', inferenceToken, '/v1/chat/completions', { model: 'deepseek', messages: [{ role: 'user', content: 'synthetic' }], stream: false }, tag ? { 'x-companion-person': tag } : {});
  // Only the cap is a setting; the old per-person share is refused as a field.
  assert.equal((await op('/spend/settings', { dailyCapYuan: 0.75, personPercent: 1 })).status, 400);
  assert.equal((await op('/spend/settings', { dailyCapYuan: 0.75 })).status, 200);
  // Three calls of one person: four times the old 1% share, all answered.
  const tagA = tagOf(A);
  for (let i = 0; i < 3; i++) assert.equal((await chat(tagA)).status, 200);
  assert.equal((await chat()).status, 200);
  const people = await op('/spend/people');
  assert.equal(people.status, 200);
  assert.deepEqual(people.value.people[0], { personId: `person:qq:${A}`, label: opaquePerson(`person:qq:${A}`), yuan: 0.03, percentOfCap: 4 });
  assert.deepEqual([people.value.totalYuan, people.value.rest, people.value.unmatchedYuan], [0.04, 0.01, 0]);
  // The console never sees a tag, whichever route; the decisions, the grant and the daily count limits are gone.
  for (const route of ['/spend', '/world', '/spend/people']) assert.doesNotMatch((await op(route)).raw, new RegExp(tagA), route);
  assert.equal((await op('/owner/decisions')).status, 404);
  for (const [route, body] of [['/owner/decisions/decide', { id: 'x', decision: 'grant' }], ['/usage/limits', { limits: { web: 1 } }]]) assert.equal((await op(route, body)).status, 404, route);
  // The cap used up: everyone stops, the person tagged or not.
  await op('/spend/settings', { dailyCapYuan: 0.04 });
  assert.deepEqual([(await chat(tagA)).error.code, (await chat()).error.code], ['BUDGET_EXHAUSTED', 'BUDGET_EXHAUSTED']);
  // The bridge reports it with its own channel's credential: the answer says nothing more, and the owner is told once.
  const hit = await call('api.sock', capabilityToken, '/v1/limits/hit', { streamId: stream(A), kind: 'budget_exhausted' });
  assert.deepEqual([hit.status, hit.value], [200, { recorded: true }]);
  assert.deepEqual((await call('api.sock', capabilityToken, '/v1/limits/hit', { streamId: stream(B), kind: 'budget_exhausted' })).value, { recorded: false });
  assert.equal((await call('api.sock', capabilityToken, '/v1/limits/hit', { streamId: stream(A), kind: 'person_share' })).status, 400);
  assert.equal((await call('api.sock', capabilityToken, '/v1/limits/hit', { streamId: 'wechat:private:Z01', kind: 'budget_exhausted' })).status, 403);
  assert.equal((await call('api.sock', operatorToken, '/v1/limits/hit', { streamId: stream(A), kind: 'budget_exhausted' })).status, 401);
  const notices = a.initiationLog().items.filter(item => item.kind === 'notice');
  assert.deepEqual(notices.map(item => [item.source, item.status]), [['limit', 'waiting']]);
  assert.equal(a.initiationNext('qq').initiation.notice, 'budget_exhausted');
});

test('operator: the spend status passed through loses any tag; without the gateway, spend by person is unavailable', async t => {
  const { a, root } = fixture(t);
  const token = 'operator'.repeat(6), asked = [];
  const modelControl = async route => {
    asked.push(route);
    if (route === '/spend') return { capYuan: 5, percent: 1, tags: [{ tag: 'T'.repeat(22) }], byPerson: { ['T'.repeat(22)]: 1 }, grants: { ['T'.repeat(22)]: 1 } };
    if (route === '/model') return { configured: true };
    throw Object.assign(new Error('Model operation failed'), { statusCode: 503 });
  };
  const operator = createOperatorServer({ authority: a, socketPath: path.join(root, 'op.sock'), tokenHash: hash(token), origins: [], modelControl });
  await operator.start(); t.after(() => operator.close());
  const op = (route, body) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(root, 'op.sock'), path: route, method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, res => { let raw = ''; res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve({ status: res.statusCode, raw, ...JSON.parse(raw) })); });
    req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const spend = await op('/spend');
  assert.deepEqual(spend.value, { capYuan: 5, percent: 1 });
  assert.deepEqual((await op('/world')).value.spend, { capYuan: 5, percent: 1 });
  assert.doesNotMatch((await op('/world')).raw, /TTTTTTTTTTTTTTTTTTTTTT/);
  assert.equal((await op('/spend/people')).status, 503);
  assert.ok(!asked.includes('/spend/grant'));
});

test('a cap notice waits through the quiet hours and for a bridge, within its Beijing day; once handed out it never goes again', t => {
  const { a, clock } = fixture(t);
  const HOUR = 3600000, MINUTE = 60000, base = clock.now; // 2027-01-15 16:00 in Beijing
  // In the quiet hours (02:00): held, nothing handed out; at 08:01 it goes, once.
  clock.now = base + 10 * HOUR;
  a.limitsHit('qq', { streamId: stream(A), kind: 'budget_exhausted' });
  assert.deepEqual(a.initiationNext('qq'), { initiation: null, reason: 'idle' });
  clock.now = base + 15 * HOUR + 59 * MINUTE;
  assert.deepEqual(a.initiationNext('qq'), { initiation: null, reason: 'idle' });
  clock.now = base + 16 * HOUR + MINUTE;
  const { initiation } = a.initiationNext('qq');
  assert.deepEqual([initiation.kind, initiation.notice, initiation.fields], ['notice', 'budget_exhausted', undefined]);
  a.initiationAck('qq', { id: initiation.id, outcome: 'unknown' });
  assert.deepEqual(a.initiationNext('qq'), { initiation: null, reason: 'idle' });
  // Late in another day (23:40, quiet): it does not cross into the next day.
  clock.now = base + 7 * HOUR + 40 * MINUTE + 48 * HOUR;
  a.limitsHit('qq', { streamId: stream(A), kind: 'budget_exhausted' });
  clock.now = base + 16 * HOUR + MINUTE + 48 * HOUR;
  assert.deepEqual(a.initiationNext('qq'), { initiation: null, reason: 'idle' });
  assert.equal(a.initiationLog().items[0].outcome, 'dropped:expired');
  // In the day with no bridge asking for two hours: still handed out when one asks.
  a.limitsHit('qq', { streamId: stream(OWNER), kind: 'budget_exhausted' });
  clock.now += 2 * HOUR;
  const late = a.initiationNext('qq').initiation;
  assert.deepEqual([late.kind, late.notice, late.fields], ['notice', 'budget_exhausted', undefined]);
  a.initiationAck('qq', { id: late.id, outcome: 'sent' });
  assert.deepEqual(a.initiationNext('qq'), { initiation: null, reason: 'idle' });
  // A held notice does not stand in the way of anything else, and only the bridge of its channel gets it.
  clock.now = base + 10 * HOUR + 3 * 24 * HOUR;
  a.limitsHit('qq', { streamId: stream(B), kind: 'budget_exhausted' });
  assert.deepEqual(a.initiationNext('wechat'), { initiation: null, reason: 'idle' });
  assert.equal(a.initiationLog().items[0].status, 'waiting');
});

test('a fuse notice keeps its own rules: void in the quiet hours and after its fifteen minutes', t => {
  const { a, clock } = fixture(t);
  const HOUR = 3600000, base = clock.now;
  const put = (at, expiresAt) => {
    const row = a.store.db.prepare("SELECT value FROM metadata WHERE key='initiations'").get(), state = row ? JSON.parse(row.value) : { items: [] };
    state.items.push({ id: 'fuse-' + at, kind: 'notice', source: 'fuse', notice: 'fuse', capabilityId: 'qq', streamId: stream(OWNER), personId: 'person:owner', entityId: 'entity:big-fat-fish', memoryEpoch: 0, worldRevision: a.worldStatus().revision, createdAt: at, expiresAt, status: 'waiting' });
    a.store.db.prepare("INSERT INTO metadata(key,value) VALUES('initiations',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(state));
  };
  clock.now = base + 10 * HOUR; // 02:00
  put(clock.now, clock.now + 15 * 60000);
  assert.deepEqual(a.initiationNext('qq'), { initiation: null, reason: 'idle' });
  assert.equal(a.initiationLog().items[0].outcome, 'dropped:quiet_hours');
  clock.now = base + 18 * HOUR; // 10:00
  put(clock.now, clock.now + 15 * 60000);
  clock.now += 16 * 60000;
  assert.deepEqual(a.initiationNext('qq'), { initiation: null, reason: 'idle' });
  assert.equal(a.initiationLog().items[0].outcome, 'dropped:expired');
});
