import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TurnQueue, RECOVER_MS, pendingFileOf } from './turns.js';
import { TURN_LEASE_TTL_MS } from '../../authority/src/turns.js';

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate); };
/** A queue on a fake bridge: `answers` is what Authority's turnBegin says, one after another (the last repeats); a
 * function answer is called, `'throw'` fails. */
function fixture(t, { answers = [{ granted: true, leaseId: 'lease-1', ttlMs: TURN_LEASE_TTL_MS }], concurrency = 1, dir } = {}) {
  const calls = [], sleeps = [], logs = [];
  let now = 1_800_000_000_000;
  const authority = {
    turnBegin: async value => { calls.push(['begin', value]); const answer = answers.length > 1 ? answers.shift() : answers[0]; if (answer === 'throw') throw new Error('down'); return answer; },
    turnRenew: async value => { calls.push(['renew', value]); return { renewed: true }; },
    turnEnd: async value => { calls.push(['end', value]); return { released: true }; },
  };
  const host = { pacing: { burstMaxMessages: 8, burstQuietMs: 0, burstMaxWaitMs: 0 }, clock: () => now, authority, log: line => logs.push(line), save: () => {},
    sleep: async ms => { sleeps.push(ms); if (host.onSleep) await host.onSleep(ms); }, setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: timer => clearTimeout(timer) };
  const queue = new TurnQueue(host, { concurrency, streamQueueLimit: 10, limits: { media: 6, chars: 4000 }, measure: () => ({}), ...(dir ? { pendingFile: path.join(dir, 'dispatch.pending.json') } : {}) });
  return { queue, host, calls, sleeps, logs, authority, tick: ms => { now += ms; } };
}

test('a turn waits for the person\'s lease (asking again after retryAfterMs), holds it while it runs and ends it after', async t => {
  const f = fixture(t, { answers: [{ granted: false, retryAfterMs: 2000 }, { granted: false, retryAfterMs: 2000 }, { granted: true, leaseId: 'lease-1', ttlMs: TURN_LEASE_TTL_MS }] });
  const ran = [];
  await f.queue.enqueue('qq:1:private:2', async () => { ran.push(f.calls.length); await f.queue.renew('qq:1:private:2'); }, undefined, { requestId: 'r-1' });
  assert.deepEqual(f.sleeps, [2000, 2000]);
  assert.deepEqual(f.calls.map(([kind, value]) => [kind, value.leaseId ?? value.requestId]), [['begin', 'r-1'], ['begin', 'r-1'], ['begin', 'r-1'], ['renew', 'lease-1'], ['renew', 'lease-1'], ['end', 'lease-1']]);
  assert.deepEqual(ran, [4]);
  assert.equal(f.queue.leases.size, 0);
});

test('waiting for a lease holds no slot: another conversation runs meanwhile, and the waiting one runs once the lease comes', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = fixture(t, { concurrency: 1, answers: [{ granted: false, retryAfterMs: 2000 }, { granted: true, leaseId: 'lease-2' }] });
  f.host.onSleep = () => gate;
  const order = [];
  const first = f.queue.enqueue('qq:1:private:2', async () => { order.push('waited'); }, undefined, { requestId: 'r-1' });
  await settle();
  assert.equal(f.queue.active, 0);
  // Another conversation without a lease (a group's) takes the one slot at once.
  await f.queue.enqueue('qq:1:group:3', async () => { order.push('other'); assert.equal(f.queue.active, 1); });
  release(); await first;
  assert.deepEqual(order, ['other', 'waited']);
});

test('a lease not granted within one lease time: the turn runs without it; Authority unreachable or refusing to say: the turn runs at once', async t => {
  const f = fixture(t, { answers: [{ granted: false, retryAfterMs: 2000 }] });
  let ran = 0;
  await f.queue.enqueue('qq:1:private:2', async () => { ran++; }, undefined, { requestId: 'r-1' });
  assert.equal(ran, 1);
  assert.equal(f.sleeps.reduce((a, b) => a + b, 0), TURN_LEASE_TTL_MS);
  assert.equal(f.calls.filter(([kind]) => kind !== 'begin').length, 0);
  assert.deepEqual(f.logs, ['turn lease: not granted within a lease time; the turn runs']);
  for (const answers of [['throw'], [{ nonsense: true }]]) {
    const g = fixture(t, { answers });
    await g.queue.enqueue('qq:1:private:2', async () => { ran++; }, undefined, { requestId: 'r-1' });
    assert.deepEqual([g.sleeps, g.calls.map(([kind]) => kind)], [[], ['begin']]);
  }
  // A bridge whose Authority has no lease at all (an older one, a test's fake) asks nothing.
  const h = fixture(t); delete h.authority.turnBegin;
  await h.queue.enqueue('qq:1:private:2', async () => { ran++; }, undefined, { requestId: 'r-1' });
  assert.deepEqual([ran, h.calls], [4, []]);
});

test('one ask without waiting (a run she starts herself): refused is null, granted or unasked carries the lease to end', async t => {
  const f = fixture(t, { answers: [{ granted: false, retryAfterMs: 2000 }, { granted: true, leaseId: 'lease-3' }, 'throw'] });
  assert.equal(await f.queue.tryLease('qq:1:private:2', 'r-1'), null);
  const lease = await f.queue.tryLease('qq:1:private:2', 'r-1');
  assert.deepEqual(lease, { leaseId: 'lease-3' });
  await f.queue.enqueue('qq:1:private:2', async () => {}, undefined, lease);
  assert.deepEqual(f.calls.slice(2).map(([kind]) => kind), ['renew', 'end']);
  assert.deepEqual(await f.queue.tryLease('qq:1:private:2', 'r-1'), { leaseId: null });
  assert.deepEqual(f.sleeps, []);
});

test('messages not answered yet: kept privately until their turn ends; a restart takes up the recent queued or under-way ones only', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turns-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(pendingFileOf('/x/qq-data/dispatch.json'), '/x/qq-data/dispatch.pending.json');
  const f = fixture(t, { dir }), file = path.join(dir, 'dispatch.pending.json'), now = f.host.clock();
  f.queue.remember('fresh-queued', { text: 'MOCK 一' }, now - 1000); f.queue.remember('fresh-processing', { text: 'MOCK 二' }, now - RECOVER_MS);
  f.queue.remember('old', { text: 'MOCK 三' }, now - RECOVER_MS - 1); f.queue.remember('sending', { text: 'MOCK 四' }, now); f.queue.remember('orphan', { text: 'MOCK 五' }, now); f.queue.remember('half-sent', { text: 'MOCK 六' }, now);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const records = { 'fresh-queued': { status: 'queued' }, 'fresh-processing': { status: 'processing' }, old: { status: 'queued' }, sending: { status: 'sending' }, legacy: { status: 'processing' }, done: { status: 'sent' }, 'half-sent': { status: 'processing', receipts: ['send-1'] } };
  const g = fixture(t, { dir });
  g.queue.restart(records);
  assert.deepEqual(Object.fromEntries(Object.entries(records).map(([id, item]) => [id, item.status])), { 'fresh-queued': 'queued', 'fresh-processing': 'processing', old: 'interrupted', sending: 'unknown', legacy: 'interrupted', done: 'sent', 'half-sent': 'interrupted' });
  assert.deepEqual(g.queue.recoverable.map(entry => entry.requestId), ['fresh-processing', 'fresh-queued']);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).sort(), ['fresh-processing', 'fresh-queued']);
  // Taken up again: the first is taken (a new record) and its turn ends; the second is not taken on the way in.
  const seen = [];
  await g.queue.resume(entry => {
    seen.push([entry.requestId, entry.event.text, g.queue.resumes(entry.requestId, records[entry.requestId])]);
    if (entry.requestId === 'fresh-queued') { records[entry.requestId] = { status: 'sent' }; g.queue.forget(entry.requestId); }
  }, records);
  assert.deepEqual(seen, [['fresh-processing', 'MOCK 二', true], ['fresh-queued', 'MOCK 一', true]]);
  assert.deepEqual([records['fresh-queued'].status, records['fresh-processing'].status], ['sent', 'interrupted']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});
  // Asked once: a later copy of the same message is a duplicate.
  assert.equal(g.queue.resumes('fresh-queued', { status: 'queued' }), false);
});

test('newerWaiting: a message no turn has taken (gathering, or a closed burst queued behind the running turn) counts; a poke does not; the running turn\'s own does not', async t => {
  const f = fixture(t);
  f.host.pacing = { burstMaxMessages: 1, burstQuietMs: 0, burstMaxWaitMs: 0 };
  const stream = 'qq:1:private:2', seen = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const run = async entries => { seen.push(entries.map(entry => entry.requestId)); if (entries[0].requestId === 'r-1') { seen.push(['during', f.queue.newerWaiting(stream)]); await gate; } };
  const first = f.queue.gather(stream, { requestId: 'r-1', arrival: 1, message: {} }, { run });
  await settle();
  // The running turn's own messages are taken: nothing newer.
  assert.deepEqual(seen, [['r-1'], ['during', false]]);
  // A poke waiting is not words.
  const poke = f.queue.gather(stream, { requestId: 'p-1', arrival: 2, message: { poke: true } }, { run });
  await settle();
  assert.equal(f.queue.newerWaiting(stream), false);
  // A message closes the poke's burst (one message a burst here): queued, not started, it counts.
  const second = f.queue.gather(stream, { requestId: 'r-2', arrival: 3, message: {} }, { run });
  await settle();
  assert.equal(f.queue.newerWaiting(stream), true);
  assert.equal(f.queue.newerWaiting('qq:1:private:9'), false);
  release(); await Promise.all([first, poke, second]);
  assert.equal(f.queue.newerWaiting(stream), false);
  assert.equal(f.queue.unstarted.size, 0);
});

test('newerEnded counts turns held in a row per conversation; any other end starts over', t => {
  const f = fixture(t);
  f.queue.newerEnded('a', true); f.queue.newerEnded('a', true); f.queue.newerEnded('b', true);
  assert.deepEqual([f.queue.newerCount('a'), f.queue.newerCount('b'), f.queue.newerCount('c')], [2, 1, 0]);
  f.queue.newerEnded('a', false);
  assert.deepEqual([f.queue.newerCount('a'), f.queue.newerCount('b')], [0, 1]);
});
