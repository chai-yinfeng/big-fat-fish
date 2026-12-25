// Semantic recall (memory step 5, semantic.js): vectors are derived content kept beside the items, a second retrieval
// channel fused with the token match by reciprocal rank, under the same visibility filter; without a model the token
// match alone. The embedding model is the deterministic fake (fake-embedder.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Authority, DEFAULT_ENTITY_ID } from '../src/engine.js';
import { createAuthorityServer } from '../src/server.js';
import { AuthorityClient } from '../src/client.js';
import { createContentEmbedClient } from '../src/content-control.js';
import { SELF_PERSON } from '../src/identity.js';
import { SEMANTIC, fuse, encodeVector, decodeVector } from '../src/semantic.js';
import { MIGRATIONS } from '../src/migrations.js';
import { EMBED_MODEL } from '../../capabilities/media/embed.js';
import { createContentServer } from '../../capabilities/media/server.mjs';
import { fakeEmbed, fakeVector } from './fake-embedder.js';

const SELF = '999900000001', OWNER = '999900000002', A = '999900000011', B = '999900000012', OWN = 'qq:self';
const stream = uid => `qq:${SELF}:private:${uid}`, actor = uid => `qq:${SELF}:user:${uid}`;
const GROUP_STREAM = `qq:${SELF}:group:999900000099`;
const CAT_QUERY = '你家喵星人最近怎么样';

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.platform() === 'darwin' ? '/tmp' : os.tmpdir(), 'fish-sem-')));
  const clock = { now: 1_800_000_000_000 };
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now, random: () => 0.5 });
  t.after(() => { try { a.close(); } catch {} fs.rmSync(root, { recursive: true, force: true }); });
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  a.bindActor({ capabilityId: 'qq', externalActorId: actor(OWNER), personId: 'person:owner' });
  a.bindStream({ capabilityId: 'qq', streamId: stream(OWNER), personId: 'person:owner', audience: 'private' });
  for (const uid of [A, B]) a.admitPerson('qq', { uid, actorId: actor(uid), streamId: stream(uid) });
  a.bindStream({ capabilityId: 'qq', streamId: GROUP_STREAM, personId: `person:qq:${A}`, audience: 'shared' });
  let seq = 0;
  const say = (uid, text) => a.observe('qq', { eventId: `e-${++seq}`, streamId: stream(uid), actorId: actor(uid), role: 'user', text, at: clock.now }).observationId;
  const tell = (uid, type, payload) => {
    const observationId = say(uid, payload.quote), proposalId = `p-${++seq}`;
    a.submit('qq', { proposalId, observationId, type, payload }); a.processPending();
    assert.equal(a.getReceipt('qq', proposalId).status, 'accepted', JSON.stringify(a.getReceipt('qq', proposalId)));
    return a.store.db.prepare("SELECT id FROM memory_items WHERE json_extract(body,'$.proposalId')=?").get(proposalId).id;
  };
  /** One background pass, as server.js runs it, with the fake model. */
  const embedAll = () => {
    let stored = 0;
    for (;;) {
      const pending = a.semanticPending(EMBED_MODEL.id, SEMANTIC.batch);
      if (!pending.length) return stored;
      const value = fakeEmbed(pending.map(item => item.text));
      stored += a.semanticStore({ model: value.model, items: pending.map((item, index) => ({ id: item.id, revision: item.revision, vector: value.vectors[index] })) }).stored;
    }
  };
  const semantic = query => ({ model: EMBED_MODEL.id, vector: Float32Array.from(fakeVector(query)), state: 'ok', ms: 1 });
  const vectors = () => a.store.db.prepare('SELECT memory_id AS id FROM memory_vectors ORDER BY memory_id').all().map(row => row.id);
  return { a, root, clock, say, tell, embedAll, semantic, vectors };
}

test('fuse: reciprocal rank fusion with the named constant; an ID in both lists comes first, a tie keeps the first list\'s order', () => {
  assert.equal(SEMANTIC.rrfK, 60);
  assert.deepEqual(fuse([['a', 'b', 'c'], ['c', 'd']]), ['c', 'a', 'b', 'd']);
  assert.deepEqual(fuse([['a', 'b'], []]), ['a', 'b']);
  assert.deepEqual(fuse([[], ['x', 'y']]), ['x', 'y']);
  const v = [0.25, -1, 0.5];
  assert.deepEqual([...decodeVector(encodeVector(v))], v);
});

test('migration 4 adds an empty vectors table and touches nothing else; a release without it opens and writes the migrated database', t => {
  assert.deepEqual(MIGRATIONS.at(-1).id === 4 && [MIGRATIONS.at(-1).name, MIGRATIONS.at(-1).rollbackLevel ?? 0], ['memory-vectors', 0]);
  const { a, root, tell, embedAll, vectors } = fixture(t);
  assert.equal(a.store.vectors, true);
  assert.deepEqual(vectors(), []);
  const cat = tell(A, 'fact.report', { key: '猫的名字', value: 'MOCK-煤球', quote: '我家猫叫MOCK-煤球' });
  embedAll();
  assert.deepEqual(vectors(), [cat]);
  a.close();
  // The release before this one (migrations 1-3): it opens the database, and a forget there (it deletes the item) still
  // takes the vector with it (foreign keys are on in every release).
  const old = new Authority({ file: path.join(root, 'world.sqlite'), migrations: MIGRATIONS.slice(0, 3) });
  try {
    assert.deepEqual(old.store.migrated, { applied: [], backup: null });
    old.store.db.prepare('DELETE FROM memory_items WHERE id=?').run(cat);
    assert.equal(old.store.db.prepare('SELECT COUNT(*) AS n FROM memory_vectors').get().n, 0);
  } finally { old.close(); }
});

test('no vectors yet: a query vector changes nothing; the `memory.settings` row of an earlier release is neither read nor changed', t => {
  const { a, tell, semantic } = fixture(t), stored = JSON.stringify({ semanticRecall: false });
  a.store.db.prepare("INSERT INTO metadata(key,value) VALUES('memory.settings',?)").run(stored);
  const cat = tell(A, 'fact.report', { key: '猫的名字', value: 'MOCK-煤球', quote: '我家猫叫MOCK-煤球' });
  assert.deepEqual(a.context('qq', { streamId: stream(A), query: CAT_QUERY }).memoryIds, [], 'the token match alone finds nothing for a question that shares no word');
  assert.deepEqual(a.context('qq', { streamId: stream(A), query: CAT_QUERY }, { semantic: semantic(CAT_QUERY) }).memoryIds, []);
  assert.deepEqual(a.context('qq', { streamId: stream(A), query: '猫' }, { semantic: semantic('猫') }).memoryText, a.context('qq', { streamId: stream(A), query: '猫' }).memoryText);
  assert.deepEqual(a.semanticPending(EMBED_MODEL.id, SEMANTIC.batch).map(item => item.id), [cat]);
  assert.equal(a.store.db.prepare("SELECT value FROM metadata WHERE key='memory.settings'").get().value, stored);
});

test('the background pass embeds what retrieval reads; a question that shares no word with the item finds it by meaning, the token match alone does not', t => {
  const { a, tell, embedAll, semantic, vectors } = fixture(t);
  const cat = tell(A, 'fact.report', { key: '猫的名字', value: 'MOCK-煤球', quote: '我家猫叫MOCK-煤球' });
  const hotpot = tell(A, 'fact.report', { key: 'MOCK-口味', value: '爱吃火锅', quote: '我爱吃火锅' });
  assert.equal(embedAll(), 2);
  assert.deepEqual(vectors(), [cat, hotpot].sort());
  assert.deepEqual(a.semanticPending(EMBED_MODEL.id, SEMANTIC.batch), [], 'nothing left once embedded');
  assert.deepEqual(a.context('qq', { streamId: stream(A), query: CAT_QUERY }).memoryIds, []);
  const found = a.context('qq', { streamId: stream(A), query: CAT_QUERY }, { semantic: semantic(CAT_QUERY) });
  assert.deepEqual(found.memoryIds, [cat]);
  assert.match(found.memoryText, /MOCK-煤球/);
  assert.deepEqual(a.contextTrace({ limit: 1 }).traces[0].semantic, { state: 'ok', ms: 1 });
  // recall {query}: the same channel.
  const search = a.memorySearch('qq', { streamId: stream(A), query: CAT_QUERY }, { semantic: semantic(CAT_QUERY) });
  assert.deepEqual(search.items.map(item => item.id), [cat]);
  assert.deepEqual(a.memorySearch('qq', { streamId: stream(A), query: CAT_QUERY }).items, []);
  // Both channels agree: the fused list keeps what the token match found first.
  const both = a.context('qq', { streamId: stream(A), query: '火锅和喵星人' }, { semantic: semantic('火锅和喵星人') });
  assert.deepEqual(both.memoryIds.sort(), [cat, hotpot].sort());
});

test('visibility: the semantic channel ranks only what the conversation may read (no other person, no group; of hers, a view in a private conversation alone)', t => {
  const { a, tell, embedAll, semantic } = fixture(t);
  const mine = tell(A, 'fact.report', { key: '猫的名字', value: 'MOCK-煤球', quote: '我家猫叫MOCK-煤球' });
  const theirs = tell(B, 'fact.report', { key: '猫的名字', value: 'MOCK-乙猫', quote: '我家猫咪叫MOCK-乙猫' });
  // One of her own items (a view), as close to the question as can be.
  const now = a.now(), revision = a.store.nextRevision();
  a.store.transaction(() => a.store.insertMemory(DEFAULT_ENTITY_ID, 'notes', { id: 'view-cat', kind: 'view', text: '喵星人 猫咪 主子 猫', personId: SELF_PERSON, visibility: 'private', cardId: 'card:default', origin: 'own', sourceType: 'self', taint: false, expiresAt: now + 86400000 * 30, revision }, now, { importance: 0.5 }));
  embedAll();
  const owned = new Map(a.store.db.prepare('SELECT id,person_id FROM memory_items').all().map(row => [row.id, row.person_id]));
  for (const query of [CAT_QUERY, '主子', '猫咪 喵星人 主子']) {
    const forA = a.context('qq', { streamId: stream(A), query }, { semantic: semantic(query) }).memoryIds;
    assert.deepEqual(new Set(forA), new Set([mine, 'view-cat']));
    const forB = a.context('qq', { streamId: stream(B), query }, { semantic: semantic(query) }).memoryIds;
    assert.deepEqual(new Set(forB), new Set([theirs, 'view-cat']));
    assert.deepEqual(a.context('qq', { streamId: GROUP_STREAM, query }, { semantic: semantic(query) }).memoryIds, []);
    const searched = a.memorySearch('qq', { streamId: stream(A), query, limit: 32 }, { semantic: semantic(query) }).items.map(item => item.id);
    assert.ok(searched.includes(mine) && searched.every(id => owned.get(id) === `person:qq:${A}`), JSON.stringify(searched));
  }
});

test('forget takes the vector with the item; a newer revision or another model is not ranked until embedded again; superseded vectors go', t => {
  const { a, clock, tell, embedAll, semantic, vectors } = fixture(t);
  const cat = tell(A, 'fact.report', { key: '猫的名字', value: 'MOCK-煤球', quote: '我家猫叫MOCK-煤球' });
  const sick = tell(A, 'fact.report', { key: 'MOCK-近况', value: '上周感冒了', quote: '我上周感冒了' });
  embedAll();
  assert.deepEqual(vectors(), [cat, sick].sort());
  // Another model's vector: not ranked, handed out again.
  a.store.db.prepare("UPDATE memory_vectors SET model='other-model' WHERE memory_id=?").run(cat);
  assert.deepEqual(a.context('qq', { streamId: stream(A), query: CAT_QUERY }, { semantic: semantic(CAT_QUERY) }).memoryIds, []);
  assert.deepEqual(a.semanticPending(EMBED_MODEL.id, SEMANTIC.batch).map(item => item.id), [cat]);
  embedAll();
  assert.deepEqual(a.context('qq', { streamId: stream(A), query: CAT_QUERY }, { semantic: semantic(CAT_QUERY) }).memoryIds, [cat]);
  // A newer revision of the item (here: pinned by the operator): the old vector is not ranked until it is made again.
  a.store.db.prepare('UPDATE memory_items SET revision=? WHERE id=?').run(a.store.nextRevision(), cat);
  assert.deepEqual(a.context('qq', { streamId: stream(A), query: CAT_QUERY }, { semantic: semantic(CAT_QUERY) }).memoryIds, []);
  // A vector for a revision that is gone by the time it comes back is dropped.
  const [pending] = a.semanticPending(EMBED_MODEL.id, SEMANTIC.batch);
  assert.deepEqual(a.semanticStore({ model: EMBED_MODEL.id, items: [{ id: cat, revision: pending.revision - 1, vector: fakeVector('x') }] }), { stored: 0 });
  embedAll();
  // Superseded by a newer fact: its vector is taken away by the next pass.
  clock.now += 1000;
  const cat2 = tell(A, 'fact.report', { key: '猫的名字', value: 'MOCK-煤球二号', quote: '我家猫改名叫MOCK-煤球二号' });
  assert.equal(a.store.db.prepare('SELECT status FROM memory_items WHERE id=?').get(cat).status, 'superseded');
  embedAll();
  assert.deepEqual(vectors(), [cat2, sick].sort());
  // Forgetting (the world paused, as the operator does it): the item and its vector are gone; nothing is embedded while paused.
  a.setWorldPaused({ paused: true });
  assert.deepEqual(a.semanticPending(EMBED_MODEL.id, SEMANTIC.batch), []);
  const preview = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [sick] });
  a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: [sick], expectedMemoryEpoch: preview.memoryEpoch });
  assert.ok(!vectors().includes(sick));
  assert.equal(a.store.db.prepare('SELECT COUNT(*) AS n FROM memory_vectors WHERE memory_id=?').get(sick).n, 0);
});

test('her thoughts and old items by meaning: an item of two years ago is still found, a faded thought comes after one that is not; without a query vector the stored ones change nothing; forgetting what a thought was made of takes the thought and its vector', t => {
  const { a, clock, tell, embedAll, semantic, vectors } = fixture(t);
  const cat = tell(A, 'fact.report', { key: '猫的名字', value: 'MOCK-煤球', quote: '我家猫叫MOCK-煤球' });
  const thought = (id, fields) => a.store.transaction(() => a.store.insertMemory(DEFAULT_ENTITY_ID, 'notes', { id, kind: 'view', text: '喵星人 猫咪 主子 猫', personId: SELF_PERSON, visibility: 'private', cardId: 'card:default', origin: 'own', sourceType: 'self', taint: false, at: clock.now, refreshedAt: clock.now, state: 'active', revision: a.store.nextRevision(), ...fields }, a.worldStatus().worldNow, { importance: 0.5 }));
  thought('a-faded', { faded: true }); thought('b-made', { derivedFrom: { diaries: [], memories: [cat], initiative: [] } });
  clock.now += 730 * 86400000;
  const read = options => a.context('qq', { streamId: stream(A), query: CAT_QUERY }, options).memoryIds;
  const before = read();
  embedAll();
  const found = read({ semantic: semantic(CAT_QUERY) });
  assert.deepEqual(new Set(found), new Set([cat, 'a-faded', 'b-made']));
  assert.ok(found.indexOf('b-made') < found.indexOf('a-faded'), 'the same words, one of them faded');
  // No query vector (no model, or too slow): what was read before any vector existed, though every one is still stored.
  assert.deepEqual([read(), vectors().length], [before, 3]);
  a.setWorldPaused({ paused: true });
  const preview = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [cat] });
  assert.deepEqual(preview.selfItemIds, ['b-made']);
  a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: [cat], expectedMemoryEpoch: preview.memoryEpoch });
  for (const job of a.cleanupPending()) a.cleanupComplete({ id: job.id, memoryEpoch: job.memoryEpoch, report: { sdkPurged: true, localSourcesPurged: true, platform: 'outside-control' } });
  a.setWorldPaused({ paused: false });
  assert.deepEqual([vectors(), read({ semantic: semantic(CAT_QUERY) })], [['a-faded'], ['a-faded']]);
});

/** A server with a capability credential and the given content embedder. */
async function serve(t, a, root, contentEmbed) {
  const token = randomBytes(32).toString('base64url'), tokenFile = path.join(root, 'token'), socketPath = path.join(root, 'a.sock');
  fs.writeFileSync(tokenFile, token + '\n', { mode: 0o600 });
  const server = createAuthorityServer({ authority: a, socketPath, credentials: [{ hash: createHash('sha256').update(token).digest('hex'), role: 'capability', capabilityId: 'qq' }], ...(contentEmbed ? { contentEmbed } : {}) });
  await server.start();
  t.after(() => server.close());
  return new AuthorityClient({ socketPath, tokenFile, timeoutMs: 5000, maxResponseBytes: 65536 });
}

test('server: without a content service the answers are the token match alone and the trace says nothing of vectors', async t => {
  const { a, root, tell } = fixture(t);
  tell(A, 'fact.report', { key: '猫的名字', value: 'MOCK-煤球', quote: '我家猫叫MOCK-煤球' });
  const client = await serve(t, a, root);
  assert.deepEqual(await client.context({ streamId: stream(A), query: CAT_QUERY }), a.context('qq', { streamId: stream(A), query: CAT_QUERY }));
  assert.deepEqual((await client.memorySearch({ streamId: stream(A), query: CAT_QUERY })).items, []);
  assert.equal(a.contextTrace({ limit: 1 }).traces[0]?.semantic, undefined);
});

test('server: what is stored is embedded soon, and a context() and a recall ask by meaning', async t => {
  const { a, root, tell } = fixture(t);
  const asked = [];
  const contentEmbed = async (texts, options) => { asked.push({ n: texts.length, timeoutMs: options.timeoutMs }); return fakeEmbed(texts); };
  tell(A, 'fact.report', { key: '猫的名字', value: 'MOCK-煤球', quote: '我家猫叫MOCK-煤球' });
  const client = await serve(t, a, root, contentEmbed);
  // The pass runs SEMANTIC.busyMs after the start, and again soon after a write.
  await new Promise(resolve => setTimeout(resolve, SEMANTIC.busyMs + 300));
  assert.equal(a.store.db.prepare('SELECT COUNT(*) AS n FROM memory_vectors').get().n, 1);
  assert.ok(asked.some(call => call.timeoutMs === SEMANTIC.writeTimeoutMs));
  const found = await client.context({ streamId: stream(A), query: CAT_QUERY });
  assert.equal(found.memoryIds.length, 1);
  assert.ok(asked.some(call => call.n === 1 && call.timeoutMs === SEMANTIC.queryTimeoutMs));
  assert.equal(a.contextTrace({ limit: 1 }).traces[0].semantic.state, 'ok');
  assert.equal((await client.memorySearch({ streamId: stream(A), query: CAT_QUERY })).items.length, 1);
});

test('server: no model installed (the real content service without one): the token match answers at once, and the background pass asks once, not again until its idle pause is over', async t => {
  const { a, root, tell } = fixture(t);
  const hotpot = tell(A, 'fact.report', { key: 'MOCK-口味', value: '爱吃火锅', quote: '我爱吃火锅' });
  const config = { socketPath: path.join(root, 'c.sock'), tokenFile: path.join(root, 'content-token') };
  fs.writeFileSync(config.tokenFile, randomBytes(32).toString('base64url') + '\n', { mode: 0o600 });
  const content = createContentServer({ ...config, service: {}, worldStatus: async () => ({ paused: false, revision: 1 }) });
  await content.start(); t.after(() => content.close());
  const ask = createContentEmbedClient(config), asked = [];
  const client = await serve(t, a, root, (texts, options) => { asked.push(options.timeoutMs); return ask(texts, options); });
  const answer = await client.context({ streamId: stream(A), query: '火锅' });
  assert.deepEqual(answer.memoryIds, [hotpot]);
  const { semantic } = a.contextTrace({ limit: 1 }).traces[0];
  assert.equal(semantic.state, 'unavailable');
  assert.deepEqual(answer, a.context('qq', { streamId: stream(A), query: '火锅' }));
  assert.deepEqual((await client.memorySearch({ streamId: stream(A), query: '火锅' })).items.map(item => item.id), [hotpot]);
  await new Promise(resolve => setTimeout(resolve, SEMANTIC.busyMs * 2 + 500));
  assert.deepEqual(asked.filter(timeoutMs => timeoutMs === SEMANTIC.writeTimeoutMs).length, 1);
  assert.equal(a.store.db.prepare('SELECT COUNT(*) AS n FROM memory_vectors').get().n, 0);
});

test('server: an embedder that is slow or failing costs at most the query timeout, and the token match still answers', async t => {
  const { a, root, tell } = fixture(t);
  const hotpot = tell(A, 'fact.report', { key: 'MOCK-口味', value: '爱吃火锅', quote: '我爱吃火锅' });
  let mode = 'slow';
  const contentEmbed = (texts, { timeoutMs }) => new Promise((resolve, reject) => {
    if (mode === 'down') { reject(Object.assign(new Error('Content service unavailable'), { code: 'UNAVAILABLE' })); return; }
    // As content-control.js does: the request is given up after timeoutMs.
    setTimeout(() => reject(Object.assign(new Error('Content service unavailable'), { code: 'UNAVAILABLE' })), timeoutMs);
  });
  const client = await serve(t, a, root, contentEmbed);
  let started = Date.now();
  const slow = await client.context({ streamId: stream(A), query: '火锅' });
  const took = Date.now() - started;
  assert.deepEqual(slow.memoryIds, [hotpot]);
  assert.ok(took < SEMANTIC.queryTimeoutMs + 500, `took ${took} ms`);
  assert.equal(a.contextTrace({ limit: 1 }).traces[0].semantic.state, 'timeout');
  mode = 'down';
  started = Date.now();
  assert.deepEqual((await client.context({ streamId: stream(A), query: '火锅' })).memoryIds, [hotpot]);
  assert.ok(Date.now() - started < SEMANTIC.queryTimeoutMs);
  assert.equal(a.contextTrace({ limit: 1 }).traces[0].semantic.state, 'unavailable');
  assert.equal(a.store.db.prepare('SELECT COUNT(*) AS n FROM memory_vectors').get().n, 0);
});
