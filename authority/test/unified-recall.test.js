// The unified memory tools as Authority answers them (memory redesign step 4): what `recall` reaches in each kind of
// conversation (her own records and diaries in her own; nothing of hers in a person's; nothing of a person in hers), and
// `remember` with a target (memoryMaintain: one maintenance operation by id, consolidation's rules, the person's own
// words in this very conversation).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Authority, DEFAULT_ENTITY_ID } from '../src/engine.js';
import { createAuthorityServer } from '../src/server.js';
import { AuthorityClient } from '../src/client.js';
import { SELF_PERSON } from '../src/identity.js';

const SELF = '999900000001', OWNER = '999900000002', A = '999900000011', B = '999900000012', OWN = 'qq:self';
const stream = uid => `qq:${SELF}:private:${uid}`, actor = uid => `qq:${SELF}:user:${uid}`;
const admit = uid => ({ uid, actorId: actor(uid), streamId: stream(uid) });
const MINUTE = 60000, HOUR = 3600000, DAY = 24 * HOUR;
const GROUP_STREAM = `qq:${SELF}:group:999900000099`;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-unified-'));
  const clock = { now: 1_800_000_000_000 };
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now, random: () => 0.5 });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  a.bindActor({ capabilityId: 'qq', externalActorId: actor(OWNER), personId: 'person:owner' });
  a.bindStream({ capabilityId: 'qq', streamId: stream(OWNER), personId: 'person:owner', audience: 'private' });
  a.admitPerson('qq', admit(A)); a.admitPerson('qq', admit(B));
  a.bindStream({ capabilityId: 'qq', streamId: GROUP_STREAM, personId: `person:qq:${A}`, audience: 'shared' });
  a.initiationSettings({ wake: { enabled: true, sleepAt: '18:00', wakeAt: '20:00' } });
  let seq = 0;
  const say = (uid, text, { she = false } = {}) => a.observe('qq', { eventId: `e-${++seq}`, streamId: stream(uid), actorId: she ? 'qq:model' : actor(uid), role: she ? 'assistant' : 'user', text, at: clock.now }).observationId;
  const tell = (uid, type, payload) => {
    const observationId = say(uid, payload.quote), proposalId = `p-${++seq}`;
    a.submit('qq', { proposalId, observationId, type, payload }); a.processPending();
    assert.equal(a.getReceipt('qq', proposalId).status, 'accepted', JSON.stringify(a.getReceipt('qq', proposalId)));
    return a.store.db.prepare("SELECT id FROM memory_items WHERE json_extract(body,'$.proposalId')=?").get(proposalId).id;
  };
  const wake = write => {
    a.initiativeWake(); const { initiation } = a.initiationNext('qq', {});
    assert.equal(initiation?.kind, 'wake');
    write(body => a.selfRecord('qq', { streamId: OWN, ...body }));
    a.initiationAck('qq', { id: initiation.id, outcome: 'done' });
  };
  /** A line of the person, her reply, and the consolidation of it (a digest): a day with a chat in it, for her diary. */
  const chat = (uid, text, summary) => {
    say(uid, text); say(uid, 'MOCK-REPLY 嗯', { she: true }); clock.now += 1000;
    a.context('qq', { streamId: stream(uid), query: 'MOCK', windowFromAt: clock.now });
    const { task } = a.consolidationNext(DEFAULT_ENTITY_ID);
    assert.equal(a.consolidationCommit(DEFAULT_ENTITY_ID, { taskId: task.taskId, outcome: 'ok', digest: { summary }, facts: [] }).status, 'committed');
  };
  const maintain = input => a.memoryMaintain('qq', { streamId: stream(A), ...input });
  const row = id => a.store.db.prepare('SELECT status,superseded_by,body FROM memory_items WHERE id=?').get(id);
  return { a, clock, say, tell, chat, wake, maintain, row };
}
const everything = (a, streamId, query, clock) => JSON.stringify([a.memorySearch('qq', { streamId, query, limit: 32 }), a.memoryRecall('qq', { streamId, fromAt: 0, toAt: clock.now + DAY, limit: 16 })]);

test('recall in her own conversation reaches her records and diaries by words, by id and by time; a person\'s chat reaches none of them; hers reaches nothing private of any person', t => {
  const { a, clock, tell, chat, wake } = fixture(t);
  const fact = tell(A, 'fact.report', { key: 'MOCK-爱好', value: 'MOCK 喜欢灯塔', quote: 'MOCK 我喜欢灯塔' });
  chat(B, 'MOCK-B 今天下雨', 'MOCK-摘要乙 对方说今天下雨');
  clock.now += HOUR;
  wake(self => {
    self({ mood: 'MOCK-心情 想去看灯塔', note: 'MOCK-随笔 灯塔在雾里亮着' });
    const { activityId } = self({ activity: { action: 'read', url: 'https://example.com/MOCK/lighthouse' } });
    self({ activityResult: { id: activityId, title: 'MOCK-灯塔的历史', excerpt: 'MOCK-摘录 灯塔守护人' } });
  });
  a.diaryTrigger({ entityId: DEFAULT_ENTITY_ID });
  const { task } = a.diaryNext(DEFAULT_ENTITY_ID);
  const diary = a.diaryCommit(DEFAULT_ENTITY_ID, { taskId: task.taskId, outcome: 'ok', private: { text: 'MOCK-私密日记 今天一直想着灯塔' }, usedIds: ['m1'] }).privateId;
  assert.ok(diary);
  const records = a.store.db.prepare("SELECT id,kind FROM memory_items WHERE person_id=? AND kind IN ('mood','essay','activity')").all(SELF_PERSON);
  // Her own: search finds records and the diary; read each; recall by time (new in this step) gives records and the diary.
  const found = a.memorySearch('qq', { streamId: OWN, query: '灯塔', limit: 8 });
  assert.deepEqual([...new Set(found.items.map(item => item.kind))].sort(), ['activity', 'diary', 'essay', 'mood']);
  for (const { id, kind } of records) assert.equal(a.memoryRead('qq', { streamId: OWN, id }).item.kind, kind);
  assert.equal(a.memoryRead('qq', { streamId: OWN, id: diary }).item.kind, 'diary');
  const span = a.memoryRecall('qq', { streamId: OWN, fromAt: clock.now - DAY, toAt: clock.now + MINUTE, limit: 8 });
  assert.deepEqual(span.items.map(item => item.kind).sort(), ['activity', 'diary', 'essay', 'mood']);
  assert.ok(span.items.every(item => item.label && item.text && item.date), JSON.stringify(span.items));
  // A span before them has none.
  assert.deepEqual(a.memoryRecall('qq', { streamId: OWN, fromAt: 0, toAt: clock.now - 2 * HOUR }).items, []);
  // Nothing of a person in her own conversation, by any way.
  assert.doesNotMatch(everything(a, OWN, '灯塔 爱好', clock), /喜欢灯塔/);
  assert.equal(a.memoryRead('qq', { streamId: OWN, id: fact }).item, null);
  // A person's chat, the owner's and a group reach none of hers, by any way.
  const hers = /想去看灯塔|雾里亮着|灯塔的历史|灯塔守护人|私密日记/;
  for (const streamId of [stream(A), stream(OWNER), GROUP_STREAM]) {
    assert.doesNotMatch(everything(a, streamId, '灯塔 雾里 守护人 日记', clock), hers, streamId);
    for (const { id } of [...records, { id: diary }]) assert.equal(a.memoryRead('qq', { streamId, id }).item, null, `${streamId} ${id}`);
  }
  // And B's chat does not reach A's fact.
  assert.doesNotMatch(everything(a, stream(B), '灯塔 爱好', clock), /喜欢灯塔/);
  assert.equal(a.memoryRead('qq', { streamId: stream(B), id: fact }).item, null);
});

test('recall in her work time reaches what she read or watched, and none of her moods, essays or diaries (the work time holds nothing written with people\'s cards before her)', t => {
  const { a, clock, chat, wake } = fixture(t);
  chat(B, 'MOCK-B 今天下雨', 'MOCK-摘要乙 对方说今天下雨');
  clock.now += HOUR;
  wake(self => {
    self({ mood: 'MOCK-心情 灯塔', note: 'MOCK-随笔 灯塔' });
    const { activityId } = self({ activity: { action: 'read', url: 'https://example.com/MOCK/lighthouse' } });
    self({ activityResult: { id: activityId, title: 'MOCK-灯塔的历史', excerpt: 'MOCK-摘录 灯塔' } });
  });
  a.diaryTrigger({ entityId: DEFAULT_ENTITY_ID });
  const { task } = a.diaryNext(DEFAULT_ENTITY_ID);
  const diary = a.diaryCommit(DEFAULT_ENTITY_ID, { taskId: task.taskId, outcome: 'ok', private: { text: 'MOCK-私密日记 灯塔' }, usedIds: ['m1'] }).privateId;
  const ids = Object.fromEntries(a.store.db.prepare("SELECT id,kind FROM memory_items WHERE person_id=? AND kind IN ('mood','essay','activity')").all(SELF_PERSON).map(row => [row.kind, row.id]));
  // Her work time is out in her own conversation (work.js).
  a.workOut = (capabilityId, streamId) => capabilityId === 'qq' && streamId === OWN;
  const kinds = value => value.items.map(item => item.kind).sort();
  assert.deepEqual(kinds(a.memorySearch('qq', { streamId: OWN, query: '灯塔', limit: 8 })), ['activity']);
  assert.deepEqual(kinds(a.memoryRecall('qq', { streamId: OWN, fromAt: 0, toAt: clock.now + DAY, limit: 8 })), ['activity']);
  assert.equal(a.memoryRead('qq', { streamId: OWN, id: ids.activity }).item.kind, 'activity');
  for (const id of [ids.mood, ids.essay, diary]) assert.equal(a.memoryRead('qq', { streamId: OWN, id }).item, null, id);
  // Out of her work time (a wake-up), all of them again.
  a.workOut = () => false;
  assert.deepEqual(kinds(a.memorySearch('qq', { streamId: OWN, query: '灯塔', limit: 8 })), ['activity', 'diary', 'essay', 'mood']);
});

test('remember with a target: confirm, update, fade and merge this person\'s own facts on their words in this conversation; the new row is the conversation\'s', t => {
  const { a, say, tell, maintain, row } = fixture(t);
  const cat = tell(A, 'fact.report', { key: '猫的名字', value: 'MOCK-煤球', quote: '我家猫叫MOCK-煤球' });
  const again = say(A, '对，煤球');
  assert.deepEqual(maintain({ op: 'confirm', target: cat, observationId: again }), { status: 'accepted', id: cat });
  assert.ok(a.store.db.prepare('SELECT 1 FROM memory_sources WHERE memory_id=? AND observation_id=?').get(cat, again));
  assert.deepEqual(maintain({ op: 'confirm', target: cat, observationId: again }), { status: 'rejected', reason: 'already_source' });
  const renamed = say(A, '煤球改名叫团子了');
  const update = maintain({ op: 'update', target: cat, observationId: renamed, value: 'MOCK-团子', aliases: ['橘猫', '密码<<<'] });
  assert.equal(update.status, 'accepted');
  assert.deepEqual([row(cat).status, row(cat).superseded_by], ['superseded', update.id]);
  const body = JSON.parse(row(update.id).body);
  assert.deepEqual([body.value, body.via, body.evidence.observationId, body.previousIds], ['MOCK-团子', 'conversation', renamed, [cat]]);
  assert.ok(!body.proposalId.startsWith('cons:'));
  // Its alias word is a token (the one with a note delimiter is not).
  assert.equal(a.memorySearch('qq', { streamId: stream(A), query: '橘猫' }).items[0]?.id, update.id);
  assert.equal(a.memorySearch('qq', { streamId: stream(A), query: '密码' }).items.length, 0);
  // The old one is no longer there to change.
  assert.deepEqual(maintain({ op: 'fade', target: cat, observationId: renamed }), { status: 'rejected', reason: 'not_active' });
  assert.deepEqual(maintain({ op: 'fade', target: update.id, observationId: say(A, '猫送人了') }), { status: 'accepted', id: update.id });
  assert.equal(JSON.parse(row(update.id).body).faded, true);
  // Merge two that say the same.
  const city1 = tell(A, 'fact.report', { key: '住处', value: 'MOCK-甲城', quote: '我住MOCK-甲城' }), city2 = tell(A, 'fact.report', { key: '城市', value: 'MOCK-甲城东区', quote: '我在MOCK-甲城东区' });
  const merged = maintain({ op: 'merge', targets: [city1, city2], observationId: say(A, '对，甲城东区'), value: 'MOCK-甲城东区' });
  assert.equal(merged.status, 'accepted');
  assert.deepEqual([row(city1).superseded_by, row(city2).superseded_by], [merged.id, merged.id]);
  // An audit entry with IDs only.
  const audit = a.store.db.prepare("SELECT body FROM audit WHERE json_extract(body,'$.type')='memory.maintained'").all().map(entry => JSON.parse(entry.body));
  assert.equal(audit.length, 4);
  assert.doesNotMatch(JSON.stringify(audit), /团子|甲城|煤球/);
});

test('remember with a target is refused for anything not this person\'s own, active, private fact or open intent, and for words that are not theirs in this conversation', t => {
  const { a, say, tell, wake, maintain } = fixture(t);
  const mine = tell(A, 'fact.report', { key: '猫的名字', value: 'MOCK-煤球', quote: '我家猫叫MOCK-煤球' });
  const theirs = tell(B, 'fact.report', { key: '猫的名字', value: 'MOCK-乙猫', quote: '我家猫叫MOCK-乙猫' });
  const experience = tell(A, 'experience.remember', { summary: 'MOCK 去了海边', quote: 'MOCK 我去了海边' });
  const intent = tell(A, 'intent.note', { text: 'MOCK 明天问问面试', quote: 'MOCK 我明天面试' });
  const words = say(A, '嗯');
  const refused = input => maintain({ observationId: words, ...input });
  for (const target of [theirs, experience, 'no-such-id']) assert.deepEqual(refused({ op: 'confirm', target }), { status: 'rejected', reason: 'not_visible' }, target);
  assert.deepEqual(refused({ op: 'merge', targets: [mine, theirs], value: 'x' }), { status: 'rejected', reason: 'not_visible' });
  // An intent: confirm only.
  assert.equal(refused({ op: 'confirm', target: intent }).status, 'accepted');
  for (const input of [{ op: 'update', target: intent, value: 'x' }, { op: 'fade', target: intent }]) assert.deepEqual(refused(input), { status: 'rejected', reason: 'not_maintainable' });
  // Pinned by the owner: not changed.
  a.setMemoryRetention({ entityId: DEFAULT_ENTITY_ID, id: mine, pinned: true });
  assert.deepEqual(refused({ op: 'update', target: mine, value: 'MOCK-新' }), { status: 'rejected', reason: 'pinned' });
  assert.deepEqual(refused({ op: 'fade', target: mine }), { status: 'rejected', reason: 'pinned' });
  a.setMemoryRetention({ entityId: DEFAULT_ENTITY_ID, id: mine, pinned: false });
  // The words: of this conversation, the person's own, not her reply, not another person's, not forgotten; no note delimiter in what is written.
  assert.deepEqual(maintain({ op: 'confirm', target: mine, observationId: say(B, '我家猫叫MOCK-煤球') }), { status: 'rejected', reason: 'ref_unavailable' });
  assert.ok(['unconfirmed_identity', 'real_user_required'].includes(maintain({ op: 'fade', target: mine, observationId: say(A, '好的', { she: true }) }).reason));
  assert.deepEqual(maintain({ op: 'update', target: mine, observationId: say(A, '我的密码是 123'), value: 'MOCK<<<新' }), { status: 'rejected', reason: 'unsafe_text' });
  assert.deepEqual(maintain({ op: 'confirm', target: mine, observationId: 'no-such-observation' }), { status: 'rejected', reason: 'ref_unavailable' });
  // Only in a person's private conversation: not hers, not a group.
  wake(() => {});
  assert.deepEqual(a.memoryMaintain('qq', { streamId: OWN, op: 'confirm', target: mine, observationId: words }), { status: 'rejected', reason: 'private_binding_required' });
  assert.deepEqual(a.memoryMaintain('qq', { streamId: GROUP_STREAM, op: 'confirm', target: mine, observationId: words }), { status: 'rejected', reason: 'private_binding_required' });
  // Out of shape: refused as a request.
  // `settle` is of an intent only.
  assert.deepEqual(refused({ op: 'settle', target: mine }), { status: 'rejected', reason: 'invalid_op' });
  // An id that is no item of theirs (the message's own ref, say) is that, whatever else is wrong with the call.
  for (const target of [words, 'no-such-item']) for (const op of [{ op: 'settle' }, { op: 'update' }, { op: 'update', at: '2099-01-01T20:00+08:00' }]) assert.deepEqual(refused({ ...op, target }), { status: 'rejected', reason: 'not_visible' });
  for (const input of [{ op: 'merge', target: mine, value: 'x' }, { op: 'confirm', targets: [mine] }, { op: 'confirm', target: mine, extra: 1 }]) assert.throws(() => refused(input), { code: 'VALIDATION_ERROR' }, JSON.stringify(input));
  assert.deepEqual(refused({ op: 'update', target: mine }), { status: 'rejected', reason: 'invalid_op' });
  assert.deepEqual(refused({ op: 'update', target: mine, value: 'x', aliases: ['x'.repeat(13)] }), { status: 'rejected', reason: 'invalid_op' });
  // Paused: nothing changes.
  a.setWorldPaused({ paused: true });
  assert.deepEqual(refused({ op: 'confirm', target: mine }), { status: 'rejected', reason: 'world_paused' });
  a.setWorldPaused({ paused: false });
  assert.equal(JSON.parse(a.store.db.prepare('SELECT body FROM memory_items WHERE id=?').get(mine).body).value, 'MOCK-煤球');
});

test('the route: a conversation channel\'s credential only, through the client\'s closed shape', async t => {
  const { a, say, tell } = fixture(t);
  const mine = tell(A, 'fact.report', { key: '猫的名字', value: 'MOCK-煤球', quote: '我家猫叫MOCK-煤球' });
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.platform() === 'darwin' ? '/tmp' : os.tmpdir(), 'fish-ur-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const token = randomBytes(32).toString('base64url'), tokenFile = path.join(root, 'token'), socketPath = path.join(root, 'a.sock');
  fs.writeFileSync(tokenFile, token + '\n', { mode: 0o600 });
  const server = createAuthorityServer({ authority: a, socketPath, credentials: [{ hash: createHash('sha256').update(token).digest('hex'), role: 'capability', capabilityId: 'qq' }] });
  await server.start(); t.after(() => server.close());
  const client = new AuthorityClient({ socketPath, tokenFile, timeoutMs: 5000, maxResponseBytes: 65536 });
  assert.deepEqual(await client.memoryMaintain({ streamId: stream(A), op: 'confirm', target: mine, observationId: say(A, '对') }), { status: 'accepted', id: mine });
  await assert.rejects(client.memoryMaintain({ streamId: stream(A), op: 'confirm', targets: [mine], observationId: 'x' }), { code: 'INVALID_REQUEST' });
  await assert.rejects(client.memoryMaintain({ streamId: stream(A), op: 'confirm', target: mine, observationId: 'x', personId: 'p' }), { code: 'INVALID_REQUEST' });
});
