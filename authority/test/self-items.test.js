import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Authority, DEFAULT_ENTITY_ID } from '../src/engine.js';
import { SELF_PERSON } from '../src/identity.js';
import { SELF_ITEMS, SELF_ITEM_KINDS, selfItemState } from '../src/self-items.js';
import { refusedSelfText } from '../src/wake.js';
import { DEFAULT_CARD_ID } from '../src/cards.js';

// Visibly fake accounts: 12 digits starting with 9999.
const SELF = '999900000001', OWNER = '999900000002', A = '999900000011', B = '999900000012';
const G1 = `qq:${SELF}:group:999900009001`, OWN = 'qq:self';
const stream = uid => `qq:${SELF}:private:${uid}`, actor = uid => `qq:${SELF}:user:${uid}`;
const admit = uid => ({ uid, actorId: actor(uid), streamId: stream(uid) });
const HOUR = 3600000, DAY = 24 * HOUR;
// Midnight of a Beijing day; `at(day, hour)` is that hour of the Beijing day `day` days later.
const DAY0 = 1_800_000_000_000 - 16 * HOUR, at = (day, hour = 12) => DAY0 + day * DAY + hour * HOUR;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-self-items-'));
  const clock = { now: at(0, 16) };
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  a.registerCapability({ id: 'reader', policy: 'learning.v1' });
  a.bindActor({ capabilityId: 'qq', externalActorId: actor(OWNER), personId: 'person:owner' });
  a.bindStream({ capabilityId: 'qq', streamId: stream(OWNER), personId: 'person:owner', audience: 'private' });
  a.admitPerson('qq', admit(A)); a.admitPerson('qq', admit(B));
  a.bindActor({ capabilityId: 'reader', externalActorId: 'reader:author', personId: 'person:reader' });
  a.bindStream({ capabilityId: 'reader', streamId: 'reader:mock', personId: 'person:reader', audience: 'private' });
  // Her own conversation, as the first wake-up binds it.
  a.store.db.prepare('INSERT INTO streams(capability_id,stream_id,person_id,audience,entity_id) VALUES(?,?,?,?,?)').run('qq', OWN, SELF_PERSON, 'private', DEFAULT_ENTITY_ID);
  let seq = 0;
  const say = (uid, text, { she = false } = {}) => a.observe('qq', { eventId: `e-${++seq}`, streamId: stream(uid), actorId: she ? 'qq:model' : actor(uid), role: she ? 'assistant' : 'user', text, at: clock.now }).observationId;
  /** One exchange with `uid` now, rolled out of the window and consolidated into a digest. Returns the ID of the person's line. */
  const chat = (uid, text, summary) => {
    const line = say(uid, text); say(uid, 'MOCK-REPLY 嗯', { she: true }); clock.now += 1000;
    a.context('qq', { streamId: stream(uid), query: 'MOCK', windowFromAt: clock.now });
    const { task } = a.consolidationNext(DEFAULT_ENTITY_ID);
    assert.equal(a.consolidationCommit(DEFAULT_ENTITY_ID, { taskId: task.taskId, outcome: 'ok', digest: { summary }, facts: [] }).status, 'committed');
    a.processPending();
    return line;
  };
  /** The private diary of the day now due; returns its ID. */
  const diary = text => {
    const { task } = a.diaryNext(DEFAULT_ENTITY_ID);
    assert.ok(task, 'a diary is due');
    return a.diaryCommit(DEFAULT_ENTITY_ID, { taskId: task.taskId, outcome: 'ok', private: { text }, usedIds: [...task.digests, ...task.notes].map(row => row.ref) }).privateId;
  };
  /** One of her own items, written the way the reflection will write one (store.insertMemory under person:self). */
  const item = (kind, text, { derivedFrom = {}, status = 'active', ...extra } = {}) => {
    const id = `self-${++seq}`;
    a.store.transaction(() => a.store.insertMemory(DEFAULT_ENTITY_ID, 'notes', {
      id, kind, text, personId: SELF_PERSON, visibility: 'private', cardId: 'card:default', origin: 'own', sourceType: 'diary', taint: false,
      derivedFrom: { diaries: [], memories: [], initiative: [], ...derivedFrom }, at: clock.now, refreshedAt: clock.now, refreshCount: 0,
      ...(kind === 'selfdoc' ? {} : { state: kind === 'want' ? 'open' : 'active' }), via: 'reflection', revision: a.store.nextRevision(), ...extra,
    }, a.worldStatus().worldNow, { importance: SELF_ITEMS.importance, status }));
    return id;
  };
  /** Everything a conversation can get at: the context (window reported, profile asked for), a search, a recall, a read of each ID. */
  const reads = (capabilityId, streamId, query, ids = []) => {
    const far = clock.now + 1, context = a.context(capabilityId, { streamId, query, profile: true, budgetChars: 16000, windowFromAt: far });
    return JSON.stringify([context.text, context.profileText, context.continuationText, a.context(capabilityId, { streamId, budgetChars: 16000 }).text, a.memorySearch(capabilityId, { streamId, query, limit: 32, windowFromAt: far }),
      a.memorySearch(capabilityId, { streamId, query: '', limit: 32 }), a.memoryRecall(capabilityId, { streamId, fromAt: 0, toAt: far, limit: 16, windowFromAt: far }).items, ids.map(id => a.memoryRead(capabilityId, { streamId, id, windowFromAt: far }).item)]);
  };
  const ids = () => a.store.db.prepare('SELECT id FROM memory_items WHERE person_id=? ORDER BY id').all(SELF_PERSON).map(row => row.id);
  const forget = selected => {
    const preview = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: selected });
    a.setWorldPaused({ paused: true });
    const applied = a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: selected, expectedMemoryEpoch: preview.memoryEpoch });
    a.cleanupPending().forEach(job => a.cleanupComplete({ id: job.id, memoryEpoch: job.memoryEpoch, report: { sdkPurged: true, localSourcesPurged: true, platform: 'outside-control' } }));
    a.setWorldPaused({ paused: false });
    return { preview, applied };
  };
  return { a, clock, say, chat, diary, item, reads, ids, forget };
}

test('her own items are read in no group and no learning capability, and by no memory tool of a person\'s conversation, not even one wrongly marked public; a private conversation associates her view and wonder only', t => {
  const { a, item, reads } = fixture(t);
  a.enableGroup({ capabilityId: 'qq', streamId: G1 });
  const own = { wonder: item('wonder', 'MOCK-ZIYOU 想多了解深海的鱼'), want: item('want', 'MOCK-ZIYOU 想找个讲深海的片子', { activity: 'video' }), view: item('view', 'MOCK-ZIYOU 那篇讲深海的文章写得很慢'), selfdoc: item('selfdoc', 'MOCK-ZIYOU 我好像对安静的东西更有耐心') };
  const query = 'MOCK-ZIYOU 深海 安静', people = [A, B, OWNER].map(stream), far = a.now() + 1;
  const closed = () => [['qq', G1], ['reader', 'reader:mock']].map(([capabilityId, streamId]) => reads(capabilityId, streamId, query, Object.values(own))).join('\n');
  const tools = () => JSON.stringify(people.map(streamId => [a.memorySearch('qq', { streamId, query, limit: 32, windowFromAt: far }), a.memorySearch('qq', { streamId, query: '', limit: 32 }), a.memoryRecall('qq', { streamId, fromAt: 0, toAt: far, limit: 16, windowFromAt: far }).items, Object.values(own).map(id => a.memoryRead('qq', { streamId, id, windowFromAt: far }).item)]));
  const associated = () => people.map(streamId => a.context('qq', { streamId, query, budgetChars: 16000, windowFromAt: far }).memoryIds.sort());
  const check = () => { assert.doesNotMatch(closed() + tools(), /ZIYOU|深海|self-\d/); assert.deepEqual(associated(), people.map(() => [own.wonder, own.view].sort())); };
  check();
  // Were one ever marked public (no route does it), it would still be nobody else's.
  a.store.db.prepare("UPDATE memory_items SET visibility='public' WHERE person_id=?").run(SELF_PERSON);
  check();
});

test('in her own conversation a view is associated; a wonder and a want are found by her memory tools only, the self document by nothing; an old, a dropped or a settled one is still found, and an earlier release\'s expiresAt means nothing', t => {
  const { a, clock, item, reads } = fixture(t);
  const wonder = item('wonder', 'MOCK-ZIYOU 好奇甲'), want = item('want', 'MOCK-ZIYOU 打算乙'), doc = item('selfdoc', 'MOCK-ZIYOU 文档丙'), old = item('selfdoc', 'MOCK-ZIYOU 旧文档', { status: 'superseded' });
  const view = item('view', 'MOCK-ZIYOU 看法丁');
  const query = 'MOCK-ZIYOU 好奇甲 打算乙 文档丙 看法丁 旧文档', associated = () => a.context('qq', { streamId: OWN, query, budgetChars: 16000 }).text;
  const found = () => a.memorySearch('qq', { streamId: OWN, query, limit: 32 }).items;
  assert.match(associated(), /看法丁/);
  assert.doesNotMatch(associated(), /好奇甲|打算乙|文档丙|旧文档/);
  assert.deepEqual(new Set(found().map(row => row.id)), new Set([wonder, want, view]));
  assert.doesNotMatch(reads('qq', OWN, query, [doc, old]), /文档丙|旧文档/);
  assert.deepEqual(a.memoryRead('qq', { streamId: OWN, id: view }).item, { id: view, kind: 'view', label: '你自己看过、读过之后的看法（你自己记的）', text: 'MOCK-ZIYOU 看法丁', date: '2027-01-15' });
  // Two years on, one of them dropped, one settled, one written by a release that gave items an end: all still found.
  const patch = (id, fields) => a.store.db.prepare('UPDATE memory_items SET body=json_patch(body,?) WHERE id=?').run(JSON.stringify(fields), id);
  const from = clock.now - 1, to = clock.now + 1;
  patch(wonder, { faded: true }); patch(want, { state: 'done' }); patch(view, { expiresAt: clock.now + DAY });
  clock.now += 730 * DAY;
  assert.match(associated(), /看法丁/);
  assert.deepEqual(new Map(found().map(row => [row.id, row.done === true])), new Map([[wonder, false], [want, true], [view, false]]));
  assert.deepEqual(new Set(a.memoryRecall('qq', { streamId: OWN, fromAt: from, toAt: to }).items.map(row => row.id)), new Set([wonder, want, view]));
  assert.doesNotMatch(JSON.stringify([found(), a.memoryRead('qq', { streamId: OWN, id: view }), a.reflectionView()]), /expiresAt/);
  // What she has on her mind: the ones neither dropped nor settled.
  assert.deepEqual(a.liveSelfItems(DEFAULT_ENTITY_ID, DEFAULT_CARD_ID).map(row => row.id), [view]);
});

test('a view is read back in her own conversation under the persona card it was written under only, like every other read of her items', t => {
  const { a, item, reads } = fixture(t);
  const { id: other } = a.createPersonaCard({ title: 'MOCK-乙卡' });
  const mine = item('view', 'MOCK-ZIYOU 默认卡的看法'), theirs = item('view', 'MOCK-ZIYOU 乙卡的看法', { cardId: other });
  const seen = () => reads('qq', OWN, 'MOCK-ZIYOU 默认卡的看法 乙卡的看法', [mine, theirs]);
  const live = cardId => a.liveSelfItems(DEFAULT_ENTITY_ID, cardId).map(entry => entry.text);
  assert.match(seen(), /默认卡的看法/);
  assert.doesNotMatch(seen(), /乙卡的看法/);
  assert.equal(a.memoryRead('qq', { streamId: OWN, id: theirs }).item, null);
  a.activatePersonaCard({ id: other, reason: 'MOCK' });
  assert.match(seen(), /乙卡的看法/);
  assert.doesNotMatch(seen(), /默认卡的看法/);
  assert.equal(a.memoryRead('qq', { streamId: OWN, id: mine }).item, null);
  // The reflection's material and her briefing take her items through liveSelfItems, of one card.
  assert.deepEqual([live(DEFAULT_CARD_ID), live(other)], [['MOCK-ZIYOU 默认卡的看法'], ['MOCK-ZIYOU 乙卡的看法']]);
  // One without a card id is the default card's.
  a.store.db.prepare("UPDATE memory_items SET body=json_remove(body,'$.cardId') WHERE id=?").run(mine);
  a.activatePersonaCard({ id: DEFAULT_CARD_ID, reason: 'MOCK' });
  assert.match(seen(), /默认卡的看法/);
  assert.doesNotMatch(seen(), /乙卡的看法/);
});

test('none of her own items can be made public; the operator listing marks them as hers with their state', t => {
  const { a, item } = fixture(t);
  const made = Object.fromEntries(SELF_ITEM_KINDS.map(kind => [kind, item(kind, `MOCK-ZIYOU ${kind}`)]));
  for (const id of Object.values(made)) assert.throws(() => a.markMemoryPublic({ entityId: DEFAULT_ENTITY_ID, id }), { code: 'FORBIDDEN' });
  const done = item('want', 'MOCK-ZIYOU 办完了', { state: 'done' });
  const listed = Object.fromEntries(a.listMemory({ limit: 100 }).items.map(entry => [entry.id, entry]));
  assert.deepEqual(Object.entries(made).map(([kind, id]) => [kind, listed[id].personIsSelf, listed[id].personIsOwner, listed[id].state, listed[id].source.machine, listed[id].source.proposal]),
    [['wonder', true, false, 'active', 'reflection', null], ['want', true, false, 'open', 'reflection', null], ['view', true, false, 'active', 'reflection', null], ['selfdoc', true, false, 'active', 'reflection', null]]);
  assert.equal(listed[done].state, 'done');
  assert.ok(a.listMemory({ limit: 100 }).items.every(entry => entry.visibility === 'private'));
});

test('plain functions: the state of an item, and the filter of a text she keeps for herself', () => {
  assert.deepEqual([{ kind: 'wonder', expiresAt: 10 }, { kind: 'view', faded: true }, { kind: 'want', state: 'open' }, { kind: 'want', state: 'open', faded: true }, { kind: 'want', state: 'done' }, { kind: 'selfdoc' }].map(selfItemState), ['active', 'faded', 'open', 'faded', 'done', 'active']);
  const words = ['我上周末一个人去看了海边的日出'], names = ['MOCK阿树', '甲'];
  const check = text => refusedSelfText(text, SELF_ITEMS.wonder.chars, { words, names });
  assert.equal(check('MOCK 想多了解深海里的鱼怎么睡觉'), null);
  assert.deepEqual([check('  '), check('字'.repeat(SELF_ITEMS.wonder.chars + 1)), check('MOCK 密码是 hunter2'), check('MOCK 一串 4111111111111111'), check('MOCK 一串 99990000')], ['empty', 'too_long', 'sensitive', 'unsafe_text', 'sensitive:account']);
  assert.deepEqual([check('MOCK 想知道失眠怎么办'), check('MOCK 想学学理财'), check('MOCK 想懂一点恋爱的事'), check('MOCK 想看看 www.example.invalid'), check('MOCK 有人说：天气不错')],
    ['sensitive:health', 'sensitive:finance', 'sensitive:romance', 'sensitive:account', 'sensitive:quote']);
  assert.deepEqual([check('MOCK 想问问 p-0a1b2c 的事'), check('MOCK 群里 m-0a1b2c 提过的书'), check('MOCK 一个人去看了海边的日出是什么感觉'), check('MOCK 想多了解mock阿树喜欢的书')], ['sensitive:label', 'sensitive:label', 'sensitive:quote', 'sensitive:name']);
  // A one-character name is not looked for (it would refuse nearly everything).
  assert.equal(check('MOCK 想知道甲骨文怎么读'), null);
  assert.equal(refusedSelfText('MOCK 想多了解深海', SELF_ITEMS.wonder.chars), null);
});

test('forgetting a line removes, through its digest and the diary written from it, her own items made from that diary, the items made from those, and every later version of her self document', t => {
  const { a, clock, chat, diary, item, ids, forget } = fixture(t);
  const line = chat(A, '我周末去了MOCK-海边潜水', 'MOCK-摘要甲：对方说周末去潜水。');
  chat(B, '我在学MOCK-大提琴', 'MOCK-摘要乙：对方说在学大提琴。');
  clock.now = at(1, 5);
  const day0 = diary('MOCK-私密第0天：两个人都聊了。');
  // Day 1 has only B; its diary is written after reading day 0's (the one hop of a forget).
  clock.now = at(1, 12); chat(B, 'MOCK-乙第1天', 'MOCK-摘要乙第1天'); clock.now = at(2, 5);
  const day1 = diary('MOCK-私密第1天：接着昨天想。');
  const wonder = item('wonder', 'MOCK-ZIYOU 想多了解潜水', { derivedFrom: { diaries: [day0] } });
  const want = item('want', 'MOCK-ZIYOU 想找个讲潜水的片子', { derivedFrom: { memories: [wonder] } });
  const fromReader = item('wonder', 'MOCK-ZIYOU 第1天日记里来的', { derivedFrom: { diaries: [day1] } });
  const apart = item('wonder', 'MOCK-ZIYOU 无关的好奇'), apartView = item('view', 'MOCK-ZIYOU 无关的看法', { derivedFrom: { memories: ['no-such-memory'] } });
  // The self document: v0 knew nothing of this, v1 was made from the wonder, v2 and v3 only follow it.
  const v0 = item('selfdoc', 'MOCK-ZIYOU 文档零', { status: 'superseded' });
  const v1 = item('selfdoc', 'MOCK-ZIYOU 文档一', { status: 'superseded', previousId: v0, derivedFrom: { memories: [wonder, v0] } });
  const v2 = item('selfdoc', 'MOCK-ZIYOU 文档二', { status: 'superseded', previousId: v1 });
  const v3 = item('selfdoc', 'MOCK-ZIYOU 文档三', { previousId: v2 });
  const { preview, applied } = forget([line]);
  assert.deepEqual([[...preview.selfItemIds].sort(), [...preview.selfDocIds].sort(), preview.selfDocCleared], [[wonder, want, fromReader].sort(), [v1, v2, v3].sort(), true]);
  assert.ok([wonder, want, fromReader, v1, v2, v3].every(id => preview.memoryIds.includes(id) && preview.expandedIds.includes(id)));
  assert.deepEqual([...preview.diaryIds].sort(), [day0, day1].sort());
  // Her own conversation is retired with the person's.
  assert.ok(preview.affectedStreams.some(entry => entry.streamId === OWN) && applied.affectedStreams.some(entry => entry.streamId === OWN));
  assert.deepEqual(ids(), [apart, apartView, v0].sort());
  assert.equal(a.store.db.prepare("SELECT COUNT(*) AS n FROM memory_tokens WHERE memory_id IN (SELECT value FROM json_each(?))").get(JSON.stringify([wonder, want, fromReader, v1, v2, v3])).n, 0);
  // Nothing of the removed items is left in any column of any table.
  const dump = a.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(({ name }) => JSON.stringify(a.store.db.prepare(`SELECT * FROM "${name}"`).all())).join('\n');
  assert.doesNotMatch(dump, /潜水|文档[一二三]|第1天日记里来的/);
  assert.match(dump, /无关的好奇/);
});

test('a forgotten memory takes her items made from it along; selecting one of her own items removes it and what was made from it, nothing else', t => {
  const { a, item, ids, forget } = fixture(t);
  const source = a.observe('reader', { eventId: 'r-1', streamId: 'reader:mock', actorId: 'reader:author', role: 'external', text: 'MOCK-外部资料原文', at: 1 }).observationId;
  a.submit('reader', { proposalId: 'learn', observationId: source, type: 'learning.note', payload: { text: 'MOCK-学习笔记', quote: 'MOCK-外部资料原文' } }); a.processPending();
  const learning = a.listMemory({ person: 'none' }).items[0].id;
  const view = item('view', 'MOCK-ZIYOU 读后的看法', { sourceType: 'web', taint: true, derivedFrom: { memories: [learning] } });
  const wonder = item('wonder', 'MOCK-ZIYOU 好奇'), want = item('want', 'MOCK-ZIYOU 打算', { derivedFrom: { memories: [wonder] } }), other = item('wonder', 'MOCK-ZIYOU 另一条');
  // Only her own item: nothing of anybody goes, and without a current self-document version nothing is cleared.
  const own = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [wonder] });
  assert.deepEqual([[...own.memoryIds].sort(), own.diaryIds, own.sourceObservationIds, [...own.selfItemIds].sort(), own.selfDocIds, own.selfDocCleared, own.epochScope, own.affectedStreams.map(entry => entry.streamId)],
    [[wonder, want].sort(), [], [], [wonder, want].sort(), [], false, 'streams', [OWN]]);
  const { preview } = forget([learning]);
  assert.deepEqual([preview.selfItemIds, preview.selfDocIds], [[view], []]);
  assert.deepEqual(ids(), [wonder, want, other].sort());
});
