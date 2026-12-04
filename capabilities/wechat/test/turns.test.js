import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture } from './fixture.mjs';
import { wechatRequestId } from '../source.js';
import { PACING } from '../../qq/pacing.js';
import { RECOVER_MS } from '../../channels/turns.js';
import { TurnLeases, TURN_RETRY_AFTER_MS } from '../../../authority/src/turns.js';

const rid = event => wechatRequestId({ streamId: 'wechat:private:' + event.account, eventId: event.eventId });
const pending = f => JSON.parse(fs.readFileSync(path.join(f.dir, 'dispatch.pending.json'), 'utf8'));

test('a restart answers a message whose turn was cut off before sending, once; its kept event goes when the turn ends', async t => {
  const f = await fixture(t);
  // The executor never answers the first bridge: the bridge "crashes" with the turn under way.
  f.executor.reply = () => new Promise(() => {});
  const event = f.say('Z01', 'MOCK 晚上几点'), requestId = rid(event);
  await f.poll(); await f.advance(PACING.burstMaxWaitMs);
  assert.equal(f.bridge.state.records[requestId].status, 'processing');
  assert.deepEqual(Object.keys(pending(f)), [requestId]);
  assert.equal(pending(f)[requestId].event.text, 'MOCK 晚上几点');
  f.executor.reply = () => '七点';
  const restarted = f.make();
  await restarted.refreshState();
  const recovered = restarted.recover(); await f.settle(); await f.advance(PACING.burstMaxWaitMs); await recovered;
  assert.deepEqual(f.requests.map(request => request.requestId), [requestId, requestId]);
  assert.deepEqual(f.driver.sent.map(sent => sent.text), ['七点']);
  assert.equal(restarted.state.records[requestId].status, 'sent');
  assert.deepEqual(pending(f), {});
  // The driver's events are read on (the cursor was saved past it): nothing is taken twice.
  await restarted.pollEvents(0); await f.advance(PACING.burstMaxWaitMs);
  assert.deepEqual([f.requests.length, f.driver.sent.length], [2, 1]);
});

test('a restart more than ten minutes later does not answer it: interrupted, and its kept event goes', async t => {
  const f = await fixture(t);
  f.executor.reply = () => new Promise(() => {});
  const event = f.say('Z01', 'MOCK 太久了'), requestId = rid(event);
  await f.poll(); await f.advance(PACING.burstMaxWaitMs);
  f.tick(RECOVER_MS + 1);
  const restarted = f.make();
  assert.equal(restarted.state.records[requestId].status, 'interrupted');
  assert.deepEqual(pending(f), {});
  await restarted.recover();
  assert.equal(f.requests.length, 1);
});

test('a turn waits while the same person has a turn on another channel; a run she starts herself to that person is dropped meanwhile', async t => {
  const f = await fixture(t), leases = new TurnLeases(() => f.now), person = streamId => ({ audience: 'private', personId: 'person:wechat:Z01', streamId });
  f.authority.turnBegin = async ({ streamId, requestId }) => leases.begin('wechat', person(streamId), requestId);
  f.authority.turnRenew = async ({ leaseId }) => leases.renew('wechat', leaseId);
  f.authority.turnEnd = async ({ leaseId }) => leases.end('wechat', leaseId);
  const held = leases.begin('qq', person('qq:1:private:2'), 'MOCK-other');
  f.authority.initiations.push({ id: 'mock-1', kind: 'proactive', streamId: 'wechat:private:Z01', memoryEpoch: 0, expiresAt: f.now + 300000, event: 'MOCK 想找对方' });
  await f.bridge.pollInitiations();
  assert.deepEqual([f.requests.length, f.acks], [0, [{ id: 'mock-1', outcome: 'dropped:person_spoke' }]]);
  f.hooks.sleep = async () => { if (f.sleeps.filter(ms => ms === TURN_RETRY_AFTER_MS).length === 2) leases.end('qq', held.leaseId); };
  f.say('Z01', '在吗'); await f.exchange();
  assert.deepEqual([f.sleeps.filter(ms => ms === TURN_RETRY_AFTER_MS).length, f.requests.length, f.driver.sent.length], [2, 1, 1]);
  // Ended with the turn: the other channel takes the person again at once.
  assert.equal(leases.begin('qq', person('qq:1:private:2'), 'MOCK-other').granted, true);
});
