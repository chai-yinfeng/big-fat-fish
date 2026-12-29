import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { QQBridge } from '../bridge.js';
import { PACING } from '../../channels/pacing.js';

// Her night on QQ (authority/src/initiations.js "Her night"). Bot 100, owner 200, friends 201 and 202; 203 is nobody's
// friend. Asleep, a person's message is kept by Authority and nothing else happens; awake again, each conversation the
// person wrote in gets one morning turn, handed out by Authority or riding on the person's next message.
const QUICK = { pacing: { ...PACING, burstQuietMs: 0, burstMaxWaitMs: 0 }, random: () => 0.5 };
const stream = uid => `qq:100:private:${uid}`;
const NIGHT_TEXT = '[你睡着时对方发来的消息，夜里收下的，你还没有回过：]\nMOCK 睡了吗\nMOCK 晚安';
const morning = (id, uid, extra = {}) => ({ id, kind: 'morning', streamId: stream(uid), memoryEpoch: 0, expiresAt: Date.now() + 300000, text: NIGHT_TEXT, queryText: 'MOCK 睡了吗\nMOCK 晚安', evidence: [{ ref: 'obs-1', eventId: 'qq:e1', role: 'user' }, { ref: 'obs-2', eventId: 'qq:e2', role: 'user' }], ...extra });
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-sleep-'));
  t.after(() => { assert.ok(fs.realpathSync(dir).startsWith(fs.realpathSync(os.tmpdir()) + path.sep + 'qq-sleep-')); fs.rmSync(dir, { recursive: true }); });
  const world = { paused: true, revision: 1 }, observations = [], kept = [], sends = [], acks = [], offers = [], runs = [], carries = [], leases = [];
  const f = { asleep: false, reply: 'MOCK 早', carry: {} };
  const authority = {
    health: async () => ({ world }), admitPerson: async () => ({ admitted: true }), context: async () => ({ entityId: 'entity:big-fat-fish', memoryEpoch: 0, world }),
    sleepState: async () => ({ asleep: f.asleep }),
    asleepObserve: async value => { if (!f.asleep) return { asleep: false }; kept.push(value); return { asleep: true, observationId: 'night-' + kept.length, duplicate: false }; },
    initiationNext: async () => offers.length ? { initiation: offers.shift() } : { initiation: null, reason: 'idle' },
    initiationCarry: async value => { carries.push(value); const initiation = f.carry[value.streamId] ?? null; delete f.carry[value.streamId]; return { initiation }; },
    initiationAck: async value => { acks.push(value); return { status: 'recorded' }; },
    turnBegin: async value => { leases.push(value); return f.leaseHeld?.(value) ? { granted: false, retryAfterMs: 1 } : { granted: true, leaseId: 'lease-' + leases.length, ttlMs: 900000 }; },
    turnRenew: async () => ({ renewed: true }), turnEnd: async () => ({ released: true }),
  };
  const onebot = { call: async (action, args) => {
    if (action === 'get_login_info') return { user_id: 100 };
    if (action === 'get_friend_list') return [{ user_id: 201 }, { user_id: 202 }];
    assert.equal(action, 'send_private_msg'); sends.push(args);
    return { message_id: 500 + sends.length };
  } };
  const media = {
    call: async () => { throw new Error('unexpected'); },
    prepare: async message => ({ executionText: message.observation.text, queryText: message.observation.text.slice(0, 512), mediaRefs: [], voiceRequested: false }),
    plan: async ({ text }) => [{ type: 'text', text }],
    send: async ({ userId, part }) => { const sent = await onebot.call('send_private_msg', { user_id: userId, message: [{ type: 'text', data: { text: part.text } }], auto_escape: true }); return { messageId: String(sent.message_id), type: 'text', text: part.text }; },
  };
  const executor = { execute: async request => { runs.push(request); return typeof f.reply === 'function' ? f.reply(request) : f.reply; } };
  const bridge = new QQBridge({ ...QUICK, authority, port: { observe: async value => { observations.push(value); return { observationId: 'observation-' + observations.length }; } }, onebot, executor, media, settingsFile: path.join(dir, 'settings.json'), stateFile: path.join(dir, 'state.json'), sleep: async () => {} });
  await bridge.connection(true); await bridge.configure({ expectedSelfId: '100', allowedCallerUID: '200' });
  world.paused = false; world.revision++;
  const message = (userId, id, text = 'MOCK 在吗') => ({ post_type: 'message', message_type: 'private', sub_type: 'friend', self_id: 100, user_id: userId, sender: { user_id: userId }, message_id: id, time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text } }] });
  const poke = userId => ({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke', self_id: 100, user_id: userId, target_id: 100, time: Math.floor(Date.now() / 1000) });
  return Object.assign(f, { bridge, world, observations, kept, sends, acks, offers, runs, carries, leases, message, poke, record: id => bridge.state.records['qq:init:' + id] });
}

test('asleep: a person\'s messages are kept by Authority for her morning, and nothing else happens (no turn, no lease, no model, no send); a poke is ignored; awake, the same message gets its turn', async t => {
  const f = await fixture(t);
  f.asleep = true;
  for (const [index, text] of ['MOCK 一', 'MOCK 二', 'MOCK 三'].entries()) await f.bridge.receive(f.message(201, 10 + index, text));
  await f.bridge.receive(f.poke(202));
  assert.deepEqual(f.kept.map(value => [value.streamId, value.role, value.text]), [[stream(201), 'user', 'MOCK 一'], [stream(201), 'user', 'MOCK 二'], [stream(201), 'user', 'MOCK 三']]);
  assert.deepEqual([f.runs.length, f.observations.length, f.sends.length, f.leases.length], [0, 0, 0, 0]);
  assert.deepEqual(Object.values(f.bridge.state.records).map(record => record.status).sort(), ['asleep', 'night', 'night', 'night']);
  // Nothing of the night is waiting in the bridge (Authority holds it): a restart has nothing to answer.
  assert.deepEqual(f.bridge.turns.pending, {});
  f.asleep = false;
  await f.bridge.receive(f.message(201, 20, 'MOCK 早上好'));
  assert.deepEqual([f.runs.length, f.observations.map(value => value.role), f.sends.length], [1, ['user', 'assistant'], 1]);
});

test('asleep: one person\'s messages are kept in the order they arrived, even when taking the first one is slow; another person is not held up by it', async t => {
  const f = await fixture(t);
  f.asleep = true;
  const health = f.bridge.authority.health;
  let release, slowed = false;
  const slow = new Promise(resolve => { release = resolve; });
  f.bridge.authority.health = async () => { if (!slowed) { slowed = true; await slow; } return health(); };
  const taken = ['MOCK 一', 'MOCK 二', 'MOCK 三'].map((text, index) => f.bridge.receive(f.message(201, 30 + index, text)));
  await f.bridge.receive(f.message(202, 40, 'MOCK 别人'));
  assert.deepEqual(f.kept.map(value => value.text), ['MOCK 别人']);
  release(); await Promise.all(taken);
  assert.deepEqual(f.kept.map(value => [value.streamId, value.text]), [[stream(202), 'MOCK 别人'], [stream(201), 'MOCK 一'], [stream(201), 'MOCK 二'], [stream(201), 'MOCK 三']]);
  assert.equal(f.bridge.intakes.size, 0);
});

test('her morning turn: the night\'s messages as Authority kept them are the turn, each its own evidence, nothing observed again; she may answer or say nothing; only to the owner or a friend', async t => {
  const f = await fixture(t);
  f.offers.push(morning('m-1', 201));
  await f.bridge.pollInitiations();
  assert.deepEqual([f.runs[0].requestId, f.runs[0].scope, f.runs[0].input], ['qq:init:m-1', { streamId: stream(201), memoryEpoch: 0 }, { text: NIGHT_TEXT, queryText: 'MOCK 睡了吗\nMOCK 晚安', evidence: morning().evidence, morning: true }]);
  assert.deepEqual([f.sends.map(send => [send.user_id, send.message[0].data.text]), f.observations.map(value => [value.role, value.text]), f.acks], [[['201', 'MOCK 早']], [['assistant', 'MOCK 早']], [{ id: 'm-1', outcome: 'sent' }]]);
  // It takes the person's turn lease, waiting for it.
  assert.deepEqual(f.leases, [{ streamId: stream(201), requestId: 'qq:init:m-1' }]);
  f.reply = '<不说>';
  f.offers.push(morning('m-2', 200)); await f.bridge.pollInitiations();
  assert.deepEqual([f.sends.length, f.acks.at(-1)], [1, { id: 'm-2', outcome: 'declined' }]);
  // Never to a stranger, a group or with anything but the person's messages as evidence.
  for (const bad of [morning('b-1', 203), morning('b-2', 201, { streamId: 'qq:100:group:201' }), morning('b-3', 201, { evidence: [{ ref: 'x', eventId: 'qq:sent:1', role: 'assistant' }] }), morning('b-4', 201, { evidence: [] }), morning('b-5', 201, { text: '' })]) { f.offers.push(bad); await f.bridge.pollInitiations(); }
  assert.deepEqual([f.runs.length, f.acks.slice(2).map(ack => ack.outcome)], [2, Array(5).fill('dropped:target')]);
});

test('a turn of the person goes first: her morning turn waits for it and for the person\'s lease on another channel, and is never dropped for it', async t => {
  const f = await fixture(t);
  let release; const held = new Promise(resolve => { release = resolve; });
  f.reply = async request => { if (!request.input.morning) await held; return request.input.morning ? 'MOCK 早呀' : 'MOCK 在'; };
  const answering = f.bridge.receive(f.message(201, 31));
  await new Promise(resolve => setTimeout(resolve, 20));
  // Another channel holds the person's lease for a moment as well.
  let refusals = 2; f.leaseHeld = value => value.requestId === 'qq:init:m-1' && refusals-- > 0;
  f.offers.push(morning('m-1', 201));
  const polling = f.bridge.pollInitiations();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual([f.acks, f.runs.length], [[], 1]);
  release(); await answering; await polling;
  assert.deepEqual(f.sends.map(send => send.message[0].data.text), ['MOCK 在', 'MOCK 早呀']);
  assert.equal(f.leases.filter(value => value.requestId === 'qq:init:m-1').length, 3);
  assert.deepEqual(f.acks, [{ id: 'm-1', outcome: 'sent' }]);
});

test('the person writes before her morning turn went out: the night\'s messages ride on that turn, before the new one; read is read, even when she says nothing', async t => {
  const f = await fixture(t);
  const carried = morning('c-1', 201, { carried: true, text: NIGHT_TEXT + '\n[夜里的消息到这里为止，下面是你醒来以后对方发来的：]' });
  f.carry[stream(201)] = carried;
  await f.bridge.receive(f.message(201, 40, 'MOCK 醒了没'));
  assert.deepEqual(f.carries, [{ streamId: stream(201), night: true }]);
  const { input } = f.runs[0];
  assert.deepEqual([input.text, input.morning, input.event, input.evidence.map(item => item.ref)], [carried.text + '\nMOCK 醒了没', true, undefined, ['obs-1', 'obs-2', 'observation-1']]);
  // Authority did not say where the night's messages stand: how much was typed is not claimed either.
  assert.equal(Object.hasOwn(input, 'typedChars'), false);
  assert.deepEqual(f.acks, [{ id: 'c-1', outcome: 'carried' }]);
  f.reply = '<不说>';
  f.carry[stream(201)] = { ...carried, id: 'c-2' };
  await f.bridge.receive(f.message(201, 41, 'MOCK 嗯'));
  assert.deepEqual([f.sends.length, f.acks.at(-1)], [1, { id: 'c-2', outcome: 'carried' }]);
  // Handed out for another conversation, or another memory epoch: not used, and reported so.
  f.carry[stream(201)] = { ...carried, id: 'c-3', memoryEpoch: 1 };
  await f.bridge.receive(f.message(201, 42, 'MOCK 还在'));
  assert.deepEqual([f.runs.at(-1).input.morning, f.acks.at(-1)], [undefined, { id: 'c-3', outcome: 'dropped:target' }]);
});
