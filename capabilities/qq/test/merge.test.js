import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { QQBridge } from '../bridge.js';
import { PACING } from '../../channels/pacing.js';
import { TurnLeases } from '../../../authority/src/turns.js';

// A merged turn (authority/src/initiations.js, `next {merge:true}`): her reach-out to a person and the finished jobs of
// that same conversation, or several finished jobs of one conversation, told in one turn. It takes the same road as
// any run she starts: the person's turn lease (one ask, no wait), the conversation's own queue, one report, and a send
// without a receipt is never sent again. Bot 100, owner 200, friend 201. Authority's leases are the real ones.
const QUICK = { pacing: { ...PACING, burstQuietMs: 0, burstMaxWaitMs: 0 }, random: () => 0.5 };
const stream = uid => `qq:100:private:${uid}`;
const JOB = 'job:00000000-0000-4000-8000-000000000001', OTHER_JOB = 'job:00000000-0000-4000-8000-000000000002';
const REACH_EVENT = '你想找他说说话：想到什么、想问什么都行。\n你没有给对方留下具体的事。';
const merged = (id, extra = {}) => ({ id, kind: 'proactive', streamId: stream(201), memoryEpoch: 0, expiresAt: Date.now() + 300000, event: REACH_EVENT, jobRefs: [JOB, OTHER_JOB], ...extra });
async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-merge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = { now: 1_800_000_000_000 }, leases = new TurnLeases(() => clock.now);
  const world = { paused: true, revision: 1 }, observations = [], sends = [], acks = [], offers = [], runs = [], reads = [], polls = [], calls = [];
  const f = { reply: 'MOCK 想你啦，视频也看完了', sendError: null, hold: null };
  const person = streamId => ({ audience: 'private', personId: streamId === stream(200) ? 'person:owner' : 'person:qq:201', streamId });
  const authority = {
    health: async () => ({ world }), admitPerson: async () => ({ admitted: true }), context: async () => ({ entityId: 'entity:big-fat-fish', memoryEpoch: 0, world }),
    initiationNext: async value => { polls.push(value); return offers.length ? { initiation: offers.shift() } : { initiation: null, reason: 'idle' }; },
    initiationCarry: async () => ({ initiation: null }),
    initiationAck: async value => { acks.push(value); return { status: 'recorded' }; },
    turnBegin: async ({ streamId, requestId }) => { calls.push('begin'); return leases.begin('qq', person(streamId), requestId); },
    turnRenew: async ({ leaseId }) => { calls.push('renew'); return leases.renew('qq', leaseId); },
    turnEnd: async ({ leaseId }) => { calls.push('end'); return leases.end('qq', leaseId); },
  };
  const onebot = { call: async (action, args) => {
    if (action === 'get_login_info') return { user_id: 100 };
    if (action === 'get_friend_list') return [{ user_id: 201 }];
    sends.push(args);
    if (f.sendError?.(sends.length)) throw new Error('ONEBOT_DELIVERY_UNKNOWN');
    return { message_id: 500 + sends.length };
  } };
  const media = {
    call: async (scope, action, fields) => { reads.push({ scope, action, fields }); return { title: fields.ref === JOB ? 'MOCK 视频甲' : 'MOCK 视频乙', status: 'done', failureCode: null, text: `MOCK-RESULT ${fields.ref.slice(-1)}` }; },
    prepare: async message => ({ executionText: message.observation.text, queryText: message.observation.text.slice(0, 512), mediaRefs: [], voiceRequested: false }),
    plan: async ({ text }) => [{ type: 'text', text }],
    send: async ({ userId, part }) => { const sent = await onebot.call('send_private_msg', { user_id: userId, message: [{ type: 'text', data: { text: part.text } }], auto_escape: true }); return { messageId: String(sent.message_id), type: 'text', text: part.text }; },
  };
  let running = 0;
  const executor = { execute: async request => {
    running++; f.maxRunning = Math.max(f.maxRunning ?? 0, running); runs.push(request);
    try { if (f.hold && request.input.initiated) await f.hold; return typeof f.reply === 'function' ? f.reply(request) : f.reply; } finally { running--; }
  } };
  const bridge = new QQBridge({ ...QUICK, authority, port: { observe: async value => { observations.push(value); return { observationId: 'observation-' + observations.length }; } }, onebot, executor, media, settingsFile: path.join(dir, 'settings.json'), stateFile: path.join(dir, 'state.json'), sleep: async () => {} });
  await bridge.connection(true); await bridge.configure({ expectedSelfId: '100', allowedCallerUID: '200' });
  world.paused = false; world.revision++;
  const message = (userId, id, text = 'MOCK 在吗') => ({ post_type: 'message', message_type: 'private', sub_type: 'friend', self_id: 100, user_id: userId, sender: { user_id: userId }, message_id: id, time: Math.floor(Date.now() / 1000), message: [{ type: 'text', data: { text } }] });
  return Object.assign(f, { bridge, leases, world, observations, sends, acks, offers, runs, reads, polls, calls, message, record: id => bridge.state.records['qq:init:' + id] });
}

test('the bridge says it can merge; a merged turn is her reach-out\'s event and each job\'s result, read in that conversation, in one run, sent once and reported once', async t => {
  const f = await fixture(t);
  f.offers.push(merged('m-1'));
  await f.bridge.pollInitiations();
  assert.equal(f.polls[0].merge, true);
  assert.deepEqual(f.reads.map(read => [read.scope.streamId, read.action, read.fields.ref]), [[stream(201), 'jobResult', JOB], [stream(201), 'jobResult', OTHER_JOB]]);
  assert.equal(f.runs.length, 1);
  const { input } = f.runs[0];
  assert.deepEqual([input.initiated, input.light], [true, undefined]);
  assert.match(input.text, /^你想找他说说话：想到什么、想问什么都行。\n你没有给对方留下具体的事。\n\n你之前答应对方去做的事（MOCK 视频甲）做完了。.*MOCK-RESULT 1\n\n你之前答应对方去做的事（MOCK 视频乙）做完了。.*MOCK-RESULT 2$/s);
  assert.deepEqual(f.sends.map(send => [send.user_id, send.message[0].data.text]), [['201', 'MOCK 想你啦，视频也看完了']]);
  assert.deepEqual(f.acks, [{ id: 'm-1', outcome: 'sent' }]);
  // It held the person's lease while it ran, and gave it back.
  assert.deepEqual([f.calls[0], f.calls.at(-1)], ['begin', 'end']);
  // The same request again does nothing.
  f.offers.push(merged('m-1')); await f.bridge.pollInitiations();
  assert.deepEqual([f.runs.length, f.sends.length, f.acks.length], [1, 1, 1]);
  // Several jobs of one conversation without a reach-out: one completion turn, the first reference is its own.
  f.offers.push({ id: 'm-2', kind: 'completion', streamId: stream(201), memoryEpoch: 0, expiresAt: Date.now() + 300000, jobRef: JOB, jobRefs: [JOB, OTHER_JOB] });
  await f.bridge.pollInitiations();
  assert.match(f.runs[1].input.text, /^你之前答应对方去做的事（MOCK 视频甲）.*\n\n你之前答应对方去做的事（MOCK 视频乙）/s);
  assert.deepEqual(f.acks.at(-1), { id: 'm-2', outcome: 'sent' });
});

test('job references the bridge cannot trust are dropped unrun: malformed, repeated, too many, on a poke, or a completion whose list does not start with its own job', async t => {
  const f = await fixture(t);
  const bad = [
    merged('b-0', { jobRefs: [] }), merged('b-1', { jobRefs: ['job:../x'] }), merged('b-2', { jobRefs: [JOB, JOB] }), merged('b-3', { jobRefs: JOB }),
    merged('b-4', { jobRefs: Array(5).fill(0).map((_, i) => `job:00000000-0000-4000-8000-00000000000${i}`) }),
    merged('b-5', { event: undefined, streamId: stream(200) }),
    { id: 'b-6', kind: 'completion', streamId: stream(201), memoryEpoch: 0, expiresAt: Date.now() + 300000, jobRef: OTHER_JOB, jobRefs: [JOB, OTHER_JOB] },
  ];
  for (const offer of bad) { f.offers.push(offer); await f.bridge.pollInitiations(); }
  assert.deepEqual([f.runs.length, f.reads.length, f.sends.length], [0, 0, 0]);
  assert.deepEqual(f.acks.map(ack => ack.outcome), Array(bad.length).fill('dropped:target'));
});

test('a merged turn takes the person\'s turn lease: busy on another channel, it is dropped unrun as person_spoke, and nothing is read or sent', async t => {
  const f = await fixture(t);
  const held = f.leases.begin('wechat', { audience: 'private', personId: 'person:qq:201', streamId: 'wechat:private:Z01' }, 'MOCK-other');
  assert.equal(held.granted, true);
  f.offers.push(merged('m-1')); await f.bridge.pollInitiations();
  assert.deepEqual([f.runs.length, f.reads.length, f.sends.length, f.acks], [0, 0, 0, [{ id: 'm-1', outcome: 'dropped:person_spoke' }]]);
});

test('one turn at a time in a conversation: a person\'s message that arrives during a merged turn waits for it, and a merged turn offered while the person\'s turn is queued is dropped', async t => {
  const f = await fixture(t);
  let release; f.hold = new Promise(resolve => { release = resolve; });
  f.offers.push(merged('m-1'));
  const polling = f.bridge.pollInitiations();
  while (!f.runs.length) await new Promise(resolve => setTimeout(resolve, 1));
  const answering = f.bridge.receive(f.message(201, 31));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(f.runs.length, 1);
  release(); await polling; await answering;
  assert.deepEqual([f.runs.length, f.maxRunning, f.runs[1].input.initiated], [2, 1, undefined]);
  // The person's message first, then a merged turn offered: it is dropped, their message gets the ordinary reply.
  let hold; f.reply = request => request.input.initiated ? 'MOCK 不该发' : new Promise(resolve => { hold = () => resolve('MOCK-REPLY'); });
  const second = f.bridge.receive(f.message(201, 32));
  while (f.runs.length < 3) await new Promise(resolve => setTimeout(resolve, 1));
  f.offers.push(merged('m-2')); await f.bridge.pollInitiations();
  hold(); await second;
  assert.deepEqual(f.acks.at(-1), { id: 'm-2', outcome: 'dropped:person_spoke' });
  assert.ok(!f.sends.some(send => send.message[0].data.text === 'MOCK 不该发'));
});

test('a merged turn whose send has no receipt is unknown: reported once and never sent or run again', async t => {
  const f = await fixture(t);
  f.sendError = () => true;
  f.offers.push(merged('m-1')); await f.bridge.pollInitiations();
  assert.deepEqual([f.sends.length, f.runs.length, f.record('m-1').status, f.acks], [1, 1, 'unknown', [{ id: 'm-1', outcome: 'unknown' }]]);
  f.sendError = null;
  for (let i = 0; i < 3; i++) { f.offers.push(merged('m-1')); await f.bridge.pollInitiations(); }
  assert.deepEqual([f.sends.length, f.runs.length, f.reads.length, f.acks.length], [1, 1, 2, 1]);
});
