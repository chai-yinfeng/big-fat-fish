// Her night (notes: sleep.md; authority/src/initiations.js "Her night", wake.js SLEEP and MORNING).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Authority, DEFAULT_ENTITY_ID } from '../src/engine.js';
import { MORNING, SLEEP, nightPlan, renderMorning } from '../src/wake.js';
import { opaquePerson } from '../src/context.js';

// Visibly fake accounts: 12 digits starting with 9999.
const SELF = '999900000001', OWNER = '999900000002', A = '999900000011', B = '999900000012';
const admit = uid => ({ uid, actorId: `qq:${SELF}:user:${uid}`, streamId: `qq:${SELF}:private:${uid}` });
const MINUTE = 60000, HOUR = 60 * MINUTE;
const stream = uid => `qq:${SELF}:private:${uid}`, person = uid => `person:qq:${uid}`;
/** Beijing wall clock on 2027-01-15 + `day`. */
const beijing = (day, hour, minute = 0) => Date.UTC(2027, 0, 15 + day, hour - 8, minute);
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-sleep-'));
  const clock = { now: beijing(0, 16) };
  // A fixed random source: every night is 01:00-07:00 exactly.
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now, random: () => 0.5 });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  a.bindActor({ capabilityId: 'qq', externalActorId: `qq:${SELF}:user:${OWNER}`, personId: 'person:owner' });
  a.bindStream({ capabilityId: 'qq', streamId: stream(OWNER), personId: 'person:owner', audience: 'private' });
  a.admitPerson('qq', admit(A)); a.admitPerson('qq', admit(B));
  // A second conversation channel on which A has an account too (their WeChat, say).
  a.registerCapability({ id: 'wx', policy: 'conversation.v1' });
  a.bindActor({ capabilityId: 'wx', externalActorId: 'wx:user:MOCK-A', personId: person(A) });
  a.bindStream({ capabilityId: 'wx', streamId: 'wx:private:MOCK-A', personId: person(A), audience: 'private' });
  let seq = 0;
  const line = (uid, text, { she = false, cap = 'qq', origin } = {}) => ({ eventId: `e-${++seq}`, streamId: cap === 'wx' ? 'wx:private:MOCK-A' : stream(uid), actorId: she ? 'qq:model' : cap === 'wx' ? 'wx:user:MOCK-A' : `qq:${SELF}:user:${uid}`, role: she ? 'assistant' : 'user', text, at: clock.now, ...(origin ? { origin } : {}) });
  const say = (uid, text, options = {}) => a.observe(options.cap ?? 'qq', line(uid, text, options)).observationId;
  /** A private message as a bridge hands it while she may be asleep. */
  const night = (uid, text, options = {}) => a.observe(options.cap ?? 'qq', line(uid, text, options), true);
  const stored = () => JSON.parse(a.store.db.prepare("SELECT value FROM metadata WHERE key='initiations'").get()?.value ?? '{"items":[]}');
  const next = (cap = 'qq') => a.initiationNext(cap, { merge: true });
  return { a, clock, say, night, stored, next };
}

test('a night is drawn from the two centres, moved at random by up to half an hour either way, and may begin the evening before', () => {
  const midnight = beijing(0, 0);
  assert.deepEqual(nightPlan(midnight, { sleepAt: SLEEP.sleepAt, wakeAt: SLEEP.wakeAt }, () => 0.5), { day: '2027-01-15', sleepAt: beijing(0, 1), wakeAt: beijing(0, 7) });
  const late = nightPlan(midnight, { sleepAt: 23 * 60 + 30, wakeAt: 7 * 60 }, () => 0);
  assert.deepEqual([late.sleepAt, late.wakeAt], [beijing(-1, 23), beijing(0, 6, 30)]);
  const early = nightPlan(midnight, { sleepAt: 60, wakeAt: 7 * 60 }, () => 0.9999999);
  assert.ok(early.sleepAt <= beijing(0, 1, 30) && early.wakeAt <= beijing(0, 7, 30) && early.sleepAt > beijing(0, 1, 29));
});

test('from bed time she falls asleep once no private chat has moved for recentMinutes and no turn of a person is under way; the night is kept; kept up all night she does not sleep', t => {
  const { a, clock, say, stored } = fixture(t);
  clock.now = beijing(1, 0, 50);
  assert.deepEqual(a.sleepState('qq'), { asleep: false });
  const plan = a.initiativeView().sleep;
  assert.deepEqual([plan.sleepAt, plan.wakeAt, plan.asleep, plan.night.sleepAt, plan.night.wakeAt, plan.night.fellAt], ['01:00', '07:00', false, beijing(1, 1), beijing(1, 7), null]);
  // The owner chats at 00:55: at 01:10 she is still up.
  clock.now = beijing(1, 0, 55); say(OWNER, 'MOCK 还没睡呢'); say(OWNER, 'MOCK 嗯', { she: true });
  clock.now = beijing(1, 1, 10);
  assert.equal(a.sleepState('qq').asleep, false);
  assert.equal(a.initiativeView().sleep.night.postponed, true);
  // 01:26: the chat stopped half an hour ago, but a turn of A is under way (a lease): still up. Once it ends she sleeps,
  // as of when the chat stopped.
  clock.now = beijing(1, 1, 20);
  const lease = a.turnBegin('qq', { streamId: stream(A), requestId: 'r-1' });
  clock.now = beijing(1, 1, 26);
  assert.equal(a.sleepState('qq').asleep, false);
  a.turnEnd('qq', { leaseId: lease.leaseId });
  assert.equal(a.sleepState('qq').asleep, true);
  assert.equal(a.initiativeView().sleep.night.fellAt, beijing(1, 1, 25));
  // The room says so too, since then.
  assert.deepEqual([a.roomState().activity, a.roomState().since], ['sleeping', beijing(1, 1, 25)]);
  // A restart reads the same night.
  const kept = JSON.stringify(JSON.parse(a.store.db.prepare("SELECT value FROM metadata WHERE key='initiative'").get().value).sleep);
  assert.ok(kept.includes(String(beijing(1, 1, 25))));
  // 07:00: she wakes (nobody wrote: no morning request); the next night is drawn for the day after.
  clock.now = beijing(1, 7);
  assert.equal(a.sleepState('qq').asleep, false);
  assert.deepEqual(stored().items, []);
  assert.deepEqual([a.initiativeView().sleep.night.sleepAt, a.initiativeView().sleep.night.wakeAt], [beijing(2, 1), beijing(2, 7)]);
  const ended = a.initiativeView().log.find(entry => entry.type === 'sleep');
  assert.deepEqual([ended.fellAt, ended.endedAt, ended.ended, ended.streams, ended.postponed], [beijing(1, 1, 25), beijing(1, 7), 'schedule', 0, true]);
  // The next night somebody keeps chatting till morning (recentMinutes at its most): she never sleeps; nothing is left for the morning.
  a.initiationSettings({ reach: { recentMinutes: 1440 } });
  clock.now = beijing(2, 0, 30); say(A, 'MOCK 通宵');
  for (const hour of [1, 3, 5]) { clock.now = beijing(2, hour); assert.equal(a.sleepState('qq').asleep, false); }
  clock.now = beijing(2, 7, 1); a.sleepState('qq');
  const sleepless = a.initiativeView().log.find(entry => entry.type === 'sleep' && entry.day === '2027-01-17');
  assert.deepEqual([sleepless.ended, sleepless.fellAt, sleepless.streams], ['chatting', null, 0]);
  assert.deepEqual(stored().items, []);
});

test('asleep she answers nobody and starts nothing: a private message is kept (never neither kept nor answered), a poke and a finished job wait, a wake-up is skipped; a fixed notice to the owner still goes', t => {
  const { a, clock, night, next, stored } = fixture(t);
  // Awake: nothing is written, the bridge answers as usual.
  const rows = () => a.store.db.prepare('SELECT COUNT(*) AS n FROM observations').get().n;
  assert.deepEqual(night(A, 'MOCK 白天'), { asleep: false });
  assert.equal(rows(), 0);
  // Only a person's private message is kept this way.
  assert.throws(() => night(A, 'MOCK 她自己', { she: true }), { code: 'VALIDATION_ERROR' });
  clock.now = beijing(1, 2);
  const kept = night(A, 'MOCK 你睡了吗');
  assert.deepEqual([kept.asleep, kept.duplicate, typeof kept.observationId], [true, false, 'string']);
  assert.equal(rows(), 1);
  // The same message again (a bridge restarted) is the same observation.
  assert.equal(a.observe('qq', { ...JSON.parse(a.store.db.prepare('SELECT body FROM observations').get().body) }, true).duplicate, true);
  // A poke waits for her (it expires in its five minutes); her wake-up is skipped, not made up for.
  a.initiationSettings({ wake: { enabled: true } });
  const poke = a.initiationPoke();
  assert.equal(poke.status, 'waiting');
  assert.equal(a.initiativeWake().blocked, 'asleep');
  assert.deepEqual(next(), { initiation: null, reason: 'idle' });
  assert.equal(a.initiativeView().inbox.find(entry => entry.owner).items[0].rule, 'asleep');
  assert.ok(a.initiativeView().log.some(entry => entry.type === 'skip' && entry.counts.asleep === 1));
  // The day's cap notice is not her speaking: it goes.
  a.store.transaction(() => a.queueOwnerNotice('budget_exhausted'));
  const notice = next().initiation;
  assert.equal(notice.kind, 'notice');
  a.initiationAck('qq', { id: notice.id, outcome: 'sent' });
  clock.now += 6 * MINUTE;
  assert.deepEqual(next(), { initiation: null, reason: 'idle' });
  assert.equal(stored().items.find(item => item.id === poke.id).outcome, 'dropped:expired');
});

test('waking: one morning request per private conversation the person wrote in while she slept, each on its own channel; the newest that fit one turn, a summary of the earlier ones labelled machine-made, or that they could not be summarized', t => {
  const { a, clock, night, next, stored } = fixture(t);
  clock.now = beijing(1, 2);
  const lines = Array.from({ length: 10 }, (_, index) => `MOCK 甲的第${index + 1}句`);
  for (const text of lines) { night(A, text); clock.now += MINUTE; }
  night(B, 'MOCK 乙一'); night(B, 'MOCK 乙二');
  night(A, 'MOCK 甲在微信上', { cap: 'wx' });
  // 07:00: she wakes. Three requests: A on QQ (waiting for its summary), B on QQ, A on the other channel.
  clock.now = beijing(1, 7);
  const first = next().initiation;
  const items = stored().items;
  assert.deepEqual(items.map(item => [item.kind, item.source, item.capabilityId, item.streamId, item.status]).sort(), [
    ['morning', 'night', 'qq', stream(A), 'waiting'], ['morning', 'night', 'qq', stream(B), 'issued'], ['morning', 'night', 'wx', 'wx:private:MOCK-A', 'waiting'],
  ].sort());
  assert.deepEqual(a.initiativeView().inbox.find(entry => entry.person === opaquePerson(person(A))).items.map(item => [item.kind, item.source, item.rule]), [['morning', 'night', 'summary'], ['morning', 'night', 'next_poll']]);
  // B's: their two lines, as they wrote them, each its own evidence; nothing machine-made in it.
  assert.deepEqual([first.kind, first.streamId, first.memoryEpoch, first.text, first.queryText, first.evidence.length], ['morning', stream(B), 0, renderMorning({ lines: ['MOCK 乙一', 'MOCK 乙二'] }), 'MOCK 乙一\nMOCK 乙二', 2]);
  assert.ok(first.evidence.every(item => item.role === 'user' && typeof item.ref === 'string'));
  a.initiationAck('qq', { id: first.id, outcome: 'sent' });
  // The other channel's bridge gets A's message there, at the same time (one after the other under A's turn lease).
  const other = a.initiationNext('wx', {}).initiation;
  assert.deepEqual([other.kind, other.streamId, other.text], ['morning', 'wx:private:MOCK-A', renderMorning({ lines: ['MOCK 甲在微信上'] })]);
  // The memory worker summarizes A's two earlier lines (only those, only A's words); held until then.
  assert.deepEqual(next(), { initiation: null, reason: 'idle' });
  const { task } = a.nightNext(DEFAULT_ENTITY_ID);
  assert.deepEqual(task.lines, [{ text: lines[0] }, { text: lines[1] }]);
  assert.deepEqual(a.nightNext(DEFAULT_ENTITY_ID), { task: null, reason: 'idle' });
  assert.deepEqual(a.nightCommit(DEFAULT_ENTITY_ID, { taskId: task.taskId, outcome: 'ok', summary: 'MOCK 对方\n说了 两件事' }), { status: 'committed' });
  const morning = next().initiation;
  assert.equal(morning.text, renderMorning({ lines: lines.slice(2), earlier: 2, summary: 'MOCK 对方 说了 两件事' }));
  assert.ok(morning.text.includes('[更早还有 2 条，下面是机器整理的摘要，不是对方的原话：MOCK 对方 说了 两件事]'));
  assert.equal(morning.evidence.length, MORNING.lines);
  // Where each shown message stands in the text, and which the earlier ones are (a bridge may know more of them).
  assert.deepEqual(morning.night.shown.map(({ at, length }) => morning.text.slice(at, at + length)), lines.slice(2));
  assert.deepEqual([morning.night.shown.every(row => row.typed), morning.night.earlier.length, morning.night.earlier.some(id => morning.evidence.some(row => row.eventId === id))], [true, 2, false]);
  a.initiationAck('qq', { id: morning.id, outcome: 'declined' });
  // Closed, it keeps no summary text.
  assert.ok(!JSON.stringify(stored()).includes('两件事'));
  // Another night; the summary fails (or nobody makes it in time): she is told how many there are, never what.
  clock.now = beijing(2, 3);
  for (const text of lines) night(A, text + '·二');
  clock.now = beijing(2, 7);
  a.sleepState('qq');
  const second = a.nightNext(DEFAULT_ENTITY_ID).task;
  assert.equal(a.nightCommit(DEFAULT_ENTITY_ID, { taskId: second.taskId, outcome: 'ok', summary: '对方的卡号是 4111 1111 1111 1111' }).status, 'failed');
  const fallback = next().initiation;
  assert.ok(fallback.text.includes('[更早还有 2 条，未能概括。]'));
  assert.ok(!fallback.text.includes('4111'));
  a.initiationAck('qq', { id: fallback.id, outcome: 'sent' });
  clock.now = beijing(3, 3); for (const text of lines) night(A, text + '·三');
  clock.now = beijing(3, 7); a.sleepState('qq');
  assert.equal(a.initiativeView().inbox[0].items.at(-1).rule, 'summary');
  clock.now += MORNING.summaryWaitMs;
  assert.ok(next().initiation.text.includes('[更早还有 2 条，未能概括。]'));
});

test('the operator wakes her: this night only; the person writing before it went out gets it with their turn; a forget reaches the night\'s messages and its summary; a merge does not stand in its way', t => {
  const { a, clock, night, say, next, stored } = fixture(t);
  assert.deepEqual(a.sleepWake(), { ended: false, woke: false, morning: 0 });
  clock.now = beijing(1, 2);
  const ids = Array.from({ length: 9 }, (_, index) => night(A, `MOCK 甲${index + 1}`).observationId);
  night(B, 'MOCK 乙'); night(B, '[MOCK 一条语音]', { origin: 'attachment' });
  clock.now = beijing(1, 3);
  assert.deepEqual(a.sleepWake(), { ended: true, woke: true, morning: 2 });
  assert.equal(a.sleepState('qq').asleep, false);
  // Only this night: the next is tomorrow's.
  assert.deepEqual([a.initiativeView().sleep.night.sleepAt, a.initiativeView().sleep.night.ended], [beijing(2, 1), null]);
  assert.equal(a.initiativeView().log.find(entry => entry.type === 'sleep').ended, 'manual');
  // The summary task is out; then the earlier line is forgotten: the task is no longer taken, and nothing of it is shown.
  const { task } = a.nightNext(DEFAULT_ENTITY_ID);
  assert.deepEqual(task.lines, [{ text: 'MOCK 甲1' }]);
  a.setWorldPaused({ paused: true });
  const preview = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [ids[0]] });
  a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: [ids[0]], expectedMemoryEpoch: preview.memoryEpoch });
  assert.deepEqual(a.nightCommit(DEFAULT_ENTITY_ID, { taskId: task.taskId, outcome: 'ok', summary: 'MOCK 甲1 的摘要' }), { status: 'skipped' });
  // While paused it is held, not dropped (the messages were kept before the pause).
  assert.equal(a.initiativeView().inbox.find(entry => entry.person === opaquePerson(person(A))).items[0].rule, 'held_paused');
  a.cleanupPending().forEach(job => a.cleanupComplete({ id: job.id, memoryEpoch: job.memoryEpoch, report: { sdkPurged: true, localSourcesPurged: true, platform: 'outside-control' } }));
  a.setWorldPaused({ paused: false });
  assert.deepEqual(a.nightNext(DEFAULT_ENTITY_ID), { task: null, reason: 'idle' });
  // A writes again before theirs went out: it rides on that turn (in the conversation's new memory epoch), never both.
  clock.now += MINUTE; say(A, 'MOCK 早');
  const carried = a.initiationCarry('qq', { streamId: stream(A), night: true }).initiation;
  assert.deepEqual([carried.kind, carried.carried, carried.memoryEpoch > 0, carried.evidence.length], ['morning', true, true, 8]);
  assert.equal(carried.text, renderMorning({ lines: ids.slice(1).map((_, index) => `MOCK 甲${index + 2}`), carried: true }));
  assert.ok(!carried.text.includes('MOCK 甲1\n'));
  assert.deepEqual([carried.night.shown.map(({ at, length }) => carried.text.slice(at, at + length)), carried.night.earlier], [ids.slice(1).map((_, index) => `MOCK 甲${index + 2}`), []]);
  // A bridge that does not say it can is not given it.
  assert.deepEqual(a.initiationCarry('qq', { streamId: stream(B) }), { initiation: null });
  assert.deepEqual(a.initiationAck('qq', { id: carried.id, outcome: 'carried' }), { status: 'recorded' });
  // B is merged into the owner: B's conversation is the owner's now, and its morning turn still goes there.
  a.mergePeople({ from: person(B), into: 'person:owner' });
  assert.ok(a.initiativeView().inbox.find(entry => entry.owner).items.some(item => item.kind === 'morning'));
  const merged = next().initiation;
  assert.deepEqual([merged.kind, merged.streamId, merged.text], ['morning', stream(B), renderMorning({ lines: ['MOCK 乙', '[MOCK 一条语音]'] })]);
  assert.deepEqual(merged.night.shown.map(({ at, length, typed }) => [merged.text.slice(at, at + length), typed]), [['MOCK 乙', true], ['[MOCK 一条语音]', false]]);
  assert.equal(stored().items.find(item => item.id === merged.id).personId, 'person:owner');
});

test('a night that begins before midnight, woken before midnight by the operator, is not drawn again the same evening', t => {
  const { a, clock, night } = fixture(t);
  a.initiationSettings({ wake: { sleepAt: '22:00', wakeAt: '02:00' } });
  clock.now = beijing(0, 22, 30);
  assert.equal(a.sleepState('qq').asleep, true);
  night(A, 'MOCK 甲');
  clock.now = beijing(0, 23);
  assert.deepEqual(a.sleepWake(), { ended: true, woke: true, morning: 1 });
  // Awake for the rest of this night: the next one begins tomorrow evening, and her morning turn goes out.
  assert.equal(a.sleepState('qq').asleep, false);
  assert.equal(a.initiativeView().sleep.night.sleepAt, beijing(1, 22));
  assert.equal(a.initiationNext('qq', { merge: true }).initiation.kind, 'morning');
});

test('her morning turn goes out alone to a bridge that can merge: a finished job of the same conversation is not merged into it and goes next', t => {
  const { a, clock, night, next } = fixture(t);
  clock.now = beijing(1, 2);
  night(A, 'MOCK 甲');
  clock.now = beijing(1, 7, 5);
  const job = { id: 'job:' + randomUUID(), capability: 'demo', status: 'done', failureCode: null, scope: { entityId: DEFAULT_ENTITY_ID, streamId: stream(A), personId: person(A), audience: 'private', memoryEpoch: 0 }, source: { requestId: 'MOCK-request', sourceEventId: null }, endedAt: clock.now, worldRevision: a.worldStatus().revision, expiresAt: clock.now + 24 * HOUR, notice: 'pending' };
  const morning = a.initiationNext('qq', { merge: true }, [job]).initiation;
  assert.deepEqual([morning.kind, morning.streamId, morning.jobRefs, morning.jobRef], ['morning', stream(A), undefined, undefined]);
  // The inbox does not count her morning turn as held for her sleep: it is out.
  assert.equal(a.initiativeView().inbox.find(entry => entry.person === opaquePerson(person(A))).items.find(item => item.kind === 'morning').rule, 'out');
  assert.deepEqual(a.initiationNext('qq', { merge: true }, [job]), { initiation: null, reason: 'busy' });
  a.initiationAck('qq', { id: morning.id, outcome: 'sent' });
  const told = a.initiationNext('qq', { merge: true }, [job]).initiation;
  assert.deepEqual([told.kind, told.jobRef], ['completion', job.id]);
});

test('the centres of her night are set with the wake-up settings: 2 to 12 hours apart; a night she is asleep in stays as it is', t => {
  const { a, clock } = fixture(t);
  for (const wake of [{ sleepAt: '01:00', wakeAt: '02:00' }, { sleepAt: '20:00', wakeAt: '09:00' }, { sleepAt: '1:00' }, { wakeAt: '24:00' }]) assert.throws(() => a.initiationSettings({ wake }), { code: 'VALIDATION_ERROR' }, JSON.stringify(wake));
  assert.deepEqual(a.initiationSettings({ wake: { sleepAt: '23:30', wakeAt: '07:30' } }), { wake: { enabled: false, count: 6, ownCount: 4, from: '09:00', to: '23:00' }, sleep: { sleepAt: '23:30', wakeAt: '07:30' } });
  // Other wake-up settings keep them.
  a.initiationSettings({ wake: { enabled: true, count: 2 } });
  assert.deepEqual([a.initiativeView().sleep.sleepAt, a.initiativeView().sleep.wakeAt], ['23:30', '07:30']);
  clock.now = beijing(0, 23, 45);
  assert.equal(a.sleepState('qq').asleep, true);
  a.initiationSettings({ wake: { sleepAt: '02:00', wakeAt: '08:00' } });
  assert.deepEqual([a.sleepState('qq').asleep, a.initiativeView().sleep.night.wakeAt], [true, beijing(1, 7, 30)]);
});
