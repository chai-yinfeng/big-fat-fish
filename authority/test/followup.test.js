import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Authority } from '../src/engine.js';
import { FOLLOWUP, INBOX_RULES } from '../src/initiations.js';
import { renderCard } from '../src/wake.js';

// Her own next line while a private chat is lively (`kind: 'followup'`, `source: 'followup'`). Synthetic data only;
// visibly fake accounts: 12 digits starting with 9999.
const SELF = '999900000001', OWNER = '999900000002', A = '999900000011', B = '999900000012';
const admit = uid => ({ uid, actorId: `qq:${SELF}:user:${uid}`, streamId: `qq:${SELF}:private:${uid}` });
const stream = uid => `qq:${SELF}:private:${uid}`;
const SECOND = 1000, MINUTE = 60 * SECOND;

function fixture(t, { enabled = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-followup-'));
  // 2027-01-15 16:00 in Beijing. `random` 0.5: the wait is 40 seconds.
  const clock = { now: 1_800_000_000_000 };
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now, random: () => 0.5 });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  a.bindActor({ capabilityId: 'qq', externalActorId: `qq:${SELF}:user:${OWNER}`, personId: 'person:owner' });
  a.bindStream({ capabilityId: 'qq', streamId: stream(OWNER), personId: 'person:owner', audience: 'private' });
  a.admitPerson('qq', admit(A)); a.admitPerson('qq', admit(B));
  // Lively: within 30 minutes she wrote and the person wrote at least FOLLOWUP.messages lines.
  if (enabled) a.initiationSettings({ followup: { enabled: true } });
  let seq = 0;
  const say = (uid, text = 'MOCK-话') => { clock.now += SECOND; return a.observe('qq', { eventId: `e-${++seq}`, streamId: stream(uid), actorId: `qq:${SELF}:user:${uid}`, role: 'user', text, at: clock.now }); };
  const her = (uid, text = 'MOCK-她的话') => { clock.now += SECOND; return a.observe('qq', { eventId: `e-${++seq}`, streamId: stream(uid), actorId: 'qq:model', role: 'assistant', text, at: clock.now }); };
  /** A lively stretch: ten lines of the person, then her reply. */
  const chat = uid => { for (let n = 0; n < FOLLOWUP.messages; n++) say(uid); her(uid); };
  const followups = () => a.initiationLog().items.filter(item => item.kind === 'followup');
  const next = () => a.initiationNext('qq', { busy: false, merge: true });
  const own = () => JSON.parse(a.store.db.prepare("SELECT value FROM metadata WHERE key='initiative'").get()?.value ?? '{}');
  return { a, clock, say, her, chat, followups, next, own };
}

test('off by default; on, her reply in a lively private chat registers one request that waits 20-60 s, then goes out once', t => {
  const off = fixture(t, { enabled: false });
  off.chat(A);
  assert.deepEqual(off.followups(), []);
  assert.equal(off.a.initiativeView().followup.enabled, false);
  assert.deepEqual(INBOX_RULES.filter(rule => rule.startsWith('followup_')), ['followup_off', 'followup_wait']);

  const { a, clock, chat, her, followups, next, own } = fixture(t);
  // Not lively yet (one line of the person): nothing.
  const quiet = fixture(t); quiet.say(A); quiet.her(A);
  assert.deepEqual(quiet.followups(), []);
  chat(A);
  assert.deepEqual(followups().map(item => [item.kind, item.status]), [['followup', 'waiting']]);
  // Her second message of the same reply: still one.
  her(A);
  assert.equal(followups().length, 1);
  // The random wait: held, with its own rule, until it is over.
  assert.deepEqual(next(), { initiation: null, reason: 'idle' });
  const inbox = a.initiativeView().inbox.flatMap(entry => entry.items).filter(item => item.kind === 'followup');
  assert.deepEqual(inbox.map(item => [item.kind, item.rule]), [['followup', 'followup_wait']]);
  clock.now += 40 * SECOND;
  const { initiation } = next();
  assert.deepEqual([initiation.kind, initiation.streamId, initiation.memoryEpoch], ['followup', stream(A), 0]);
  assert.deepEqual(Object.keys(initiation).sort(), ['expiresAt', 'id', 'kind', 'memoryEpoch', 'streamId'], 'no event, no job: nothing else rides on it');
  a.initiationAck('qq', { id: initiation.id, outcome: 'sent' });
  assert.equal(a.initiativeView().followup.today, 1);
  assert.equal(Object.values(own().followup.people).flat().length, 1);
  // Its chance is used: her follow-up line itself, and the person's answer to it with her reply, start nothing.
  her(A); chat(A);
  assert.equal(followups().length, 1);
  // A cool-down (both quiet for recentMinutes) and the threshold reached again: a new chance.
  clock.now += 31 * MINUTE;
  her(A);
  assert.equal(followups().length, 1, 'the quiet alone is not lively');
  chat(A);
  assert.equal(followups().length, 2);
  // The log holds the kind, the times and the outcome (and the opaque label every request has), nothing else.
  assert.deepEqual(Object.keys(followups()[1]).sort(), ['createdAt', 'endedAt', 'id', 'issuedAt', 'kind', 'outcome', 'owner', 'person', 'source', 'status']);
});

test('the person writing first drops it and the chance is not used; her next reply registers again', t => {
  const { a, clock, say, chat, followups, next } = fixture(t);
  chat(A);
  say(A, 'MOCK-对方先说了');
  clock.now += 40 * SECOND;
  assert.deepEqual(next(), { initiation: null, reason: 'idle' });
  assert.deepEqual(followups().map(item => item.outcome), ['dropped:person_spoke']);
  chat(A);
  assert.deepEqual(followups().map(item => item.outcome ?? item.status), ['waiting', 'dropped:person_spoke']);
  // The person writes while it still waits and no bridge asked in between: her reply closes the old one and registers anew.
  say(A, 'MOCK-又先说了');
  chat(A);
  assert.deepEqual(followups().map(item => item.outcome ?? item.status), ['waiting', 'dropped:person_spoke', 'dropped:person_spoke']);
  // Expired after FOLLOWUP.ttlMs when no bridge asked.
  clock.now += FOLLOWUP.ttlMs;
  next();
  assert.deepEqual(followups().map(item => item.outcome), ['dropped:expired', 'dropped:person_spoke', 'dropped:person_spoke']);
  // Switched off meanwhile: closed with its own rule.
  chat(A);
  a.initiationSettings({ followup: { enabled: false } });
  clock.now += 40 * SECOND;
  next();
  assert.equal(followups()[0].outcome, 'dropped:followup_off');
  assert.equal(a.initiativeView().followup.today, 0);
});

test('nothing while the world is paused, she is asleep, the fuse was hit today or the spend cap stopped her; it counts against the one fuse', t => {
  const paused = fixture(t);
  paused.a.setWorldPaused({ paused: true });
  paused.chat(A);
  assert.deepEqual(paused.followups(), []);

  const asleep = fixture(t);
  // Asleep as her stored night says.
  const night = asleep.own();
  night.sleep = { day: 'MOCK', sleepAt: asleep.clock.now - MINUTE, wakeAt: asleep.clock.now + 6 * 60 * MINUTE, fellAt: asleep.clock.now - MINUTE };
  asleep.a.store.db.prepare("INSERT INTO metadata(key,value) VALUES('initiative',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(night));
  asleep.chat(A);
  assert.deepEqual(asleep.followups(), []);

  const budget = fixture(t);
  budget.chat(A);
  budget.clock.now += 40 * SECOND;
  const { initiation } = budget.next();
  budget.a.initiationAck('qq', { id: initiation.id, outcome: 'deferred:budget' });
  budget.clock.now += 31 * MINUTE;
  budget.chat(B);
  assert.equal(budget.followups().length, 1, 'stopped for the rest of the day');
  assert.equal(budget.a.initiativeView().followup.today, 0, 'refused by the cap: nothing went out');

  // The fuse: one a day; the second would hit it, so it trips (as for a reach-out) and nothing is registered.
  const { a, clock, chat, followups, next, own } = fixture(t);
  a.initiationSettings({ reach: { fuses: { per_day: 1 } } });
  chat(A); clock.now += 40 * SECOND;
  a.initiationAck('qq', { id: next().initiation.id, outcome: 'sent' });
  chat(B);
  assert.equal(followups().length, 1);
  assert.equal(own().fuse.name, 'per_day');
  assert.equal(a.initiativeView().fuse.name, 'per_day');
  // The owner is told once (a fixed notice), and nothing more today.
  assert.equal(a.initiationLog().items.filter(item => item.kind === 'notice').length, 1);
  clock.now += 31 * MINUTE; chat(A);
  assert.equal(followups().length, 1);
});

test('her wake-up card says how many times she added a line in a lively chat with that person today, and nothing when none', () => {
  const stats = { firstAt: 0, lastAt: 1, lastUserAt: 1, lastSelfAt: 1, lines14: 3, todayUser: 2, todaySelf: 2, reachedAt: null, unanswered: 0, reached7: 0 };
  const card = followupsToday => renderCard({ label: 'p-000000', stats: { ...stats, followupsToday }, intents: [], digests: [] }, 2);
  assert.ok(card(2).includes('  今天你们聊得起劲时，你回完又接着说过 2 次。'));
  assert.ok(!card(0).includes('聊得起劲'));
});
