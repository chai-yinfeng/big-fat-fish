import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { Authority, DEFAULT_ENTITY_ID } from '../src/engine.js';
import { createAuthorityServer } from '../src/server.js';
import { createOperatorServer } from '../src/operator.js';
import { AuthorityClient } from '../src/client.js';
import { CONSOLIDATION } from '../src/consolidation.js';
import { opaquePerson, RELATIONS_HEADER, PROFILE_CHARS } from '../src/context.js';
import { RELATIONS, relationPhrase } from '../src/relations.js';
import { forgetPreviewItems } from '../src/forget-items.js';

// Visibly fake accounts: 12 digits starting with 9999. 甲 (A) and 周屿 (C) on QQ; 乙 (B) on the test-only MOCK channel.
const SELF = '999900000001', OWNER_UID = '999900000002', A_UID = '999900000011', C_UID = '999900000013';
const stream = uid => `qq:${SELF}:private:${uid}`, actor = uid => `qq:${SELF}:user:${uid}`;
const A = `person:qq:${A_UID}`, B = 'person:mock:MOCK-B', C = `person:qq:${C_UID}`, OWNER = 'person:owner';
const GROUP = `qq:${SELF}:group:999900009001`, OWN = 'mock:self';
const HOUR = 3600000, DAY = 24 * HOUR;
// at(day, hour) is that Beijing hour of that day.
const DAY0 = 1_800_000_000_000 - 16 * HOUR, at = (day, hour = 12) => DAY0 + day * DAY + hour * HOUR;
const dayName = day => new Date(at(day, 12) + 8 * HOUR).toISOString().slice(0, 10);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-relations-'));
  const clock = { now: at(0, 12) };
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now, random: () => 0.5 });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  for (const id of ['qq', 'mock']) a.registerCapability({ id, policy: 'conversation.v1' });
  a.bindActor({ capabilityId: 'qq', externalActorId: actor(OWNER_UID), personId: OWNER });
  a.bindStream({ capabilityId: 'qq', streamId: stream(OWNER_UID), personId: OWNER, audience: 'private' });
  a.attachAccount({ capabilityId: 'mock', actorId: 'mock:user:MOCK-OWNER', streamId: 'mock:private:MOCK-OWNER', personId: OWNER });
  a.admitPerson('qq', { uid: A_UID, actorId: actor(A_UID), streamId: stream(A_UID) });
  a.admitPerson('qq', { uid: C_UID, actorId: actor(C_UID), streamId: stream(C_UID) });
  a.admitPerson('mock', { uid: 'MOCK-B', actorId: 'mock:user:MOCK-B', streamId: 'mock:private:MOCK-B' });
  let seq = 0;
  const where = personId => personId === B ? ['mock', 'mock:private:MOCK-B', 'mock:user:MOCK-B'] : personId === OWNER ? ['qq', stream(OWNER_UID), actor(OWNER_UID)] : ['qq', stream(personId.split(':').at(-1)), actor(personId.split(':').at(-1))];
  const say = (personId, text) => { const [capabilityId, streamId, actorId] = where(personId); clock.now += 1000; return a.observe(capabilityId, { eventId: `e-${++seq}`, streamId, actorId, role: 'user', text, at: clock.now }).observationId; };
  /** A fact the person reports, accepted; returns its memory ID. */
  const fact = (personId, key, value) => {
    const [capabilityId] = where(personId), text = `MOCK-${key}是${value}`, observationId = say(personId, text);
    a.submit(capabilityId, { proposalId: `p-${++seq}`, observationId, type: 'fact.report', payload: { key, value, quote: text } });
    assert.equal(a.processPending()[0].status, 'accepted');
    return a.store.db.prepare("SELECT id FROM memory_items WHERE person_id=? AND collection='facts' AND status='active' AND json_extract(body,'$.key')=?").get(personId, key).id;
  };
  const next = () => a.relationsNext(DEFAULT_ENTITY_ID);
  const commit = input => a.relationsCommit(DEFAULT_ENTITY_ID, input);
  /** The ref of a person in a task (by a value among their facts) and of the fact holding `part`. */
  const person = (task, part) => task.people.find(row => row.facts.some(f => f.value.includes(part))).ref;
  const ref = (task, part) => task.people.flatMap(row => row.facts).find(f => f.value.includes(part)).ref;
  const rows = () => a.store.db.prepare("SELECT id,person_id AS personId,status,body FROM memory_items WHERE collection='relations' ORDER BY rowid").all().map(row => ({ ...JSON.parse(row.body), rowPerson: row.personId, status: row.status }));
  const profile = (personId, query = '') => { const [capabilityId, streamId] = where(personId); return a.context(capabilityId, { streamId, query, profile: true }).profileText; };
  /** 甲 is 周屿's mother: both said their part. */
  const family = () => ({ sonOfA: fact(A, '儿子', 'MOCK-周屿'), nameA: fact(A, '称呼', 'MOCK-林岚'), nameC: fact(C, '称呼', 'MOCK-周屿'), mumC: fact(C, '家人', 'MOCK-妈妈也在用这个') });
  /** The relation of the family, as the model would answer it. */
  const answer = (task, extra = {}) => ({ a: person(task, '林岚'), b: person(task, '妈妈也在用'), relation: '妈妈', inverse: '儿子', aName: ref(task, '林岚'), bName: task.people.find(row => row.ref === person(task, '妈妈也在用')).facts.find(f => f.key === '称呼')?.ref, from: [sonRef(task), ref(task, '妈妈也在用')], ...extra });
  return { a, root, clock, say, fact, next, commit, person, ref, rows, profile, family, answer };
}
const sonRef = task => task.people.flatMap(row => row.facts).find(f => f.key === '儿子').ref;

test('A: both sides\' own words match: the nightly task proposes it citing both, two rows are written, each side\'s own private profile names the other with the relation, marked machine-made', t => {
  const { a, clock, next, commit, rows, profile, family, answer } = fixture(t);
  const ids = family();
  clock.now = at(1, 5);
  const { task } = next();
  assert.ok(task, 'a relations request is due');
  // Short refs only: no person, memory or conversation ID, no label, no account; nobody without a fact.
  assert.doesNotMatch(JSON.stringify(task), /person:|p-[0-9a-f]{6}|9999\d{8}|qq:|mock:/);
  assert.deepEqual(task.people.map(row => row.ref), ['r1', 'r2']);
  assert.deepEqual(task.relations, []);
  const result = commit({ taskId: task.taskId, outcome: 'ok', relations: [answer(task, { from: [sonRef(task), task.people[1].facts.find(f => f.key === '家人').ref] })], remove: [] });
  assert.deepEqual([result.status, result.written, result.rejected], ['committed', 1, {}]);
  const kept = rows();
  assert.deepEqual(kept.map(row => [row.rowPerson, row.otherId, row.call, row.is, row.as, row.status]), [[A, C, 'MOCK-周屿', '儿子', '妈妈', 'active'], [C, A, 'MOCK-林岚', '妈妈', '儿子', 'active']]);
  assert.deepEqual(new Set(kept[0].sources), new Set(Object.values(ids)));
  // Each in their own private conversation: the other's name and the relation, after the profile, under its header.
  assert.ok(profile(A).includes(`${RELATIONS_HEADER}\n${JSON.stringify('MOCK-周屿（也在和你聊天）是对方的儿子')}`), profile(A));
  assert.ok(profile(C).includes(`${RELATIONS_HEADER}\n${JSON.stringify('MOCK-林岚（也在和你聊天）是对方的妈妈')}`), profile(C));
  assert.match(RELATIONS_HEADER, /^\[常驻档案：.*机器整理，不是对方的原话/);
  assert.ok(profile(A).length <= PROFILE_CHARS);
  // Nothing else of the other crosses: not their other facts.
  assert.ok(!profile(A).includes('妈妈也在用这个') && !profile(C).includes('MOCK-儿子'));
  // Done for the night; no new fact, no new call.
  assert.equal(next().reason, 'idle');
  clock.now = at(2, 5);
  assert.equal(next().reason, 'idle');
});

test('B and C: only one side cites its own words, or no name fact of the other: nothing is written, the reason counted', t => {
  const { a, clock, fact, next, commit, rows, answer, ref } = fixture(t);
  fact(A, '儿子', 'MOCK-周屿'); fact(A, '称呼', 'MOCK-林岚'); fact(C, '称呼', 'MOCK-周屿'); fact(C, '爱好', 'MOCK-爬山');
  clock.now = at(1, 5);
  const { task } = next();
  const a1 = task.people[0].ref, c1 = task.people[1].ref;
  const base = { a: a1, b: c1, relation: '妈妈', inverse: '儿子', aName: ref(task, '林岚'), bName: task.people[1].facts.find(f => f.key === '称呼').ref };
  assert.ok(base.bName.startsWith(c1 + '.'));
  const result = commit({ taskId: task.taskId, outcome: 'ok', relations: [
    // B: only 甲's own words (the other side said nothing of it).
    { ...base, from: [sonRef(task), ref(task, '林岚')] },
    // A ref that is not in the material, or of a third person.
    { ...base, from: [sonRef(task), 'r9.f1'] },
    // C: no name of the other, or a "name" that is the first person's fact.
    { a: a1, b: c1, relation: '妈妈', inverse: '儿子', aName: ref(task, '林岚'), from: [sonRef(task), ref(task, '爬山')] },
    { a: a1, b: c1, relation: '妈妈', inverse: '儿子', aName: ref(task, '林岚'), bName: ref(task, '林岚'), from: [sonRef(task), ref(task, '爬山')] },
    // Not two people.
    { ...base, b: a1, from: [sonRef(task), ref(task, '爬山')] },
    // The model's own name for the other is not taken: only a ref to their fact is.
    { ...base, bName: 'MOCK-周屿', from: [sonRef(task), ref(task, '爬山')] },
  ], remove: ['x9'] });
  assert.deepEqual([result.written, result.rejected], [0, { uncited: 2, no_name: 3, unknown_person: 1, unknown_id: 1 }]);
  assert.deepEqual(rows(), []);
  assert.ok(!a.context('qq', { streamId: stream(A_UID), profile: true }).profileText.includes(RELATIONS_HEADER));
});

test('C: a "name" fact whose value is no short name does not make a relation', t => {
  const { clock, fact, next, commit, rows, answer, ref } = fixture(t);
  fact(A, '儿子', 'MOCK-周屿'); fact(A, '称呼', 'MOCK-林岚'); fact(C, '家人', 'MOCK-妈妈也在用这个而且很喜欢聊天'); fact(C, '爱好', 'MOCK-爬山');
  clock.now = at(1, 5);
  const { task } = next();
  const result = commit({ taskId: task.taskId, outcome: 'ok', relations: [answer(task, { bName: ref(task, '妈妈也在用'), from: [sonRef(task), ref(task, '爬山')] })] });
  assert.deepEqual([result.written, result.rejected], [0, { name: 1 }]);
  assert.deepEqual(rows(), []);
});

test('I: a relation with a number, a sensitive word, a line break or a bracket is refused; the phrase floor', t => {
  const { clock, next, commit, rows, family, answer } = fixture(t);
  family();
  clock.now = at(1, 5);
  const { task } = next();
  const from = [sonRef(task), task.people[1].facts.find(f => f.key === '家人').ref];
  const result = commit({ taskId: task.taskId, outcome: 'ok', relations: [
    answer(task, { from, relation: '妈妈13800000000' }),
  ] });
  assert.deepEqual([result.written, result.rejected], [0, { relation: 1 }]);
  assert.deepEqual(rows(), []);
  for (const bad of ['妈妈\n儿子', '抑郁的妈妈', '妈妈（亲）', '13800138000', 'x'.repeat(RELATIONS.phraseChars + 1), '', '  ', '密码', '"妈妈"', '妈妈 password']) assert.equal(relationPhrase(bad), null, bad);
  for (const good of ['妈妈', '表姐', '大学同学', 'MOCK-周屿']) assert.equal(relationPhrase(good), good);
});

test('D: forgetting a cited fact removes both rows at once, and nobody\'s profile shows it; a replaced fact hides it at once and the night deletes it', t => {
  const { a, clock, fact, next, commit, rows, profile, family, answer } = fixture(t);
  const ids = family();
  clock.now = at(1, 5);
  let { task } = next();
  const from = [sonRef(task), task.people[1].facts.find(f => f.key === '家人').ref];
  commit({ taskId: task.taskId, outcome: 'ok', relations: [answer(task, { from })] });
  assert.equal(rows().length, 2);
  a.setWorldPaused({ paused: true });
  const preview = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [ids.sonOfA] });
  const relationIds = rows().map(row => row.id);
  assert.ok(relationIds.every(id => preview.memoryIds.includes(id)), 'both rows are in the forget');
  // Both conversations are retired with it.
  assert.deepEqual(preview.affectedStreams.map(row => row.streamId).filter(id => id.includes('private')).sort(), [stream(A_UID), stream(C_UID)].sort());
  const items = forgetPreviewItems(a, { entityId: DEFAULT_ENTITY_ID, ids: [ids.sonOfA] });
  assert.deepEqual(items.groups.find(group => group.category === 'relations').items.map(item => item.why.direct ? 'direct' : item.why.via?.category).sort(), ['facts', 'facts']);
  a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: [ids.sonOfA], expectedMemoryEpoch: preview.memoryEpoch });
  assert.deepEqual(rows(), []);
  for (const job of a.cleanupPending()) a.cleanupComplete({ id: job.id, memoryEpoch: job.memoryEpoch, report: { sdkPurged: true, localSourcesPurged: true, platform: 'outside-control' } });
  a.setWorldPaused({ paused: false });
  for (const personId of [A, C, OWNER]) assert.ok(!profile(personId).includes('MOCK-周屿（也在') && !profile(personId).includes('MOCK-林岚（也在'), personId);
  // Again, then a fact replaced by a different value: hidden at once, deleted by the next night's sweep.
  clock.now = at(1, 12); fact(A, '儿子', 'MOCK-周屿');
  clock.now = at(2, 5);
  ({ task } = next());
  commit({ taskId: task.taskId, outcome: 'ok', relations: [answer(task, { from: [sonRef(task), task.people[1].facts.find(f => f.key === '家人').ref] })] });
  assert.ok(profile(A).includes('MOCK-周屿（也在和你聊天）是对方的儿子'));
  clock.now = at(2, 12); fact(C, '称呼', 'MOCK-小屿');
  assert.ok(!profile(A).includes(RELATIONS_HEADER) && !profile(C).includes(RELATIONS_HEADER));
  assert.equal(a.relationsView().relations[0].shown, false);
  clock.now = at(3, 5);
  ({ task } = next());
  assert.deepEqual([rows(), task.relations], [[], []]);
});

test('E: nowhere else: not a third person\'s private conversation, not a group, not her own time or wake-up briefing', t => {
  const { a, clock, next, commit, profile, family, answer } = fixture(t);
  family();
  clock.now = at(1, 5);
  const { task } = next();
  commit({ taskId: task.taskId, outcome: 'ok', relations: [answer(task, { from: [sonRef(task), task.people[1].facts.find(f => f.key === '家人').ref] })] });
  const leak = text => /MOCK-周屿（|MOCK-林岚（|是对方的(儿子|妈妈)/.test(text);
  assert.ok(leak(profile(A)) && leak(profile(C)));
  assert.ok(!leak(profile(OWNER)) && !leak(profile(B)));
  clock.now = at(1, 12);
  a.enableGroup({ capabilityId: 'qq', streamId: GROUP });
  const group = a.context('qq', { streamId: GROUP, query: '儿子 妈妈 周屿', profile: true });
  assert.ok(!leak(group.text) && !leak(group.profileText));
  // Search and recall by her tools in a private conversation see no relation row either.
  const found = a.memorySearch('qq', { streamId: stream(A_UID), query: '周屿 儿子 妈妈' });
  assert.ok(!found.items.some(item => item.type === 'relations'));
  // Her wake-up (on the first channel registered, here the MOCK one) with both people on her cards.
  a.initiationSettings({ wake: { enabled: true }, reach: { enabled: true } });
  a.initiativeWake();
  const { initiation } = a.initiationNext('mock', {});
  assert.ok(initiation?.briefing && !leak(initiation.briefing), initiation?.briefing);
  const own = a.context('mock', { streamId: OWN, query: '儿子 妈妈 周屿', profile: true });
  assert.ok(!leak(own.text) && !leak(own.profileText));
  // The owner's memory list and counts leave them out.
  const listed = a.listMemory({ entityId: DEFAULT_ENTITY_ID, limit: 100 });
  assert.ok(listed.items.length && !listed.items.some(item => item.type === 'relations' || item.kind === 'relation'));
  assert.equal(a.memoryCounts().facts, 4);
  const relation = a.store.db.prepare("SELECT id FROM memory_items WHERE collection='relations' LIMIT 1").get().id;
  assert.throws(() => a.markMemoryPublic({ entityId: DEFAULT_ENTITY_ID, id: relation }), { code: 'FORBIDDEN' });
  assert.equal(a.memoryRead('qq', { streamId: stream(A_UID), id: relation }).item, null);
});

test('F: a merge moves a relation with its person and undo restores it; a merge that makes both ends one person voids it until undone', t => {
  const { a, clock, fact, next, commit, rows, profile, answer } = fixture(t);
  // 甲 is 乙's mother; 乙 turns out to be 周屿 (another account).
  fact(A, '儿子', 'MOCK-周屿'); fact(A, '称呼', 'MOCK-林岚'); fact(B, '称呼', 'MOCK-周屿'); fact(B, '家人', 'MOCK-妈妈也在用这个');
  fact(C, '爱好', 'MOCK-爬山');
  clock.now = at(1, 5);
  const { task } = next();
  const result = commit({ taskId: task.taskId, outcome: 'ok', relations: [answer(task, { from: [sonRef(task), task.people.flatMap(row => row.facts).find(f => f.key === '家人').ref] })] });
  assert.equal(result.written, 1);
  assert.deepEqual(rows().map(row => [row.rowPerson, row.otherId]), [[A, B], [B, A]]);
  const merge = a.mergePeople({ from: B, into: C });
  assert.deepEqual(rows().map(row => [row.rowPerson, row.personId, row.otherId, row.status]), [[A, A, C, 'active'], [C, C, A, 'active']]);
  assert.ok(profile(A).includes('MOCK-周屿（也在和你聊天）是对方的儿子'));
  assert.ok(profile(C).includes('MOCK-林岚（也在和你聊天）是对方的妈妈'));
  a.undoPersonMerge({ id: merge.id });
  assert.deepEqual(rows().map(row => [row.rowPerson, row.personId, row.otherId, row.status]), [[A, A, B, 'active'], [B, B, A, 'active']]);
  assert.ok(profile(B).includes('MOCK-林岚（也在和你聊天）是对方的妈妈') && !profile(C).includes(RELATIONS_HEADER));
  // Merged into the other end: one person, no relation with themselves; undone, it is back.
  const self = a.mergePeople({ from: B, into: A });
  assert.deepEqual(rows().map(row => [row.rowPerson, row.otherId, row.status]), [[A, A, 'superseded'], [A, A, 'superseded']]);
  assert.ok(!profile(A).includes(RELATIONS_HEADER));
  // The nightly sweep keeps a void relation while the merge can be undone.
  clock.now = at(1, 12); fact(C, '城市', 'MOCK-海城'); clock.now = at(2, 5);
  next();
  assert.equal(rows().length, 2);
  a.undoPersonMerge({ id: self.id });
  assert.deepEqual(rows().map(row => [row.rowPerson, row.otherId, row.status]), [[A, B, 'active'], [B, A, 'active']]);
  assert.ok(profile(A).includes('MOCK-周屿（也在和你聊天）是对方的儿子'));
  // Merged again and never undone (a forget ends every undo): the sweep deletes the void pair.
  a.mergePeople({ from: B, into: A });
  const other = fact(C, '宠物', 'MOCK-一只猫');
  a.setWorldPaused({ paused: true });
  const preview = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [other] });
  a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: [other], expectedMemoryEpoch: preview.memoryEpoch });
  for (const job of a.cleanupPending()) a.cleanupComplete({ id: job.id, memoryEpoch: job.memoryEpoch, report: { sdkPurged: true, localSourcesPurged: true, platform: 'outside-control' } });
  a.setWorldPaused({ paused: false });
  clock.now = at(2, 12); fact(C, '城市', 'MOCK-山城'); clock.now = at(3, 5);
  next();
  assert.deepEqual(rows(), []);
});

test('G: no new fact, no task; the call counts toward the day\'s batches, a refused call returns it, three unusable answers give the night up', t => {
  const { a, clock, fact, next, commit, family } = fixture(t);
  clock.now = at(1, 5);
  assert.equal(next().reason, 'idle', 'nobody has a fact');
  clock.now = at(1, 12); fact(A, '爱好', 'MOCK-下棋'); clock.now = at(2, 5);
  assert.equal(next().reason, 'idle', 'only one person has facts');
  clock.now = at(2, 6);
  family();
  assert.equal(next().reason, 'idle', 'that night is done already');
  clock.now = at(3, 2);
  assert.equal(next().reason, 'idle', 'not before 03:00');
  clock.now = at(3, 3.5);
  assert.equal(next().reason, 'waiting', 'the private diary and her reflection of that night are not done');
  clock.now = at(3, 5);
  const calls = () => a.consolidationState()[DEFAULT_ENTITY_ID].calls;
  let { task } = next();
  assert.ok(task);
  assert.equal(calls(), 1);
  assert.equal(commit({ taskId: task.taskId, outcome: 'deferred' }).status, 'deferred');
  assert.equal(calls(), 0);
  for (const outcome of ['invalid', 'invalid']) { ({ task } = next()); assert.equal(commit({ taskId: task.taskId, outcome }).status, 'invalid'); }
  ({ task } = next());
  // Out of shape: the whole answer is unusable.
  assert.equal(commit({ taskId: task.taskId, outcome: 'ok', relations: [{ a: 'r1', b: 'r2', from: 'r1.f1' }] }).status, 'skipped');
  assert.deepEqual([next().reason, a.relationsView().state.skipped, calls()], ['idle', 1, 3]);
  // Nothing new the next night: no call. Out of the day's batches: none either.
  clock.now = at(4, 5);
  assert.equal(next().reason, 'idle');
  clock.now = at(4, 12); fact(C, '城市', 'MOCK-海城'); clock.now = at(5, 5);
  const all = a.consolidationState(); all[DEFAULT_ENTITY_ID].day = dayName(5); all[DEFAULT_ENTITY_ID].calls = CONSOLIDATION.perDay; a.saveConsolidationState(all);
  assert.equal(next().reason, 'budget');
  a.setWorldPaused({ paused: true });
  assert.equal(next().reason, 'paused');
});

test('H and routes: the owner lists relations by opaque labels and deletes one, both rows; the maintenance credential alone hands out and commits; the trigger only in staging', async t => {
  const { a, root, clock, rows, family, answer, profile } = fixture(t);
  family();
  clock.now = at(1, 5);
  const tokens = { qq: 'q'.repeat(40), maintenance: 'm'.repeat(40), operator: 'o'.repeat(40) }, hash = token => createHash('sha256').update(token).digest('hex');
  const app = createAuthorityServer({ authority: a, socketPath: path.join(root, 'api.sock'), credentials: [{ hash: hash(tokens.qq), role: 'capability', capabilityId: 'qq' }, { hash: hash(tokens.maintenance), role: 'maintenance', entityId: DEFAULT_ENTITY_ID }] });
  const plain = createOperatorServer({ authority: a, socketPath: path.join(root, 'op.sock'), tokenHash: hash(tokens.operator), origins: [] });
  const staging = createOperatorServer({ authority: a, socketPath: path.join(root, 'op2.sock'), tokenHash: hash(tokens.operator), origins: [], allowDiaryTrigger: true });
  await app.start(); await plain.start(); await staging.start();
  t.after(async () => { await staging.close(); await plain.close(); await app.close(); });
  const call = (socket, token, route, body) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(root, socket), path: route, method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, res => { let raw = ''; res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(raw) })); });
    req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  for (const route of ['/v1/maintenance/relations/next', '/v1/maintenance/relations/commit']) assert.equal((await call('api.sock', tokens.qq, route, {})).status, 403);
  fs.writeFileSync(path.join(root, 'maintenance.token'), tokens.maintenance, { mode: 0o600 });
  const client = new AuthorityClient({ socketPath: path.join(root, 'api.sock'), tokenFile: path.join(root, 'maintenance.token') });
  const { task } = await client.relationsNext();
  const committed = await client.relationsCommit({ taskId: task.taskId, outcome: 'ok', relations: [answer(task, { from: [sonRef(task), task.people[1].facts.find(f => f.key === '家人').ref] })], remove: [] });
  assert.equal(committed.written, 1);
  await assert.rejects(client.relationsCommit({ taskId: task.taskId, outcome: 'maybe' }), { code: 'INVALID_REQUEST' });
  const view = (await call('op.sock', tokens.operator, '/people/relations')).value;
  assert.deepEqual(view.relations.map(row => [row.a, row.b, row.relation, row.inverse, row.day, row.shown]), [[opaquePerson(A), opaquePerson(C), '妈妈', '儿子', dayName(0), true]]);
  // No name, no person ID, no account in what the owner reads.
  assert.doesNotMatch(JSON.stringify(view), /MOCK-周屿|MOCK-林岚|person:|9999\d{8}/);
  assert.equal(view.state.last.written, 1);
  assert.equal((await call('op.sock', tokens.operator, '/people/relations?x=1')).status, 400);
  assert.equal((await call('op.sock', 'x'.repeat(40), '/people/relations')).status, 401);
  // No hand-written relation: there is no route for one.
  assert.notEqual((await call('op.sock', tokens.operator, '/people/relations', { a: 'x' })).status, 200);
  assert.equal((await call('op.sock', tokens.operator, '/people/relations/delete', { id: 'missing' })).status, 409);
  const deleted = (await call('op.sock', tokens.operator, '/people/relations/delete', { id: view.relations[0].id })).value;
  assert.equal(deleted.rows, 2);
  assert.deepEqual(rows(), []);
  assert.ok(!profile(A).includes(RELATIONS_HEADER) && !profile(C).includes(RELATIONS_HEADER));
  assert.equal((await call('op.sock', tokens.operator, '/memory/relations/trigger', {})).status, 404);
  assert.equal((await call('op2.sock', tokens.operator, '/memory/relations/trigger', {})).value.day, dayName(1));
});

test('the model may remove a relation it no longer finds, and a new one between the same two people replaces the old', t => {
  const { a, clock, fact, next, commit, rows, family, answer } = fixture(t);
  family();
  clock.now = at(1, 5);
  let { task } = next();
  const from = task => [sonRef(task), task.people[1].facts.find(f => f.key === '家人').ref];
  commit({ taskId: task.taskId, outcome: 'ok', relations: [answer(task, { from: from(task) })] });
  clock.now = at(1, 12); fact(OWNER, '爱好', 'MOCK-下棋'); clock.now = at(2, 5);
  ({ task } = next());
  assert.deepEqual(task.relations, [{ ref: 'x1', a: 'r2', b: 'r3', relation: '妈妈', inverse: '儿子' }]);
  // The same again: nothing new is written.
  assert.deepEqual([commit({ taskId: task.taskId, outcome: 'ok', relations: [answer(task, { from: from({ people: task.people.slice(1) }) })] }).same, rows().length], [1, 2]);
  clock.now = at(2, 12); fact(OWNER, '城市', 'MOCK-海城'); clock.now = at(3, 5);
  ({ task } = next());
  const before = rows().map(row => row.pairId);
  commit({ taskId: task.taskId, outcome: 'ok', relations: [answer(task, { relation: '母亲', from: from({ people: task.people.slice(1) }) })] });
  assert.deepEqual(rows().map(row => [row.is, row.as]), [['儿子', '母亲'], ['母亲', '儿子']]);
  assert.notEqual(rows()[0].pairId, before[0]);
  clock.now = at(3, 12); fact(OWNER, '宠物', 'MOCK-一只猫'); clock.now = at(4, 5);
  ({ task } = next());
  assert.equal(commit({ taskId: task.taskId, outcome: 'ok', relations: [], remove: ['x1'] }).removed, 1);
  assert.deepEqual(rows(), []);
  assert.equal(a.relationsView().relations.length, 0);
});

test('portrait material: a relation is worded by Authority with no name, and a sentence citing it goes when it goes', t => {
  const { a, clock, next, commit, family, answer } = fixture(t);
  a.setMemorySettings({ maintainById: false });
  family();
  clock.now = at(1, 5);
  const { task } = next();
  commit({ taskId: task.taskId, outcome: 'ok', relations: [answer(task, { from: [sonRef(task), task.people[1].facts.find(f => f.key === '家人').ref] })] });
  const tasks = [];
  for (let portrait; (portrait = a.portraitNext(DEFAULT_ENTITY_ID).task);) {
    tasks.push(portrait);
    const cite = portrait.relations.length ? ['r1', 'f1'] : ['f1'];
    a.portraitCommit(DEFAULT_ENTITY_ID, { taskId: portrait.taskId, outcome: 'ok', sentences: [{ text: 'MOCK-是另一位的家人。', from: cite }] });
  }
  const mother = tasks.find(item => item.facts.some(f => f.value === 'MOCK-林岚')), son = tasks.find(item => item.facts.some(f => f.value === 'MOCK-妈妈也在用这个'));
  assert.deepEqual([mother.relations, son.relations], [[{ ref: 'r1', text: '这个人是另一个也在和你聊天的人的妈妈' }], [{ ref: 'r1', text: '这个人是另一个也在和你聊天的人的儿子' }]]);
  assert.doesNotMatch(JSON.stringify(tasks.map(item => item.relations)), /MOCK-/);
  assert.deepEqual(a.portraitShown(DEFAULT_ENTITY_ID, A).sentences, [{ text: 'MOCK-是另一位的家人。' }]);
  assert.equal(a.portraitView({ person: opaquePerson(A) }).current.sentences[0].sources[0].kind, 'relation');
  // The relation deleted: the sentence citing it is no longer shown.
  a.deleteRelation({ id: a.relationsView().relations[0].id });
  assert.equal(a.portraitShown(DEFAULT_ENTITY_ID, A), null);
});

test('portrait material by consolidation (maintenance by id): offered with the portrait as r…, worded with no name, citable', t => {
  const { a, clock, say, next, commit, family, answer } = fixture(t);
  family();
  clock.now = at(1, 5);
  const { task } = next();
  commit({ taskId: task.taskId, outcome: 'ok', relations: [answer(task)] });
  const offered = a.portraitForConsolidation(DEFAULT_ENTITY_ID, A);
  assert.deepEqual(offered.relations, [{ id: 'r1', text: '对方是另一个也在和你聊天的人的妈妈' }]);
  const written = a.portraitFromConsolidation({ entityId: DEFAULT_ENTITY_ID, personId: A, offered: { currentId: offered.currentId, refs: offered.refs, relations: offered.relationRefs }, ops: [{ op: 'add', text: 'MOCK-有个儿子也在聊。', from: ['r1'] }], refs: {}, digestId: null, taskId: 't-1', worldAt: clock.now, now: clock.now });
  assert.deepEqual([written.written, written.sentences], ['written', 1]);
  // In a consolidation batch of that person's conversation, and a portrait op citing it is taken.
  clock.now = at(1, 12); say(A, 'MOCK-今天去接儿子');
  a.observe('qq', { eventId: 'e-reply', streamId: stream(A_UID), actorId: 'qq:model', role: 'assistant', text: 'MOCK-REPLY 嗯', at: clock.now });
  clock.now += 1000;
  a.context('qq', { streamId: stream(A_UID), query: 'MOCK', windowFromAt: clock.now });
  let batch;
  while ((batch = a.consolidationNext(DEFAULT_ENTITY_ID).task) && !batch.items.facts.some(f => f.value === 'MOCK-林岚')) a.consolidationCommit(DEFAULT_ENTITY_ID, { taskId: batch.taskId, outcome: 'ok', digest: { summary: 'MOCK-摘要。' }, facts: [] });
  assert.deepEqual(batch.relations, [{ id: 'r1', text: '对方是另一个也在和你聊天的人的妈妈' }]);
  assert.doesNotMatch(JSON.stringify(batch.relations), /MOCK-/);
  const done = a.consolidationCommit(DEFAULT_ENTITY_ID, { taskId: batch.taskId, outcome: 'ok', digest: { summary: 'MOCK-对方去接儿子。' }, facts: [], portrait: [{ op: 'add', text: 'MOCK-是另一位的妈妈。', from: ['r1', 'd'] }] });
  assert.equal(done.status, 'committed');
  assert.ok(a.portraitShown(DEFAULT_ENTITY_ID, A).sentences.some(sentence => sentence.text === 'MOCK-是另一位的妈妈。'));
});
