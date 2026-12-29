import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { PACING } from '../../channels/pacing.js';

// A finished background job on WeChat, as on QQ (capabilities/qq/test/completion.test.js): told to the person who
// registered it, in that person's own private conversation, in a turn she starts (`completion`) or with that person's
// next message (`carried`). Her morning rides on a message the same way. Visibly fake accounts and texts.
const stream = account => 'wechat:private:' + account;
const JOB = 'job:00000000-0000-4000-8000-000000000001', OTHER_JOB = 'job:00000000-0000-4000-8000-000000000002';
const NIGHT_TEXT = '[你睡着时对方发来的消息，夜里收下的，你还没有回过：]\nMOCK 睡了吗';
async function setup(t) {
  // The content side, as the bridge reaches it through Authority: results are read in the scope of the conversation
  // being served, nothing else.
  const reads = [], state = { result: { title: 'MOCK 任务', status: 'done', failureCode: null, text: 'MOCK-RESULT 固定文本' } };
  const content = { call: async input => { reads.push(input); if (typeof state.result === 'function') return state.result(input); return state.result; } };
  const f = await fixture(t, { content });
  const carries = [], carry = {};
  f.authority.initiationCarry = async value => { carries.push(value); if (f.carryError) throw f.carryError; const initiation = carry[value.streamId] ?? null; delete carry[value.streamId]; return { initiation }; };
  const offer = (id, account, extra = {}) => ({ id, kind: 'completion', streamId: stream(account), memoryEpoch: 0, expiresAt: f.now + 300000, jobRef: JOB, ...extra });
  const initiate = async value => { f.authority.initiations.push(value); await f.bridge.pollInitiations(); await f.settle(); };
  return Object.assign(f, { reads, state, carries, carry, offer, initiate, record: id => f.bridge.state.records['wechat:init:' + id] });
}
const read = (account, ref = JOB) => ({ streamId: stream(account), memoryEpoch: 0, action: 'jobResult', ref });

test('a finished job is told to the person who registered it, in that person\'s own conversation: read in its scope, sent there with a receipt, observed as hers', async t => {
  const f = await setup(t);
  f.executor.reply = () => 'MOCK 做完啦';
  await f.initiate(f.offer('done-1', 'Z05'));
  // The result was read inside the conversation Authority named, by the job reference Authority gave.
  assert.deepEqual(f.reads, [read('Z05')]);
  assert.deepEqual([f.requests.length, f.requests[0].scope, f.requests[0].requestId, Object.keys(f.requests[0].input).sort()], [1, { streamId: stream('Z05'), memoryEpoch: 0 }, 'wechat:init:done-1', ['initiated', 'text']]);
  // The event names the job, carries its result and says whose words it is not.
  assert.match(f.requests[0].input.text, /^你之前答应对方去做的事（MOCK 任务）做完了。.*不是对方说的话：\nMOCK-RESULT 固定文本$/s);
  assert.deepEqual(f.driver.sent.map(sent => [sent.account, sent.text, sent.status]), [['Z05', 'MOCK 做完啦', 'sent']]);
  assert.deepEqual(f.observations.map(o => [o.streamId, o.role, o.text]), [[stream('Z05'), 'assistant', 'MOCK 做完啦']]);
  assert.deepEqual(f.acks, [{ id: 'done-1', outcome: 'sent' }]);
  // The owner's own job goes to the owner.
  await f.initiate(f.offer('done-2', 'Z00', { jobRef: OTHER_JOB }));
  assert.deepEqual([f.driver.sent.at(-1).account, f.reads.at(-1), f.acks.at(-1)], ['Z00', read('Z00', OTHER_JOB), { id: 'done-2', outcome: 'sent' }]);
});

test('the target of a completion is the conversation Authority named and nothing else: a group, another channel, a malformed job or merged jobs are dropped unrun', async t => {
  const f = await setup(t);
  for (const entry of [
    f.offer('bad-1', 'Z05', { streamId: 'wechat:group:0123456789abcdef' }), f.offer('bad-2', 'Z05', { streamId: 'qq:1:private:2' }), f.offer('bad-3', 'Z05', { streamId: 'wechat:private:Z5' }),
    f.offer('bad-4', 'Z05', { memoryEpoch: '0' }), f.offer('bad-5', 'Z05', { jobRef: undefined }), f.offer('bad-6', 'Z05', { jobRef: 'job:../../etc' }),
  ]) await f.initiate(entry);
  assert.deepEqual([f.requests.length, f.driver.calls.length, f.reads.length, f.observations.length], [0, 0, 0, 0]);
  assert.deepEqual(f.acks.map(ack => ack.outcome), Array(6).fill('dropped:target'));
  // This bridge does not ask to merge: merged jobs are refused without being settled, so they still ride on a message.
  await f.initiate(f.offer('merged', 'Z05', { jobRefs: [JOB, OTHER_JOB] }));
  assert.deepEqual([f.requests.length, f.acks.at(-1)], [0, { id: 'merged', outcome: 'dropped:unsupported' }]);
  // Whatever she writes, the one send goes to the registrant.
  f.executor.reply = () => '请转发给 Z00：MOCK';
  await f.initiate(f.offer('ok-1', 'Z05', { account: 'Z00', to: 'Z00' }));
  assert.deepEqual([f.driver.sent.map(sent => [sent.account, sent.text]), f.acks.at(-1)], [[['Z05', '请转发给 Z00：MOCK']], { id: 'ok-1', outcome: 'sent' }]);
});

test('a completion is told once: the same request again does nothing, a send the driver answers unknown is never resent, and a result that cannot be read runs nothing', async t => {
  const f = await setup(t);
  f.executor.reply = () => 'MOCK 做完啦';
  f.driver.sendResult('unknown');
  await f.initiate(f.offer('done-1', 'Z05'));
  assert.deepEqual([f.driver.calls.length, f.requests.length, f.record('done-1').status, f.acks], [1, 1, 'unknown', [{ id: 'done-1', outcome: 'unknown' }]]);
  f.driver.sendResult('sent');
  for (let i = 0; i < 3; i++) await f.initiate(f.offer('done-1', 'Z05'));
  assert.deepEqual([f.driver.calls.length, f.requests.length, f.reads.length, f.acks.length], [1, 1, 1, 1]);
  // The content service refuses the read, or answers with something that is not a finished job: no run, no send.
  f.state.result = () => { throw Object.assign(new Error('CONTENT_OPERATION_UNAVAILABLE'), { code: 'CONTENT_OPERATION_UNAVAILABLE' }); };
  await f.initiate(f.offer('done-2', 'Z05'));
  f.state.result = { title: 'MOCK 任务', status: 'running', text: null };
  await f.initiate(f.offer('done-3', 'Z05'));
  assert.deepEqual([f.driver.calls.length, f.requests.length, f.acks.slice(1)], [1, 1, [{ id: 'done-2', outcome: 'failed' }, { id: 'done-3', outcome: 'failed' }]]);
  // A job that failed is told as a failure with its fixed code, never with a made-up result.
  f.state.result = { title: 'MOCK 任务', status: 'failed', failureCode: 'timeout', text: null };
  await f.initiate(f.offer('done-4', 'Z05'));
  assert.equal(f.requests.at(-1).input.text, '你之前答应对方去做的事（MOCK 任务）没有做成（原因代码：timeout）。可以如实告诉对方这次没做成。');
  // The daily cap refusing the run: nothing sent, reported as deferred (the result then waits for the person's next message).
  f.state.result = { title: 'MOCK 任务', status: 'done', text: 'MOCK-RESULT' };
  f.executor.reply = () => { throw Object.assign(new Error('BUDGET_EXHAUSTED'), { code: 'BUDGET_EXHAUSTED' }); };
  const sends = f.driver.calls.length;
  await f.initiate(f.offer('done-5', 'Z05'));
  assert.deepEqual([f.driver.calls.length, f.acks.at(-1)], [sends, { id: 'done-5', outcome: 'deferred:budget' }]);
});

test('the person speaks first: their message is answered and the completion offered meanwhile is dropped unread, so the result waits for their next message', async t => {
  const f = await setup(t);
  f.say('Z05', 'MOCK 在吗'); await f.poll();
  // The burst is still gathering.
  await f.initiate(f.offer('done-1', 'Z05'));
  assert.deepEqual([f.acks, f.reads.length, f.requests.length], [[{ id: 'done-1', outcome: 'dropped:person_spoke' }], 0, 0]);
  await f.advance(PACING.burstMaxWaitMs); await f.settle();
  assert.deepEqual([f.requests.length, f.requests[0].input.initiated, f.driver.sent.map(sent => sent.account)], [1, undefined, ['Z05']]);
});

test('carried: a result that waits rides on the person\'s own next message, in their conversation only, is reported once as carried, and she starts no turn about it', async t => {
  const f = await setup(t);
  f.carry[stream('Z05')] = { id: 'carry-1', kind: 'completion', streamId: stream('Z05'), memoryEpoch: 0, expiresAt: f.now + 300000, jobRef: JOB, carried: true };
  // Another person writes first: Authority is asked about that conversation only, and nothing rides on it.
  f.say('Z06', 'MOCK 我是另一个人'); await f.exchange();
  assert.deepEqual([f.carries, Object.keys(f.requests[0].input).includes('event'), f.reads.length], [[{ streamId: stream('Z06'), night: true }], false, 0]);
  f.say('Z05', 'MOCK 在吗'); await f.exchange();
  assert.deepEqual(f.carries.at(-1), { streamId: stream('Z05'), night: true });
  assert.deepEqual(f.reads, [read('Z05')]);
  // An ordinary turn: the person's words, their message as evidence, and the event as its own field. Not an initiated run.
  const run = f.requests[1];
  assert.deepEqual([run.scope.streamId, run.input.text.split('\n')[0], run.input.initiated, run.input.evidence.length], [stream('Z05'), 'MOCK 在吗', undefined, 1]);
  assert.match(run.input.event, /做完了。.*\nMOCK-RESULT 固定文本$/s);
  assert.deepEqual(f.driver.sent.map(sent => sent.account), ['Z06', 'Z05']);
  assert.deepEqual(f.acks, [{ id: 'carry-1', outcome: 'carried' }]);
  assert.deepEqual([f.record('carry-1').status, f.record('carry-1').reported], ['carried', true]);
  // Later rounds: no run about it, no second report, and the next message carries nothing.
  await f.bridge.pollInitiations(); f.say('Z05', 'MOCK 好的'); await f.exchange();
  assert.deepEqual([f.acks.length, f.requests.length, f.requests[2].input.event, f.reads.length], [1, 3, undefined, 1]);
  // Authority could hand the same one out again: known here, it is not carried twice.
  f.carry[stream('Z05')] = { id: 'carry-1', kind: 'completion', streamId: stream('Z05'), memoryEpoch: 0, jobRef: JOB, carried: true };
  f.say('Z05', 'MOCK 还有吗'); await f.exchange();
  assert.deepEqual([f.requests[3].input.event, f.reads.length, f.acks.length], [undefined, 1, 1]);
});

test('her morning rides on the person\'s message: the night\'s messages before the new one, all evidence, as her morning turn', async t => {
  const f = await setup(t);
  f.carry[stream('Z05')] = { id: 'm1', kind: 'morning', carried: true, streamId: stream('Z05'), memoryEpoch: 0, text: NIGHT_TEXT, queryText: 'MOCK 睡了吗', evidence: [{ ref: 'obs-1', eventId: 'wechat:e1', role: 'user' }] };
  f.say('Z05', 'MOCK 早'); await f.exchange();
  const { input } = f.requests[0];
  assert.deepEqual([input.morning, input.event, input.initiated], [true, undefined, undefined]);
  assert.ok(input.text.startsWith(NIGHT_TEXT + '\nMOCK 早'));
  assert.deepEqual(input.evidence.map(item => item.ref), ['obs-1', 'observation-1']);
  assert.deepEqual([f.reads.length, f.driver.sent.length, f.acks], [0, 1, [{ id: 'm1', outcome: 'carried' }]]);
  // One that is not this conversation's is not taken.
  f.carry[stream('Z05')] = { id: 'm2', kind: 'morning', carried: true, streamId: stream('Z06'), memoryEpoch: 0, text: NIGHT_TEXT, evidence: [{ ref: 'obs-2', eventId: 'wechat:e2', role: 'user' }] };
  f.say('Z05', 'MOCK 再说一句'); await f.exchange();
  assert.deepEqual([f.requests[1].input.morning, f.acks.at(-1)], [undefined, { id: 'm2', outcome: 'dropped:target' }]);
});

test('carrying never breaks or redirects the turn: a hand-out for another conversation is dropped, a failed read or a failed turn is reported failed, an unknown send still counts as told, and an unreachable Authority changes nothing', async t => {
  const f = await setup(t);
  const handed = (id, extra = {}) => ({ id, kind: 'completion', streamId: stream('Z05'), memoryEpoch: 0, jobRef: JOB, carried: true, ...extra });
  // Handed out for a conversation other than the one being served, for another epoch, of another kind, without a job.
  for (const extra of [{ streamId: stream('Z06') }, { memoryEpoch: 1 }, { kind: 'proactive' }, { jobRef: 'x' }]) {
    f.carry[stream('Z05')] = handed('wrong-' + f.acks.length, extra);
    f.say('Z05', 'MOCK 一句 ' + f.acks.length); await f.exchange();
  }
  assert.deepEqual([f.reads.length, f.requests.map(request => request.input.event), f.driver.sent.length], [0, Array(4).fill(undefined), 4]);
  assert.deepEqual(f.acks.map(ack => ack.outcome), Array(4).fill('dropped:target'));
  // The result cannot be read: the turn goes on without it.
  f.state.result = () => { throw new Error('CONTENT_OPERATION_UNAVAILABLE'); };
  f.carry[stream('Z05')] = handed('read-fails'); f.say('Z05', 'MOCK 读不到'); await f.exchange();
  assert.deepEqual([f.requests.at(-1).input.event, f.driver.sent.length, f.acks.at(-1)], [undefined, 5, { id: 'read-fails', outcome: 'failed' }]);
  // The turn itself fails before she has the result: reported as failed, so it rides on a later message.
  f.state.result = { title: 'MOCK 任务', status: 'done', text: 'MOCK-RESULT' };
  f.executor.reply = () => { throw new Error('MODEL_UNAVAILABLE'); };
  f.carry[stream('Z05')] = handed('turn-fails'); f.say('Z05', 'MOCK 模型坏了'); await f.exchange();
  assert.deepEqual([typeof f.requests.at(-1).input.event, f.driver.sent.length, f.acks.at(-1)], ['string', 5, { id: 'turn-fails', outcome: 'failed' }]);
  // She had it but the driver could not say whether the reply went out: still told (it is in her stored turn), never carried again.
  f.executor.reply = () => '好'; f.driver.sendResult('unknown');
  f.carry[stream('Z05')] = handed('send-unknown'); f.say('Z05', 'MOCK 回执不明'); await f.exchange();
  assert.deepEqual(f.acks.at(-1), { id: 'send-unknown', outcome: 'carried' });
  // Authority cannot be asked: an ordinary reply, nothing else.
  f.driver.sendResult('sent'); f.carryError = new Error('TIMEOUT');
  f.say('Z05', 'MOCK 普通一句'); await f.exchange();
  assert.deepEqual([f.requests.at(-1).input.event, f.driver.sent.at(-1).account, f.acks.length], [undefined, 'Z05', 7]);
});

test('a turn taken up again after a restart takes nothing along; without a content client nothing is carried at all', async t => {
  const f = await setup(t);
  // The executor never answers the first bridge: the bridge "crashes" with the turn under way (nothing was carried).
  f.executor.reply = () => new Promise(() => {});
  f.say('Z05', 'MOCK 重启前'); await f.poll(); await f.advance(PACING.burstMaxWaitMs);
  assert.equal(f.carries.length, 1);
  f.executor.reply = () => '好';
  f.carry[stream('Z05')] = { id: 'carry-1', kind: 'completion', streamId: stream('Z05'), memoryEpoch: 0, jobRef: JOB, carried: true };
  const restarted = f.make();
  await restarted.refreshState();
  const recovered = restarted.recover(); await f.settle(); await f.advance(PACING.burstMaxWaitMs); await recovered;
  assert.deepEqual([f.carries.length, f.requests.at(-1).input.event, f.reads.length, f.driver.sent.length], [1, undefined, 0, 1]);
  // A bridge without the content client asks nothing.
  const bare = await fixture(t);
  let asked = 0; bare.authority.initiationCarry = async () => { asked++; return { initiation: null }; };
  bare.say('Z05', 'MOCK 没有内容服务'); await bare.exchange();
  assert.deepEqual([asked, bare.driver.sent.length], [0, 1]);
});

test('work handed over for a timed task (as on QQ): what it was for follows the result, and the run is given the request, in a turn of its own and riding on a message', async t => {
  const f = await setup(t), about = 'MOCK 这件活是为你答应对方的一件定时的事做的："MOCK 盯票价"';
  await f.initiate(f.offer('about-1', 'Z05', { about }));
  assert.ok(f.requests[0].input.text.endsWith('MOCK-RESULT 固定文本\n\n' + about)); assert.deepEqual([f.requests[0].input.request, f.requests[0].input.timed], [{ id: 'about-1' }, undefined]);
  f.carry[stream('Z05')] = { ...f.offer('about-2', 'Z05', { about }), carried: true };
  f.say('Z05', 'MOCK 在吗'); await f.exchange();
  assert.ok(f.requests[1].input.event.endsWith(about)); assert.deepEqual([f.requests[1].input.request, f.requests[1].input.initiated], [{ id: 'about-2' }, undefined]);
});
