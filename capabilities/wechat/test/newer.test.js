// A reply is held back when the person said more before it went out (README "Before each message of a private reply").
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { sendIdOf } from '../bridge.js';
import { wechatRequestId } from '../source.js';
import { channel } from '../../channels/index.js';
import { NEWER_RETRIES } from '../../channels/turns.js';
import { PACING } from '../../channels/pacing.js';
import { splitReply } from '../../channels/split.js';

const OCR_LINE = channel('wechat').turnPolicy.ocr;
const STREAM = 'wechat:private:Z01';
const rid = event => wechatRequestId({ streamId: 'wechat:private:' + event.account, eventId: event.eventId });
const NEWER_LINE = '因为发之前对方又发来了新消息';
const LONG = '今天的天气真的很好，我们可以一起出去走一走，看看河边的风景。下午要是还有空的话，再去那家新开的书店坐一会儿吧。晚上回来我们一起做饭，你想吃什么都可以告诉我。';

/** The turn the held one hands over to: the burst of the new messages, run once its wait is over. */
async function next(f) {
  const burst = f.bridge.bursts.get(STREAM);
  assert.ok(burst, 'the new messages wait as the next burst');
  await f.advance(PACING.burstMaxWaitMs);
  await burst.done; await f.settle();
}

test('newer messages before the first piece: nothing is sent, the turn is dropped:newer, and the next turn answers only the new messages', async t => {
  const f = await fixture(t);
  let said = null;
  // While she "reads and types" the first reply, the person writes again.
  f.hooks.sleep = async () => { if (!said) said = f.say('Z01', '还有一件事'); };
  f.executor.reply = request => request.input.text.includes('还有一件事') ? '都看到了' : '收到';
  const first = f.say('Z01', '在吗');
  await f.exchange();
  assert.equal(f.bridge.state.records[rid(first)].status, 'dropped:newer');
  assert.deepEqual(f.driver.sent, []);
  assert.deepEqual(f.delivered[0].delivery.parts, [{ kind: 'text', status: 'unsent', chars: 2, reason: 'newer' }]);
  // Her held words are observed as hers with why they did not go out (never as said).
  const held = f.observations.find(o => o.eventId === 'wechat:undelivered:' + rid(first));
  assert.ok(held.text.startsWith('收到') && held.text.includes(NEWER_LINE), held.text);
  assert.ok(!f.observations.some(o => o.eventId.startsWith('wechat:sent:')));
  await next(f);
  assert.equal(f.requests.length, 2);
  // Only the new message: the first one and her held reply are in the conversation already.
  assert.equal(f.requests[1].input.text, `还有一件事\n${OCR_LINE}`);
  assert.deepEqual(f.requests[1].input.evidence.map(item => item.eventId), [said.eventId]);
  assert.deepEqual(f.driver.sent.map(s => s.text), ['都看到了']);
  assert.equal(f.bridge.state.records[rid(said)].status, 'sent');
  // The driver was asked to look too.
  assert.deepEqual(f.driver.calls.map(call => call.checkNewer === true), [true]);
  assert.equal(f.bridge.turns.newerCount(STREAM), 0);
});

test('the driver finds newer messages as it opens the chat: failed/newer_messages, nothing typed, the events are taken and the next turn answers', async t => {
  const f = await fixture(t);
  f.executor.reply = request => request.input.text.includes('二') ? '好的' : '收到';
  f.driver.newerOnce({ account: 'Z01', kind: 'text', text: '二', ocrConfidence: 0.95 });
  const first = f.say('Z01', '一');
  await f.exchange();
  const firstSend = sendIdOf(rid(first), 0);
  assert.equal(f.bridge.state.records[rid(first)].status, 'dropped:newer');
  assert.equal(f.bridge.state.sends[firstSend].status, 'failed');
  assert.deepEqual(f.delivered[0].delivery.parts, [{ kind: 'text', status: 'unsent', chars: 2, reason: 'newer' }]);
  await next(f);
  assert.deepEqual(f.driver.sent.map(s => s.text), ['好的']);
  assert.equal(f.requests[1].input.text, `二\n${OCR_LINE}`);
  // The held send id is never asked again; the new turn has its own.
  assert.equal(f.driver.calls.filter(call => call.sendId === firstSend).length, 1);
});

test('a split reply held mid-way: what went out stays delivered, the rest is unsent (partial:newer)', async t => {
  const f = await fixture(t);
  assert.equal(splitReply(LONG).length, 2);
  let sleeps = 0;
  // The second sleep is the pause before the second piece: the person writes then.
  f.hooks.sleep = async () => { if (++sleeps === 2) f.say('Z01', '等一下'); };
  f.executor.reply = request => request.input.text.includes('等一下') ? '嗯嗯' : LONG;
  const first = f.say('Z01', '周末做什么');
  await f.exchange();
  const [one, two] = splitReply(LONG);
  assert.equal(f.bridge.state.records[rid(first)].status, 'partial:newer');
  assert.deepEqual(f.driver.sent.map(s => s.text), [one]);
  assert.deepEqual(f.delivered[0].delivery.parts, [{ kind: 'text', status: 'sent', chars: one.length }, { kind: 'text', status: 'unsent', chars: two.length, reason: 'newer' }]);
  assert.ok(f.observations.some(o => o.eventId === 'wechat:sent:' + sendIdOf(rid(first), 0)));
  await next(f);
  assert.deepEqual(f.driver.sent.map(s => s.text), [one, '嗯嗯']);
});

test(`at most ${NEWER_RETRIES} turns in a row are held; the next goes all the same, without asking the driver to look, and the ceiling record says so`, async t => {
  const f = await fixture(t);
  let n = 0;
  // Before every first piece the person has said one more thing (three times).
  f.hooks.sleep = async () => { if (n < 3) f.say('Z01', `又一句${++n}`); };
  f.executor.reply = request => `回${f.requests.indexOf(request) + 1}`;
  f.say('Z01', '开头');
  await f.exchange();
  await next(f);
  await next(f);
  assert.deepEqual(Object.values(f.bridge.state.records).slice(0, 3).map(r => r.status), ['dropped:newer', 'dropped:newer', 'sent']);
  assert.deepEqual(f.driver.sent.map(s => s.text), ['回3']);
  assert.deepEqual(f.driver.calls.map(call => call.checkNewer === true), [false]);
  assert.ok(f.logs.some(line => line.startsWith(`ceiling reached: wechat.newer_retries retries=${NEWER_RETRIES} max=${NEWER_RETRIES}`)), f.logs.join('\n'));
  // The fourth message is answered by its own turn, which may be held again: the count started over.
  assert.equal(f.bridge.turns.newerCount(STREAM), 0);
  await next(f);
  assert.deepEqual(f.driver.sent.map(s => s.text), ['回3', '回4']);
  assert.deepEqual(Object.values(f.bridge.state.records).map(r => r.status), ['dropped:newer', 'dropped:newer', 'sent', 'sent']);
  assert.deepEqual(f.driver.calls.map(call => call.checkNewer === true), [false, true]);
});

test('a channel fact alone (a gap the bridge took) holds nothing back', async t => {
  const f = await fixture(t);
  f.executor.reply = () => '收到';
  // A gap is a fact of the conversation, not the person's words: the reply goes.
  f.hooks.sleep = async () => { f.send('Z01', 'gap'); };
  f.say('Z01', '一');
  await f.exchange();
  assert.deepEqual(f.driver.sent.map(s => s.text), ['收到']);
});
