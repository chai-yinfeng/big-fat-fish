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
import { opaquePerson, renderPortrait, PORTRAIT_HEADER, PINNED_HEADER, PROFILE_CHARS } from '../src/context.js';
import { PORTRAIT, PORTRAIT_KEY } from '../src/portrait.js';

// Visibly fake accounts: 12 digits starting with 9999. A and C on QQ; B on the test-only MOCK channel.
const SELF = '999900000001', OWNER_UID = '999900000002', A_UID = '999900000011', C_UID = '999900000013';
const stream = uid => `qq:${SELF}:private:${uid}`, actor = uid => `qq:${SELF}:user:${uid}`;
const A = `person:qq:${A_UID}`, B = 'person:mock:MOCK-B', C = `person:qq:${C_UID}`;
const HOUR = 3600000, DAY = 24 * HOUR;
const DAY0 = 1_800_000_000_000 - 16 * HOUR, at = (day, hour = 12) => DAY0 + day * DAY + hour * HOUR;
const dayName = day => new Date(at(day, 12) + 8 * HOUR).toISOString().slice(0, 10);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-portrait-'));
  const clock = { now: at(0, 12) };
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now, random: () => 0.5 });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  for (const id of ['qq', 'mock']) a.registerCapability({ id, policy: 'conversation.v1' });
  // The nightly portrait task: what runs with maintenance by id switched off (on, consolidation revises the portrait
  // and the nightly task hands nothing out: consolidation-ops.test.js).
  a.setMemorySettings({ maintainById: false });
  a.bindActor({ capabilityId: 'qq', externalActorId: actor(OWNER_UID), personId: 'person:owner' });
  a.bindStream({ capabilityId: 'qq', streamId: stream(OWNER_UID), personId: 'person:owner', audience: 'private' });
  a.attachAccount({ capabilityId: 'mock', actorId: 'mock:user:MOCK-OWNER', streamId: 'mock:private:MOCK-OWNER', personId: 'person:owner' });
  a.admitPerson('qq', { uid: A_UID, actorId: actor(A_UID), streamId: stream(A_UID) });
  a.admitPerson('qq', { uid: C_UID, actorId: actor(C_UID), streamId: stream(C_UID) });
  a.admitPerson('mock', { uid: 'MOCK-B', actorId: 'mock:user:MOCK-B', streamId: 'mock:private:MOCK-B' });
  let seq = 0;
  const where = personId => personId === B ? ['mock', 'mock:private:MOCK-B', 'mock:user:MOCK-B'] : ['qq', stream(personId.split(':').at(-1)), actor(personId.split(':').at(-1))];
  const say = (personId, text) => { const [capabilityId, streamId, actorId] = where(personId); clock.now += 1000; return a.observe(capabilityId, { eventId: `e-${++seq}`, streamId, actorId, role: 'user', text, at: clock.now }).observationId; };
  /** A fact the person reports, accepted; returns its memory ID. */
  const fact = (personId, key, value) => {
    const [capabilityId] = where(personId), text = `MOCK-${key}是${value}`, observationId = say(personId, text);
    a.submit(capabilityId, { proposalId: `p-${++seq}`, observationId, type: 'fact.report', payload: { key, value, quote: text } });
    assert.equal(a.processPending()[0].status, 'accepted');
    return a.store.db.prepare("SELECT id FROM memory_items WHERE person_id=? AND collection='facts' AND status='active' AND json_extract(body,'$.key')=?").get(personId, key).id;
  };
  /** A digest of the person's conversation the way consolidation commits one; returns its ID. */
  const digest = (personId, summary, feeling) => {
    const [capabilityId, streamId] = where(personId), source = say(personId, `MOCK-原话 ${summary}`), id = `dg-${++seq}`;
    a.store.insertMemory(DEFAULT_ENTITY_ID, 'experiences', { id, personId, visibility: 'private', kind: 'digest', via: 'consolidation', summary, ...(feeling ? { feeling, cardId: 'card:default' } : {}), derivedFrom: [source], fromAt: clock.now - 1, toAt: clock.now, eventAt: clock.now, capabilityId, streamId, taskId: 't-' + id, scope: { kind: 'person' }, revision: a.store.nextRevision(), at: clock.now }, clock.now);
    return id;
  };
  const next = () => a.portraitNext(DEFAULT_ENTITY_ID);
  const commit = input => a.portraitCommit(DEFAULT_ENTITY_ID, input);
  /** The next task, answered: `answer(task)` gives the sentences. */
  const write = answer => { const { task, reason } = next(); assert.ok(task, `a portrait is due (${reason})`); return { task, result: commit({ taskId: task.taskId, outcome: 'ok', sentences: answer(task) }) }; };
  /** The ref of the row (fact or digest) that holds `part`. */
  const ref = (task, part) => [...task.facts, ...task.digests].find(row => Object.values(row).some(value => String(value).includes(part))).ref;
  const versions = personId => a.store.db.prepare("SELECT id,status,body FROM memory_items WHERE person_id=? AND collection='portrait' ORDER BY rowid").all(personId).map(row => ({ id: row.id, status: row.status, ...JSON.parse(row.body) }));
  const state = () => a.consolidationState()[DEFAULT_ENTITY_ID]?.portrait;
  return { a, root, clock, say, fact, digest, next, commit, write, ref, versions, state };
}

test('when: after the diaries and her reflection of the night, one person per call, only with something new; a lock and a quiet person cost no call', t => {
  const { a, clock, fact, digest, next, commit, write, ref, state } = fixture(t);
  fact(A, '职业', 'MOCK-护士'); digest(A, 'MOCK-摘要 对方说夜班很累', 'MOCK-感受 我有点心疼');
  clock.now = at(1, 2);
  assert.equal(next().reason, 'idle', 'not before 03:00');
  clock.now = at(1, 3.5);
  assert.equal(next().reason, 'waiting', 'the private diary and her reflection of that night are not done');
  clock.now = at(1, 5);
  const { task } = next();
  // Only A has material; the owner and C have nothing to write from and are done without a call.
  assert.deepEqual([task.day, task.facts, task.digests.map(row => [row.ref, row.summary]), task.current, state().people[A].lastDay, a.consolidationState()[DEFAULT_ENTITY_ID].calls],
    [dayName(0), [{ ref: 'f1', key: '职业', value: 'MOCK-护士' }], [['d1', 'MOCK-摘要 对方说夜班很累']], [], undefined, 1]);
  assert.equal(state().people['person:owner'].lastDay, dayName(0));
  // Neutral input only: no feeling of hers, no ID, no label, no account.
  assert.doesNotMatch(JSON.stringify(task.facts.concat(task.digests, task.current)), /MOCK-感受|dg-|p-[0-9a-f]{6}|9999\d{8}|person:/);
  const result = commit({ taskId: task.taskId, outcome: 'ok', sentences: [{ text: 'MOCK-是一名护士，常上夜班。', from: [ref(task, '护士'), ref(task, '夜班')] }] });
  assert.deepEqual([result.status, result.written, result.sentences, result.person], ['committed', 'written', 1, opaquePerson(A)]);
  assert.deepEqual(a.portraitShown(DEFAULT_ENTITY_ID, A).sentences, [{ text: 'MOCK-是一名护士，常上夜班。' }]);
  // Done for that night; the same night is not handed out again, nor without anything new on the next.
  assert.equal(next().reason, 'idle');
  clock.now = at(2, 5);
  assert.equal(next().reason, 'idle', 'nothing new since');
  // Something new: due the next night; but a lock keeps it from being handed out at all.
  clock.now = at(2, 12); fact(A, '爱好', 'MOCK-爬山'); clock.now = at(3, 5);
  a.setPortraitLock({ person: opaquePerson(A), locked: true });
  assert.equal(next().reason, 'idle');
  assert.deepEqual(a.portraitSettings(), { [DEFAULT_ENTITY_ID]: { people: { [A]: { locked: true } } } });
  a.setPortraitLock({ person: opaquePerson(A), locked: false });
  clock.now = at(4, 5);
  assert.ok(write(task => [{ text: 'MOCK-护士，周末爬山。', from: [ref(task, '爬山')] }]).result.written === 'written');
  // Out of the day's batches (a fault guard), and paused.
  clock.now = at(4, 12); fact(C, '城市', 'MOCK-海城'); clock.now = at(5, 5);
  const all = a.consolidationState(); all[DEFAULT_ENTITY_ID].day = dayName(5); all[DEFAULT_ENTITY_ID].calls = CONSOLIDATION.perDay; a.saveConsolidationState(all);
  assert.equal(next().reason, 'budget');
  a.setWorldPaused({ paused: true });
  assert.equal(next().reason, 'paused');
});

test('the answer: out of shape is unusable, a sentence without a valid citation or too long is dropped, the same text writes nothing, a lock at commit holds', t => {
  const { a, clock, fact, digest, next, commit, write, ref, versions, state } = fixture(t);
  const job = fact(A, '工作', 'MOCK-教师'); digest(A, 'MOCK-摘要 聊了学生考试');
  clock.now = at(1, 5);
  let { task } = next();
  for (const sentences of ['x', [{ text: 1, from: ['f1'] }], [{ text: 'x', from: 'f1' }], [{ text: 'x', from: ['f1'], extra: 1 }], Array.from({ length: PORTRAIT.sentences + 1 }, () => ({ text: 'x', from: ['f1'] }))]) {
    assert.equal(commit({ taskId: task.taskId, outcome: 'ok', sentences }).status, 'invalid');
    // (Counted per person and night; reset here so that every shape is looked at.)
    const all = a.consolidationState(); delete all[DEFAULT_ENTITY_ID].portrait.people[A].invalid; a.saveConsolidationState(all);
    ({ task } = next());
  }
  // Three unusable answers in a night give that person's night up.
  assert.deepEqual([commit({ taskId: task.taskId, outcome: 'invalid' }).status, (task = next().task, commit({ taskId: task.taskId, outcome: 'invalid' }).status)], ['invalid', 'invalid']);
  ({ task } = next());
  assert.equal(commit({ taskId: task.taskId, outcome: 'invalid' }).status, 'skipped');
  assert.deepEqual([state().skipped, state().people[A].lastDay, next().reason], [1, dayName(0), 'idle']);
  clock.now = at(1, 12); fact(A, '宠物', 'MOCK-一只猫'); clock.now = at(2, 5);
  const { result } = write(task => [
    { text: 'MOCK-是一名教师。', from: [ref(task, '教师')] },
    { text: 'MOCK-没有依据的一句。', from: [] },
    { text: 'MOCK-编号不存在。', from: ['f99'] },
    { text: '长'.repeat(PORTRAIT.sentenceChars + 1), from: [ref(task, '教师')] },
    { text: 'MOCK-养了一只猫。', from: [ref(task, '猫'), ref(task, '考试')] },
  ]);
  assert.deepEqual([result.written, result.sentences, result.rejected], ['written', 2, { uncited: 2, length: 1 }]);
  assert.deepEqual(versions(A).at(-1).sentences.map(sentence => sentence.text), ['MOCK-是一名教师。', 'MOCK-养了一只猫。']);
  assert.ok(versions(A).at(-1).sentences[0].from.includes(job), 'citations are stored as memory IDs');
  // Over the whole length: the sentences that do not fit are dropped.
  clock.now = at(2, 12); fact(A, '城市', 'MOCK-海城'); clock.now = at(3, 5);
  const long = '句'.repeat(PORTRAIT.sentenceChars);
  const over = write(task => Array.from({ length: 6 }, () => ({ text: long, from: [ref(task, '海城')] }))).result;
  assert.deepEqual([over.sentences, over.rejected], [Math.floor(PORTRAIT.chars / PORTRAIT.sentenceChars), { over_budget: 6 - Math.floor(PORTRAIT.chars / PORTRAIT.sentenceChars) }]);
  // The same text again writes no new version; a deferred call returns its batch.
  clock.now = at(3, 12); fact(A, '城市', 'MOCK-山城'); clock.now = at(4, 5);
  ({ task } = next());
  const calls = a.consolidationState()[DEFAULT_ENTITY_ID].calls;
  assert.equal(commit({ taskId: task.taskId, outcome: 'deferred' }).status, 'deferred');
  assert.equal(a.consolidationState()[DEFAULT_ENTITY_ID].calls, calls - 1);
  ({ task } = next());
  const before = versions(A).length;
  assert.equal(commit({ taskId: task.taskId, outcome: 'ok', sentences: Array.from({ length: 5 }, () => ({ text: long, from: [ref(task, '山城')] })) }).written, 'same');
  assert.equal(versions(A).length, before);
  // A retry of a commit is answered the same; a changed one is refused.
  assert.equal(commit({ taskId: task.taskId, outcome: 'ok', sentences: Array.from({ length: 5 }, () => ({ text: long, from: [ref(task, '山城')] })) }).replayed, true);
  assert.throws(() => commit({ taskId: task.taskId, outcome: 'ok', sentences: [] }), { code: 'CONFLICT' });
  // Locked between handing out and commit: nothing is written.
  clock.now = at(4, 12); fact(A, '城市', 'MOCK-水城'); clock.now = at(5, 5);
  ({ task } = next());
  a.setPortraitLock({ person: opaquePerson(A), locked: true });
  assert.equal(commit({ taskId: task.taskId, outcome: 'ok', sentences: [{ text: 'MOCK-住在水城。', from: [ref(task, '水城')] }] }).written, 'locked');
  assert.equal(versions(A).length, before);
});

test('read and forget: a sentence whose source is superseded is not shown; a forget removes the sentences citing it from every version, locked or not', t => {
  const { a, clock, fact, digest, write, ref, versions } = fixture(t);
  const city = fact(A, '城市', 'MOCK-海城'), pet = fact(A, '宠物', 'MOCK-一只狗'), trip = digest(A, 'MOCK-摘要 聊了去雪山旅行');
  clock.now = at(1, 5);
  write(task => [{ text: 'MOCK-住在海城。', from: [ref(task, '海城')] }, { text: 'MOCK-养狗。', from: [ref(task, '狗')] }, { text: 'MOCK-刚去过雪山。', from: [ref(task, '雪山')] }]);
  clock.now = at(1, 12); fact(A, '工作', 'MOCK-厨师'); clock.now = at(2, 5);
  write(task => [{ text: 'MOCK-住在海城，是厨师。', from: [ref(task, '海城'), ref(task, '厨师')] }, { text: 'MOCK-刚去过雪山。', from: [ref(task, '雪山')] }]);
  assert.deepEqual(versions(A).map(version => version.status), ['superseded', 'active']);
  // A same-key fact supersedes the city: the sentence citing it is no longer shown, at once.
  clock.now = at(2, 12); fact(A, '城市', 'MOCK-山城');
  assert.deepEqual(a.portraitShown(DEFAULT_ENTITY_ID, A).sentences, [{ text: 'MOCK-刚去过雪山。' }]);
  assert.equal(a.portraitView({ person: opaquePerson(A) }).current.sentences[0].shown, false);
  // Forgetting the digest: previewed per version, then removed from both versions even while locked.
  a.setPortraitLock({ person: opaquePerson(A), locked: true });
  a.setWorldPaused({ paused: true });
  const preview = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [trip] });
  assert.deepEqual(preview.portraits.map(row => [row.removed, row.left]).sort(), [[1, 1], [1, 2]]);
  a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: [trip], expectedMemoryEpoch: preview.memoryEpoch });
  assert.ok(!JSON.stringify(versions(A)).includes('雪山') && !JSON.stringify(versions(A)).includes(trip));
  assert.deepEqual(versions(A).map(version => version.sentences.map(sentence => sentence.text)), [['MOCK-住在海城。', 'MOCK-养狗。'], ['MOCK-住在海城，是厨师。']]);
  assert.equal(a.portraitShown(DEFAULT_ENTITY_ID, A), null, 'nothing of the current version is shown now');
  // Forgetting what the last sentence of a version rests on removes that version; the pet goes from the older one.
  const both = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [city, pet] });
  a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: [city, pet], expectedMemoryEpoch: both.memoryEpoch });
  assert.deepEqual(versions(A), []);
  assert.match(a.store.db.prepare("SELECT body FROM audit WHERE json_extract(body,'$.type')='memory.forgotten' ORDER BY seq DESC LIMIT 1").get().body, /"portraits":2/);
});

test('a merge moves the portraits with the person, the next night writes one from both, and the undo gives the person kept and the one folded in their own again', t => {
  const { a, clock, fact, write, ref, versions, next } = fixture(t);
  fact(A, '职业', 'MOCK-画家'); fact(B, '爱好', 'MOCK-下棋');
  clock.now = at(1, 5);
  // (B first: people are gone through the owner first, then in order.)
  const own = task => [{ text: task.facts[0].value === 'MOCK-画家' ? 'MOCK-是画家。' : 'MOCK-喜欢下棋。', from: ['f1'] }];
  write(own); clock.now += 60000; write(own);
  const [aOwn] = versions(A), [bOwn] = versions(B);
  a.mergePeople({ from: B, into: A });
  // Both versions are A's now and both current: the newer one is shown. B's citation stays valid (its fact moved too).
  assert.deepEqual(versions(A).map(version => [version.id, version.status, version.portraitOf]), [[bOwn.id, 'active', B], [aOwn.id, 'active', A]]);
  assert.deepEqual(a.portraitShown(DEFAULT_ENTITY_ID, A).sentences, [{ text: 'MOCK-是画家。' }]);
  assert.deepEqual(versions(B), []);
  // Two current versions are due the next night though nothing is new: one portrait from both people's facts.
  clock.now = at(2, 5);
  const { task, result } = write(task => [{ text: 'MOCK-画家，喜欢下棋。', from: [ref(task, '画家'), ref(task, '下棋')] }]);
  assert.deepEqual([task.facts.length, result.written], [2, 'written']);
  assert.deepEqual(versions(A).map(version => version.status), ['superseded', 'superseded', 'active']);
  // Undo: B's version goes back to B and is current again; A keeps the one written since, minus what was B's.
  const [record] = a.personMerges();
  a.undoPersonMerge({ id: record.id });
  assert.deepEqual(versions(B).map(version => [version.id, version.status]), [[bOwn.id, 'active']]);
  assert.deepEqual(a.portraitShown(DEFAULT_ENTITY_ID, B).sentences, [{ text: 'MOCK-喜欢下棋。' }]);
  assert.equal(a.portraitShown(DEFAULT_ENTITY_ID, A), null, 'the sentence citing B\'s fact is not shown for A');
  assert.equal(next().reason, 'idle');
});

test('kept apart: no listing, count, public mark or retrieval shows a portrait; the view names sources and versions; replaced versions are bounded', t => {
  const { a, clock, fact, write, ref, versions } = fixture(t);
  fact(A, '职业', 'MOCK-木匠');
  for (let night = 1; night <= PORTRAIT.versions + 3; night++) {
    clock.now = at(night - 1, 12); fact(A, '心情', `MOCK-第${night}天`); clock.now = at(night, 5);
    write(task => [{ text: `MOCK-木匠，第${night}版。`, from: [ref(task, '木匠')] }]);
  }
  assert.equal(versions(A).length, PORTRAIT.versions + 1);
  const listed = a.listMemory({ limit: 100 });
  assert.ok(!JSON.stringify(listed).includes('第') || !listed.items.some(item => item.type === 'portrait'));
  assert.ok(listed.items.every(item => item.type !== 'portrait'));
  const counts = a.memoryCounts();
  assert.equal(counts.facts, a.store.db.prepare("SELECT COUNT(*) AS n FROM memory_items WHERE collection='facts'").get().n);
  const current = versions(A).at(-1);
  assert.throws(() => a.markMemoryPublic({ entityId: DEFAULT_ENTITY_ID, id: current.id }), { code: 'FORBIDDEN' });
  assert.ok(!a.memorySearch('qq', { streamId: stream(A_UID), query: '木匠 版' }).items.some(item => item.id === current.id));
  assert.equal(a.memoryRead('qq', { streamId: stream(A_UID), id: current.id }).item, null);
  const view = a.portraitView({ person: opaquePerson(A) });
  assert.deepEqual([view.person, view.owner, view.locked, view.current.text, view.current.sentences[0].shown, view.current.sentences[0].sources.map(source => [source.kind, source.key, source.value]), view.versions.length, view.versions[0].text],
    [opaquePerson(A), false, false, `MOCK-木匠，第${PORTRAIT.versions + 3}版。`, true, [['fact', '职业', 'MOCK-木匠']], PORTRAIT.versions, `MOCK-木匠，第${PORTRAIT.versions + 2}版。`]);
  assert.deepEqual(view.state.last, { day: dayName(PORTRAIT.versions + 2), written: 'written', sentences: 1, rejected: {} });
  assert.throws(() => a.portraitView({ person: 'p-000000' }), { code: 'CONFLICT' });
  assert.throws(() => a.portraitView({ person: 'person:owner' }), { code: 'VALIDATION_ERROR' });
  assert.equal(a.store.db.prepare('SELECT value FROM metadata WHERE key=?').get(PORTRAIT_KEY), undefined);
  assert.equal(a.consolidationStatus().portrait.last.written, 'written');
});

test('the staging trigger hands the running day out as if it had ended, once for each person with something new', t => {
  const { a, clock, fact, next, write, ref } = fixture(t);
  fact(A, '职业', 'MOCK-司机');
  clock.now = at(1, 2);
  assert.equal(next().reason, 'idle', 'before 03:00 nothing is due');
  a.portraitTrigger({ entityId: DEFAULT_ENTITY_ID });
  assert.equal(a.consolidationStatus().portrait.liveDay, dayName(1));
  assert.equal(write(task => [{ text: 'MOCK-开车的。', from: [ref(task, '司机')] }]).task.day, dayName(1));
  assert.equal(next().reason, 'idle');
  assert.equal(a.consolidationStatus().portrait.liveDay, null, 'used up by a tick that found nothing left');
  // Triggered again the same day with something new: handed out again.
  fact(A, '爱好', 'MOCK-钓鱼');
  a.portraitTrigger({ entityId: DEFAULT_ENTITY_ID });
  assert.ok(next().task);
});

test('routes: the maintenance credential alone hands out and commits; the operator reads a portrait by label and locks it; the trigger only in staging', async t => {
  const { a, root, clock, fact } = fixture(t);
  fact(A, '职业', 'MOCK-歌手');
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
  for (const route of ['/v1/maintenance/portrait/next', '/v1/maintenance/portrait/commit']) assert.equal((await call('api.sock', tokens.qq, route, {})).status, 403);
  fs.writeFileSync(path.join(root, 'maintenance.token'), tokens.maintenance, { mode: 0o600 });
  const client = new AuthorityClient({ socketPath: path.join(root, 'api.sock'), tokenFile: path.join(root, 'maintenance.token') });
  const { task } = await client.portraitNext();
  assert.equal((await client.portraitCommit({ taskId: task.taskId, outcome: 'ok', sentences: [{ text: 'MOCK-是歌手。', from: ['f1'] }] })).written, 'written');
  await assert.rejects(client.portraitCommit({ taskId: task.taskId, outcome: 'maybe' }), { code: 'INVALID_REQUEST' });
  const label = opaquePerson(A);
  assert.equal((await call('op.sock', tokens.operator, `/people/portrait?person=${label}`)).value.current.text, 'MOCK-是歌手。');
  assert.equal((await call('op.sock', tokens.operator, '/people/portrait?person=p-000000')).status, 409);
  assert.equal((await call('op.sock', tokens.operator, `/people/portrait?person=${label}&x=1`)).status, 400);
  assert.equal((await call('op.sock', tokens.operator, '/people/portrait/lock', { person: label, locked: true })).value.locked, true);
  assert.equal((await call('op.sock', tokens.operator, `/people/portrait?person=${label}`)).value.locked, true);
  assert.equal((await call('op.sock', 'x'.repeat(40), `/people/portrait?person=${label}`)).status, 401);
  for (const route of ['/people/portrait', '/v1/people/portrait']) assert.notEqual((await call('api.sock', tokens.qq, route, {})).status, 200);
  assert.equal((await call('op.sock', tokens.operator, '/memory/portrait/trigger', {})).status, 404);
  assert.equal((await call('op2.sock', tokens.operator, '/memory/portrait/trigger', {})).value.day, dayName(1));
});

test('in context: the person\'s own private conversation carries the portrait with the pinned facts after it inside PROFILE_CHARS, the same bytes all day; nobody else\'s conversation', t => {
  const { a, clock, fact, write, ref } = fixture(t);
  const name = fact(A, '称呼', 'MOCK-阿星');
  fact(A, '职业', 'MOCK-护士');
  a.setMemoryRetention({ entityId: DEFAULT_ENTITY_ID, id: name, pinned: true });
  fact(C, '职业', 'MOCK-厨师');
  const profile = (uid, query = '') => a.context('qq', { streamId: stream(uid), query, profile: true });
  // No portrait yet: the facts line by line, as before.
  const before = profile(A_UID).profileText;
  assert.ok(before.startsWith('[常驻档案：眼前这位的归属陈述') && before.includes('MOCK-护士'));
  clock.now = at(1, 5);
  write(task => [{ text: 'MOCK-是一名护士，常上夜班。', from: [ref(task, '护士')] }]);
  const first = profile(A_UID);
  assert.equal(first.profileText, [PORTRAIT_HEADER, JSON.stringify('MOCK-是一名护士，常上夜班。'), PINNED_HEADER, first.profileText.split('\n').at(-1)].join('\n'));
  assert.match(first.profileText.split('\n').at(-1), /MOCK-阿星/);
  assert.ok(first.profileText.length <= PROFILE_CHARS && !first.profileText.includes('MOCK-护士"'), 'an unpinned fact is not listed under the portrait');
  // A fact recorded during the day does not change the system text: it is in the note's retrieval until the night.
  fact(A, '爱好', 'MOCK-爬山');
  const later = profile(A_UID, '爬山');
  assert.equal(later.profileText, first.profileText);
  assert.match(later.memoryText, /MOCK-爬山/);
  // Nobody else's conversation carries it; C (no portrait) keeps the fact list; asked without a profile, none.
  assert.ok(!profile(C_UID).profileText.includes('护士') && profile(C_UID).profileText.includes('MOCK-厨师'));
  assert.equal(a.context('qq', { streamId: stream(A_UID), profile: false }).profileText, '');
  // Its source superseded: the only sentence is not shown and the profile is the fact list again, at once.
  fact(A, '职业', 'MOCK-医生');
  assert.ok(profile(A_UID).profileText.startsWith('[常驻档案：眼前这位的归属陈述') && profile(A_UID).profileText.includes('MOCK-医生'));
});

test('the profile with a portrait never exceeds PROFILE_CHARS, however the portrait is quoted and however many pinned facts there are', () => {
  const sentences = Array.from({ length: PORTRAIT.sentences }, () => ({ text: '"\\'.repeat(PORTRAIT.sentenceChars / 2) }));
  const pinned = Array.from({ length: 64 }, (_, index) => ({ id: 'f' + index, attribution: 'reported', personId: A, key: '称呼' + index, value: '长'.repeat(200), evidence: { at: 0 } }));
  const worst = renderPortrait({ id: 'p1', sentences }, pinned);
  assert.ok(worst.text.length <= PROFILE_CHARS && worst.text.startsWith(PORTRAIT_HEADER) && worst.ids[0] === 'p1');
  // A full portrait of plain text leaves room for some pinned facts.
  const plain = renderPortrait({ id: 'p1', sentences: Array.from({ length: 5 }, () => ({ text: '字'.repeat(PORTRAIT.chars / 5) })) }, pinned.map(entry => ({ ...entry, value: 'MOCK-短' })));
  assert.ok(plain.text.length <= PROFILE_CHARS && plain.ids.length > 1 && plain.text.includes(PINNED_HEADER));
  assert.ok(PORTRAIT_HEADER.length + 2 + PORTRAIT.chars < PROFILE_CHARS - PINNED_HEADER.length, 'the portrait\'s share leaves room for the pinned header');
  // Without pinned facts there is no pinned header.
  assert.ok(!renderPortrait({ id: 'p1', sentences: [{ text: 'MOCK' }] }).text.includes(PINNED_HEADER));
});
