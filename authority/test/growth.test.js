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
