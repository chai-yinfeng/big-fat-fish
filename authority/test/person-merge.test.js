import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Authority, DEFAULT_ENTITY_ID } from '../src/engine.js';
import { createOperatorServer } from '../src/operator.js';
import { opaquePerson } from '../src/context.js';
import { MERGES_KEY, MERGE, MERGE_BACKUP_DIR } from '../src/person-merge.js';
import { OPEN_DIARY_KEY } from '../src/diary.js';
import { SELF_PERSON } from '../src/identity.js';

// The owner and person A on QQ; person B on the test-only MOCK channel (capabilities/channels): the same human as A.
const SELF = '999900000001', OWNER_UID = '999900000002', A_UID = '999900000011', C_UID = '999900000013';
const qq = { actor: uid => `qq:${SELF}:user:${uid}`, stream: uid => `qq:${SELF}:private:${uid}`, admit: uid => ({ uid, actorId: `qq:${SELF}:user:${uid}`, streamId: `qq:${SELF}:private:${uid}` }) };
const mock = { actor: name => `mock:user:${name}`, stream: name => `mock:private:${name}`, admit: name => ({ uid: name, actorId: `mock:user:${name}`, streamId: `mock:private:${name}` }) };
const OWNER = 'person:owner', A = `person:qq:${A_UID}`, B = 'person:mock:MOCK-B', C = `person:qq:${C_UID}`;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-merge-'));
  const clock = { now: 1_800_000_000_000 };
  const file = path.join(root, 'world.sqlite');
  const a = new Authority({ file, clock: () => clock.now });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  for (const id of ['qq', 'mock']) a.registerCapability({ id, policy: 'conversation.v1' });
  a.bindActor({ capabilityId: 'qq', externalActorId: qq.actor(OWNER_UID), personId: OWNER });
  a.bindStream({ capabilityId: 'qq', streamId: qq.stream(OWNER_UID), personId: OWNER, audience: 'private' });
  a.attachAccount({ capabilityId: 'mock', actorId: mock.actor('MOCK-OWNER'), streamId: mock.stream('MOCK-OWNER'), personId: OWNER });
  a.admitPerson('qq', qq.admit(A_UID)); a.admitPerson('mock', mock.admit('MOCK-B')); a.admitPerson('qq', qq.admit(C_UID));
  let seq = 0;
  const accepted = () => { const [receipt] = a.processPending(); assert.equal(receipt.status, 'accepted'); };
  /** A line of a person; with `type`/`payload`, a proposal about it the reviewer accepts. */
  const say = (capabilityId, streamId, actorId, text, type, payload) => {
    clock.now += 1000;
    const { observationId } = a.observe(capabilityId, { eventId: `e-${++seq}`, streamId, actorId, role: 'user', text, at: clock.now });
    if (type) { a.submit(capabilityId, { proposalId: `p-${seq}`, observationId, type, payload: { ...payload, quote: text } }); accepted(); }
    return observationId;
  };
  const sayA = (text, type, payload) => say('qq', qq.stream(A_UID), qq.actor(A_UID), text, type, payload);
  const sayB = (text, type, payload) => say('mock', mock.stream('MOCK-B'), mock.actor('MOCK-B'), text, type, payload);
  /** A digest the way consolidation commits one (consolidation.js), of the given observations of one conversation. */
  const digest = (personId, capabilityId, streamId, observationIds, summary) => {
    const revision = a.store.nextRevision(), id = randomUUID();
    a.store.insertMemory(DEFAULT_ENTITY_ID, 'experiences', { id, personId, visibility: 'private', kind: 'digest', via: 'consolidation', summary, derivedFrom: observationIds, fromAt: clock.now - 1, toAt: clock.now, eventAt: clock.now, capabilityId, streamId, taskId: 't-' + id, scope: { kind: 'person' }, revision, at: clock.now }, clock.now);
    return id;
  };
  /** Every row of every table (sorted), and the metadata values parsed: what a merge and its undo must leave as found.
   * Left out: the audit trail and the revision counter (both only ever grow), the merge records themselves, and the key
   * the spend tags are made with (made by the first context() call, which this test makes in between). */
  const rows = () => {
    const db = a.store.db, tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT IN ('audit','metadata','sqlite_sequence') ORDER BY name").all().map(row => row.name);
    return {
      ...Object.fromEntries(tables.map(name => [name, db.prepare(`SELECT * FROM "${name}"`).all().map(row => JSON.stringify(row)).sort()])),
      metadata: Object.fromEntries(db.prepare("SELECT key,value FROM metadata WHERE key NOT IN ('revision','spend.tagKey',?) ORDER BY key").all(MERGES_KEY).map(row => [row.key, JSON.parse(row.value)])),
    };
  };
  const item = id => a.store.db.prepare('SELECT * FROM memory_items WHERE id=?').get(id);
  const factId = (personId, key) => a.store.db.prepare("SELECT id FROM memory_items WHERE person_id=? AND collection='facts' AND status='active' AND json_extract(body,'$.key')=?").all(personId, key).map(row => row.id);
  /** A relationship row as reviews wrote them before they stopped writing scores (the table is kept). */
  const legacyRelationship = (personId, body) => a.store.db.prepare('INSERT OR REPLACE INTO relationships(entity_id,person_id,body) VALUES(?,?,?)').run(DEFAULT_ENTITY_ID, personId, JSON.stringify(body));
  return { a, clock, root, file, say, sayA, sayB, digest, rows, item, factId, legacyRelationship };
}

/** A and B each with facts (one key in common with different values, one with the same value), an appraisal, an intent
 * and a digest; and each a relationship row of score 1 written before reviews stopped writing them. */
function populate(f) {
  const { sayA, sayB, digest, legacyRelationship } = f;
  legacyRelationship(A, { score: 1, revision: 1 });
  legacyRelationship(B, { score: 1, revision: 2 });
  sayA('我住在 MOCK-北京', 'fact.report', { key: 'MOCK-城市', value: 'MOCK-北京' });
  sayA('我养了一只 MOCK-年糕', 'fact.report', { key: 'MOCK-宠物', value: 'MOCK-猫' });
  sayA('谢谢你陪我聊天', 'appraisal.record', { kind: 'boundary' });
  const bCity = sayB('我搬到 MOCK-上海 了', 'fact.report', { key: 'MOCK-城市', value: 'MOCK-上海' });
  sayB('我也养了 MOCK-年糕', 'fact.report', { key: 'MOCK-宠物', value: 'MOCK-猫' });
  sayB('我喜欢 MOCK-爬山', 'fact.report', { key: 'MOCK-爱好', value: 'MOCK-爬山' });
  sayB('谢谢你', 'appraisal.record', { kind: 'boundary' });
  sayB('下周提醒我去 MOCK-体检', 'intent.note', { text: '提醒 MOCK-体检' });
  digest(B, 'mock', mock.stream('MOCK-B'), [bCity], 'MOCK-B 聊到搬家');
  return { bCity };
}

test('the preview counts what would move from each side and pairs the facts of one key with different values', t => {
  const f = fixture(t), { a } = f;
  populate(f);
  const preview = a.previewPersonMerge({ from: B, into: A });
  assert.equal(preview.into.label, opaquePerson(A)); assert.equal(preview.from.label, opaquePerson(B));
  assert.deepEqual(preview.into.counts, { facts: 2, experiences: 0, digests: 0, notes: 0, intents: 0, appraisals: 1 });
  assert.deepEqual(preview.from.counts, { facts: 3, experiences: 0, digests: 1, notes: 0, intents: 1, appraisals: 1 });
  assert.deepEqual([preview.into.relationship, preview.from.relationship, preview.from.rows, preview.from.conversations], [1, 1, 6, 1]);
  assert.deepEqual(preview.from.actors, [{ capabilityId: 'mock', externalActorId: mock.actor('MOCK-B') }]);
  // One conflict: the city. The pet is the same on both sides; the hobby is B's alone.
  assert.equal(preview.conflicts.length, 1);
  assert.deepEqual([preview.conflicts[0].key, preview.conflicts[0].intoValue, preview.conflicts[0].fromValue], ['MOCK-城市', 'MOCK-北京', 'MOCK-上海']);
  assert.equal(preview.inTurn, false);
  // Read-only: nothing changed, nothing recorded.
  assert.equal(a.listPeople().people.length, 4); assert.deepEqual(a.personMerges(), []);
});

test('only the operator\'s merge of two known people; the owner is only ever kept; reserved and group scopes never take part', t => {
  const f = fixture(t), { a } = f;
  for (const input of [{ from: OWNER, into: A }]) assert.throws(() => a.mergePeople(input), error => error.code === 'CONFLICT' && error.reason === 'owner');
  assert.throws(() => a.previewPersonMerge({ from: OWNER, into: A }), { code: 'CONFLICT' });
  for (const input of [{ from: 'person:self', into: A }, { from: A, into: 'person:self' }, { from: 'group:qq:1:group:2', into: A }, { from: A, into: A }, { from: A, into: 'person:qq:nobody' }, { from: A }, { from: A, into: B, extra: 1 }])
    assert.throws(() => a.mergePeople(input), { code: 'VALIDATION_ERROR' });
  // The owner may be the one kept.
  const merged = a.mergePeople({ from: B, into: OWNER });
  assert.equal(merged.into, opaquePerson(OWNER));
  assert.deepEqual(a.snapshot().actors.filter(row => row.externalActorId === mock.actor('MOCK-B')).map(row => row.personId), [OWNER]);
});

test('merge then undo leaves every row as it was; the merge itself moves everything of B to A and marks the conflicting pair', t => {
  const f = fixture(t), { a, rows, item, factId, file } = f;
  populate(f);
  a.setOpenDiaryListed({ personId: B, listed: true });
  a.resetOpenDiaryCode({ personId: B });
  const before = rows();
  const result = a.mergePeople({ from: B, into: A });
  assert.deepEqual([result.accounts, result.conversations, result.memory, result.conflicts], [1, 1, 6, 1]);
  // A whole copy of the database first, never world-readable.
  const backups = fs.readdirSync(path.join(path.dirname(file), MERGE_BACKUP_DIR));
  assert.equal(backups.length, 1); assert.equal(backups[0], result.backup);
  assert.equal(fs.statSync(path.join(path.dirname(file), MERGE_BACKUP_DIR, backups[0])).mode & 0o777, 0o600);
  // B is gone as a person: accounts, conversation and memory are A's.
  const snapshot = a.snapshot();
  assert.ok(!snapshot.actors.some(row => row.personId === B) && !snapshot.streams.some(row => row.personId === B));
  assert.equal(a.store.db.prepare('SELECT COUNT(*) AS n FROM memory_items WHERE person_id=?').get(B).n, 0);
  assert.ok(snapshot.facts.filter(fact => fact.personId === A).length >= 5);
  // Both cities stay active and are marked; the pets of the same value are not.
  const cities = factId(A, 'MOCK-城市');
  assert.equal(cities.length, 2);
  for (const id of cities) assert.equal(JSON.parse(item(id).body).mergeConflict.mergeId, result.id);
  for (const id of factId(A, 'MOCK-宠物')) assert.equal(JSON.parse(item(id).body).mergeConflict, undefined);
  // One relationship row, the scores added.
  assert.deepEqual(Object.keys(snapshot.relationships).sort(), [A].sort());
  assert.equal(snapshot.relationships[A].score, 2);
  // B's listing on the open diary is A's now, with B's passcode (A had none).
  const listing = JSON.parse(a.store.db.prepare('SELECT value FROM metadata WHERE key=?').get(OPEN_DIARY_KEY).value)[DEFAULT_ENTITY_ID].people;
  assert.ok(Object.hasOwn(listing, A) && !Object.hasOwn(listing, B) && typeof listing[A].codeHash === 'string');
  // Both conversations now read one memory: what B said is in A's QQ context, and the other way round.
  const read = (capabilityId, streamId) => { const context = a.context(capabilityId, { streamId, query: 'MOCK-爬山 MOCK-北京', profile: true }); return context.text + '\n' + context.profileText; };
  for (const text of [read('qq', qq.stream(A_UID)), read('mock', mock.stream('MOCK-B'))]) { assert.match(text, /MOCK-爬山/); assert.match(text, /MOCK-北京/); assert.match(text, /MOCK-上海/); }
  // The record names labels and counts; only the newest is undoable.
  const [listed] = a.personMerges();
  assert.deepEqual([listed.id, listed.from, listed.into, listed.undoable, listed.conflicts], [result.id, opaquePerson(B), opaquePerson(A), true, 1]);
  // Undo: the wrong id, then the right one; then never again.
  assert.throws(() => a.undoPersonMerge({ id: 'merge:other' }), error => error.reason === 'nothing_to_undo');
  const undone = a.undoPersonMerge({ id: result.id });
  assert.deepEqual([undone.memory, undone.returned], [6, 0]);
  assert.deepEqual(rows(), before);
  assert.throws(() => a.undoPersonMerge({ id: result.id }), error => error.code === 'CONFLICT' && error.reason === 'nothing_to_undo');
  assert.equal(a.personMerges()[0].undoable, false);
  assert.ok(a.snapshot().audit.some(entry => entry.type === 'person.merge') && a.snapshot().audit.some(entry => entry.type === 'person.merge.undo'));
});

test('after a merge she keeps talking; undo gives back what came from B\'s former conversation and leaves the rest with A', t => {
  const f = fixture(t), { a, sayA, sayB, digest, item, factId } = f;
  populate(f);
  const { id } = a.mergePeople({ from: B, into: A });
  // A new fact said in B's former conversation (now A's), and a digest of it; a fact said on QQ; an appraisal on each.
  const bNew = sayB('我换工作去 MOCK-杭州 了', 'fact.report', { key: 'MOCK-城市', value: 'MOCK-杭州' });
  const bDigest = digest(A, 'mock', mock.stream('MOCK-B'), [bNew], '聊到换工作');
  // A digest keeps the conversation it is of: A's QQ conversation, which never replays the other one, reads it whatever
  // its own window is, until the undo makes the two somebody else again; the conversation itself keeps to its window.
  const reads = (capabilityId, streamId) => a.memoryRead(capabilityId, { streamId, id: bDigest, windowFromAt: 1 }).item?.summary;
  assert.deepEqual([reads('qq', qq.stream(A_UID)), reads('mock', mock.stream('MOCK-B'))], ['聊到换工作', undefined]);
  sayA('我开始学 MOCK-吉他', 'fact.report', { key: 'MOCK-乐器', value: 'MOCK-吉他' });
  sayB('谢谢', 'appraisal.record', { kind: 'boundary' });
  sayA('谢谢你', 'appraisal.record', { kind: 'boundary' });
  // The new city replaced both marked ones (the ordinary same-key rule).
  const [hangzhou] = factId(A, 'MOCK-城市');
  assert.equal(JSON.parse(item(hangzhou).body).value, 'MOCK-杭州');
  // Appraisals no longer add to a score.
  assert.equal(a.snapshot().relationships[A].score, 2);
  const undone = a.undoPersonMerge({ id });
  assert.equal(undone.returned, 3, 'the new city, its digest and the appraisal from the mock conversation');
  assert.equal(item(hangzhou).person_id, B); assert.equal(JSON.parse(item(hangzhou).body).personId, B);
  assert.equal(item(bDigest).person_id, B); assert.equal(reads('qq', qq.stream(A_UID)), undefined);
  assert.equal(item(factId(A, 'MOCK-乐器')[0]).person_id, A);
  // A's old city was replaced by one that went back to B: it is A's active city again. B's own old city stays replaced.
  assert.deepEqual(factId(A, 'MOCK-城市').map(id => JSON.parse(item(id).body).value), ['MOCK-北京']);
  assert.deepEqual(factId(B, 'MOCK-城市').map(id => JSON.parse(item(id).body).value), ['MOCK-杭州']);
  assert.ok(a.memorySearch('qq', { streamId: qq.stream(A_UID), query: 'MOCK-北京' }).items.some(found => found.id === factId(A, 'MOCK-城市')[0]), 'retrievable again');
  // No mark is left by this merge.
  assert.equal(a.store.db.prepare("SELECT COUNT(*) AS n FROM memory_items WHERE json_extract(body,'$.mergeConflict') IS NOT NULL").get().n, 0);
  // Relationships: as they were.
  const relationships = a.snapshot().relationships;
  assert.deepEqual([relationships[A].score, relationships[B].score], [1, 1]);
  // Each conversation is its own person's again.
  assert.equal(a.context('mock', { streamId: mock.stream('MOCK-B') }).scope.personId, B);
});

test('the origin of her own thoughts goes with the person: after a merge B\'s are A\'s and seen as such; undo gives each back to whom its digests are of, and one made of both, or of nothing that can be told, is hers alone', t => {
  const f = fixture(t), { a, clock, sayA, sayB, digest, rows, item } = f;
  let seq = 0;
  const thought = (origin, memories, extra = {}) => {
    const id = `self-${++seq}`;
    a.store.transaction(() => a.store.insertMemory(DEFAULT_ENTITY_ID, 'notes', { id, kind: 'wonder', text: `MOCK 念头${seq} 潮水`, personId: SELF_PERSON, visibility: 'private', cardId: 'card:default', ...(origin ? { origin } : {}), sourceType: 'chat', taint: false, derivedFrom: { diaries: [], memories, initiative: [] }, at: clock.now, refreshedAt: clock.now, refreshCount: 0, state: 'active', via: 'reflection', revision: a.store.nextRevision(), ...extra }, a.worldStatus().worldNow, { importance: 0.5 }));
    return id;
  };
  const streams = { [A]: ['qq', qq.stream(A_UID)], [B]: ['mock', mock.stream('MOCK-B')], [C]: ['qq', qq.stream(C_UID)] };
  const seen = personId => { const [capabilityId, streamId] = streams[personId]; return a.context(capabilityId, { streamId, query: '潮水', budgetChars: 16000 }).memoryIds.filter(id => id.startsWith('self-')).sort(); };
  const origin = id => JSON.parse(item(id).body).origin;
  const digestA = digest(A, ...streams[A], [sayA('MOCK-A 一')], '甲的'), digestB = digest(B, ...streams[B], [sayB('MOCK-B 一')], '乙的');
  const ofA = thought(A, [digestA]), ofB = thought(B, [digestB]), grown = thought(A, [digestA]), own = thought('own', []), mixed = thought(null, []);
  a.store.transaction(() => { const all = a.consolidationState(); a.consolidationOwn(all, DEFAULT_ENTITY_ID, clock.now).reflection = { own: { day: '2027-01-14', at: 1 }, people: { [A]: { day: '2027-01-14', at: 5 }, [B]: { day: '2027-01-14', at: 3 }, [C]: { day: '2027-01-14', at: 4 } } }; a.saveConsolidationState(all); });
  const parts = () => a.consolidationState()[DEFAULT_ENTITY_ID].reflection.people;
  const before = rows();
  // Merged and undone with nothing in between: every row and every marker as it was.
  a.undoPersonMerge({ id: a.mergePeople({ from: B, into: A }).id });
  assert.deepEqual(rows(), before);
  assert.deepEqual([seen(A), seen(B), seen(C)], [[ofA, grown, own], [ofB, own], [own]]);
  const { id } = a.mergePeople({ from: B, into: A });
  assert.deepEqual([origin(ofB), parts()], [A, { [A]: { day: '2027-01-14', at: 5 }, [C]: { day: '2027-01-14', at: 4 } }]);
  assert.deepEqual([seen(A), seen(B), seen(C)], [[ofA, ofB, grown, own], [ofA, ofB, grown, own], [own]]);
  // One person now: what is kept since comes from the digests of either conversation.
  clock.now += 1000;
  const laterB = digest(A, ...streams[B], [sayB('MOCK-B 二')], '乙的二');
  const fromB = thought(A, [laterB], { share: true }), fromBoth = thought(A, [digestA, laterB], { share: true }), untold = thought(A, ['gone']);
  a.store.db.prepare("UPDATE memory_items SET body=json_set(body,'$.derivedFrom.memories',json(?)) WHERE id=?").run(JSON.stringify([digestA, laterB]), grown);
  a.undoPersonMerge({ id });
  assert.deepEqual([ofA, ofB, own, mixed, fromB, fromBoth, untold, grown].map(origin), [A, B, 'own', undefined, B, undefined, undefined, undefined]);
  assert.deepEqual([seen(A), seen(B)], [[ofA, own], [ofB, own, fromB].sort()]);
  assert.deepEqual(parts(), { [A]: { day: '2027-01-14', at: 5 }, [B]: { day: '2027-01-14', at: 3 }, [C]: { day: '2027-01-14', at: 4 } });
});

test('a merge or an undo while either of them is in a turn is refused with 409', t => {
  const f = fixture(t), { a, clock } = f;
  const lease = a.turnBegin('mock', { streamId: mock.stream('MOCK-B'), requestId: 'r-1' });
  assert.equal(lease.granted, true);
  assert.throws(() => a.mergePeople({ from: B, into: A }), error => error.statusCode === 409 && error.reason === 'in_turn');
  assert.equal(a.previewPersonMerge({ from: B, into: A }).inTurn, true);
  a.turnEnd('mock', { leaseId: lease.leaseId });
  const { id } = a.mergePeople({ from: B, into: A });
  const turn = a.turnBegin('qq', { streamId: qq.stream(A_UID), requestId: 'r-2' });
  assert.throws(() => a.undoPersonMerge({ id }), error => error.statusCode === 409 && error.reason === 'in_turn');
  // A lapsed lease is no turn.
  clock.now += 16 * 60000;
  a.undoPersonMerge({ id });
  assert.ok(turn.granted);
});

test('forgetting B\'s words after a merge removes what was made of them, from memory, the merge record and the backups; the merge can no longer be undone', t => {
  const f = fixture(t), { a, sayB, digest, clock } = f;
  populate(f);
  const quote = '我对 MOCK-花生 过敏';
  const said = sayB(quote, 'fact.report', { key: 'MOCK-过敏', value: 'MOCK-花生' });
  const thanks = sayB('MOCK-谢谢你记得', 'appraisal.record', { kind: 'boundary' });
  f.legacyRelationship(B, { score: 2, revision: 3, evidence: { observationId: thanks, quote: 'MOCK-谢谢你记得' } });
  const derived = digest(B, 'mock', mock.stream('MOCK-B'), [said], 'MOCK-花生 过敏');
  const { id } = a.mergePeople({ from: B, into: A });
  const recordText = () => a.store.db.prepare('SELECT value FROM metadata WHERE key=?').get(MERGES_KEY).value;
  const fact = a.store.db.prepare("SELECT id FROM memory_items WHERE json_extract(body,'$.key')='MOCK-过敏'").get().id;
  const appraisal = a.store.db.prepare("SELECT m.id FROM memory_items m JOIN memory_sources s ON s.memory_id=m.id WHERE s.observation_id=?").get(thanks).id;
  assert.ok(recordText().includes(fact) && recordText().includes('MOCK-谢谢你记得'), 'the record holds the moved IDs and the relationship rows as they were');
  // The forget closure reaches the merged rows through their sources, as for any row of A.
  a.setWorldPaused({ paused: true });
  const preview = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [said, thanks] });
  assert.ok([fact, derived, appraisal].every(memoryId => preview.memoryIds.includes(memoryId)));
  assert.ok(preview.affectedStreams.some(stream => stream.streamId === mock.stream('MOCK-B')) && preview.affectedStreams.some(stream => stream.streamId === qq.stream(A_UID)));
  a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: [said, thanks], expectedMemoryEpoch: preview.memoryEpoch });
  for (const memoryId of [fact, derived, appraisal]) assert.equal(a.store.db.prepare('SELECT 1 FROM memory_items WHERE id=?').get(memoryId), undefined);
  const record = recordText();
  for (const gone of [fact, derived, appraisal, quote, 'MOCK-花生', 'MOCK-谢谢你记得', said, thanks]) assert.ok(!record.includes(gone), gone);
  // The backups were whole copies holding those words: all gone, and the merge can no longer be undone.
  assert.deepEqual(fs.readdirSync(path.join(path.dirname(f.file), MERGE_BACKUP_DIR)), []);
  assert.deepEqual(a.personMerges().map(merge => [merge.id, merge.undoable, merge.forgottenAt]), [[id, false, clock.now]]);
  clock.now += 1000;
  assert.throws(() => a.undoPersonMerge({ id }), error => error.statusCode === 409 && error.reason === 'nothing_to_undo');
});

test('a forget that cannot delete the merge backups fails and changes nothing', t => {
  const f = fixture(t), { a, sayA, file } = f;
  const said = sayA('MOCK-要忘记的一句话');
  const { id } = a.mergePeople({ from: B, into: A });
  const directory = path.join(path.dirname(file), MERGE_BACKUP_DIR);
  fs.chmodSync(directory, 0o500);
  t.after(() => { try { fs.chmodSync(directory, 0o700); } catch { /* removed with the fixture */ } });
  a.setWorldPaused({ paused: true });
  const preview = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [said] });
  assert.throws(() => a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: [said], expectedMemoryEpoch: preview.memoryEpoch }), { code: 'MERGE_BACKUP_ERASE_FAILED' });
  assert.equal(a.store.db.prepare('SELECT forgotten FROM observations WHERE id=?').get(said).forgotten, 0);
  assert.equal(a.personMerges()[0].undoable, true);
  fs.chmodSync(directory, 0o700);
  a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: [said], expectedMemoryEpoch: preview.memoryEpoch });
  assert.deepEqual(fs.readdirSync(directory), []);
  assert.throws(() => a.undoPersonMerge({ id }), error => error.reason === 'nothing_to_undo');
});

test('settings that differ merge the safer way: her switch on only when on for both (the owner keeps their own); the open diary lists A if either was, A\'s passcode first', t => {
  const f = fixture(t), { a } = f;
  const reach = () => a.initiativeView().reach.people.reduce((map, row) => ({ ...map, [row.person]: row.enabled }), {});
  const listing = () => JSON.parse(a.store.db.prepare('SELECT value FROM metadata WHERE key=?').get(OPEN_DIARY_KEY)?.value ?? '{}')[DEFAULT_ENTITY_ID]?.people ?? {};
  // A on, B off: off. Undo puts both back.
  a.initiationSettings({ reach: { people: { [opaquePerson(A)]: true, [opaquePerson(B)]: false } } });
  let merged = a.mergePeople({ from: B, into: A });
  assert.equal(reach()[opaquePerson(A)], false);
  a.undoPersonMerge({ id: merged.id });
  assert.deepEqual([reach()[opaquePerson(A)], reach()[opaquePerson(B)]], [true, false]);
  // Both on: on.
  a.initiationSettings({ reach: { people: { [opaquePerson(B)]: true } } });
  assert.equal(a.previewPersonMerge({ from: B, into: A }).settings.reach.merged, true);
  merged = a.mergePeople({ from: B, into: A });
  assert.equal(reach()[opaquePerson(A)], true);
  a.undoPersonMerge({ id: merged.id });
  // Into the owner: the owner's own switch stays as it is, whatever B's.
  a.initiationSettings({ reach: { people: { [opaquePerson(B)]: false } } });
  merged = a.mergePeople({ from: B, into: OWNER });
  assert.equal(reach()[opaquePerson(OWNER)], true);
  a.undoPersonMerge({ id: merged.id });
  // Open diary: B listed with a passcode, A listed without: A keeps the listing and gets B's passcode.
  a.setOpenDiaryListed({ personId: A, listed: true }); a.setOpenDiaryListed({ personId: B, listed: true });
  const codeB = a.resetOpenDiaryCode({ personId: B }).code;
  assert.equal(a.previewPersonMerge({ from: B, into: A }).settings.openDiary.merged, true);
  merged = a.mergePeople({ from: B, into: A });
  assert.ok(Object.hasOwn(listing(), A) && !Object.hasOwn(listing(), B));
  assert.equal(listing()[A].codeHash, createHash('sha256').update('diary-code:' + codeB).digest('hex'));
  a.undoPersonMerge({ id: merged.id });
  // Both with passcodes: A's stays.
  const codeA = a.resetOpenDiaryCode({ personId: A }).code;
  merged = a.mergePeople({ from: B, into: A });
  assert.equal(listing()[A].codeHash, createHash('sha256').update('diary-code:' + codeA).digest('hex'));
  a.undoPersonMerge({ id: merged.id });
  // Only B listed: A is listed after the merge.
  a.setOpenDiaryListed({ personId: A, listed: false });
  merged = a.mergePeople({ from: B, into: A });
  assert.ok(Object.hasOwn(listing(), A));
  a.undoPersonMerge({ id: merged.id });
  assert.ok(!Object.hasOwn(listing(), A) && Object.hasOwn(listing(), B));
});

test('only the newest merge can be undone; older records keep labels and counts only; at most a few records and backups are kept', t => {
  const f = fixture(t), { a, clock, file } = f;
  const first = a.mergePeople({ from: B, into: A });
  clock.now += 1000;
  const second = a.mergePeople({ from: C, into: A });
  const stored = JSON.parse(a.store.db.prepare('SELECT value FROM metadata WHERE key=?').get(MERGES_KEY).value).records;
  assert.deepEqual(stored.map(record => Boolean(record.undo)), [false, true]);
  assert.deepEqual(a.personMerges().map(record => [record.id, record.undoable]), [[second.id, true], [first.id, false]]);
  assert.throws(() => a.undoPersonMerge({ id: first.id }), error => error.reason === 'nothing_to_undo');
  a.undoPersonMerge({ id: second.id });
  assert.throws(() => a.undoPersonMerge({ id: first.id }), error => error.reason === 'nothing_to_undo');
  for (let i = 0; i < 3; i++) { clock.now += 1000; a.undoPersonMerge({ id: a.mergePeople({ from: C, into: A }).id }); }
  assert.equal(fs.readdirSync(path.join(path.dirname(file), MERGE_BACKUP_DIR)).length, MERGE.backups);
});

async function call(socketPath, token, method, url, payload) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: url, method, headers: { authorization: `Bearer ${token}`, ...(payload ? { 'content-type': 'application/json' } : {}) } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject); req.end(payload ? JSON.stringify(payload) : undefined);
  });
}

test('operator routes: preview by labels (GET), merge and undo (POST); the listing carries the merges; a turn makes it 409 with its reason', async t => {
  const f = fixture(t), { a, root } = f;
  populate(f);
  const token = randomBytes(32).toString('base64url'), socketPath = path.join(root, 'operator.sock');
  const operator = createOperatorServer({ authority: a, socketPath, tokenHash: createHash('sha256').update(token).digest('hex'), origins: [] });
  await operator.start(); t.after(() => operator.close());
  const from = opaquePerson(B), into = opaquePerson(A);
  const preview = await call(socketPath, token, 'GET', `/people/merge/preview?from=${from}&into=${into}`);
  assert.equal(preview.status, 200); assert.equal(preview.body.value.conflicts.length, 1);
  for (const url of [`/people/merge/preview?from=${from}`, `/people/merge/preview?from=${from}&into=p-000000`, `/people/merge/preview?from=${from}&into=${into}&x=1`]) assert.equal((await call(socketPath, token, 'GET', url)).status, 400, url);
  assert.equal((await call(socketPath, 'x'.repeat(43), 'GET', `/people/merge/preview?from=${from}&into=${into}`)).status, 401);
  const owner = await call(socketPath, token, 'POST', '/people/merge', { from: opaquePerson(OWNER), into });
  assert.deepEqual([owner.status, owner.body.error.reason], [409, 'owner']);
  const lease = a.turnBegin('qq', { streamId: qq.stream(A_UID), requestId: 'r-1' });
  const busy = await call(socketPath, token, 'POST', '/people/merge', { from, into });
  assert.deepEqual([busy.status, busy.body.error.reason], [409, 'in_turn']);
  a.turnEnd('qq', { leaseId: lease.leaseId });
  const merged = await call(socketPath, token, 'POST', '/people/merge', { from, into });
  assert.equal(merged.status, 200);
  const people = await call(socketPath, token, 'GET', '/people');
  assert.deepEqual(people.body.value.merges.map(record => [record.id, record.from, record.into, record.undoable]), [[merged.body.value.id, from, into, true]]);
  assert.equal((await call(socketPath, token, 'POST', '/people/merge/undo', { id: merged.body.value.id, extra: 1 })).status, 400);
  const undone = await call(socketPath, token, 'POST', '/people/merge/undo', { id: merged.body.value.id });
  assert.equal(undone.status, 200);
  assert.equal((await call(socketPath, token, 'POST', '/people/merge/undo', { id: merged.body.value.id })).status, 409);
});
