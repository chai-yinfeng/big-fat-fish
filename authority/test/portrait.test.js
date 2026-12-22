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
import { opaquePerson, renderPortrait, PORTRAIT_HEADER, PINNED_HEADER, PROFILE_CHARS } from '../src/context.js';
import { PORTRAIT, PORTRAIT_KEY } from '../src/portrait.js';

// Visibly fake accounts: 12 digits starting with 9999. A and C on QQ; B on the test-only MOCK channel.
const SELF = '999900000001', OWNER_UID = '999900000002', A_UID = '999900000011', C_UID = '999900000013';
const stream = uid => `qq:${SELF}:private:${uid}`, actor = uid => `qq:${SELF}:user:${uid}`;
const A = `person:qq:${A_UID}`, B = 'person:mock:MOCK-B', C = `person:qq:${C_UID}`;
const HOUR = 3600000, DAY = 24 * HOUR;
const DAY0 = 1_800_000_000_000 - 16 * HOUR, at = (day, hour = 12) => DAY0 + day * DAY + hour * HOUR;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-portrait-'));
  const clock = { now: at(0, 12) };
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now, random: () => 0.5 });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  for (const id of ['qq', 'mock']) a.registerCapability({ id, policy: 'conversation.v1' });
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
  /** What a consolidation batch writes of a person's portrait (consolidation.js hands the operations on): the
   * sentences it was offered are removed and these added, each citing facts by memory ID and `digest` as `d`. */
  const write = (personId, sentences, digestId = null) => {
    const offered = a.portraitForConsolidation(DEFAULT_ENTITY_ID, personId), cited = [...new Set(sentences.flatMap(([, from]) => from))].filter(id => id !== digestId);
    const refs = Object.fromEntries(cited.map((id, index) => ['f' + (index + 1), id])), ref = id => id === digestId ? 'd' : Object.keys(refs).find(key => refs[key] === id);
    const ops = [...Object.keys(offered?.refs ?? {}).map(id => ({ op: 'remove', id })), ...sentences.map(([text, from]) => ({ op: 'add', text, from: from.map(ref) }))];
    return a.store.transaction(() => a.portraitFromConsolidation({ entityId: DEFAULT_ENTITY_ID, personId, offered, ops, refs, digestId, taskId: `t-${++seq}`, worldAt: clock.now, now: clock.now }));
  };
  const versions = personId => a.store.db.prepare("SELECT id,status,body FROM memory_items WHERE person_id=? AND collection='portrait' ORDER BY rowid").all(personId).map(row => ({ id: row.id, status: row.status, ...JSON.parse(row.body) }));
  return { a, root, clock, fact, digest, write, versions };
}

test('the bounds: a sentence past the whole length or the count is dropped, the same text writes nothing, and a version written since the batch was handed out is not touched', t => {
  const { a, fact, write, versions } = fixture(t);
  const city = fact(A, '城市', 'MOCK-海城'), long = '句'.repeat(PORTRAIT.sentenceChars), fit = Math.floor(PORTRAIT.chars / PORTRAIT.sentenceChars);
  const over = write(A, Array.from({ length: fit + 1 }, () => [long, [city]]));
  assert.deepEqual([over.written, over.sentences, over.rejected], ['written', fit, { over_budget: 1 }]);
  assert.equal(write(A, Array.from({ length: fit }, () => [long, [city]])).written, 'same');
  assert.equal(versions(A).length, 1);
  assert.deepEqual(write(A, Array.from({ length: PORTRAIT.sentences + 2 }, (_, index) => [`MOCK-第${index}句。`, [city]])).rejected, { over_budget: 2 });
  const stale = a.portraitForConsolidation(DEFAULT_ENTITY_ID, A);
  write(A, [['MOCK-住在海城。', [city]]]);
  assert.deepEqual(a.portraitFromConsolidation({ entityId: DEFAULT_ENTITY_ID, personId: A, offered: stale, ops: [{ op: 'remove', id: 'p1' }], refs: {}, digestId: null, taskId: 't-stale', worldAt: 0, now: 0 }), { written: 'stale', sentences: 0, rejected: { stale: 1 } });
  assert.deepEqual(a.portraitShown(DEFAULT_ENTITY_ID, A).sentences, [{ text: 'MOCK-住在海城。' }]);
});

test('read and forget: a sentence whose source is superseded is not shown; a forget removes the sentences citing it from every version, locked or not', t => {
  const { a, clock, fact, digest, write, versions } = fixture(t);
  const city = fact(A, '城市', 'MOCK-海城'), pet = fact(A, '宠物', 'MOCK-一只狗'), trip = digest(A, 'MOCK-摘要 聊了去雪山旅行');
  clock.now = at(1, 5);
  write(A, [['MOCK-住在海城。', [city]], ['MOCK-养狗。', [pet]], ['MOCK-刚去过雪山。', [trip]]], trip);
  clock.now = at(1, 12); const job = fact(A, '工作', 'MOCK-厨师'); clock.now = at(2, 5);
  write(A, [['MOCK-住在海城，是厨师。', [city, job]], ['MOCK-刚去过雪山。', [trip]]], trip);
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

test('a merge moves the portraits with the person, the next one written replaces both, and the undo gives the person kept and the one folded in their own again', t => {
  const { a, clock, fact, write, versions } = fixture(t);
  const painter = fact(A, '职业', 'MOCK-画家'), chess = fact(B, '爱好', 'MOCK-下棋');
  clock.now = at(1, 5);
  write(B, [['MOCK-喜欢下棋。', [chess]]]); clock.now += 60000; write(A, [['MOCK-是画家。', [painter]]]);
  const [aOwn] = versions(A), [bOwn] = versions(B);
  a.mergePeople({ from: B, into: A });
  // Both versions are A's now and both current: the newer one is shown. B's citation stays valid (its fact moved too).
  assert.deepEqual(versions(A).map(version => [version.id, version.status, version.portraitOf]), [[bOwn.id, 'active', B], [aOwn.id, 'active', A]]);
  assert.deepEqual(a.portraitShown(DEFAULT_ENTITY_ID, A).sentences, [{ text: 'MOCK-是画家。' }]);
  assert.deepEqual(versions(B), []);
  // The next one written for A, from both people's facts, replaces the two current versions.
  clock.now = at(2, 5);
  assert.equal(write(A, [['MOCK-画家，喜欢下棋。', [painter, chess]]]).written, 'written');
  assert.deepEqual(versions(A).map(version => version.status), ['superseded', 'superseded', 'active']);
  // Undo: B's version goes back to B and is current again; A keeps the one written since, minus what was B's.
  const [record] = a.personMerges();
  a.undoPersonMerge({ id: record.id });
  assert.deepEqual(versions(B).map(version => [version.id, version.status]), [[bOwn.id, 'active']]);
  assert.deepEqual(a.portraitShown(DEFAULT_ENTITY_ID, B).sentences, [{ text: 'MOCK-喜欢下棋。' }]);
  assert.equal(a.portraitShown(DEFAULT_ENTITY_ID, A), null, 'the sentence citing B\'s fact is not shown for A');
});

test('kept apart: no listing, count, public mark or retrieval shows a portrait; the view names sources and versions; replaced versions are bounded', t => {
  const { a, clock, fact, write, versions } = fixture(t);
  const job = fact(A, '职业', 'MOCK-木匠');
  for (let night = 1; night <= PORTRAIT.versions + 3; night++) {
    clock.now = at(night, 5);
    write(A, [[`MOCK-木匠，第${night}版。`, [job]]]);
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
  assert.throws(() => a.portraitView({ person: 'p-000000' }), { code: 'CONFLICT' });
  assert.throws(() => a.portraitView({ person: 'person:owner' }), { code: 'VALIDATION_ERROR' });
  assert.equal(a.store.db.prepare('SELECT value FROM metadata WHERE key=?').get(PORTRAIT_KEY), undefined);
});

test('routes: the operator reads a portrait by label and locks it; nobody else does, and nothing asks for one at night', async t => {
  const { a, root, clock, fact, write } = fixture(t);
  write(A, [['MOCK-是歌手。', [fact(A, '职业', 'MOCK-歌手')]]]);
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
  const label = opaquePerson(A);
  assert.equal((await call('op.sock', tokens.operator, `/people/portrait?person=${label}`)).value.current.text, 'MOCK-是歌手。');
  assert.equal((await call('op.sock', tokens.operator, '/people/portrait?person=p-000000')).status, 409);
  assert.equal((await call('op.sock', tokens.operator, `/people/portrait?person=${label}&x=1`)).status, 400);
  assert.equal((await call('op.sock', tokens.operator, '/people/portrait/lock', { person: label, locked: true })).value.locked, true);
  assert.equal((await call('op.sock', tokens.operator, `/people/portrait?person=${label}`)).value.locked, true);
  assert.equal((await call('op.sock', 'x'.repeat(40), `/people/portrait?person=${label}`)).status, 401);
  for (const route of ['/people/portrait', '/v1/people/portrait']) assert.notEqual((await call('api.sock', tokens.qq, route, {})).status, 200);
  for (const [socket, token, route, status] of [['api.sock', tokens.maintenance, '/v1/maintenance/portrait/next', 403], ['api.sock', tokens.maintenance, '/v1/maintenance/diary', 403], ['op2.sock', tokens.operator, '/memory/portrait/trigger', 404], ['op2.sock', tokens.operator, '/memory/settings', 404]]) assert.equal((await call(socket, token, route, {})).status, status, route);
});

test('in context: the person\'s own private conversation carries the portrait with the pinned facts after it inside PROFILE_CHARS, the same bytes all day; nobody else\'s conversation', t => {
  const { a, clock, fact, write } = fixture(t);
  const name = fact(A, '称呼', 'MOCK-阿星'), job = fact(A, '职业', 'MOCK-护士');
  a.setMemoryRetention({ entityId: DEFAULT_ENTITY_ID, id: name, pinned: true });
  fact(C, '职业', 'MOCK-厨师');
  const profile = (uid, query = '') => a.context('qq', { streamId: stream(uid), query, profile: true });
  // No portrait yet: the facts line by line, as before.
  const before = profile(A_UID).profileText;
  assert.ok(before.startsWith('[常驻档案：眼前这位的归属陈述') && before.includes('MOCK-护士'));
  clock.now = at(1, 5);
  write(A, [['MOCK-是一名护士，常上夜班。', [job]]]);
  const first = profile(A_UID);
  assert.equal(first.profileText, [PORTRAIT_HEADER, JSON.stringify('MOCK-是一名护士，常上夜班。'), PINNED_HEADER, first.profileText.split('\n').at(-1)].join('\n'));
  assert.match(first.profileText.split('\n').at(-1), /MOCK-阿星/);
  assert.ok(first.profileText.length <= PROFILE_CHARS && !first.profileText.includes('MOCK-护士"'), 'an unpinned fact is not listed under the portrait');
  // A fact recorded during the day does not change the system text: it is in the note's retrieval until consolidation revises the portrait.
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
