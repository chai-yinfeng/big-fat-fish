import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Authority, DEFAULT_ENTITY_ID } from '../src/engine.js';
import { opaquePerson } from '../src/context.js';
import { INITIATION, INBOX_RULES } from '../src/initiations.js';

// The scheduler and each person's inbox: one person's ripe things in one conversation become one turn for a bridge
// that says it can run that (`merge`), and nothing changes for a bridge that does not.
// Visibly fake accounts: 12 digits starting with 9999.
const SELF = '999900000001', OWNER = '999900000002', A = '999900000011', B = '999900000012';
const admit = uid => ({ uid, actorId: `qq:${SELF}:user:${uid}`, streamId: `qq:${SELF}:private:${uid}` });
const MINUTE = 60000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const stream = uid => `qq:${SELF}:private:${uid}`, person = uid => uid === OWNER ? 'person:owner' : `person:qq:${uid}`, label = uid => opaquePerson(person(uid));
const OWN = 'qq:self';
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-inbox-'));
  // 2027-01-15 16:00 in Beijing.
  const clock = { now: 1_800_000_000_000 };
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now, random: () => 0.5 });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  a.bindActor({ capabilityId: 'qq', externalActorId: `qq:${SELF}:user:${OWNER}`, personId: 'person:owner' });
  a.bindStream({ capabilityId: 'qq', streamId: stream(OWNER), personId: 'person:owner', audience: 'private' });
  a.admitPerson('qq', admit(A)); a.admitPerson('qq', admit(B));
  let seq = 0;
  const say = uid => a.observe('qq', { eventId: `e-${++seq}`, streamId: stream(uid), actorId: `qq:${SELF}:user:${uid}`, role: 'user', text: 'MOCK 说句话', at: clock.now });
  const job = uid => ({ id: 'job:' + randomUUID(), capability: 'demo', status: 'done', failureCode: null, scope: { entityId: DEFAULT_ENTITY_ID, streamId: stream(uid), personId: person(uid), audience: 'private', memoryEpoch: 0 }, source: { requestId: 'MOCK-request', sourceEventId: null }, endedAt: clock.now, worldRevision: a.worldStatus().revision, expiresAt: clock.now + 7 * DAY, notice: 'pending' });
  const next = (jobs = [], input = {}) => a.initiationNext('qq', input, jobs);
  const merging = (jobs = []) => next(jobs, { merge: true });
  /** Her reach-out to `uid` waiting: she woke, named them, and the wake-up ended. */
  const reachOut = uid => {
    a.initiationSettings({ wake: { enabled: true }, reach: { enabled: true, recentMinutes: 0, people: { [label(uid)]: true } } });
    a.initiativeWake();
    const wake = next().initiation;
    assert.equal(wake.kind, 'wake');
    assert.deepEqual(a.selfRecord('qq', { streamId: OWN, reach: [{ label: label(uid), reason: 'MOCK 想聊聊' }] }).reach, ['accepted']);
    a.initiationAck('qq', { id: wake.id, outcome: 'done' });
  };
  const items = () => a.initiationLog().items;
  return { a, clock, say, job, next, merging, reachOut, items, notices: () => a.drainJobNotices() };
}

test('a bridge that says it can merge gets her reach-out and the finished jobs of the same conversation as one turn; Authority carries the job references, never a result', t => {
  const { a, say, job, merging, reachOut, items, notices } = fixture(t);
  say(OWNER); say(A); reachOut(A);
  const first = job(A), second = job(A), other = job(B);
  notices();
  const { initiation } = merging([first, second, other]);
  assert.deepEqual([initiation.kind, initiation.streamId, initiation.jobRefs], ['proactive', stream(A), [first.id, second.id]]);
  // What she wants to say is the event; the jobs are references only. It answers what the person asked for: not light.
  assert.match(initiation.event, /^你想找他说说话：/);
  assert.equal(initiation.light, undefined);
  assert.ok(!JSON.stringify(initiation).includes('MOCK-RESULT'));
  assert.deepEqual(notices(), [{ id: first.id, state: 'issued' }, { id: second.id, state: 'issued' }]);
  // Each job is a request of its own, out and merged into her reach-out; B's job is not part of it.
  const merged = items().filter(item => item.mergedInto === initiation.id);
  assert.deepEqual(merged.map(item => [item.kind, item.status]), [['completion', 'issued'], ['completion', 'issued']]);
  // One request is out on the channel: B's job waits for the next ask.
  assert.deepEqual(merging([other]), { initiation: null, reason: 'busy' });
  // A merged job is never reported on its own; the one report ends them all, once.
  assert.throws(() => a.initiationAck('qq', { id: merged[0].id, outcome: 'sent' }), { code: 'CONFLICT' });
  notices();
  assert.deepEqual(a.initiationAck('qq', { id: initiation.id, outcome: 'sent' }), { status: 'recorded' });
  assert.deepEqual(notices(), [{ id: first.id, state: 'closed', outcome: 'sent' }, { id: second.id, state: 'closed', outcome: 'sent' }]);
  assert.deepEqual(items().filter(item => item.id === initiation.id || item.mergedInto === initiation.id).map(item => item.outcome), ['sent', 'sent', 'sent']);
  assert.deepEqual(a.initiationAck('qq', { id: initiation.id, outcome: 'sent' }), { status: 'recorded', replayed: true });
  assert.throws(() => a.initiationAck('qq', { id: initiation.id, outcome: 'unknown' }), { code: 'CONFLICT' });
  assert.deepEqual(notices(), []);
  // Told, they are never handed out again; B's job goes now, alone.
  const later = merging([first, second, other]).initiation;
  assert.deepEqual([later.kind, later.streamId, later.jobRef, later.jobRefs], ['completion', stream(B), other.id, undefined]);
});

test('a bridge that does not say so is handed exactly what it was before: her reach-out alone (light), then each job alone', t => {
  const { a, say, job, next, reachOut } = fixture(t);
  say(OWNER); say(A); reachOut(A);
  const first = job(A), second = job(A);
  const reach = next([first, second]).initiation;
  assert.deepEqual(Object.keys(reach).sort(), ['event', 'expiresAt', 'id', 'kind', 'light', 'memoryEpoch', 'streamId']);
  assert.equal(reach.light, true);
  a.initiationAck('qq', { id: reach.id, outcome: 'sent' });
  for (const done of [first, second]) {
    const { initiation } = next([first, second]);
    assert.deepEqual(Object.keys(initiation).sort(), ['expiresAt', 'id', 'jobRef', 'kind', 'memoryEpoch', 'streamId']);
    assert.equal(initiation.jobRef, done.id);
    a.initiationAck('qq', { id: initiation.id, outcome: 'sent' });
  }
  // `merge:false` is the same as saying nothing; anything but a boolean is refused.
  const third = job(A), fourth = job(A);
  assert.equal(next([third, fourth], { merge: false }).initiation.jobRefs, undefined);
  assert.throws(() => next([], { merge: 'yes' }), { code: 'VALIDATION_ERROR' });
});

test('several finished jobs of one conversation are one turn; at most INITIATION.mergeJobs ride along, the rest come next', t => {
  const { a, job, merging } = fixture(t);
  const jobs = Array.from({ length: INITIATION.mergeJobs + 2 }, () => job(A));
  const { initiation } = merging(jobs);
  assert.deepEqual([initiation.kind, initiation.jobRef, initiation.jobRefs], ['completion', jobs[0].id, jobs.slice(0, INITIATION.mergeJobs + 1).map(item => item.id)]);
  a.initiationAck('qq', { id: initiation.id, outcome: 'sent' });
  const rest = merging(jobs).initiation;
  assert.deepEqual(rest.jobRefs, undefined);
  assert.equal(rest.jobRef, jobs.at(-1).id);
});

test('a merged turn that went wrong ends every part alike: unknown is never resent, failed rides on the next message, and an unreported one closes as unknown together', t => {
  const { a, clock, say, job, merging, carry = uid => a.initiationCarry('qq', { streamId: stream(uid) }, []), reachOut, notices, items } = fixture(t);
  say(OWNER); say(A); reachOut(A);
  let done = job(A), turn = merging([done]).initiation;
  notices();
  a.initiationAck('qq', { id: turn.id, outcome: 'unknown' });
  assert.deepEqual(notices(), [{ id: done.id, state: 'closed', outcome: 'unknown' }]);
  assert.deepEqual([merging([done]), carry(A)], [{ initiation: null, reason: 'idle' }, { initiation: null }]);
  // Nothing sent: the job goes back to riding on the person's next message, her reach-out is over.
  clock.now += 10 * MINUTE; reachOut(A); done = job(A); turn = merging([done]).initiation; notices();
  a.initiationAck('qq', { id: turn.id, outcome: 'failed' });
  assert.deepEqual(notices(), [{ id: done.id, state: 'carry', outcome: 'failed' }]);
  // No report at all within the report time: all of it is unknown; the bridge's late report replaces it once.
  clock.now += 10 * MINUTE; reachOut(A); done = job(A); turn = merging([done]).initiation; notices();
  clock.now += INITIATION.reportMs;
  assert.deepEqual(items().filter(item => item.id === turn.id || item.mergedInto === turn.id).map(item => item.outcome), ['unknown', 'unknown']);
  assert.deepEqual(notices(), [{ id: done.id, state: 'closed', outcome: 'unknown' }]);
  a.initiationAck('qq', { id: turn.id, outcome: 'sent' });
  assert.deepEqual(items().filter(item => item.id === turn.id || item.mergedInto === turn.id).map(item => item.outcome), ['sent', 'sent']);
});

test('only what may still be told in that very conversation is merged: a job claiming another conversation of the same person, or an older memory epoch, is not, and her reach-out goes alone and light', t => {
  const { a, say, job, merging, reachOut } = fixture(t);
  a.registerCapability({ id: 'mock', policy: 'conversation.v1' });
  say(OWNER); say(A); reachOut(A);
  const elsewhere = job(A); elsewhere.scope.streamId = 'mock:private:MOCK-A';
  const stale = job(A); stale.scope.memoryEpoch = 5;
  const { initiation } = merging([elsewhere, stale]);
  assert.deepEqual([initiation.kind, initiation.jobRefs, initiation.light], ['proactive', undefined, true]);
});

test('each person\'s inbox, read-only: what waits for them and the rule it waits on, finished jobs included; labels, kinds and rule names only', t => {
  const { a, clock, say, job, next, reachOut } = fixture(t);
  say(OWNER); say(A); say(B);
  assert.deepEqual(a.initiativeView().inbox, []);
  assert.ok(INBOX_RULES.includes('next_poll') && INBOX_RULES.includes('person_spoke'));
  reachOut(A);
  const forA = job(A), forB = job(B), late = job(B); late.endedAt = clock.now - INITIATION.completionMs - MINUTE;
  const carried = job(B); carried.notice = 'carry';
  const before = JSON.stringify(a.initiationLog());
  const inbox = a.initiativeView([forA, forB, late, carried]).inbox;
  // Reading it changes nothing.
  assert.equal(JSON.stringify(a.initiationLog()), before);
  assert.deepEqual(inbox.map(entry => entry.person), [label(A), label(B)].sort());
  const of = uid => inbox.find(entry => entry.person === label(uid)).items.map(item => [item.kind, item.source, item.status, item.rule]);
  assert.deepEqual(of(A), [['proactive', 'reach', 'waiting', 'next_poll'], ['completion', 'job', 'ready', 'queued']]);
  assert.deepEqual(of(B), [['completion', 'job', 'ready', 'queued'], ['completion', 'job', 'ready', 'carry_only'], ['completion', 'job', 'ready', 'carry_only']]);
  assert.ok(!/MOCK 想聊聊|9999\d{8}|person:|private:/.test(JSON.stringify(inbox)));
  // Out: the reach-out is `out`, everything else of that channel waits on it.
  const out = next([]).initiation;
  const view = a.initiativeView([forA]).inbox;
  assert.deepEqual(view.find(entry => entry.person === label(A)).items.map(item => [item.id === out.id, item.rule]), [[true, 'out'], [false, 'channel_busy']]);
  // A waiting request that a rule would close shows that rule (the person spoke first).
  a.initiationAck('qq', { id: out.id, outcome: 'sent' });
  clock.now += 10 * MINUTE; reachOut(A); say(A);
  assert.deepEqual(a.initiativeView().inbox.find(entry => entry.person === label(A)).items.map(item => item.rule), ['person_spoke']);
});
