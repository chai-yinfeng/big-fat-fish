// What the QQ and WeChat bridges do alike, and where they differ on purpose, on the paths their own tests (capabilities/
// qq/test, capabilities/wechat/test) do not reach.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bench, privateStream, groupOf, PEOPLE } from './bridges.fixture.js';
import { DECLINE_MARK } from '../conversation/executor.js';
import { PACING } from './pacing.js';

const SHORT = 'MOCK 早上好', LONG = Array.from({ length: 5 }, (_, i) => `MOCK 第${i}段话`).join('\n\n');
/** The same test on both channels: `is(qq, wechat)` picks what each is expected to do where they differ. */
function both(name, options, run) {
  for (const kind of ['qq', 'wechat']) test(`${kind}: ${name}`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridges-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const f = await bench(kind, { dir, ...options });
    await run(Object.assign(f, { people: PEOPLE[kind], is: (qq, wechat) => kind === 'qq' ? qq : wechat, turn: () => f.advance(PACING.burstMaxWaitMs) }));
  });
}
/** What Authority hands out for her in a private conversation. */
const morning = streamId => ({ kind: 'morning', streamId, text: '夜里的消息：\nMOCK 睡了吗', evidence: [{ ref: 'night-1', eventId: 'night-event-1', role: 'user' }] });
const timed = (streamId, extra) => ({ kind: 'timed', streamId, event: 'MOCK 到点了', remind: 'MOCK 喝水', sourceEventId: 'event-1', ...extra });
const REMINDED = '到点了，你之前让我提醒：MOCK 喝水';

both('a message Authority gives no usable scope for, or whose scope is gone when its turn begins, is not answered', {}, async f => {
  f.on.context = () => ({ memoryEpoch: null });
  await f.say(f.people.owner, 'MOCK 一'); await f.turn();
  assert.deepEqual(f.statuses(), ['failed']);
  f.on.context = () => ({});
  await f.say(f.people.owner, 'MOCK 二'); f.on.epoch = 1; await f.turn();
  await f.say(f.people.owner, 'MOCK 三'); f.world.paused = true; await f.turn(); f.world.paused = false;
  await f.say(f.people.owner, 'MOCK 四'); f.on.fail.context = () => new Error('MOCK_DOWN'); await f.turn();
  assert.deepEqual(f.statuses(), ['failed', 'paused', 'paused', 'failed']);
  assert.deepEqual([f.of('authority', 'observe').length, f.of('executor').length, f.sends().length, Object.keys(f.bridge.turns.pending).length], [0, 0, 0, 0]);
});

both('a message Authority does not file ends its turn: nothing is asked and nothing is sent', {}, async f => {
  f.on.observe = () => ({ observationId: undefined });
  await f.say(f.people.owner, 'MOCK 一'); await f.turn();
  assert.deepEqual([f.statuses(), f.of('executor').length, f.sends().length], [['failed'], 0, 0]);
  assert.ok(f.logs.some(line => line === `${f.kind} turn ended: failed - ${f.kind.toUpperCase()}_OBSERVATION_UNAVAILABLE`));
});

both('a forgotten message leaves its turn and the rest is answered; alone, nothing is asked', {}, async f => {
  f.on.observe = value => value.text === 'MOCK 忘掉' ? { forgotten: true } : {};
  await f.say(f.people.owner, 'MOCK 忘掉'); await f.say(f.people.owner, 'MOCK 留下'); await f.turn();
  assert.deepEqual([f.statuses(), f.of('executor', 'execute').length], [['forgotten', 'sent'], 1]);
  assert.ok(!f.of('executor', 'execute')[0].input.text.includes('忘掉'));
  await f.say(f.people.owner, 'MOCK 忘掉'); await f.turn();
  assert.deepEqual([f.statuses().at(-1), f.of('executor', 'execute').length], ['forgotten', 1]);
});

both('her delivered words Authority could not take: the message stays sent, the record says so', {}, async f => {
  f.on.fail.observe = value => value.role === 'assistant' ? new Error('MOCK_DOWN') : null;
  await f.say(f.people.owner, 'MOCK 一'); await f.turn();
  assert.deepEqual([f.statuses(), f.sends().length, Object.values(f.stored().records)[0].unobserved], [['sent_unobserved'], 1, true]);
  // A run she starts says `sent`: Authority knows no other word for it.
  assert.equal((await f.initiate({ id: 'a', kind: 'proactive', streamId: privateStream(f.kind, f.people.owner) })).status, 'sent');
});

both('a send whose outcome is not known ends the reply: the rest stays unsent, nothing is sent again, not even after a restart', {}, async f => {
  f.on.reply = () => LONG; let count = 0;
  f.on.send = () => ++count === 2 ? 'unknown' : 'sent';
  await f.say(f.people.owner, 'MOCK 一'); await f.turn();
  assert.deepEqual([f.statuses(), f.sends().length], [['partial_unknown'], 2]);
  assert.deepEqual(f.of('executor', 'delivered')[0].delivery.parts.map(part => part.status), ['sent', 'unknown', 'unsent']);
  const before = f.sends().length;
  await f.start(); await f.turn();
  assert.equal(f.sends().length, before);
});

both('the same in a run she starts: QQ reports `unknown`, WeChat `partial`', {}, async f => {
  f.on.reply = () => LONG; let count = 0;
  f.on.send = () => ++count === 2 ? 'unknown' : 'sent';
  assert.equal((await f.initiate({ id: 'a', kind: 'proactive', streamId: privateStream(f.kind, f.people.owner) })).status, f.is('unknown', 'partial'));
  assert.deepEqual([f.of('authority', 'initiationAck').at(-1).outcome, f.sends().length], [f.is('unknown', 'partial'), 2]);
});

both('a reply with nothing to send', {}, async f => {
  f.on.reply = () => '[表情:开心]';
  await f.say(f.people.owner, 'MOCK 一'); await f.turn();
  assert.deepEqual([f.statuses(), f.sends().length], [[f.is('sent', 'failed')], 0]);
  assert.deepEqual(f.of('executor', 'delivered').map(row => row.delivery.parts), [[{ kind: 'sticker', status: 'unsent', marker: '[表情:开心]', ...f.is({}, { reason: 'none' }) }]]);
  assert.equal((await f.initiate({ id: 'a', kind: 'proactive', streamId: privateStream(f.kind, f.people.owner) })).status, 'failed');
  // A timed turn says its fixed line instead; only WeChat reports what the empty reply came to.
  const reports = f.of('executor', 'delivered').length;
  assert.equal((await f.initiate({ id: 'b', ...timed(privateStream(f.kind, f.people.owner)) })).status, 'reminded');
  assert.deepEqual([f.sends(), f.of('executor', 'delivered').length - reports], [[REMINDED], f.is(0, 1)]);
});

both('a timed turn that fails or is stopped by the daily cap says its fixed line, once; with the world paused it says nothing', {}, async f => {
  const streamId = privateStream(f.kind, f.people.friend);
  await f.initiate({ id: 'admit', ...timed(streamId) }); const before = f.sends().length;
  f.on.reply = () => Object.assign(new Error('BUDGET_EXHAUSTED'), { code: 'BUDGET_EXHAUSTED' });
  assert.equal((await f.initiate({ id: 'a', ...timed(streamId, { mustSpeak: true }) })).status, 'reminded');
  f.on.reply = () => LONG + '\n\n' + LONG; f.on.send = () => 'unknown';
  assert.equal((await f.initiate({ id: 'b', ...timed(streamId) })).status, 'unknown');
  f.on.reply = () => DECLINE_MARK;
  assert.equal((await f.initiate({ id: 'c', ...timed(streamId, { mustSpeak: true }) })).status, 'unknown');
  assert.equal((await f.initiate({ id: 'd', ...timed(streamId) })).status, 'declined');
  f.on.reply = () => Object.assign(new Error('WORLD_PAUSED'), { code: 'WORLD_PAUSED' });
  assert.equal((await f.initiate({ id: 'e', ...timed(streamId, { mustSpeak: true }) })).status, 'dropped:paused');
  assert.deepEqual(f.sends().slice(before).filter(line => line === REMINDED).length, 2);
  // The fixed line is not her speech: it is not observed.
  assert.ok(!f.of('authority', 'observe').some(value => value.text.includes(REMINDED)));
});

both('what no longer holds when a run is handed out drops it, before anything is asked', {}, async f => {
  const streamId = privateStream(f.kind, f.people.owner), outcome = async value => (await f.initiate(value)).status, wake = { kind: 'wake', streamId: `${f.kind}:self`, briefing: 'MOCK 醒来' };
  const kinds = [{ kind: 'proactive', streamId }, morning(streamId), timed(streamId), wake];
  for (const [index, value] of kinds.entries()) {
    assert.equal(await outcome({ id: 'late' + index, ...value, expiresAt: f.now }), 'dropped:expired');
    assert.equal(await outcome({ id: 'epoch' + index, ...value, memoryEpoch: 7 }), 'dropped:epoch');
    assert.equal(await outcome({ id: 'target' + index, ...value, streamId: 'mock:nobody' }), 'dropped:target');
    f.world.paused = true;
    assert.equal(await outcome({ id: 'paused' + index, ...value }), 'dropped:paused');
    f.world.paused = false;
  }
  assert.equal(await outcome({ id: 'what', kind: 'mock', streamId }), 'dropped:unsupported');
  assert.equal(await outcome({ id: 'event', kind: 'proactive', streamId, event: '' }), 'dropped:target');
  f.on.fail.context = () => new Error('MOCK_DOWN');
  assert.equal(await outcome({ id: 'down', kind: 'proactive', streamId }), 'failed');
  assert.deepEqual([f.of('executor').length, f.sends().length, f.of('authority', 'initiationAck').length], [0, 0, 19]);
});

both('her morning and her wake-up run once each; the wake-up says nothing to anybody', {}, async f => {
  const streamId = privateStream(f.kind, f.people.friend);
  f.on.reply = () => SHORT;
  assert.equal((await f.initiate({ id: 'a', ...morning(streamId) })).status, 'sent');
  await f.initiate({ id: 'a', ...morning(streamId) });
  assert.deepEqual(f.of('executor', 'execute').map(({ input, timeoutMs }) => [input.morning, input.text, timeoutMs]), [[true, '夜里的消息：\nMOCK 睡了吗', 120000]]);
  assert.equal((await f.initiate({ id: 'b', kind: 'wake', streamId: `${f.kind}:self`, briefing: 'MOCK 醒来', timeoutMs: 600000, workspaceClear: true })).status, 'done');
  assert.deepEqual(f.of('executor', 'execute').at(-1), { scope: { streamId: `${f.kind}:self`, memoryEpoch: 0 }, requestId: `${f.kind}:init:b`, input: { text: 'MOCK 醒来', wake: true, workspaceClear: true }, timeoutMs: 600000 });
  assert.deepEqual([f.sends(), f.of('executor', 'delivered').length], [[SHORT], 1]);
});

both('a report Authority could not take is made again; one it refuses is final', {}, async f => {
  const streamId = privateStream(f.kind, f.people.owner), acks = () => f.of('authority', 'initiationAck').length;
  f.on.fail.initiationAck = () => new Error('MOCK_DOWN');
  await f.initiate({ id: 'a', kind: 'proactive', streamId }); assert.equal(acks(), 1);
  f.on.fail.initiationAck = () => Object.assign(new Error('MOCK_SETTLED'), { status: 409 });
  await f.bridge.pollInitiations(); await f.bridge.pollInitiations(); assert.equal(acks(), 2);
});

both('a group call: the lines before it are shown and recorded once, the reply goes out as at most replyMaxMessages messages', {}, async f => {
  await f.groupSay(f.people.friend, 'MOCK 天气不错');
  f.on.reply = () => LONG;
  await f.groupSay(f.people.other, '大肥鱼你说呢'); await f.turn();
  const [{ input, scope, timeoutMs }] = f.of('executor', 'execute');
  assert.deepEqual([scope.streamId, input.group, input.evidence.length, input.queryText, timeoutMs], [groupOf(f.kind), true, 2, '大肥鱼你说呢', 120000]);
  assert.equal(f.sends().length, 2); assert.ok(f.sends()[1].includes('\n'));
  assert.deepEqual([f.statuses(), f.of('authority', 'observe').map(value => value.role)], [['sent'], ['user', 'user', 'assistant', 'assistant']]);
  assert.deepEqual(f.stored().groupTurns.counts, { [groupOf(f.kind)]: 1 });
  // Shown once: the next call does not bring them again.
  await f.groupSay(f.people.other, '大肥鱼再说一句'); await f.turn();
  assert.ok(!f.of('executor', 'execute')[1].input.text.includes('天气'));
});

both('a group turn that cannot be run keeps the call as a line for the next one, recorded once', {}, async f => {
  f.on.labels = () => ({ labels: {} });
  await f.groupSay(f.people.friend, '大肥鱼一'); await f.turn();
  assert.ok(f.logs.includes(`${f.kind} group turn ended: failed - ${f.kind.toUpperCase()}_GROUP_MEMBERS`));
  f.on.labels = null; f.on.reply = () => new Error('MOCK_DOWN');
  await f.groupSay(f.people.friend, '大肥鱼二'); await f.turn();
  f.on.reply = () => SHORT;
  await f.groupSay(f.people.friend, '大肥鱼三'); await f.turn();
  assert.deepEqual(f.statuses(), ['failed', 'failed', 'sent']);
  assert.deepEqual(f.of('authority', 'observe').map(value => value.text), ['大肥鱼一', '大肥鱼二', '大肥鱼三', SHORT]);
  for (const word of ['一', '二', '三']) assert.ok(f.of('executor', 'execute').at(-1).input.text.includes('大肥鱼' + word));
});

both('a group turn stopped after her reply (the memory moved on, or the group is switched off) says nothing', {}, async f => {
  f.on.reply = () => { f.on.epoch++; return SHORT; };
  await f.groupSay(f.people.friend, '大肥鱼一'); await f.turn();
  f.on.reply = () => SHORT;
  await f.groupSay(f.people.friend, '大肥鱼二'); f.on.enabled = false; await f.turn();
  assert.deepEqual([f.statuses(), f.sends().length], [['paused', 'failed'], 0]);
  await f.groupSay(f.people.friend, '大肥鱼三');
  assert.deepEqual([f.statuses().at(-1), f.bridge.groups.size], ['dropped:disabled', 0]);
});

both('the hourly limit of messages to a group', {}, async f => {
  f.bridge.groupSettings = { ...f.bridge.groupSettings, perGroupMessagesPerHour: 1 };
  f.on.reply = () => LONG;
  await f.groupSay(f.people.friend, '大肥鱼一'); await f.turn();
  await f.groupSay(f.people.friend, '大肥鱼二'); await f.turn();
  // The message over the limit stays unsent: QQ calls that turn `partial`, WeChat `sent`.
  assert.deepEqual([f.statuses(), f.sends().length], [[f.is('partial', 'sent'), 'limited'], 1]);
  assert.deepEqual(f.of('executor', 'delivered')[0].delivery.parts.map(part => part.status), ['sent', 'unsent']);
});

both('a forgotten call in a group turn', {}, async f => {
  f.on.observe = value => value.text === '大肥鱼忘掉' ? { forgotten: true } : {};
  await f.groupSay(f.people.friend, '大肥鱼忘掉'); await f.groupSay(f.people.other, '大肥鱼留下'); await f.turn();
  assert.ok(!f.of('executor', 'execute')[0].input.text.includes('忘掉'));
  assert.deepEqual(f.statuses(), ['forgotten', 'sent']);
  await f.groupSay(f.people.friend, '大肥鱼忘掉'); await f.turn();
  assert.deepEqual([f.statuses().at(-1), f.of('executor', 'execute').length], ['forgotten', 1]);
});

both('what was forgotten does not stay among the lines of a group: a call or not, whether the turn was answered, failed or was dropped', {}, async f => {
  const kept = () => [...f.bridge.groups.values()][0].buffer.lines.map(line => line.text), forgotten = value => ({ forgotten: value.text.includes('忘掉') });
  f.on.observe = forgotten;
  await f.groupSay(f.people.friend, 'MOCK 忘掉一'); await f.groupSay(f.people.other, '大肥鱼一'); await f.turn();
  assert.deepEqual([f.statuses(), kept()], [['sent'], []]);
  // Every call forgotten: the lines before it that were not stay for a later turn.
  await f.groupSay(f.people.friend, 'MOCK 忘掉二'); await f.groupSay(f.people.other, 'MOCK 留下'); await f.groupSay(f.people.other, '大肥鱼忘掉'); await f.turn();
  assert.deepEqual([f.statuses().at(-1), kept()], ['forgotten', ['MOCK 留下']]);
  // A turn that fails puts back the calls she never had, not a forgotten one.
  f.on.reply = () => new Error('MOCK_DOWN');
  await f.groupSay(f.people.friend, '大肥鱼忘掉'); await f.groupSay(f.people.other, '大肥鱼二'); await f.turn();
  assert.deepEqual([f.statuses().slice(-2), kept()], [['forgotten', 'failed'], ['MOCK 留下', '大肥鱼二']]);
  assert.ok(f.of('executor', 'execute').every(request => !request.input.text.includes('忘掉')));
});

both('the last of two calls forgotten: the reply belongs to the one that is left, whose record keeps the receipts', {}, async f => {
  f.on.observe = value => ({ forgotten: value.text === '大肥鱼忘掉' }); f.on.reply = () => 'MOCK 一\n\nMOCK 二';
  await f.groupSay(f.people.friend, '大肥鱼留下'); await f.groupSay(f.people.other, '大肥鱼忘掉'); await f.turn();
  const [[id, left], [, gone]] = Object.entries(f.bridge.state.records);
  assert.deepEqual([left.status, left.receipts.length, gone.status, gone.receipts, f.sends().length], ['sent', 2, 'forgotten', undefined, 2]);
  assert.equal(f.of('executor', 'execute')[0].requestId, id);
});

both('a forget while a group turn runs that then fails: nothing of that turn comes back as a line', {}, async f => {
  f.on.reply = () => { f.bridge.forgetDispatch({ sourceEvents: [] }); return new Error('MOCK_DOWN'); };
  await f.groupSay(f.people.friend, 'MOCK 天气'); await f.groupSay(f.people.other, '大肥鱼一'); await f.turn();
  assert.deepEqual([...f.bridge.groups.values()][0].buffer.lines, []);
});

both('the daily cap in a group and in private: silence, and only the private turn is told to Authority', {}, async f => {
  f.on.reply = () => Object.assign(new Error('BUDGET_EXHAUSTED'), { code: 'BUDGET_EXHAUSTED' });
  await f.groupSay(f.people.friend, '大肥鱼一'); await f.turn();
  await f.say(f.people.friend, 'MOCK 一'); await f.turn(); await f.say(f.people.friend, 'MOCK 二'); await f.turn();
  assert.deepEqual([f.statuses(), f.sends().length], [['budget_restricted', 'budget_exhausted', 'budget_exhausted'], 0]);
  assert.deepEqual(f.of('authority', 'limitsHit'), [{ streamId: privateStream(f.kind, f.people.friend), kind: 'budget_exhausted' }]);
  // The reason is logged and kept with the record on WeChat only.
  assert.deepEqual(f.logs.filter(line => line.includes(' turn ended: budget_exhausted')).length, f.is(0, 2));
});
