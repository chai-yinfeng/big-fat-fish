import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { QQBridge } from '../bridge.js';
import { PACING } from '../pacing.js';
import { qqRequestId } from '../worker-route.js';
import { observationFromOneBot } from '../source.js';
import { forget as offlineForget } from '../dispatch-forget.js';
import { RECOVER_MS } from '../../channels/turns.js';
import { TurnLeases, TURN_LEASE_TTL_MS, TURN_RETRY_AFTER_MS } from '../../../authority/src/turns.js';

// No burst wait and a fixed random source. Bot 100, owner 200; the owner is one person on QQ and on another channel.
const QUICK = { pacing: { ...PACING, burstQuietMs: 0, burstMaxWaitMs: 0 }, random: () => 0.5 };
const OWNER_STREAM = 'qq:100:private:200';
const message = (id, text = 'Hello', at = Date.now()) => ({ post_type: 'message', message_type: 'private', self_id: 100, user_id: 200, sender: { user_id: 200 }, message_id: id, time: Math.floor(at / 1000), message: [{ type: 'text', data: { text } }] });
const requestOf = event => qqRequestId(observationFromOneBot(event, { expectedSelfId: '100' }));

/** A QQ bridge in `dir` (a second one on the same files is a restart). Authority's leases are the real ones (turns.js)
 * on a fake clock, the owner's conversations on both channels bound to one person. */
function fixture(t, { dir, state, pending, leases: shared, media } = {}) {
  if (!dir) { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-turns-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); }
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ expectedSelfId: '100', allowedCallerUID: '200' }));
  if (state) fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
  if (pending) fs.writeFileSync(path.join(dir, 'state.pending.json'), JSON.stringify(pending));
  const clock = { now: 1_800_000_000_000 }, leases = shared ?? new TurnLeases(() => clock.now);
  const world = { paused: false, revision: 2 }, observations = [], sends = [], runs = [], sleeps = [], calls = [];
  const person = streamId => ({ audience: 'private', personId: 'person:owner', streamId });
  const authority = {
    health: async () => ({ world }), admitPerson: async () => ({ admitted: true }), context: async () => ({ entityId: 'entity:big-fat-fish', memoryEpoch: 0, world }),
    turnBegin: async ({ streamId, requestId }) => { calls.push('begin'); if (authority.down) throw new Error('UNAVAILABLE'); return leases.begin('qq', person(streamId), requestId); },
    turnRenew: async ({ leaseId }) => { calls.push('renew'); return leases.renew('qq', leaseId); },
    turnEnd: async ({ leaseId }) => { calls.push('end'); return leases.end('qq', leaseId); },
  };
  const onebot = { call: async (action, args) => { if (action === 'get_login_info') return { user_id: 100 }; if (action === 'get_friend_list') return []; sends.push(args); return { message_id: 500 + sends.length }; } };
  const executor = { execute: async request => { runs.push(request); if (executor.hold) await executor.hold; return 'MOCK 回复'; } };
  const host = { sleep: async ms => { sleeps.push(ms); if (host.onSleep) await host.onSleep(ms); } };
  const bridge = new QQBridge({ ...QUICK, authority, port: { observe: async value => { observations.push(value); return { observationId: 'observation-' + observations.length }; } }, onebot, executor, ...(media ? { media } : {}),
    settingsFile: path.join(dir, 'settings.json'), stateFile: path.join(dir, 'state.json'), sleep: ms => host.sleep(ms) });
  const pendingFile = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.pending.json'), 'utf8'));
  return { dir, bridge, authority, executor, leases, clock, world, observations, sends, runs, sleeps, calls, host, pendingFile, other: () => leases.begin('wechat', person('wechat:private:Z00'), 'MOCK-other') };
}

test('a turn waits while the same person has a turn on another channel, and runs once that one ends; it holds the lease while it runs', async t => {
  const f = fixture(t);
  await f.bridge.connection(true);
  const held = f.other();
  assert.equal(held.granted, true);
  // The other channel's turn ends after the bridge has asked three times.
  f.host.onSleep = async () => { if (f.sleeps.length === 3) f.leases.end('wechat', held.leaseId); };
  await f.bridge.receive(message(7));
  assert.deepEqual(f.sleeps.slice(0, 3), [TURN_RETRY_AFTER_MS, TURN_RETRY_AFTER_MS, TURN_RETRY_AFTER_MS]);
  assert.equal(f.runs.length, 1); assert.equal(f.sends.length, 1);
  // Begun four times (three refusals), renewed as the turn started, before asking the executor and before the send.
  assert.deepEqual(f.calls, ['begin', 'begin', 'begin', 'begin', 'renew', 'renew', 'renew', 'end']);
  // Released: the other channel may take the person again at once.
  assert.equal(f.other().granted, true);
});

test('a lease that never comes: the turn runs after one lease time; Authority unreachable: the turn runs at once and nothing is lost', async t => {
  const f = fixture(t);
  await f.bridge.connection(true);
  f.other();
  await f.bridge.receive(message(7));
  assert.equal(f.sleeps.filter(ms => ms === TURN_RETRY_AFTER_MS).length, TURN_LEASE_TTL_MS / TURN_RETRY_AFTER_MS);
  assert.deepEqual([f.runs.length, f.sends.length], [1, 1]);
  const g = fixture(t);
  await g.bridge.connection(true);
  g.authority.down = true;
  await g.bridge.receive(message(8));
  assert.deepEqual([g.runs.length, g.sends.length, g.sleeps.filter(ms => ms === TURN_RETRY_AFTER_MS).length], [1, 1, 0]);
  assert.equal(Object.values(g.bridge.state.records)[0].status, 'sent');
});

test('a run she starts herself to a person busy on another channel is dropped as the person speaking, and not run', async t => {
  const f = fixture(t);
  await f.bridge.connection(true);
  const acks = [];
  f.authority.initiationAck = async value => { acks.push(value); return { status: 'recorded' }; };
  const offers = [{ id: 'mock-1', kind: 'proactive', streamId: OWNER_STREAM, memoryEpoch: 0, expiresAt: Date.now() + 300000 }, { id: 'mock-2', kind: 'proactive', streamId: OWNER_STREAM, memoryEpoch: 0, expiresAt: Date.now() + 300000 }];
  f.authority.initiationNext = async () => ({ initiation: offers.shift() ?? null });
  const held = f.other();
  await f.bridge.pollInitiations();
  assert.deepEqual([f.runs.length, f.sleeps.length, acks], [0, 0, [{ id: 'mock-1', outcome: 'dropped:person_spoke' }]]);
  f.leases.end('wechat', held.leaseId);
  await f.bridge.pollInitiations();
  assert.deepEqual([f.runs.length, acks.at(-1)], [1, { id: 'mock-2', outcome: 'sent' }]);
  // Its lease ended with it.
  assert.equal(f.other().granted, true);
});

test('a notice to the owner busy on another channel is not dropped: it waits for the lease (holding no slot) and is sent once when that turn ends, or after one lease time', async t => {
  const f = fixture(t);
  await f.bridge.connection(true);
  const acks = [], offers = [];
  f.authority.initiationAck = async value => { acks.push(value); return { status: 'recorded' }; };
  f.authority.initiationNext = async () => ({ initiation: offers.shift() ?? null });
  const notice = (id, notice, fields) => ({ id, kind: 'notice', streamId: OWNER_STREAM, memoryEpoch: 0, expiresAt: Date.now() + 300000, notice, ...(fields ? { fields } : {}) });
  // The owner's lease is held on another channel; it ends after the bridge has asked three times. Meanwhile no slot is held.
  let held = f.other(), slots = [];
  f.host.onSleep = async () => { slots.push(f.bridge.active); if (f.sleeps.length === 3) f.leases.end('wechat', held.leaseId); };
  offers.push(notice('notice-1', 'person_share', { label: 'MOCK 小明' }));
  await f.bridge.pollInitiations();
  assert.deepEqual([f.sleeps.slice(0, 3), slots, f.runs.length], [[TURN_RETRY_AFTER_MS, TURN_RETRY_AFTER_MS, TURN_RETRY_AFTER_MS], [0, 0, 0], 0]);
  assert.deepEqual(f.sends.map(send => send.message[0].data.text), ['今天 MOCK 小明 到了每人份额，我先不回 TA 了。用量和放开在控制台“待你决定”里。']);
  assert.deepEqual(acks, [{ id: 'notice-1', outcome: 'sent' }]);
  assert.equal(f.other().granted, true);
  // A lease that never comes back (the other turn holds on): sent after one lease time, once.
  f.leases.end('wechat', f.other().leaseId); held = f.other(); f.host.onSleep = null; f.sleeps.length = 0;
  offers.push(notice('notice-2', 'budget_exhausted'));
  await f.bridge.pollInitiations();
  assert.equal(f.sleeps.filter(ms => ms === TURN_RETRY_AFTER_MS).length, TURN_LEASE_TTL_MS / TURN_RETRY_AFTER_MS);
  assert.deepEqual([f.sends.length, acks.at(-1)], [2, { id: 'notice-2', outcome: 'sent' }]);
  // The fuse notice waits the same way; a proactive run beside it still asks once and is dropped.
  f.sleeps.length = 0;
  f.host.onSleep = async () => { if (f.sleeps.length === 2) f.leases.end('wechat', held.leaseId); };
  offers.push(notice('notice-3', 'fuse'));
  await f.bridge.pollInitiations();
  assert.deepEqual([f.sends.length, acks.at(-1), f.sleeps.length], [3, { id: 'notice-3', outcome: 'sent' }, 2]);
  held = f.other(); f.sleeps.length = 0;
  offers.push({ id: 'proactive-1', kind: 'proactive', streamId: OWNER_STREAM, memoryEpoch: 0, expiresAt: Date.now() + 300000 });
  await f.bridge.pollInitiations();
  assert.deepEqual([f.runs.length, f.sends.length, f.sleeps.length, acks.at(-1)], [0, 3, 0, { id: 'proactive-1', outcome: 'dropped:person_spoke' }]);
});

test('a notice while the owner\'s message is queued in this conversation is not dropped: it goes behind it and is sent once; a proactive run is dropped', async t => {
  const f = fixture(t);
  await f.bridge.connection(true);
  const acks = [], offers = [];
  f.authority.initiationAck = async value => { acks.push(value); return { status: 'recorded' }; };
  f.authority.initiationNext = async () => ({ initiation: offers.shift() ?? null });
  let answer; f.executor.hold = new Promise(resolve => { answer = resolve; });
  const turn = f.bridge.receive(message(41, 'MOCK 主人在聊'));
  for (let i = 0; i < 200 && !f.runs.length; i++) await new Promise(resolve => setTimeout(resolve, 1));
  offers.push({ id: 'proactive-1', kind: 'proactive', streamId: OWNER_STREAM, memoryEpoch: 0, expiresAt: Date.now() + 300000 });
  await f.bridge.pollInitiations();
  assert.deepEqual(acks, [{ id: 'proactive-1', outcome: 'dropped:person_spoke' }]);
  offers.push({ id: 'notice-1', kind: 'notice', streamId: OWNER_STREAM, memoryEpoch: 0, expiresAt: Date.now() + 300000, notice: 'person_share', fields: { label: 'MOCK 小明' } });
  const polled = f.bridge.pollInitiations();
  for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(f.sends.length, 0);
  answer(); await turn; await polled;
  assert.deepEqual(f.sends.map(send => send.message[0].data.text), ['MOCK 回复', '今天 MOCK 小明 到了每人份额，我先不回 TA 了。用量和放开在控制台“待你决定”里。']);
  assert.deepEqual([f.runs.length, acks.at(-1)], [1, { id: 'notice-1', outcome: 'sent' }]);
  // The same notice again is not sent twice.
  offers.push({ id: 'notice-1', kind: 'notice', streamId: OWNER_STREAM, memoryEpoch: 0, expiresAt: Date.now() + 300000, notice: 'person_share', fields: { label: 'MOCK 小明' } });
  await f.bridge.pollInitiations();
  assert.equal(f.sends.length, 2);
});

test('a message is kept (0600) until its turn ends, whatever the end; forgetting it removes it at once', async t => {
  const f = fixture(t);
  await f.bridge.connection(true);
  let answer; f.executor.hold = new Promise(resolve => { answer = resolve; });
  const event = message(7, 'MOCK 一句私话'), id = requestOf(event);
  const turn = f.bridge.receive(event);
  for (let i = 0; i < 200 && !f.runs.length; i++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.deepEqual(Object.keys(f.pendingFile()), [id]);
  assert.equal(f.pendingFile()[id].event.message[0].data.text, 'MOCK 一句私话');
  assert.equal(fs.statSync(path.join(f.dir, 'state.pending.json')).mode & 0o777, 0o600);
  answer(); await turn;
  assert.deepEqual(f.pendingFile(), {});
  // Dropped on the way in (the world paused): gone as well.
  f.world.paused = true; f.world.revision++;
  await f.bridge.receive(message(8));
  assert.deepEqual([f.bridge.state.records[requestOf(message(8))].status, f.pendingFile()], ['paused', {}]);
  // Forgotten while its turn is under way: gone at once.
  f.world.paused = false; f.world.revision++;
  f.executor.hold = new Promise(resolve => { answer = resolve; });
  const second = message(9, 'MOCK 要忘掉的话'), secondId = requestOf(second);
  const running = f.bridge.receive(second);
  for (let i = 0; i < 200 && f.runs.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.deepEqual(Object.keys(f.pendingFile()), [secondId]);
  f.bridge.forgetDispatch({ sourceEvents: [{ streamId: OWNER_STREAM, eventId: 'onebot:v11:message:9' }] });
  assert.deepEqual(f.pendingFile(), {});
  f.world.paused = true; f.world.revision++; answer(); await running;
});

test('a restart answers the messages received in the last ten minutes that had not started sending, once; older ones and ones being sent are not', async t => {
  const now = Date.now();
  const queued = message(11, 'MOCK 排着的'), processing = message(12, 'MOCK 跑到一半的'), old = message(13, 'MOCK 太久的', now - RECOVER_MS - 60000), sending = message(14, 'MOCK 发送中的');
  const id = event => requestOf(event);
  const state = { records: { [id(queued)]: { status: 'queued' }, [id(processing)]: { status: 'processing', memoryEpoch: 0 }, [id(old)]: { status: 'queued' }, [id(sending)]: { status: 'sending' }, legacy: { status: 'processing' } } };
  const kept = event => ({ event, receivedAt: event.time * 1000 });
  const pending = { [id(queued)]: { event: queued, receivedAt: now - 60000 }, [id(processing)]: { event: processing, receivedAt: now - 30000 }, [id(old)]: kept(old), [id(sending)]: { event: sending, receivedAt: now - 1000 } };
  const f = fixture(t, { state, pending });
  // Before QQ is back nothing is answered; the stale and the sending ones are settled and their events gone.
  assert.deepEqual(Object.keys(f.pendingFile()).sort(), [id(queued), id(processing)].sort());
  await f.bridge.connection(true);
  await f.bridge.recover();
  // The turn that was under way first, on its own (the executor answers its stored reply, if it has one), then the queued one.
  assert.deepEqual(f.runs.map(run => run.requestId), [id(processing), id(queued)]);
  assert.deepEqual(f.sends.map(send => send.message[0].data.text), ['MOCK 回复', 'MOCK 回复']);
  const records = f.bridge.state.records;
  assert.deepEqual([records[id(queued)].status, records[id(processing)].status, records[id(old)].status, records[id(sending)].status, records.legacy.status], ['sent', 'sent', 'interrupted', 'unknown', 'interrupted']);
  assert.deepEqual(f.pendingFile(), {});
  // The same messages from the platform again are duplicates; a second recover does nothing.
  await f.bridge.receive(queued); await f.bridge.receive(processing); await f.bridge.recover();
  assert.deepEqual([f.runs.length, f.sends.length], [2, 2]);
  // What was written to disk says the same after another restart.
  const g = fixture(t, { dir: f.dir });
  await g.bridge.connection(true); await g.bridge.recover();
  assert.deepEqual([g.runs.length, g.sends.length], [0, 0]);
});

test('a turn taken up again after a restart takes no finished job along: a replayed reply cannot count a new result as told', async t => {
  const now = Date.now(), event = message(31, 'MOCK 重启前的'), id = requestOf(event), carries = [];
  const media = {
    call: async () => ({ title: 'MOCK 任务', status: 'done', failureCode: null, text: 'MOCK-RESULT' }),
    prepare: async message => ({ executionText: message.observation.text, queryText: message.observation.text.slice(0, 512), mediaRefs: [], voiceRequested: false }),
    plan: async ({ text }) => [{ type: 'text', text }],
    send: async ({ userId, part }) => ({ messageId: '900', type: 'text', text: part.text, userId }),
  };
  const f = fixture(t, { media, state: { records: { [id]: { status: 'processing', memoryEpoch: 0 } } }, pending: { [id]: { event, receivedAt: now - 1000 } } });
  const job = { id: 'carry-1', kind: 'completion', streamId: OWNER_STREAM, memoryEpoch: 0, expiresAt: now + 300000, jobRef: 'job:00000000-0000-4000-8000-000000000001', carried: true };
  f.authority.initiationCarry = async value => { carries.push(value); return { initiation: job }; };
  f.authority.initiationAck = async () => ({ status: 'recorded' });
  await f.bridge.connection(true); await f.bridge.recover();
  assert.deepEqual([f.runs.map(run => run.requestId), f.runs[0].input.event, carries.length, f.bridge.state.records['qq:init:carry-1']], [[id], undefined, 0, undefined]);
  assert.equal(f.bridge.state.records[id].status, 'sent');
  // The person's next message (not a recovered one) carries it as before.
  await f.bridge.receive(message(32, 'MOCK 新的一句'));
  assert.deepEqual([carries.length, typeof f.runs[1].input.event, f.bridge.state.records['qq:init:carry-1'].status], [1, 'string', 'carried']);
});

test('a message forgotten after the restart and before QQ is back is not answered; the offline purge removes its kept event too', async t => {
  const now = Date.now(), event = message(21, 'MOCK 忘掉的'), id = requestOf(event), other = message(22, 'MOCK 留着的');
  const f = fixture(t, { state: { records: { [id]: { status: 'queued' }, [requestOf(other)]: { status: 'queued' } } }, pending: { [id]: { event, receivedAt: now - 1000 }, [requestOf(other)]: { event: other, receivedAt: now - 1000 } } });
  f.bridge.forgetDispatch({ sourceEvents: [{ streamId: OWNER_STREAM, eventId: 'onebot:v11:message:21' }] });
  assert.deepEqual(Object.keys(f.pendingFile()), [requestOf(other)]);
  await f.bridge.connection(true); await f.bridge.recover();
  assert.deepEqual([f.runs.map(run => run.requestId), f.bridge.state.records[id].status], [[requestOf(other)], 'forgotten']);
  // The offline purge (bridge stopped): the dispatch record and the kept event of the forgotten message.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-turns-purge-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.mkdirSync(path.join(base, 'qq-data'));
  fs.writeFileSync(path.join(base, 'qq-data/dispatch.json'), JSON.stringify({ records: { [id]: { status: 'queued' } } }));
  fs.writeFileSync(path.join(base, 'qq-data/dispatch.pending.json'), JSON.stringify({ [id]: { event, receivedAt: now }, keep: { event: other, receivedAt: now } }));
  const inside = (root, file) => file;
  assert.deepEqual(offlineForget({ sourceEvents: [{ streamId: OWNER_STREAM, eventId: 'onebot:v11:message:21' }] }, { base, inside, dryRun: true }), { dispatchForgotten: 1 });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(base, 'qq-data/dispatch.pending.json'), 'utf8'))).sort(), [id, 'keep'].sort());
  assert.deepEqual(offlineForget({ sourceEvents: [{ streamId: OWNER_STREAM, eventId: 'onebot:v11:message:21' }] }, { base, inside }), { dispatchForgotten: 1 });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(base, 'qq-data/dispatch.pending.json'), 'utf8'))), ['keep']);
});
