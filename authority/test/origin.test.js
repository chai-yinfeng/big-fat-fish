import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Authority, DEFAULT_ENTITY_ID } from '../src/engine.js';
import { SELF_PERSON } from '../src/identity.js';
import { DEFAULT_CARD_ID } from '../src/cards.js';
import { SEMANTIC } from '../src/semantic.js';
import { EMBED_MODEL } from '../../capabilities/media/embed.js';
import { fakeEmbed, fakeVector } from './fake-embedder.js';

// Whose chats a thought of hers came from (`origin`, self-items.js) decides in whose private conversation it may come
// up: hers alone and the person's own always, another's only when marked `share` and the two have a valid relation.
// Visibly fake accounts: 12 digits starting with 9999. 甲-乙 and 乙-丙 are related; 甲-丙 and 丁 are not.
const SELF = '999900000001', UID = { 甲: '999900000011', 乙: '999900000012', 丙: '999900000013', 丁: '999900000014' };
const GROUP = `qq:${SELF}:group:999900009001`, OWN = 'qq:self';
const stream = name => `qq:${SELF}:private:${UID[name]}`, actor = name => `qq:${SELF}:user:${UID[name]}`, person = name => `person:qq:${UID[name]}`;
const PEOPLE = Object.keys(UID), WORDS = '喵星人 猫咪 主子 猫';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-origin-'));
  const clock = { now: 1_800_000_000_000 };
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  a.registerCapability({ id: 'reader', policy: 'learning.v1' });
  a.bindActor({ capabilityId: 'reader', externalActorId: 'reader:author', personId: 'person:reader' });
  a.bindStream({ capabilityId: 'reader', streamId: 'reader:mock', personId: 'person:reader', audience: 'private' });
  a.bindActor({ capabilityId: 'qq', externalActorId: `qq:${SELF}:user:999900000002`, personId: 'person:owner' });
  for (const name of PEOPLE) a.admitPerson('qq', { uid: UID[name], actorId: actor(name), streamId: stream(name) });
  a.store.db.prepare('INSERT INTO streams(capability_id,stream_id,person_id,audience,entity_id) VALUES(?,?,?,?,?)').run('qq', OWN, SELF_PERSON, 'private', DEFAULT_ENTITY_ID);
  a.enableGroup({ capabilityId: 'qq', streamId: GROUP });
  a.setMemorySettings({ semanticRecall: true });
  let seq = 0;
  const insert = (collection, row, extra) => { a.store.transaction(() => a.store.insertMemory(DEFAULT_ENTITY_ID, collection, { visibility: 'private', at: clock.now, revision: a.store.nextRevision(), ...row }, a.worldStatus().worldNow, { importance: 0.5, ...extra })); return row.id; };
  const fact = (name, key, value) => insert('facts', { id: `fact-${name}-${key}`, kind: 'fact', personId: person(name), key, value });
  const names = Object.fromEntries(PEOPLE.map(name => [name, fact(name, '称呼', `MOCK-${name}`)]));
  /** Both rows of a relation, as relations.js writes them. */
  const relate = (one, two) => {
    const pairId = randomUUID(), sources = [names[one], names[two]];
    for (const [self, other, side] of [[one, two, 'a'], [two, one, 'b']]) insert('relations', { id: randomUUID(), kind: 'relation', personId: person(self), otherId: person(other), pairId, side, call: `MOCK-${other}`, nameId: names[other], is: '朋友', as: '朋友', sources, by: 'relations' });
  };
  relate('甲', '乙'); relate('乙', '丙');
  const thought = (origin, { kind = 'wonder', words = WORDS, ...extra } = {}) => insert('notes', { id: `t-${++seq}`, kind, text: `MOCK ${words}`, personId: SELF_PERSON, cardId: DEFAULT_CARD_ID, origin, sourceType: 'chat', taint: false, derivedFrom: { diaries: [], memories: [], initiative: [] }, refreshedAt: clock.now, refreshCount: 0, state: kind === 'want' ? 'open' : 'active', via: 'reflection', ...extra });
  const embedAll = () => { for (let pending; (pending = a.semanticPending(EMBED_MODEL.id, SEMANTIC.batch)).length;) { const { model, vectors } = fakeEmbed(pending.map(item => item.text)); a.semanticStore({ model, items: pending.map((item, index) => ({ id: item.id, revision: item.revision, vector: vectors[index] })) }); } };
  /** Which of `ids` come up in a conversation: by a word they share with the message, and by its meaning alone. */
  const seen = (capabilityId, streamId, ids) => {
    embedAll();
    const ask = (query, semantic) => a.context(capabilityId, { streamId, query, budgetChars: 16000 }, semantic ? { semantic: { model: EMBED_MODEL.id, vector: Float32Array.from(fakeVector(query)), state: 'ok', ms: 1 } } : {}).memoryIds.filter(id => ids.includes(id)).sort();
    const byWord = ask('猫咪'), byMeaning = ask('你家喵星人最近怎么样', true);
    assert.deepEqual(byMeaning, byWord, `the two channels agree in ${streamId}`);
    return byWord;
  };
  /** In whose private conversation a thought comes up. */
  const who = id => PEOPLE.filter(name => seen('qq', stream(name), [id]).length);
  return { a, clock, names, relate, thought, seen, who };
}

test('who a thought comes up with, by word and by meaning: her own with everyone, a person\'s with that person, and, marked share, with those directly related to them', t => {
  const { a, thought, who } = fixture(t);
  // One at a time: they would compete for the few places of a context.
  const only = (...given) => { const id = thought(...given), found = who(id); a.store.db.prepare('DELETE FROM memory_items WHERE id=?').run(id); return found; };
  assert.deepEqual([
    ['own', only('own')], ['own view', only('own', { kind: 'view' })],
    ['甲', only(person('甲'))], ['甲 share', only(person('甲'), { share: true })],
    // 甲-乙 and 乙-丙 do not make 甲-丙.
    ['丙 share', only(person('丙'), { share: true })], ['乙 share', only(person('乙'), { share: true })],
    ['丁 share, related to nobody', only(person('丁'), { share: true })],
    ['share that is not true', only(person('甲'), { share: 'yes' })],
    ['no origin', only(undefined)], ['no origin, share', only(undefined, { share: true })],
    ['a want of her own', only('own', { kind: 'want' })], ['a want, share', only(person('甲'), { kind: 'want', share: true })],
  ], [
    ['own', PEOPLE], ['own view', PEOPLE], ['甲', ['甲']], ['甲 share', ['甲', '乙']], ['丙 share', ['乙', '丙']], ['乙 share', ['甲', '乙', '丙']],
    ['丁 share, related to nobody', ['丁']], ['share that is not true', ['甲']], ['no origin', []], ['no origin, share', []], ['a want of her own', []], ['a want, share', []],
  ]);
});

test('a relation that no longer holds shows nothing from that moment; one that comes to hold does', t => {
  const { a, names, relate, thought, who } = fixture(t);
  const id = thought(person('甲'), { share: true });
  assert.deepEqual(who(id), ['甲', '乙']);
  relate('甲', '丁');
  assert.deepEqual(who(id), ['甲', '乙', '丁']);
  // The fact 乙's name rests on is replaced: the relation is still stored, and no longer valid.
  a.store.db.prepare("UPDATE memory_items SET status='superseded' WHERE id=?").run(names['乙']);
  assert.deepEqual(who(id), ['甲', '丁']);
  for (const relation of a.relationsView().relations) a.deleteRelation({ id: relation.id });
  assert.deepEqual(who(id), ['甲']);
});

test('nowhere else, whatever the origin: no group, no learning capability, no memory tool of a person\'s conversation, no conversation under another persona card; nothing says whose it was', t => {
  const { a, clock, thought, seen } = fixture(t);
  const ids = [thought('own'), thought(person('甲')), thought(person('乙'), { share: true }), thought('own', { kind: 'view' })];
  for (const [capabilityId, streamId] of [['qq', GROUP], ['reader', 'reader:mock']]) assert.deepEqual(seen(capabilityId, streamId, ids), [], streamId);
  assert.deepEqual(seen('qq', stream('甲'), ids), [...ids].sort());
  const far = clock.now + 1, streamId = stream('甲');
  assert.deepEqual([a.memorySearch('qq', { streamId, query: '猫咪', windowFromAt: far }).items, a.memoryRecall('qq', { streamId, fromAt: 0, toAt: far, windowFromAt: far }).items.filter(item => ids.includes(item.id)), ids.map(id => a.memoryRead('qq', { streamId, id }).item)], [[], [], ids.map(() => null)]);
  // A thought from another's chats reads like any other of hers: the same lines but for their text.
  const lines = a.context('qq', { streamId, query: '猫咪', budgetChars: 16000 }).memoryText.split('\n').slice(1).map(line => JSON.parse(line));
  assert.equal(new Set(lines.map(line => JSON.stringify(Object.keys(line)))).size, 1);
  assert.doesNotMatch(JSON.stringify(lines), /origin|share|person|MOCK-[甲乙丙丁]|9999/);
  const { id: other } = a.createPersonaCard({ title: 'MOCK-乙卡' });
  a.activatePersonaCard({ id: other, reason: 'MOCK' });
  assert.deepEqual(seen('qq', streamId, ids), []);
});
