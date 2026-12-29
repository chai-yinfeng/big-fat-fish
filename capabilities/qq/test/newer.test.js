// A private reply is held back when the person said more before it went out (README "the person said more").
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { QQBridge } from '../bridge.js';
import { PACING } from '../../channels/pacing.js';
import { splitReply } from '../../channels/split.js';
import { NEWER_RETRIES } from '../../channels/turns.js';

const NEWER_LINE = '因为发之前对方又发来了新消息';
const LONG = '今天的天气真的很好，我们可以一起出去走一走，看看河边的风景。下午要是还有空的话，再去那家新开的书店坐一会儿吧。晚上回来我们一起做饭，你想吃什么都可以告诉我。';

/** A bridge with a fake clock and burst timer; `hooks.sleep(ms)` runs in each pause before a message goes out. */
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-newer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const world = { paused: true, revision: 1 }, observations = [], sends = [], requests = [], delivered = [], logs = [], timers = new Map(), hooks = { sleep: null };
  let now = Date.parse('2026-11-18T06:00:00Z'), timerId = 0, messageId = 0, id = 0;
  const authority = { health: async () => ({ world }), context: async () => ({ entityId: 'entity:big-fat-fish', memoryEpoch: 0, world }) };
  const onebot = { call: async (action, args) => { if (action === 'get_login_info') return { user_id: 100 }; if (action === 'get_friend_list') return []; sends.push(args); return { message_id: 900 + ++messageId }; } };
  const executor = { execute: async request => { requests.push(request); return executor.reply ? executor.reply(request) : '好'; }, delivered: async value => { delivered.push(value); return true; } };
  const bridge = new QQBridge({ authority, onebot, executor, pacing: PACING, random: () => 0.5, sleep: async ms => { if (hooks.sleep) await hooks.sleep(ms); }, clock: () => now, log: line => logs.push(line),
    setTimer: (fn, ms) => { timers.set(++timerId, { fn, due: now + ms, ms }); return timerId; }, clearTimer: key => { timers.delete(key); },
    port: { observe: async value => { observations.push(value); return { observationId: 'observation-' + observations.length }; } },
    settingsFile: path.join(dir, 'settings.json'), stateFile: path.join(dir, 'state.json') });
  await bridge.connection(true); await bridge.configure({ expectedSelfId: '100', allowedCallerUID: '200' });
  world.paused = false; world.revision++;
  const event = text => ({ post_type: 'message', message_type: 'private', self_id: 100, user_id: 200, sender: { user_id: 200 }, message_id: ++id, time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text } }] });
  const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(setImmediate); };
  const turns = [];
  /** The person writes (the turn answering it is kept to be awaited). */
  const take = async raw => { const done = bridge.receive(raw); done.catch(() => {}); turns.push(done); await settle(); };
  const say = text => take(event(text));
  const poke = () => take({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke', self_id: 100, user_id: 200, target_id: 100, sender_id: 200, time: Math.floor(Date.now() / 1000) + ++id });
  const advance = async ms => {
    now += ms;
    for (const [key, timer] of [...timers].sort((a, b) => a[1].due - b[1].due)) if (timer.due <= now) { timers.delete(key); timer.fn(); }
    await settle();
  };
  /** Runs every burst there is, and those they hand over to, to their end. */
  const run = async () => { for (let i = 0; i < 6; i++) { await advance(PACING.burstMaxWaitMs); await settle(); } await Promise.all(turns); await settle(); };
  const texts = () => sends.map(send => send.message.map(segment => segment.data?.text ?? '').join(''));
  const records = () => Object.values(bridge.state.records).filter(record => !record.kind);
  return { bridge, observations, sends, requests, delivered, logs, hooks, executor, say, poke, run, texts, records };
}

test('newer messages before her reply: nothing is sent, the turn is dropped:newer, and the next turn answers only the new message', async t => {
  const f = await fixture(t);
  let said = false;
  f.hooks.sleep = async () => { if (!said) { said = true; await f.say('还有一件事'); } };
  f.executor.reply = request => request.input.text.includes('还有一件事') ? '都看到了' : '收到';
  await f.say('在吗');
  await f.run();
  assert.deepEqual(f.texts(), ['都看到了']);
  assert.deepEqual(f.records().map(r => r.status), ['dropped:newer', 'sent']);
  assert.deepEqual(f.requests.map(r => r.input.text), ['在吗', '还有一件事']);
  assert.deepEqual(f.requests[1].input.evidence.length, 1);
  assert.deepEqual(f.delivered[0].delivery.parts, [{ kind: 'text', status: 'unsent', chars: 2, reason: 'newer' }]);
  const held = f.observations.find(o => o.eventId === 'qq:undelivered:' + f.delivered[0].requestId);
  assert.ok(held && held.text.startsWith('收到') && held.text.includes(NEWER_LINE), held?.text);
  assert.equal(f.bridge.turns.newerCount(f.requests[0].scope.streamId), 0);
});

test('a split reply held mid-way: the first message stays delivered, the rest is unsent (partial:newer)', async t => {
  const f = await fixture(t);
  const [one, two] = splitReply(LONG);
  assert.ok(two);
  let sleeps = 0;
  f.hooks.sleep = async () => { if (++sleeps === 2) await f.say('等一下'); };
  f.executor.reply = request => request.input.text.includes('等一下') ? '嗯嗯' : LONG;
  await f.say('周末做什么');
  await f.run();
  assert.deepEqual(f.texts(), [one, '嗯嗯']);
  assert.deepEqual(f.records().map(r => r.status), ['partial:newer', 'sent']);
  assert.deepEqual(f.delivered[0].delivery.parts, [{ kind: 'text', status: 'sent', chars: one.length }, { kind: 'text', status: 'unsent', chars: two.length, reason: 'newer' }]);
});

test(`at most ${NEWER_RETRIES} turns in a row are held; the next goes all the same and the ceiling record says so`, async t => {
  const f = await fixture(t);
  let n = 0;
  f.hooks.sleep = async () => { if (n < 3) await f.say(`又一句${++n}`); };
  f.executor.reply = request => `回${f.requests.indexOf(request) + 1}`;
  await f.say('开头');
  await f.run();
  assert.deepEqual(f.records().map(r => r.status), ['dropped:newer', 'dropped:newer', 'sent', 'sent']);
  assert.deepEqual(f.texts(), ['回3', '回4']);
  assert.ok(f.logs.some(line => line.startsWith(`ceiling reached: qq.newer_retries retries=${NEWER_RETRIES} max=${NEWER_RETRIES}`)), f.logs.join('\n'));
});

test('a poke is not words: it holds nothing back', async t => {
  const f = await fixture(t);
  let poked = false;
  f.hooks.sleep = async () => { if (!poked) { poked = true; await f.poke(); } };
  f.executor.reply = () => '收到';
  await f.say('在吗');
  await f.run();
  assert.equal(f.texts()[0], '收到');
  assert.equal(f.records()[0].status, 'sent');
});
