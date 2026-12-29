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
import { EMBED_MODEL } from '../../capabilities/media/embed.js';
import { SEMANTIC } from '../src/semantic.js';
import { fakeEmbed } from './fake-embedder.js';
import { DEFAULT_PERSONA, renderPersona } from '../src/persona.js';
import { consolidationMessages } from '../../capabilities/memory/consolidation.js';
import { diaryMessages, openDiaryMessages } from '../../capabilities/memory/diary.js';
import { reflectionMessages } from '../../capabilities/memory/reflection.js';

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
  const diary = (text, { live = false } = {}) => {
    if (live) a.diaryTrigger({ entityId: DEFAULT_ENTITY_ID });
    const { task } = a.diaryNext(DEFAULT_ENTITY_ID);
    assert.ok(task, 'a diary is due');
    const id = a.diaryCommit(DEFAULT_ENTITY_ID, { taskId: task.taskId, outcome: 'ok', private: { text }, usedIds: [...task.digests, ...task.notes].map(row => row.ref) }).privateId;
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
  /** A page she reads herself in a wake-up of hers; returns the ID of the record. */
  const read = (title, excerpt) => {
    a.initiativeWake(); const { initiation } = a.initiationNext('qq', {});
    const { activityId } = a.selfRecord('qq', { streamId: OWN, activity: { action: 'read', url: 'https://example.com/MOCK/page' } });
    assert.deepEqual(a.selfRecord('qq', { streamId: OWN, activityResult: { id: activityId, title, excerpt } }), { activityResult: 'recorded' });
    a.initiationAck('qq', { id: initiation.id, outcome: 'done' }); clock.now += 1000;
    return activityId;
  };
  const next = () => a.reflectionNext(DEFAULT_ENTITY_ID);
  const commit = input => a.reflectionCommit(DEFAULT_ENTITY_ID, input);
  const patchState = change => a.store.transaction(() => { const all = a.consolidationState(), own = a.consolidationOwn(all, DEFAULT_ENTITY_ID, clock.now); change(own.reflection ||= {}, own); a.saveConsolidationState(all); });
  /** Runs what is left of a night: every part handed out, answered by `answer(task)` (nothing by default). */
  const drain = (answer = () => ({})) => {
    const parts = [];
    for (let given; (given = next()).task;) parts.push({ task: given.task, result: commit({ taskId: given.task.taskId, outcome: 'ok', ...answer(given.task) }) });
    return parts;
  };
  /** One more reflection on the running day (the staging trigger), all of the last days' material read as new. `whose`: her
   * own part ('own'), or that of the person whose digests hold this text. Returns that part's task and the commit of
   * `answer(task)`; the other parts are answered with nothing. */
  let nights = 0;
  const night = (whose, answer = () => ({})) => {
    clock.now += MINUTE; a.reflectionTrigger({ entityId: DEFAULT_ENTITY_ID });
    patchState(reflection => { reflection.lastAt = ++nights; for (const part of [reflection.own, ...Object.values(reflection.people ?? {})]) if (part) delete part.at; });
    const mine = task => whose === 'own' ? task.kind === 'own' : JSON.stringify(task.digests ?? []).includes(whose);
    const parts = drain(task => mine(task) ? answer(task) : {}), found = parts.find(part => mine(part.task));
    assert.ok(found, `a part of ${whose} is due`);
    return found;
  };
  /** An item kept as the reflection keeps one, of any origin; `origin: undefined` is one of an earlier release. */
  const keep = (kind, text, extra = {}) => {
    const id = `kept-${++seq}`;
    a.store.transaction(() => a.store.insertMemory(DEFAULT_ENTITY_ID, 'notes', { id, kind, text, personId: SELF_PERSON, visibility: 'private', cardId: 'card:default', origin: 'own', sourceType: 'self', taint: false,
      derivedFrom: { diaries: [], memories: [], initiative: [] }, at: clock.now, refreshedAt: clock.now, refreshCount: 0, ...(kind === 'selfdoc' ? {} : { state: kind === 'want' ? 'open' : 'active' }), via: 'reflection', revision: a.store.nextRevision(), ...extra }, a.worldStatus().worldNow, { importance: 0.5 }));
    return id;
  };
  const body = id => JSON.parse(a.store.db.prepare('SELECT body FROM memory_items WHERE id=?').get(id).body);
  const digestOf = uid => a.store.db.prepare("SELECT id FROM memory_items WHERE person_id=? AND kind='digest' ORDER BY rowid DESC LIMIT 1").get(uid === OWNER ? 'person:owner' : person(uid)).id;
  const items = () => a.listMemory({ limit: 100 }).items.filter(item => item.personId === SELF_PERSON).sort((x, y) => x.at - y.at || x.id.localeCompare(y.id));
  /** The ref an item of a task has, by a part of its text. */
  const ref = (task, part) => task.items.find(row => row.text.includes(part)).ref;
  const state = () => a.consolidationState()[DEFAULT_ENTITY_ID];
  const audit = type => a.store.db.prepare("SELECT body FROM audit WHERE json_extract(body,'$.type')=?").all(type).map(row => row.body).join('\n');
  return { a, root, clock, say, propose, chat, diary, wake, learn, read, next, commit, patchState, drain, night, keep, body, digestOf, items, ref, state, audit };
}

test('when: after 03:00, before 05:00 only once nightly consolidation is done (no diary is waited for); only the night that just ended; a part with nothing new is done without a model call', t => {
  const { a, clock, chat, learn, next, commit, state, patchState } = fixture(t);
  chat(A, '我周末去了MOCK-海边潜水', 'MOCK-摘要甲 对方周末去潜水');
  const waiting = stop => { const consolidationWaiting = a.consolidationWaiting; a.consolidationWaiting = () => stop; return () => { a.consolidationWaiting = consolidationWaiting; }; };
  clock.now = at(1, 2);
  assert.deepEqual(next(), { entityId: DEFAULT_ENTITY_ID, task: null, reason: 'idle' });
  clock.now = at(1, 3.5);
  const restore = waiting(true);
  assert.equal(next().reason, 'waiting', 'dialogue of that day is still to be consolidated');
  restore();
  const { task } = next();
  assert.deepEqual([task.day, task.kind, Object.keys(task).sort(), task.digests.map(row => [row.ref, row.text]), task.items, state().calls], [dayName(0), 'chat', ['day', 'digests', 'items', 'kind', 'persona', 'taskId'], [['d1', 'MOCK-摘要甲 对方周末去潜水']], [], 1]);
  assert.ok(task.persona.length > 0 && task.persona.length <= CONSOLIDATION.personaChars);
  assert.equal(state().reflection.own.day, dayName(0), 'her own part had nothing new: done, without a call');
  assert.equal(commit({ taskId: task.taskId, outcome: 'ok' }).status, 'committed');
  assert.equal(state().reflection.lastDay, undefined, 'the night is closed by the next tick, once no part is left');
  assert.deepEqual([next().reason, state().reflection.lastDay, a.consolidationStatus().reflection], ['idle', dayName(0), { lastDay: dayName(0), lastAt: clock.now, skipped: 0, liveDay: null, last: { day: dayName(0), added: 0, refreshed: 0, dropped: 0, doc: null, rejected: {} } }]);
  // Nights that were missed are not made up for: on day 4 only day 3 is looked at, and it has nothing new.
  clock.now = at(4, 5.5);
  assert.deepEqual([next().reason, state().reflection.lastDay, state().calls], ['nothing_new', dayName(3), 0]);
  // From 05:00 on it waits for nothing.
  clock.now = at(4, 12); learn('MOCK-学习笔记 候鸟迁徙靠地磁'); clock.now = at(5, 4);
  const again = waiting(true);
  assert.equal(next().reason, 'waiting');
  clock.now = at(5, 5);
  assert.deepEqual([next().task.kind, state().calls], ['own', 1]);
  again();
  // Out of the day's batches, and paused.
  patchState((_, own) => { own.calls = CONSOLIDATION.perDay; });
  assert.equal(next().reason, 'budget');
  a.setWorldPaused({ paused: true });
  assert.equal(next().reason, 'paused');
});

test('each part is given material of one origin only: her own nobody\'s, a person\'s that person\'s own private digests; no mood, essay or diary is in any part, nor a group digest, a person ID or a label', t => {
  const { a, clock, say, propose, chat, diary, wake, learn, read, keep, drain } = fixture(t);
  a.enableGroup({ capabilityId: 'qq', streamId: `qq:${SELF}:group:999900009001` });
  const mine = say(A, 'MOCK-REPLY 那边暖和', { she: true });
  assert.equal(propose(mine, 'self.note', { text: 'MOCK-自省 挂在甲名下的笔记', kind: 'outer', quote: '那边暖和' }).status, 'accepted');
  chat(A, 'MOCK-A 还没找到房子', 'MOCK-摘要甲 对方要搬家还没找到房子');
  chat(B, 'MOCK-B 在学大提琴', 'MOCK-摘要乙 对方在学琴');
  chat(OWNER, 'MOCK-O 今天加班', 'MOCK-摘要主 对方加班');
  a.store.transaction(() => a.store.insertMemory(DEFAULT_ENTITY_ID, 'experiences', { id: 'group-digest', personId: `group:qq:${SELF}:group:999900009001`, visibility: 'private', kind: 'digest', summary: 'MOCK-群摘要 聊了露营', scope: { kind: 'group' }, toAt: clock.now, at: clock.now, capabilityId: 'qq', streamId: `qq:${SELF}:group:999900009001`, revision: a.store.nextRevision() }, clock.now));
  clock.now = at(1, 4);
  diary('MOCK-私密第0天：有人说要搬家。');
  // Her mood written with everybody's cards before her, one after a read, and an essay: of mixed origin, all of them.
  wake({ mood: 'MOCK 心情 替人着急', note: 'MOCK 随笔 搬家是什么感觉' });
  learn('MOCK-学习笔记 候鸟迁徙靠地磁'); read('MOCK 海的颜色', 'MOCK 海为什么是蓝的：' + '水'.repeat(400));
  keep('wonder', 'MOCK 自己的念头', { taint: true }); clock.now += 1000; keep('view', 'MOCK 自己的看法', { taint: true });
  keep('wonder', 'MOCK 甲的念头', { origin: person(A) }); keep('want', 'MOCK 乙的打算', { origin: person(B), share: true });
  keep('wonder', 'MOCK 旧条目', { origin: undefined }); keep('selfdoc', 'MOCK 旧的自我认识', { origin: undefined });
  const parts = drain().map(part => part.task), sent = parts.map(task => JSON.stringify(task));
  assert.deepEqual(parts.map(task => [task.kind, (task.digests ?? task.seen).map(row => row.text ?? row.title), task.items.map(row => row.text)]), [
    ['own', ['', 'MOCK 海的颜色'], ['MOCK 自己的念头', 'MOCK 自己的看法']],
    ['chat', ['MOCK-摘要主 对方加班'], []],
    ['chat', ['MOCK-摘要甲 对方要搬家还没找到房子'], ['MOCK 甲的念头']],
    ['chat', ['MOCK-摘要乙 对方在学琴'], ['MOCK 乙的打算']],
  ], 'her own first, then the owner, then the others in a fixed order');
  assert.deepEqual([parts[0].seen.map(row => [row.ref, row.kind, [...row.note].length > 100]), parts[0].doc], [[['s1', 'learning', false], ['s2', 'web', true]], undefined], 'no thought came back: no document is asked for');
  // Nothing written by herself, nothing of a group, nothing that says whose part it is, no link, no internal ID.
  assert.doesNotMatch(sent.join('\n'), /替人着急|搬家是什么感觉|私密第0天|挂在甲名下|露营|旧条目|旧的自我认识|[pm]-[0-9a-f]{6}|9999\d{8}|person:|origin|share|derivedFrom|https?:|[0-9a-f]{8}-[0-9a-f]{4}-/);
});

test('what is written has the origin of the task, whatever the answer says; share is kept on a new wonder of a person\'s part alone, and only when it is true; a view and a document come of her own part alone', t => {
  const { clock, chat, learn, night, items, body } = fixture(t);
  chat(A, 'MOCK-A 聊了很久', 'MOCK-摘要甲 聊起潜水'); chat(B, 'MOCK-B 聊了很久', 'MOCK-摘要乙 聊起爬山'); learn('MOCK-学习笔记 一条');
  const claim = { origin: 'own', personId: person(B), cardId: 'card:x' };
  const result = night('摘要甲', () => ({ add: [{ kind: 'wonder', text: 'MOCK 甲一', from: ['d1'], share: true, ...claim }, { kind: 'wonder', text: 'MOCK 甲二', from: ['d1'], share: 'true' }, { kind: 'want', text: 'MOCK 甲三', from: ['d1'], share: true, activity: 'web' }, { kind: 'view', text: 'MOCK 甲四', from: ['d1'] }] })).result;
  assert.deepEqual([result.added, result.rejected], [3, { source: 1 }]);
  assert.equal(night('own', () => ({ add: [{ kind: 'wonder', text: 'MOCK 自一', from: ['s1'], share: true, origin: person(A) }] })).result.added, 1);
  const rows = Object.fromEntries(items().map(item => [item.text, body(item.id)]));
  assert.deepEqual(Object.values(rows).map(item => [item.text, item.origin, item.share, item.sourceType, item.taint, item.cardId]).sort(), [
    ['MOCK 甲一', person(A), true, 'chat', false, 'card:default'], ['MOCK 甲三', person(A), undefined, 'chat', false, 'card:default'], ['MOCK 甲二', person(A), undefined, 'chat', false, 'card:default'], ['MOCK 自一', 'own', undefined, 'web', true, 'card:default'],
  ].sort());
  // A refresh changes neither; the same words in another part are another item.
  clock.now += HOUR; chat(A, 'MOCK-A 又聊了', 'MOCK-摘要甲 又聊起潜水');
  const again = night('摘要甲', task => ({ add: [{ kind: 'wonder', text: 'MOCK 甲二', from: ['d2'], share: true }], refresh: [{ ref: task.items.find(row => row.text === 'MOCK 甲一').ref, from: ['d2'], share: false }] })).result;
  assert.deepEqual([again.added, again.refreshed], [0, 2]);
  assert.deepEqual(['MOCK 甲一', 'MOCK 甲二'].map(text => { const row = body(rows[text].id); return [row.refreshCount, row.share, row.origin]; }), [[1, true, person(A)], [1, undefined, person(A)]]);
  assert.equal(night('摘要乙', () => ({ add: [{ kind: 'wonder', text: 'MOCK 甲一', from: ['d1'] }] })).result.added, 1);
  assert.deepEqual(items().filter(item => item.text === 'MOCK 甲一').map(item => body(item.id).origin).sort(), [person(A), person(B)].sort());
  assert.deepEqual(night('摘要甲', () => ({ doc: { text: 'MOCK 我变了' }, docFrom: ['d1'] })).result.rejected, { doc_not_own: 1 });
  // What the operator is shown: an opaque label, never the person ID.
  const listed = items().filter(item => item.text.startsWith('MOCK 甲一'));
  assert.deepEqual(listed.map(item => [item.origin, item.person]).sort(), [['person', opaquePerson(person(A))], ['person', opaquePerson(person(B))]].sort());
  assert.doesNotMatch(JSON.stringify(listed), /person:qq/);
});

test('every entry of an answer is checked on its own: length, a note delimiter, where a view came from; no name, label or wording is matched; a refresh needs newer material; a drop fades', t => {
  const { a, clock, chat, learn, night, items, keep, ref, audit } = fixture(t);
  chat(A, '我上周末一个人去看了MOCK海边的日出', 'MOCK-摘要甲 对方去看了日出');
  learn('MOCK-学习笔记 日出前的天光叫曙暮光');
  const good = { kind: 'wonder', text: 'MOCK 想多了解天是怎么亮起来的', from: ['s1'] };
  const one = night('own', () => ({ add: [good, { kind: 'want', text: 'MOCK 想找一篇讲曙暮光的文章', activity: 'web', from: ['s1'] }, { kind: 'view', text: 'MOCK 那条笔记讲得太短了', from: ['s1'] }] }));
  assert.deepEqual([one.result.status, one.result.added, one.result.rejected], ['committed', 3, {}]);
  const byKind = () => Object.fromEntries(items().map(item => [item.kind, item])), { wonder, want, view } = byKind();
  assert.deepEqual([wonder, want, view].map(item => [item.kind, item.sourceType, item.taint, item.state, item.cardId, item.refreshCount, item.expiresAt, item.activity, item.via]),
    [['wonder', 'web', true, 'active', 'card:default', 0, undefined, undefined, 'reflection'], ['want', 'web', true, 'open', 'card:default', 0, undefined, 'web', 'reflection'], ['view', 'web', true, 'active', 'card:default', 0, undefined, undefined, 'reflection']]);
  assert.deepEqual([wonder.derivedFrom.diaries, wonder.derivedFrom.memories.length, wonder.importance, wonder.visibility], [[], 1, 0.5, 'private']);
  // Each refusal is a code and a count; the text of a refused entry is kept nowhere.
  const refused = night('own', task => ({ add: [{ kind: 'wonder', text: 'MOCK ' + '长'.repeat(SELF_ITEMS.wonder.chars), from: ['s1'] }, { kind: 'wonder', text: 'MOCK-JUJUE <<<', from: ['s1'] }, { kind: 'want', text: 'MOCK-JUJUE 记忆中枢附注', from: ['s1'] }, { kind: 'view', text: 'MOCK-JUJUE 没看过什么也有看法', from: [ref(task, '天是怎么亮')] }] }));
  assert.equal(refused.result.added, 0);
  assert.deepEqual([refused.result.rejected.too_long, refused.result.rejected.source, Object.values(refused.result.rejected).reduce((sum, n) => sum + n, 0)], [1, 1, 4]);
  assert.doesNotMatch(JSON.stringify([audit('reflection.committed'), a.listMemory({ limit: 100 }).items]), /JUJUE/);
  // People are kept apart by origin: words like theirs are not looked for, in their own part either.
  assert.deepEqual(night('摘要甲', () => ({ add: [{ kind: 'wonder', text: 'MOCK 一个人去看了MOCK海边的日出是什么感觉', from: ['d1'] }] })).result.rejected, {});
  // The same words again: without newer material nothing happens; with a newer note the item is refreshed.
  const again = night('own', task => ({ add: [{ ...good, text: ' MOCK 想多了解天是怎么亮起来的。' }], refresh: [{ ref: ref(task, '曙暮光的文章'), from: ['s1'] }] }));
  assert.deepEqual([again.result.refreshed, again.result.rejected], [0, { no_new_material: 2 }]);
  clock.now += HOUR; learn('MOCK-学习笔记 傍晚也有曙暮光');
  const fresh = night('own', task => ({ add: [{ ...good, from: ['s1', 's2'] }], refresh: [{ ref: ref(task, '曙暮光的文章'), from: ['s2'] }] }));
  assert.deepEqual([fresh.result.refreshed, fresh.result.rejected], [2, {}]);
  const { want: want2 } = byKind(), wonder2 = items().find(item => item.id === wonder.id);
  assert.deepEqual([wonder2.refreshCount, wonder2.refreshedAt, wonder2.derivedFrom.memories.length, want2.refreshCount, want2.derivedFrom.memories.length], [1, clock.now, 2, 1, 2]);
  // However many of a kind there are, one more is kept, and nothing older is pushed out.
  for (let index = 0; index < 20; index++) keep('want', `MOCK 填充 ${index}`);
  const full = night('own', () => ({ add: [{ kind: 'want', text: 'MOCK 想再多一条', from: ['s1'] }] }));
  assert.deepEqual([full.result.added, full.result.rejected, items().filter(item => item.kind === 'want').length], [1, {}, 22]);
  // A drop fades the item: it cannot be refreshed in the same answer, is not handed out again, and stays.
  const dropped = night('own', task => { const ref = task.items.find(row => row.kind === 'view').ref; return { drop: [ref, ref], refresh: [{ ref, from: ['s1'] }] }; });
  assert.deepEqual([dropped.result.dropped, dropped.result.rejected, items().find(item => item.kind === 'view').faded], [1, { not_live: 1 }, true]);
  // Written again from newer material it is on her mind again: the same item, not a second one.
  const back = night('own', task => { assert.ok(!task.items.some(row => row.kind === 'view')); return { add: [{ kind: 'view', text: 'MOCK 那条笔记讲得太短了', from: ['s2'] }] }; });
  assert.deepEqual([back.result.added, back.result.refreshed, items().filter(item => item.kind === 'view').map(item => [item.faded, item.refreshCount])], [0, 1, [[undefined, 1]]]);
});

test('from what she read to her self document: a thought made of it, brought back by more of it, raises a document; none is asked for before a thought came back', t => {
  const { a, clock, learn, night, items, ref, body } = fixture(t);
  const WONDER = '耐心是怎么来的', TEXT = 'MOCK 我好像对安静的东西更有耐心', raise = from => night('own', task => ({ doc: { text: TEXT }, docFrom: from(task) }));
  learn('MOCK-学习笔记 一篇讲耐心的文章');
  night('own', () => ({ add: [{ kind: 'wonder', text: 'MOCK 想多了解耐心是怎么来的', from: ['s1'] }] }));
  const early = raise(task => [ref(task, WONDER)]);
  assert.deepEqual([early.task.doc, early.result.rejected], [undefined, { doc_not_recurring: 1 }]);
  clock.now += HOUR; learn('MOCK-学习笔记 又一篇讲耐心的文章');
  // Brought back by this very answer: it counts from the next reflection on.
  assert.deepEqual(night('own', task => ({ refresh: [{ ref: ref(task, WONDER), from: ['s2'] }], doc: { text: TEXT }, docFrom: [ref(task, WONDER)] })).result.rejected, { doc_not_recurring: 1 });
  const { task, result } = raise(task => [ref(task, WONDER)]), doc = items().find(item => item.kind === 'selfdoc');
  assert.deepEqual([task.doc, result.doc, result.rejected, doc.text, body(doc.id).origin], [{ text: '', locked: false }, 'written', {}, TEXT, 'own']);
});

test('the self document: only from items that came back, at least one, a bounded change a night; versions follow each other; a version of another origin gives way and leaves nothing in the new one', t => {
  const { a, clock, learn, night, items, keep, ref, body } = fixture(t);
  learn('MOCK-学习笔记 一篇讲耐心的文章');
  const old = keep('selfdoc', 'MOCK-旧版 混着大家的事的自我认识', { origin: undefined, derivedFrom: { diaries: ['old-diary'], memories: ['old-memory'], initiative: [] } });
  const WONDER = '耐心是怎么来的', wonder = keep('wonder', 'MOCK 想多了解耐心是怎么来的');
  const doc = (text, from) => night('own', task => { assert.notEqual(task.doc?.locked, true); return { doc: { text }, docFrom: from.map(name => name.startsWith('#') ? ref(task, name.slice(1)) : name) }; }).result;
  const docs = () => items().filter(item => item.kind === 'selfdoc' && item.id !== old);
  assert.deepEqual([doc('MOCK 我好像对安静的东西更有耐心', ['s1']).rejected, doc('MOCK 我好像对安静的东西更有耐心', ['#' + WONDER, 's1']).rejected], [{ doc_not_recurring: 1 }, { doc_not_recurring: 1 }]);
  clock.now += HOUR; learn('MOCK-学习笔记 又一篇');
  night('own', task => ({ refresh: [{ ref: ref(task, WONDER), from: ['s2'] }] }));
  assert.deepEqual(night('own').task.doc, { text: '', locked: false }, 'the current version is of mixed origin: its text is not given');
  assert.deepEqual(doc('MOCK 我好像对安静的东西更有耐心', ['s1']).rejected, { doc_not_recurring: 1 }, 'a page cited alone is no thought of hers');
  assert.deepEqual([doc('MOCK 字' + '多'.repeat(REFLECTION.docDelta), ['#' + WONDER]).rejected, docs()], [{ doc_too_much: 1 }, []]);
  const first = doc('MOCK 我好像对安静的东西更有耐心', ['#' + WONDER]);
  assert.deepEqual([first.doc, first.rejected, docs().map(item => [item.text, item.status, item.by, item.previousId, body(item.id).origin])], ['written', {}, [['MOCK 我好像对安静的东西更有耐心', 'active', 'reflection', undefined, 'own']]]);
  const { derivedFrom } = docs()[0];
  assert.deepEqual([derivedFrom.diaries, derivedFrom.memories.includes(wonder), derivedFrom.memories.some(id => id === old || id === 'old-memory'), items().find(item => item.id === old).status], [[], true, false, 'superseded']);
  // The next reflection is shown the document; the same text again changes nothing; a new version replaces it.
  const shown = night('own', task => { assert.deepEqual(task.doc, { text: 'MOCK 我好像对安静的东西更有耐心', locked: false }); return { doc: { text: 'MOCK 我好像对安静的东西更有耐心' }, docFrom: [ref(task, WONDER)] }; });
  assert.deepEqual(shown.result.rejected, { doc_same: 1 });
  assert.equal(doc('MOCK 我好像对安静的东西更有耐心，也更愿意等', ['#' + WONDER]).doc, 'written');
  const [replaced, current] = docs();
  assert.deepEqual([replaced.status, current.status, current.previousId, current.derivedFrom.memories.includes(replaced.id)], ['superseded', 'active', replaced.id, true]);
  // The owner's lock, read as it stands at the commit.
  a.setSelfDocLock({ cardId: 'card:default', locked: true });
  const locked = night('own', task => { assert.equal(task.doc.locked, true); return { doc: { text: 'MOCK 我变了' }, docFrom: [ref(task, WONDER)] }; });
  assert.deepEqual([locked.result.doc, docs().length], ['doc_locked', 2]);
  assert.equal(editDistance('MOCK 甲乙丙', 'MOCK 甲丁丙戊'), 2);
});

test('the owner\'s page and hand: her items and document per card with where they came from (an opaque label, no ID); a lock holds the document, a clear empties it, an item is deleted alone; none is a forget', async t => {
  const { a, root, clock, learn, chat, diary, night, items, keep, ref, audit } = fixture(t);
  chat(A, 'MOCK-A 聊了很久', 'MOCK-摘要甲');
  clock.now = at(1, 5);
  diary('MOCK-私密第0天：我发现自己喜欢慢慢想一件事。');
  learn('MOCK-学习笔记 一篇讲耐心的文章');
  const WONDER = '耐心是怎么来的';
  keep('wonder', 'MOCK 想多了解耐心是怎么来的', { refreshCount: 1 });
  keep('wonder', 'MOCK 旧条目', { origin: undefined, sourceType: 'diary' });
  night('摘要甲', () => ({ add: [{ kind: 'wonder', text: 'MOCK 想多了解潜水', share: true, from: ['d1'] }] }));
  const write = text => night('own', task => ({ doc: { text }, docFrom: [ref(task, WONDER)] })).result.doc;
  assert.equal(write('MOCK 我好像对安静的东西更有耐心'), 'written');
  assert.equal(write('MOCK 我好像对安静的东西更有耐心，也更愿意等'), 'written');
  const view = a.reflectionView(), [card] = view.cards, epoch = a.entity(DEFAULT_ENTITY_ID).memory_epoch;
  assert.deepEqual([view.cards.length, card.cardId, card.current, card.locked, card.clearedAt, card.doc.text, card.doc.origin, card.versions.map(item => [item.text, item.origin]), view.reflection.lastDay, view.reflection.last.doc],
    [1, 'card:default', true, false, null, 'MOCK 我好像对安静的东西更有耐心，也更愿意等', 'own', [['MOCK 我好像对安静的东西更有耐心', 'own']], dayName(1), 'written']);
  assert.deepEqual(card.items.map(item => [item.text, item.sourceType, item.taint, item.refreshCount, item.state, item.origin, item.person, item.personIsOwner, item.share]).sort(), [
    ['MOCK 想多了解潜水', 'chat', false, 0, 'active', 'person', opaquePerson(person(A)), false, true],
    ['MOCK 想多了解耐心是怎么来的', 'self', false, 1, 'active', 'own', undefined, undefined, undefined],
    ['MOCK 旧条目', 'diary', false, 0, 'active', 'mixed', undefined, undefined, undefined],
  ].sort());
  // IDs of what an item was made from, a person ID or an account are nowhere in the page.
  assert.doesNotMatch(JSON.stringify(view), /derivedFrom|taskId|person:|9999/);
  // The lock: written here, read by the commit; the items still change while it holds.
  for (const input of [{ cardId: 'card:default' }, { cardId: 'card:default', locked: 'yes' }, { cardId: 'card:default', locked: true, text: 'x' }]) assert.throws(() => a.setSelfDocLock(input), { code: 'VALIDATION_ERROR' });
  assert.throws(() => a.setSelfDocLock({ cardId: 'card:none', locked: true }), { code: 'CONFLICT' });
  assert.equal(a.setSelfDocLock({ cardId: 'card:default', locked: true }).locked, true);
  const held = night('own', task => { assert.equal(task.doc.locked, true); return { doc: { text: 'MOCK 我变了' }, docFrom: ['s1'], add: [{ kind: 'wonder', text: 'MOCK 想多了解等待', from: ['s1'] }] }; }).result;
  assert.deepEqual([held.doc, held.added, a.reflectionView().cards[0].locked, a.reflectionView().cards[0].doc.text], ['doc_locked', 1, true, 'MOCK 我好像对安静的东西更有耐心，也更愿意等']);
  assert.equal(a.setSelfDocLock({ cardId: 'card:default', locked: false }).locked, false);
  // The clear: no version is current, the old ones stay listed, the next reflection starts from nothing.
  const cleared = a.clearSelfDoc({ cardId: 'card:default' }), after = a.reflectionView().cards[0];
  assert.deepEqual([cleared.cleared, after.doc, after.versions.map(item => item.text), after.clearedAt, after.locked], [true, null, ['MOCK 我好像对安静的东西更有耐心，也更愿意等', 'MOCK 我好像对安静的东西更有耐心'], clock.now, false]);
  assert.throws(() => a.clearSelfDoc({ cardId: 'card:default' }), { code: 'CONFLICT' });
  const fresh = night('own', task => { assert.deepEqual(task.doc, { text: '', locked: false }); return { doc: { text: 'MOCK 我重新想了想自己' }, docFrom: [ref(task, WONDER)] }; }).result;
  assert.deepEqual([fresh.doc, a.reflectionView().cards[0].doc.text, items().find(item => item.kind === 'selfdoc' && item.status === 'active').previousId], ['written', 'MOCK 我重新想了想自己', undefined]);
  // One item is deleted and nothing else: the document made from it and the diary stay.
  const wonder = items().find(item => item.text.includes(WONDER)), before = items().length;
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
  assert.equal((await call('op.sock', tokens.operator, '/self/item/delete', { id: items().find(item => item.kind === 'wonder').id })).value.deleted, true);
  assert.equal((await call('op.sock', tokens.operator, '/self/item/delete', { id: 'x', text: 'y' })).status, 400);
  assert.equal((await call('op.sock', 'x'.repeat(40), '/self/reflection')).status, 401);
  for (const route of ['/self/reflection', '/self/doc/lock', '/self/doc/clear', '/self/item/delete', '/v1/self/reflection']) assert.notEqual((await call('api.sock', tokens.qq, route, {})).status, 200);
});

test('outcomes: a replayed commit, a changed retry, an answer out of shape, the spend tier, a changed persona card, an item is on her mind however old', t => {
  const { a, clock, learn, next, commit, night, drain, items, keep, state, patchState } = fixture(t);
  learn('MOCK-学习笔记 今天想了想海');
  clock.now = at(1, 5);
  const { task } = next(), ok = { taskId: task.taskId, outcome: 'ok', add: [{ kind: 'wonder', text: 'MOCK 想多了解海', from: ['s1'] }] };
  for (const bad of [{ add: 'x' }, { add: [{ kind: 'selfdoc', text: 'MOCK', from: ['s1'] }] }, { add: [{ kind: 'wonder', text: 'MOCK', from: ['s9'] }] }, { add: [{ kind: 'wonder', text: 'MOCK', from: [] }] }, { add: Array.from({ length: 3 }, (_, index) => ({ kind: 'wonder', text: `MOCK ${index}`, from: ['s1'] })) },
    { refresh: [{ ref: 's1', from: ['s1'] }] }, { drop: ['i1'] }, { doc: { text: 'MOCK' } }, { doc: 'MOCK', docFrom: ['s1'] }]) {
    patchState(reflection => { delete reflection.own.invalid; reflection.issued = task.taskId; });
    assert.deepEqual(commit({ taskId: task.taskId, outcome: 'ok', ...bad }), { status: 'invalid' }, JSON.stringify(bad));
  }
  assert.throws(() => commit({ taskId: task.taskId, outcome: 'ok', person: 'x' }), { code: 'VALIDATION_ERROR' });
  assert.equal(items().length, 0);
  const done = commit(ok);
  assert.deepEqual([done.status, done.added, commit(ok), items().length], ['committed', 1, { status: 'committed', replayed: true }, 1]);
  assert.throws(() => commit({ ...ok, add: [] }), { code: 'CONFLICT' });
  drain();
  assert.equal(state().reflection.lastDay, dayName(0));
  // A request handed out under one persona card is not committed under another.
  clock.now += HOUR; learn('MOCK-学习笔记 又想了想'); a.reflectionTrigger({ entityId: DEFAULT_ENTITY_ID });
  const stale = next().task, card = a.createPersonaCard({ title: 'MOCK 另一张' });
  a.activatePersonaCard({ id: card.id, reason: 'MOCK' });
  assert.throws(() => commit({ taskId: stale.taskId, outcome: 'ok' }), { code: 'CONFLICT' });
  a.activatePersonaCard({ id: 'card:default', reason: 'MOCK' });
  // Half a year later it is still hers to reflect on, while the character budget holds it: the freshest come first.
  const [wonder] = items();
  a.store.db.prepare("UPDATE memory_items SET body=json_set(body,'$.expiresAt',?) WHERE id=?").run(clock.now + DAY, wonder.id);
  clock.now += 180 * DAY; learn('MOCK-学习笔记 很久以后');
  night('own', reflection => { assert.deepEqual(reflection.items.map(row => row.text), ['MOCK 想多了解海']); return {}; });
  for (let index = 0; index < 20; index++) { clock.now += 1000; keep('wonder', `MOCK 填充 ${String(index).padStart(2, '0')} ${'想'.repeat(48)}`); }
  night('own', reflection => { assert.deepEqual([reflection.items.length, reflection.items.at(-1).text.slice(0, 10)], [16, 'MOCK 填充 19']); return {}; });
  assert.equal(items().length, 21);
});

test('the parts of a night do not hold each other up: a part given up after three unusable answers is passed over, the spend tier leaves the rest due, and only when all are done does the night close and let the relations go on', t => {
  const { a, clock, chat, learn, next, commit, state, items, patchState, audit } = fixture(t);
  learn('MOCK-学习笔记 一条'); chat(A, 'MOCK-A 聊了很久', 'MOCK-摘要甲'); chat(B, 'MOCK-B 聊了很久', 'MOCK-摘要乙');
  clock.now = at(1, 4);
  patchState((_, own) => { own.diary = { lastDay: dayName(0) }; });
  const relations = () => a.relationsNext(DEFAULT_ENTITY_ID).reason;
  assert.equal(relations(), 'waiting');
  const own = next().task;
  assert.deepEqual([own.kind, commit({ taskId: own.taskId, outcome: 'ok', add: [{ kind: 'wonder', text: 'MOCK 自己的', from: ['s1'] }] }).added], ['own', 1]);
  // A's part never has a usable answer: three tries, then it is passed over for this night.
  const statuses = [];
  for (let index = 0; index < REFLECTION.maxInvalid; index++) { const { task } = next(); assert.match(JSON.stringify(task), /摘要甲/); statuses.push(commit({ taskId: task.taskId, outcome: 'invalid' }).status); }
  assert.deepEqual([statuses, state().reflection.skipped, relations()], [['invalid', 'invalid', 'skipped'], 1, 'waiting']);
  assert.match(audit('reflection.skipped'), /invalid_output/);
  assert.doesNotMatch(audit('reflection.skipped') + audit('reflection.committed'), /person:|9999/);
  // B's is refused by the spend tier: the batch is returned, and the night goes on from there, not from the start.
  const { task } = next(), calls = state().calls;
  assert.match(JSON.stringify(task), /摘要乙/);
  assert.deepEqual([commit({ taskId: task.taskId, outcome: 'deferred' }), state().calls, a.consolidationStatus().paused, relations(), state().reflection.lastDay], [{ status: 'deferred' }, calls - 1, 'spend', 'waiting', undefined]);
  clock.now += 30 * MINUTE;
  const again = next().task;
  assert.equal(again.taskId, task.taskId);
  assert.equal(commit({ taskId: again.taskId, outcome: 'ok', add: [{ kind: 'wonder', text: 'MOCK 乙的', from: ['d1'] }] }).added, 1);
  assert.deepEqual([relations(), next().reason, state().reflection.lastDay], ['waiting', 'idle', dayName(0)]);
  assert.notEqual(relations(), 'waiting');
  assert.deepEqual([items().map(item => item.text).sort(), a.consolidationStatus().reflection.last], [['MOCK 乙的', 'MOCK 自己的'], { day: dayName(0), added: 2, refreshed: 0, dropped: 0, doc: null, rejected: {} }]);
  // The next night A's digest is no longer new to A's part, and nothing is asked.
  clock.now = at(2, 5);
  assert.equal(next().reason, 'nothing_new');
});

test('a request whose material changed hands or was forgotten since is not committed', t => {
  const { a, clock, chat, next, commit, digestOf, items } = fixture(t);
  chat(A, 'MOCK-A 聊了很久', 'MOCK-摘要甲'); clock.now = at(1, 5);
  const { task } = next(), answer = { taskId: task.taskId, outcome: 'ok', add: [{ kind: 'wonder', text: 'MOCK 念头', from: ['d1'] }] };
  const id = digestOf(A);
  a.store.db.prepare('UPDATE memory_items SET person_id=? WHERE id=?').run(person(B), id);
  assert.throws(() => commit(answer), { code: 'CONFLICT' });
  a.store.db.prepare("UPDATE memory_items SET person_id=?,status='superseded' WHERE id=?").run(person(A), id);
  assert.throws(() => commit(answer), { code: 'CONFLICT' });
  a.store.db.prepare("UPDATE memory_items SET status='active' WHERE id=?").run(id);
  // One handed out by the release before this has no origin.
  a.store.db.prepare("UPDATE maintenance_tasks SET source_ids=json_remove(source_ids,'$.origin') WHERE id=?").run(task.taskId);
  assert.throws(() => commit(answer), { code: 'CONFLICT' });
  assert.deepEqual(items(), []);
});

test('a database of the release before this opens, and its reflection state, items and document are read as they are: they stay in her own space', t => {
  const { a, clock, chat, keep, next, commit, state, patchState, say } = fixture(t);
  clock.now = at(1, 5);
  patchState(reflection => Object.assign(reflection, { lastDay: dayName(0), lastAt: clock.now, skipped: 1, invalid: { day: dayName(0), count: 2 }, last: { day: dayName(0), added: 1, refreshed: 0, dropped: 0, doc: 'written', rejected: {} } }));
  const wonder = keep('wonder', 'MOCK 好奇潮水', { origin: undefined, sourceType: 'diary' }), doc = keep('selfdoc', 'MOCK 旧的自我认识', { origin: undefined });
  clock.now = at(1, 12); chat(A, 'MOCK-A 潮水', 'MOCK-摘要甲 潮水');
  assert.deepEqual([a.reflectionView().cards[0].items.map(item => [item.id, item.origin, item.sourceType]), a.reflectionView().cards[0].doc.id, a.reflectionView().cards[0].doc.origin], [[[wonder, 'mixed', 'diary']], doc, 'mixed']);
  const context = a.context('qq', { streamId: stream(A), query: '潮水', profile: true, selfDoc: true, windowFromAt: clock.now + 1 });
  assert.deepEqual([context.selfText, context.memoryIds.includes(wonder)], ['', false]);
  assert.match((a.initiativeWake(), a.initiationNext('qq', {}).initiation.briefing), /旧的自我认识[\s\S]*好奇潮水|好奇潮水[\s\S]*旧的自我认识/);
  clock.now = at(2, 5);
  const { task } = next();
  assert.deepEqual([task.kind, task.items, task.digests.length], ['chat', [], 1]);
  assert.equal(commit({ taskId: task.taskId, outcome: 'ok' }).status, 'committed');
  assert.deepEqual([next().reason, state().reflection.lastDay, state().reflection.invalid, state().reflection.skipped], ['idle', dayName(1), undefined, 1]);
});

test('from a real reflection to a forget: a thought made from a person\'s digest, the thoughts made of it and what they came to go with the line it all came from, vectors and all; another\'s and her own stay', t => {
  const { a, clock, say, chat, learn, night, items, keep, body, ref } = fixture(t);
  const line = chat(A, '我下个月要去MOCK-雪山徒步', 'MOCK-摘要甲 对方下个月去雪山徒步');
  chat(B, 'MOCK-B 在学大提琴', 'MOCK-摘要乙 对方在学琴'); learn('MOCK-学习笔记 琴弦振动发声');
  night('摘要甲', () => ({ add: [{ kind: 'wonder', text: 'MOCK 想多了解高处的天气', share: true, from: ['d1'] }] }));
  night('摘要乙', () => ({ add: [{ kind: 'wonder', text: 'MOCK 想知道大提琴难不难', from: ['d1'] }] }));
  night('own', () => ({ add: [{ kind: 'view', text: 'MOCK 那条讲琴弦的笔记很清楚', from: ['s1'] }] }));
  // The next night a want is made of that thought alone; a self document and its next version made of such a thought.
  assert.equal(night('摘要甲', task => ({ add: [{ kind: 'want', text: 'MOCK 想找一篇讲山上天气的文章', activity: 'web', from: [ref(task, '高处的天气')] }] })).result.added, 1);
  const wonder = items().find(item => item.text.includes('高处的天气')), want = items().find(item => item.kind === 'want');
  assert.deepEqual([want.derivedFrom.memories.includes(wonder.id), want.derivedFrom.memories.includes(wonder.derivedFrom.memories[0]), body(want.id).origin], [true, true, person(A)], 'an item passes on what it was made from');
  const first = keep('selfdoc', 'MOCK 我好像总想往高处看看', { derivedFrom: { diaries: [], memories: [wonder.id], initiative: [] } });
  a.store.db.prepare("UPDATE memory_items SET status='superseded' WHERE id=?").run(first);
  keep('selfdoc', 'MOCK 我好像总想往更高处看看', { previousId: first });
  const vectors = () => a.store.db.prepare('SELECT memory_id AS id FROM memory_vectors').all().map(row => row.id);
  const pending = a.semanticPending(EMBED_MODEL.id, SEMANTIC.batch), { model, vectors: made } = fakeEmbed(pending.map(item => item.text));
  a.semanticStore({ model, items: pending.map((item, index) => ({ id: item.id, revision: item.revision, vector: made[index] })) });
  assert.ok(vectors().includes(wonder.id) && vectors().includes(want.id));
  const preview = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [line] });
  assert.deepEqual([preview.selfItemIds.length, preview.selfDocIds.length, preview.selfDocCleared], [2, 2, true]);
  a.setWorldPaused({ paused: true });
  a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: [line], expectedMemoryEpoch: preview.memoryEpoch });
  assert.deepEqual(items().map(item => item.text).sort(), ['MOCK 想知道大提琴难不难', 'MOCK 那条讲琴弦的笔记很清楚'].sort());
  assert.ok(!vectors().includes(wonder.id) && !vectors().includes(want.id) && vectors().length > 0);
  const dump = a.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(({ name }) => JSON.stringify(a.store.db.prepare(`SELECT * FROM "${name}"`).all())).join('\n');
  assert.doesNotMatch(dump, /雪山|高处|山上天气/);
  // The open request of that night went with the forget; nothing is committed against it.
  assert.equal(a.store.db.prepare("SELECT COUNT(*) AS n FROM maintenance_tasks WHERE mode='reflection'").get().n, 0);
});

test('a want made of a person\'s chats is shown in her own wake-up, and a read about it settles it', t => {
  const { a, clock, chat, night, items } = fixture(t);
  chat(A, '我周末想去MOCK漫展', 'MOCK-摘要甲 对方周末想去漫展');
  night('摘要甲', () => ({ add: [{ kind: 'want', text: 'MOCK 想查查漫展什么时候开', activity: 'web', from: ['d1'] }] }));
  const [want] = items();
  a.initiativeWake(); const { initiation } = a.initiationNext('qq', {});
  assert.match(initiation.briefing, /MOCK 想查查漫展什么时候开（想做的事 · 来自聊天/);
  const itemRefs = JSON.parse(a.store.db.prepare("SELECT value FROM metadata WHERE key='initiative'").get().value).out.itemRefs, about = Object.keys(itemRefs).find(ref => itemRefs[ref] === want.id);
  const read = a.selfRecord('qq', { streamId: OWN, activity: { action: 'read', url: 'https://example.com/MOCK/expo', about } });
  assert.equal(items()[0].state, 'open', 'a read asked for is not yet done');
  assert.deepEqual(a.selfRecord('qq', { streamId: OWN, activityResult: { id: read.activityId, title: 'MOCK 漫展日程', excerpt: 'MOCK 日程表' } }), { activityResult: 'recorded' });
  assert.deepEqual([items()[0].state, items()[0].settledAt], ['done', clock.now]);
});

test('routes: the reflection calls need the maintenance credential; the operator trigger exists only when the private configuration allows it', async t => {
  const { a, root, clock, chat } = fixture(t);
  chat(A, 'MOCK-A 聊了很久', 'MOCK-摘要甲'); clock.now = at(1, 5);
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
  assert.equal(task.digests.length, 1);
  assert.equal((await client.reflectionCommit({ taskId: task.taskId, outcome: 'ok', add: [{ kind: 'wonder', text: 'MOCK 想多了解海', from: ['d1'] }] })).added, 1);
  await assert.rejects(client.reflectionCommit({ taskId: task.taskId, outcome: 'maybe' }), { code: 'INVALID_REQUEST' });
  assert.equal((await call('op.sock', tokens.operator, '/memory/reflection/trigger', {})).status, 404);
  assert.deepEqual((await call('op2.sock', tokens.operator, '/memory/reflection/trigger', {})).value.day, dayName(1));
});

test('a page she read on her own is material of her own part: the machine-cut title and excerpt alone (no link, no query, no word of what it was about), outside content; her view of it is tainted and follows the read', t => {
  const { a, read, night, items } = fixture(t);
  const id = read('MOCK 海的颜色', 'MOCK 海为什么是蓝的：' + '水'.repeat(400));
  const { task, result } = night('own', () => ({ add: [{ kind: 'view', text: 'MOCK 那篇讲海的文章说得很清楚', from: ['s1'] }, { kind: 'wonder', text: 'MOCK 想多了解海的颜色', from: ['s1'] }] }));
  assert.deepEqual(task.seen.map(row => [Object.keys(row).sort(), row.ref, row.kind, row.title, [...row.note].length, row.note.startsWith('MOCK 海为什么是蓝的')]), [[['kind', 'note', 'ref', 'time', 'title'], 's1', 'web', 'MOCK 海的颜色', 300, true]]);
  assert.doesNotMatch(JSON.stringify(task), /example\.com|https?:/, 'no link and no host is handed to the model');
  assert.deepEqual([result.added, result.rejected], [2, {}]);
  assert.deepEqual(items().map(item => [item.kind, item.sourceType, item.taint, item.derivedFrom]).sort(), [['view', 'web', true, { diaries: [], memories: [], initiative: [id] }], ['wonder', 'web', true, { diaries: [], memories: [], initiative: [id] }]]);
});

test('a whole persona card of 4900 characters reaches consolidation, both diaries and both parts of the reflection, through the client and into the worker\'s request; only one past the fault guard is cut, and said so', async t => {
  const { a, root, clock, say, wake, read, digestOf, body } = fixture(t);
  const persona = { ...DEFAULT_PERSONA, name: 'MOCK-长卡', identity: '身'.repeat(1500), speechStyle: '话'.repeat(1200), examples: Array.from({ length: 18 }, (_, n) => ({ user: `MOCK-问${n}`, assistant: `MOCK-答${n}` })) };
  const rendered = () => renderPersona({ ...persona, userCallName: '你', relationshipStage: 'new' });
  persona.identity += '份'.repeat(4900 - rendered().length);
  assert.equal(rendered().length, 4900);
  a.revisePersona({ expectedRevision: a.health().personaRevision ?? 1, patch: persona, reason: 'MOCK-原因' });
  const token = 'm'.repeat(43), hash = createHash('sha256').update(token).digest('hex');
  fs.writeFileSync(path.join(root, 'maintenance.token'), token, { mode: 0o600 });
  const server = createAuthorityServer({ authority: a, socketPath: path.join(root, 'api.sock'), credentials: [{ hash, role: 'maintenance', entityId: DEFAULT_ENTITY_ID }] });
  await server.start(); t.after(() => server.close());
  const client = new AuthorityClient({ socketPath: path.join(root, 'api.sock'), tokenFile: path.join(root, 'maintenance.token') });
  const sent = (messages, hits) => { assert.deepEqual(hits, []); return JSON.parse(messages[1].content).persona; };
  // Long days of the owner's with many facts: a batch is more than the client's default answer of 32 KiB once the card is in.
  let bytes = 0;
  for (let n = 0; n < 4; n++) {
    for (let line = 0; line < 3; line++) say(OWNER, `MOCK-${n}-${line} ` + '聊'.repeat(1400));
    say(OWNER, 'MOCK-REPLY 嗯', { she: true }); clock.now += 1000;
    a.context('qq', { streamId: stream(OWNER), query: 'MOCK', windowFromAt: clock.now });
    for (let given; (given = await client.consolidationNext()).task;) {
      const hits = []; bytes = Math.max(bytes, Buffer.byteLength(JSON.stringify(given)));
      assert.deepEqual([given.task.personaText, sent(consolidationMessages(given.task, hits), hits)], [rendered(), rendered()]);
      await client.consolidationCommit({ taskId: given.task.taskId, outcome: 'ok', digest: { summary: '摘'.repeat(300), feeling: '感'.repeat(120) }, facts: Array.from({ length: 4 }, (_, k) => ({ key: `MOCK-键${n}-${k}`, value: '值'.repeat(120), quote: 'MOCK', ref: 'o1' })), intents: [] });
      a.processPending();
    }
  }
  assert.ok(bytes > 32768, String(bytes)); assert.ok(body(digestOf(OWNER)));
  wake({ mood: 'MOCK-心情' }); read('MOCK-标题', 'MOCK-摘录 候鸟');
  clock.now = at(1, 5.5);
  const kinds = [];
  for (let given; (given = await client.diaryNext()).task;) {
    const open = given.task.kind === 'open', hits = [];
    assert.deepEqual([given.task.personaText, sent((open ? openDiaryMessages : diaryMessages)(given.task, hits), hits)], [rendered(), rendered()]);
    kinds.push(open ? 'open' : 'private');
    await client.diaryCommit({ taskId: given.task.taskId, outcome: 'ok', [open ? 'open' : 'private']: { text: 'MOCK-日记' }, usedIds: ['d1'] });
  }
  for (let given; (given = await client.reflectionNext()).task;) {
    const hits = [];
    assert.deepEqual([given.task.persona, sent(reflectionMessages(given.task, hits), hits)], [rendered(), rendered()]);
    kinds.push(given.task.kind);
    await client.reflectionCommit({ taskId: given.task.taskId, outcome: 'ok' });
  }
  assert.deepEqual(kinds, ['private', 'open', 'own', 'chat']);
  assert.ok(!a.ceilingsView().rows.some(row => row.name.endsWith('.persona')));
  const e = { persona: JSON.stringify({ ...persona, identity: '身'.repeat(4000), speechStyle: '话'.repeat(4000) }) };
  assert.equal(a.nightPersona(e).length, CONSOLIDATION.personaChars);
  assert.equal(a.ceilingsView().rows.find(row => row.name === 'consolidation.persona').today, 1);
});
