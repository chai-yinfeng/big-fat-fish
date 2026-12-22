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
import { SELF_PERSON } from '../src/identity.js';
import { opaquePerson } from '../src/context.js';
import { REFLECTION, SELF_ITEMS } from '../src/self-items.js';
import { editDistance } from '../src/reflection.js';

// Visibly fake accounts: 12 digits starting with 9999.
const SELF = '999900000001', OWNER = '999900000002', A = '999900000011', B = '999900000012', OWN = 'qq:self';
const stream = uid => `qq:${SELF}:private:${uid}`, actor = uid => `qq:${SELF}:user:${uid}`, person = uid => `person:qq:${uid}`;
const admit = uid => ({ uid, actorId: actor(uid), streamId: stream(uid) });
const MINUTE = 60000, HOUR = 3600000, DAY = 24 * HOUR;
const DAY0 = 1_800_000_000_000 - 16 * HOUR, at = (day, hour = 12) => DAY0 + day * DAY + hour * HOUR;
const dayName = day => new Date(at(day, 12) + 8 * HOUR).toISOString().slice(0, 10);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-reflection-'));
  const clock = { now: at(0, 16) };
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now, random: () => 0.5 });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  a.registerCapability({ id: 'reader', policy: 'learning.v1' });
  a.bindActor({ capabilityId: 'qq', externalActorId: actor(OWNER), personId: 'person:owner' });
  a.bindStream({ capabilityId: 'qq', streamId: stream(OWNER), personId: 'person:owner', audience: 'private' });
  a.admitPerson('qq', admit(A)); a.admitPerson('qq', admit(B));
  a.bindActor({ capabilityId: 'reader', externalActorId: 'reader:author', personId: 'person:reader' });
  a.bindStream({ capabilityId: 'reader', streamId: 'reader:mock', personId: 'person:reader', audience: 'private' });
  // Her night is kept out of the hours these tests run their nights and wake-ups in (sleep.md: a wake-up in it is skipped).
  a.initiationSettings({ wake: { enabled: true, sleepAt: '18:00', wakeAt: '20:00' }, reach: { enabled: true, people: { [opaquePerson(person(A))]: true } } });
  let seq = 0;
  const say = (uid, text, { she = false } = {}) => a.observe('qq', { eventId: `e-${++seq}`, streamId: stream(uid), actorId: she ? 'qq:model' : actor(uid), role: she ? 'assistant' : 'user', text, at: clock.now }).observationId;
  const propose = (observationId, type, payload) => { const proposalId = `p-${++seq}`; a.submit('qq', { proposalId, observationId, type, payload }); a.processPending(); return a.getReceipt('qq', proposalId); };
  /** One exchange with `uid` now, rolled out of the window and consolidated into a digest. Returns the ID of the person's line. */
  const chat = (uid, text, summary) => {
    const line = say(uid, text); say(uid, 'MOCK-REPLY 嗯', { she: true }); clock.now += 1000;
    a.context('qq', { streamId: stream(uid), query: 'MOCK', windowFromAt: clock.now });
    const { task } = a.consolidationNext(DEFAULT_ENTITY_ID);
    assert.equal(a.consolidationCommit(DEFAULT_ENTITY_ID, { taskId: task.taskId, outcome: 'ok', digest: { summary }, facts: [] }).status, 'committed');
    a.processPending();
    return line;
  };
  /** The private diary now due (of the day that ended, or of the running day after a trigger); returns its ID. */
  const diary = (text, { live = false, topics } = {}) => {
    if (live) a.diaryTrigger({ entityId: DEFAULT_ENTITY_ID });
    const { task } = a.diaryNext(DEFAULT_ENTITY_ID);
    assert.ok(task, 'a diary is due');
    const id = a.diaryCommit(DEFAULT_ENTITY_ID, { taskId: task.taskId, outcome: 'ok', private: { text }, ...(topics ? { topics: topics.map(text => ({ text, from: task.digests.map(row => row.ref) })) } : {}), usedIds: [...task.digests, ...task.notes].map(row => row.ref) }).privateId;
    // A triggered day is used up by a tick that finds nothing left.
    if (live) a.diaryNext(DEFAULT_ENTITY_ID);
    return id;
  };
  /** A wake-up in which she writes a mood and/or a note. */
  const wake = record => {
    a.initiativeWake(); const { initiation } = a.initiationNext('qq', {});
    assert.equal(initiation?.kind, 'wake');
    assert.ok(Object.values(a.selfRecord('qq', { streamId: OWN, ...record })).every(result => result === 'accepted'));
    a.initiationAck('qq', { id: initiation.id, outcome: 'done' });
    return initiation;
  };
  const learn = text => {
    const source = a.observe('reader', { eventId: `r-${++seq}`, streamId: 'reader:mock', actorId: 'reader:author', role: 'external', text: `MOCK-外部资料 ${text}`, at: clock.now }).observationId;
    a.submit('reader', { proposalId: `l-${seq}`, observationId: source, type: 'learning.note', payload: { text, quote: text } }); a.processPending();
    return a.listMemory({ person: 'none', limit: 100 }).items.find(item => item.text === text).id;
  };
  const next = () => a.reflectionNext(DEFAULT_ENTITY_ID);
  const commit = input => a.reflectionCommit(DEFAULT_ENTITY_ID, input);
  /** One more reflection on the running day (the staging trigger): the task, and the commit of `answer(task)`. */
  const night = answer => {
    clock.now += MINUTE; a.reflectionTrigger({ entityId: DEFAULT_ENTITY_ID });
    const { task, reason } = next();
    assert.ok(task, `a reflection is due (${reason})`);
    return { task, result: commit({ taskId: task.taskId, outcome: 'ok', ...answer(task) }) };
  };
  const items = () => a.listMemory({ limit: 100 }).items.filter(item => item.personId === SELF_PERSON).sort((x, y) => x.at - y.at || x.id.localeCompare(y.id));
  /** The ref an item of a task has, by a part of its text. */
  const ref = (task, part) => task.items.find(row => row.text.includes(part)).ref;
  const state = () => a.consolidationState()[DEFAULT_ENTITY_ID];
  const audit = type => a.store.db.prepare("SELECT body FROM audit WHERE json_extract(body,'$.type')=?").all(type).map(row => row.body).join('\n');
  return { a, root, clock, say, propose, chat, diary, wake, learn, next, commit, night, items, ref, state, audit };
}

test('when: after 03:00, before 05:00 only once nightly consolidation and that day\'s diary are done; only the night that just ended; nothing new and no item is done without a model call', t => {
  const { a, clock, chat, diary, next, commit, state } = fixture(t);
  chat(A, '我周末去了MOCK-海边潜水', 'MOCK-摘要甲 对方周末去潜水');
  clock.now = at(1, 2);
  assert.deepEqual(next(), { entityId: DEFAULT_ENTITY_ID, task: null, reason: 'idle' });
  clock.now = at(1, 3.5);
  assert.equal(next().reason, 'waiting', 'the diary of that day is not written yet');
  const diaryId = diary('MOCK-私密第0天：有人聊起了潜水，我有点好奇海里的样子。');
  const { task } = next();
  assert.deepEqual([task.day, task.diaries.map(row => [row.ref, row.day]), task.items, task.doc, state().calls], [dayName(0), [['r1', dayName(0)]], [], { text: '', locked: false }, 2]);
  assert.ok(task.persona.length > 0 && task.persona.length <= REFLECTION.personaChars);
  // Nothing identifying leaves Authority: no memory or diary ID, no label, no account.
  assert.doesNotMatch(JSON.stringify(task), new RegExp(`${diaryId}|p-[0-9a-f]{6}|9999\\d{8}|person:`));
  assert.equal(commit({ taskId: task.taskId, outcome: 'ok' }).status, 'committed');
  assert.deepEqual([state().reflection.lastDay, next().reason, a.consolidationStatus().reflection], [dayName(0), 'idle', { lastDay: dayName(0), lastAt: clock.now, skipped: 0, liveDay: null, last: { day: dayName(0), added: 0, refreshed: 0, dropped: 0, doc: null, rejected: {} } }]);
  // Nights that were missed are not made up for: on day 4 only day 3 is looked at, and it has nothing new.
  clock.now = at(4, 5.5);
  assert.deepEqual([next().reason, state().reflection.lastDay, state().calls], ['nothing_new', dayName(3), 0]);
  // From 05:00 on it waits for nothing.
  clock.now = at(4, 12); chat(B, 'MOCK-乙第4天', 'MOCK-摘要乙'); clock.now = at(5, 4);
  assert.equal(next().reason, 'waiting');
  clock.now = at(5, 5);
  assert.equal(next().reason, 'nothing_new', 'no diary of hers is new: a digest is not her material');
  // Paused, and out of the day's batches.
  clock.now = at(5, 12); chat(B, 'MOCK-乙第5天', 'MOCK-摘要乙五'); clock.now = at(6, 5); diary('MOCK-私密第5天');
  const all = a.consolidationState(); all[DEFAULT_ENTITY_ID].calls = CONSOLIDATION.perDay; a.saveConsolidationState(all);
  assert.equal(next().reason, 'budget');
  a.setWorldPaused({ paused: true });
  assert.equal(next().reason, 'paused');
});

test('her input is hers alone: diaries with every label replaced, moods, notes, learning notes and her items; no note bound to a person, no digest, no words of anyone', t => {
  const { a, clock, say, propose, chat, diary, wake, learn, next, night } = fixture(t);
  say(A, 'MOCK-A 我下周要搬去MOCK-南边');
  const mine = say(A, 'MOCK-REPLY 那边暖和', { she: true });
  assert.equal(propose(mine, 'self.note', { text: 'MOCK-自省 挂在甲名下的笔记', kind: 'outer', quote: '那边暖和' }).status, 'accepted');
  chat(A, 'MOCK-A 还没找到房子', 'MOCK-摘要甲 对方要搬家还没找到房子');
  clock.now = at(1, 5);
  diary(`MOCK-私密第0天：${opaquePerson(person(A))} 说要搬家，群里的 m-0a1b2c 也提过。我想了想远行这件事。`);
  wake({ mood: 'MOCK 心情 有点想出门', note: 'MOCK 随笔 远行是什么感觉' });
  learn('MOCK-学习笔记 候鸟迁徙靠地磁');
  const first = night(task => ({ add: [{ kind: 'wonder', text: 'MOCK 想多了解候鸟怎么认路', source: 'diary', from: ['r1'] }] }));
  assert.deepEqual([first.result.added, first.result.rejected], [1, {}]);
  clock.now += HOUR; wake({ mood: 'MOCK 心情 还在想那件事' });
  a.reflectionTrigger({ entityId: DEFAULT_ENTITY_ID });
  const { task } = next(), sent = JSON.stringify(task);
  assert.deepEqual([task.diaries[0].text, task.moods.map(row => row.text), task.essays.map(row => row.text), task.seen.map(row => [row.ref, row.kind, row.note]), task.items.map(row => [row.ref, row.kind, row.text, row.source, row.ageDays, row.refreshed])],
    ['MOCK-私密第0天：某个人 说要搬家，群里的 某个人 也提过。我想了想远行这件事。', ['MOCK 心情 有点想出门', 'MOCK 心情 还在想那件事'], ['MOCK 随笔 远行是什么感觉'], [['s1', 'learning', 'MOCK-学习笔记 候鸟迁徙靠地磁']], [['i1', 'wonder', 'MOCK 想多了解候鸟怎么认路', 'diary', 0, 0]]]);
  assert.doesNotMatch(sent, /挂在甲名下|MOCK-摘要甲|还没找到房子|南边|[pm]-[0-9a-f]{6}|9999\d{8}|person:|derivedFrom|[0-9a-f]{8}-[0-9a-f]{4}-/);
  // The task row keeps the internal IDs; the worker gets short refs.
  assert.match(a.store.db.prepare("SELECT source_ids FROM maintenance_tasks WHERE mode='reflection'").get().source_ids, /"t":"diary"/);
});

test('every entry of an answer is checked on its own: length, where it came from, the filter, the limits; the same words refresh; a refresh needs newer material; a drop fades', t => {
  const { a, clock, say, propose, chat, diary, wake, learn, night, items, ref, audit } = fixture(t);
  const line = say(A, '我上周末一个人去看了MOCK海边的日出');
  assert.equal(propose(line, 'fact.report', { key: 'MOCK 昵称', value: 'MOCK阿树', quote: '一个人去看了' }).status, 'accepted');
  chat(A, 'MOCK-A 很早就起了', 'MOCK-摘要甲 对方去看了日出');
  clock.now = at(1, 5);
  diary('MOCK-私密第0天：有人说起看日出，我想知道天是怎么亮起来的。');
  wake({ mood: 'MOCK 心情 想早起一次' });
  learn('MOCK-学习笔记 日出前的天光叫曙暮光');
  const good = { kind: 'wonder', text: 'MOCK 想多了解天是怎么亮起来的', source: 'chat', from: ['r1'] };
  const one = night(() => ({ add: [good, { kind: 'want', text: 'MOCK 想找一篇讲曙暮光的文章', activity: 'web', from: ['m1'] }, { kind: 'view', text: 'MOCK 那条笔记讲得太短了', from: ['s1'] }, { kind: 'view', text: 'MOCK 没看过什么也有看法', from: ['r1'] }] }));
  assert.deepEqual([one.result.status, one.result.added, one.result.rejected], ['committed', 3, { source: 1 }]);
  const byKind = () => Object.fromEntries(items().map(item => [item.kind, item])), { wonder, want, view } = byKind();
  assert.deepEqual([wonder, want, view].map(item => [item.kind, item.sourceType, item.taint, item.state, item.cardId, item.refreshCount, item.expiresAt, item.activity, item.via]),
    [['wonder', 'chat', false, 'active', 'card:default', 0, undefined, undefined, 'reflection'], ['want', 'self', false, 'open', 'card:default', 0, undefined, 'web', 'reflection'], ['view', 'web', true, 'active', 'card:default', 0, undefined, undefined, 'reflection']]);
  assert.deepEqual([wonder.derivedFrom.diaries.length, wonder.derivedFrom.memories, want.derivedFrom.initiative.length, view.derivedFrom.memories.length, wonder.importance, wonder.visibility], [1, [], 1, 1, 0.5, 'private']);
  // Each refusal is a code and a count; the text of a refused entry is kept nowhere.
  const refused = night(() => ({ add: [{ kind: 'wonder', text: 'MOCK ' + '长'.repeat(SELF_ITEMS.wonder.chars), from: ['r1'] }, { kind: 'wonder', text: 'MOCK-JUJUE 想知道失眠怎么办', from: ['r1'] }, { kind: 'want', text: 'MOCK-JUJUE 想问问 p-0a1b2c', from: ['m1'] }, { kind: 'want', text: 'MOCK-JUJUE 一个人去看了MOCK海边的日出', from: ['m1'] }] }));
  assert.deepEqual([refused.result.added, refused.result.rejected], [0, { too_long: 1, 'sensitive:health': 1, 'sensitive:label': 1, 'sensitive:quote': 1 }]);
  const more = night(() => ({ add: [{ kind: 'wonder', text: 'MOCK-JUJUE 想多了解mock阿树喜欢什么', from: ['r1'] }, { kind: 'wonder', text: 'MOCK-JUJUE 说是聊天来的却没有日记', source: 'chat', from: ['m1'] }, { kind: 'view', text: 'MOCK-JUJUE 说是视频却只有网页', source: 'video', from: ['s1'] }] }));
  assert.deepEqual(more.result.rejected, { 'sensitive:name': 1, source: 2 });
  assert.equal(items().length, 3);
  assert.doesNotMatch(JSON.stringify([audit('reflection.committed'), a.listMemory({ limit: 100 })]), /JUJUE/);
  assert.match(audit('reflection.committed'), /"sensitive:name":1/);
  // The same words again: without newer material nothing happens; with a newer mood the item is refreshed.
  const again = night(task => ({ add: [{ ...good, text: ' MOCK 想多了解天是怎么亮起来的。' }], refresh: [{ ref: ref(task, '曙暮光的文章'), from: ['m1'] }] }));
  assert.deepEqual([again.result.refreshed, again.result.rejected, items().length], [0, { no_new_material: 2 }, 3]);
  clock.now += HOUR; wake({ mood: 'MOCK 心情 今天真的早起了' });
  const fresh = night(task => ({ add: [{ ...good, from: ['r1', task.moods.at(-1).ref] }], refresh: [{ ref: ref(task, '曙暮光的文章'), from: [task.moods.at(-1).ref] }] }));
  assert.deepEqual([fresh.result.refreshed, fresh.result.rejected], [2, {}]);
  const { wonder: wonder2, want: want2 } = byKind();
  assert.deepEqual([wonder2.refreshCount, wonder2.refreshedAt, wonder2.derivedFrom.initiative.length, want2.refreshCount, want2.derivedFrom.initiative.length], [1, clock.now, 1, 1, 2]);
  // However many of a kind there are, one more is kept, and nothing older is pushed out.
  for (let index = 0; index < 20; index++) a.store.transaction(() => a.store.insertMemory(DEFAULT_ENTITY_ID, 'notes', { id: `filler-${index}`, kind: 'want', text: `MOCK 填充 ${index}`, personId: SELF_PERSON, visibility: 'private', cardId: 'card:default', derivedFrom: { diaries: [], memories: [], initiative: [] }, at: clock.now, refreshedAt: clock.now, state: 'open', revision: a.store.nextRevision() }, clock.now, { importance: 0.5 }));
  const full = night(() => ({ add: [{ kind: 'want', text: 'MOCK 想再多一条', from: ['m1'] }] }));
  assert.deepEqual([full.result.added, full.result.rejected, items().filter(item => item.kind === 'want').length], [1, {}, 22]);
  // A drop fades the item: it cannot be refreshed in the same answer, is not handed out again, and stays.
  const dropped = night(task => { const ref = task.items.find(row => row.kind === 'view').ref; return { drop: [ref, ref], refresh: [{ ref, from: ['r1'] }] }; });
  assert.deepEqual([dropped.result.dropped, dropped.result.rejected, items().find(item => item.kind === 'view').faded], [1, { not_live: 1 }, true]);
  // Written again from newer material it is on her mind again: the same item, not a second one.
  clock.now += HOUR; learn('MOCK-学习笔记 傍晚也有曙暮光');
  const back = night(task => { assert.ok(!task.items.some(row => row.kind === 'view')); return { add: [{ kind: 'view', text: 'MOCK 那条笔记讲得太短了', from: [task.seen.at(-1).ref] }] }; });
  assert.deepEqual([back.result.added, back.result.refreshed, items().filter(item => item.kind === 'view').map(item => [item.faded, item.refreshCount])], [0, 1, [[undefined, 1]]]);
});

test('the self document: locked by the owner, never from outside content alone, only from items that came back, a bounded change a night; versions follow each other', t => {
  const { a, clock, chat, diary, wake, learn, night, items, ref } = fixture(t);
  chat(A, 'MOCK-A 聊了很久', 'MOCK-摘要甲');
  clock.now = at(1, 5);
  diary('MOCK-私密第0天：我发现自己喜欢慢慢想一件事。');
  wake({ mood: 'MOCK 心情 安静' });
  learn('MOCK-学习笔记 一篇讲耐心的文章');
  night(() => ({ add: [{ kind: 'wonder', text: 'MOCK 想多了解耐心是怎么来的', from: ['r1'] }, { kind: 'view', text: 'MOCK 那篇文章说得有点满', from: ['s1'] }] }));
  const WONDER = '耐心是怎么来的', VIEW = '说得有点满';
  const doc = (text, from) => night(task => ({ doc: { text }, docFrom: from.map(name => name.startsWith('#') ? ref(task, name.slice(1)) : name) })).result;
  const docs = () => items().filter(item => item.kind === 'selfdoc');
  assert.deepEqual([doc('MOCK 我好像对安静的东西更有耐心', ['s1']).rejected, doc('MOCK 我好像对安静的东西更有耐心', ['#' + VIEW]).rejected], [{ doc_taint: 1 }, { doc_not_recurring: 1 }]);
  assert.deepEqual(doc('MOCK 我好像对安静的东西更有耐心', ['#' + WONDER, 'r1']).rejected, { doc_not_recurring: 1 }, 'the wonder has not come back yet');
  clock.now += HOUR; wake({ mood: 'MOCK 心情 还是安静' });
  night(task => ({ refresh: [{ ref: ref(task, WONDER), from: [task.moods.at(-1).ref] }] }));
  assert.deepEqual([doc('MOCK 字' + '多'.repeat(REFLECTION.docDelta), ['#' + WONDER]).rejected, doc('MOCK 想知道失眠怎么办', ['#' + WONDER]).rejected, docs()], [{ doc_too_much: 1 }, { 'sensitive:health': 1 }, []]);
  const first = doc('MOCK 我好像对安静的东西更有耐心', ['#' + WONDER, 'r1']);
  assert.deepEqual([first.doc, first.rejected, docs().map(item => [item.text, item.status, item.by, item.previousId, item.taint])], ['written', {}, [['MOCK 我好像对安静的东西更有耐心', 'active', 'reflection', undefined, false]]]);
  // The next reflection is shown the document; the same text again changes nothing; a new version replaces it.
  const shown = night(task => { assert.deepEqual(task.doc, { text: 'MOCK 我好像对安静的东西更有耐心', locked: false }); return { doc: { text: 'MOCK 我好像对安静的东西更有耐心' }, docFrom: ['r1'] }; });
  assert.deepEqual(shown.result.rejected, { doc_same: 1 });
  assert.equal(doc('MOCK 我好像对安静的东西更有耐心，也更愿意等', ['r1']).doc, 'written');
  const [old, current] = docs();
  assert.deepEqual([old.status, current.status, current.previousId, current.derivedFrom.memories.includes(old.id), current.derivedFrom.diaries.length], ['superseded', 'active', old.id, true, 1]);
  // The owner's lock (written by the console later; the metadata key is read as it stands at the commit).
  a.store.db.prepare("INSERT INTO metadata(key,value) VALUES('reflection',?)").run(JSON.stringify({ [DEFAULT_ENTITY_ID]: { cards: { 'card:default': { locked: true } } } }));
  const locked = night(task => { assert.equal(task.doc.locked, true); return { doc: { text: 'MOCK 我变了' }, docFrom: ['r1'] }; });
  assert.deepEqual([locked.result.doc, docs().length], ['doc_locked', 2]);
  assert.equal(editDistance('MOCK 甲乙丙', 'MOCK 甲丁丙戊'), 2);
});

test('the owner\'s page and hand: her items and document per card without what they came from; a lock holds the document, a clear empties it, an item is deleted alone; none is a forget', async t => {
  const { a, root, clock, chat, diary, wake, night, items, ref, audit } = fixture(t);
  chat(A, 'MOCK-A 聊了很久', 'MOCK-摘要甲');
  clock.now = at(1, 5);
  diary('MOCK-私密第0天：我发现自己喜欢慢慢想一件事。');
  wake({ mood: 'MOCK 心情 安静' });
  night(() => ({ add: [{ kind: 'wonder', text: 'MOCK 想多了解耐心是怎么来的', from: ['r1'] }, { kind: 'want', text: 'MOCK 想找一篇讲耐心的文章', activity: 'web', from: ['r1'] }] }));
  clock.now += HOUR; wake({ mood: 'MOCK 心情 还是安静' });
  night(task => ({ refresh: [{ ref: ref(task, '耐心是怎么来的'), from: [task.moods.at(-1).ref] }] }));
  const write = text => night(task => ({ doc: { text }, docFrom: [ref(task, '耐心是怎么来的'), 'r1'] })).result.doc;
  assert.equal(write('MOCK 我好像对安静的东西更有耐心'), 'written');
  assert.equal(write('MOCK 我好像对安静的东西更有耐心，也更愿意等'), 'written');
  const view = a.reflectionView(), [card] = view.cards, epoch = a.entity(DEFAULT_ENTITY_ID).memory_epoch;
  assert.deepEqual([view.cards.length, card.cardId, card.current, card.locked, card.clearedAt, card.doc.text, card.versions.map(item => item.text), view.reflection.lastDay, view.reflection.last.doc],
    [1, 'card:default', true, false, null, 'MOCK 我好像对安静的东西更有耐心，也更愿意等', ['MOCK 我好像对安静的东西更有耐心'], dayName(1), 'written']);
  assert.deepEqual(card.items.map(item => [item.kind, item.text, item.sourceType, item.taint, item.refreshCount, item.state, item.activity]).sort(),
    [['want', 'MOCK 想找一篇讲耐心的文章', 'diary', false, 0, 'open', 'web'], ['wonder', 'MOCK 想多了解耐心是怎么来的', 'diary', false, 1, 'active', undefined]]);
  // IDs of what an item was made from, a person's label or an account are nowhere in the page.
  assert.doesNotMatch(JSON.stringify(view), /derivedFrom|taskId|p-[0-9a-f]{6}|9999/);
  // The lock: written here, read by the commit; the items still change while it holds.
  for (const input of [{ cardId: 'card:default' }, { cardId: 'card:default', locked: 'yes' }, { cardId: 'card:default', locked: true, text: 'x' }]) assert.throws(() => a.setSelfDocLock(input), { code: 'VALIDATION_ERROR' });
  assert.throws(() => a.setSelfDocLock({ cardId: 'card:none', locked: true }), { code: 'CONFLICT' });
  assert.equal(a.setSelfDocLock({ cardId: 'card:default', locked: true }).locked, true);
  const held = night(task => { assert.equal(task.doc.locked, true); return { doc: { text: 'MOCK 我变了' }, docFrom: ['r1'], add: [{ kind: 'wonder', text: 'MOCK 想多了解等待', from: ['r1'] }] }; }).result;
  assert.deepEqual([held.doc, held.added, a.reflectionView().cards[0].locked, a.reflectionView().cards[0].doc.text], ['doc_locked', 1, true, 'MOCK 我好像对安静的东西更有耐心，也更愿意等']);
  assert.equal(a.setSelfDocLock({ cardId: 'card:default', locked: false }).locked, false);
  // The clear: no version is current, the old ones stay listed, the next reflection starts from nothing.
  const cleared = a.clearSelfDoc({ cardId: 'card:default' }), after = a.reflectionView().cards[0];
  assert.deepEqual([cleared.cleared, after.doc, after.versions.map(item => item.text), after.clearedAt, after.locked], [true, null, ['MOCK 我好像对安静的东西更有耐心，也更愿意等', 'MOCK 我好像对安静的东西更有耐心'], clock.now, false]);
  assert.throws(() => a.clearSelfDoc({ cardId: 'card:default' }), { code: 'CONFLICT' });
  const fresh = night(task => { assert.deepEqual(task.doc, { text: '', locked: false }); return { doc: { text: 'MOCK 我重新想了想自己' }, docFrom: [ref(task, '耐心是怎么来的'), 'r1'] }; }).result;
  assert.deepEqual([fresh.doc, a.reflectionView().cards[0].doc.text, items().find(item => item.kind === 'selfdoc' && item.status === 'active').previousId], ['written', 'MOCK 我重新想了想自己', undefined]);
  // One item is deleted and nothing else: the want made beside it, the document made from it and the diary stay.
  const wonder = items().find(item => item.text.includes('耐心是怎么来的')), before = items().length;
  assert.throws(() => a.deleteSelfItem({ id: items().find(item => item.kind === 'selfdoc').id }), { code: 'CONFLICT' });
  assert.throws(() => a.deleteSelfItem({ id: a.listMemory({ limit: 100 }).items.find(item => item.kind === 'digest').id }), { code: 'CONFLICT' });
  assert.deepEqual([a.deleteSelfItem({ id: wonder.id }).deleted, items().length, a.listMemory({ limit: 100 }).diaries.length], [true, before - 1, 1]);
  assert.throws(() => a.deleteSelfItem({ id: wonder.id }), { code: 'CONFLICT' });
  // None of it is a forget: no pause was needed, no conversation retired, and the audit holds IDs only.
  assert.deepEqual([a.worldStatus().paused, a.entity(DEFAULT_ENTITY_ID).memory_epoch, a.cleanupPending().length], [false, epoch, 0]);
  for (const type of ['reflection.doc-locked', 'reflection.doc-cleared', 'reflection.item-deleted']) { assert.ok(audit(type)); assert.doesNotMatch(audit(type), /MOCK/); }
  // The routes are the operator's: a page (GET) and three writes; a capability credential reaches none of them.
  const tokens = { qq: 'q'.repeat(40), operator: 'o'.repeat(40) }, hash = token => createHash('sha256').update(token).digest('hex');
  const app = createAuthorityServer({ authority: a, socketPath: path.join(root, 'api.sock'), credentials: [{ hash: hash(tokens.qq), role: 'capability', capabilityId: 'qq' }] });
  const operator = createOperatorServer({ authority: a, socketPath: path.join(root, 'op.sock'), tokenHash: hash(tokens.operator), origins: [] });
  await app.start(); await operator.start();
  t.after(async () => { await operator.close(); await app.close(); });
  const call = (socket, token, route, body) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(root, socket), path: route, method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, res => { let raw = ''; res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(raw) })); });
    req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  assert.equal((await call('op.sock', tokens.operator, '/self/reflection')).value.cards[0].doc.text, 'MOCK 我重新想了想自己');
  assert.equal((await call('op.sock', tokens.operator, '/self/doc/lock', { cardId: 'card:default', locked: true })).value.locked, true);
  assert.equal((await call('op.sock', tokens.operator, '/self/doc/clear', { cardId: 'card:default' })).value.cleared, true);
  assert.equal((await call('op.sock', tokens.operator, '/self/doc/clear', { cardId: 'card:default' })).status, 409);
  assert.equal((await call('op.sock', tokens.operator, '/self/item/delete', { id: items().find(item => item.kind === 'want').id })).value.deleted, true);
  assert.equal((await call('op.sock', tokens.operator, '/self/item/delete', { id: 'x', text: 'y' })).status, 400);
  assert.equal((await call('op.sock', 'x'.repeat(40), '/self/reflection')).status, 401);
  for (const route of ['/self/reflection', '/self/doc/lock', '/self/doc/clear', '/self/item/delete', '/v1/self/reflection']) assert.notEqual((await call('api.sock', tokens.qq, route, {})).status, 200);
});

test('outcomes: a replayed commit, a changed retry, an answer out of shape (three give the night up), the spend tier, a changed persona card, an item is on her mind however old', t => {
  const { a, clock, chat, diary, wake, next, commit, night, items, state, audit } = fixture(t);
  chat(A, 'MOCK-A 聊了很久', 'MOCK-摘要甲');
  clock.now = at(1, 5);
  diary('MOCK-私密第0天：今天想了想海。');
  const { task } = next(), ok = { taskId: task.taskId, outcome: 'ok', add: [{ kind: 'wonder', text: 'MOCK 想多了解海', from: ['r1'] }] };
  // The spend tier refused the call: the batch is returned and the night stays due.
  const before = state().calls;
  assert.deepEqual([commit({ taskId: task.taskId, outcome: 'deferred' }), state().calls, a.consolidationStatus().paused, next().task.taskId], [{ status: 'deferred' }, before - 1, 'spend', task.taskId]);
  for (const bad of [{ add: 'x' }, { add: [{ kind: 'selfdoc', text: 'MOCK', from: ['r1'] }] }, { add: [{ kind: 'wonder', text: 'MOCK', from: ['r9'] }] }, { add: [{ kind: 'wonder', text: 'MOCK', from: [] }] }, { add: Array.from({ length: 3 }, (_, index) => ({ kind: 'wonder', text: `MOCK ${index}`, from: ['r1'] })) },
    { refresh: [{ ref: 'r1', from: ['r1'] }] }, { drop: ['i1'] }, { doc: { text: 'MOCK' } }, { doc: 'MOCK', docFrom: ['r1'] }]) {
    a.store.transaction(() => { const all = a.consolidationState(); delete all[DEFAULT_ENTITY_ID].reflection.invalid; all[DEFAULT_ENTITY_ID].reflection.issued = task.taskId; a.saveConsolidationState(all); });
    assert.deepEqual(commit({ taskId: task.taskId, outcome: 'ok', ...bad }), { status: 'invalid' }, JSON.stringify(bad));
  }
  assert.throws(() => commit({ taskId: task.taskId, outcome: 'ok', person: 'x' }), { code: 'VALIDATION_ERROR' });
  assert.equal(items().length, 0);
  const done = commit(ok);
  assert.deepEqual([done.status, done.added, commit(ok), items().length], ['committed', 1, { status: 'committed', replayed: true }, 1]);
  assert.throws(() => commit({ ...ok, add: [] }), { code: 'CONFLICT' });
  // Three unusable answers give the night up.
  clock.now += HOUR; wake({ mood: 'MOCK 心情 一' });
  a.reflectionTrigger({ entityId: DEFAULT_ENTITY_ID });
  const statuses = [];
  for (let index = 0; index < REFLECTION.maxInvalid; index++) statuses.push(commit({ taskId: next().task.taskId, outcome: 'invalid' }).status);
  assert.deepEqual([statuses, state().reflection.skipped, next().reason], [['invalid', 'invalid', 'skipped'], 1, 'idle']);
  assert.match(audit('reflection.skipped'), /invalid_output/);
  // A request handed out under one persona card is not committed under another.
  a.reflectionTrigger({ entityId: DEFAULT_ENTITY_ID });
  const stale = next().task, card = a.createPersonaCard({ title: 'MOCK 另一张' });
  a.activatePersonaCard({ id: card.id, reason: 'MOCK' });
  assert.throws(() => commit({ taskId: stale.taskId, outcome: 'ok' }), { code: 'CONFLICT' });
  a.activatePersonaCard({ id: 'card:default', reason: 'MOCK' });
  // Half a year later it is still hers to reflect on, while the character budget holds it: the freshest come first.
  const [wonder] = items();
  a.store.db.prepare("UPDATE memory_items SET body=json_set(body,'$.expiresAt',?) WHERE id=?").run(clock.now + DAY, wonder.id);
  clock.now += 180 * DAY; wake({ mood: 'MOCK 心情 很久以后' });
  night(reflection => { assert.deepEqual(reflection.items.map(row => row.text), ['MOCK 想多了解海']); return {}; });
  for (let index = 0; index < 20; index++) { clock.now += 1000; a.store.transaction(() => a.store.insertMemory(DEFAULT_ENTITY_ID, 'notes', { id: `filler-${index}`, kind: 'wonder', text: `MOCK 填充 ${String(index).padStart(2, '0')} ${'想'.repeat(48)}`, personId: SELF_PERSON, visibility: 'private', cardId: 'card:default', derivedFrom: { diaries: [], memories: [], initiative: [] }, at: clock.now, refreshedAt: clock.now, state: 'active', revision: a.store.nextRevision() }, clock.now, { importance: 0.5 })); }
  night(reflection => { assert.deepEqual([reflection.items.length, reflection.items.at(-1).text.slice(0, 10)], [16, 'MOCK 填充 19']); return {}; });
  assert.equal(items().length, 21);
});

test('from a real reflection to a forget: what she kept from a diary, from a mood and from those items goes when the line it all came from is forgotten', t => {
  const { a, clock, say, propose, chat, diary, wake, learn, night, items, ref } = fixture(t);
  const line = say(A, '我下个月要去MOCK-雪山徒步');
  assert.equal(propose(line, 'intent.note', { text: 'MOCK-打算甲 问问徒步准备', quote: '要去' }).status, 'accepted');
  chat(A, 'MOCK-A 有点担心体力', 'MOCK-摘要甲 对方下个月去雪山徒步');
  chat(B, 'MOCK-B 在学大提琴', 'MOCK-摘要乙 对方在学琴');
  clock.now = at(1, 5);
  const diaryId = diary('MOCK-私密第0天：有人要去走很远的山路，我也想知道高处是什么样。');
  // A wake-up whose briefing shows A's digest and intent; her mood of it is material too.
  clock.now += HOUR; wake({ mood: 'MOCK 心情 想看看很高的地方' });
  const first = night(task => ({ add: [{ kind: 'wonder', text: 'MOCK 想多了解高处的天气', source: 'chat', from: ['r1'] }, { kind: 'wonder', text: 'MOCK 想知道云从上面看是什么样', from: [task.moods[0].ref] }] }));
  assert.equal(first.result.added, 2);
  clock.now += HOUR; chat(B, 'MOCK-B 今天练了音阶', 'MOCK-摘要乙 今天练琴'); diary('MOCK-私密第1天：今天只是听人说练琴。', { live: true });
  // The next night: a want made from the first wonder, the wonder refreshed from the new diary, then a document from it.
  const second = night(task => ({ add: [{ kind: 'want', text: 'MOCK 想找一篇讲山上天气的文章', activity: 'web', from: [ref(task, '高处的天气')] }], refresh: [{ ref: ref(task, '高处的天气'), from: [task.diaries.at(-1).ref] }] }));
  assert.deepEqual([second.result.added, second.result.refreshed, second.result.rejected], [1, 1, {}]);
  const third = night(task => ({ doc: { text: 'MOCK 我好像总想往高处看看' }, docFrom: [ref(task, '高处的天气')] }));
  assert.equal(third.result.doc, 'written');
  const kept = Object.fromEntries(items().map(item => [item.text, item]));
  assert.deepEqual([kept['MOCK 想多了解高处的天气'].derivedFrom.diaries.includes(diaryId), kept['MOCK 想找一篇讲山上天气的文章'].derivedFrom.diaries.includes(diaryId), kept['MOCK 我好像总想往高处看看'].derivedFrom.diaries.includes(diaryId)], [true, true, true], 'an item passes on what it was made from');
  // Something of her own that has nothing to do with A: her view of what she read herself.
  clock.now += HOUR; learn('MOCK-学习笔记 琴弦振动发声');
  assert.equal(night(task => ({ add: [{ kind: 'view', text: 'MOCK 那条讲琴弦为什么会响的笔记很清楚', from: [task.seen[0].ref] }] })).result.added, 1);
  const preview = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [line] });
  assert.deepEqual([preview.selfItemIds.length, preview.selfDocIds.length, preview.selfDocCleared, preview.initiative.moodIds.length], [3, 1, true, 1]);
  a.setWorldPaused({ paused: true });
  a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: [line], expectedMemoryEpoch: preview.memoryEpoch });
  assert.deepEqual(items().map(item => item.text), ['MOCK 那条讲琴弦为什么会响的笔记很清楚']);
  const dump = a.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(({ name }) => JSON.stringify(a.store.db.prepare(`SELECT * FROM "${name}"`).all())).join('\n');
  assert.doesNotMatch(dump, /雪山|高处|山上天气|云从上面|很高的地方|山路/);
  assert.match(dump, /琴弦为什么会响/);
  // The open request of that night went with the forget; nothing is committed against it.
  assert.equal(a.store.db.prepare("SELECT COUNT(*) AS n FROM maintenance_tasks WHERE mode='reflection'").get().n, 0);
});

/** Two private diaries naming topics of chats (with A on day 0, with B on the running day 1), and two diaries the
 * reflection does not take topics from (another persona card's, and one older than a week). */
function topicDiaries(f) {
  const { a, clock, chat, diary, propose, say } = f;
  chat(A, '我周末想去MOCK漫展', 'MOCK-摘要甲 对方周末想去漫展');
  clock.now = at(1, 5);
  const first = diary('MOCK-私密第0天：有人聊起了漫展和深海。', { topics: ['MOCK某个漫展', 'MOCK深海鱼', 'MOCK小舟的画'] });
  // A name that became known after that diary was written: its topic is filtered out of the reflection's input.
  assert.equal(propose(say(A, 'MOCK-A 叫我MOCK小舟就行'), 'fact.report', { key: 'MOCK 昵称', value: 'MOCK小舟', quote: '叫我' }).status, 'accepted');
  clock.now += HOUR; chat(B, 'MOCK-B 最近迷上了一个歌手的现场', 'MOCK-摘要乙 对方在看演唱会回放');
  const second = diary('MOCK-私密第1天：又有人说到漫展。', { live: true, topics: ['MOCK 某个漫展。', 'MOCK某歌手的 live'] });
  const insert = (body) => a.store.db.prepare('INSERT INTO diaries(id,entity_id,kind,status,revision,world_at,body) VALUES(?,?,?,?,?,?,?)').run(`diary-${body.day}`, DEFAULT_ENTITY_ID, 'private', 'private', a.store.nextRevision(), clock.now, JSON.stringify({ v: 2, text: 'MOCK-旁的日记', readDiaryIds: [], ...body }));
  insert({ day: '2026-01-01', cardId: 'card:default', topics: ['MOCK-JUJUE 一周以前的话题'], at: clock.now - 8 * DAY });
  insert({ day: '2026-01-02', cardId: 'card:other', topics: ['MOCK-JUJUE 别的卡的话题'], at: clock.now });
  return { first, second };
}

test('the topics of chats her private diaries of the last week named are material of the reflection: once each, under short refs, filtered again; a want made of one is from chat and derived from every diary that named it, and a wake-up that reads about it settles it', t => {
  const f = fixture(t), { a, clock, night, items } = f;
  const { first, second } = topicDiaries(f);
  const { task, result } = night(task => {
    const topic = text => task.topics.find(row => row.text === text).ref;
    return { add: [{ kind: 'want', text: 'MOCK 想查查那个漫展什么时候开', activity: 'web', from: [topic('MOCK 某个漫展。')] }, { kind: 'wonder', text: 'MOCK 想知道深海鱼怎么发光', source: 'diary', from: [topic('MOCK深海鱼')] },
      { kind: 'wonder', text: 'MOCK 想多了解现场演出', source: 'chat', from: [task.diaries.find(row => row.text.includes('第1天')).ref] }] };
  });
  // The newest diary's wording of a topic both named; another card's, a week-old one and a now-known name are left out.
  assert.deepEqual(task.topics.map(row => row.ref), ['t1', 't2', 't3']);
  assert.deepEqual(task.topics.map(row => row.text).sort(), ['MOCK 某个漫展。', 'MOCK深海鱼', 'MOCK某歌手的 live'].sort());
  assert.ok(task.topics.every(row => Object.keys(row).join() === 'ref,text,from' && row.from === 'chat'));
  assert.doesNotMatch(JSON.stringify(task), new RegExp(`JUJUE|小舟|${first}|${second}|derivedFrom|p-[0-9a-f]{6}|9999\\d{8}`));
  // A topic alone is no diary: "diary" must cite one. "chat" may cite a topic or a diary.
  assert.deepEqual([result.added, result.rejected], [2, { source: 1 }]);
  const want = items().find(item => item.kind === 'want'), wonder = items().find(item => item.kind === 'wonder');
  assert.deepEqual([want.sourceType, want.taint, want.activity, want.state, want.derivedFrom.diaries.sort(), want.derivedFrom.memories, want.derivedFrom.initiative], ['chat', false, 'web', 'open', [first, second].sort(), [], []]);
  assert.deepEqual([wonder.text, wonder.sourceType, wonder.derivedFrom.diaries], ['MOCK 想多了解现场演出', 'chat', [second]]);
  // Her next wake-up shows the want under a short ref; a read about it settles it, like any want.
  clock.now += HOUR; a.initiativeWake(); const { initiation } = a.initiationNext('qq', {});
  assert.equal(initiation?.kind, 'wake');
  assert.match(initiation.briefing, /MOCK 想查查那个漫展什么时候开（想做的事 · 来自聊天/);
  const itemRefs = JSON.parse(a.store.db.prepare("SELECT value FROM metadata WHERE key='initiative'").get().value).out.itemRefs, about = Object.keys(itemRefs).find(ref => itemRefs[ref] === want.id);
  const read = a.selfRecord('qq', { streamId: OWN, activity: { action: 'read', url: 'https://example.com/MOCK/expo', about } });
  assert.equal(read.activity, 'accepted');
  assert.equal(items().find(item => item.id === want.id).state, 'open', 'a read asked for is not yet done');
  assert.deepEqual(a.selfRecord('qq', { streamId: OWN, activityResult: { id: read.activityId, title: 'MOCK 漫展日程', excerpt: 'MOCK 日程表' } }), { activityResult: 'recorded' });
  a.initiationAck('qq', { id: initiation.id, outcome: 'done' });
  assert.deepEqual([items().find(item => item.id === want.id).state, items().find(item => item.id === want.id).settledAt], ['done', clock.now]);
});

test('a forget follows a topic back to the diaries that named it: forgetting the line behind one diary takes along what was made of its topics, and what was made of another diary\'s topics stays', t => {
  const f = fixture(t), { a, night, items } = f;
  const { first, second } = topicDiaries(f);
  // `second` was written from B's digest only (its topics: the show, and the fair again).
  const line = a.store.db.prepare("SELECT o.id FROM observations o WHERE json_extract(o.body,'$.text')=?").get('MOCK-B 最近迷上了一个歌手的现场').id;
  const { result } = night(task => {
    const topic = text => task.topics.find(row => row.text === text).ref;
    return { add: [{ kind: 'want', text: 'MOCK 想查查那个漫展什么时候开', activity: 'web', from: [topic('MOCK 某个漫展。')] }, { kind: 'want', text: 'MOCK 想看一段现场演出', activity: 'video', from: [topic('MOCK某歌手的 live')] },
      { kind: 'wonder', text: 'MOCK 想知道深海鱼怎么发光', from: [topic('MOCK深海鱼')] }] };
  });
  assert.deepEqual([result.added, items().map(item => item.sourceType)], [3, ['chat', 'chat', 'chat']]);
  const preview = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [line] });
  // Through the digest and `diary_sources` to the diary, and from it along `derivedFrom.diaries` to what its topics made.
  assert.deepEqual([preview.diaryIds, preview.selfItemIds.length], [[second], 2]);
  a.setWorldPaused({ paused: true });
  a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: [line], expectedMemoryEpoch: preview.memoryEpoch });
  assert.deepEqual(items().map(item => item.text), ['MOCK 想知道深海鱼怎么发光']);
  const diaryIds = a.store.db.prepare('SELECT id FROM diaries').all().map(row => row.id);
  assert.deepEqual([diaryIds.includes(first), diaryIds.includes(second)], [true, false]);
  const dump = a.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(({ name }) => JSON.stringify(a.store.db.prepare(`SELECT * FROM "${name}"`).all())).join('\n');
  assert.doesNotMatch(dump, /某歌手|现场演出|漫展什么时候开/);
  assert.match(dump, /MOCK某个漫展/, 'the topic stays in the diary that is not forgotten');
});

test('routes: the reflection calls need the maintenance credential; the operator trigger exists only when the private configuration allows it', async t => {
  const { a, root, clock, chat, diary } = fixture(t);
  chat(A, 'MOCK-A 聊了很久', 'MOCK-摘要甲'); clock.now = at(1, 5); diary('MOCK-私密第0天：今天想了想海。');
  const tokens = { qq: 'q'.repeat(40), maintenance: 'm'.repeat(40), admin: 'a'.repeat(40), operator: 'o'.repeat(40) }, hash = token => createHash('sha256').update(token).digest('hex');
  const app = createAuthorityServer({ authority: a, socketPath: path.join(root, 'api.sock'), credentials: [{ hash: hash(tokens.qq), role: 'capability', capabilityId: 'qq' }, { hash: hash(tokens.maintenance), role: 'maintenance', entityId: DEFAULT_ENTITY_ID }, { hash: hash(tokens.admin), role: 'admin' }] });
  const plain = createOperatorServer({ authority: a, socketPath: path.join(root, 'op.sock'), tokenHash: hash(tokens.operator), origins: [] });
  const staging = createOperatorServer({ authority: a, socketPath: path.join(root, 'op2.sock'), tokenHash: hash(tokens.operator), origins: [], allowDiaryTrigger: true });
  await app.start(); await plain.start(); await staging.start();
  t.after(async () => { await staging.close(); await plain.close(); await app.close(); });
  const call = (socket, token, route, body) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(root, socket), path: route, method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, res => { let raw = ''; res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(raw) })); });
    req.on('error', reject); req.end(JSON.stringify(body));
  });
  for (const token of [tokens.qq, tokens.admin]) for (const route of ['/v1/maintenance/reflection/next', '/v1/maintenance/reflection/commit']) assert.equal((await call('api.sock', token, route, {})).status, 403);
  assert.equal((await call('api.sock', tokens.maintenance, '/v1/maintenance/reflection/next', { day: 'x' })).status, 400);
  fs.writeFileSync(path.join(root, 'maintenance.token'), tokens.maintenance, { mode: 0o600 });
  const client = new AuthorityClient({ socketPath: path.join(root, 'api.sock'), tokenFile: path.join(root, 'maintenance.token') });
  const { task } = await client.reflectionNext();
  assert.equal(task.diaries.length, 1);
  assert.equal((await client.reflectionCommit({ taskId: task.taskId, outcome: 'ok', add: [{ kind: 'wonder', text: 'MOCK 想多了解海', from: ['r1'] }] })).added, 1);
  await assert.rejects(client.reflectionCommit({ taskId: task.taskId, outcome: 'maybe' }), { code: 'INVALID_REQUEST' });
  assert.equal((await call('op.sock', tokens.operator, '/memory/reflection/trigger', {})).status, 404);
  assert.deepEqual((await call('op2.sock', tokens.operator, '/memory/reflection/trigger', {})).value.day, dayName(1));
});

test('a page she read on her own is material of the next reflection: a machine note under a ref, outside content; her view of it is tainted and follows the read', t => {
  const { a, clock, chat, diary, night, items } = fixture(t);
  chat(A, 'MOCK-A 聊了很久', 'MOCK-摘要甲');
  clock.now = at(1, 5);
  diary('MOCK-私密第0天：今天想了想海。');
  a.initiativeWake(); const { initiation } = a.initiationNext('qq', {});
  const read = a.selfRecord('qq', { streamId: OWN, activity: { action: 'read', url: 'https://example.com/MOCK/sea' } });
  a.selfRecord('qq', { streamId: OWN, activityResult: { id: read.activityId, title: 'MOCK 海的颜色', excerpt: 'MOCK 海为什么是蓝的：' + '水'.repeat(400) } });
  // A read the executor never reported on is no material.
  a.initiationAck('qq', { id: initiation.id, outcome: 'done' });
  clock.now += HOUR; a.initiativeWake(); const later = a.initiationNext('qq', {}).initiation;
  a.selfRecord('qq', { streamId: OWN, activity: { action: 'read', url: 'https://example.org/MOCK/lost' } });
  a.initiationAck('qq', { id: later.id, outcome: 'done' });
  const { task, result } = night(task => ({ add: [{ kind: 'view', text: 'MOCK 那篇讲海的文章说得很清楚', from: ['s1'] }, { kind: 'wonder', text: 'MOCK 想多了解海的颜色', source: 'web', from: ['s1'] }] }));
  assert.deepEqual(task.seen.map(row => [row.ref, row.kind, row.title, [...row.note].length, row.note.startsWith('MOCK 海为什么是蓝的')]), [['s1', 'web', 'MOCK 海的颜色', 300, true]]);
  assert.doesNotMatch(JSON.stringify(task), /example\.com|https?:/, 'no link and no host is handed to the model');
  assert.deepEqual([result.added, result.rejected], [2, {}]);
  assert.deepEqual(items().map(item => [item.kind, item.sourceType, item.taint, item.derivedFrom]).sort(), [['view', 'web', true, { diaries: [], memories: [], initiative: [read.activityId] }], ['wonder', 'web', true, { diaries: [], memories: [], initiative: [read.activityId] }]]);
  // Outside content alone is never raised into her self document, however often it comes back.
  const doc = night(task => ({ doc: { text: 'MOCK 我喜欢海' }, docFrom: ['s1'] })).result;
  assert.deepEqual(doc.rejected, { doc_taint: 1 });
});

test('what she wrote in a wake-up after a page she read in it is outside content to the reflection: an item made from it is tainted and no document is raised from it; what she wrote before the read is hers', t => {
  const { a, clock, chat, diary, night, items, ref } = fixture(t);
  chat(A, 'MOCK-A 聊了很久', 'MOCK-摘要甲');
  clock.now = at(1, 5);
  diary('MOCK-私密第0天：今天想了想海。');
  const record = input => a.selfRecord('qq', { streamId: OWN, ...input });
  const readIn = (url, title, excerpt, before = {}, after = {}) => {
    a.initiativeWake(); const { initiation } = a.initiationNext('qq', {});
    if (Object.keys(before).length) assert.ok(Object.values(record(before)).every(value => value === 'accepted'));
    const read = record({ activity: { action: 'read', url } });
    assert.equal(record({ activityResult: { id: read.activityId, title, excerpt } }).activityResult, 'recorded');
    clock.now += MINUTE;
    if (Object.keys(after).length) assert.ok(Object.values(record(after)).every(value => value === 'accepted'));
    a.initiationAck('qq', { id: initiation.id, outcome: 'done' });
  };
  readIn('https://example.com/MOCK/sea', 'MOCK 海的颜色', 'MOCK 海为什么是蓝的', { note: 'MOCK 随笔 读之前：我喜欢慢慢想事情' }, { mood: 'MOCK 心情 读完有点想去海边', note: 'MOCK 随笔 读之后：海原来是这样' });
  const essay = (task, part) => task.essays.find(row => row.text.includes(part)).ref;
  const { task, result } = night(task => ({ add: [
    { kind: 'wonder', text: 'MOCK 想多了解海边的天气', source: 'self', from: [essay(task, '读之后'), task.moods[0].ref] },
    { kind: 'wonder', text: 'MOCK 想多了解慢慢想事情', source: 'self', from: [essay(task, '读之前')] },
  ] }));
  assert.deepEqual([result.added, result.rejected], [2, {}]);
  // The mark stays inside Authority: the model is shown the same rows as before.
  assert.deepEqual(task.essays.map(row => Object.keys(row).sort()), [['ref', 'text', 'time'], ['ref', 'text', 'time']]);
  assert.deepEqual(items().map(item => [item.text, item.taint]).sort(), [['MOCK 想多了解慢慢想事情', false], ['MOCK 想多了解海边的天气', true]]);
  // No document from the essay written after the read, alone or with the mood of that wake-up.
  const doc = (text, from) => night(task => ({ doc: { text }, docFrom: from(task) })).result;
  assert.deepEqual(doc('MOCK 我好像喜欢海', task => [essay(task, '读之后')]).rejected, { doc_taint: 1 });
  assert.deepEqual(doc('MOCK 我好像喜欢海', task => [essay(task, '读之后'), task.moods[0].ref]).rejected, { doc_taint: 1 });
  // Nor from the item made of them once it has come back (refreshed from a later page).
  clock.now += HOUR;
  readIn('https://example.com/MOCK/sea2', 'MOCK 海边', 'MOCK 海边的天气');
  const refreshed = night(task => ({ refresh: [{ ref: ref(task, '海边的天气'), from: [task.seen.find(row => row.title === 'MOCK 海边').ref] }] })).result;
  assert.equal(refreshed.refreshed, 1);
  assert.deepEqual(doc('MOCK 我好像喜欢海', task => [ref(task, '海边的天气')]).rejected, { doc_taint: 1 });
  assert.deepEqual(items().filter(item => item.kind === 'selfdoc'), []);
  // What she wrote before the read raises a document as always.
  assert.equal(doc('MOCK 我喜欢慢慢想事情', task => [essay(task, '读之前')]).doc, 'written');
});
