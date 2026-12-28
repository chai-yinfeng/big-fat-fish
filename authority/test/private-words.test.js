// What a person tells her of their health, their money or a number is kept as theirs, and stays theirs: every way it can
// be remembered, who may read it back, and what holds at each place where a text leaves that person's private range
// (policies.js). Isolation is by origin and `visibility()`; the words are looked at on the way out only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Authority, DEFAULT_ENTITY_ID } from '../src/engine.js';
import { SELF_PERSON } from '../src/identity.js';
import { opaquePerson } from '../src/context.js';

// Visibly fake accounts, a published test card number and a made-up password.
const SELF = '999900000001', OWNER = '999900000002', A = '999900000011', B = '999900000012', C = '999900000013', OWN = 'qq:self', GROUP = `qq:${SELF}:group:999900009001`;
const stream = uid => `qq:${SELF}:private:${uid}`, actor = uid => `qq:${SELF}:user:${uid}`, person = uid => `person:qq:${uid}`;
const HOUR = 3600000, DAY = 24 * HOUR, DAY0 = 1_800_000_000_000 - 16 * HOUR, at = (day, hour = 12) => DAY0 + day * DAY + hour * HOUR;
const CARD = '4111 1111 1111 1111', SAID = ['抑郁', '诊断', '银行卡', CARD, 'hunter2'], ALL = `MOCK 医生诊断是抑郁，银行卡 ${CARD}，密码是 hunter2`;
const HELD = /抑郁|诊断|银行卡|4111|hunter2/;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-private-'));
  const clock = { now: at(0, 12) };
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now, random: () => 0.5 });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  a.bindActor({ capabilityId: 'qq', externalActorId: actor(OWNER), personId: 'person:owner' });
  a.bindStream({ capabilityId: 'qq', streamId: stream(OWNER), personId: 'person:owner', audience: 'private' });
  for (const uid of [A, B, C]) a.admitPerson('qq', { uid, actorId: actor(uid), streamId: stream(uid) });
  a.enableGroup({ capabilityId: 'qq', streamId: GROUP });
  a.initiationSettings({ wake: { enabled: true, ownCount: 0, sleepAt: '18:00', wakeAt: '20:00' }, reach: { enabled: true, people: { [opaquePerson(person(A))]: true } } });
  let seq = 0;
  const say = (uid, text, she = false) => a.observe('qq', { eventId: `e-${++seq}`, streamId: stream(uid), actorId: she ? 'qq:model' : actor(uid), role: she ? 'assistant' : 'user', text, at: clock.now }).observationId;
  const propose = (observationId, type, payload) => { const proposalId = `p-${++seq}`; a.submit('qq', { proposalId, observationId, type, payload }); a.processPending(); return a.getReceipt('qq', proposalId); };
  /** One exchange, out of the window and handed out; `answer(task)` is what the model says of it. */
  const batch = (uid, text, answer) => {
    const line = say(uid, text); say(uid, 'MOCK-REPLY 嗯', true); clock.now += 1000;
    a.context('qq', { streamId: stream(uid), query: 'MOCK', windowFromAt: clock.now });
    const { task } = a.consolidationNext(DEFAULT_ENTITY_ID);
    const result = a.consolidationCommit(DEFAULT_ENTITY_ID, { taskId: task.taskId, outcome: 'ok', facts: [], ...answer(task) });
    a.processPending();
    return { line, task, result };
  };
  /** Everything a conversation can get out of memory: what is put before her, and what her tools find. */
  const reads = streamId => {
    const query = '抑郁 诊断 银行卡 4111 hunter2 MOCK', context = a.context('qq', { streamId, query, profile: true, selfDoc: true, windowFromAt: clock.now, budgetChars: 16000 });
    return JSON.stringify([context, a.memorySearch('qq', { streamId, query, limit: 8, windowFromAt: clock.now }), a.memoryRecall('qq', { streamId, fromAt: 0, toAt: Number.MAX_SAFE_INTEGER, windowFromAt: clock.now })]);
  };
  const nobodyElse = () => { for (const other of [stream(B), stream(C), GROUP]) assert.doesNotMatch(reads(other), HELD, other); };
  const audit = () => a.store.db.prepare('SELECT body FROM audit').all().map(row => row.body).join('\n');
  /** A and B are friends (both rows, as relations.js writes them). */
  const relate = () => {
    const insert = (collection, row) => { a.store.transaction(() => a.store.insertMemory(DEFAULT_ENTITY_ID, collection, { visibility: 'private', at: clock.now, revision: a.store.nextRevision(), ...row }, a.worldStatus().worldNow, { importance: 0.5 })); return row.id; };
    const names = Object.fromEntries([A, B].map(uid => [uid, insert('facts', { id: `name-${uid}`, kind: 'fact', personId: person(uid), key: '称呼', value: `MOCK-${uid.slice(-2)}` })])), pairId = randomUUID();
    for (const [self, other, side] of [[A, B, 'a'], [B, A, 'b']]) insert('relations', { id: randomUUID(), kind: 'relation', personId: person(self), otherId: person(other), pairId, side, call: 'MOCK', nameId: names[other], is: '朋友', as: '朋友', sources: Object.values(names), by: 'relations' });
  };
  return { a, clock, say, propose, batch, reads, nobodyElse, audit, relate };
}

test('told in the chat: a fact, an experience, a note, an intent and a timed one are kept and read back there, and nowhere else', t => {
  const { a, say, propose, reads, nobodyElse, audit } = fixture(t), line = say(A, ALL);
  for (const [type, payload] of [['fact.report', { key: '银行卡', value: CARD, quote: ALL, aliases: ['抑郁'] }], ['experience.remember', { summary: `MOCK 经历 ${ALL}`, quote: ALL }], ['self.note', { text: `MOCK 自述 ${ALL}`, quote: ALL, kind: 'outer' }],
    ['intent.note', { text: `MOCK 打算 ${ALL}`, quote: ALL }], ['intent.note', { text: `MOCK 定时 ${ALL}`, quote: ALL, at: '2027-01-17T12:00+08:00' }]])
    assert.equal(propose(line, type, payload).status, 'accepted', type);
  const mine = reads(stream(A));
  for (const words of [...SAID, 'MOCK 经历', 'MOCK 自述', 'MOCK 打算', 'MOCK 定时']) assert.ok(mine.includes(words), words);
  nobodyElse();
  assert.doesNotMatch(audit(), HELD);
  const fact = a.listMemory({ limit: 100 }).items.find(item => item.type === 'facts');
  assert.throws(() => a.markMemoryPublic({ entityId: DEFAULT_ENTITY_ID, id: fact.id }), { code: 'FORBIDDEN' });
  // Made public it would be read by everyone: a word, a bare number or a code is enough to refuse it.
  for (const [value, open] of [['MOCK 抑郁', false], [CARD, false], ['验证码是 1234', false], ['MOCK 喜欢爬山', true]]) {
    propose(say(A, 'MOCK 又一句'), 'fact.report', { key: 'MOCK-' + value, value, quote: 'MOCK 又一句' });
    const id = a.listMemory({ limit: 100 }).items.find(item => item.value === value && item.key === 'MOCK-' + value).id, publish = () => a.markMemoryPublic({ entityId: DEFAULT_ENTITY_ID, id });
    if (open) assert.equal(publish().visibility, 'public'); else assert.throws(publish, { code: 'FORBIDDEN' }, value);
  }
});

test('consolidated, in the diaries and in her wake-up: all of it from that person\'s chat, none of it in another person\'s; a forget of the line takes it all', t => {
  const { a, clock, batch, reads, nobodyElse, audit } = fixture(t);
  for (const uid of [A, B]) a.setOpenDiaryListed({ personId: person(uid), listed: true });
  batch(A, 'MOCK 我养猫', () => ({ digest: { summary: 'MOCK-摘要 养猫' }, facts: [{ key: '猫', value: 'MOCK-煤球', quote: 'MOCK 我养猫', ref: 'o1' }] }));
  const { line, task, result } = batch(A, ALL, () => ({
    digest: { summary: `MOCK-摘要 ${ALL}`, feeling: 'MOCK 知道他抑郁有点难过', aliases: ['诊断'] }, facts: [{ key: '诊断', value: 'MOCK 抑郁', quote: ALL, ref: 'o1', aliases: ['银行卡'] }],
    intents: [{ text: 'MOCK 问问诊断', quote: ALL, ref: 'o1' }], ops: [{ op: 'update', id: 'f1', value: `MOCK-煤球 ${CARD}`, ref: 'o1' }], portrait: [{ op: 'add', text: 'MOCK-画像 正在治疗抑郁', from: ['d'] }],
  }));
  assert.equal(task.observations[0].text, ALL, 'handed over as it was said');
  assert.deepEqual([Boolean(result.digestId), result.digestRejected, result.dropped, result.ops.update, result.portrait.written], [true, undefined, [], 1, 'written']);
  const mine = reads(stream(A));
  for (const words of [...SAID, 'MOCK-画像 正在治疗抑郁', 'MOCK-摘要', 'MOCK 问问诊断']) assert.ok(mine.includes(words), words);
  nobodyElse();
  const other = batch(B, 'MOCK 我在学琴', () => ({ digest: { summary: 'MOCK-摘要乙 学琴' }, portrait: [{ op: 'add', text: 'MOCK-画像 在学琴', from: ['d'] }] }));
  assert.equal(other.result.portrait.written, 'written');
  assert.doesNotMatch(JSON.stringify(batch(B, 'MOCK 又练了琴', () => ({ digest: { summary: 'MOCK-摘要乙 又练琴' } })).task), HELD, 'what B\'s portrait is made from');
  // Her own wake-up holds the card of the person; a mood, a note and a timer of hers may be about it.
  clock.now += 3 * HOUR; a.initiativeWake();
  const { initiation } = a.initiationNext('qq', {});
  assert.match(initiation.briefing, /医生诊断是抑郁/);
  assert.deepEqual(a.selfRecord('qq', { streamId: OWN, mood: 'MOCK 惦记抑郁的事', note: `MOCK 随笔 ${CARD}`, timer: { text: 'MOCK 想想诊断', at: '2027-01-17T12:00+08:00' }, reach: [{ label: opaquePerson(person(A)), reason: 'MOCK 问问诊断怎么样' }] }), { mood: 'accepted', note: 'accepted', timer: 'accepted', timerNextAt: Date.parse('2027-01-17T12:00+08:00'), reach: ['accepted'] });
  a.initiationAck('qq', { id: initiation.id, outcome: 'done' });
  nobodyElse();
  // The diaries of the day.
  clock.now = at(1, 5);
  const diary = kind => { const { task } = a.diaryNext(DEFAULT_ENTITY_ID); return [task, a.diaryCommit(DEFAULT_ENTITY_ID, { taskId: task.taskId, outcome: 'ok', [kind]: { text: `MOCK-日记 ${HELD.test(JSON.stringify(task)) ? ALL : '学琴'}` }, usedIds: task.digests.map(row => row.ref) })]; };
  const [own, written] = diary('private');
  assert.match(JSON.stringify(own), HELD); assert.ok(written.privateId);
  const open = [diary('open'), diary('open')], ofA = open.find(([task]) => JSON.stringify(task).includes('煤球') || HELD.test(JSON.stringify(task))), ofB = open.find(entry => entry !== ofA);
  assert.match(JSON.stringify(ofA[0]), HELD); assert.ok(ofA[1].openId);
  assert.match(JSON.stringify(ofB[0]), /学琴/); assert.doesNotMatch(JSON.stringify(ofB[0]), HELD); assert.ok(ofB[1].openId);
  nobodyElse();
  assert.doesNotMatch(audit(), HELD);
  // Forgotten: every item that rests on the line goes with it.
  a.setWorldPaused({ paused: true });
  const preview = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [line] });
  a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: [line], expectedMemoryEpoch: preview.memoryEpoch });
  assert.doesNotMatch(JSON.stringify([a.store.db.prepare('SELECT body FROM memory_items').all(), a.store.db.prepare('SELECT body FROM diaries').all(), a.store.db.prepare('SELECT body FROM observations').all()]), HELD);
  assert.equal(a.store.db.prepare("SELECT COUNT(*) AS n FROM memory_tokens WHERE token IN ('抑郁','诊断','银行','hunter2')").get().n, 0);
});

test('the reflection: a wonder about it is kept for that person alone; `share` holds only for one with nothing private in it, and the rest is a count', t => {
  const { a, clock, batch, relate, audit } = fixture(t); relate();
  batch(A, ALL, () => ({ digest: { summary: `MOCK-摘要 ${ALL}` } })); clock.now = at(1, 5);
  const commit = (task, answer) => a.reflectionCommit(DEFAULT_ENTITY_ID, { taskId: task.taskId, outcome: 'ok', ...answer });
  // SENSITIVE, a real number, a password with its value, and each category of what a search may not carry.
  const kept = ['MOCK-好奇 抑郁是什么感觉', `MOCK-好奇 ${CARD}`, 'MOCK-好奇 支付码是 甲乙', 'MOCK-好奇 失眠', 'MOCK-好奇 房租', 'MOCK-好奇 分手', 'MOCK-好奇 邮箱'], plain = ['MOCK-好奇 潮汐', 'MOCK-好奇 说：灯塔'], share = [...kept, ...plain];
  let unshared = 0;
  for (let index = 0; index < share.length; index += 2) {
    if (index) { a.reflectionTrigger({ entityId: DEFAULT_ENTITY_ID }); clock.now += HOUR; batch(A, 'MOCK 再聊聊', () => ({ digest: { summary: `MOCK-摘要 ${index}` } })); a.reflectionTrigger({ entityId: DEFAULT_ENTITY_ID }); }
    let task; for (; (task = a.reflectionNext(DEFAULT_ENTITY_ID).task) && !task.digests?.length;) commit(task, {});
    const pair = share.slice(index, index + 2), result = commit(task, { add: pair.map(text => ({ kind: 'wonder', text, from: ['d1'], share: true })) });
    const left = pair.filter(text => kept.includes(text)).length; unshared += left;
    assert.deepEqual([result.added, result.rejected, result.unshared], [pair.length, {}, left || undefined], pair.join());
  }
  assert.equal(unshared, kept.length);
  const rows = a.store.db.prepare("SELECT id,body FROM memory_items WHERE person_id=? AND kind='wonder'").all(SELF_PERSON).map(row => ({ id: row.id, ...JSON.parse(row.body) }));
  assert.deepEqual(rows.filter(row => row.share).map(row => row.text).sort(), [...plain].sort());
  const seen = (uid, text) => a.context('qq', { streamId: stream(uid), query: text.replace('MOCK-好奇 ', ''), budgetChars: 16000 }).memoryIds.includes(rows.find(row => row.text === text).id);
  for (const text of share) assert.deepEqual([seen(A, text), seen(B, text), seen(C, text)], [true, plain.includes(text), false], text);
  assert.doesNotMatch(audit(), /MOCK-好奇|抑郁|4111/);
});
