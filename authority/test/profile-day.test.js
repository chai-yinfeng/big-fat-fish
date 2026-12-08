import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Authority, DEFAULT_ENTITY_ID } from '../src/engine.js';

// The line-by-line standing profile (no portrait) is fixed for a Beijing day; a forget, a merge or its undo and a pin
// change take effect at once. Synthetic data only; visibly fake accounts: 12 digits starting with 9999.
const SELF = '999900000001', OWNER_UID = '999900000002', A_UID = '999900000011', B_UID = '999900000012';
const stream = uid => `qq:${SELF}:private:${uid}`, actor = uid => `qq:${SELF}:user:${uid}`;
const A = `person:qq:${A_UID}`, B = `person:qq:${B_UID}`;
const HOUR = 3600000;
// 12:00 Beijing time on a day.
const NOON = Date.UTC(2027, 0, 11, 4);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-profile-day-'));
  const clock = { now: NOON };
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  a.bindActor({ capabilityId: 'qq', externalActorId: actor(OWNER_UID), personId: 'person:owner' });
  a.bindStream({ capabilityId: 'qq', streamId: stream(OWNER_UID), personId: 'person:owner', audience: 'private' });
  a.admitPerson('qq', { uid: A_UID, actorId: actor(A_UID), streamId: stream(A_UID) });
  a.admitPerson('qq', { uid: B_UID, actorId: actor(B_UID), streamId: stream(B_UID) });
  let seq = 0;
  const say = (uid, text) => { clock.now += 1000; return a.observe('qq', { eventId: `e-${++seq}`, streamId: stream(uid), actorId: actor(uid), role: 'user', text, at: clock.now }).observationId; };
  /** A fact the person reports, accepted; returns its memory ID. */
  const fact = (uid, key, value) => {
    const text = `MOCK-${key}是${value}`, observationId = say(uid, text);
    a.submit('qq', { proposalId: `p-${++seq}`, observationId, type: 'fact.report', payload: { key, value, quote: text } });
    assert.equal(a.processPending()[0].status, 'accepted');
    return a.store.db.prepare("SELECT id FROM memory_items WHERE collection='facts' AND status='active' AND json_extract(body,'$.key')=?").get(key).id;
  };
  const profile = uid => a.context('qq', { streamId: stream(uid), query: '', budgetChars: 1, profile: true }).profileText;
  return { a, clock, say, fact, profile };
}

test('a new fact reaches the standing profile the next Beijing day, not during the day it is learnt', t => {
  const { clock, fact, profile } = fixture(t);
  fact(A_UID, 'MOCK-宠物', 'MOCK-煤球');
  const first = profile(A_UID);
  assert.match(first, /MOCK-煤球/);
  fact(A_UID, 'MOCK-城市', 'MOCK-青岛');
  // Replaced too: the old value stays in today's profile, the new one waits.
  fact(A_UID, 'MOCK-宠物', 'MOCK-雪球');
  clock.now += 6 * HOUR;
  assert.equal(profile(A_UID), first);
  // Somebody else's first context of the day fixes their own list only.
  fact(B_UID, 'MOCK-爱好', 'MOCK-爬山');
  assert.match(profile(B_UID), /MOCK-爬山/);
  assert.equal(profile(A_UID), first);
  // Past midnight Beijing time: fixed again.
  clock.now = NOON + 12 * HOUR + 1000;
  const next = profile(A_UID);
  assert.notEqual(next, first);
  assert.match(next, /MOCK-青岛/);
  assert.match(next, /MOCK-雪球/);
  assert.doesNotMatch(next, /MOCK-煤球/);
});

test('a forget, a pin change, a merge and its undo change the standing profile at once', t => {
  const { a, fact, profile } = fixture(t);
  const pet = fact(A_UID, 'MOCK-宠物', 'MOCK-煤球');
  fact(A_UID, 'MOCK-城市', 'MOCK-青岛');
  assert.match(profile(A_UID), /MOCK-青岛/);
  const day = () => JSON.parse(a.store.db.prepare("SELECT value FROM metadata WHERE key='profile.days'").get()?.value ?? '{}');
  assert.deepEqual(Object.values(day()).map(list => list.ids.length), [2]);
  // A pin set: shown at once (and first).
  fact(A_UID, 'MOCK-生日', 'MOCK-三月');
  const birthday = a.store.db.prepare("SELECT id FROM memory_items WHERE json_extract(body,'$.key')='MOCK-生日'").get().id;
  assert.doesNotMatch(profile(A_UID), /MOCK-三月/);
  a.setMemoryRetention({ entityId: DEFAULT_ENTITY_ID, id: birthday, pinned: true });
  assert.match(profile(A_UID), /MOCK-三月/);
  // Importance alone changes nothing today.
  const pinned = profile(A_UID);
  a.setMemoryRetention({ entityId: DEFAULT_ENTITY_ID, id: pet, importance: 0.1 });
  assert.equal(profile(A_UID), pinned);
  // A merge of B into A: B's fact is in A's profile at once; the undo takes it out at once.
  fact(B_UID, 'MOCK-爱好', 'MOCK-爬山');
  assert.doesNotMatch(profile(A_UID), /MOCK-爬山/);
  const merged = a.mergePeople({ from: a.store.db.prepare('SELECT person_id FROM streams WHERE stream_id=?').get(stream(B_UID)).person_id, into: A });
  assert.match(profile(A_UID), /MOCK-爬山/);
  a.undoPersonMerge({ id: merged.id });
  assert.doesNotMatch(profile(A_UID), /MOCK-爬山/);
  assert.match(profile(B_UID), /MOCK-爬山/);
  // A forget (the world paused, as it must be): gone at once.
  assert.match(profile(A_UID), /MOCK-煤球/);
  a.setWorldPaused({ paused: true });
  const preview = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [pet] });
  a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: [pet], expectedMemoryEpoch: preview.memoryEpoch });
  assert.doesNotMatch(profile(A_UID), /MOCK-煤球/);
  assert.match(profile(A_UID), /MOCK-青岛/);
});
