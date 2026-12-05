import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { Authority } from '../src/engine.js';
import { opaquePerson } from '../src/context.js';
import { OWNER_DECISIONS_KEPT } from '../src/limits.js';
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

test('a limit report: Authority says who from its own binding, keeps one entry a person (or a kind) a Beijing day, and queues one notice to the owner', t => {
  const { a, clock, decisions } = fixture(t);
  assert.deepEqual(a.limitsHit('qq', { streamId: stream(A), kind: 'person_share', name: '小明' }), { recorded: true });
  assert.deepEqual(a.limitsHit('qq', { streamId: stream(A), kind: 'person_share', name: '别名' }), { recorded: false });
  assert.deepEqual(a.limitsHit('qq', { streamId: stream(B), kind: 'person_share' }), { recorded: true });
  // The day's cap: one entry whichever conversation reported it (the owner's own too).
  assert.deepEqual(a.limitsHit('qq', { streamId: stream(OWNER), kind: 'budget_exhausted' }), { recorded: true });
  assert.deepEqual(a.limitsHit('wechat', { streamId: 'wechat:private:Z01', kind: 'budget_exhausted' }), { recorded: false });
  assert.deepEqual(decisions().map(entry => [entry.kind, entry.personId ?? null, entry.status, entry.day]), [
    ['person_share', `person:qq:${A}`, 'open', '2027-01-15'], ['person_share', `person:qq:${B}`, 'open', '2027-01-15'], ['budget_exhausted', null, 'open', '2027-01-15']]);
  // One notice each, to the owner's own conversation, the label the only field: the name the bridge gave (if any) and
  // the QQ number of Authority's own binding; nothing else of anyone.
  const handed = [];
  for (let i = 0; i < 4; i++) { const { initiation } = a.initiationNext('qq'); if (!initiation) break; handed.push(initiation); a.initiationAck('qq', { id: initiation.id, outcome: 'sent' }); }
  assert.deepEqual(handed.map(item => [item.kind, item.notice, item.streamId, item.fields ?? null]), [
    ['notice', 'person_share', stream(OWNER), { label: `小明（QQ ${A}）` }], ['notice', 'person_share', stream(OWNER), { label: `QQ ${B}` }], ['notice', 'budget_exhausted', stream(OWNER), null]]);
  // The next Beijing day: yesterday's open entries expire, and a new report is a new entry with a new notice.
  clock.now += DAY;
  assert.deepEqual(a.limitsHit('qq', { streamId: stream(A), kind: 'person_share' }), { recorded: true });
  assert.deepEqual(decisions().map(entry => entry.status), ['expired', 'expired', 'expired', 'open']);
  assert.equal(a.initiationNext('qq').initiation.fields.label, `QQ ${A}`);
});

test('a limit report\'s name: cleaned and cut for the notice, kept in the entry for the console; on WeChat the remark code; never in her context or the operator\'s request log', t => {
  const { a, decisions } = fixture(t);
  a.limitsHit('qq', { streamId: stream(A), kind: 'person_share', name: ` 小\u0000明\u202e\n的${'长'.repeat(40)}` });
  a.limitsHit('qq', { streamId: stream(B), kind: 'person_share', name: '\u0007\u200b ' });
  a.limitsHit('wechat', { streamId: 'wechat:private:Z01', kind: 'person_share' });
  const name = `小 明 的${'长'.repeat(11)}`;
  assert.equal([...name].length, 16);
  assert.deepEqual(decisions().map(entry => [entry.personId, entry.name ?? null]), [[`person:qq:${A}`, name], [`person:qq:${B}`, null], ['person:wechat:Z01', 'Z01']]);
  const view = a.ownerDecisions(null).decisions;
  assert.deepEqual(view.map(entry => [entry.label, entry.name ?? null]), [[opaquePerson('person:wechat:Z01'), 'Z01'], [opaquePerson(`person:qq:${B}`), null], [opaquePerson(`person:qq:${A}`), name]]);
  const labels = [];
  for (let i = 0; i < 2; i++) { const { initiation } = a.initiationNext('qq'); labels.push(initiation.fields.label); a.initiationAck('qq', { id: initiation.id, outcome: 'sent' }); }
  // The WeChat person's notice goes to the owner's conversation, here on QQ.
  const { initiation } = a.initiationNext('qq'); labels.push(initiation.fields.label);
  assert.deepEqual(labels, [`${name}（QQ ${A}）`, `QQ ${B}`, 'Z01（微信）']);
  assert.ok(labels.every(label => [...label].length <= 48));
  // Her context and the operator's list of requests carry no name and no account.
  const context = JSON.stringify(a.context('qq', { streamId: stream(OWNER), query: '小明', budgetChars: 4000 })), log = JSON.stringify(a.initiationLog());
  for (const value of [context, log]) assert.ok(!value.includes(name) && !value.includes(A) && !value.includes('Z01（'), value.slice(0, 200));
  // A name is a short string, and only with a share.
  for (const input of [{ streamId: stream(A), kind: 'person_share', name: 3 }, { streamId: stream(A), kind: 'person_share', name: 'x'.repeat(65) }, { streamId: stream(A), kind: 'budget_exhausted', name: '小明' }])
    assert.throws(() => a.limitsHit('qq', input), { code: 'VALIDATION_ERROR' }, JSON.stringify(input).slice(0, 80));
});

test('a limit report names only a conversation of the caller\'s own channel; a share is only another person\'s private conversation', t => {
  const { a, decisions } = fixture(t);
  for (const [capabilityId, input, code] of [
    ['wechat', { streamId: stream(A), kind: 'person_share' }, 'FORBIDDEN'], ['qq', { streamId: 'wechat:private:Z01', kind: 'budget_exhausted' }, 'FORBIDDEN'],
    ['reader', { streamId: stream(A), kind: 'person_share' }, 'FORBIDDEN'], ['nobody', { streamId: stream(A), kind: 'person_share' }, 'FORBIDDEN'],
    ['qq', { streamId: stream(OWNER), kind: 'person_share' }, 'FORBIDDEN'], ['qq', { streamId: `qq:${SELF}:group:777`, kind: 'person_share' }, 'FORBIDDEN'],
    ['qq', { streamId: 'qq:self', kind: 'person_share' }, 'FORBIDDEN'], ['qq', { streamId: stream('999900000099'), kind: 'budget_exhausted' }, 'FORBIDDEN'],
    ['qq', { streamId: stream(A), kind: 'budget_restricted' }, 'VALIDATION_ERROR'], ['qq', { streamId: stream(A) }, 'VALIDATION_ERROR'],
    ['qq', { streamId: stream(A), kind: 'person_share', personId: `person:qq:${B}` }, 'VALIDATION_ERROR'],
  ]) assert.throws(() => a.limitsHit(capabilityId, input), { code }, JSON.stringify([capabilityId, input]));
  assert.deepEqual(decisions(), []);
  assert.deepEqual(a.initiationNext('qq'), { initiation: null, reason: 'idle' });
});

test('decisions are bounded: the oldest settled ones go first, open ones stay', t => {
  const { a, clock, decisions } = fixture(t);
  for (let i = 0; i < OWNER_DECISIONS_KEPT + 5; i++) { a.limitsHit('qq', { streamId: stream(A), kind: 'person_share' }); clock.now += DAY; }
  a.limitsHit('qq', { streamId: stream(A), kind: 'person_share' }); a.limitsHit('qq', { streamId: stream(B), kind: 'person_share' });
  const kept = decisions();
  assert.equal(kept.length, OWNER_DECISIONS_KEPT);
  assert.deepEqual(kept.slice(-2).map(entry => entry.status), ['open', 'open']);
  assert.equal(kept[0].day, '2027-01-22');
});

test('spend by person: today\'s tags matched to the people Authority knows; nobody untagged, another day or an unknown tag is anybody\'s', t => {
  const { a, clock, tagOf } = fixture(t);
  const label = uid => opaquePerson(`person:qq:${uid}`);
  // No tag made yet: everyone is at nothing, all of it is the rest.
  assert.deepEqual(a.spendByPerson({ day: '2027-01-15', capYuan: 5, personPercent: 40, totalYuan: 0.5, tags: [{ tag: 'Q'.repeat(22), yuan: 0.1, grants: 0, over: false }] }).people.map(row => row.yuan), [0, 0, 0]);
  const tagA = tagOf(A), unknown = 'U'.repeat(22);
  const view = { day: '2027-01-15', capYuan: 5, personPercent: 40, totalYuan: 3.5, tags: [{ tag: tagA, yuan: 2, grants: 1, over: false }, { tag: unknown, yuan: 0.25, grants: 0, over: false }] };
  const spend = a.spendByPerson(view);
  assert.deepEqual(spend, { day: '2027-01-15', capYuan: 5, personPercent: 40, totalYuan: 3.5, unmatchedYuan: 0.25, rest: 1.25,
    people: [{ personId: `person:qq:${A}`, label: label(A), yuan: 2, percentOfCap: 40, over: false, grants: 1 },
      ...[[`person:qq:${B}`, label(B)], ['person:wechat:Z01', opaquePerson('person:wechat:Z01')]].sort((x, y) => x[1] < y[1] ? -1 : 1).map(([personId, l]) => ({ personId, label: l, yuan: 0, percentOfCap: 0, over: false, grants: 0 }))] });
  // Never the owner, never her, never a group.
  assert.equal(spend.people.some(row => ['person:owner', 'person:self'].includes(row.personId) || row.personId.startsWith('group:')), false);
  // The gateway's day decides which tags: yesterday's tag is nobody today.
  clock.now += DAY;
  assert.equal(a.spendByPerson(view).people[0].yuan, 2, 'the view names its own day');
  assert.deepEqual(a.spendByPerson({ ...view, day: '2027-01-16' }).people.map(row => row.yuan), [0, 0, 0]);
  assert.equal(a.spendByPerson({ ...view, day: '2027-01-16' }).unmatchedYuan, 2.25);
  // Not a view: no numbers.
  for (const bad of [null, {}, { ...view, day: 'today' }, { ...view, capYuan: 0 }, { ...view, tags: [{ tag: 'short', yuan: 1, grants: 0, over: false }] }, { ...view, tags: [{ tag: tagA, yuan: -1, grants: 0, over: false }] }]) assert.equal(a.spendByPerson(bad), null);
});

test('operator: spend by person, the decisions with today\'s numbers, and a grant that lets that one person on while the day\'s cap still holds', async t => {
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
  // A share of ¥0.0075: one call is over it.
  await op('/spend/settings', { dailyCapYuan: 0.75, personPercent: 1 });
  const tagA = tagOf(A);
  assert.equal((await chat(tagA)).status, 200);
  assert.equal((await chat(tagA)).error.code, 'PERSON_SPEND_LIMIT');
  assert.equal((await chat()).status, 200);
  // The bridge reports it with its own channel's credential: the answer says nothing more.
  const hit = await call('api.sock', capabilityToken, '/v1/limits/hit', { streamId: stream(A), kind: 'person_share' });
  assert.deepEqual([hit.status, hit.value], [200, { recorded: true }]);
  assert.equal((await call('api.sock', capabilityToken, '/v1/limits/hit', { streamId: 'wechat:private:Z01', kind: 'person_share' })).status, 403);
  assert.equal((await call('api.sock', operatorToken, '/v1/limits/hit', { streamId: stream(A), kind: 'person_share' })).status, 401);
  const people = await op('/spend/people');
  assert.equal(people.status, 200);
  assert.deepEqual(people.value.people[0], { personId: `person:qq:${A}`, label: opaquePerson(`person:qq:${A}`), yuan: 0.01, percentOfCap: 1.3, over: true, grants: 0 });
  assert.deepEqual([people.value.totalYuan, people.value.rest, people.value.unmatchedYuan], [0.02, 0.01, 0]);
  const listed = await op('/owner/decisions');
  const [entry] = listed.value.decisions;
  assert.deepEqual([entry.kind, entry.status, entry.label, entry.usage], ['person_share', 'open', opaquePerson(`person:qq:${A}`), { yuan: 0.01, percentOfCap: 1.3, over: true, grants: 0 }]);
  assert.equal(listed.value.spend.people.length, 3);
  // The console never sees a tag, whichever route.
  for (const route of ['/spend', '/world', '/spend/people', '/owner/decisions']) assert.doesNotMatch((await op(route)).raw, new RegExp(tagA), route);
  // Grant: settled here, one more share at the gateway; that person goes on.
  const granted = await op('/owner/decisions/decide', { id: entry.id, decision: 'grant' });
  assert.deepEqual([granted.status, granted.value], [200, { id: entry.id, status: 'granted' }]);
  assert.equal((await chat(tagA)).status, 200);
  assert.deepEqual((await op('/owner/decisions')).value.decisions[0].status, 'granted');
  assert.equal((await op('/owner/decisions/decide', { id: entry.id, decision: 'keep' })).status, 409);
  assert.equal((await op('/owner/decisions/decide', { id: entry.id, decision: 'grant', tag: tagA })).status, 400);
  // The day's cap entry can only be kept.
  a.limitsHit('qq', { streamId: stream(B), kind: 'budget_exhausted' });
  const capEntry = (await op('/owner/decisions')).value.decisions.find(item => item.kind === 'budget_exhausted');
  assert.deepEqual(capEntry.usage, { totalYuan: 0.03, capYuan: 0.75 });
  assert.equal((await op('/owner/decisions/decide', { id: capEntry.id, decision: 'grant' })).status, 400);
  assert.deepEqual((await op('/owner/decisions/decide', { id: capEntry.id, decision: 'keep' })).value, { id: capEntry.id, status: 'kept' });
  // The day's cap still stops the person given more.
  await op('/spend/settings', { dailyCapYuan: 0.03 });
  assert.equal((await chat(tagA)).error.code, 'BUDGET_EXHAUSTED');
  // The next day the extra share is gone and an open entry of yesterday cannot be granted.
  a.limitsHit('qq', { streamId: stream(B), kind: 'person_share' });
  const open = (await op('/owner/decisions')).value.decisions.find(item => item.status === 'open');
  clock.now += DAY;
  assert.equal((await op('/owner/decisions/decide', { id: open.id, decision: 'grant' })).status, 409);
  assert.equal((await op('/owner/decisions')).value.decisions.find(item => item.id === open.id).status, 'expired');
  assert.deepEqual((await op('/spend/people')).value.people.map(row => row.grants), [0, 0, 0]);
});

test('operator: the spend status passed through loses any tag; a grant the gateway refuses leaves the entry open', async t => {
  const { a, root } = fixture(t);
  const token = 'operator'.repeat(6), asked = [];
  const modelControl = async (route, body) => {
    asked.push(route);
    if (route === '/spend') return { capYuan: 5, percent: 1, tags: [{ tag: 'T'.repeat(22) }], byPerson: { ['T'.repeat(22)]: 1 }, grants: { ['T'.repeat(22)]: 1 } };
    if (route === '/model') return { configured: true };
    if (route === '/spend/grant') throw Object.assign(new Error('Model operation failed'), { statusCode: 503, code: 'MODEL_UNAVAILABLE' });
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
  // Without the gateway's numbers the decisions are still listed, without numbers; by person is unavailable.
  a.limitsHit('qq', { streamId: stream(A), kind: 'person_share' });
  const listed = await op('/owner/decisions');
  assert.deepEqual([listed.value.spend, listed.value.decisions[0].usage, listed.value.decisions[0].status], [null, undefined, 'open']);
  assert.equal((await op('/spend/people')).status, 503);
  const refused = await op('/owner/decisions/decide', { id: listed.value.decisions[0].id, decision: 'grant' });
  assert.equal(refused.status, 503);
  assert.equal((await op('/owner/decisions')).value.decisions[0].status, 'open');
  assert.ok(asked.includes('/spend/grant'));
});

test('a limit notice waits through the quiet hours and for a bridge, within its Beijing day; once handed out it never goes again, and the decision says so', t => {
  const { a, clock, decisions } = fixture(t);
  const HOUR = 3600000, MINUTE = 60000, base = clock.now; // 2027-01-15 16:00 in Beijing
  const noticed = () => decisions().map(entry => entry.noticed);
  // In the quiet hours (02:00): held, nothing handed out; at 08:01 it goes, once.
  clock.now = base + 10 * HOUR;
  a.limitsHit('qq', { streamId: stream(A), kind: 'person_share' });
  assert.deepEqual(a.initiationNext('qq'), { initiation: null, reason: 'idle' });
  clock.now = base + 15 * HOUR + 59 * MINUTE;
  assert.deepEqual(a.initiationNext('qq'), { initiation: null, reason: 'idle' });
  assert.deepEqual(noticed(), [false]);
  assert.equal(a.ownerDecisions(null).decisions[0].noticed, false);
  clock.now = base + 16 * HOUR + MINUTE;
  const { initiation } = a.initiationNext('qq');
  assert.deepEqual([initiation.kind, initiation.notice, initiation.fields], ['notice', 'person_share', { label: `QQ ${A}` }]);
  assert.deepEqual(noticed(), [true]);
  assert.equal(a.ownerDecisions(null).decisions[0].noticed, true);
  a.initiationAck('qq', { id: initiation.id, outcome: 'unknown' });
  assert.deepEqual(a.initiationNext('qq'), { initiation: null, reason: 'idle' });
  // Late in another day (23:40, quiet): it does not cross into the next day.
  clock.now = base + 7 * HOUR + 40 * MINUTE + 48 * HOUR;
  a.limitsHit('qq', { streamId: stream(A), kind: 'person_share' });
  clock.now = base + 16 * HOUR + MINUTE + 48 * HOUR;
  assert.deepEqual(a.initiationNext('qq'), { initiation: null, reason: 'idle' });
  assert.equal(a.initiationLog().items[0].outcome, 'dropped:expired');
  assert.deepEqual([a.ownerDecisions(null).decisions[0].status, a.ownerDecisions(null).decisions[0].noticed], ['expired', false]);
  // In the day with no bridge asking for two hours: still handed out when one asks.
  a.limitsHit('qq', { streamId: stream(OWNER), kind: 'budget_exhausted' });
  clock.now += 2 * HOUR;
  const late = a.initiationNext('qq').initiation;
  assert.deepEqual([late.kind, late.notice, late.fields], ['notice', 'budget_exhausted', undefined]);
  a.initiationAck('qq', { id: late.id, outcome: 'sent' });
  assert.deepEqual(a.initiationNext('qq'), { initiation: null, reason: 'idle' });
  // A held notice does not stand in the way of anything else, and only the bridge of its channel gets it.
  clock.now = base + 10 * HOUR + 3 * 24 * HOUR;
  a.limitsHit('qq', { streamId: stream(B), kind: 'person_share' });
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
