// Maintenance by id (memory step 3): consolidation sees this person's items by short ref and may confirm, update,
// merge, fade or settle them and revise the portrait; Authority only validates. And the forget rule for memories with
// several sources: one goes only when every source is forgotten, or when its current text rests on what is forgotten.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Authority, DEFAULT_ENTITY_ID } from '../src/engine.js';
import { ITEMS } from '../src/consolidation.js';
import { FADED_WEIGHT, opaquePerson } from '../src/context.js';
import { forgetPreviewItems } from '../src/forget-items.js';

// Visibly fake accounts: 12 digits starting with 9999.
const SELF = '999900000001', OWNER = '999900000002', A = '999900000011', B = '999900000012';
const admit = uid => ({ uid, actorId: `qq:${SELF}:user:${uid}`, streamId: `qq:${SELF}:private:${uid}` });
const HOUR = 3600000, DAY = 24 * HOUR;
const stream = uid => `qq:${SELF}:private:${uid}`, person = uid => `person:qq:${uid}`;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-ops-'));
  // 2027-01-15 16:00 in Beijing: outside the nightly hours.
  const clock = { now: 1_800_000_000_000 };
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  a.bindActor({ capabilityId: 'qq', externalActorId: `qq:${SELF}:user:${OWNER}`, personId: 'person:owner' });
  a.bindStream({ capabilityId: 'qq', streamId: stream(OWNER), personId: 'person:owner', audience: 'private' });
  a.admitPerson('qq', admit(A)); a.admitPerson('qq', admit(B));
  let seq = 0;
  const say = (uid, text, { she = false } = {}) => a.observe('qq', { eventId: `e-${++seq}`, streamId: stream(uid), actorId: she ? 'qq:model' : `qq:${SELF}:user:${uid}`, role: she ? 'assistant' : 'user', text, at: clock.now }).observationId;
  const rollOut = uid => { const reply = say(uid, 'MOCK-REPLY 嗯', { she: true }); clock.now += 1000; a.context('qq', { streamId: stream(uid), query: 'MOCK', windowFromAt: clock.now }); return reply; };
  const next = () => a.consolidationNext(DEFAULT_ENTITY_ID).task;
  const commit = input => a.consolidationCommit(DEFAULT_ENTITY_ID, input);
  const answer = (taskId, extra = {}) => ({ taskId, outcome: 'ok', digest: { summary: 'MOCK-摘要：对方聊起家里的猫。' }, facts: [], ...extra });
  const items = (uid, collection = 'facts') => a.listMemory({ limit: 100 }).items.filter(item => item.personId === person(uid) && item.type === collection && item.kind !== 'digest');
  const active = (uid, collection) => items(uid, collection).filter(item => item.status === 'active');
  const sources = id => a.store.db.prepare('SELECT observation_id FROM memory_sources WHERE memory_id=? ORDER BY observation_id').all(id).map(row => row.observation_id);
  /** A batch of `uid` with these lines, answered with `extra`; the facts it adds are reviewed. Returns the task and the result. */
  const batch = (uid, lines, extra = () => ({})) => {
    const ids = lines.map(line => say(uid, line)); rollOut(uid);
    const task = next(), result = commit(answer(task.taskId, extra(task)));
    a.processPending();
    return { task, result, ids };
  };
  const forget = ids => {
    const preview = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids });
    a.setWorldPaused({ paused: true });
    a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids, expectedMemoryEpoch: preview.memoryEpoch });
    for (const job of a.cleanupPending()) a.cleanupComplete({ id: job.id, memoryEpoch: job.memoryEpoch, report: { sdkPurged: true, localSourcesPurged: true, platform: 'outside-control' } });
    a.setWorldPaused({ paused: false });
    return preview;
  };
  return { a, clock, say, rollOut, next, commit, answer, items, active, sources, batch, forget };
}
const catFact = ref => ({ facts: [{ key: '猫的名字', value: 'MOCK-煤球', quote: '我家的猫叫MOCK-煤球', ref }] });

test('the switch: on by default, the operator turns it off and on; off, a batch carries known keys only and operations are dropped', t => {
  const { a, batch, rollOut, say, next, commit, answer, active } = fixture(t);
  assert.deepEqual(a.memorySettings(), { maintainById: true, semanticRecall: false });
  for (const input of [{}, { maintainById: 'no' }, { maintainById: true, extra: 1 }]) assert.throws(() => a.setMemorySettings(input), { code: 'VALIDATION_ERROR' });
  batch(A, ['我家的猫叫MOCK-煤球'], () => catFact('o1'));
  assert.deepEqual(a.setMemorySettings({ maintainById: false }), { maintainById: false, semanticRecall: false });
  say(A, '我家的MOCK-煤球很胖'); rollOut(A);
  const task = next();
  assert.equal(task.items, undefined); assert.equal(task.portrait, undefined);
  assert.deepEqual(task.knownKeys, ['猫的名字']);
  const result = commit(answer(task.taskId, { ops: [{ op: 'confirm', id: 'f1', ref: 'o1' }] }));
  assert.deepEqual(result.dropped, [{ reason: 'not_by_id', ops: 1, portrait: 0 }]);
  assert.equal(result.ops, undefined);
  assert.equal(active(A).length, 1);
  assert.deepEqual(a.setMemorySettings({ maintainById: true }), { maintainById: true, semanticRecall: false });
});

test('a batch offers this person\'s facts and open intents by short ref and their portrait; nothing of anyone else, no raw ID; a locked portrait is not offered', t => {
  const { a, batch, say, rollOut, next, commit } = fixture(t);
  batch(A, ['我家的猫叫MOCK-煤球', '我明天下午面试'], () => ({ ...catFact('o1'), intents: [{ text: 'MOCK-明天问问面试', quote: '我明天下午面试', ref: 'o2', due: '2027-01-16' }] }));
  batch(B, ['我住在MOCK-乙城'], () => ({ facts: [{ key: '住处', value: 'MOCK-乙城', quote: '我住在MOCK-乙城', ref: 'o1' }] }));
  say(A, 'MOCK-再聊一句'); rollOut(A);
  const task = next();
  assert.deepEqual(task.items, { facts: [{ id: 'f1', key: '猫的名字', value: 'MOCK-煤球' }], intents: [{ id: 'i1', text: 'MOCK-明天问问面试', due: '2027-01-16' }] });
  assert.deepEqual([task.portrait, task.knownKeys, task.knownIntents], [[], [], []]);
  const sent = JSON.stringify(task);
  for (const hidden of ['乙城', 'person:', '99990000']) assert.ok(!sent.includes(hidden), hidden);
  for (const id of a.listMemory({ limit: 100 }).items.map(item => item.id)) assert.ok(!sent.includes(id));
  // The refs are kept in the task row, never handed out.
  const row = JSON.parse(a.store.db.prepare('SELECT source_ids FROM maintenance_tasks WHERE id=?').get(task.taskId).source_ids);
  assert.deepEqual(Object.keys(row.items), ['f1', 'i1']);
  assert.equal(row.byId, true);
  // A locked portrait: the batch carries none.
  commit({ taskId: task.taskId, outcome: 'invalid' });
  a.setPortraitLock({ person: opaquePerson(person(A)), locked: true });
  assert.equal(next().portrait, undefined);
});

test('over the item budget: the newest facts are offered, the rest go by key in knownKeys and the ceiling record counts them', t => {
  const { a, say, rollOut, next, commit, answer } = fixture(t);
  const lines = Array.from({ length: 40 }, (_, i) => say(A, `MOCK-事实${i} ` + '长'.repeat(60)));
  rollOut(A);
  const first = next();
  // Four a batch: write the forty facts straight away as a channel would propose them.
  commit({ taskId: first.taskId, outcome: 'invalid' });
  lines.forEach((observationId, i) => a.submit('qq', { proposalId: `p${i}`, observationId, type: 'fact.report', payload: { key: `键${i}`, value: `MOCK-值${i} ` + '长'.repeat(60), quote: `MOCK-事实${i}` } }));
  a.processPending({ limit: 256 });
  say(A, 'MOCK-再聊一句'); rollOut(A);
  const task = next();
  assert.ok(task.items.facts.length > 0 && task.items.facts.length < 40);
  assert.ok(JSON.stringify(task.items.facts).length <= ITEMS.factChars + 400);
  assert.ok(task.knownKeys.length > 0 && task.knownKeys.every(key => !task.items.facts.some(item => item.key === key)));
  assert.equal(task.items.facts[0].key, '键39', 'newest first');
  assert.ok(a.ceilingsView().rows.some(row => row.name === 'consolidation.items'));
  assert.equal(commit(answer(task.taskId)).status, 'committed');
});

test('confirm: the same fact said again adds a source and writes no row; said again in the same message it is refused; a faded fact is no longer faded', t => {
  const { a, batch, active, sources } = fixture(t);
  const { ids: [first] } = batch(A, ['我家的猫叫MOCK-煤球'], () => catFact('o1'));
  const [fact] = active(A);
  const rows = () => a.store.db.prepare("SELECT COUNT(*) AS n FROM memory_items WHERE collection='facts'").get().n;
  const { result, ids: [second] } = batch(A, ['MOCK-煤球今天又睡了一天'], () => ({ ops: [{ op: 'confirm', id: 'f1', ref: 'o1' }, { op: 'confirm', id: 'f1', ref: 'o1' }] }));
  assert.deepEqual([result.ops.confirm, result.dropped], [1, [{ op: 1, kind: 'confirm', reason: 'already_source' }]]);
  assert.equal(rows(), 1);
  assert.deepEqual(sources(fact.id), [first, second].sort());
  assert.deepEqual(active(A)[0].valueFrom, [[first, second]]);
  // An update with the same value is a confirmation too.
  const { result: same, ids: [third] } = batch(A, ['猫还是叫MOCK-煤球'], () => ({ ops: [{ op: 'fade', id: 'f1' }] }));
  assert.equal(same.ops.fade, 1);
  assert.equal(active(A)[0].faded, true);
  const { result: again } = batch(A, ['MOCK-煤球 煤球'], () => ({ ops: [{ op: 'update', id: 'f1', value: 'MOCK-煤球', ref: 'o1' }] }));
  assert.deepEqual([again.ops.confirm, again.ops.update, rows()], [1, 0, 1]);
  assert.equal(active(A)[0].faded, undefined, 'said again: no longer faded');
  assert.equal(sources(fact.id).length, 3);
  assert.ok(third);
});

test('validation: an unknown ref, another person\'s item, an item no longer active, a ref that is not their own words or is sensitive are refused one by one; out of shape is unusable', t => {
  const { a, batch, say, rollOut, next, commit, answer, active } = fixture(t);
  batch(A, ['我家的猫叫MOCK-煤球'], () => catFact('o1'));
  batch(B, ['我住在MOCK-乙城'], () => ({ facts: [{ key: '住处', value: 'MOCK-乙城', quote: '我住在MOCK-乙城', ref: 'o1' }] }));
  // (A line with something sensitive is withheld from the batch: it has no ref to cite.)
  say(A, '我的猫现在叫MOCK-煤炭'); say(A, '我的银行卡号想记一下'); rollOut(A);
  let task = next();
  const result = commit(answer(task.taskId, { ops: [
    { op: 'confirm', id: 'f9', ref: 'o1' },
    { op: 'update', id: 'f1', value: 'MOCK-煤炭', ref: 'o9' },
    { op: 'update', id: 'f1', value: 'MOCK-煤炭', ref: 'o3' },
    { op: 'update', id: 'f1', value: 'MOCK-煤炭', ref: 'o2' },
    { op: 'update', id: 'f1', value: 'MOCK-银行卡 煤炭', ref: 'o1' },
    { op: 'settle', id: 'i1' },
  ] }));
  assert.deepEqual(result.dropped.map(row => [row.op, row.reason]), [[0, 'unknown_id'], [1, 'ref_unavailable'], [2, 'unconfirmed_identity'], [3, 'ref_unavailable'], [4, 'sensitive_retention_denied'], [5, 'unknown_id']]);
  assert.deepEqual(active(A).map(item => item.value), ['MOCK-煤球']);
  // Another person's item, or one replaced since the batch was handed out: refused although the ref was offered.
  say(A, '我的猫现在叫MOCK-煤炭'); rollOut(A);
  task = next();
  const row = a.store.db.prepare('SELECT source_ids FROM maintenance_tasks WHERE id=?').get(task.taskId), stored = JSON.parse(row.source_ids);
  const other = active(B)[0].id;
  a.store.db.prepare('UPDATE maintenance_tasks SET source_ids=? WHERE id=?').run(JSON.stringify({ ...stored, items: { ...stored.items, f2: other } }), task.taskId);
  a.store.db.prepare("UPDATE memory_items SET status='superseded' WHERE id=?").run(stored.items.f1);
  const tampered = commit(answer(task.taskId, { ops: [{ op: 'fade', id: 'f2' }, { op: 'confirm', id: 'f1', ref: 'o1' }] }));
  assert.deepEqual(tampered.dropped.map(entry => entry.reason), ['not_visible', 'not_active']);
  assert.equal(active(B)[0].faded, undefined);
  // Out of shape: an unknown op, an extra field, a merge of one, too many ops.
  a.store.db.prepare("UPDATE memory_items SET status='active' WHERE id=?").run(stored.items.f1);
  for (const ops of [[{ op: 'delete', id: 'f1' }], [{ op: 'fade', id: 'f1', why: 'x' }], [{ op: 'merge', ids: ['f1'], value: 'x' }], Array.from({ length: ITEMS.ops + 1 }, () => ({ op: 'fade', id: 'f1' })), [{ op: 'confirm', id: 'x1', ref: 'o1' }]]) {
    // (The same batch is handed out again until it is skipped after CONSOLIDATION.maxInvalid unusable answers.)
    say(A, 'MOCK-又一句'); rollOut(A);
    const shaped = next();
    assert.ok(['invalid', 'skipped'].includes(commit(answer(shaped.taskId, { ops })).status), JSON.stringify(ops[0]));
  }
});

test('update: one new row from the newer words, the old one superseded, every source carried over; a pinned fact is never updated', t => {
  const { a, batch, active, items, sources } = fixture(t);
  const { ids: [first] } = batch(A, ['我住在MOCK-旧城'], () => ({ facts: [{ key: '住处', value: 'MOCK-旧城', quote: '我住在MOCK-旧城', ref: 'o1' }] }));
  const { ids: [second] } = batch(A, ['还是在MOCK-旧城'], () => ({ ops: [{ op: 'confirm', id: 'f1', ref: 'o1' }] }));
  const [old] = active(A);
  const { result, ids: [moved] } = batch(A, ['我搬到MOCK-新城了'], () => ({ ops: [{ op: 'update', id: 'f1', value: 'MOCK-新城', quote: '我搬到MOCK-新城了', ref: 'o1' }] }));
  assert.equal(result.ops.update, 1);
  const [current] = active(A);
  assert.deepEqual([current.key, current.value, current.evidence.observationId, current.evidence.quote, current.valueFrom, current.previousIds, current.source.machine], ['住处', 'MOCK-新城', moved, '我搬到MOCK-新城了', [[moved]], [old.id], 'extracted']);
  assert.deepEqual(sources(current.id), [first, second, moved].sort());
  assert.deepEqual(items(A).find(item => item.id === old.id).status, 'superseded');
  assert.equal(a.store.db.prepare('SELECT COUNT(*) AS n FROM memory_tokens WHERE memory_id=?').get(old.id).n, 0);
  a.setMemoryRetention({ entityId: DEFAULT_ENTITY_ID, id: current.id, pinned: true });
  const { result: pinned } = batch(A, ['我又搬到MOCK-别城了'], () => ({ ops: [{ op: 'update', id: 'f1', value: 'MOCK-别城', ref: 'o1' }, { op: 'fade', id: 'f1' }] }));
  assert.deepEqual(pinned.dropped.map(row => row.reason), ['pinned', 'pinned']);
  assert.deepEqual(active(A).map(item => item.value), ['MOCK-新城']);
});

test('merge: one row for several facts, the union of their sources, its text resting on every part; without a ref it takes the newest evidence', t => {
  const { batch, active, sources } = fixture(t);
  const { ids: [one] } = batch(A, ['我养了一只猫'], () => ({ facts: [{ key: '宠物', value: 'MOCK-一只猫', quote: '我养了一只猫', ref: 'o1' }] }));
  const { ids: [two] } = batch(A, ['猫叫MOCK-煤球'], () => ({ facts: [{ key: '猫的名字', value: 'MOCK-煤球', quote: '猫叫MOCK-煤球', ref: 'o1' }] }));
  const before = active(A);
  const { result } = batch(A, ['MOCK-随便聊聊'], () => ({ ops: [{ op: 'merge', ids: ['f1', 'f2'], value: 'MOCK-养了一只叫煤球的猫', key: '宠物' }] }));
  assert.equal(result.ops.merge, 1);
  const [merged] = active(A);
  assert.deepEqual([merged.key, merged.value, merged.previousIds.sort(), merged.valueFrom], ['宠物', 'MOCK-养了一只叫煤球的猫', before.map(item => item.id).sort(), [[two], [one]]]);
  assert.deepEqual(sources(merged.id), [one, two].sort());
  assert.equal(merged.evidence.observationId, two, 'the newest merged evidence');
});

test('fade: a faded fact is still recalled, searched and read, and association ranks it lower', t => {
  const { a, batch, active } = fixture(t);
  batch(A, ['我喜欢MOCK-海边', '我也喜欢MOCK-山里'], () => ({ facts: [{ key: '喜欢的地方甲', value: 'MOCK-海边 风景', quote: '我喜欢MOCK-海边', ref: 'o1' }, { key: '喜欢的地方乙', value: 'MOCK-山里 风景', quote: '我也喜欢MOCK-山里', ref: 'o2' }] }));
  const rank = () => a.context('qq', { streamId: stream(A), query: '风景', budgetChars: 16000 }).memoryIds.filter(id => active(A).some(item => item.id === id));
  const before = rank(), top = active(A).find(item => item.id === before[0]);
  // Fade the one association ranks first.
  batch(A, ['MOCK-随便聊聊'], task => ({ ops: [{ op: 'fade', id: task.items.facts.find(item => item.key === top.key).id }] }));
  const faded = active(A).find(item => item.faded);
  assert.equal(faded.id, before[0], 'the top-ranked one was faded');
  assert.deepEqual(rank(), [...before].reverse(), 'now ranked below the other');
  assert.ok(FADED_WEIGHT < 1);
  assert.ok(a.memorySearch('qq', { streamId: stream(A), query: '风景' }).items.some(item => item.id === faded.id));
  assert.ok(a.memoryRecall('qq', { streamId: stream(A), fromAt: 0, toAt: 2_000_000_000_000 }).items.some(item => item.id === faded.id));
  assert.equal(a.memoryRead('qq', { streamId: stream(A), id: faded.id }).item.value, faded.value);
});

test('settle: an open intent is closed by consolidation; one already settled is refused; with it on an undated one lapses after ninety days', t => {
  const { a, clock, batch, items } = fixture(t);
  batch(A, ['帮我记着推荐那本书', '我下个月搬家'], () => ({ intents: [{ text: 'MOCK-给对方推荐那本书', quote: '帮我记着推荐那本书', ref: 'o1' }, { text: 'MOCK-问问搬家', quote: '我下个月搬家', ref: 'o2' }] }));
  const { task, result } = batch(A, ['书我已经买到了'], () => ({ ops: [{ op: 'settle', id: 'i2' }, { op: 'settle', id: 'i2' }] }));
  assert.equal(task.items.intents.length, 2);
  assert.deepEqual([result.ops.settle, result.dropped.map(row => row.reason)], [1, ['not_open']]);
  const settled = items(A, 'notes').find(item => item.text === task.items.intents[1].text), open = items(A, 'notes').find(item => item.id !== settled.id);
  assert.deepEqual([settled.state, open.state], ['done', 'open']);
  // The fallback: still open after the old fourteen days, closed (shown as expired) at ninety.
  clock.now = open.at + 89 * DAY;
  assert.equal(items(A, 'notes').find(item => item.id === open.id).state, 'open');
  clock.now = open.at + 90 * DAY;
  assert.equal(items(A, 'notes').find(item => item.id === open.id).state, 'expired');
});

test('portrait: revised during consolidation by id, citing offered facts or this batch\'s digest; a refused sentence is dropped alone; a lock at commit holds; the nightly task hands nothing out while on', t => {
  const { a, clock, batch, say, rollOut, next, commit, answer, active } = fixture(t);
  batch(A, ['我家的猫叫MOCK-煤球'], () => ({ ...catFact('o1'), portrait: [{ op: 'add', text: 'MOCK-画像：养了一只猫。', from: ['f1'] }] }));
  assert.equal(a.currentPortrait(DEFAULT_ENTITY_ID, person(A)), null, 'f1 was not offered by that batch (no fact yet)');
  const { result } = batch(A, ['我周末常去MOCK-海边'], () => ({ portrait: [{ op: 'add', text: 'MOCK-画像：养了一只叫煤球的猫。', from: ['f1'] }, { op: 'add', text: 'MOCK-画像：周末常去海边。', from: ['d'] }, { op: 'add', text: 'MOCK-没有依据', from: [] }, { op: 'add', text: '长'.repeat(121), from: ['f1'] }, { op: 'add', text: 'MOCK-诊断', from: ['f1'] }] }));
  assert.deepEqual([result.portrait.written, result.portrait.sentences, result.portrait.rejected], ['written', 2, { uncited: 1, length: 1, sensitive: 1 }]);
  const shown = () => a.portraitShown(DEFAULT_ENTITY_ID, person(A))?.sentences.map(sentence => sentence.text) ?? [];
  assert.deepEqual(shown(), ['MOCK-画像：养了一只叫煤球的猫。', 'MOCK-画像：周末常去海边。']);
  // Updating a fact and the sentence citing it in one batch: the sentence cites the new row.
  const { task, result: revised } = batch(A, ['我家的猫改名叫MOCK-煤炭了'], () => ({ ops: [{ op: 'update', id: 'f1', value: 'MOCK-煤炭', ref: 'o1' }], portrait: [{ op: 'update', id: 'p1', text: 'MOCK-画像：养了一只叫煤炭的猫。', from: ['f1'] }, { op: 'remove', id: 'p2' }, { op: 'remove', id: 'p9' }] }));
  assert.deepEqual(task.portrait, [{ id: 'p1', text: 'MOCK-画像：养了一只叫煤球的猫。' }, { id: 'p2', text: 'MOCK-画像：周末常去海边。' }]);
  assert.deepEqual([revised.portrait.written, revised.portrait.rejected], ['written', { unknown_id: 1 }]);
  assert.deepEqual(shown(), ['MOCK-画像：养了一只叫煤炭的猫。']);
  assert.deepEqual(a.currentPortrait(DEFAULT_ENTITY_ID, person(A)).sentences[0].from, [active(A)[0].id]);
  assert.equal(a.currentPortrait(DEFAULT_ENTITY_ID, person(A)).by, 'consolidation');
  // Locked after the batch was handed out: nothing is written.
  say(A, 'MOCK-再聊一句'); rollOut(A);
  const open = next();
  a.setPortraitLock({ person: opaquePerson(person(A)), locked: true });
  const locked = commit(answer(open.taskId, { portrait: [{ op: 'add', text: 'MOCK-画像：锁住时写的。', from: ['d'] }] }));
  assert.deepEqual([locked.status, locked.portrait.written, locked.portrait.rejected], ['committed', 'locked', { locked: 1 }]);
  assert.deepEqual(shown(), ['MOCK-画像：养了一只叫煤炭的猫。']);
  // The nightly task: nothing while on (at night, after the day's work), a task when off.
  a.setPortraitLock({ person: opaquePerson(person(A)), locked: false });
  clock.now += DAY;
  a.portraitTrigger({});
  assert.deepEqual(a.portraitNext(DEFAULT_ENTITY_ID), { entityId: DEFAULT_ENTITY_ID, task: null, reason: 'idle' });
  a.setMemorySettings({ maintainById: false });
  a.portraitTrigger({});
  assert.ok(a.portraitNext(DEFAULT_ENTITY_ID).task);
});

test('forget, several sources: forgetting one message keeps the fact with the other and no quote of the forgotten one; forgetting the second deletes it', t => {
  const { a, batch, active, sources, forget } = fixture(t);
  const { ids: [first] } = batch(A, ['我家的猫叫MOCK-煤球'], () => catFact('o1'));
  const { ids: [second] } = batch(A, ['MOCK-煤球今天又睡了一天'], () => ({ ops: [{ op: 'confirm', id: 'f1', ref: 'o1' }] }));
  const [fact] = active(A);
  // The preview lists the fact as staying, with one source fewer; the message is forgotten.
  const preview = forgetPreviewItems(a, { entityId: DEFAULT_ENTITY_ID, ids: [first] });
  assert.ok(!preview.memoryIds.includes(fact.id));
  assert.deepEqual(preview.fewerSources, [{ id: fact.id, dropped: 1, left: 1 }]);
  assert.deepEqual(preview.restored, []);
  const group = preview.groups.find(entry => entry.category === 'fewerSources');
  assert.deepEqual(group.items.map(item => [item.id, item.dropped, item.left, item.why.via?.category]), [[fact.id, 1, 1, 'message']]);
  assert.ok(!preview.groups.some(entry => entry.category === 'facts'));
  forget([first]);
  const [kept] = active(A);
  assert.deepEqual([kept.id, kept.value, sources(kept.id), kept.valueFrom], [fact.id, 'MOCK-煤球', [second], [[second]]]);
  // Its evidence quoted the forgotten message: now the remaining source, unquoted.
  assert.deepEqual([kept.evidence.observationId, kept.evidence.quote], [second, undefined]);
  assert.ok(!JSON.stringify(a.store.db.prepare('SELECT body FROM memory_items WHERE id=?').get(fact.id)).includes('我家的猫叫'));
  // The second message: every source is gone, so is the fact.
  const last = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [second] });
  assert.ok(last.memoryIds.includes(fact.id));
  forget([second]);
  assert.deepEqual(active(A), []);
  assert.equal(a.store.db.prepare('SELECT COUNT(*) AS n FROM memory_items WHERE id=?').get(fact.id).n, 0);
});

test('forget, the item itself: selected directly it goes with every source whatever their number', t => {
  const { a, batch, active, forget } = fixture(t);
  const { ids: [first] } = batch(A, ['我家的猫叫MOCK-煤球'], () => catFact('o1'));
  const { ids: [second] } = batch(A, ['MOCK-煤球今天又睡了一天'], () => ({ ops: [{ op: 'confirm', id: 'f1', ref: 'o1' }] }));
  const [fact] = active(A);
  const preview = forget([fact.id]);
  assert.deepEqual([preview.memoryIds.includes(fact.id), preview.sourceObservationIds.sort(), preview.fewerSources], [true, [first, second].sort(), []]);
  assert.deepEqual(active(A), []);
  assert.deepEqual(a.snapshot().observations.filter(row => [first, second].includes(row.id)).map(row => Boolean(row.forgotten)), [true, true]);
});

test('forget, an update\'s own message: the new value goes and the version it replaced comes back; forgetting that one too brings nothing back', t => {
  const { a, batch, active, items, sources, forget } = fixture(t);
  const { ids: [first] } = batch(A, ['我住在MOCK-旧城'], () => ({ facts: [{ key: '住处', value: 'MOCK-旧城', quote: '我住在MOCK-旧城', ref: 'o1' }] }));
  const [old] = active(A);
  const { ids: [moved] } = batch(A, ['我搬到MOCK-新城了'], () => ({ ops: [{ op: 'update', id: 'f1', value: 'MOCK-新城', ref: 'o1' }] }));
  const [current] = active(A);
  const context = () => a.context('qq', { streamId: stream(A), query: '住处 MOCK-新城 MOCK-旧城', budgetChars: 16000, profile: true });
  assert.ok(context().profileText.includes('MOCK-新城'));
  const preview = forgetPreviewItems(a, { entityId: DEFAULT_ENTITY_ID, ids: [moved] });
  // The old version had no source in what is forgotten: it is not among those losing one.
  assert.deepEqual([preview.memoryIds.includes(current.id), preview.restored, preview.fewerSources], [true, [{ id: old.id, replaces: current.id }], []]);
  assert.deepEqual(preview.groups.find(entry => entry.category === 'restored').items.map(item => [item.id, item.why.via?.id]), [[old.id, current.id]]);
  forget([moved]);
  assert.deepEqual(active(A).map(item => [item.id, item.value]), [[old.id, 'MOCK-旧城']]);
  assert.deepEqual(sources(old.id), [first]);
  assert.ok(!JSON.stringify(context()).includes('MOCK-新城'));
  assert.ok(context().profileText.includes('MOCK-旧城'));
  assert.ok(a.store.db.prepare('SELECT COUNT(*) AS n FROM memory_tokens WHERE memory_id=?').get(old.id).n > 0, 'searchable again');
  // Now the old message: nothing is left and nothing comes back.
  forget([first]);
  assert.deepEqual(active(A), []);
  assert.deepEqual(items(A), []);
});

test('forget cannot bring back what was asked to be forgotten: the old message first, then the update\'s; a merge loses its text when one part is forgotten', t => {
  const { batch, active, items, sources, forget } = fixture(t);
  const { ids: [first] } = batch(A, ['我住在MOCK-旧城'], () => ({ facts: [{ key: '住处', value: 'MOCK-旧城', quote: '我住在MOCK-旧城', ref: 'o1' }] }));
  const { ids: [moved] } = batch(A, ['我搬到MOCK-新城了'], () => ({ ops: [{ op: 'update', id: 'f1', value: 'MOCK-新城', ref: 'o1' }] }));
  const [current] = active(A);
  // The superseded version rested on the old message alone: it goes; the current one stays with the newer source.
  forget([first]);
  assert.deepEqual([active(A).map(item => item.id), items(A).length, sources(current.id)], [[current.id], 1, [moved]]);
  forget([moved]);
  assert.deepEqual(items(A), [], 'no earlier version comes back');
  // A merge: forgetting the message one part came from takes the merged text; the other part comes back alone.
  const { ids: [cat] } = batch(A, ['我养了一只猫'], () => ({ facts: [{ key: '宠物', value: 'MOCK-一只猫', quote: '我养了一只猫', ref: 'o1' }] }));
  batch(A, ['猫叫MOCK-煤球'], () => ({ facts: [{ key: '猫的名字', value: 'MOCK-煤球', quote: '猫叫MOCK-煤球', ref: 'o1' }] }));
  batch(A, ['MOCK-随便聊聊'], () => ({ ops: [{ op: 'merge', ids: ['f1', 'f2'], value: 'MOCK-养了一只叫煤球的猫' }] }));
  assert.deepEqual(active(A).map(item => item.value), ['MOCK-养了一只叫煤球的猫']);
  forget([cat]);
  assert.deepEqual(active(A).map(item => item.value), ['MOCK-煤球']);
});

test('a locked portrait with sentences is never offered: the batch carries no portrait key at all, and its task ID differs from the unlocked one', t => {
  const { a, batch, say, rollOut, next, commit, answer } = fixture(t);
  batch(A, ['我家的猫叫MOCK-煤球'], () => catFact('o1'));
  batch(A, ['我周末常去MOCK-海边'], () => ({ portrait: [{ op: 'add', text: 'MOCK-画像：周末常去海边。', from: ['d'] }] }));
  assert.equal(a.currentPortrait(DEFAULT_ENTITY_ID, person(A)).sentences.length, 1);
  say(A, 'MOCK-再聊一句'); rollOut(A);
  const open = next();
  assert.deepEqual(open.portrait, [{ id: 'p1', text: 'MOCK-画像：周末常去海边。' }]);
  commit({ taskId: open.taskId, outcome: 'invalid' });
  a.setPortraitLock({ person: opaquePerson(person(A)), locked: true });
  const locked = next();
  assert.ok(!Object.hasOwn(locked, 'portrait'));
  assert.doesNotMatch(JSON.stringify(locked), /画像/);
  assert.notEqual(locked.taskId, open.taskId);
  assert.deepEqual(commit(answer(locked.taskId, { portrait: [{ op: 'add', text: 'MOCK-画像：锁住时写的。', from: ['d'] }] })).portrait.written, 'locked');
});
