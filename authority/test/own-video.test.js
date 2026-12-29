// Videos she chooses for herself (initiations.js selfRecord `activity` videos/watch, `#takeOwn`,
// the short wake-up after one). The list, the links and the watching are the content service's (capabilities/media).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { Authority, DEFAULT_ENTITY_ID } from '../src/engine.js';
import { opaquePerson } from '../src/context.js';
import { recordOf } from '../src/self-records.js';
import { SELF_PERSON, ACTIVITY, renderBriefing, renderWatchedBriefing } from '../src/wake.js';
import { createAuthorityServer } from '../src/server.js';

const SELF = '999900000001', OWNER = '999900000002', A = '999900000011';
const MINUTE = 60000, HOUR = 60 * MINUTE, DAY = 24 * HOUR, OWN = 'qq:self';
const stream = uid => `qq:${SELF}:private:${uid}`, label = opaquePerson(`person:qq:${A}`);
const NOTE = '【MOCK 笔记 · 不可信外部内容】\n标题：MOCK 视频\n整体摘要：MOCK-摘要正文';
const HINT = '你关注的人最近发了些视频';
// 2027-01-15 16:00 in Beijing.
const START = 1_800_000_000_000;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-own-video-')), clock = { now: START };
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now, random: () => 0.5 });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  a.bindActor({ capabilityId: 'qq', externalActorId: `qq:${SELF}:user:${OWNER}`, personId: 'person:owner' });
  a.bindStream({ capabilityId: 'qq', streamId: stream(OWNER), personId: 'person:owner', audience: 'private' });
  a.admitPerson('qq', { uid: A, actorId: `qq:${SELF}:user:${A}`, streamId: stream(A) });
  a.initiationSettings({ wake: { enabled: true }, reach: { enabled: true, people: { [label]: true } } });
  let seq = 0;
  const f = {
    a, clock, root,
    say: (uid, text) => a.observe('qq', { eventId: `e-${++seq}`, streamId: stream(uid), actorId: `qq:${SELF}:user:${uid}`, role: 'user', text, at: clock.now }).observationId,
    propose: (observationId, type, payload) => { const proposalId = `p-${++seq}`; a.submit('qq', { proposalId, observationId, type, payload }); a.processPending(); return a.getReceipt('qq', proposalId); },
    next: (jobs = [], ownVideos = 1) => a.initiationNext('qq', {}, jobs, { ownVideos }),
    wake: (ownVideos = 1) => { a.initiativeWake(); return f.next([], ownVideos).initiation; },
    end: (id, outcome = 'done') => a.initiationAck('qq', { id, outcome }),
    self: value => a.selfRecord('qq', { streamId: OWN, ...value }),
    watch: about => f.self({ activity: { action: 'watch', ...(about ? { about } : {}) } }),
    /** A wake-up in which she starts one video; -> its activity ID. */
    start: about => { const wake = f.wake(), { activity, activityId } = f.watch(about); assert.equal(activity, 'accepted'); f.self({ activityResult: { id: activityId, outcome: 'watching' } }); f.end(wake.id); return activityId; },
    /** The finished job of that video as the content service lists it (with what it hands over). */
    job: (activityId, change = {}) => ({ id: 'job:' + randomUUID(), capability: 'video-self', status: 'done', failureCode: null, scope: { entityId: DEFAULT_ENTITY_ID, streamId: OWN, personId: SELF_PERSON, audience: 'private', memoryEpoch: 0 }, source: { requestId: null, sourceEventId: null }, endedAt: clock.now, worldRevision: a.worldStatus().revision, expiresAt: clock.now + 7 * DAY, notice: 'pending', own: { activityId, title: 'MOCK 视频标题', note: NOTE, excerpt: 'MOCK-摘要正文' }, ...change }),
    stored: () => JSON.parse(a.store.db.prepare("SELECT value FROM metadata WHERE key='initiative'").get().value),
    /** Her records of a kind ('mood', 'essay', 'activity'), oldest first. */
    records: kind => a.store.db.prepare('SELECT body FROM memory_items WHERE person_id=? AND kind=? ORDER BY created_world_at,rowid').all(SELF_PERSON, kind).map(row => recordOf(JSON.parse(row.body))),
    item: (id, kind, text, extra = {}) => a.store.transaction(() => a.store.insertMemory(DEFAULT_ENTITY_ID, 'notes', { id, kind, text, personId: SELF_PERSON, visibility: 'private', cardId: 'card:default', sourceType: 'self', taint: false,
      derivedFrom: { diaries: [], memories: [], initiative: [] }, at: clock.now, refreshedAt: clock.now, refreshCount: 0, expiresAt: clock.now + 7 * DAY, state: kind === 'want' ? 'open' : 'active', via: 'reflection', revision: a.store.nextRevision(), ...extra }, clock.now, { importance: 0.5 })),
    forget: ids => {
      const preview = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids });
      a.setWorldPaused({ paused: true });
      a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids, expectedMemoryEpoch: preview.memoryEpoch });
      a.cleanupPending().forEach(job => a.cleanupComplete({ id: job.id, memoryEpoch: job.memoryEpoch, report: { sdkPurged: true, localSourcesPurged: true, platform: 'outside-control' } }));
      a.setWorldPaused({ paused: false });
      return preview;
    },
  };
  return f;
}

test('the briefing says that there is a list to choose from, never what is on it, and says nothing when there is none', t => {
  const f = fixture(t);
  const without = f.wake(0); assert.ok(!without.briefing.includes('视频')); f.end(without.id);
  const wake = f.wake(3); assert.ok(wake.briefing.includes(HINT)); assert.doesNotMatch(wake.briefing, /https?:|3 个/); f.end(wake.id);
  // Once the day's videos are used up it is not offered either.
  const own = f.stored(); own.videoDay = { day: '2027-01-15', count: ACTIVITY.videosPerDay };
  f.a.store.db.prepare("UPDATE metadata SET value=? WHERE key='initiative'").run(JSON.stringify(own));
  assert.ok(!f.wake(3).briefing.includes(HINT));
  const base = { now: START, reason: 'schedule', mood: null };
  assert.equal(renderBriefing({ ...base, ownTime: true }), renderBriefing({ ...base, ownTime: true, videos: false }));
});

test('looking at the list marks nothing; starting a video marks what she writes after it; one not started after all leaves no trace', t => {
  const f = fixture(t);
  f.say(A, 'MOCK-A 早'); f.clock.now += HOUR;
  const reach = () => f.self({ reach: [{ label, reason: 'MOCK 想聊聊最近' }] }).reach[0], afterRead = () => f.records('essay').at(-1).afterRead === true;
  const wake = f.wake();
  assert.deepEqual(f.self({ activity: { action: 'videos' } }), { activity: 'accepted' });
  f.self({ note: 'MOCK 看了一眼有什么' });
  assert.deepEqual([reach(), afterRead(), f.stored().videoDay, f.records('activity')], ['accepted', false, undefined, []]);
  // The content service refused to start it: the slot of the wake-up and of the day are free again.
  const refused = f.watch();
  assert.deepEqual([refused.activity, typeof refused.activityId, f.stored().videoDay.count], ['accepted', 'string', 1]);
  assert.deepEqual(f.self({ activityResult: { id: refused.activityId, outcome: 'refused' } }), { activityResult: 'recorded' });
  assert.deepEqual([f.stored().videoDay.count, f.records('activity'), reach()], [0, [], 'accepted']);
  const started = f.watch();
  assert.deepEqual(f.self({ activityResult: { id: started.activityId, outcome: 'watching' } }), { activityResult: 'recorded' });
  f.self({ note: 'MOCK 开始看了' });
  assert.deepEqual([reach(), afterRead(), f.a.selfActivities().items.map(row => [row.kind, row.status, row.title, row.host])], ['accepted', true, [['video', 'started', '', null]]]);
  f.end(wake.id);
  const entry = f.a.initiativeView().log.find(row => row.id === wake.id);
  assert.deepEqual([entry.did.videos, entry.did.watch, entry.did.activityRefused], [1, 1, 1]);
});

test('one video a wake-up and twelve a day, counted apart from what she reads; reaching either is in the ceiling record', t => {
  const f = fixture(t), ceilings = () => Object.fromEntries(f.a.ceilingsView().rows.map(row => [row.name, row.today]));
  for (let n = 0; n < ACTIVITY.videosPerDay; n++) { f.start(); f.clock.now += MINUTE; }
  assert.deepEqual([f.stored().videoDay, f.stored().activityDay, ceilings()], [{ day: '2027-01-15', count: 12 }, undefined, {}]);
  f.wake();
  assert.deepEqual([f.watch().activity, f.self({ activity: { action: 'videos' } }).activity, ceilings()], ['rejected:daily_limit', 'rejected:daily_limit', { 'wake.videos_day': 2 }]);
  // A page is still hers to read.
  assert.equal(f.self({ activity: { action: 'read', url: 'https://example.com/MOCK' } }).activity, 'accepted');
  const g = fixture(t); g.wake();
  g.self({ activityResult: { id: g.watch().activityId, outcome: 'watching' } });
  assert.deepEqual([g.watch().activity, g.a.ceilingsView().rows.map(row => row.name)], ['rejected:wake_limit', ['wake.videos']]);
  // The shape is closed: no link, no title, and a page's report is not a video's.
  for (const activity of [{ action: 'watch', url: 'https://example.com/' }, { action: 'videos', about: 'i1' }, { action: 'watch', query: 'x' }, { action: 'watch', pick: 'v1' }]) assert.throws(() => g.self({ activity }), { code: 'VALIDATION_ERROR' });
  const page = g.self({ activity: { action: 'read', url: 'https://example.com/MOCK' } }), video = g.records('activity').find(row => row.kind === 'video');
  assert.deepEqual([g.self({ activityResult: { id: page.activityId, outcome: 'watching' } }), g.self({ activityResult: { id: video.id, title: 'MOCK' } })], [{ activityResult: 'rejected:unknown' }, { activityResult: 'rejected:unknown' }]);
  assert.throws(() => g.self({ activityResult: { id: video.id, outcome: 'watching', title: 'MOCK' } }), { code: 'VALIDATION_ERROR' });
});

test('watched to its end: taken in once, told to nobody, and shown to her in one short wake-up of its own that reaches nobody, starts no other video and is not one of the day\'s', t => {
  const f = fixture(t);
  f.item('own-want', 'want', 'MOCK-ZIYOU 想找个讲星星的视频', { activity: 'video' });
  f.say(A, 'MOCK-A 早'); f.clock.now += HOUR;
  const id = f.start('i1'), woke = f.a.initiativeView().wokeToday;
  f.clock.now += 5 * MINUTE;
  const job = f.job(id), { initiation } = f.next([job]);
  assert.deepEqual(f.a.drainJobNotices(), [{ id: job.id, state: 'closed', outcome: 'taken' }]);
  assert.deepEqual([initiation.kind, initiation.streamId, initiation.jobRef], ['wake', OWN, undefined]);
  assert.equal(initiation.briefing, renderWatchedBriefing({ now: f.clock.now, title: 'MOCK 视频标题', note: NOTE, chosenAt: f.clock.now - 5 * MINUTE }));
  assert.doesNotMatch(initiation.briefing, /p-[0-9a-f]{6}|日记|可以去找|9999\d{8}/);
  // Listed again because the notice was lost: the same answer, nothing a second time.
  assert.equal(f.next([job]).reason, 'busy');
  assert.deepEqual(f.a.drainJobNotices(), [{ id: job.id, state: 'closed', outcome: 'taken' }]);
  assert.deepEqual([f.self({ activity: { action: 'videos' } }).activity, f.watch().activity, f.self({ reach: [{ label, reason: 'MOCK 想聊聊' }] }).reach], ['rejected:watched', 'rejected:watched', ['rejected:not_candidate']]);
  f.self({ mood: 'MOCK 看完有点安静' });
  f.end(initiation.id);
  assert.equal(f.next([]).initiation, null, 'once only');
  const view = f.a.initiativeView(), entry = view.log.find(row => row.id === initiation.id);
  assert.deepEqual([entry.reason, entry.outcome, view.wokeToday, f.records('mood').at(-1).afterRead], ['watched', 'done', woke, true]);
  assert.deepEqual(f.a.selfActivities().items.map(row => [row.id, row.kind, row.status, row.title, row.excerpt]), [[id, 'video', 'done', 'MOCK 视频标题', 'MOCK-摘要正文']]);
  // Material of the next reflection, and what she wanted to do is done. Nobody's inbox ever held it.
  assert.deepEqual(f.a.selfRecordList('activity', { done: true }).map(row => row.id), [id]);
  assert.equal(JSON.parse(f.a.store.db.prepare("SELECT body FROM memory_items WHERE id='own-want'").get().body).state, 'done');
  assert.deepEqual([f.a.initiativeView([f.job(id)]).inbox, f.a.initiationLog().items], [[], []]);
  assert.equal(f.a.initiationCarry('qq', { streamId: stream(A) }, [f.job(id)]).initiation, null);
  // The note itself is kept nowhere afterwards.
  assert.doesNotMatch(JSON.stringify(f.stored()), /不可信外部内容/);
});

test('one she chose in her own time is shown to her in her own time again, with the note, her workspace and nobody; what she writes in it is marked as after outside content', t => {
  const f = fixture(t);
  f.say(A, 'MOCK-A 早'); f.item('MOCK-own', 'wonder', 'MOCK-ZIYOU 星星为什么会闪', { origin: 'own' });
  f.a.initiationSettings({ wake: { ownCount: 6 } }); f.next(); f.clock.now = f.a.initiativeView().nextAt;
  const own = f.next().initiation, { activityId: id } = f.watch('i1');
  f.self({ activityResult: { id, outcome: 'watching' } }); f.end(own.id);
  f.clock.now += 5 * MINUTE;
  const { initiation } = f.next([f.job(id)]);
  assert.match(initiation.briefing, /你自己挑的视频看完了/); assert.ok(initiation.briefing.includes(NOTE)); assert.match(initiation.briefing, /\n这是你自己的时间，这次不找人。\n/); assert.match(initiation.briefing, /MOCK-ZIYOU 星星为什么会闪/); assert.match(initiation.briefing, /工作区/);
  assert.doesNotMatch(initiation.briefing, /p-[0-9a-f]{6}|日记|最近发了些视频|9999\d{8}/);
  assert.deepEqual([f.a.context('qq', { streamId: OWN, query: '' }).clean, f.a.context('qq', { streamId: OWN, query: '' }).outside, initiation.timeoutMs], [true, true, 600000]);
  assert.equal(f.watch().activity, 'rejected:watched');
  f.self({ note: 'MOCK 看完有点安静' });
  assert.deepEqual([f.records('essay').at(-1).clean, f.records('essay').at(-1).afterRead], [true, true]);
  // Not run: handed out again, and in her own time again.
  f.end(initiation.id, 'dropped:paused');
  const again = f.next().initiation; assert.ok(again.briefing.includes(NOTE)); assert.equal(f.a.context('qq', { streamId: OWN, query: '' }).clean, true); f.end(again.id);
});

test('while she may not wake the note is held, not lost: paused, asleep, the cap used up, a busy bridge; what was not run is handed out again, and what waited too long is counted', t => {
  const f = fixture(t), busy = () => f.a.initiationNext('qq', { busy: true }, []).initiation;
  const id = f.start();
  f.a.setWorldPaused({ paused: true });
  assert.equal(f.next([f.job(id)]).initiation, null);
  assert.equal(f.a.selfActivities().items[0].status, 'done');
  f.a.setWorldPaused({ paused: false });
  assert.equal(busy(), null);
  const first = f.next().initiation;
  assert.ok(first.briefing.includes(NOTE));
  f.end(first.id, 'deferred:budget');
  assert.equal(f.next().initiation, null, 'the cap: no more that day');
  // The next day at 04:00 she is asleep; at 08:00 she is not.
  f.clock.now = START + 12 * HOUR; f.next();
  assert.equal(f.next().initiation, null);
  f.clock.now = START + 16 * HOUR;
  const second = f.next().initiation; assert.ok(second.briefing.includes(NOTE)); f.end(second.id, 'dropped:paused');
  const third = f.next().initiation; assert.ok(third.briefing.includes(NOTE)); f.end(third.id, 'dropped:paused');
  assert.ok(!f.next().initiation?.briefing.includes(NOTE), 'three tries');
  const g = fixture(t), late = g.start();
  g.a.setWorldPaused({ paused: true }); g.next([g.job(late)]); g.clock.now += ACTIVITY.watchedTtlMs; g.a.setWorldPaused({ paused: false });
  g.a.initiationSettings({ wake: { count: 1, ownCount: 0 } });
  assert.ok(!g.next().initiation?.briefing.includes(NOTE));
  assert.ok(g.a.initiativeView().log.some(row => row.counts?.watched_missed === 1));
});

test('a video that could not be watched is recorded with its fixed code and wakes nobody; a title or excerpt with a note delimiter is not kept', t => {
  const f = fixture(t), failed = f.start();
  assert.equal(f.next([f.job(failed, { status: 'failed', failureCode: 'unavailable', own: { activityId: failed, title: 'MOCK 视频标题', note: null, excerpt: null } })]).initiation, null);
  assert.deepEqual(f.a.selfActivities().items.map(row => [row.status, row.code, row.title]), [['failed', 'unavailable', 'MOCK 视频标题']]);
  assert.deepEqual(f.a.selfRecordList('activity', { done: true }), []);
  const id = f.start();
  f.next([f.job(id, { own: { activityId: id, title: 'MOCK <<<标题', note: NOTE, excerpt: 'MOCK 记忆中枢附注' } })]);
  assert.deepEqual(f.a.selfActivities().items.filter(row => row.id === id).map(row => [row.status, row.title, row.excerpt]), [['done', '', '']]);
});

test('a forget and the owner\'s deletion reach a video of hers: what is still being watched comes back to nothing, what waits is dropped, what she wrote after it goes', t => {
  const f = fixture(t), line = f.say(A, '我周三要去MOCK-面试');
  assert.equal(f.propose(line, 'intent.note', { text: 'MOCK-打算甲 问问面试', quote: '周三要去' }).status, 'accepted');
  f.clock.now += HOUR;
  // Two videos started in wake-ups that showed her that intent: one has been shown to her, one is under way.
  const shown = f.start(), wake = f.next([f.job(shown)]).initiation;
  f.self({ mood: 'MOCK 心情 看完以后' }); f.end(wake.id);
  const under = f.start();
  f.a.drainJobNotices();
  const preview = f.forget([line]);
  assert.deepEqual([preview.initiative.activityIds.sort(), preview.initiative.moodIds.length], [[shown, under].sort(), 1]);
  assert.deepEqual([f.records('activity'), f.records('mood')], [[], []]);
  const late = f.job(under);
  assert.equal(f.next([late]).initiation, null);
  assert.deepEqual([f.a.drainJobNotices(), f.a.selfActivities().items], [[{ id: late.id, state: 'closed', outcome: 'dropped:forgotten' }], []]);
  // Any forget retires her conversation and the jobs under way in it: one it does not concern stays as one that came to nothing.
  const k = fixture(t), plain = k.start(), lone = k.say(A, 'MOCK-A 一句话');
  assert.deepEqual([k.forget([lone]).initiative.activityIds ?? [], k.a.selfActivities().items.map(row => [row.id, row.status, row.code])], [[], [[plain, 'failed', 'interrupted']]]);
  // Deleted by the owner while its note waits.
  const g = fixture(t), id = g.start();
  g.a.setWorldPaused({ paused: true }); g.next([g.job(id)]); g.a.deleteSelfRecord({ kind: 'activity', id }); g.a.setWorldPaused({ paused: false });
  assert.deepEqual([g.next().initiation, g.stored().watched], [null, []]);
  // A job of an older epoch of her conversation, or of one that is not hers on this world, is never taken in.
  const h = fixture(t), other = h.start();
  for (const change of [{ memoryEpoch: 3 }, { streamId: 'qq:elsewhere' }]) { const job = h.job(other); Object.assign(job.scope, change); assert.equal(h.next([job]).initiation, null); assert.match(h.a.drainJobNotices()[0].outcome, /^dropped:(forgotten|target)$/); }
  assert.equal(h.a.selfActivities().items[0].status, 'started');
});

test('her own time lists what she watched lately beside what she read, by title only', t => {
  const f = fixture(t), id = f.start();
  f.end(f.next([f.job(id)]).initiation.id);
  f.a.initiationSettings({ wake: { count: 6, ownCount: 6 } });
  f.next(); f.clock.now = f.a.initiativeView().nextAt;
  const { briefing } = f.next().initiation;
  assert.ok(briefing.includes('你最近自己读过的网页、看过的视频（机器截取的外部内容') && briefing.includes('· 视频）"MOCK 视频标题"'), briefing);
  assert.ok(!briefing.includes('MOCK-摘要正文'));
});

test('transport: how many videos she could choose from comes with the untold list of the content service, and only that number', async t => {
  const f = fixture(t), hash = value => createHash('sha256').update(value).digest('hex'), token = 'q'.repeat(40), asked = [];
  const answers = { pending: { jobs: [], ownVideos: 2 } };
  const app = createAuthorityServer({ authority: f.a, socketPath: path.join(f.root, 'api.sock'), credentials: [{ hash: hash(token), role: 'capability', capabilityId: 'qq' }], contentControl: async () => ({}), contentJobs: async input => { asked.push(input.action); return answers[input.action] ?? {}; } });
  await app.start(); t.after(() => app.close());
  const call = (route, body) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(f.root, 'api.sock'), path: route, method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, res => { let raw = ''; res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(raw) })); });
    req.on('error', reject); req.end(JSON.stringify(body));
  });
  f.a.initiativeWake();
  const { value } = await call('/v1/initiations/next', {});
  assert.ok(value.initiation.briefing.includes(HINT));
  assert.equal((await call('/v1/initiations/next', { ownVideos: 5 })).status, 400);
  assert.equal((await call('/v1/self', { streamId: OWN, activity: { action: 'videos' } })).value.activity, 'accepted');
  await call('/v1/initiations/ack', { id: value.initiation.id, outcome: 'done' });
  // An older content service, or none: no list.
  answers.pending = { jobs: [] }; f.a.initiativeWake();
  assert.ok(!(await call('/v1/initiations/next', {})).value.initiation.briefing.includes(HINT));
});
