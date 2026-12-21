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
  assert.equal(f.ask(A, 'MOCK 身份证号是 110101199003077777 记得带', { text: '带身份证 110101199003077777', at: at(5, 10) }).reason, 'sensitive_retention_denied');
  assert.equal(f.ask(A, 'MOCK 提醒我改密码', { text: '提醒我 密码是 hunter2', at: at(5, 11) }).reason, 'sensitive_retention_denied');
  // Its words cited from a message holding a number are refused too.
  assert.equal(f.intend(f.say(A, 'MOCK 卡号 6222 0212 3456 7890 明天还'), { text: '提醒我还卡', quote: 'MOCK 明天还', at: at(1, 10) }).reason, 'sensitive_source');
  // Without a time, nothing changed: the whole lexicon holds.
  assert.equal(f.intend(f.say(A, 'MOCK 下周三带身份证'), { text: '下周三带身份证', quote: 'MOCK 下周三带身份证' }).reason, 'sensitive_retention_denied');
  // The two guards side by side.
  const rows = [['提醒我下周三带身份证', false, true], ['带上身份证 110101199003077777', true, true], ['银行卡 6222 0212 3456 7890', true, true], ['密码是 hunter2', true, true], ['2027-01-20T20:00+08:00 诊断复查', false, true]];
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
