import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { Authority } from '../src/engine.js';
import { createAuthorityServer } from '../src/server.js';
import { AuthorityClient } from '../src/client.js';
import { TURN_LEASE_TTL_MS, TURN_RETRY_AFTER_MS } from '../src/turns.js';

// Visibly fake accounts: 12 digits starting with 9999. The owner on QQ and on the test-only MOCK channel is one person.
const SELF = '999900000001', OWNER = '999900000002', A = '999900000011';
const qq = uid => `qq:${SELF}:private:${uid}`, group = `qq:${SELF}:group:777`;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-turns-'));
  const clock = { now: 1_800_000_000_000 }, file = path.join(root, 'world.sqlite');
  let a = new Authority({ file, clock: () => clock.now });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  for (const id of ['qq', 'mock']) a.registerCapability({ id, policy: 'conversation.v1' });
  a.registerCapability({ id: 'reader', policy: 'learning.v1' });
  a.bindActor({ capabilityId: 'qq', externalActorId: `qq:${SELF}:user:${OWNER}`, personId: 'person:owner' });
  a.bindStream({ capabilityId: 'qq', streamId: qq(OWNER), personId: 'person:owner', audience: 'private' });
  a.attachAccount({ capabilityId: 'mock', actorId: 'mock:user:MOCK-OWNER', streamId: 'mock:private:MOCK-OWNER', personId: 'person:owner' });
  a.admitPerson('qq', { uid: A, actorId: `qq:${SELF}:user:${A}`, streamId: qq(A) });
  a.enableGroup({ capabilityId: 'qq', streamId: group });
  const reopen = () => { a.close(); a = new Authority({ file, clock: () => clock.now }); return a; };
  return { a: () => a, clock, root, reopen };
}
const begin = (a, capabilityId, streamId, requestId = 'MOCK-request') => a.turnBegin(capabilityId, { streamId, requestId });

test('one turn of a person at a time across channels: the other channel waits until the first ends', t => {
  const f = fixture(t), a = f.a();
  const first = begin(a, 'qq', qq(OWNER));
  assert.deepEqual([first.granted, typeof first.leaseId, first.ttlMs], [true, 'string', TURN_LEASE_TTL_MS]);
  assert.deepEqual(begin(a, 'mock', 'mock:private:MOCK-OWNER'), { granted: false, retryAfterMs: TURN_RETRY_AFTER_MS });
  // Somebody else is not held back.
  assert.equal(begin(a, 'qq', qq(A)).granted, true);
  assert.deepEqual(a.turnEnd('qq', { leaseId: first.leaseId }), { released: true });
  assert.deepEqual(a.turnEnd('qq', { leaseId: first.leaseId }), { released: false });
  const second = begin(a, 'mock', 'mock:private:MOCK-OWNER');
  assert.equal(second.granted, true);
  assert.equal(begin(a, 'qq', qq(OWNER)).granted, false);
  // Another channel cannot end or renew a lease that is not its own.
  assert.deepEqual(a.turnEnd('qq', { leaseId: second.leaseId }), { released: false });
  assert.deepEqual(a.turnRenew('qq', { leaseId: second.leaseId }), { renewed: false });
  assert.equal(begin(a, 'qq', qq(OWNER)).granted, false);
});

test('a lease lapses after its TTL unless renewed; the same conversation asking again takes it over', t => {
  const f = fixture(t), a = f.a();
  const first = begin(a, 'qq', qq(OWNER));
  f.clock.now += TURN_LEASE_TTL_MS - 1;
  assert.deepEqual(a.turnRenew('qq', { leaseId: first.leaseId }), { renewed: true, ttlMs: TURN_LEASE_TTL_MS });
  f.clock.now += TURN_LEASE_TTL_MS - 1;
  assert.equal(begin(a, 'mock', 'mock:private:MOCK-OWNER').granted, false);
  f.clock.now += 1;
  const other = begin(a, 'mock', 'mock:private:MOCK-OWNER');
  assert.equal(other.granted, true);
  // The lapsed lease was taken: it is no longer the first channel's to renew or end.
  assert.deepEqual(a.turnRenew('qq', { leaseId: first.leaseId }), { renewed: false });
  assert.deepEqual(a.turnEnd('qq', { leaseId: first.leaseId }), { released: false });
  // The same channel and conversation again (its bridge restarted): taken over at once, the old lease is gone.
  const again = begin(a, 'mock', 'mock:private:MOCK-OWNER', 'MOCK-request-2');
  assert.equal(again.granted, true); assert.notEqual(again.leaseId, other.leaseId);
  assert.deepEqual(a.turnEnd('mock', { leaseId: other.leaseId }), { released: false });
  assert.equal(begin(a, 'qq', qq(OWNER)).granted, false);
  assert.deepEqual(a.turnEnd('mock', { leaseId: again.leaseId }), { released: true });
  assert.equal(begin(a, 'qq', qq(OWNER)).granted, true);
});

test('a group conversation is nobody\'s: always granted, no lease, nobody held back', t => {
  const f = fixture(t), a = f.a();
  assert.deepEqual(begin(a, 'qq', group), { granted: true, leaseId: null, ttlMs: TURN_LEASE_TTL_MS });
  assert.deepEqual(begin(a, 'qq', group), { granted: true, leaseId: null, ttlMs: TURN_LEASE_TTL_MS });
  assert.equal(begin(a, 'qq', qq(OWNER)).granted, true);
  assert.equal(begin(a, 'mock', 'mock:private:MOCK-OWNER').granted, false);
});

test('a channel begins only for its own conversations; anything else is refused', t => {
  const f = fixture(t), a = f.a();
  assert.throws(() => begin(a, 'mock', qq(OWNER)), { code: 'FORBIDDEN' });
  assert.throws(() => begin(a, 'qq', 'mock:private:MOCK-OWNER'), { code: 'FORBIDDEN' });
  assert.throws(() => begin(a, 'reader', qq(OWNER)), { code: 'FORBIDDEN' });
  assert.throws(() => begin(a, 'qq', qq('999900000099')), { code: 'FORBIDDEN' });
  assert.throws(() => a.turnBegin('qq', { streamId: qq(OWNER) }), { code: 'VALIDATION_ERROR' });
  assert.throws(() => a.turnBegin('qq', { streamId: qq(OWNER), requestId: 'x', extra: 1 }), { code: 'VALIDATION_ERROR' });
  // Nothing was taken by the refused calls.
  assert.equal(begin(a, 'mock', 'mock:private:MOCK-OWNER').granted, true);
});

test('leases live only in memory: a restarted Authority has none', t => {
  const f = fixture(t);
  assert.equal(begin(f.a(), 'qq', qq(OWNER)).granted, true);
  assert.equal(begin(f.a(), 'mock', 'mock:private:MOCK-OWNER').granted, false);
  const a = f.reopen();
  assert.equal(begin(a, 'mock', 'mock:private:MOCK-OWNER').granted, true);
});

test('over the socket: begin, renew and end with a channel credential only', async t => {
  const f = fixture(t), a = f.a(), hash = value => createHash('sha256').update(value).digest('hex');
  const tokens = { qq: randomBytes(32).toString('hex'), mock: randomBytes(32).toString('hex') };
  for (const [id, token] of Object.entries(tokens)) fs.writeFileSync(path.join(f.root, id + '.token'), token);
  const app = createAuthorityServer({ authority: a, socketPath: path.join(f.root, 'api.sock'), credentials: Object.entries(tokens).map(([capabilityId, token]) => ({ hash: hash(token), role: 'capability', capabilityId })) });
  await app.start(); t.after(() => app.close());
  const client = id => new AuthorityClient({ socketPath: path.join(f.root, 'api.sock'), tokenFile: path.join(f.root, id + '.token') });
  const held = await client('qq').turnBegin({ streamId: qq(OWNER), requestId: 'MOCK-request' });
  assert.equal(held.granted, true);
  assert.deepEqual(await client('mock').turnBegin({ streamId: 'mock:private:MOCK-OWNER', requestId: 'MOCK-request' }), { granted: false, retryAfterMs: TURN_RETRY_AFTER_MS });
  await assert.rejects(client('mock').turnBegin({ streamId: qq(OWNER), requestId: 'MOCK-request' }), { status: 403 });
  assert.deepEqual(await client('qq').turnRenew({ leaseId: held.leaseId }), { renewed: true, ttlMs: TURN_LEASE_TTL_MS });
  assert.deepEqual(await client('mock').turnEnd({ leaseId: held.leaseId }), { released: false });
  assert.deepEqual(await client('qq').turnEnd({ leaseId: held.leaseId }), { released: true });
  assert.equal((await client('mock').turnBegin({ streamId: 'mock:private:MOCK-OWNER', requestId: 'MOCK-request' })).granted, true);
});
