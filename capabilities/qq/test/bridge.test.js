import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { QQBridge } from '../bridge.js';
import { PACING } from '../../channels/pacing.js';
import { qqRequestId } from '../worker-route.js';
import { unreadLine, observationFromOneBot } from '../source.js';

// No burst wait (each message is its own turn unless they arrive together) and a fixed random source.
const QUICK = { pacing: { ...PACING, burstQuietMs: 0, burstMaxWaitMs: 0 }, random: () => 0.5 };

async function fixture(t, sendError = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-bridge-'));
  t.after(() => { assert.ok(fs.realpathSync(dir).startsWith(fs.realpathSync(os.tmpdir()) + path.sep + 'qq-bridge-')); fs.rmSync(dir, { recursive: true }); });
  const world = { paused: true, revision: 1 }, observations = [], sends = []; let executions = 0;
  const authority = { health: async () => ({ world }), context: async () => ({ entityId: 'entity:big-fat-fish', memoryEpoch: 0, world }) };
  const onebot = { call: async (action, args) => { if (action === 'get_login_info') return { user_id: 100 }; if (action === 'get_friend_list') return []; sends.push(args); if (sendError) throw new Error('NO_RECEIPT'); return { message_id: 99 }; } };
  const bridge = new QQBridge({ ...QUICK, sleep: async () => {}, authority, port: { observe: async value => { observations.push(value); return { observationId: 'observation-' + observations.length }; } }, onebot, settingsFile: path.join(dir, 'settings.json'), stateFile: path.join(dir, 'state.json'), executor: { execute: async () => { executions++; return '[CQ:file,file=/secret] just text'; } } });
  await bridge.connection(true); await bridge.configure({ expectedSelfId: '100', allowedCallerUID: '200' });
  world.paused = false; world.revision++;
  const event = { post_type: 'message', message_type: 'private', self_id: 100, user_id: 200, sender: { user_id: 200 }, message_id: 7, time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text: 'Hello' } }] };
  return { bridge, world, event, observations, sends, executions: () => executions };
}
test('one private input generates once and only literal final text becomes confirmed QQ output', async t => {
  const f = await fixture(t); await f.bridge.receive(f.event); await f.bridge.receive(f.event);
  assert.equal(f.executions(), 1); assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].user_id, '200'); assert.equal(f.sends[0].auto_escape, true); assert.equal(f.sends[0].message[0].type, 'text');
  assert.deepEqual(f.observations.map(o => o.role), ['user', 'assistant']); assert.equal(f.observations[1].eventId, 'qq:sent:99');
});
test('only a card or a video, no words: a link card and what cannot be read are all answered, and the message is this turn\'s evidence', async t => {
  const f = await fixture(t), requests = [];
  f.bridge.executor = { execute: async request => { requests.push(request); return 'MOCK 看了'; } };
  const card = meta => [{ type: 'json', data: { data: JSON.stringify({ meta: { news: { title: 'MOCK 标题', ...meta } } }) } }];
  await f.bridge.receive({ ...f.event, message: card({ jumpUrl: 'https://mock.invalid/a' }) });
  await f.bridge.receive({ ...f.event, message_id: 8, message: card({}) });
  await f.bridge.receive({ ...f.event, message_id: 9, message: [{ type: 'video', data: { file: 'MOCK.mp4' } }] });
  assert.deepEqual(requests.map(({ input }) => [input.text, input.queryText, input.evidence.map(item => item.eventId)]), [
    ['[分享] MOCK 标题 https://mock.invalid/a', '[分享] MOCK 标题 https://mock.invalid/a', ['onebot:v11:message:7']], [unreadLine('json'), unreadLine('json'), ['onebot:v11:message:8']], [unreadLine('video'), unreadLine('video'), ['onebot:v11:message:9']]]);
  assert.deepEqual(requests.map(({ input }) => input.typedChars), [0, 0, 0]);
  // Words beside a card count alone, an address the person typed as before; a face and a quote are not typed.
  await f.bridge.receive({ ...f.event, message_id: 10, message: [...card({ jumpUrl: 'https://mock.invalid/a' }), { type: 'text', data: { text: '看看 https://m.invalid' } }, { type: 'face', data: { id: '14' } }] });
  await f.bridge.receive({ ...f.event, message_id: 11, message: 'MOCK 在' });
  assert.deepEqual(requests.slice(3).map(({ input }) => input.typedChars), [19, 5]);
  assert.equal(f.sends.length, 5);
});
test('group, other caller, self echoes and paused input do not invoke model or send; resume has no replay', async t => {
  const f = await fixture(t);
  await f.bridge.receive({ ...f.event, message_type: 'group', group_id: 300 });
  await f.bridge.receive({ ...f.event, user_id: 201 });
  await f.bridge.receive({ ...f.event, user_id: 100 });
  f.world.paused = true; f.world.revision++; await f.bridge.receive(f.event);
  f.world.paused = false; f.world.revision++; await f.bridge.receive(f.event);
  assert.equal(f.executions(), 0); assert.equal(f.sends.length, 0); assert.equal(f.observations.length, 0);
});
test('lost send receipt remains unknown, never blindly resends or records a sent experience: her reply is observed as of unknown status', async t => {
  const f = await fixture(t, true); await f.bridge.receive(f.event); await f.bridge.receive(f.event);
  const requestId = qqRequestId(observationFromOneBot(f.event, { expectedSelfId: '100' }));
  assert.equal(f.bridge.state.records[requestId].status, 'unknown'); assert.equal(f.sends.length, 1);
  assert.deepEqual(f.observations.slice(1).map(o => [o.eventId, o.role, o.text]), [['qq:undelivered:' + requestId, 'assistant', '[CQ:file,file=/secret] just text\n[送达情况：这条回复的发送状态未知，不确定对方有没有收到]']]);
});

test('slow QQ login retries on the same socket once at a time and ignores disconnected probe results', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-identity-'));
  t.after(() => { assert.ok(fs.realpathSync(dir).startsWith(fs.realpathSync(os.tmpdir()) + path.sep + 'qq-identity-')); fs.rmSync(dir, { recursive: true }); });
  let calls = 0, complete;
  const onebot = { call: action => {
    assert.equal(action, 'get_login_info'); calls++;
    if (calls === 1) return Promise.reject(new Error('QQ_STARTING'));
    return new Promise(resolve => { complete = resolve; });
  } };
  const bridge = new QQBridge({ onebot, settingsFile: path.join(dir, 'settings.json'), stateFile: path.join(dir, 'state.json') });
  await bridge.connection(true);
  assert.equal(bridge.connected, true); assert.equal(bridge.selfId, null);
  const connectedAt = bridge.connectedAt;
  const first = bridge.refreshIdentity(), duplicate = bridge.refreshIdentity();
  await Promise.resolve(); assert.equal(calls, 2);
  complete({ user_id: 100 }); await Promise.all([first, duplicate]);
  assert.equal(bridge.selfId, '100'); assert.equal(bridge.connectedAt, connectedAt);
  await bridge.refreshIdentity(); assert.equal(calls, 2);
  await bridge.connection(false);
  const opening = bridge.connection(true);
  await Promise.resolve(); assert.equal(calls, 3);
  await bridge.connection(false);
  complete({ user_id: 100 }); await opening;
  assert.equal(bridge.connected, false); assert.equal(bridge.selfId, null);
});


test('Core forgotten platform input becomes a dedupe tombstone without any SDK or send action', async t => {
  const f = await fixture(t);
  f.bridge.port.observe = async () => ({ forgotten: true });
  await f.bridge.receive(f.event); await f.bridge.receive(f.event);
  assert.equal(f.executions(), 0); assert.equal(f.sends.length, 0);
  assert.equal(Object.values(f.bridge.state.records)[0].status, 'forgotten');
});


test('QQ passes only the Core epoch scope and discards an in-flight reply after forget', async t => {
  const f = await fixture(t); let epoch = 3, executed;
  f.bridge.authority.context = async () => ({ entityId: 'entity:big-fat-fish', memoryEpoch: epoch, world: f.world });
  f.bridge.executor.execute = async request => { executed = request; epoch = 4; return 'stale reply'; };
  await f.bridge.receive(f.event);
  assert.deepEqual(executed.scope, { streamId: 'qq:100:private:200', memoryEpoch: 3 });
  assert.equal(Object.hasOwn(executed, 'sessionId'), false);
  assert.deepEqual(executed.input, { text: 'Hello', queryText: 'Hello', typedChars: 5, mediaRefs: [], evidence: [{ ref: 'observation-1', eventId: 'onebot:v11:message:7', role: 'user' }] });
  assert.equal(f.sends.length, 0);
  assert.equal(Object.values(f.bridge.state.records)[0].status, 'paused');
});

test('forgetting inside the running bridge: the dispatch record becomes a tombstone at once, a turn still under way cannot write it back, and an unreachable Authority leaves the job pending', async t => {
  const f = await fixture(t), stateFile = f.bridge.stateFile, id = qqRequestId({ streamId: 'qq:100:private:200', eventId: 'onebot:v11:message:7' });
  const stored = () => JSON.parse(fs.readFileSync(stateFile, 'utf8')).records;
  // A turn of the message is under way (the executor has not answered) when the world is paused and the message forgotten.
  let answer; const answered = new Promise(resolve => { answer = resolve; });
  f.bridge.executor.execute = async () => { await answered; return 'late reply'; };
  const turn = f.bridge.receive(f.event);
  for (let i = 0; i < 200 && stored()[id]?.status !== 'processing'; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(stored()[id].status, 'processing');
  f.world.paused = true; f.world.revision++;
  const job = { id: 'job-1', memoryEpoch: 1, affectedStreams: [{ streamId: 'qq:100:private:200', memoryEpoch: 1 }], sourceEvents: [{ streamId: 'qq:100:private:200', eventId: 'onebot:v11:message:7' }] };
  // Authority cannot be reached: nothing is confirmed, nothing is forgotten yet.
  const acks = []; let reachable = false, pending = [job];
  f.bridge.authority.cleanupNext = async input => { if (!reachable) throw Object.assign(new Error('down'), { code: 'TRANSPORT_ERROR' }); assert.deepEqual(input, { party: 'bridge' }); return { job: pending[0] ?? null }; };
  f.bridge.authority.cleanupAck = async input => { acks.push(input); pending = []; return { status: 'pending' }; };
  assert.deepEqual(await f.bridge.pollForget(), { completed: 0, failed: 'TRANSPORT_ERROR' });
  assert.deepEqual([acks.length, stored()[id].status], [0, 'processing']);
  // It is back: one round forgets and confirms, whether or not QQ is connected.
  reachable = true; f.bridge.connected = false;
  f.bridge.sentTexts.set('99', 'MOCK earlier reply');
  assert.deepEqual(await f.bridge.pollForget(), { completed: 1 });
  assert.deepEqual(stored()[id], { status: 'forgotten' });
  assert.deepEqual([acks.length, acks[0].id, acks[0].memoryEpoch, acks[0].party, acks[0].report.dispatchForgotten, Number.isSafeInteger(acks[0].report.startedAt), f.bridge.sentTexts.size], [1, 'job-1', 1, 'bridge', 1, true, 0]);
  // The turn under way ends (it sees the pause) and writes the state file again: the tombstone stays, nothing is sent.
  f.bridge.connected = true;
  answer(); await turn;
  assert.deepEqual([stored()[id], f.bridge.state.records[id], f.sends.length], [{ status: 'forgotten' }, { status: 'forgotten' }, 0]);
  // The platform delivers the same message again after the resume: it is not taken a second time.
  f.world.paused = false; f.world.revision++;
  f.bridge.executor.execute = async () => 'second reply';
  await f.bridge.receive(f.event);
  assert.deepEqual([stored()[id], f.sends.length], [{ status: 'forgotten' }, 0]);
  // The same job again finds only the tombstone.
  assert.deepEqual(f.bridge.forgetDispatch(job), { dispatchForgotten: 1 });
  assert.deepEqual(stored()[id], { status: 'forgotten' });
});

// A reply of three sentences, each too long to share a message with the next: three messages.
const sentence = n => `这是第${n}句话，它的长度刚好让两句放不进同一条消息里面去，所以一句一条。`;
/** A sentence as one message goes out: without the full stop at its end (split.js). */
const said = n => sentence(n).slice(0, -1);
const LONG = [1, 2, 3].map(sentence).join('');
/** The fixture with a long reply, numbered send receipts and a recorded (not waited) pause between messages. */
async function longReply(t, { failAt = 0, onGap = () => {} } = {}) {
  const f = await fixture(t), gaps = [], texts = []; let runs = 0;
  f.bridge.executor.execute = async () => { runs++; return LONG; };
  f.bridge.sleep = async ms => { gaps.push(ms); await onGap(f, gaps.length); };
  f.bridge.onebot = { call: async (action, args) => {
    assert.equal(action, 'send_private_msg'); texts.push(args.message[0].data.text);
    if (texts.length === failAt) throw new Error('ONEBOT_DELIVERY_UNKNOWN');
    return { message_id: 500 + texts.length };
  } };
  return { ...f, gaps, texts, runs: () => runs, record: () => Object.values(f.bridge.state.records)[0] };
}

test('a long text reply goes out as short messages in order, each observed under its own receipt', async t => {
  const f = await longReply(t); const now = Date.now(); f.bridge.clock = () => now; await f.bridge.receive(f.event);
  assert.deepEqual(f.texts, [1, 2, 3].map(said)); assert.equal(f.texts.join(''), LONG.replaceAll('。', ''));
  for (const text of f.texts) assert.ok(text.length <= 60);
  // Reading and typing the first, then typing each next one, within the ceiling (random fixed at 0.5, no time passed).
  assert.deepEqual(f.gaps, [10000, 8000, 8000]);
  assert.equal(f.record().status, 'sent');
  assert.deepEqual(f.record().receipts, [501, 502, 503].map(id => ({ messageId: String(id), type: 'text' })));
  assert.deepEqual(f.observations.slice(1).map(o => [o.eventId, o.role, o.text]), [1, 2, 3].map(n => ['qq:sent:' + (500 + n), 'assistant', said(n)]));
});
test('a short reply is one message with the model text unchanged, after only the short first pause', async t => {
  const f = await fixture(t), gaps = []; f.bridge.sleep = async ms => { gaps.push(ms); }; const now = Date.now(); f.bridge.clock = () => now;
  await f.bridge.receive(f.event);
  assert.deepEqual(f.sends.map(send => send.message), [[{ type: 'text', data: { text: '[CQ:file,file=/secret] just text' } }]]);
  assert.deepEqual(gaps, [9500]); assert.equal(f.observations[1].text, '[CQ:file,file=/secret] just text');
});
test('a message of a split reply without a receipt stops the rest: nothing is resent, only delivered text is recorded as said', async t => {
  const f = await longReply(t, { failAt: 2 }); await f.bridge.receive(f.event); await f.bridge.receive(f.event);
  assert.deepEqual(f.texts, [said(1), said(2)]); assert.equal(f.runs(), 1);
  assert.equal(f.record().status, 'partial_unknown');
  assert.deepEqual(f.record().receipts, [{ messageId: '501', type: 'text' }]);
  // The rest is observed once, as the turn ends, each message with what became of it.
  assert.deepEqual(f.observations.map(o => [o.role, o.text]), [['user', 'Hello'], ['assistant', said(1)], ['assistant', [said(2), '[送达情况：这条回复的发送状态未知，不确定对方有没有收到]', said(3), '[送达情况：这条回复没有发出]'].join('\n')]]);
  assert.equal(f.observations[2].eventId, 'qq:undelivered:' + qqRequestId(observationFromOneBot(f.event, { expectedSelfId: '100' })));
  // The first message failing leaves nothing recorded as said.
  const g = await longReply(t, { failAt: 1 }); await g.bridge.receive(g.event); await g.bridge.receive(g.event);
  assert.deepEqual(g.texts, [said(1)]); assert.equal(g.record().status, 'unknown');
  assert.deepEqual(g.observations.slice(1).map(o => o.text), [[said(1), '[送达情况：这条回复的发送状态未知，不确定对方有没有收到]', said(2), '[送达情况：这条回复没有发出]', said(3), '[送达情况：这条回复没有发出]'].join('\n')]);
});
test('a pause between the messages of a split reply stops the rest', async t => {
  const f = await longReply(t, { onGap: (f, n) => { if (n === 3) { f.world.paused = true; f.world.revision++; } } });
  await f.bridge.receive(f.event);
  assert.deepEqual(f.texts, [said(1), said(2)]); assert.equal(f.record().status, 'partial');
  assert.deepEqual(f.observations.slice(1).map(o => o.text), [said(1), said(2)]);
});
