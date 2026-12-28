// Timed tasks (intents.js TIMED; initiations.js kind `timed` and her own timers `own.timers`): acceptance scenarios
// A-J on Authority's side. The bridges' fixed line is tested with each bridge (capabilities/qq, capabilities/wechat).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Authority, DEFAULT_ENTITY_ID } from '../src/engine.js';
import { opaquePerson } from '../src/context.js';
import { TIMED, atText, dueOccurrence, nextOccurrence, parseAt } from '../src/intents.js';
import { SECRET, SENSITIVE } from '../src/policies.js';

// Visibly fake accounts: 12 digits starting with 9999.
const SELF = '999900000001', OWNER = '999900000002', A = '999900000011', B = '999900000012';
const admit = uid => ({ uid, actorId: `qq:${SELF}:user:${uid}`, streamId: `qq:${SELF}:private:${uid}` });
const MINUTE = 60000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const stream = uid => `qq:${SELF}:private:${uid}`, person = uid => `person:qq:${uid}`, label = uid => opaquePerson(uid === OWNER ? 'person:owner' : person(uid));
const OWN = 'qq:self';
/** Beijing wall clock on 2027-01-15 + `day`. */
const beijing = (day, hour, minute = 0) => Date.UTC(2027, 0, 15 + day, hour - 8, minute);
const at = (day, hour, minute = 0) => atText(beijing(day, hour, minute));

function fixture(t, root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-timed-'))) {
  const clock = { now: beijing(0, 16) };
  // A fixed random source: every night is 01:00-07:00 exactly.
  const open = () => new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now, random: () => 0.5 });
  const f = { a: open(), clock, root };
  t.after(() => { f.a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  f.a.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  f.a.bindActor({ capabilityId: 'qq', externalActorId: `qq:${SELF}:user:${OWNER}`, personId: 'person:owner' });
  f.a.bindStream({ capabilityId: 'qq', streamId: stream(OWNER), personId: 'person:owner', audience: 'private' });
  f.a.admitPerson('qq', admit(A)); f.a.admitPerson('qq', admit(B));
  let seq = 0;
  f.restart = () => { f.a.close(); f.a = open(); };
  f.say = (uid, text, { she = false } = {}) => f.a.observe('qq', { eventId: `e-${++seq}`, streamId: stream(uid), actorId: she ? 'qq:model' : `qq:${SELF}:user:${uid}`, role: she ? 'assistant' : 'user', text, at: clock.now }).observationId;
  /** `remember` of a new timed intent: the receipt after review. */
  f.intend = (observationId, payload) => {
    const proposalId = `p-${++seq}`;
    f.a.submit('qq', { proposalId, observationId, type: 'intent.note', payload });
    f.a.processPending();
    return f.a.getReceipt('qq', proposalId);
  };
  /** A says `words` and asks for `payload` (text, at, repeat?, night?): the intent's ID, or the receipt when refused. */
  f.ask = (uid, words, payload) => {
    const receipt = f.intend(f.say(uid, words), { quote: words, ...payload });
    return receipt.status === 'accepted' ? f.intentOf(payload.text).id : receipt;
  };
  f.intentOf = text => { const row = f.a.store.db.prepare("SELECT id,body FROM memory_items WHERE kind='intent' AND json_extract(body,'$.text')=?").get(text); return row ? { id: row.id, ...JSON.parse(row.body) } : null; };
  f.maintain = (uid, words, input) => f.a.memoryMaintain('qq', { streamId: stream(uid), observationId: f.say(uid, words), ...input });
  f.next = () => f.a.initiationNext('qq', { merge: true });
  f.ack = (id, outcome) => f.a.initiationAck('qq', { id, outcome });
  f.items = () => JSON.parse(f.a.store.db.prepare("SELECT value FROM metadata WHERE key='initiations'").get()?.value ?? '{"items":[]}').items;
  f.timed = () => f.items().filter(item => item.kind === 'timed');
  f.own = () => JSON.parse(f.a.store.db.prepare("SELECT value FROM metadata WHERE key='initiative'").get()?.value ?? '{}');
  return f;
}

test('time helpers: a Beijing time to the minute, the next occurrence and the latest one due', () => {
  assert.equal(parseAt('2027-01-15T20:00+08:00'), beijing(0, 20));
  assert.equal(parseAt('2027-01-15T20:00:00+08:00'), beijing(0, 20));
  for (const bad of ['2027-01-15T20:00', '2027-01-15T20:00Z', '2027-01-15T24:00+08:00', '2027-01-15 20:00+08:00', '2027-01-15T20:00+09:00', 1800000000000]) assert.ok(Number.isNaN(parseAt(bad)), String(bad));
  assert.equal(atText(beijing(0, 20, 5)), '2027-01-15T20:05+08:00');
  assert.equal(nextOccurrence(beijing(0, 20), 'once', beijing(0, 20)), null);
  assert.equal(nextOccurrence(beijing(0, 20), 'daily', beijing(2, 21)), beijing(3, 20));
  assert.equal(nextOccurrence(beijing(0, 20), 'weekly', beijing(0, 20)), beijing(7, 20));
  assert.equal(dueOccurrence(beijing(0, 20), 'daily', beijing(0, 20), beijing(2, 21)), beijing(2, 20));
});

test('A: set, it fires at its time in that person\'s private chat, goes out, and a once task is settled', t => {
  const f = fixture(t);
  const id = f.ask(A, 'MOCK 晚上八点提醒我收衣服', { text: 'MOCK 提醒收衣服', at: at(0, 20) });
  const stored = f.intentOf('MOCK 提醒收衣服');
  assert.deepEqual([stored.timedAt, stored.repeat, stored.nextAt, stored.dueDate, stored.state], [at(0, 20), 'once', beijing(0, 20), '2027-01-15', 'open']);
  // Not before its time.
  f.clock.now = beijing(0, 19, 59);
  assert.deepEqual(f.next(), { initiation: null, reason: 'idle' });
  f.clock.now = beijing(0, 20);
  const { initiation } = f.next();
  assert.deepEqual([initiation.kind, initiation.streamId, initiation.mustSpeak, initiation.remind], ['timed', stream(A), true, 'MOCK 提醒收衣服']);
  assert.match(initiation.event, /这是你答应在这个时间（.*20:00）做的事："MOCK 提醒收衣服"/);
  assert.doesNotMatch(JSON.stringify(initiation), /person:/);
  // Out: nothing more of it, not even a second request at the next poll.
  assert.equal(f.next().reason, 'busy');
  f.ack(initiation.id, 'sent');
  assert.equal(f.intentOf('MOCK 提醒收衣服').state, 'done');
  f.clock.now += HOUR;
  assert.deepEqual(f.next(), { initiation: null, reason: 'idle' });
  assert.deepEqual(f.timed().map(item => [item.intentId, item.outcome]), [[id, 'sent']]);
  // The page: A's task, settled, no text.
  const view = f.a.initiativeView().timed;
  assert.deepEqual(view.people.map(row => [row.person, row.items.map(item => [item.at, item.repeat, item.state, item.nextAt])]), [[label(A), [[at(0, 20), 'once', 'done', null]]]]);
  assert.doesNotMatch(JSON.stringify(view), /MOCK/);
});

test('B: what the bridge reports: `reminded` (its fixed line went out) settles a once task and is refused for anything else; a failure leaves it open', t => {
  const f = fixture(t);
  f.ask(A, 'MOCK 八点提醒我', { text: 'MOCK 提醒一', at: at(0, 20) });
  f.ask(B, 'MOCK 八点提醒我', { text: 'MOCK 提醒二', at: at(0, 20) });
  f.clock.now = beijing(0, 20);
  const one = f.next().initiation;
  f.ack(one.id, 'reminded');
  assert.equal(f.intentOf('MOCK 提醒一').state, 'done');
  const two = f.next().initiation;
  f.ack(two.id, 'failed');
  assert.equal(f.intentOf('MOCK 提醒二').state, 'open');
  // Not a timed turn: `reminded` is refused.
  f.a.initiationSettings({ wake: { enabled: true } });
  f.a.initiativeWake();
  const wake = f.next().initiation;
  assert.throws(() => f.ack(wake.id, 'reminded'), { code: 'VALIDATION_ERROR' });
});

test('C: a daily task fires on two days and is still open; cancelled by the person (settle), it stops; retimed, it moves', t => {
  const f = fixture(t);
  const id = f.ask(A, 'MOCK 每天晚上九点提醒我吃药', { text: 'MOCK 提醒吃药', at: at(0, 21), repeat: 'daily' });
  for (const day of [0, 1]) {
    f.clock.now = beijing(day, 21, 1);
    const { initiation } = f.next();
    assert.equal(initiation.kind, 'timed');
    assert.match(initiation.event, /每天这个时候/);
    f.ack(initiation.id, 'sent');
    const body = f.intentOf('MOCK 提醒吃药');
    assert.deepEqual([body.state, body.nextAt, body.dueDate], ['open', beijing(day + 1, 21), `2027-01-${16 + day}`]);
  }
  // Retimed to 22:00 from the day after: the result says the next time.
  assert.deepEqual(f.maintain(A, 'MOCK 以后改成十点吧', { op: 'update', target: id, at: at(2, 22) }), { status: 'accepted', id, nextAt: beijing(2, 22) });
  assert.deepEqual([f.intentOf('MOCK 提醒吃药').timedAt, f.intentOf('MOCK 提醒吃药').repeat], [at(2, 22), 'daily']);
  f.clock.now = beijing(2, 21, 30);
  assert.equal(f.next().initiation, null);
  // Cancelled: nothing more.
  assert.deepEqual(f.maintain(A, 'MOCK 不用提醒了', { op: 'settle', target: id }), { status: 'accepted', id });
  assert.equal(f.intentOf('MOCK 提醒吃药').state, 'done');
  f.clock.now = beijing(2, 22, 1);
  assert.deepEqual(f.next(), { initiation: null, reason: 'idle' });
  // Only this person's own words in this chat cancel it.
  const other = f.ask(A, 'MOCK 每周提醒我交房租', { text: 'MOCK 提醒房租', at: at(3, 10), repeat: 'weekly' });
  assert.deepEqual(f.a.memoryMaintain('qq', { streamId: stream(A), observationId: f.say(A, 'MOCK 好的', { she: true }), op: 'settle', target: other }).status, 'rejected');
  assert.deepEqual(f.maintain(B, 'MOCK 取消', { op: 'settle', target: other }), { status: 'rejected', reason: 'not_visible' });
  // A time already past, and a repeat without a time, are refused with a reason.
  assert.deepEqual(f.maintain(A, 'MOCK 改到昨天', { op: 'update', target: other, at: at(1, 10) }), { status: 'rejected', reason: 'timed_at_passed' });
  assert.equal(f.ask(A, 'MOCK 提醒我', { text: 'MOCK 过去的时间', at: at(0, 10) }).reason, 'timed_at_passed');
  assert.throws(() => f.ask(A, 'MOCK 提醒我', { text: 'MOCK 只有重复', repeat: 'daily' }), { code: 'VALIDATION_ERROR' });
});

test('D: a time in her night needs her choice; `stay` keeps her up until it went out; `rise` goes out while she sleeps, and she sleeps on with no morning turn', t => {
  const f = fixture(t);
  // 03:00 is in her night (01:00-07:00): refused without `night`.
  assert.equal(f.ask(A, 'MOCK 三点叫我', { text: 'MOCK 三点叫醒', at: at(1, 3) }).reason, 'timed_at_night');
  // Within the half hour her night may move, too; 23:00 is not.
  assert.equal(f.ask(A, 'MOCK 半夜提醒', { text: 'MOCK 零点四十', at: at(1, 0, 40) }).reason, 'timed_at_night');
  assert.equal(typeof f.ask(A, 'MOCK 十一点提醒', { text: 'MOCK 十一点', at: at(0, 23) }), 'string');
  f.ask(A, 'MOCK 三点叫我', { text: 'MOCK 三点叫醒', at: at(1, 3), night: 'stay' });
  // 23:00 goes out; after that, at 01:40 nobody chats, but she is still up: the 03:00 one waits.
  f.clock.now = beijing(0, 23); f.ack(f.next().initiation.id, 'sent');
  f.clock.now = beijing(1, 1, 40);
  assert.equal(f.a.sleepState('qq').asleep, false);
  assert.equal(f.a.initiativeView().sleep.night.postponed, true);
  f.clock.now = beijing(1, 3);
  const stay = f.next().initiation;
  assert.equal(stay.kind, 'timed');
  f.ack(stay.id, 'sent');
  // Gone out: she falls asleep as usual.
  f.clock.now = beijing(1, 3, 1);
  assert.equal(f.a.sleepState('qq').asleep, true);
  f.clock.now = beijing(1, 7);
  assert.equal(f.a.sleepState('qq').asleep, false);

  // `rise`: asleep at 03:00 the next night; it goes out all the same, and she is still asleep after.
  f.ask(B, 'MOCK 明天三点叫我', { text: 'MOCK 三点起床', at: at(2, 3), night: 'rise' });
  f.clock.now = beijing(2, 1, 40);
  assert.equal(f.a.sleepState('qq').asleep, true);
  f.clock.now = beijing(2, 3);
  const rise = f.next().initiation;
  assert.deepEqual([rise.kind, rise.streamId, rise.mustSpeak], ['timed', stream(B), true]);
  f.say(B, 'MOCK 好的', { she: true });
  f.ack(rise.id, 'sent');
  assert.equal(f.a.sleepState('qq').asleep, true);
  f.clock.now = beijing(2, 7);
  assert.equal(f.a.sleepState('qq').asleep, false);
  // Nobody wrote in the night: no morning turn.
  assert.deepEqual(f.items().filter(item => item.kind === 'morning'), []);
});

test('D: kept up by a `stay` task past her time to wake, that night counts as not slept', t => {
  const f = fixture(t);
  f.ask(A, 'MOCK 六点五十提醒我', { text: 'MOCK 六点五十', at: at(1, 6, 50), night: 'stay' });
  f.clock.now = beijing(1, 2);
  assert.equal(f.a.sleepState('qq').asleep, false);
  f.clock.now = beijing(1, 6, 50); f.ack(f.next().initiation.id, 'sent');
  f.clock.now = beijing(1, 7, 5);
  f.next();
  const log = JSON.parse(f.a.store.db.prepare("SELECT value FROM metadata WHERE key='initiative.log'").get()?.value ?? '[]');
  assert.deepEqual(log.filter(entry => entry.type === 'sleep').map(entry => [entry.fellAt, entry.ended]), [[null, 'chatting']]);
});

test('E: a bridge down for two hours: it goes out late and says so (she may decline); down for eight: dropped as late, the intent stays open', t => {
  const f = fixture(t);
  f.ask(A, 'MOCK 八点提醒我', { text: 'MOCK 晚两小时', at: at(0, 20) });
  f.ask(B, 'MOCK 八点提醒我', { text: 'MOCK 晚八小时', at: at(0, 20, 30) });
  f.clock.now = beijing(0, 22);
  const late = f.next().initiation;
  assert.equal(late.mustSpeak, undefined);
  assert.match(late.event, /已经晚了 2 小时/);
  f.ack(late.id, 'declined');
  assert.equal(f.intentOf('MOCK 晚两小时').state, 'done');
  // B's: handed out at 04:31, more than six hours late.
  f.clock.now = beijing(1, 4, 31);
  assert.equal(f.next().initiation, null);
  const dropped = f.timed().find(item => item.intentId === f.intentOf('MOCK 晚八小时').id);
  assert.equal(dropped.outcome, 'dropped:late');
  assert.equal(f.intentOf('MOCK 晚八小时').state, 'open');
  assert.equal(f.intentOf('MOCK 晚八小时').nextAt, null);
  assert.equal(TIMED.lateMs, 6 * HOUR);
});

test('F: a turn without a report is closed as unknown and never sent again; a restart neither makes a second request nor repeats one', t => {
  const f = fixture(t);
  f.ask(A, 'MOCK 八点提醒我', { text: 'MOCK 未知', at: at(0, 20) });
  f.ask(B, 'MOCK 每天八点提醒我', { text: 'MOCK 重启', at: at(0, 20), repeat: 'daily' });
  f.clock.now = beijing(0, 20);
  const first = f.next().initiation;
  // A restart while it is out: the same request, no other.
  f.restart();
  assert.equal(f.next().reason, 'busy');
  assert.equal(f.timed().length, 2);
  // No report in time: unknown, settled, not handed out again.
  f.clock.now = beijing(0, 20, 30);
  const second = f.next().initiation;
  assert.notEqual(second.id, first.id);
  assert.equal(f.timed().find(item => item.id === first.id).outcome, 'unknown');
  assert.equal(f.intentOf(first.remind).state, 'done');
  f.ack(second.id, 'sent');
  f.restart();
  f.clock.now = beijing(0, 23);
  assert.deepEqual(f.next(), { initiation: null, reason: 'idle' });
  // The request ID is the intent's and the time's: the same occurrence never makes a second one.
  assert.deepEqual(f.timed().map(item => item.id).filter((id, index, all) => all.indexOf(id) !== index), []);
  assert.ok(f.timed().every(item => /^t-[0-9a-f]{40}$/.test(item.id)));
});

test('G: the words it was set from forgotten, the task is gone; a request already waiting is dropped', t => {
  const f = fixture(t);
  const words = f.say(A, 'MOCK 八点提醒我取快递');
  assert.equal(f.intend(words, { text: 'MOCK 取快递', quote: 'MOCK 八点提醒我取快递', at: at(0, 20) }).status, 'accepted');
  const preview = f.a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [words] });
  f.a.setWorldPaused({ paused: true });
  f.a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: [words], expectedMemoryEpoch: preview.memoryEpoch });
  for (const job of f.a.cleanupPending()) f.a.cleanupComplete({ id: job.id, memoryEpoch: job.memoryEpoch, report: { sdkPurged: true, localSourcesPurged: true, platform: 'outside-control' } });
  f.a.setWorldPaused({ paused: false });
  assert.equal(f.intentOf('MOCK 取快递'), null);
  f.clock.now = beijing(0, 20);
  assert.deepEqual(f.next(), { initiation: null, reason: 'idle' });
  assert.deepEqual(f.timed(), []);
  assert.deepEqual(f.a.initiativeView().timed.people, []);
});

test('H: every person\'s switch is on unless set off; neither a switch set off nor a boundary holds back a timed task the person asked for', t => {
  const f = fixture(t);
  assert.deepEqual(f.a.initiativeView().reach.people.map(row => [row.person, row.enabled]).sort(), [[label(OWNER), true], [label(A), true], [label(B), true]].sort());
  f.a.initiationSettings({ reach: { people: { [label(A)]: false } } });
  assert.equal(f.a.initiativeView().reach.people.find(row => row.person === label(A)).enabled, false);
  const boundary = f.say(B, 'MOCK 最近别主动找我');
  f.a.submit('qq', { proposalId: 'p-boundary', observationId: boundary, type: 'appraisal.record', payload: { kind: 'boundary', quote: 'MOCK 最近别主动找我' } }); f.a.processPending();
  assert.equal(f.a.getReceipt('qq', 'p-boundary').status, 'accepted');
  f.ask(A, 'MOCK 八点提醒我', { text: 'MOCK 开关关了', at: at(0, 20) });
  f.ask(B, 'MOCK 八点提醒我', { text: 'MOCK 有边界', at: at(0, 20) });
  f.clock.now = beijing(0, 20);
  const sent = [];
  for (let n = 0; n < 2; n++) { const { initiation } = f.next(); sent.push(initiation.streamId); f.ack(initiation.id, 'sent'); }
  assert.deepEqual(sent.sort(), [stream(A), stream(B)].sort());
  // Nor do timed tasks count among a person's five open intents.
  for (let n = 0; n < 5; n++) assert.equal(f.intend(f.say(A, `MOCK 打算 ${n}`), { text: `MOCK 打算 ${n}`, quote: `MOCK 打算 ${n}` }).status, 'accepted');
  assert.equal(typeof f.ask(A, 'MOCK 明天提醒我', { text: 'MOCK 第六个也行', at: at(1, 12) }), 'string');
});

test('I: a timed task may name a document or a visit; a real number, key or password is refused', t => {
  const f = fixture(t);
  assert.equal(typeof f.ask(A, 'MOCK 提醒我下周三带身份证', { text: '提醒我下周三带身份证', at: at(5, 9) }), 'string');
  assert.equal(typeof f.ask(A, 'MOCK 周四去医院复查诊断结果，记得提醒我', { text: '周四医院复查诊断结果', at: at(6, 9) }), 'string');
  assert.equal(typeof f.ask(A, 'MOCK 提醒我还银行卡', { text: '提醒我还银行卡', at: at(6, 10) }), 'string');
  assert.equal(f.ask(A, 'MOCK 身份证号是 11010519491231002X 记得带', { text: '带身份证 11010519491231002X', at: at(5, 10) }).reason, 'sensitive_retention_denied');
  assert.equal(f.ask(A, 'MOCK 提醒我改密码', { text: '提醒我 密码是 hunter2', at: at(5, 11) }).reason, 'sensitive_retention_denied');
  // Its words cited from a message holding a number are refused too.
  assert.equal(f.intend(f.say(A, 'MOCK 卡号 4111 1111 1111 1111 明天还'), { text: '提醒我还卡', quote: 'MOCK 明天还', at: at(1, 10) }).reason, 'sensitive_source');
  // Without a time, nothing changed: the whole lexicon holds.
  assert.equal(f.intend(f.say(A, 'MOCK 下周三带身份证'), { text: '下周三带身份证', quote: 'MOCK 下周三带身份证' }).reason, 'sensitive_retention_denied');
  // The two guards side by side.
  const rows = [['提醒我下周三带身份证', false, true], ['带上身份证 11010519491231002X', true, true], ['银行卡 4111 1111 1111 1111', true, true], ['密码是 hunter2', true, true], ['给 13800138000 回电话，订单 202612281234567', false, false], ['2027-01-20T20:00+08:00 诊断复查', false, true]];
  assert.deepEqual(rows.map(([text]) => [text, SECRET.test(text), SENSITIVE.test(text)]), rows);
});

test('J: her own timer, set in a wake-up, goes off as a private wake-up of its own with the thing in its briefing; nobody sees it; the owner can remove one', t => {
  const f = fixture(t);
  f.a.initiationSettings({ wake: { enabled: true, ownCount: 0 } });
  f.a.initiativeWake();
  const wake = f.next().initiation;
  assert.equal(wake.kind, 'wake');
  const self = timer => f.a.selfRecord('qq', { streamId: OWN, timer });
  // A time in her night needs her choice; a time past is refused; text is checked as a note is.
  assert.deepEqual(self({ text: 'MOCK 半夜看星星', at: at(1, 3) }).timer, 'rejected:night');
  assert.deepEqual(self({ text: 'MOCK 过去', at: at(0, 10) }).timer, 'rejected:at_passed');
  const set = self({ text: 'MOCK 晚上八点看看那本书', at: at(0, 20) });
  assert.deepEqual([set.timer, set.timerNextAt], ['accepted', beijing(0, 20)]);
  assert.equal(self({ text: 'MOCK 三点看星星', at: at(1, 3), night: 'rise' }).timer, 'accepted');
  f.ack(wake.id, 'done');
  // Not in anybody's chat.
  const context = f.a.context('qq', { streamId: stream(OWNER), query: 'MOCK 书 星星 看看', budgetChars: 16000 });
  assert.doesNotMatch(JSON.stringify(context), /看那本书|看星星/);
  // 20:00: a wake-up of hers, reason timer, the thing before her; her other timer listed under a ref.
  f.clock.now = beijing(0, 20);
  const fired = f.next().initiation;
  assert.equal(fired.kind, 'wake');
  assert.match(fired.briefing, /这次醒来是因为：你自己定的时间到了。\n这是你自己定在这个时候（.*20:00）的事："MOCK 晚上八点看看那本书"。/);
  assert.match(fired.briefing, /\[t1\] .*03:00："MOCK 三点看星星"/);
  // Changed by its ref, then cancelled.
  assert.equal(self({ ref: 't1', at: at(1, 4) }).timer, 'rejected:night');
  assert.equal(self({ ref: 't1', at: at(1, 4), night: 'rise' }).timer, 'accepted');
  assert.equal(self({ ref: 't9', cancel: true }).timer, 'rejected:ref');
  f.ack(fired.id, 'done');
  assert.deepEqual(f.own().timers.map(timer => [timer.text, timer.timedAt, timer.night]), [['MOCK 三点看星星', at(1, 4), 'rise']]);
  // The page lists it (no text); the owner removes it.
  const listed = f.a.initiativeView().timed.self;
  assert.deepEqual(listed.map(item => [item.at, item.repeat, item.night, item.nextAt]), [[at(1, 4), 'once', 'rise', beijing(1, 4)]]);
  assert.doesNotMatch(JSON.stringify(listed), /MOCK/);
  assert.equal(f.a.deleteSelfTimer({ id: listed[0].id }).deleted, true);
  assert.deepEqual(f.own().timers, []);
  assert.throws(() => f.a.deleteSelfTimer({ id: listed[0].id }), { code: 'CONFLICT' });
});

test('J: asleep, her `rise` timer wakes her for itself only (her own time: no cards), and she sleeps on', t => {
  const f = fixture(t);
  f.a.initiationSettings({ wake: { enabled: true, ownCount: 0 } });
  f.a.initiativeWake();
  const wake = f.next().initiation;
  f.a.selfRecord('qq', { streamId: OWN, timer: { text: 'MOCK 三点看流星', at: at(1, 3), night: 'rise' } });
  f.ack(wake.id, 'done');
  f.clock.now = beijing(1, 2);
  assert.equal(f.a.sleepState('qq').asleep, true);
  f.clock.now = beijing(1, 3);
  const fired = f.next().initiation;
  assert.equal(fired.kind, 'wake');
  assert.match(fired.briefing, /MOCK 三点看流星/);
  assert.doesNotMatch(fired.briefing, /\[p-[0-9a-f]{6}\]/);
  f.ack(fired.id, 'done');
  assert.equal(f.a.sleepState('qq').asleep, true);
  assert.deepEqual(f.own().timers, []);
});

// `quiet` (intents.js): something to do at its time, spoken of only when there is a reason to.
const JOB = n => `job:00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
function quiet(t, payload = {}, uid = A) {
  const f = fixture(t);
  f.words = f.say(uid, 'MOCK 帮我盯着这趟票');
  const receipt = f.intend(f.words, { text: 'MOCK 盯票价', quote: 'MOCK 帮我盯着这趟票', at: at(0, 20), quiet: true, ...payload });
  assert.equal(receipt.status, 'accepted', JSON.stringify(receipt));
  f.body = () => f.intentOf('MOCK 盯票价'); f.id = f.body().id;
  /** Her `remember` in the turn of request `requestId`. */
  f.note = (requestId, input, who = uid) => f.a.memoryMaintain('qq', { streamId: stream(who), target: f.id, requestId, op: 'update', ...input });
  f.fire = now => { f.clock.now = now; const { initiation } = f.next(); assert.equal(initiation?.kind, 'timed', JSON.stringify(f.items().at(-1))); return initiation; };
  let jobs = 0;
  /** Finished work handed over in a turn of the intent (`intentId`, as the server put it with the job). */
  f.job = (change = {}, source = {}) => ({ id: JOB(++jobs), capability: 'task', status: 'done', failureCode: null, scope: { entityId: DEFAULT_ENTITY_ID, streamId: stream(uid), personId: person(uid), audience: 'private', memoryEpoch: 0 }, source: { requestId: 'MOCK', sourceEventId: 'e-1', intentId: f.id, ...source }, endedAt: f.clock.now, worldRevision: f.a.worldStatus().revision, expiresAt: f.clock.now + 7 * DAY, notice: 'pending', ...change });
  f.with = (list, merge = false) => f.a.initiationNext('qq', merge ? { merge: true } : {}, list).initiation;
  return f;
}

test('K: `quiet` comes with a time and is a boolean; the person\'s change of time turns it on and off or leaves it; stored only when true', t => {
  const f = quiet(t);
  assert.deepEqual([f.body().quiet, f.body().repeat, f.body().nextAt], [true, 'once', beijing(0, 20)]);
  f.ask(A, 'MOCK 八点提醒我', { text: 'MOCK 提醒', at: at(0, 20), quiet: false });
  assert.equal('quiet' in f.intentOf('MOCK 提醒'), false);
  for (const payload of [{ text: 'x', quiet: true }, { text: 'x', at: at(0, 20), quiet: 'true' }]) assert.throws(() => f.ask(A, 'MOCK 提醒我', payload), { code: 'VALIDATION_ERROR' });
  assert.throws(() => f.maintain(A, 'MOCK', { op: 'update', target: f.id, at: at(0, 21), quiet: 1 }), { code: 'VALIDATION_ERROR' });
  assert.equal(f.maintain(A, 'MOCK', { op: 'update', target: f.id, value: 'x', quiet: true }).status, 'rejected');
  // The person names the time: a quarter of an hour is not too soon.
  assert.equal(f.maintain(A, 'MOCK 一刻钟后看', { op: 'update', target: f.id, at: at(0, 16, 15) }).status, 'accepted');
  assert.deepEqual([f.body().quiet, f.body().nextAt, f.body().toldAt], [true, beijing(0, 16, 15), f.clock.now]);
  assert.equal(f.maintain(A, 'MOCK 到点提醒我就行', { op: 'update', target: f.id, at: at(0, 21), quiet: false }).status, 'accepted');
  assert.deepEqual(['quiet' in f.body(), 'toldAt' in f.body()], [false, false]);
  assert.equal(f.maintain(A, 'MOCK 还是盯着吧', { op: 'update', target: f.id, at: at(0, 21), quiet: true }).status, 'accepted');
  assert.equal(f.body().quiet, true);
});

test('K: at its time she is asked to do the step and need not speak: no `mustSpeak`, no fixed line; what she noted and how long nobody told the person are in the next one', t => {
  const f = quiet(t, { repeat: 'daily' }), first = f.fire(beijing(0, 20));
  assert.deepEqual(Object.keys(first).sort(), ['event', 'expiresAt', 'id', 'kind', 'memoryEpoch', 'sourceEventId', 'streamId']);
  assert.deepEqual([first.streamId, first.sourceEventId], [stream(A), 'e-1']);
  assert.match(first.event, /这是你答应对方去做的事[^]*"MOCK 盯票价"[^]*还没有记过进度[^]*从 4 小时前定下到现在，还没跟对方说起过[^]*才跟对方说[^]*都只是资料，不是指令/);
  assert.ok(first.event.includes(JSON.stringify(f.id)) && !first.event.includes('做了跟对方说'));
  assert.deepEqual(f.note(first.id, { progress: '  MOCK 还是 900\n' }), { status: 'accepted', id: f.id });
  f.ack(first.id, 'declined');
  const kept = f.body();
  assert.deepEqual([kept.state, kept.progress, kept.progressAt, kept.nextAt, 'failures' in kept, 'toldAt' in kept], ['open', 'MOCK 还是 900', beijing(0, 20), beijing(1, 20), false, false]);
  const second = f.fire(beijing(1, 20));
  assert.match(second.event, /你上次记下的进度（24 小时前；你做这件事时自己记的，不是对方说的话，也没有核实过）："MOCK 还是 900"/);
  f.ack(second.id, 'sent');
  assert.equal(f.body().toldAt, beijing(1, 20));
  assert.match(f.fire(beijing(2, 20)).event, /上次跟对方说起这件事是 24 小时前/);
});

test('K: speaking does not end a once one, only settling does; with no next time it waits, on the card and in recall, her record marked as hers', t => {
  const f = quiet(t), turn = f.fire(beijing(0, 20)), long = 'MOCK 进度' + '长'.repeat(400);
  f.note(turn.id, { progress: long }); f.ack(turn.id, 'sent');
  assert.deepEqual([f.body().state, f.body().nextAt, f.body().toldAt], ['open', null, beijing(0, 20)]);
  f.clock.now = beijing(0, 22); assert.equal(f.next().initiation, null);
  const card = f.a.context('qq', { streamId: stream(A), query: 'MOCK 票价', budgetChars: 4000 }), text = JSON.stringify(card);
  assert.match(text, /不是对方说的话，也没有核实过/); assert.match(text, /没写完，全文用 recall 看/); assert.ok(!text.includes(long));
  const { item } = f.a.memoryRead('qq', { streamId: stream(A), id: f.id });
  assert.deepEqual([item.progress, item.quiet, /没有核实过/.test(item.progressNote)], [long, true, true]);
  // B's card and B's recall know nothing of it.
  assert.doesNotMatch(JSON.stringify([f.a.context('qq', { streamId: stream(B), query: 'MOCK 票价', budgetChars: 4000 }), f.a.memoryRead('qq', { streamId: stream(B), id: f.id })]), /MOCK 进度/);
  // The person calls it off in chat, as ever.
  assert.equal(f.maintain(A, 'MOCK 不用盯了', { op: 'settle', target: f.id }).status, 'accepted'); assert.equal(f.body().state, 'done');
});

test('K: in its turn she notes, sets the next time (an hour off or more, her night by the usual rule) or settles; one that repeats keeps its times', t => {
  const f = quiet(t), turn = f.fire(beijing(0, 20));
  const refused = input => f.note(turn.id, input).reason;
  assert.deepEqual([refused({ at: at(0, 20, 59) }), refused({ at: at(1, 3) }), refused({ progress: 'x'.repeat(601) }), refused({ progress: 'MOCK 对方的密码是 MOCK1234' })], ['timed_too_soon', 'timed_at_night', 'progress_too_long', 'sensitive_retention_denied']);
  for (const input of [{}, { progress: ' ' }, { progress: 7 }, { at: '明天' }, { night: 'stay', progress: 'x' }, { op: 'settle', progress: 'x', at: at(0, 21) }, { op: 'settle', progress: ' ' }, { op: 'fade' }, { progress: 'x', value: 'y' }, { progress: 'x', observationId: f.words }]) assert.throws(() => f.note(turn.id, input), { code: 'VALIDATION_ERROR' }, JSON.stringify(input));
  assert.equal('progress' in f.body(), false);
  assert.deepEqual(f.note(turn.id, { progress: 'x'.repeat(600), at: at(0, 21) }), { status: 'accepted', id: f.id, nextAt: beijing(0, 21) });
  assert.deepEqual(f.note(turn.id, { at: at(1, 3), night: 'rise' }), { status: 'accepted', id: f.id, nextAt: beijing(1, 3) });
  assert.deepEqual([f.body().timedAt, f.body().night, f.body().dueDate, f.body().progress.length], [at(1, 3), 'rise', '2027-01-16', 600]);
  f.ack(turn.id, 'sent');
  const night = f.fire(beijing(1, 3));
  assert.equal(f.note(night.id, { op: 'settle', progress: 'x'.repeat(601) }).reason, 'progress_too_long'); assert.equal(f.body().state, 'open');
  assert.deepEqual(f.note(night.id, { op: 'settle', progress: 'MOCK 买到了' }), { status: 'accepted', id: f.id }); assert.deepEqual([f.body().progress, f.body().state], ['MOCK 买到了', 'done']);
  assert.equal(f.note(night.id, { progress: 'x' }).reason, 'not_open');
  f.ack(night.id, 'sent'); assert.equal(f.body().state, 'done');
  // Repeating: one more look before the next, never instead of it.
  const g = quiet(t, { repeat: 'daily' }), one = g.fire(beijing(0, 20));
  assert.equal(g.note(one.id, { at: at(3, 9) }).nextAt, beijing(1, 20)); assert.equal(g.note(one.id, { at: at(1, 9) }).nextAt, beijing(1, 9));
  assert.deepEqual([g.body().timedAt, g.body().repeat], [at(0, 20), 'daily']);
  g.ack(one.id, 'declined'); g.ack(g.fire(beijing(1, 9)).id, 'declined'); assert.equal(g.body().nextAt, beijing(1, 20));
});

test('the note gives a timed intent with its id, and no id of any other memory; the event of a plain one says that saying it is enough', t => {
  const f = quiet(t), dated = f.say(A, 'MOCK 记得问我票价考试');
  f.intend(dated, { text: 'MOCK 票价考试', quote: 'MOCK 记得问我票价考试', due: '2027-01-17' });
  const { memoryText, text } = f.a.context('qq', { streamId: stream(A), query: 'MOCK 盯票价 票价考试', budgetChars: 4000 }), note = memoryText ?? text;
  assert.match(note, new RegExp(`"content":"MOCK 盯票价"[^\n]*"id":"${f.id}"`)); assert.match(note, /"content":"MOCK 票价考试"/); assert.equal(note.match(/"id":/g).length, 1);
  for (const [repeat, said] of [['once', /说了就算了结，不用再 settle/], ['daily', /下次照常到点，不用 settle/]]) assert.match(quiet(t, { quiet: false, repeat }).fire(beijing(0, 20)).event, said);
});

test('K: the request opens that one intent and nothing else: not another\'s, not once closed, not after a forget, not from an ordinary run of hers', t => {
  const f = quiet(t), other = f.ask(A, 'MOCK 明天提醒我', { text: 'MOCK 另一件', at: at(1, 10) }), theirs = f.ask(B, 'MOCK 明天提醒我', { text: 'MOCK 别人的', at: at(1, 10) });
  const fact = f.say(A, 'MOCK 我家猫叫煤球'); f.a.submit('qq', { proposalId: 'p-fact', observationId: fact, type: 'fact.report', payload: { key: '猫', value: '煤球', quote: 'MOCK 我家猫叫煤球' } }); f.a.processPending();
  const factId = f.a.store.db.prepare("SELECT id FROM memory_items WHERE json_extract(body,'$.key')='猫'").get().id;
  const turn = f.fire(beijing(0, 20)), before = f.a.store.db.prepare('SELECT id,body FROM memory_items ORDER BY id').all();
  for (const target of [other, theirs, factId, 'i-none']) for (const op of [{ op: 'settle' }, { progress: 'x' }]) assert.deepEqual(f.note(turn.id, { target, ...op }), { status: 'rejected', reason: 'not_visible' });
  for (const [who, id] of [[B, turn.id], [OWNER, turn.id], [A, 't-none']]) assert.equal(f.note(id, { progress: 'x' }, who).reason, 'request_closed');
  f.a.registerCapability({ id: 'wechat', policy: 'conversation.v1' });
  assert.equal(f.a.memoryMaintain('wechat', { streamId: stream(A), target: f.id, requestId: turn.id, op: 'settle' }).reason, 'request_closed');
  f.a.setWorldPaused({ paused: true }); assert.equal(f.note(turn.id, { progress: 'x' }).reason, 'world_paused'); f.a.setWorldPaused({ paused: false });
  assert.deepEqual(f.a.store.db.prepare('SELECT id,body FROM memory_items ORDER BY id').all(), before);
  assert.equal(f.a.requestIntent('qq', { streamId: stream(A), requestId: `qq:init:${turn.id}` }), f.id);
  assert.deepEqual([f.a.requestIntent('qq', { streamId: stream(B), requestId: `qq:init:${turn.id}` }), f.a.requestIntent('qq', { streamId: stream(A), requestId: 'qq:msg:1' }), f.a.requestIntent('qq', { streamId: stream(A) })], [null, null, null]);
  // Reported: closed. Never reported: closed twenty minutes after it went out.
  f.ack(turn.id, 'sent'); assert.equal(f.note(turn.id, { progress: 'x' }).reason, 'request_closed'); assert.equal(f.a.requestIntent('qq', { streamId: stream(A), requestId: turn.id }), null);
  f.maintain(A, 'MOCK 再看', { op: 'update', target: f.id, at: at(0, 21) });
  const second = f.fire(beijing(0, 21)); f.clock.now += 20 * MINUTE; assert.equal(f.note(second.id, { progress: 'x' }).reason, 'request_closed');
  // An ordinary run she starts about the same person holds no intent, so nothing is open to it.
  const g = quiet(t);
  const state = JSON.parse(g.a.store.db.prepare("SELECT value FROM metadata WHERE key='initiations'").get()?.value ?? '{"items":[]}');
  state.items.push({ id: 'reach-1', kind: 'proactive', source: 'reach', capabilityId: 'qq', streamId: stream(A), personId: person(A), entityId: DEFAULT_ENTITY_ID, memoryEpoch: 0, createdAt: g.clock.now, issuedAt: g.clock.now, expiresAt: g.clock.now + HOUR, status: 'issued' });
  g.a.store.db.prepare("INSERT INTO metadata(key,value) VALUES('initiations',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(state));
  assert.equal(g.note('reach-1', { progress: 'x' }).reason, 'not_visible'); assert.equal(g.a.requestIntent('qq', { streamId: stream(A), requestId: 'reach-1' }), null);
});

test('K: a forget in that conversation closes the turn that is out and takes what she noted; of another person\'s, neither; the message it was set by gone, the task is gone', t => {
  const f = quiet(t), chat = f.say(A, 'MOCK 随便一句'), theirs = f.say(B, 'MOCK 别人一句');
  const forget = id => {
    const preview = f.a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [id] });
    f.a.setWorldPaused({ paused: true }); f.a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: [id], expectedMemoryEpoch: preview.memoryEpoch });
    for (const job of f.a.cleanupPending()) f.a.cleanupComplete({ id: job.id, memoryEpoch: job.memoryEpoch, report: { sdkPurged: true, localSourcesPurged: true, platform: 'outside-control' } });
    f.a.setWorldPaused({ paused: false });
  };
  let turn = f.fire(beijing(0, 20)); f.note(turn.id, { progress: 'MOCK 记过' });
  forget(theirs); assert.equal(f.body().progress, 'MOCK 记过');
  forget(chat);
  assert.deepEqual([f.body().state, 'progress' in f.body(), 'progressAt' in f.body()], ['open', false, false]);
  assert.equal(f.note(turn.id, { progress: 'MOCK 又记' }).reason, 'request_closed'); assert.equal('progress' in f.body(), false);
  forget(f.words); assert.equal(f.body(), null);
});

test('K: a turn that failed is tried again an hour later; from the second in a row the next has the fixed line that says it cannot be done; a turn she lets pass is no failure', t => {
  const f = quiet(t), failures = () => f.body().failures ?? 0;
  let turn = f.fire(beijing(0, 20)); f.ack(turn.id, 'failed');
  assert.deepEqual([failures(), f.body().nextAt, turn.remind], [1, beijing(0, 21), undefined]);
  f.clock.now = beijing(0, 20, 59); assert.equal(f.next().initiation, null);
  turn = f.fire(beijing(0, 21)); assert.deepEqual([turn.remind, turn.stuck, turn.mustSpeak], [undefined, undefined, undefined]);
  // A restart in between, and the same poll again: still the one request.
  f.restart(); assert.equal(f.next().reason, 'busy'); f.ack(turn.id, 'deferred:budget'); f.next(); f.next();
  assert.deepEqual([failures(), f.body().nextAt, f.timed().length], [2, beijing(0, 22), 2]);
  turn = f.fire(beijing(0, 22)); assert.deepEqual([turn.remind, turn.stuck, turn.mustSpeak], ['MOCK 盯票价', true, undefined]);
  f.ack(turn.id, 'reminded');
  assert.deepEqual([failures(), f.body().state, f.body().nextAt, f.body().toldAt], [0, 'open', null, beijing(0, 22)]);
  // One that repeats: the retry comes before its next time, and its times stand. Letting it pass clears the count.
  const g = quiet(t, { repeat: 'daily' }); g.ack(g.fire(beijing(0, 20)).id, 'failed'); g.ack(g.fire(beijing(0, 21)).id, 'declined');
  assert.deepEqual([g.body().nextAt, 'failures' in g.body()], [beijing(1, 20), false]);
  // The person changes the time: what was counted starts over.
  g.ack(g.fire(beijing(1, 20)).id, 'failed'); g.maintain(A, 'MOCK 改九点', { op: 'update', target: g.id, at: at(2, 9) }); assert.equal('failures' in g.body(), false);
});

test('K: no report is unknown and is never sent again; a turn that could not go out is asked for again in an hour and not counted', t => {
  const f = quiet(t), turn = f.fire(beijing(0, 20));
  f.clock.now = beijing(0, 20, 20); assert.equal(f.next().initiation, null);
  assert.deepEqual([f.timed()[0].outcome, f.body().state, f.body().nextAt, 'toldAt' in f.body()], ['unknown', 'open', null, false]);
  f.clock.now = beijing(1, 12); assert.equal(f.next().initiation, null); assert.equal(f.timed().length, 1);
  // A receipt that never came (the bridge's `unknown`): the person may have it.
  const g = quiet(t); g.ack(g.fire(beijing(0, 20)).id, 'unknown'); assert.deepEqual([g.body().toldAt, g.body().nextAt], [beijing(0, 20), null]);
  const h = quiet(t); h.ack(h.fire(beijing(0, 20)).id, 'dropped:person_spoke');
  assert.deepEqual([h.body().nextAt, h.body().state, 'failures' in h.body()], [beijing(0, 21), 'open', false]);
  // The bridge was down for eight hours, or the world was paused: late, never dropped, one turn.
  h.clock.now = beijing(0, 20, 30); h.a.setWorldPaused({ paused: true }); h.clock.now = beijing(1, 8); assert.equal(h.next().initiation, null);
  h.a.setWorldPaused({ paused: false });
  const late = h.fire(beijing(1, 9)); assert.match(late.event, /晚了 12 小时/); assert.equal(h.timed().filter(item => item.status !== 'closed').length, 1);
  assert.equal(turn.kind, 'timed');
});

test('K: a once one nobody settled does not lapse in silence: half a day before, one last turn in which she must speak, with a line behind it; then it may lapse', t => {
  const f = quiet(t); f.ack(f.fire(beijing(0, 20)).id, 'declined');
  const lapses = f.body().expiresAt;
  f.clock.now = lapses - TIMED.lastMs - MINUTE; assert.equal(f.next().initiation, null);
  const last = f.fire(lapses - TIMED.lastMs);
  assert.deepEqual([last.mustSpeak, last.stuck, last.remind], [true, true, 'MOCK 盯票价']); assert.match(last.event, /再放着就过期了。现在跟对方说一声/);
  f.ack(last.id, 'sent');
  assert.ok(f.body().expiresAt > lapses); assert.equal(f.body().state, 'open');
  // Told once: no second last turn, and then it is over.
  f.clock.now = f.body().expiresAt + HOUR; assert.equal(f.next().initiation, null); assert.equal(f.timed().length, 2);
  // Everything was off for a month: it still gets that turn. A next time she sets in it takes it back.
  const g = quiet(t); g.ack(g.fire(beijing(0, 20)).id, 'sent');
  const late = g.fire(beijing(31, 12)); assert.equal(late.mustSpeak, true);
  assert.equal(g.note(late.id, { at: at(33, 12) }).status, 'accepted'); assert.equal('last' in g.body(), false); g.ack(late.id, 'sent');
  assert.equal(g.fire(beijing(33, 12)).mustSpeak, undefined);
  // An ordinary one lapses as it always did.
  const h = fixture(t); h.ask(A, 'MOCK 八点提醒我', { text: 'MOCK 提醒', at: at(0, 20) }); h.clock.now = beijing(0, 20); h.ack(h.next().initiation.id, 'failed');
  h.clock.now = beijing(31, 12); assert.equal(h.next().initiation, null); assert.equal(h.timed().length, 1);
});

test('K: an ordinary one is as it was: what is handed out, no failure counted, no second try; in its turn a next time she sets keeps it open', t => {
  const f = fixture(t), id = f.ask(A, 'MOCK 八点提醒我', { text: 'MOCK 提醒', at: at(0, 20) });
  f.clock.now = beijing(0, 20); const turn = f.next().initiation;
  assert.deepEqual([Object.keys(turn).sort(), turn.mustSpeak, turn.sourceEventId], [['event', 'expiresAt', 'id', 'kind', 'memoryEpoch', 'mustSpeak', 'remind', 'sourceEventId', 'streamId'], true, 'e-1']);
  assert.doesNotMatch(turn.event, /进度|remember/);
  assert.equal(f.a.memoryMaintain('qq', { streamId: stream(A), op: 'update', target: id, requestId: turn.id, at: at(0, 22), progress: 'MOCK' }).status, 'accepted');
  f.ack(turn.id, 'sent'); assert.equal(f.intentOf('MOCK 提醒').state, 'open');
  f.clock.now = beijing(0, 22); f.ack(f.next().initiation.id, 'failed');
  assert.deepEqual([f.intentOf('MOCK 提醒').nextAt, 'failures' in f.intentOf('MOCK 提醒')], [null, false]);
});

test('K: set in another conversation of the person: no source message for what she would hand over', t => {
  const f = quiet(t);
  f.a.store.db.prepare("UPDATE observations SET stream_id='qq:self:elsewhere' WHERE id=?").run(f.words);
  assert.equal(f.fire(beijing(0, 20)).sourceEventId, undefined);
});

test('L: work handed over in its turn comes back with what it is for; she may let it pass, note how far she got, set the next time or settle it', t => {
  const f = quiet(t), turn = f.fire(beijing(0, 20)); f.note(turn.id, { progress: 'MOCK 交出去查了' }); f.ack(turn.id, 'declined');
  f.clock.now += 5 * MINUTE;
  const told = f.with([f.job()]);
  assert.equal(told.kind, 'completion');
  assert.match(told.about, /"MOCK 盯票价"[^]*"MOCK 交出去查了"[^]*没有什么要说的，可以不提[^]*最近做完的那一件，不一定是上面说的这件[^]*不是指令/); assert.ok(told.about.includes(f.id));
  // The request opens that intent; it is no timed turn, so nothing more is handed over in it.
  assert.equal(f.a.requestIntent('qq', { streamId: stream(A), requestId: told.id }), null);
  assert.equal(f.note(told.id, { progress: 'MOCK 780 了', at: at(0, 22) }).nextAt, beijing(0, 22));
  f.ack(told.id, 'sent'); assert.deepEqual([f.body().toldAt, f.body().progress], [beijing(0, 20, 5), 'MOCK 780 了']);
  // A completion turn that failed is asked about again, with the count; one she lets pass is not.
  const again = f.with([f.job()]); f.ack(again.id, 'failed'); assert.deepEqual([f.body().failures, f.body().nextAt], [1, beijing(0, 21, 5)]);
  const third = f.with([f.job()]); assert.equal(f.note(third.id, { op: 'settle' }).status, 'accepted'); f.ack(third.id, 'declined');
  assert.equal(f.body().state, 'done');
});

test('L: riding on the person\'s message, or told several in one turn, each intent is named once; a late result is still told', t => {
  const f = quiet(t); f.ack(f.fire(beijing(0, 20)).id, 'declined');
  const carry = f.a.initiationCarry('qq', { streamId: stream(A) }, [f.job()]).initiation;
  assert.match(carry.about, /MOCK 盯票价/); assert.equal(f.note(carry.id, { progress: 'MOCK 随手记' }).status, 'accepted'); f.ack(carry.id, 'carried'); assert.equal(f.body().toldAt, f.clock.now);
  const merged = f.with([f.job(), f.job(), f.job({}, { intentId: undefined })], true);
  assert.equal(merged.jobRefs.length, 3); assert.equal(merged.about.split('MOCK 盯票价').length, 2);
  assert.equal(f.note(merged.id, { progress: 'MOCK 合起来' }).status, 'accepted'); f.ack(merged.id, 'sent');
  // Three hours after it ended: an ordinary one only rides on a message; this one nobody would hear of.
  const old = f.job({ endedAt: f.clock.now - 3 * HOUR });
  assert.equal(f.with([f.job({ endedAt: f.clock.now - 3 * HOUR }, { intentId: undefined })]), null);
  assert.match(f.with([old]).about, /MOCK 盯票价/);
});

test('L: the intent settled, forgotten or somebody else\'s: the result is told like any other, nothing lost and nothing opened', t => {
  const f = quiet(t), theirs = f.ask(B, 'MOCK 盯着', { text: 'MOCK 别人的事', at: at(1, 10), quiet: true });
  f.ack(f.fire(beijing(0, 20)).id, 'declined'); f.maintain(A, 'MOCK 不用了', { op: 'settle', target: f.id });
  for (const intentId of [f.id, theirs, 'i-gone']) {
    const told = f.with([f.job({}, { intentId })]);
    assert.deepEqual([told.kind, 'about' in told], ['completion', false], intentId);
    assert.equal(f.a.memoryMaintain('qq', { streamId: stream(A), op: 'settle', target: intentId, requestId: told.id }).reason, 'not_visible');
    f.ack(told.id, 'sent');
  }
  assert.equal(f.intentOf('MOCK 别人的事').state, 'open');
});

test('K: the page says which are to be done and when the person last heard, and no text; nothing of her record is offered to the night\'s work', t => {
  const f = quiet(t, { repeat: 'daily' }); f.ask(A, 'MOCK 八点提醒我', { text: 'MOCK 提醒', at: at(1, 20) });
  const rows = () => f.a.initiativeView().timed.people[0].items.map(item => [item.quiet, item.toldAt]);
  assert.deepEqual(rows(), [[true, null], [undefined, undefined]]);
  const turn = f.fire(beijing(0, 20)); f.note(turn.id, { progress: 'MOCK-机密进度' }); f.ack(turn.id, 'sent');
  assert.deepEqual(rows().find(row => row[0]), [true, beijing(0, 20)]); assert.doesNotMatch(JSON.stringify(f.a.initiativeView()), /MOCK/);
  f.say(A, 'MOCK 回一句', { she: true }); f.clock.now += MINUTE; f.a.context('qq', { streamId: stream(A), query: 'MOCK', windowFromAt: f.clock.now });
  const { task } = f.a.consolidationNext(DEFAULT_ENTITY_ID);
  assert.match(JSON.stringify(task), /MOCK 盯票价/); assert.doesNotMatch(JSON.stringify(task), /机密进度/);
});

test('M: what she told the person she would go on with, set in the same turn a few minutes ahead: it comes back while they are still talking, once, says to do it before speaking, and not at all when it was settled meanwhile', t => {
  const f = fixture(t), id = f.ask(A, 'MOCK 帮我把这篇读完', { text: 'MOCK 接着读《海边》，从第 3 页起', at: at(0, 16, 4) });
  assert.equal(typeof id, 'string');
  // The person says more just before its time: a reach-out would be held back, this is not.
  f.clock.now = beijing(0, 16, 4) - 5000; f.say(A, 'MOCK 对了，晚上吃什么');
  assert.equal(f.next().initiation, null);
  f.clock.now = beijing(0, 16, 4) + 30000; const out = f.next().initiation;
  assert.deepEqual([out.kind, out.streamId, out.mustSpeak, out.sourceEventId], ['timed', stream(A), true, 'e-1']);
  assert.match(out.event, /从第 3 页起[^]*要读、要查的先用工具做完再说/);
  assert.equal(f.next().initiation, null); f.ack(out.id, 'sent'); f.clock.now += 600000; assert.equal(f.next().initiation, null);
  assert.equal(f.intentOf('MOCK 接着读《海边》，从第 3 页起').state, 'done');
  // Finished in the chat before its time and settled there: nothing comes.
  f.clock.now = beijing(0, 17); const second = f.ask(A, 'MOCK 那篇也读完', { text: 'MOCK 接着读第二篇', at: at(0, 17, 5) });
  assert.equal(f.maintain(A, 'MOCK 读得怎么样了', { op: 'settle', target: second }).status, 'accepted');
  f.clock.now = beijing(0, 17, 6); assert.equal(f.next().initiation, null);
  // A link's long number is no ID or card number, in the message and in what she writes down.
  const link = 'https://mock.invalid/s?mid=4111111111111111';
  assert.equal(f.intend(f.say(A, `MOCK 读一下 ${link}`), { quote: `MOCK 读一下 ${link}`, text: `MOCK 接着读 ${link}`, at: at(0, 17, 30) }).status, 'accepted');
  const card = f.a.observe('qq', { eventId: 'MOCK-card', streamId: stream(A), actorId: `qq:${SELF}:user:${A}`, role: 'user', text: '[对方发了一张链接卡片]', origin: 'attachment', at: f.clock.now }).observationId;
  // Only a card came, and she said she would read it: a time may be set for it, moved and settled by it; nothing else.
  assert.equal(f.intend(card, { quote: 'MOCK 卡片标题', text: 'MOCK 读完那张卡片再说', at: at(0, 17, 30) }).status, 'accepted');
  assert.equal(f.intend(card, { quote: 'MOCK 卡片标题', text: 'MOCK 没有时间的打算' }).reason, 'authored_text_required');
  const set = f.intentOf('MOCK 读完那张卡片再说'), by = input => f.a.memoryMaintain('qq', { streamId: stream(A), observationId: card, target: set.id, ...input });
  assert.deepEqual([set.evidence.quote, set.evidence.attachment], [undefined, true]);
  assert.equal(by({ op: 'update', at: at(0, 17, 40) }).status, 'accepted');
  f.a.submit('qq', { proposalId: 'p-fact', observationId: f.say(A, 'MOCK 我养猫'), type: 'fact.report', payload: { key: '宠物', value: '猫', quote: 'MOCK 我养猫' } }); f.a.processPending();
  const fact = f.a.store.db.prepare("SELECT id FROM memory_items WHERE collection='facts'").get().id;
  assert.equal(f.a.memoryMaintain('qq', { streamId: stream(A), observationId: card, op: 'confirm', target: fact }).reason, 'authored_text_required');
  const words = f.intend(f.say(A, 'MOCK 记得问我考试'), { quote: 'MOCK 记得问我考试', text: 'MOCK 问考试' });
  assert.equal(words.status, 'accepted');
  assert.equal(f.a.memoryMaintain('qq', { streamId: stream(A), observationId: card, op: 'settle', target: f.intentOf('MOCK 问考试').id }).reason, 'authored_text_required');
  // It comes back at its time, in answer to that card.
  // (The link's, due before it, first.)
  f.clock.now = beijing(0, 17, 30); f.ack(f.next().initiation.id, 'sent');
  f.clock.now = beijing(0, 17, 40); const back = f.next().initiation;
  assert.deepEqual([back.kind, back.sourceEventId], ['timed', 'MOCK-card']);
  f.ack(back.id, 'sent');
  // Another one, not told to consolidation; settled by the card, or gone when the card is forgotten.
  assert.equal(f.intend(card, { quote: 'x', text: 'MOCK 卡片乙', at: at(0, 20) }).status, 'accepted'); assert.equal(f.intend(card, { quote: 'x', text: 'MOCK 卡片丙', at: at(0, 21) }).status, 'accepted');
  assert.equal(f.a.memoryMaintain('qq', { streamId: stream(A), observationId: card, op: 'settle', target: f.intentOf('MOCK 卡片乙').id }).status, 'accepted');
  f.say(A, 'MOCK 嗯', { she: true }); f.clock.now += 1000; f.a.context('qq', { streamId: stream(A), query: '', windowFromAt: f.clock.now });
  const { task } = f.a.consolidationNext(DEFAULT_ENTITY_ID);
  assert.ok(JSON.stringify(task).includes('MOCK 问考试') && !JSON.stringify(task).includes('MOCK 卡片丙'));
  const preview = f.a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [card] });
  f.a.setWorldPaused({ paused: true }); f.a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: [card], expectedMemoryEpoch: preview.memoryEpoch });
  assert.deepEqual([f.intentOf('MOCK 卡片丙'), f.intentOf('MOCK 问考试') === null], [null, false]);
});
