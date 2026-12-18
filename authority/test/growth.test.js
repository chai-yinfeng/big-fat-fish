import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Authority, DEFAULT_ENTITY_ID } from '../src/engine.js';
import { SELF_PERSON } from '../src/identity.js';
import { SELF_ITEMS } from '../src/self-items.js';
import { SELF_DOC_CHARS, renderSelfDoc } from '../src/context.js';
import { DEFAULT_CARD_ID } from '../src/cards.js';

// The growth layer: what of her own (person:self) a person's private conversation may carry. Synthetic data only.
// Visibly fake accounts: 12 digits starting with 9999.
const SELF = '999900000001', OWNER = '999900000002', A = '999900000011', B = '999900000012';
const G1 = `qq:${SELF}:group:999900009001`, OWN = 'qq:self';
const stream = uid => `qq:${SELF}:private:${uid}`, actor = uid => `qq:${SELF}:user:${uid}`;
const admit = uid => ({ uid, actorId: actor(uid), streamId: stream(uid) });
const MINUTE = 60000, HOUR = 60 * MINUTE;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-growth-'));
  const clock = { now: 1_800_000_000_000 };
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  a.registerCapability({ id: 'reader', policy: 'learning.v1' });
  a.bindActor({ capabilityId: 'qq', externalActorId: actor(OWNER), personId: 'person:owner' });
  a.bindStream({ capabilityId: 'qq', streamId: stream(OWNER), personId: 'person:owner', audience: 'private' });
  a.admitPerson('qq', admit(A)); a.admitPerson('qq', admit(B));
  a.bindActor({ capabilityId: 'reader', externalActorId: 'reader:author', personId: 'person:reader' });
  a.bindStream({ capabilityId: 'reader', streamId: 'reader:mock', personId: 'person:reader', audience: 'private' });
  a.store.db.prepare('INSERT INTO streams(capability_id,stream_id,person_id,audience,entity_id) VALUES(?,?,?,?,?)').run('qq', OWN, SELF_PERSON, 'private', DEFAULT_ENTITY_ID);
  a.enableGroup({ capabilityId: 'qq', streamId: G1 });
  let seq = 0;
  const say = (uid, text, { she = false } = {}) => a.observe('qq', { eventId: `e-${++seq}`, streamId: stream(uid), actorId: she ? 'qq:model' : actor(uid), role: she ? 'assistant' : 'user', text, at: clock.now }).observationId;
  /** One of her own items, written the way the reflection writes one. */
  const item = (kind, text, { status = 'active', ...extra } = {}) => {
    const id = `self-${++seq}`;
    a.store.transaction(() => a.store.insertMemory(DEFAULT_ENTITY_ID, 'notes', {
      id, kind, text, personId: SELF_PERSON, visibility: 'private', cardId: DEFAULT_CARD_ID, sourceType: 'diary', taint: false,
      derivedFrom: { diaries: [], memories: [], initiative: [] }, at: clock.now, refreshedAt: clock.now, refreshCount: 0,
      ...(kind === 'selfdoc' ? {} : { expiresAt: clock.now + SELF_ITEMS[kind].ttlMs, state: kind === 'want' ? 'open' : 'active' }), via: 'reflection', revision: a.store.nextRevision(), ...extra,
    }, a.worldStatus().worldNow, { importance: SELF_ITEMS.importance, status }));
    return id;
  };
  /** What a conversation's run asks for (the executor's private-run flags), as one string. */
  const ask = (capabilityId, streamId, extra = {}) => a.context(capabilityId, { streamId, query: 'MOCK-ZIYOU 深海 安静 好奇 看法', profile: true, selfDoc: true, budgetChars: 4000, windowFromAt: clock.now + 1, ...extra });
  return { a, clock, say, item, ask };
}

test('her self document reaches every person\'s private conversation, alone: nothing else of hers, nothing in a group, her own conversation or a learning capability', t => {
  const { a, item, ask } = fixture(t);
  item('wonder', 'MOCK-ZIYOU 好奇深海的鱼'); item('want', 'MOCK-ZIYOU 打算看深海片子'); item('view', 'MOCK-ZIYOU 那篇深海的文章写得慢');
  item('selfdoc', 'MOCK-ZIYOU 旧的自我认识', { status: 'superseded' });
  const doc = item('selfdoc', 'MOCK-ZIYOU 我好像对安静的东西更有耐心');
  for (const uid of [A, B, OWNER]) {
    const context = ask('qq', stream(uid));
    assert.equal(context.selfText, renderSelfDoc({ id: doc, text: 'MOCK-ZIYOU 我好像对安静的东西更有耐心' }).text);
    assert.match(context.selfText, /^\[自我认识：你自己写下的/);
    // The document is the only thing of hers: not in the memory, the profile or the continuation, and nothing else.
    assert.doesNotMatch(JSON.stringify([context.text, context.profileText, context.continuationText, context.selfText]), /好奇深海|深海片子|深海的文章|旧的自我认识/);
    assert.doesNotMatch(context.text, /ZIYOU/);
  }
  for (const [capabilityId, streamId] of [['qq', G1], ['qq', OWN], ['reader', 'reader:mock']]) assert.equal(ask(capabilityId, streamId).selfText, '', streamId);
  // Not asked for: none (the executor's pause probe, an older executor).
  assert.equal(ask('qq', stream(A), { selfDoc: undefined }).selfText, '');
  assert.throws(() => ask('qq', stream(A), { selfDoc: 'yes' }), { code: 'VALIDATION_ERROR' });
});

test('her self document: the same bytes on every call until a new version is written; the current persona card\'s only; empty once cleared; within its own budget; traced by ID', t => {
  const { a, clock, item, ask } = fixture(t);
  assert.equal(ask('qq', stream(A)).selfText, '', 'none written yet');
  const first = item('selfdoc', 'MOCK-ZIYOU 第一版');
  const once = ask('qq', stream(A)).selfText;
  clock.now += 6 * HOUR; item('view', 'MOCK-ZIYOU 新看法');
  assert.equal(ask('qq', stream(A), { query: '别的话' }).selfText, once, 'other queries, later in the day, new items: the same bytes');
  // The night's reflection writes a new version: the next call carries it.
  a.store.db.prepare("UPDATE memory_items SET status='superseded' WHERE id=?").run(first);
  const second = item('selfdoc', 'MOCK-ZIYOU 第二版');
  assert.match(ask('qq', stream(A)).selfText, /第二版/);
  assert.equal(a.contextTrace({ limit: 1 }).traces[0].self[0], second);
  assert.equal(a.contextTrace({ limit: 1 }).traces[0].chars.self, ask('qq', stream(A)).selfText.length);
  // Another card's document is not hers while that card is not current.
  const { id: other } = a.createPersonaCard({ title: 'MOCK-乙卡' });
  item('selfdoc', 'MOCK-ZIYOU 乙卡的自我认识', { cardId: other });
  assert.match(ask('qq', stream(A)).selfText, /第二版/);
  a.activatePersonaCard({ id: other, reason: 'MOCK' });
  assert.match(ask('qq', stream(A)).selfText, /乙卡的自我认识/);
  a.activatePersonaCard({ id: DEFAULT_CARD_ID, reason: 'MOCK' });
  a.clearSelfDoc({ cardId: DEFAULT_CARD_ID });
  assert.equal(ask('qq', stream(A)).selfText, '');
  // A document that JSON quoting would stretch past the budget is cut to fit, never dropped silently past it.
  const long = renderSelfDoc({ id: 'x', text: '"\\'.repeat(200) });
  assert.ok(long.text.length <= SELF_DOC_CHARS && long.text.includes('…[截断]'));
  assert.ok(renderSelfDoc({ id: 'x', text: '安'.repeat(SELF_ITEMS.selfdoc.chars) }).text.length <= SELF_DOC_CHARS);
  assert.doesNotMatch(renderSelfDoc({ id: 'x', text: '安'.repeat(SELF_ITEMS.selfdoc.chars) }).text, /截断/, 'a full document of plain text fits whole');
});

/** A lively exchange with `uid` now: `lines` of theirs and one reply of hers. */
const lively = (say, uid, lines, prefix = 'MOCK-聊') => { for (let n = 0; n < lines; n++) say(uid, `${prefix} ${n}`); say(uid, 'MOCK-REPLY 嗯', { she: true }); };
const ZEST_HEAD = '最近在好奇的事（你自己的';

test('zest: decided by Authority from this conversation alone: both wrote within recentMinutes and the person at least zestMessages lines; only then, in a person\'s private conversation, and only when asked', t => {
  const { a, clock, say, item, ask } = fixture(t);
  item('wonder', 'MOCK-ZIYOU 好奇云怎么散开'); item('view', 'MOCK-ZIYOU 那篇讲潮水的文章很细');
  const zest = (uid, extra) => ask('qq', stream(uid), { zest: true, ...extra });
  // Nine lines and a reply: not yet (default 10).
  for (let n = 0; n < 9; n++) say(A, `MOCK-聊 ${n}`);
  say(A, 'MOCK-REPLY 嗯', { she: true });
  assert.equal(zest(A).zestText, '');
  // The tenth: lively.
  say(A, 'MOCK-聊 9');
  const first = zest(A);
  assert.match(first.zestText, /好奇云怎么散开/); assert.match(first.zestText, /讲潮水的文章很细/);
  assert.equal(first.zestIds.length, 2);
  // Not asked for, or another kind of conversation: none.
  lively(say, B, 12);
  assert.equal(ask('qq', stream(B)).zestText, '', 'not asked for');
  for (const [capabilityId, streamId] of [['qq', G1], ['qq', OWN], ['reader', 'reader:mock']]) assert.equal(ask(capabilityId, streamId, { zest: true }).zestText, '', streamId);
  // Only a reply of hers, no lines of the person: not lively.
  say(OWNER, 'MOCK-REPLY 嗯', { she: true });
  assert.equal(zest(OWNER).zestText, '');
  // Only the person's lines without a reply of hers: not lively.
  const other = fixture(t);
  other.item('wonder', 'MOCK-ZIYOU 好奇乙');
  for (let n = 0; n < 15; n++) other.say(A, `MOCK-聊 ${n}`);
  assert.equal(other.ask('qq', stream(A), { zest: true }).zestText, '');
  // The window: lines older than recentMinutes do not count; with recentMinutes 0 it never holds.
  clock.now += 31 * MINUTE;
  say(A, 'MOCK-聊 再来一句'); say(A, 'MOCK-REPLY 嗯', { she: true });
  assert.equal(zest(A).zestText, '');
  lively(say, A, 10);
  a.initiationSettings({ reach: { recentMinutes: 0 } });
  assert.equal(zest(A).zestText, '');
  a.initiationSettings({ reach: { recentMinutes: 30 } });
  // The threshold is the operator's: at 3 a short exchange is lively.
  clock.now += 31 * MINUTE;
  a.setConversationSettings({ zestMessages: 3 });
  lively(say, B, 2);
  assert.equal(zest(B).zestText, '');
  lively(say, B, 1);
  assert.match(zest(B).zestText, /好奇云怎么散开/);
  assert.deepEqual(a.conversationSettings(), { chatThinking: false, zestMessages: 3, recentTurns: true, unifiedRecall: true });
  for (const bad of [{ zestMessages: 0 }, { zestMessages: 201 }, { zestMessages: 2.5 }, { zestMessages: '10' }, {}]) assert.throws(() => a.setConversationSettings(bad), { code: 'VALIDATION_ERROR' }, JSON.stringify(bad));
  assert.throws(() => zest(A, { zest: 'yes' }), { code: 'VALIDATION_ERROR' });
});

test('zest: the block is given on the run the lively state begins and again only when a new item of hers appears; an item shown here comes back only when nothing unshown is left; views and wonders only, of the current card', t => {
  const { a, clock, say, item, ask } = fixture(t);
  const zest = uid => ask('qq', stream(uid), { zest: true });
  const wonder = item('wonder', 'MOCK-ZIYOU 好奇甲'), view = item('view', 'MOCK-ZIYOU 看法乙');
  item('want', 'MOCK-ZIYOU 打算丙'); item('selfdoc', 'MOCK-ZIYOU 文档丁');
  const { id: other } = a.createPersonaCard({ title: 'MOCK-乙卡' });
  item('view', 'MOCK-ZIYOU 乙卡的看法', { cardId: other });
  item('view', 'MOCK-ZIYOU 过期的看法', { expiresAt: clock.now - 1 });
  lively(say, A, 10);
  const first = zest(A);
  assert.match(first.zestText, /好奇甲/); assert.match(first.zestText, /看法乙/);
  assert.doesNotMatch(first.zestText, /打算丙|文档丁|乙卡的看法|过期的看法/);
  assert.match(first.zestText, /你自己看过、读过之后的看法（你自己记的）/); assert.ok(first.zestText.includes(ZEST_HEAD));
  // No word asks her to bring anything up.
  assert.doesNotMatch(first.zestText, /主动|找话题|提起|聊聊|可以说/);
  assert.deepEqual(new Set(first.zestIds), new Set([wonder, view]));
  // The next runs while it holds: nothing more.
  say(A, 'MOCK-聊 又一句');
  assert.equal(zest(A).zestText, '');
  assert.equal(zest(A).zestText, '');
  // Another conversation has its own record.
  lively(say, B, 10);
  assert.match(zest(B).zestText, /好奇甲/);
  // A new item: the block again, with only what was never shown here.
  clock.now += MINUTE;
  item('wonder', 'MOCK-ZIYOU 好奇戊');
  const again = zest(A);
  assert.match(again.zestText, /好奇戊/); assert.doesNotMatch(again.zestText, /好奇甲|看法乙/);
  assert.equal(zest(A).zestText, '');
  // It ends (nothing within the window) and begins again: everything was shown, so the shown ones come back.
  clock.now += 31 * MINUTE;
  assert.equal(zest(A).zestText, '');
  lively(say, A, 10);
  const later = zest(A);
  assert.match(later.zestText, /好奇甲/); assert.match(later.zestText, /好奇戊/); assert.match(later.zestText, /看法乙/);
  // The injection trace names what the block carried.
  const trace = a.contextTrace({ limit: 1 }).traces[0];
  assert.deepEqual(new Set(trace.zest), new Set(later.zestIds));
  assert.equal(trace.chars.zest, later.zestText.length);
  // A paused world gives none.
  a.setWorldPaused({ paused: true });
  clock.now += 31 * MINUTE; lively(say, B, 10);
  assert.equal(zest(B).zestText, '');
});

test('zest: its bounds: at most 400 characters of her text, 8 items and 900 characters with the headers; an item from outside content keeps its mark', t => {
  const { say, item, ask, clock } = fixture(t);
  for (let n = 0; n < 8; n++) { clock.now += 1000; item('wonder', `MOCK-ZIYOU 好奇${n} ${'想'.repeat(40)}`); }
  for (let n = 0; n < 12; n++) { clock.now += 1000; item('view', `MOCK-ZIYOU ${n} ${'看'.repeat(100)}`, { sourceType: 'web', taint: true }); }
  lively(say, A, 10);
  const { zestText, zestIds } = ask('qq', stream(A), { zest: true });
  const lines = zestText.split('\n').filter(text => text.startsWith('{'));
  const texts = lines.map(text => JSON.parse(text).thought);
  assert.ok(texts.join('').length <= 400 && lines.length <= 8 && zestText.length <= 900, `${texts.join('').length} ${lines.length} ${zestText.length}`);
  assert.equal(zestIds.length, lines.length);
  const outside = lines.filter(text => text.includes('看看看'));
  assert.ok(outside.length);
  for (const text of outside) assert.deepEqual([JSON.parse(text).source, typeof JSON.parse(text).outside], ['来自读过的网页', 'string']);
  // The newest first: the newest view and, in what is left, the newest wonder.
  assert.match(zestText, /MOCK-ZIYOU 11 /); assert.match(zestText, /好奇7/); assert.doesNotMatch(zestText, /MOCK-ZIYOU 8 /);
  // Many tiny items: the count bound holds.
  const many = fixture(t);
  for (let n = 0; n < 8; n++) many.item('wonder', `小${n}`);
  for (let n = 0; n < 4; n++) many.item('view', `看${n}`);
  lively(many.say, A, 10);
  assert.equal(many.ask('qq', stream(A), { zest: true }).zestIds.length, 8);
});

test('zest: forgetting clears its records: the conversations a forget retires lose theirs, every other loses the forgotten IDs', t => {
  const { a, say, item, ask } = fixture(t);
  const keep = item('wonder', 'MOCK-ZIYOU 好奇甲'), gone = item('view', 'MOCK-ZIYOU 看法乙');
  lively(say, A, 10); lively(say, B, 10);
  ask('qq', stream(A), { zest: true }); ask('qq', stream(B), { zest: true });
  const stored = () => a.store.db.prepare("SELECT value FROM metadata WHERE key='zest'").get()?.value ?? '{}';
  assert.ok(stored().includes(gone) && stored().includes(keep));
  // One of her items (it retires her own conversation only): the ID goes from every record.
  const preview = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [gone] });
  a.setWorldPaused({ paused: true });
  a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: [gone], expectedMemoryEpoch: preview.memoryEpoch });
  assert.ok(!stored().includes(gone) && stored().includes(keep));
  const done = () => { a.cleanupPending().forEach(job => a.cleanupComplete({ id: job.id, memoryEpoch: job.memoryEpoch, report: { sdkPurged: true, localSourcesPurged: true, platform: 'outside-control' } })); a.setWorldPaused({ paused: false }); };
  done();
  // One person's line retires that person's conversations only: their record goes, the other's stays.
  lively(say, A, 10); lively(say, B, 10);
  ask('qq', stream(A), { zest: true }); ask('qq', stream(B), { zest: true });
  assert.ok(stored().includes(stream(A)) && stored().includes(stream(B)));
  const line = say(A, 'MOCK-想被忘掉的一句');
  const scoped = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [line] });
  assert.equal(scoped.epochScope, 'streams');
  a.setWorldPaused({ paused: true });
  a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: [line], expectedMemoryEpoch: scoped.memoryEpoch });
  assert.ok(!stored().includes(stream(A)) && stored().includes(stream(B)));
});
