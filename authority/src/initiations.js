// Initiated runs: a turn she starts in one person's private conversation when that person has sent nothing.
// A request is registered here, fetched by the bridge of the channel it is for (which can name no conversation
// or person: Authority picks, as with consolidation), run in that conversation's own queue and reported back once.
// Which channel: the private conversation in which that person last spoke. A bridge is only ever handed requests
// of its own channel (the capability of the credential it calls with) and can only report on those.
// A request that cannot go out is closed with the reason, never kept for later: nothing is sent after a
// pause or once the person has spoken, and a request that went out is never handed out again, whatever became
// of it. There are no quiet hours: the time of day holds nothing back.
// Two kinds, each with its own rule for whom it may reach:
// - `proactive`: she decides to speak. Two sources. The operator's "try it on me" (`source: 'poke'`) may only name the
//   owner's own private conversation (the one they last spoke in). A wake-up in which she named a person and Authority
//   accepted it (`source: 'reach'`, wake.js) names the private conversation that person last spoke in: the owner or
//   an admitted person whose switch the operator turned on, never a group. Authority builds its event block (what
//   she wants to pick up, that person's intents and soft facts, nothing of anyone else and nothing she wrote in the
//   wake-up) and hands it out with the request.
// - `notice`: a fixed line to the owner that a high fuse was hit, or that the day's cap stopped her (`queueOwnerNotice`).
//   No model is asked; the bridge holds the text.
// - `completion`: a background job of the content service finished (capabilities/media/jobs.js). It goes to the
//   conversation the job was registered in and to nobody else: the job record names it, Authority checks it against
//   its own bindings every time, and neither the bridge nor the model can name another. A finished job is told
//   once: in a turn she starts, or with the person's next message (`carried`), never both and never again.
// Storage (no schema change): everything lives under the metadata key 'initiations': the requests and the day the
// cap notice was queued. The quiet hours an older release kept there (`quiet`) are left as they are and not read.
// The scheduler and the inbox (no schema change): one person's inbox is the requests above that name them, waiting or
// out, plus the finished jobs of their conversations the content service lists as untold. The scheduler is this
// file's deterministic code on the bridge's poll (no model, no timer of its own): it holds every request against the
// rules of INBOX_RULES, and a request it may not hand out is closed with that rule's name as `dropped:<rule>`. A bridge
// that says it can (`next {merge:true}`) is handed everything ripe for one conversation as one turn: her reach-out to
// that person and the finished jobs of the same conversation (at most INITIATION.mergeJobs), or several finished jobs of
// one conversation. Authority still never carries a job's result: it hands out the job references, and the bridge reads
// each result in that conversation's own scope. A bridge that does not say so is handed exactly what it was before.
// - `timed` (`source: 'promise'`): a timed intent of a person (intents.js TIMED) whose time has come: a turn in the private
//   conversation that person last spoke in, its event block saying what she promised to do at this time. Registered when
//   a bridge asks (`#timedDue`; one request per occurrence, its ID derived from the intent and the time, and the intent's
//   next time moved on in the same transaction, so a restart never makes a second one). It is what the person asked for,
//   not her reaching out: no switch, no boundary, no fuse of hers and the person speaking first hold it back; it waits
//   for a turn of the person instead (the bridge). Not held back by her night either (`night: 'rise'` is what makes a
//   time in her night possible; with `stay` she stays up until it went out). Handed out within TIMED.onTimeMs of its time
//   it is on time (`mustSpeak`): if she declines, the model fails or the spend cap stops her, the bridge sends a fixed
//   line holding the task's text (outcome `reminded`), which is no
//   speech of hers. Later than that (a bridge was down) she is told how late and may say nothing; later than
//   TIMED.lateMs it is closed as `dropped:late`. A 'once' one is settled when it went out (or may have, or she declined
//   it late); otherwise it stays open for her to see in the next chat. One that repeats moves on to its next time.
//   A `quiet` one is something to do, not to say: she speaks only when there is a reason to, it is late for nothing,
//   speaking does not settle it, a turn that failed or could not go out is tried again an hour later, and the third
//   failure in a row ends with a fixed line saying so. A 'once' one that would lapse unsettled gets a last turn, in which
//   she must speak. In any timed turn she may hand work over (the job keeps the intent's ID, `requestIntent`), and in it
//   and in the turn that tells that work's result she may note how far she got, set her next time or settle it
//   (`timedMaintain`: that intent only, by the request that is out).
//   Its own fault guard: TIMED.perDay a Beijing day (`dropped:timed_fuse`), not her reach-outs' fuse.
// A third kind is handed out through the same `next` and reported through the same `ack`, and reaches nobody:
// - `wake`: her private wake-up (wake.js). It runs in her own conversation, sends nothing, and is kept apart from the
//   requests above (metadata keys 'initiative' and 'initiative.log').
// Her night (wake.js SLEEP; not quiet hours): each night's two times are drawn once from the two centres of the wake-up
// settings and kept (`own.sleep` in 'initiative': `{day,key,sleepAt,wakeAt,fellAt?,fellRow?,postponed?,endedAt?,ended?}`).
// From `sleepAt` she falls asleep as soon as no private conversation has moved for `recentMinutes` (the reach-out
// setting, the same "chatting lately" of her wake-up's cards) and no turn of a person is under way; until then she
// stays up, and kept up past `wakeAt` she does not sleep that night (`ended: 'chatting'`). Asleep, she answers nobody
// and starts nothing: a bridge keeps a private message as an observation and runs no turn (`asleepObserve`, engine.js),
// a request to a person or a finished job waits (`asleep`), a wake-up due is skipped (`asleep`), and only a fixed
// notice to the owner goes out (that is not her speaking). She wakes at `wakeAt`, or when the operator wakes her
// (`sleepWake`: only this night). Waking, every private conversation in which the person wrote while she slept gets
// one request of kind `morning` (`source: 'night'`) in that person's inbox: a turn in that conversation showing what
// the person wrote in the night (the observations kept then, read again as they stand: a forgotten one is not shown),
// the newest that fit one turn and a machine summary of the earlier ones (made by the memory worker: `nightNext`,
// `nightCommit`; within the spend cap like all its work; if it fails, she is told how many earlier ones there are and
// that they could not be summarized). One request per conversation, so a person who wrote on two channels gets two
// turns, each in its own conversation, one after the other under the person's turn lease. If the person writes again
// before it went out, it rides on that turn instead (`initiationCarry` with `night`), never both.
// What she does on her own that outlives its wake-up: a video she chose (selfRecord `activity`
// `watch`) is watched by a background job of the content service registered in her own conversation. Such a job is told
// to nobody: it is in no person's inbox and never a completion. When it is listed as finished, Authority takes it in
// (`#takeOwn`): title and excerpt go into the activity record it was started under, and its note waits
// (`own.watched`) for one short wake-up of its own (`reason: 'watched'`), in which she reaches out to nobody and
// starts no other video. A result whose record is gone (forgotten, or deleted by the owner) is dropped.
// Clean time (`own.out.clean`): a scheduled wake-up that is her own time (never one of a timer, a video or the operator)
// and her work time. What is put before her in it rests on nothing of any person, by where it came from (`origin`, or a
// `clean` mark Authority put on what she wrote in an earlier clean time) and never by its words: `#onHerMind`, the briefings
// below, and memory.js `visibility()` for what she looks up. What she makes in it she may later show to somebody
// (`own.workspace`, the executor's report: a file with `own`; `reach` with `about` w1..).
import { createHash, randomUUID } from 'node:crypto';
import { AuthorityError, capability, closed, enumeration, fail, identifier } from './identity.js';
import { OpenDiaryDomain } from './open-diary.js';
import { opaquePerson, opaqueStream } from './context.js';
import { roomProjection } from './room.js';
import { DEFAULT_CARD_ID } from './cards.js';
import { NOTE_DELIMITER } from './policies.js';
import { OPEN_INTENT_SQL, TIMED, TIMED_SQL, atDay, atText, dueOccurrence, intentExpiresAt, intentState, nextOccurrence, parseAt } from './intents.js';
import { BRIEFING, OWN_ORIGIN, REFLECTION, freshAt, selfItemState } from './self-items.js';
import { WORK, keptSummary, renderMade, renderWorkBriefing, workRefusal } from './work.js';
import { recordBody, recordOf, writeRecord } from './self-records.js';
import { ACTIVITY, MORNING, REACH, SELF_PERSON, SLEEP, WAKE, WAKE_OUTCOMES, beijingDay, beijingMidnight, clip, defaultOwnCount, keptOutside, nextWake, nightMinutes, nightPlan, refusedSelfText, refusedText, renderBriefing, renderCard, renderWatchedBriefing, cardOrder, renderMorning, renderQuietEvent, renderReachEvent, renderTimedAbout, renderTimedEvent, selfStream, webHost, withOwnTimes } from './wake.js';

const MINUTE = 60000, DAY = 24 * 3600000;
/** The most the operator may set a high fuse to. */
const FUSE_MAX = 1000;
export const INITIATION = Object.freeze({
  /** A request nobody fetched within this time is void (the bridge asks about once a minute while its platform is up). */
  ttlMs: 5 * MINUTE,
  /** A fetched request the bridge never reported on is closed as `unknown` after this (a run takes at most 10 minutes). */
  reportMs: 20 * MINUTE,
  /** Closed requests kept for the operator's list. */
  kept: 50,
  /** She may start a turn about a finished job this long after it ended; later it only rides on the person's next message. */
  completionMs: 120 * MINUTE,
  /** Finished jobs one merged turn may carry besides her reach-out (the rest go in a later turn or ride on a message). */
  mergeJobs: 3,
});
/** The scheduler's rules, by name: why something in a person's inbox has not been handed out (the operator's inbox
 * view), and, for a waiting request it closes, its outcome `dropped:<name>`. Hard rules first (each closes the
 * request), then the ones that only hold it until the bridge's next ask. */
export const INBOX_RULES = Object.freeze([
  // Closing: the world paused (or paused and resumed since), not fetched in time, the conversation is no longer that
  // person's newest private one (for a job: no longer the one it was registered in), a forget moved its memory epoch,
  // the message that asked for a job was forgotten, reaching out switched off, the person's switch off, the one fuse
  // hit today, the spend cap refused her today, a boundary of that person, the person has spoken since.
  'paused', 'expired', 'target', 'epoch', 'forgotten', 'reach_off', 'switch', 'fuse', 'budget', 'boundary', 'person_spoke',
  // Of a timed turn: later than TIMED.lateMs, the intent settled meanwhile, the day's fault guard of timed turns hit.
  'late', 'settled', 'timed_fuse',
  // Holding: a request is out on that channel; another request of that channel is ahead; waiting for the bridge's next
  // ask (about once a minute); a finished job past INITIATION.completionMs (or held back once) only rides on the
  // person's next message; handed out, waiting for the bridge's report.
  'channel_busy', 'queued', 'next_poll', 'carry_only', 'out',
  // Holding, of her night: she is asleep; her morning turn waits for the summary of the earlier messages of the night
  // (at most MORNING.summaryWaitMs); her morning turn waits while the world is paused (it is not dropped by a pause:
  // the messages were kept before it).
  'asleep', 'summary', 'held_paused',
]);
/** How a fetched request may end, as the bridge reports it; besides these, `dropped:<reason>`. */
// `reminded`: a timed turn on time ended with the bridge's fixed line, delivered (she did not speak).
export const INITIATION_OUTCOMES = Object.freeze(['sent', 'partial', 'unknown', 'failed', 'declined', 'deferred:budget', 'carried', 'reminded']);
/** A finished job with one of these outcomes is settled: she was told (or may have been), or it can never be told.
 * Any other outcome means nothing reached her or the person, and the result still rides on the person's next message. */
const SETTLED = ['sent', 'partial', 'unknown', 'declined', 'carried', 'dropped:target', 'dropped:epoch', 'dropped:forgotten'];
const validJob = job => job !== null && typeof job === 'object' && typeof job.id === 'string' && /^job:[a-f0-9-]{36}$/.test(job.id) && Number.isSafeInteger(job.endedAt) && Number.isSafeInteger(job.expiresAt) && job.scope !== null && typeof job.scope === 'object';
const DROPPED = /^dropped:[a-z_]{1,32}$/;
const OWNER = 'person:owner';
/** The ID of the request of one occurrence of a timed intent: the same intent and time always give the same ID. */
const timedRequestId = (intentId, fireAt) => 't-' + createHash('sha256').update(`${intentId}\0${fireAt}`).digest('hex').slice(0, 40);
/** Outcomes of a timed turn after which a 'once' one is settled: it went out, may have, or she declined it (late). */
const TIMED_DONE = ['sent', 'partial', 'unknown', 'reminded', 'declined'];
/** Of a `quiet` one: the person heard of it (or may have); the turn came to nothing (she is asked again, and it counts). */
const TIMED_TOLD = ['sent', 'partial', 'unknown', 'reminded', 'carried'], TIMED_FAILED = ['failed', 'deferred:budget', 'dropped:fuse_messages'];
/** SQL over memory_items `m`: a `quiet` 'once' intent nobody settled that lapses by the first bound time and has nothing to
 * come after the second (its last turn not given yet). */
const LAPSING_SQL = "(json_extract(m.body,'$.state')='open' AND json_extract(m.body,'$.quiet')=1 AND json_extract(m.body,'$.repeat')='once' AND json_extract(m.body,'$.last') IS NULL AND json_extract(m.body,'$.expiresAt')<=? AND COALESCE(json_extract(m.body,'$.nextAt'),0)<=?)";
/** The ID of a mood or a note. One written by a release before they had IDs is named by its wake-up and its time. */
const recordId = item => item.id ?? `${item.wakeId}:${item.at}`;
/** Her own timers a briefing lists (with refs she can change or cancel them by). */
const TIMED_LISTED = 10;
/** Settled timed intents the operator's page still lists, by days since they were settled. */
const TIMED_VIEW_DAYS = 7;
/** Her moods and notes by the names the operator's routes use -> the kind of their rows (self-records.js). */
const RECORD_KINDS = Object.freeze({ mood: 'mood', note: 'essay' });
/** The kinds the owner's delete names: a mood or a note (refused there: a forget removes it), and a page she read on
 * her own (an activity record). */
const DELETABLE_KINDS = Object.freeze([...Object.keys(RECORD_KINDS), 'activity']);
/** The operator's pages of her records: moods and notes (each), the wake log, and activities, newest first. */
export const SELF_PAGE = Object.freeze({ records: 50, log: 200, activities: 50, max: 200 });

const clock = minute => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
const validMinute = value => Number.isInteger(value) && value >= 0 && value < 1440;
const validNight = (sleepAt, wakeAt) => validMinute(sleepAt) && validMinute(wakeAt) && nightMinutes(sleepAt, wakeAt) >= SLEEP.minMinutes && nightMinutes(sleepAt, wakeAt) <= SLEEP.maxMinutes;

export class InitiationDomain extends OpenDiaryDomain {
  // What the content service is to be told about its finished jobs (handed out, settled, carry-only). The transport
  // drains it after each call; a report that is lost is made again when the job is next listed.
  #notices = [];
  drainJobNotices() { return this.#notices.splice(0); }
  #state() {
    const row = this.store.db.prepare("SELECT value FROM metadata WHERE key='initiations'").get();
    return row ? JSON.parse(row.value) : { items: [] };
  }
  #save(state) {
    // A settled completion stays as long as its job may still be listed: that record is what forbids a second telling.
    const now = this.now(), closedItems = state.items.filter(item => item.status === 'closed' && !(item.jobRef && item.keepUntil > now));
    const dropped = new Set(closedItems.slice(0, Math.max(0, closedItems.length - INITIATION.kept)));
    state.items = state.items.filter(item => !dropped.has(item));
    this.store.db.prepare("INSERT INTO metadata(key,value) VALUES('initiations',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(state));
  }
  // A closed morning request keeps no summary text (only its counts).
  #close(item, outcome, now) { item.status = 'closed'; item.outcome = outcome; item.endedAt = now; if (item.summary) delete item.summary.text; }
  /** Closes what can no longer go out: a waiting request that is refused now, and a fetched request without a
   * report (its delivery is unknown, and it is never handed out again). */
  #settle(state, world, now) {
    for (const item of state.items) {
      if (item.status === 'issued' && now - item.issuedAt >= INITIATION.reportMs) { this.#close(item, 'unknown', now); item.unreported = true; if (item.jobRef) this.#notices.push({ id: item.jobRef, state: 'closed', outcome: 'unknown' }); }
      else if (item.status === 'waiting') { const refusal = item.kind === 'morning' ? this.#morningRefusal(item, now) : this.#refusal(item, world, now); if (refusal) this.#close(item, refusal, now); }
      else continue;
      if (item.status === 'closed' && item.source === 'reach') this.#reachEnded(state, item, now, world);
      if (item.status === 'closed' && item.intentId) this.#timedEnded(item, now);
    }
  }
  /** The private conversation a person is to be reached in: the one, on any conversation channel where an account
   * of theirs is still bound, in which they last spoke (by Authority's own order of arrival); if they never spoke,
   * the one bound last. Null when there is none. */
  #recentStream(personId) {
    return this.store.db.prepare(`SELECT s.capability_id AS capabilityId,s.stream_id AS streamId,s.entity_id AS entityId,
      (SELECT MAX(o.rowid) FROM observations o WHERE o.capability_id=s.capability_id AND o.stream_id=s.stream_id AND json_extract(o.body,'$.role')='user') AS spoke
      FROM streams s JOIN capabilities c ON c.id=s.capability_id AND c.policy='conversation.v1'
      WHERE s.person_id=? AND s.audience='private' AND EXISTS (SELECT 1 FROM actors a WHERE a.capability_id=s.capability_id AND a.person_id=s.person_id)
      ORDER BY spoke IS NULL,spoke DESC,s.rowid DESC LIMIT 1`).get(personId) ?? null;
  }
  /** Why a waiting request may not go out now (`dropped:<reason>`), or null. */
  #refusal(item, world, now) {
    // Paused now, or paused and resumed since it was registered: nothing is made up for afterwards.
    if (world.paused || world.revision !== item.worldRevision) return 'dropped:paused';
    if (item.kind === 'timed') return this.#timedRefusal(item, now);
    if (now >= item.expiresAt) return 'dropped:expired';
    // Only a proactive request or a notice ever waits here; a completion is created handed out, under its own rule below.
    const reach = item.kind === 'proactive' && item.source === 'reach';
    if (item.kind !== 'proactive' && item.kind !== 'notice') return 'dropped:target';
    // The operator's poke and a notice go to the owner only; a request from a wake-up goes to the person she named.
    // Either way: the private conversation that person last spoke in, as Authority's own bindings stand now.
    if (!reach && item.personId !== OWNER) return 'dropped:target';
    const target = this.#recentStream(item.personId);
    if (!target || target.capabilityId !== item.capabilityId || target.streamId !== item.streamId || target.entityId !== item.entityId) return 'dropped:target';
    if (this.streamEpoch(this.entity(item.entityId), item.capabilityId, item.streamId) !== item.memoryEpoch) return 'dropped:epoch';
    if (item.kind === 'notice') return null;
    // The forced rules of reaching out, as they stand now (a switch turned off meanwhile, a fuse hit, the daily spend cap).
    if (reach) { const refused = this.#reachRefusal(this.#initiative(), item.entityId, item.personId, now); if (refused) return `dropped:${refused}`; }
    // The person has spoken since: their message gets an ordinary reply instead.
    if (this.store.db.prepare("SELECT 1 FROM observations WHERE capability_id=? AND stream_id=? AND rowid>? AND json_extract(body,'$.role')='user' LIMIT 1").get(item.capabilityId, item.streamId, item.afterRow)) return 'dropped:person_spoke';
    return null;
  }
  /** Why a finished job can never be told (`dropped:<reason>`), or null. The target is the conversation the job was
   * registered in, held against Authority's own bindings now: still bound on `capabilityId`, still private, still the
   * same person and entity, an account of that person still bound on that channel, the same memory epoch, and the
   * message that asked for the job (when one did) not forgotten. */
  #jobRefusal(job, capabilityId) {
    const { scope, source } = job;
    if (typeof scope.streamId !== 'string' || typeof scope.personId !== 'string' || typeof scope.entityId !== 'string' || scope.audience !== 'private') return 'dropped:target';
    const stream = this.store.db.prepare('SELECT person_id AS personId,audience,entity_id AS entityId FROM streams WHERE capability_id=? AND stream_id=?').get(capabilityId, scope.streamId);
    if (!stream || stream.personId !== scope.personId || stream.audience !== 'private' || stream.entityId !== scope.entityId) return 'dropped:target';
    if (!this.store.db.prepare('SELECT 1 FROM actors WHERE capability_id=? AND person_id=? LIMIT 1').get(capabilityId, scope.personId)) return 'dropped:target';
    if (this.streamEpoch(this.entity(scope.entityId), capabilityId, scope.streamId) !== scope.memoryEpoch) return 'dropped:epoch';
    if (source?.sourceEventId != null) {
      const asked = typeof source.sourceEventId === 'string' ? this.store.db.prepare('SELECT forgotten FROM observations WHERE capability_id=? AND stream_id=? AND event_id=?').get(capabilityId, scope.streamId, source.sourceEventId) : null;
      if (!asked || asked.forgotten) return 'dropped:forgotten';
    }
    return null;
  }
  /** Why she may not start a turn about a finished job now, or null. Held back, the result is not lost: it rides on
   * the person's next message and on nothing else (nothing is made up for after a pause). */
  #jobHold(job, world, now) {
    if (world.paused || world.revision !== job.worldRevision) return 'dropped:paused';
    // (One of a `quiet` timed intent still open is told however late: nobody would hear of it otherwise.)
    if (now - job.endedAt >= INITIATION.completionMs && !this.#jobIntent(job, now)?.body.quiet) return 'dropped:expired';
    return null;
  }
  /** The timed intent a job was handed over for (`source.intentId`, put there by the server, see `requestIntent`), as it
   * stands: still that person's and open. Null otherwise: the job is then told like any other. */
  #jobIntent(job, now) { return typeof job.source?.intentId === 'string' ? this.#openIntent(job.source.intentId, job.scope.personId, now) : null; }
  /** An open intent by its ID (of `personId`, when given): `{id,entityId,body}`, or null. */
  #openIntent(id, personId, now) {
    const row = this.store.db.prepare("SELECT entity_id AS entityId,body FROM memory_items WHERE id=? AND person_id=COALESCE(?,person_id) AND collection='notes' AND kind='intent' AND status='active'").get(id, personId), body = row && JSON.parse(row.body);
    return body && intentState(body, now) === 'open' ? { id, entityId: row.entityId, body } : null;
  }
  /** What the timed intents behind these handed-out jobs are, for the turn that tells the results (`about`), or null. */
  #aboutIntents(items, now) {
    const ids = [...new Set(items.map(item => item.intentId).filter(Boolean))];
    const blocks = ids.map(id => this.#openIntent(id, items[0].personId, now)).filter(Boolean).map(({ id, body }) => renderTimedAbout({ ...this.#timedFacts(id, body), now }));
    return blocks.length ? { about: blocks.join('\n\n') } : {};
  }
  /** What her turns about a timed intent say of it. */
  #timedFacts(id, body) {
    return { id, text: String(body.text ?? ''), repeat: body.repeat ?? 'once', progress: body.progress, progressAt: body.progressAt, toldAt: body.toldAt, setAt: body.evidence?.at, heard: this.store.heard(body) };
  }
  /** The finished jobs of one channel that may still be told, out of what the content service listed as untold. A
   * job is its conversation's, and a conversation is on one channel: a job of another channel is left to that
   * channel's bridge, and one whose conversation is bound nowhere is closed by whoever asks. One that was already
   * handed out or settled here is not among them, whatever the content service believes: it is told again how it
   * stands instead. One that can never be told is closed there (and its result deleted). */
  #untold(state, jobs, capabilityId) {
    const untold = [], channels = this.store.db.prepare("SELECT s.capability_id AS id FROM streams s JOIN capabilities c ON c.id=s.capability_id AND c.policy='conversation.v1' WHERE s.stream_id=?");
    for (const job of Array.isArray(jobs) ? jobs.filter(validJob) : []) {
      if (job.scope.personId === SELF_PERSON) continue;
      const bound = typeof job.scope.streamId === 'string' ? channels.all(job.scope.streamId).map(row => row.id) : [];
      if (bound.length === 1 && bound[0] !== capabilityId) continue;
      const items = state.items.filter(item => item.jobRef === job.id), settled = items.find(item => item.status === 'closed' && SETTLED.includes(item.outcome));
      if (items.some(item => item.status !== 'closed')) { this.#notices.push({ id: job.id, state: 'issued' }); continue; }
      if (settled) { this.#notices.push({ id: job.id, state: 'closed', outcome: settled.outcome }); continue; }
      const refusal = bound.length === 1 ? this.#jobRefusal(job, capabilityId) : 'dropped:target';
      if (refusal) { this.#notices.push({ id: job.id, state: 'closed', outcome: refusal }); continue; }
      untold.push(job);
    }
    return untold;
  }
  /** Finished jobs of her own conversation, taken in here and told to nobody (see the head of this file). */
  #takeOwn(jobs, now) {
    const mine = Array.isArray(jobs) ? jobs.filter(job => validJob(job) && job.scope.personId === SELF_PERSON) : [];
    if (!mine.length) return;
    const own = this.#initiative();
    for (const job of mine) {
      const close = outcome => this.#notices.push({ id: job.id, state: 'closed', outcome });
      const bound = typeof job.scope.streamId === 'string' ? this.store.db.prepare('SELECT capability_id AS id,entity_id AS entityId FROM streams WHERE stream_id=? AND person_id=?').get(job.scope.streamId, SELF_PERSON) : null;
      if (!bound || bound.entityId !== job.scope.entityId) { close('dropped:target'); continue; }
      const found = typeof job.own?.activityId === 'string' ? this.#record('activity', job.own.activityId) : null, record = found?.record.kind === 'video' ? found.record : null;
      if (!record || this.streamEpoch(this.entity(bound.entityId), bound.id, job.scope.streamId) !== job.scope.memoryEpoch) { close('dropped:forgotten'); continue; }
      // Taken in before: the notice about it was lost.
      if (record.status === 'started') {
        const { title, note, excerpt } = job.own;
        record.title = keptOutside(title, ACTIVITY.titleChars); record.doneAt = now;
        if (job.status === 'done' && typeof note === 'string' && note) {
          record.status = 'done'; record.excerpt = keptOutside(excerpt, ACTIVITY.excerptChars);
          own.watched = [...(own.watched ?? []), { activityId: record.id, title: record.title, note: clip(note, ACTIVITY.noteChars), at: now, chosenAt: record.at, cardId: record.cardId, shownIds: [record.id, ...(record.about ? [record.about] : []), ...(record.shownIds ?? [])] }];
          if (record.about) this.#useSelfItem(bound.entityId, record.about, now, true);
        } else { record.status = 'failed'; record.code = /^[a-z_]{1,32}$/.test(job.failureCode ?? '') ? job.failureCode : 'failed'; }
        this.#putRecord(found.entityId, 'activities', record);
      }
      close('taken');
    }
    this.#saveInitiative(own);
  }
  /** A finished job is handed out: from here on it is never offered again. */
  #issue(state, job, capabilityId, now, carried, mergedInto = null) {
    const item = {
      id: randomUUID(), kind: 'completion', source: 'job', capabilityId, streamId: job.scope.streamId, personId: job.scope.personId, entityId: job.scope.entityId,
      memoryEpoch: job.scope.memoryEpoch, jobRef: job.id, keepUntil: job.expiresAt, ...(this.#jobIntent(job, now) ? { intentId: job.source.intentId } : {}), ...(carried ? { carried: true } : {}), ...(mergedInto ? { mergedInto } : {}), createdAt: now, issuedAt: now, expiresAt: now + INITIATION.ttlMs, status: 'issued',
    };
    state.items.push(item); this.#notices.push({ id: job.id, state: 'issued' });
    return { id: item.id, kind: item.kind, streamId: item.streamId, memoryEpoch: item.memoryEpoch, expiresAt: item.expiresAt, jobRef: item.jobRef, ...(carried ? { carried: true } : {}), ...(mergedInto ? {} : this.#aboutIntents([item], now)) };
  }
  #view(item) {
    return { id: item.id, kind: item.kind, source: item.source, person: opaquePerson(item.personId), owner: item.personId === OWNER, status: item.status, outcome: item.outcome ?? null, createdAt: item.createdAt, issuedAt: item.issuedAt ?? null, endedAt: item.endedAt ?? null, ...(item.mergedInto ? { mergedInto: item.mergedInto } : {}) };
  }
  /** Finished jobs of the same conversation as `item` that are ripe now, handed out with it as one turn: each is its
   * own completion request (so it is settled, reported and never told twice like any other), marked `mergedInto`.
   * Returns their job references. */
  #merge(state, item, ready, capabilityId, now) {
    const joined = ready.filter(job => job.scope.streamId === item.streamId && job.scope.entityId === item.entityId && job.scope.memoryEpoch === item.memoryEpoch && job.id !== item.jobRef).slice(0, INITIATION.mergeJobs);
    for (const job of joined) { this.#issue(state, job, capabilityId, now, false, item.id); ready.splice(ready.indexOf(job), 1); }
    return joined.map(job => job.id);
  }
  /** Operator only: one initiated run towards the owner's own private conversation, on the channel where the owner
   * last spoke. The request takes no
   * argument, so it can name nobody else. One request is open at a time; a request that may not go out now is
   * recorded closed with the reason. */
  initiationPoke(input = {}) {
    closed(input, [], []);
    return this.store.transaction(() => {
      const state = this.#state(), world = this.worldStatus(), now = this.now();
      this.#settle(state, world, now);
      const target = this.#recentStream(OWNER);
      if (!target) fail('CONFLICT', 'Bind the owner before initiating', 409);
      const open = state.items.find(item => item.status !== 'closed' && item.source === 'poke');
      if (open) { this.#save(state); return { ...this.#view(open), already: true }; }
      const item = {
        id: randomUUID(), kind: 'proactive', source: 'poke', capabilityId: target.capabilityId, streamId: target.streamId, personId: OWNER, entityId: target.entityId,
        memoryEpoch: this.streamEpoch(this.entity(target.entityId), target.capabilityId, target.streamId), worldRevision: world.revision,
        afterRow: this.store.db.prepare('SELECT MAX(rowid) AS n FROM observations').get().n ?? 0, createdAt: now, expiresAt: now + INITIATION.ttlMs, status: 'waiting',
      };
      const refusal = this.#refusal(item, world, now);
      if (refusal) this.#close(item, refusal, now);
      state.items.push(item);
      this.#save(state);
      return this.#view(item);
    });
  }
  /** A conversation channel's credential only. Authority picks: the caller can name no conversation, person or
   * request, and is only handed requests of its own channel. At most one request is out per channel. `jobs` is what the
   * content service lists as finished and untold, and `ownVideos` how many videos she could choose from herself (the
   * transport asks it with Authority's own control credential; the caller of this route supplies nothing). */
  initiationNext(capabilityId, input = {}, jobs = [], { ownVideos = 0 } = {}) {
    // `busy`: the caller has turns queued or running. It only ever holds back her own wake-up. `merge`: the caller can
    // run one turn for several things of one conversation (`jobRefs`); without it nothing is merged.
    closed(input, ['busy', 'merge'], []);
    if (input.busy !== undefined && typeof input.busy !== 'boolean') fail('VALIDATION_ERROR', 'busy must be boolean');
    if (input.merge !== undefined && typeof input.merge !== 'boolean') fail('VALIDATION_ERROR', 'merge must be boolean');
    if (capability(this.store, capabilityId).policy !== 'conversation.v1') fail('FORBIDDEN', 'Initiations are for conversation channels', 403);
    return this.store.transaction(() => {
      const state = this.#state(), stored = JSON.stringify(state), world = this.worldStatus(), now = this.now();
      // Timed intents whose time has come: a request each (before her night is settled: a `stay` one keeps her up).
      this.#timedDue(state, world, now);
      // Her night first: it may end now (and leave her morning requests in `state`), or begin.
      const asleep = this.#sleepNow(state, now);
      this.#settle(state, world, now);
      this.#takeOwn(jobs, now);
      let initiation = null, reason = world.paused ? 'paused' : 'idle';
      // A finished job she may not start a turn about now becomes carry-only, whether or not anything is handed out.
      // Asleep: none is looked at (each stays as it is; past INITIATION.completionMs it rides on the next turn).
      const ready = asleep ? [] : this.#untold(state, jobs, capabilityId).filter(job => job.notice !== 'carry').filter(job => {
        const hold = this.#jobHold(job, world, now);
        if (hold) this.#notices.push({ id: job.id, state: 'carry', outcome: hold });
        return !hold;
      });
      if (state.items.some(item => item.status === 'issued' && item.capabilityId === capabilityId)) reason = 'busy';
      else {
        // Asleep, only a fixed notice to the owner goes out; a morning request waits for its summary and through a pause.
        // A timed turn is not held by her night, and goes before anything else that waits.
        const ripe = entry => entry.status === 'waiting' && entry.capabilityId === capabilityId && (entry.kind === 'notice' || entry.kind === 'timed' || !asleep) && (entry.kind !== 'morning' || !this.#morningHold(entry, world, now));
        const item = state.items.find(entry => entry.kind === 'timed' && ripe(entry)) ?? state.items.find(ripe);
        if (item?.kind === 'morning') initiation = this.#morningOut(state, item, now);
        else if (item?.kind === 'timed') initiation = this.#timedOut(item, now);
        else if (item) {
          item.status = 'issued'; item.issuedAt = now;
          initiation = { id: item.id, kind: item.kind, streamId: item.streamId, memoryEpoch: item.memoryEpoch, expiresAt: item.expiresAt };
          if (item.kind === 'notice') initiation.notice = item.notice;
          // A request from a wake-up carries its event block, built now from this one person's material: what she wants
          // to pick up (`about`, read again: not written when it is gone or this person may no longer read it), her
          // unsettled intents about them, the soft facts about them. (A `reason` on it is one of an earlier release: it
          // goes nowhere.) Those of the intents whose
          // day has come (or that have none) are remembered: they are settled once the turn is delivered. `light`:
          // the turn does not think on its own account (it follows the switch of everyday chat).
          if (item.source === 'reach') {
            const intents = this.openIntents(item.entityId, item.personId), today = beijingDay(now);
            // (Not a timed one: it goes out at its own time and is settled there.)
            item.intentIds = intents.filter(intent => intent.at === undefined && (intent.dueDate === null || intent.dueDate <= today)).map(intent => intent.id);
            // Something she made: only while the newest report still lists it as hers to show (`own`).
            const own = this.#initiative(), made = item.file && !own.workspaceClear ? own.workspace?.list?.find(file => file.own === true && file.path === item.file) : null;
            initiation.event = renderReachEvent({ about: item.about ? this.readableBy(item.entityId, item.personId, item.about) : null, made: made?.path ?? null, intents, stats: this.#personStats(this.#initiative(), item.entityId, item.personId, now), now });
            // Merged with finished jobs of the same conversation, the turn is no longer light: it answers what the
            // person asked for, as a completion's turn does.
            const jobRefs = input.merge === true ? this.#merge(state, item, ready, capabilityId, now) : [];
            if (jobRefs.length) { item.jobRefs = jobRefs; initiation.jobRefs = jobRefs; Object.assign(initiation, this.#aboutIntents(state.items.filter(entry => entry.mergedInto === item.id), now)); } else initiation.light = true;
          }
        } else if (ready.length) {
          initiation = this.#issue(state, ready[0], capabilityId, now, false);
          if (input.merge === true) {
            const primary = state.items.at(-1), jobRefs = this.#merge(state, primary, ready.slice(1), capabilityId, now);
            if (jobRefs.length) { primary.jobRefs = jobRefs; initiation.jobRefs = [primary.jobRef, ...jobRefs]; Object.assign(initiation, this.#aboutIntents([primary, ...state.items.filter(entry => entry.mergedInto === primary.id)], now)); }
          }
        }
        // Nothing for anybody: her own wake-up may be due (a request to a person always goes first).
        else {
          const wake = this.#wakeNext(capabilityId, { busy: input.busy === true, world, now, state, asleep, videos: ownVideos > 0 });
          if (wake === 'out') reason = 'busy'; else if (wake) initiation = wake;
        }
      }
      // An idle poll writes nothing.
      if (JSON.stringify(state) !== stored) this.#save(state);
      return initiation ? { initiation } : { initiation: null, reason };
    });
  }
  /** A conversation channel's credential only, asked as an ordinary turn of `streamId` begins: is there a finished job of this
   * very conversation that the person was not told about yet? If so it is handed out to ride on this turn (report
   * `carried` once the model has it), and she does not start a turn about it. The conversation the caller names
   * only selects among jobs registered in it; every check of a completion applies. */
  initiationCarry(capabilityId, input, jobs = []) {
    // `night`: the caller can put the messages of her night before the person's new ones (a morning request of this
    // conversation that has not gone out yet: it rides on this turn instead, with the summary if it is made already,
    // otherwise saying that the earlier ones could not be summarized). It goes before a finished job.
    closed(input, ['streamId', 'night'], ['streamId']); identifier(input.streamId);
    if (input.night !== undefined && typeof input.night !== 'boolean') fail('VALIDATION_ERROR', 'night must be boolean');
    if (capability(this.store, capabilityId).policy !== 'conversation.v1') fail('FORBIDDEN', 'Initiations are for conversation channels', 403);
    return this.store.transaction(() => {
      const state = this.#state(), stored = JSON.stringify(state), world = this.worldStatus(), now = this.now();
      if (input.night === true && !world.paused) {
        this.#sleepNow(state, now); this.#settle(state, world, now);
        const morning = state.items.find(item => item.kind === 'morning' && item.status === 'waiting' && item.capabilityId === capabilityId && item.streamId === input.streamId);
        const initiation = morning ? this.#morningOut(state, morning, now, true) : null;
        if (initiation) { this.#save(state); return { initiation }; }
      }
      const job = this.#untold(state, jobs, capabilityId).find(entry => entry.scope.streamId === input.streamId);
      const initiation = job && !world.paused ? this.#issue(state, job, capabilityId, now, true) : null;
      if (JSON.stringify(state) !== stored) this.#save(state);
      return { initiation };
    });
  }
  /** A conversation channel's credential only, about a request of that channel: how a fetched request ended. Reported once; the same report again changes
   * nothing, a different one is refused (except over a request closed for want of any report). */
  initiationAck(capabilityId, input) {
    closed(input, ['id', 'outcome']);
    identifier(input.id);
    if (typeof input.outcome !== 'string' || !(INITIATION_OUTCOMES.includes(input.outcome) || WAKE_OUTCOMES.includes(input.outcome) || DROPPED.test(input.outcome))) fail('VALIDATION_ERROR', 'Unsupported initiation outcome');
    if (capability(this.store, capabilityId).policy !== 'conversation.v1') fail('FORBIDDEN', 'Initiations are for conversation channels', 403);
    return this.store.transaction(() => {
      const state = this.#state(), now = this.now(), item = state.items.find(entry => entry.id === input.id);
      const wake = item ? null : this.#wakeAck(capabilityId, input, now, state);
      if (wake) return wake;
      // `done` is how a wake-up ends, and nothing else ends that way.
      if (input.outcome === 'done') fail('CONFLICT', 'Initiation is not a wake-up', 409);
      // A job merged into another request is reported through that request, never on its own.
      if (!item || item.capabilityId !== capabilityId || item.status === 'waiting' || item.mergedInto) fail('CONFLICT', 'Initiation is not out', 409);
      // `carried` is how a result that rode on the person's message ends, and nothing else ends that way.
      if (input.outcome === 'carried' && !item.carried) fail('CONFLICT', 'Initiation was not carried', 409);
      // `reminded` is how a timed turn ends with the bridge's fixed line, and nothing else ends that way.
      if (input.outcome === 'reminded' && item.kind !== 'timed') fail('CONFLICT', 'Initiation is not a timed turn', 409);
      if (item.status === 'closed') {
        if (item.outcome === input.outcome) return { status: 'recorded', replayed: true };
        if (!item.unreported) fail('CONFLICT', 'Initiation was already reported', 409);
      }
      // The request and every job merged into it end alike: one turn told them all, or none.
      for (const ended of [item, ...state.items.filter(entry => entry.mergedInto === item.id && (entry.status !== 'closed' || entry.unreported))]) {
        this.#close(ended, input.outcome, now); delete ended.unreported;
        if (ended.intentId) this.#timedEnded(ended, now);
        if (ended.jobRef) this.#notices.push({ id: ended.jobRef, state: SETTLED.includes(input.outcome) ? 'closed' : 'carry', outcome: input.outcome });
      }
      // The gateway's spend cap refused the run (it stops this kind of work first): recorded, nothing is retried.
      if (input.outcome === 'deferred:budget') state.deferredAt = now;
      if (item.source === 'reach') this.#reachEnded(state, item, now, this.worldStatus());
      this.#save(state);
      return { status: 'recorded' };
    });
  }
  /** Each person's inbox, read-only (settles and saves nothing): the requests that name them, waiting or out, and the
   * finished jobs of their conversations that `jobs` (the content service's untold list) holds and nothing here has
   * handed out yet. Each entry says which rule of INBOX_RULES it waits on as things stand now. Opaque labels, kinds,
   * times and rule names only: no reason, no text, no account. */
  #inbox(state, jobs, world, now) {
    const people = new Map(), add = (personId, entry) => { if (!people.has(personId)) people.set(personId, []); people.get(personId).push(entry); };
    const open = state.items.filter(item => item.status !== 'closed');
    const holding = (capabilityId, before) => open.some(item => item.status === 'issued' && item.capabilityId === capabilityId) ? 'channel_busy'
      : open.some(item => item.status === 'waiting' && item.capabilityId === capabilityId && (before === undefined || open.indexOf(item) < before)) ? 'queued' : 'next_poll';
    // As the stored night stands (nothing is settled here): asleep now or not.
    const asleep = this.#asleepStored(this.#initiative(), now);
    for (const [index, item] of open.entries()) {
      const morning = item.kind === 'morning', refused = morning ? this.#morningRefusal(item, now) : this.#refusal(item, world, now);
      const rule = item.status === 'issued' ? 'out' : refused?.slice('dropped:'.length) ?? (morning ? this.#morningHold(item, world, now) : asleep && item.kind !== 'notice' && item.kind !== 'timed' ? 'asleep' : null) ?? holding(item.capabilityId, index);
      // A morning request names a conversation: its person is whoever that conversation is bound to now (a merge moves it).
      const personId = morning ? this.#streamPerson(item.capabilityId, item.streamId) ?? item.personId : item.personId;
      add(personId, { id: item.id, kind: item.kind, source: item.source, status: item.status, rule, createdAt: item.createdAt, expiresAt: item.expiresAt ?? null, ...(item.mergedInto ? { mergedInto: item.mergedInto } : {}) });
    }
    const channels = this.store.db.prepare("SELECT s.capability_id AS id FROM streams s JOIN capabilities c ON c.id=s.capability_id AND c.policy='conversation.v1' WHERE s.stream_id=?");
    for (const job of Array.isArray(jobs) ? jobs.filter(validJob) : []) {
      if (state.items.some(item => item.jobRef === job.id) || typeof job.scope.personId !== 'string' || job.scope.personId === SELF_PERSON) continue;
      const bound = typeof job.scope.streamId === 'string' ? channels.all(job.scope.streamId).map(row => row.id) : [];
      const refused = bound.length === 1 ? this.#jobRefusal(job, bound[0]) : 'dropped:target', hold = refused ? null : this.#jobHold(job, world, now);
      const rule = refused ? refused.slice('dropped:'.length) : job.notice === 'carry' || hold === 'dropped:expired' ? 'carry_only' : hold ? hold.slice('dropped:'.length) : asleep ? 'asleep' : holding(bound[0]);
      add(job.scope.personId, { id: job.id, kind: 'completion', source: 'job', status: 'ready', rule, createdAt: job.endedAt, expiresAt: job.endedAt + INITIATION.completionMs });
    }
    return [...people].map(([personId, items]) => ({ person: opaquePerson(personId), owner: personId === OWNER, items }))
      .sort((a, b) => b.owner - a.owner || (a.person < b.person ? -1 : 1));
  }
  /** Operator only: the content service's job list with each conversation replaced by an opaque person label. */
  jobList(listing) {
    const jobs = Array.isArray(listing?.jobs) ? listing.jobs : [];
    return { limits: listing?.limits ?? null, jobs: jobs.map(({ scope, ...job }) => ({ ...job, person: typeof scope?.personId === 'string' ? opaquePerson(scope.personId) : null, owner: scope?.personId === OWNER, ...(scope?.personId === SELF_PERSON ? { self: true } : {}) })) };
  }
  /** The room's read-only projection (room.js): a category of activity and its times, nothing of anyone. Unlike
   * `initiationLog()` it settles and saves nothing, so it may be polled. She is asleep as her stored night says (since
   * she fell asleep). The newest message time is that of her own messages among the last 64 observations to arrive
   * (which bounds the read whatever the history's size): what somebody sends her, at night or by day, does not put
   * her phone in her hand. */
  roomState(listing) {
    this.store.check();
    const now = this.now(), own = this.#initiative();
    const lastAts = this.store.db.prepare("SELECT json_extract(body,'$.at') AS at,json_extract(body,'$.role') AS role FROM observations ORDER BY rowid DESC LIMIT 64").all().filter(row => row.role === 'assistant').map(row => row.at);
    return roomProjection({ now, paused: this.worldStatus().paused, quiet: { now: this.#asleepStored(own, now), since: own.sleep?.fellAt }, jobs: listing?.jobs, lastAts });
  }
  /** Operator only: the newest requests and how each ended. Opaque labels and times, no text, no account.
   * Reading it also closes what can no longer go out, so the list never shows a dead request as waiting. */
  initiationLog() {
    return this.store.transaction(() => {
      const state = this.#state(), stored = JSON.stringify(state), now = this.now();
      this.#settle(state, this.worldStatus(), now);
      if (JSON.stringify(state) !== stored) this.#save(state);
      return {
        deferredAt: state.deferredAt ?? null,
        items: state.items.map(item => this.#view(item)).reverse(),
      };
    });
  }
  /** Operator only; any of (there are no quiet hours to set: `quietHours` is refused like any unknown key):
   * - `wake:{enabled?,count?,ownCount?,from?,to?,sleepAt?,wakeAt?}`: her private wake-up (off until the operator turns it
   *   on), how many times a Beijing day (1..12), how many of those are her own time (0..count; two thirds until set; a
   *   smaller `count` takes it down with it) and the window of the day the times are drawn in (`'HH:MM'`, `from` before `to`);
   *   the two centres of her night (`'HH:MM'`, the evening one and the morning one; wake.js SLEEP: between them at
   *   least 2 and at most 12 hours). New centres apply from the next night that has not begun (tonight's, unless she
   *   is asleep already).
   * - `reach:{enabled?,people?,recentMinutes?,fuses?}`: whether a wake-up may lead to a turn she starts (off until
   *   turned on); `people` `{<opaque label>: boolean}`, one person's switch (on for everyone until turned off; it holds
   *   back her reaching out only, not a timed turn the person asked for); how recent a chat keeps a person out (0..1440 minutes); the high fuse of wake.js, `{per_day}` (1..1000). */
  initiationSettings(input) {
    closed(input, ['wake', 'reach'], []);
    if (input.wake === undefined && input.reach === undefined) fail('VALIDATION_ERROR', 'Nothing to change');
    const minuteOf = value => { const match = typeof value === 'string' ? /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value) : null; if (!match) fail('VALIDATION_ERROR', 'Times are HH:MM'); return Number(match[1]) * 60 + Number(match[2]); };
    let plan = null, night = null;
    if (input.wake !== undefined) {
      closed(input.wake, ['enabled', 'count', 'ownCount', 'from', 'to', 'sleepAt', 'wakeAt'], []);
      if (input.wake.enabled !== undefined && typeof input.wake.enabled !== 'boolean') fail('VALIDATION_ERROR', 'enabled must be boolean');
      if (input.wake.count !== undefined && !(Number.isInteger(input.wake.count) && input.wake.count >= 1 && input.wake.count <= WAKE.maxCount)) fail('VALIDATION_ERROR', 'count is out of range');
      if (['count', 'ownCount', 'from', 'to'].some(key => input.wake[key] !== undefined)) {
        const stored = this.#wakeSettings(this.#initiative());
        plan = { count: input.wake.count ?? stored.count, from: input.wake.from === undefined ? stored.from : minuteOf(input.wake.from), to: input.wake.to === undefined ? stored.to : minuteOf(input.wake.to) };
        if (plan.to - plan.from < plan.count) fail('VALIDATION_ERROR', 'from must come before to');
        const { ownCount } = input.wake;
        if (ownCount !== undefined && !(Number.isInteger(ownCount) && ownCount >= 0 && ownCount <= plan.count)) fail('VALIDATION_ERROR', 'ownCount is out of range');
      }
      if (['sleepAt', 'wakeAt'].some(key => input.wake[key] !== undefined)) {
        const stored = this.#sleepSettings(this.#initiative());
        night = { sleepAt: input.wake.sleepAt === undefined ? stored.sleepAt : minuteOf(input.wake.sleepAt), wakeAt: input.wake.wakeAt === undefined ? stored.wakeAt : minuteOf(input.wake.wakeAt) };
        if (!validNight(night.sleepAt, night.wakeAt)) fail('VALIDATION_ERROR', 'A night is 2 to 12 hours long');
      }
    }
    const reach = input.reach;
    if (reach !== undefined) {
      closed(reach, ['enabled', 'people', 'recentMinutes', 'fuses'], []);
      if (reach.enabled !== undefined && typeof reach.enabled !== 'boolean') fail('VALIDATION_ERROR', 'enabled must be boolean');
      if (reach.recentMinutes !== undefined && !(Number.isInteger(reach.recentMinutes) && reach.recentMinutes >= 0 && reach.recentMinutes <= 1440)) fail('VALIDATION_ERROR', 'recentMinutes is out of range');
      if (reach.fuses !== undefined) { closed(reach.fuses, Object.keys(REACH.fuses), []); if (Object.values(reach.fuses).some(value => !(Number.isInteger(value) && value >= 1 && value <= FUSE_MAX))) fail('VALIDATION_ERROR', 'A fuse is out of range'); }
      if (reach.people !== undefined) { closed(reach.people, Object.keys(reach.people ?? {})); if (Object.values(reach.people).some(value => typeof value !== 'boolean')) fail('VALIDATION_ERROR', 'A person switch must be boolean'); }
    }
    return this.store.transaction(() => {
      const now = this.now();
      const own = this.#initiative();
      if (input.wake) {
        const { enabled, count, from, to } = this.#wakeSettings(own), ownCount = input.wake.ownCount ?? own.wake?.ownCount, stored = own.wake?.sleepAt === undefined ? {} : this.#sleepSettings(own);
        own.wake = { enabled: input.wake.enabled ?? enabled, ...(plan ?? { count, from, to }), ...(Number.isInteger(ownCount) ? { ownCount: Math.min(ownCount, plan?.count ?? count) } : {}), ...(night ?? stored) };
        // New times: drawn afresh and scheduled from now on (a time of today that has passed is not made up for).
        if (plan) { delete own.nextAt; delete own.plan; own.slotAt = now; }
        // A new night: drawn again for the next night that has not begun; a night she is asleep in now stays as it is.
        if (night && !(own.sleep?.fellAt && !own.sleep.endedAt)) delete own.sleep;
      }
      if (reach) {
        const stored = own.reach ||= {};
        if (reach.enabled !== undefined) stored.enabled = reach.enabled;
        if (reach.recentMinutes !== undefined) stored.recentMinutes = reach.recentMinutes;
        // Fields an earlier release stored (the three other fuses) are kept as they are, so a rollback still finds them.
        if (reach.fuses) stored.fuses = { ...stored.fuses, ...reach.fuses };
        if (reach.people) {
          // A label names a person only among those who can be reached at all; the request never carries a person ID.
          const entityId = this.#recentStream(OWNER)?.entityId, known = new Map((entityId ? this.#people(entityId) : []).map(personId => [opaquePerson(personId), personId]));
          for (const [label, enabled] of Object.entries(reach.people)) {
            if (!known.has(label)) fail('VALIDATION_ERROR', 'Unknown person');
            ((stored.people ||= {})[known.get(label)] ||= {}).enabled = enabled;
          }
        }
      }
      if (input.wake || reach) this.#saveInitiative(own);
      const wake = this.#wakeSettings(own);
      return {
        ...(input.wake ? { wake: { enabled: wake.enabled, count: wake.count, ownCount: wake.ownCount, from: clock(wake.from), to: clock(wake.to) } } : {}), ...(night ? { sleep: this.#sleepClock(own) } : {}), ...(reach ? { reach: this.#reachView(own, now) } : {}),
      };
    });
  }



  // ---- Her night (wake.js SLEEP and MORNING; see the head of this file). ----
  /** The two centres of her night (minutes of the Beijing day): the stored ones, or the defaults. */
  #sleepSettings(own) {
    const { sleepAt, wakeAt } = own.wake ?? {};
    return validNight(sleepAt, wakeAt) ? { sleepAt, wakeAt } : { sleepAt: SLEEP.sleepAt, wakeAt: SLEEP.wakeAt };
  }
  #sleepClock(own) { const { sleepAt, wakeAt } = this.#sleepSettings(own); return { sleepAt: clock(sleepAt), wakeAt: clock(wakeAt) }; }
  /** Asleep as the stored night says (nothing is drawn or settled): she fell asleep, nobody woke her, her time to wake
   * has not come. */
  #asleepStored(own, now) { const night = own.sleep; return !!night && Number.isSafeInteger(night.fellAt) && !night.endedAt && now < night.wakeAt; }
  /** The stored night for the operator: times only. */
  #sleepView(own, now) {
    const night = own.sleep;
    return { asleep: this.#asleepStored(own, now), night: night ? { day: night.day, sleepAt: night.sleepAt, wakeAt: night.wakeAt, fellAt: night.fellAt ?? null, postponed: night.postponed === true, endedAt: night.endedAt ?? null, ended: night.ended ?? null } : null };
  }
  /** The person a conversation is bound to now, or null. */
  #streamPerson(capabilityId, streamId) { return this.store.db.prepare('SELECT person_id AS personId FROM streams WHERE capability_id=? AND stream_id=?').get(capabilityId, streamId)?.personId ?? null; }
  #streamEntity(item) { return this.store.db.prepare('SELECT entity_id AS entityId FROM streams WHERE capability_id=? AND stream_id=?').get(item.capabilityId, item.streamId)?.entityId ?? null; }
  #lastRow() { return this.store.db.prepare('SELECT MAX(rowid) AS n FROM observations').get().n ?? 0; }
  /** When a private conversation of a person last moved, either side (`at` of the newest of the last 500 observations
   * to arrive; her own conversation is nobody's and holds none), or null. */
  #lastPrivateAt() {
    return this.store.db.prepare(`SELECT MAX(json_extract(o.body,'$.at')) AS at FROM (SELECT * FROM observations ORDER BY rowid DESC LIMIT 500) o
      JOIN streams s ON s.capability_id=o.capability_id AND s.stream_id=o.stream_id JOIN capabilities c ON c.id=s.capability_id AND c.policy='conversation.v1'
      WHERE s.audience='private' AND s.person_id<>?`).get(SELF_PERSON).at ?? null;
  }
  /** Her night as of `now`, settled: a night that is over ends (she wakes, and her morning requests go into `state`),
   * the next one is drawn when none is kept, and from its `sleepAt` she falls asleep once no private conversation has
   * moved for `recentMinutes` and no turn of a person is under way (a turn lease, authority/src/turns.js); till then
   * she stays up (`postponed`). Returns whether she is asleep. Saves her own state and the log itself; the caller
   * saves `state`. Inside a transaction. */
  #sleepNow(state, now) {
    const own = this.#initiative(), stored = JSON.stringify(own), log = this.#wakeLog(), logged = JSON.stringify(log);
    let night = own.sleep;
    // Kept up past her time to wake, she did not sleep this night at all.
    if (night && !night.endedAt && now >= night.wakeAt) this.#nightEnd(own, log, state, night.wakeAt, now, Number.isSafeInteger(night.fellAt) ? 'schedule' : 'chatting');
    night = own.sleep;
    if (!night || night.endedAt) {
      // The next night: the one ending today, unless it is over or is the one that just ended; then tomorrow's.
      const settings = this.#sleepSettings(own), random = this.random ?? Math.random, midnight = beijingMidnight(now);
      let next = nightPlan(midnight, settings, random);
      if (now >= next.wakeAt || night?.day === next.day) next = nightPlan(midnight + DAY, settings, random);
      // A night that began the evening before and ended before midnight (the operator woke her): tomorrow's is that one.
      if (night?.day === next.day) next = nightPlan(midnight + 2 * DAY, settings, random);
      own.sleep = night = next;
    }
    let asleep = false;
    if (now >= night.sleepAt) {
      if (Number.isSafeInteger(night.fellAt)) asleep = true;
      else {
        const lastAt = this.#lastPrivateAt(), recentMs = this.#reachSettings(own).recentMs;
        const turning = [...(this.turnLeases?.byPerson?.values() ?? [])].some(lease => lease.expiresAt > now);
        // Something set for tonight with `stay` (a timed intent of a person, a timer of hers) keeps her up until it went out.
        if (turning || lastAt !== null && now - lastAt < recentMs || this.#stayPending(state, own, night)) night.postponed = true;
        else { night.fellAt = Math.min(now, Math.max(night.sleepAt, (lastAt ?? 0) + recentMs)); night.fellRow = this.#lastRow(); asleep = true; }
      }
    }
    if (JSON.stringify(own) !== stored) this.#saveInitiative(own);
    if (JSON.stringify(log) !== logged) this.#saveWakeLog(log);
    return asleep;
  }
  /** Inside a transaction (engine.js `observe` with `night`, `sleepState`): her night settled as of now; whether she
   * is asleep. */
  asleepNow() {
    const state = this.#state(), stored = JSON.stringify(state), asleep = this.#sleepNow(state, this.now());
    if (JSON.stringify(state) !== stored) this.#save(state);
    return asleep;
  }
  /** A conversation channel's credential: is she asleep now (`{asleep}`, settled as `next` settles it)? A bridge asks
   * before a turn that is not a person's private message (a poke, a group). */
  sleepState(capabilityId, input = {}) {
    closed(input, [], []);
    if (capability(this.store, capabilityId).policy !== 'conversation.v1') fail('FORBIDDEN', 'Not a conversation channel', 403);
    return this.store.transaction(() => ({ asleep: this.asleepNow() }));
  }
  /** The night ends at `endedAt` (`how`: `schedule`, her time to wake; `manual`, the operator woke her; `chatting`, she
   * never fell asleep): one log entry (times and a count, nothing of anyone), and, if she slept, one morning request
   * for every private conversation in which the person wrote while she slept (by Authority's order of arrival). */
  #nightEnd(own, log, state, endedAt, now, how) {
    const night = own.sleep;
    night.endedAt = endedAt; night.ended = how;
    let streams = 0;
    if (Number.isSafeInteger(night.fellAt)) {
      const toRow = this.#lastRow(), fromRow = night.fellRow ?? toRow;
      const rows = this.store.db.prepare(`SELECT DISTINCT o.capability_id AS capabilityId,o.stream_id AS streamId FROM observations o JOIN streams s ON s.capability_id=o.capability_id AND s.stream_id=o.stream_id
        JOIN capabilities c ON c.id=s.capability_id AND c.policy='conversation.v1' WHERE o.rowid>? AND o.rowid<=? AND o.forgotten=0 AND s.audience='private' AND s.person_id<>? AND json_extract(o.body,'$.role')='user'
        ORDER BY o.capability_id,o.stream_id`).all(fromRow, toRow, SELF_PERSON);
      for (const { capabilityId, streamId } of rows) {
        const item = { id: randomUUID(), kind: 'morning', source: 'night', capabilityId, streamId, personId: this.#streamPerson(capabilityId, streamId), fromRow, toRow, createdAt: now, expiresAt: now + MORNING.ttlMs, status: 'waiting' };
        const { earlier } = this.#nightLines(item);
        if (earlier.length) item.summary = { state: 'pending', since: now, count: earlier.length };
        state.items.push(item);
      }
      streams = rows.length;
    }
    log.push({ type: 'sleep', id: randomUUID(), day: night.day, at: night.sleepAt, sleepAt: night.sleepAt, wakeAt: night.wakeAt, fellAt: night.fellAt ?? null, postponed: night.postponed === true, endedAt, ended: how, streams });
  }
  /** The person's messages of the night in a morning request's conversation as they stand now (a forgotten one is
   * not among them), in order: `shown`, the newest that fit one turn (MORNING.lines, MORNING.chars; at least one),
   * and `earlier`, the rest. */
  #nightLines(item) {
    const rows = this.store.db.prepare(`SELECT id,event_id AS eventId,json_extract(body,'$.text') AS text,json_extract(body,'$.origin') AS origin,json_extract(body,'$.transcript') AS transcript FROM observations WHERE capability_id=? AND stream_id=? AND rowid>? AND rowid<=? AND forgotten=0 AND json_extract(body,'$.role')='user' ORDER BY rowid`)
      .all(item.capabilityId, item.streamId, item.fromRow, item.toRow).map(row => ({ ...row, text: String(row.text ?? '') }));
    let chars = 0, cut = rows.length;
    while (cut > 0 && rows.length - cut < MORNING.lines) {
      const length = [...rows[cut - 1].text].length;
      if (cut < rows.length && chars + length > MORNING.chars) break;
      chars += length; cut--;
    }
    return { shown: rows.slice(cut), earlier: rows.slice(0, cut) };
  }
  /** Why a morning request can never go out (`dropped:<reason>`), or null: not handed out within MORNING.ttlMs; the
   * conversation is no longer a private one with an account of its person bound on that channel; nothing of the
   * night is left in it (all forgotten). */
  #morningRefusal(item, now) {
    if (now >= item.expiresAt) return 'dropped:expired';
    const stream = this.store.db.prepare('SELECT person_id AS personId,audience FROM streams WHERE capability_id=? AND stream_id=?').get(item.capabilityId, item.streamId);
    if (!stream || stream.audience !== 'private' || stream.personId === SELF_PERSON || !this.store.db.prepare('SELECT 1 FROM actors WHERE capability_id=? AND person_id=? LIMIT 1').get(item.capabilityId, stream.personId)) return 'dropped:target';
    return this.#nightLines(item).shown.length ? null : 'dropped:forgotten';
  }
  /** What holds a morning request back for now (a rule of INBOX_RULES), or null. */
  #morningHold(item, world, now) {
    if (world.paused) return 'held_paused';
    return item.summary?.state === 'pending' && now - item.summary.since < MORNING.summaryWaitMs ? 'summary' : null;
  }
  /** A morning request goes out (to the bridge's ask, or riding on a turn of the person: `carried`): its event, built
   * now from the night's messages as they stand, in the conversation's memory epoch as it stands now (a forget
   * meanwhile does not void it), for whoever the conversation is bound to now. A summary not made by now is given up:
   * she is told how many earlier messages there are and that they could not be summarized. Null (the request closed)
   * when nothing of the night is left. */
  #morningOut(state, item, now, carried = false) {
    const { shown, earlier } = this.#nightLines(item);
    if (!shown.length) { this.#close(item, 'dropped:forgotten', now); return null; }
    const stream = this.store.db.prepare('SELECT person_id AS personId,entity_id AS entityId FROM streams WHERE capability_id=? AND stream_id=?').get(item.capabilityId, item.streamId);
    const summary = item.summary?.state === 'done' && typeof item.summary.text === 'string' ? item.summary : null;
    if (item.summary && !summary) { item.summary.state = 'failed'; delete item.summary.issuedAt; }
    Object.assign(item, { status: 'issued', issuedAt: now, personId: stream.personId, entityId: stream.entityId, memoryEpoch: this.streamEpoch(this.entity(stream.entityId), item.capabilityId, item.streamId), ...(carried ? { carried: true } : {}) });
    const lines = shown.map(row => clip(row.text, MORNING.chars)), typed = shown.some(row => row.origin !== 'attachment');
    // A voice's transcript asks memory only when nobody typed anything, as by day.
    const queryText = lines.filter((_, index) => !(typed && shown[index].transcript)).join('\n').trim().slice(-512);
    const long = shown.filter(row => [...row.text].length > MORNING.chars).length;
    if (long) this.ceilingHit('morning.line', { lines: long, max: MORNING.chars });
    const before = { earlier: earlier.length, covered: summary?.covered ?? earlier.length, summary: summary?.text ?? null };
    // Where each shown message stands in `text`, for a bridge that kept what a message said beyond its observation.
    let at = renderMorning({ lines: [], ...before }).length + 1;
    const places = lines.map((line, index) => { const place = { at, length: line.length, typed: shown[index].origin !== 'attachment' }; at += line.length + 1; return place; });
    return {
      id: item.id, kind: 'morning', streamId: item.streamId, memoryEpoch: item.memoryEpoch, expiresAt: now + INITIATION.ttlMs, ...(carried ? { carried: true } : {}),
      text: renderMorning({ lines, ...before, carried }), night: { shown: places, earlier: earlier.slice(-MORNING.summaryLines).map(row => row.eventId) },
      ...(queryText ? { queryText } : {}), evidence: shown.map(row => ({ ref: row.id, eventId: row.eventId, role: 'user' })),
    };
  }
  /** Maintenance credential: the next summary of the earlier messages of a night to make, or `task: null` with a
   * reason. `{taskId, lines:[{text}]}`: the newest of the earlier messages of one conversation (MORNING.summaryLines,
   * MORNING.summaryInputChars), in order, the person's words only (nothing of hers, no label, no account). A task
   * nobody committed is handed out again after MORNING.summaryRetryMs, until MORNING.summaryWaitMs after she woke. */
  nightNext(entityId, input = {}) {
    closed(input, [], []);
    return this.store.transaction(() => {
      const state = this.#state(), now = this.now();
      if (this.worldStatus().paused) return { task: null, reason: 'paused' };
      const item = state.items.find(entry => entry.kind === 'morning' && entry.status === 'waiting' && entry.summary?.state === 'pending' && now - entry.summary.since < MORNING.summaryWaitMs
        && !(now - (entry.summary.issuedAt ?? -Infinity) < MORNING.summaryRetryMs) && this.#streamEntity(entry) === entityId);
      if (!item) return { task: null, reason: 'idle' };
      const { earlier } = this.#nightLines(item), lines = [];
      let chars = 0, long = 0;
      for (const row of [...earlier].reverse()) {
        const text = clip(row.text, MORNING.summaryInputChars);
        if (lines.length >= MORNING.summaryLines || lines.length && chars + text.length > MORNING.summaryInputChars) break;
        chars += text.length; lines.unshift({ id: row.id, text }); if (text !== row.text) long++;
      }
      // (Lines left out here are told to her: the summary says how many it covers.)
      if (long) this.ceilingHit('morning.summary_input', { lines: long, max: MORNING.summaryInputChars });
      if (!lines.length) delete item.summary;
      else Object.assign(item.summary, { issuedAt: now, sourceIds: lines.map(line => line.id), count: earlier.length, covered: lines.length });
      this.#save(state);
      return lines.length ? { task: { taskId: item.id, lines: lines.map(line => ({ text: line.text })) } } : { task: null, reason: 'idle' };
    });
  }
  /** Maintenance credential: the answer to a summary task. `outcome` `ok` with `summary` (kept on one line, cut to
   * MORNING.summaryChars; refused, like a digest, when it holds a note delimiter), or `invalid` /
   * `deferred` (the spend cap): then she is told that the earlier messages could not be summarized. One that is no
   * longer wanted (handed out, forgotten, made again) is `skipped`. */
  nightCommit(entityId, input) {
    closed(input, ['taskId', 'outcome', 'summary'], ['taskId', 'outcome']); identifier(input.taskId); enumeration(input.outcome, ['ok', 'invalid', 'deferred']);
    if (input.summary !== undefined && (typeof input.summary !== 'string' || input.summary.length > 4000)) fail('VALIDATION_ERROR', 'summary is a bounded string');
    return this.store.transaction(() => {
      const state = this.#state(), item = state.items.find(entry => entry.id === input.taskId && entry.kind === 'morning');
      if (!item || item.status !== 'waiting' || item.summary?.state !== 'pending' || !item.summary.issuedAt || this.#streamEntity(item) !== entityId) return { status: 'skipped' };
      const text = input.outcome === 'ok' && typeof input.summary === 'string' ? clip(input.summary.replace(/\s+/g, ' ').trim(), MORNING.summaryChars) : '';
      if (text && [...input.summary.replace(/\s+/g, ' ').trim()].length > MORNING.summaryChars) this.ceilingHit('morning.summary', { chars: [...input.summary.replace(/\s+/g, ' ').trim()].length, max: MORNING.summaryChars });
      const kept = Boolean(text) && !NOTE_DELIMITER.test(text);
      if (kept) Object.assign(item.summary, { state: 'done', text }); else item.summary.state = 'failed';
      delete item.summary.issuedAt;
      this.#save(state);
      return { status: kept ? 'committed' : 'failed' };
    });
  }
  /** For a forget (memory.js `forgetApply`, inside its transaction): a summary of a night that was made, or is being
   * made, from a message now forgotten is dropped and made again from what is left (a task out for it is no longer
   * taken). The morning request itself reads the night's messages as they stand when it goes out. */
  forgetNight(preview) {
    const state = this.#state(), now = this.now(), gone = new Set(preview.sourceObservationIds ?? []);
    let changed = false;
    for (const item of state.items) {
      if (item.kind !== 'morning' || item.status === 'closed' || !item.summary || !(item.summary.sourceIds ?? []).some(id => gone.has(id))) continue;
      item.summary = { state: 'pending', since: now }; changed = true;
    }
    if (changed) this.#save(state);
  }
  /** Operator only: wake her now. Ends this night only, as at her time to wake (her morning requests are made), when
   * it is under way: she is asleep, or it is her bed time and she is still up (then she does not sleep tonight).
   * `{ended, woke, morning}`: whether a night was ended, whether she was asleep, how many morning requests it made.
   * The request names nothing and nobody. */
  sleepWake(input = {}) {
    closed(input, [], []);
    return this.store.transaction(() => {
      const state = this.#state(), now = this.now(), asleep = this.#sleepNow(state, now), own = this.#initiative(), night = own.sleep;
      if (!night || night.endedAt || now < night.sleepAt) { this.#save(state); return { ended: false, woke: false, morning: 0 }; }
      const log = this.#wakeLog(), before = state.items.length;
      this.#nightEnd(own, log, state, now, now, 'manual');
      this.#saveInitiative(own); this.#saveWakeLog(log); this.#save(state);
      this.store.audit({ type: 'initiative.sleep-woken', asleep, morning: state.items.length - before, at: now });
      return { ended: true, woke: asleep, morning: state.items.length - before };
    });
  }

  // ---- Her private wake-up and reaching out from it (wake.js). ----
  #initiative() {
    const row = this.store.db.prepare("SELECT value FROM metadata WHERE key='initiative'").get();
    return row ? JSON.parse(row.value) : {};
  }
  /** Never with the lists her records were kept in before they were rows (self-records.js): a forget would not reach them. */
  #saveInitiative({ moods: _moods, notes: _notes, activities: _activities, ...own }) { this.store.db.prepare("INSERT INTO metadata(key,value) VALUES('initiative',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(own)); }
  // Her own records (self-records.js): memory_items rows, all kept, read back by time.
  /** Her records of one kind ('mood', 'essay' or 'activity'), newest first, each as the metadata list held it (an
   * activity's `kind` is 'web', 'video' or 'workshop'). Optional: `entityId`; `cardId` (one written without a card is the default
   * card's); `since` (at or after) and `before` (earlier than), times; `done`, an activity read or watched to the end of
   * which anything was kept; `clean`, only those written in clean time (one of a release before the mark is not); `limit`.
   * Not a route. */
  selfRecordList(kind, { entityId, cardId, since, before, done = false, clean = false, limit } = {}) {
    const where = [], args = [SELF_PERSON, kind];
    if (entityId !== undefined) { where.push('entity_id=?'); args.push(entityId); }
    if (cardId !== undefined) { where.push("COALESCE(json_extract(body,'$.cardId'),?)=?"); args.push(DEFAULT_CARD_ID, cardId); }
    if (since !== undefined) { where.push("json_extract(body,'$.at')>=?"); args.push(since); }
    if (before !== undefined) { where.push("json_extract(body,'$.at')<?"); args.push(before); }
    if (done) where.push("json_extract(body,'$.status')='done' AND (COALESCE(json_extract(body,'$.title'),'')<>'' OR COALESCE(json_extract(body,'$.excerpt'),'')<>'')");
    if (clean) where.push("json_extract(body,'$.clean')=1");
    if (limit !== undefined) args.push(limit);
    return this.store.db.prepare(`SELECT body FROM memory_items WHERE person_id=? AND collection='notes' AND kind=?${where.map(clause => ' AND ' + clause).join('')} ORDER BY json_extract(body,'$.at') DESC,rowid DESC${limit === undefined ? '' : ' LIMIT ?'}`)
      .all(...args).map(row => recordOf(JSON.parse(row.body)));
  }
  /** One record of hers by ID and kind: `{entityId, record}` or null. */
  #record(kind, id) {
    const row = this.store.db.prepare("SELECT entity_id AS entityId,body FROM memory_items WHERE id=? AND person_id=? AND collection='notes' AND kind=?").get(id, SELF_PERSON, kind);
    return row ? { entityId: row.entityId, record: recordOf(JSON.parse(row.body)) } : null;
  }
  /** Writes one record of a metadata list (`moods`, `notes`, `activities`) as its row, new or changed. */
  #putRecord(entityId, list, item) { writeRecord(this.store.db, entityId, recordBody(list, item), this.worldStatus().worldNow); }
  /** Removes records of hers by ID (their tokens go with them). */
  #deleteRecords(ids) { for (const id of ids) this.store.db.prepare("DELETE FROM memory_items WHERE id=? AND person_id=? AND collection='notes' AND kind IN ('mood','essay','activity')").run(id, SELF_PERSON); }
  #wakeLog() {
    const row = this.store.db.prepare("SELECT value FROM metadata WHERE key='initiative.log'").get();
    return row ? JSON.parse(row.value) : [];
  }
  /** The wake log keeps WAKE.logDays of entries (by their time). */
  #saveWakeLog(log) {
    const from = this.now() - WAKE.logDays * DAY;
    this.store.db.prepare("INSERT INTO metadata(key,value) VALUES('initiative.log',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(log.filter(entry => !(Number.isFinite(entry?.at) && entry.at < from))));
  }
  /** The switch, how many times a day and the window they are drawn in (minutes of the Beijing day). What an earlier
   * release stored (`perDay`; `minutes`, fixed times of day) is ignored: without a valid count and window the defaults
   * apply. `ownCount`: how many of the times are her own time, the operator's number or two thirds. */
  #wakeSettings(own) {
    const { count, from, to, ownCount } = own.wake ?? {}, valid = Number.isInteger(count) && count >= 1 && count <= WAKE.maxCount && validMinute(from) && validMinute(to) && to - from >= count;
    const day = valid ? { count, from, to } : { count: WAKE.count, from: WAKE.from, to: WAKE.to };
    return { enabled: own.wake?.enabled === true, ...day, ownCount: Number.isInteger(ownCount) && ownCount >= 0 ? Math.min(ownCount, day.count) : defaultOwnCount(day.count) };
  }
  /** Reaching out: the switch (off until the operator turns it on), how recent a chat keeps a person out, the fuse.
   * Of the stored fuses only the ones wake.js knows are read: an earlier release's other three are ignored. */
  #reachSettings(own) {
    const stored = own.reach ?? {}, valid = value => Number.isInteger(value) && value >= 1 && value <= FUSE_MAX;
    return {
      enabled: stored.enabled === true, recentMs: Number.isInteger(stored.recentMinutes) && stored.recentMinutes >= 0 && stored.recentMinutes <= 1440 ? stored.recentMinutes * MINUTE : REACH.recentMs,
      fuses: Object.fromEntries(Object.entries(REACH.fuses).map(([name, limit]) => [name, valid(stored.fuses?.[name]) ? stored.fuses[name] : limit])),
    };
  }
  /** One person's switch: on until the operator turns it off (a switch stored off stays off). It holds back her reaching
   * out only: a timed turn the person asked for is not hers to start, and no switch holds it. */
  #switchOn(own, personId) { const set = own.reach?.people?.[personId]?.enabled; return typeof set === 'boolean' ? set : true; }
  /** Everyone with an account and a private conversation on a conversation channel (her own conversation is nobody's). */
  #people(entityId) {
    return this.store.db.prepare(`SELECT DISTINCT s.person_id AS personId FROM streams s JOIN capabilities c ON c.id=s.capability_id AND c.policy='conversation.v1'
      WHERE s.audience='private' AND s.entity_id=? AND s.person_id<>? AND EXISTS (SELECT 1 FROM actors a WHERE a.capability_id=s.capability_id AND a.person_id=s.person_id) ORDER BY s.person_id`).all(entityId, SELF_PERSON).map(row => row.personId);
  }
  #boundary(entityId, personId, now) {
    return !!this.store.db.prepare("SELECT 1 FROM memory_items WHERE entity_id=? AND person_id=? AND collection='appraisals' AND kind='boundary' AND status='active' AND json_extract(body,'$.evidence.at')>=? LIMIT 1").get(entityId, personId, now - REACH.boundaryMs);
  }
  /** The soft facts about one person: times and counts from their private conversations, and her own reach-outs to
   * them from the lasting record (`own.reach.people`), which does not depend on how many requests are still kept.
   * "Unanswered" is over once the person has written after her last reach-out. Also, for her cards: how many lines
   * each side wrote today (Beijing day), and when she wrote last (`lastSelfAt`). */
  #personStats(own, entityId, personId, now) {
    const row = this.store.db.prepare(`SELECT MIN(json_extract(o.body,'$.at')) AS firstAt,MAX(json_extract(o.body,'$.at')) AS lastAt,
      MAX(CASE WHEN json_extract(o.body,'$.role')='user' THEN json_extract(o.body,'$.at') END) AS lastUserAt,
      MAX(CASE WHEN json_extract(o.body,'$.role')='assistant' THEN json_extract(o.body,'$.at') END) AS lastSelfAt,
      COALESCE(SUM(json_extract(o.body,'$.role')='user' AND json_extract(o.body,'$.at')>=?),0) AS lines14,
      COALESCE(SUM(json_extract(o.body,'$.role')='user' AND json_extract(o.body,'$.at')>=?),0) AS todayUser,
      COALESCE(SUM(json_extract(o.body,'$.role')='assistant' AND json_extract(o.body,'$.at')>=?),0) AS todaySelf
      FROM observations o JOIN streams s ON s.capability_id=o.capability_id AND s.stream_id=o.stream_id WHERE s.person_id=? AND s.audience='private' AND s.entity_id=? AND o.forgotten=0`).get(now - REACH.chatterMs, beijingMidnight(now), beijingMidnight(now), personId, entityId);
    const record = own.reach?.people?.[personId] ?? {}, reachedAt = Number.isSafeInteger(record.lastAt) ? record.lastAt : null;
    return {
      firstAt: row.firstAt, lastAt: row.lastAt, lastUserAt: row.lastUserAt, lastSelfAt: row.lastSelfAt, lines14: row.lines14, todayUser: row.todayUser, todaySelf: row.todaySelf, reachedAt,
      unanswered: reachedAt === null || (row.lastUserAt ?? 0) > reachedAt ? 0 : record.unanswered ?? 0,
      reached7: (record.ats ?? []).filter(at => at >= now - REACH.reachedMs).length,
    };
  }
  /** Why she may not reach out to this person as things stand (a forced rule: not a fault), or null. */
  #reachRefusal(own, entityId, personId, now) {
    const today = beijingDay(now);
    return !this.#reachSettings(own).enabled ? 'reach_off' : !this.#switchOn(own, personId) ? 'switch' : own.fuse?.day === today ? 'fuse' : own.deferredDay === today ? 'budget'
      : this.#boundary(entityId, personId, now) ? 'boundary' : !this.#recentStream(personId) ? 'target' : null;
  }
  /** The cards of one wake-up: one for every person she may reach out to now, and how many people were left out, by
   * reason. Nobody is a candidate while reaching out is switched off. The order (wake.js cardOrder) only decides who
   * comes first, and so who is left out when the cards do not all fit; it excludes nobody. */
  #cards(own, entityId, now) {
    const settings = this.#reachSettings(own), cards = [], excluded = {}, candidates = [];
    let chars = 0, digestsCut = 0;
    for (const personId of this.#people(entityId)) {
      const stats = this.#personStats(own, entityId, personId, now);
      const reason = this.#reachRefusal(own, entityId, personId, now) ?? (stats.lastAt !== null && now - stats.lastAt < settings.recentMs ? 'recent' : null);
      if (reason) { excluded[reason] = (excluded[reason] ?? 0) + 1; continue; }
      const digests = [];
      let left = REACH.digestChars, cut = 0;
      // Machine digests of this person's dialogue: the newest one or two, 200 characters between them; one that
      // holds a note delimiter is left out, as it is from her diary's material.
      for (const memory of this.recentDigests(entityId, personId, REACH.digests)) {
        const summary = String(memory.summary ?? '');
        if (!summary || NOTE_DELIMITER.test(summary)) continue;
        if (left < 20) { cut++; continue; }
        const shown = clip(summary, left);
        if (shown !== summary) cut++;
        left -= [...shown].length; digests.push({ id: memory.id, day: beijingDay(memory.toAt), summary: shown });
      }
      candidates.push({ personId, stats, intents: this.openIntents(entityId, personId), digests, cut });
    }
    // Every intent and digest shown gets a short number of this wake-up (`c1`..): `refs`, number -> whose card and which item.
    const refs = {}; let used = 0;
    for (const candidate of cardOrder(candidates, beijingDay(now))) {
      const { personId } = candidate, label = opaquePerson(personId); let n = used;
      const numbered = list => list.map(item => ({ ...item, ref: `c${++n}` })), intents = numbered(candidate.intents), digests = numbered(candidate.digests);
      const text = renderCard({ label, stats: candidate.stats, intents, digests }, now), items = [...intents, ...digests];
      if (cards.length >= REACH.cards || chars + text.length > REACH.cardsChars) { excluded.budget = (excluded.budget ?? 0) + 1; continue; }
      // `ids`: the digests and intents this card shows (memory IDs; kept with the wake-up for a later forget, never shown).
      chars += text.length; digestsCut += candidate.cut; used = n; cards.push({ personId, label, text, ids: items.map(item => item.id) });
      for (const item of items) refs[item.ref] = { personId, id: item.id };
    }
    // `digestsCut`: digests a shown card cut or left out for its 200 characters (the ceiling record only).
    return { cards, refs, excluded, digestsCut };
  }
  /** Whether one more reach-out would hit the high fuse (reach-outs a Beijing day, to anybody): 'per_day', or
   * null. Counted from the lasting record of what went out (or may have) plus the requests still open. */
  #fuse(own, items, now) {
    const day = beijingMidnight(now);
    const sent = [...Object.values(own.reach?.people ?? {}).flatMap(record => record.ats ?? []),
      ...items.filter(item => item.source === 'reach' && item.status !== 'closed').map(item => item.createdAt)];
    return sent.filter(at => at >= day).length >= this.#reachSettings(own).fuses.per_day ? 'per_day' : null;
  }
  /** A high fuse was hit: a fault, not a limit. It is counted in the day's log, and the first one of a Beijing day
   * stops everything she starts for the rest of that day and tells the owner once: a fixed notice, registered here
   * and sent by the bridge without any model. */
  #tripFuse(own, log, items, name, now, world) {
    const day = beijingDay(now);
    this.#skip(log, `fuse:${name}`, now);
    if (own.fuse?.day === day) return;
    own.fuse = { day, name, at: now };
    this.#ownerNotice(items, 'fuse', 'fuse', now, world);
  }
  /** A fixed notice to the owner, waiting for the bridge of the private conversation the owner last spoke in; none
   * when the owner has none. It goes out once or not at all, like every request here. A fuse notice is void after
   * REACH.ttlMs; a spend-limit one (`source: 'limit'`) waits for a bridge to ask until its Beijing day ends. */
  #ownerNotice(items, notice, source, now, world) {
    const target = this.#recentStream(OWNER);
    if (target) items.push({
      id: randomUUID(), kind: 'notice', source, notice, capabilityId: target.capabilityId, streamId: target.streamId, personId: OWNER, entityId: target.entityId,
      memoryEpoch: this.streamEpoch(this.entity(target.entityId), target.capabilityId, target.streamId), worldRevision: world.revision, createdAt: now,
      expiresAt: source === 'limit' ? beijingMidnight(now) + DAY : now + REACH.ttlMs, status: 'waiting',
    });
  }
  /** The day's cap stopped her (limits.js): one fixed notice to the owner (`notice` names the bridge's text) once a
   * Beijing day; the day it was queued is kept with the requests (`limitNotices`). Returns whether this call queued it
   * (true also when the owner has no conversation to send it to). Call inside a transaction. */
  queueOwnerNotice(notice) {
    const state = this.#state(), now = this.now(), day = beijingDay(now);
    if (state.limitNotices?.[notice] === day) return false;
    state.limitNotices = { ...state.limitNotices, [notice]: day };
    this.#ownerNotice(state.items, notice, 'limit', now, this.worldStatus());
    this.#save(state);
    return true;
  }
  // ---- Timed intents (`kind: 'timed'`, `source: 'promise'`; intents.js TIMED; see the head of this file). ----
  /** Every timed intent of a person whose time has come gets one request for that occurrence (the latest one due, when a
   * bridge was down past several), and its next time is moved on in the same transaction: none for a 'once' one, the
   * next one to come for one that repeats. Closed at once when it is already later than TIMED.lateMs (`dropped:late`),
   * the person has no private conversation (`dropped:target`) or the day's fault guard of timed turns is hit
   * (`dropped:timed_fuse`, and the ceiling record). A `quiet` one is something to do, so it is never too late for it and
   * it waits through a pause; a 'once' one about to lapse unsettled, with nothing to come, gets its last turn (`last`).
   * Inside the caller's transaction; the caller saves `state`. */
  #timedDue(state, world, now) {
    const rows = this.store.db.prepare(`SELECT m.id,m.entity_id AS entityId,m.person_id AS personId,m.body FROM memory_items m WHERE m.collection='notes' AND m.kind='intent' AND m.status='active' AND m.person_id IS NOT NULL
      AND ${TIMED_SQL} AND (json_extract(m.body,'$.nextAt')<=? AND ${OPEN_INTENT_SQL} OR ${LAPSING_SQL}) ORDER BY json_extract(m.body,'$.nextAt'),m.rowid`).all(now, now, now + TIMED.lastMs, now);
    if (!rows.length) return;
    const own = this.#initiative(), stored = JSON.stringify(own), today = beijingDay(now);
    for (const row of rows) {
      const body = JSON.parse(row.body), at = parseAt(body.timedAt), repeat = TIMED.repeats.includes(body.repeat) ? body.repeat : 'once', quiet = body.quiet === true;
      if (quiet && world.paused) continue;
      if (quiet && repeat === 'once' && !body.last && body.expiresAt <= now + TIMED.lastMs) Object.assign(body, { last: true, nextAt: now, dueDate: atDay(now), expiresAt: intentExpiresAt(atDay(now), now) });
      if (!Number.isFinite(at) || !Number.isSafeInteger(body.nextAt)) continue;
      const fireAt = dueOccurrence(at, repeat, body.nextAt, now), next = repeat === 'once' ? null : nextOccurrence(at, repeat, now);
      const moved = { ...body, nextAt: next, ...(next === null ? {} : { dueDate: atDay(next) }) };
      this.store.db.prepare('UPDATE memory_items SET body=?,revision=? WHERE id=?').run(JSON.stringify(moved), this.store.nextRevision(), row.id);
      const id = timedRequestId(row.id, fireAt);
      if (state.items.some(item => item.id === id)) continue;
      const target = this.#recentStream(row.personId), day = own.timedDay?.day === today ? own.timedDay : { day: today, count: 0 };
      const item = { id, kind: 'timed', source: 'promise', intentId: row.id, personId: row.personId, entityId: row.entityId, ...(target ? { capabilityId: target.capabilityId, streamId: target.streamId } : {}),
        fireAt, repeat, ...(body.night ? { night: body.night } : {}), worldRevision: world.revision, createdAt: now, expiresAt: (quiet ? now : fireAt) + TIMED.lateMs, status: 'waiting' };
      const refusal = now >= item.expiresAt ? 'dropped:late' : !target || target.entityId !== row.entityId ? 'dropped:target' : day.count >= TIMED.perDay ? 'dropped:timed_fuse' : null;
      if (refusal === 'dropped:timed_fuse') this.ceilingHit('timed.per_day', { max: TIMED.perDay });
      if (!refusal) { day.count++; own.timedDay = day; }
      state.items.push(item);
      if (refusal) { this.#close(item, refusal, now); this.#timedEnded(item, now); }
    }
    if (JSON.stringify(own) !== stored) this.#saveInitiative(own);
  }
  /** Why a timed request may not go out now (`dropped:<reason>`), or null (a pause is checked before). It follows the
   * person to the private conversation they last spoke in (it is theirs, not a conversation's). */
  #timedRefusal(item, now) {
    if (now >= item.expiresAt) return 'dropped:late';
    const row = this.store.db.prepare("SELECT status,body FROM memory_items WHERE id=? AND collection='notes' AND kind='intent'").get(item.intentId);
    if (!row || row.status !== 'active') return 'dropped:forgotten';
    if (intentState(JSON.parse(row.body), now) !== 'open') return 'dropped:settled';
    const target = this.#recentStream(item.personId);
    if (!target || target.entityId !== item.entityId) return 'dropped:target';
    item.capabilityId = target.capabilityId; item.streamId = target.streamId;
    return null;
  }
  /** A timed request goes out: its event block, built now from the intent as it stands, in the conversation's memory
   * epoch as it stands now. On time (`mustSpeak`) unless it was handed out later than TIMED.onTimeMs after its time.
   * `remind`: the task's text for the bridge's fixed line. A `quiet` one must be spoken of only in its last turn, and has
   * a fixed line (`stuck`: that she could not do it) only then and once it failed TIMED.failures - 1 times in a row.
   * `sourceEventId`: the message it was set by, when that is in this very conversation: what she hands over in the turn is
   * filed under it, and is forgotten with it. */
  #timedOut(item, now) {
    const body = JSON.parse(this.store.db.prepare('SELECT body FROM memory_items WHERE id=?').get(item.intentId).body), late = Math.max(0, now - item.fireAt), onTime = late < TIMED.onTimeMs;
    Object.assign(item, { status: 'issued', issuedAt: now, late, memoryEpoch: this.streamEpoch(this.entity(item.entityId), item.capabilityId, item.streamId) });
    const text = String(body.text ?? ''), source = this.store.db.prepare(`SELECT o.event_id AS eventId FROM memory_sources s JOIN observations o ON o.id=s.observation_id
      WHERE s.memory_id=? AND o.capability_id=? AND o.stream_id=? AND o.forgotten=0 ORDER BY o.rowid LIMIT 1`).get(item.intentId, item.capabilityId, item.streamId);
    const quiet = body.quiet === true, stuck = quiet && (body.last === true || (body.failures ?? 0) >= TIMED.failures - 1);
    return {
      id: item.id, kind: 'timed', streamId: item.streamId, memoryEpoch: item.memoryEpoch, expiresAt: now + INITIATION.ttlMs,
      event: quiet ? renderQuietEvent({ ...this.#timedFacts(item.intentId, body), at: item.fireAt, late: onTime ? 0 : late, last: body.last === true, now })
        : renderTimedEvent({ text, at: item.fireAt, repeat: item.repeat, late: onTime ? 0 : late, now, heard: this.store.heard(body) }),
      ...(!quiet || stuck ? { remind: text } : {}), ...(stuck ? { stuck: true } : {}),
      ...((quiet ? body.last === true : onTime) ? { mustSpeak: true } : {}), ...(source ? { sourceEventId: source.eventId } : {}),
    };
  }
  /** A timed request was closed: a 'once' one is settled when it went out (or may have, or she declined it late);
   * otherwise it stays open (she sees it in the next chat, until it lapses). One that repeats has moved on already, and
   * so has one she gave a next time in that very turn. A `quiet` one is never settled here: a turn that failed, or could
   * not go out, is tried again after TIMED.againMs, and the failures in a row are counted; any other ending clears them. The
   * same after a turn that told the result of work handed over for it (`completion`). */
  #timedEnded(item, now) {
    const found = this.#openIntent(item.intentId, null, now);
    if (!found) return;
    const { body } = found;
    if (!body.quiet) { if (item.kind === 'timed' && item.repeat === 'once' && TIMED_DONE.includes(item.outcome) && !Number.isSafeInteger(body.nextAt)) this.settleIntentNow(item.entityId, item.intentId); return; }
    const { failures = 0, ...rest } = body, failed = TIMED_FAILED.includes(item.outcome);
    let next = rest;
    if (failed || item.kind === 'timed' && item.outcome.startsWith('dropped:')) {
      const nextAt = Math.min(body.nextAt ?? Infinity, now + TIMED.againMs);
      next = { ...rest, nextAt, dueDate: atDay(nextAt), ...(failures + failed ? { failures: failures + failed } : {}) };
    } else if (TIMED_TOLD.includes(item.outcome) && !item.unreported) next = { ...rest, toldAt: now };
    if (JSON.stringify(next) !== JSON.stringify(body)) this.#putIntent(found.id, next);
  }
  #putIntent(id, body) { this.store.db.prepare('UPDATE memory_items SET body=?,revision=? WHERE id=?').run(JSON.stringify(body), this.store.nextRevision(), id); }
  /** The intents a request that is out is about: a timed turn's own, or those the finished jobs it tells were handed over
   * for. Only while it is out (not reported, not past INITIATION.reportMs), on its own channel, in its own conversation,
   * which is still that person's private one in the same memory epoch. Null when there is no such request. */
  #requestOut(capabilityId, streamId, id) {
    const state = this.#state(), item = state.items.find(entry => entry.id === id);
    if (!item || item.status !== 'issued' || item.mergedInto || item.capabilityId !== capabilityId || item.streamId !== streamId || this.now() - item.issuedAt >= INITIATION.reportMs) return null;
    const stream = this.store.db.prepare('SELECT person_id AS personId,audience,entity_id AS entityId FROM streams WHERE capability_id=? AND stream_id=?').get(capabilityId, streamId);
    if (!stream || stream.audience !== 'private' || stream.personId !== item.personId || stream.entityId !== item.entityId || this.streamEpoch(this.entity(item.entityId), capabilityId, streamId) !== item.memoryEpoch) return null;
    return { item, intentIds: [item, ...state.items.filter(entry => entry.mergedInto === item.id)].map(entry => entry.intentId).filter(Boolean) };
  }
  /** For the server: is this the run of a request that is out (`#requestOut`), by the run's own request ID as in
   * `requestIntent`? What stands for a source message in a turn she starts herself (`/v1/content` `ownFile`). */
  requestRuns(capabilityId, { streamId, requestId }) {
    return typeof requestId === 'string' && typeof streamId === 'string' && this.#requestOut(capabilityId, streamId, requestId.slice(requestId.lastIndexOf(':') + 1)) !== null;
  }
  /** For the server: the timed intent whose turn asks the content service for something, by the run's own request ID (the
   * channel's: its prefix, then the ID Authority gave), or null. Only a timed turn that is out. */
  requestIntent(capabilityId, { streamId, requestId }) {
    const out = typeof requestId === 'string' && typeof streamId === 'string' ? this.#requestOut(capabilityId, streamId, requestId.slice(requestId.lastIndexOf(':') + 1)) : null;
    return out?.item.kind === 'timed' ? out.item.intentId : null;
  }
  /** The conversation's `remember` in a turn that has no message of the person to go by: a timed turn, or one that tells
   * the result of work handed over in one. What it goes by is the request (`requestId`, as `next` or `carry` gave it), and
   * all it may touch is the intent that request is about: `{op:'update', progress?, at?, night?}` (how far she got; when
   * she looks again, not sooner than TIMED.selfMinMs, and for one that repeats only as one more time before the next) or
   * `{op:'settle', progress?}` (noted first, then settled). Answers like memoryMaintain, which hands it here. */
  timedMaintain(capabilityId, input) {
    closed(input, ['streamId', 'op', 'target', 'requestId', 'progress', 'at', 'night'], ['streamId', 'op', 'target', 'requestId']);
    for (const field of ['streamId', 'target', 'requestId']) identifier(input[field]);
    if (!['update', 'settle'].includes(input.op) || (input.op === 'settle' ? input.at !== undefined : input.progress === undefined && input.at === undefined) || input.night !== undefined && (input.at === undefined || !TIMED.nights.includes(input.night))) fail('VALIDATION_ERROR', 'update takes progress or at (night only with at), settle no at');
    if (input.progress !== undefined && (typeof input.progress !== 'string' || !input.progress.trim())) fail('VALIDATION_ERROR', 'progress must be text');
    const at = input.at === undefined ? null : parseAt(input.at);
    if (Number.isNaN(at)) fail('VALIDATION_ERROR', 'at must be a Beijing time YYYY-MM-DDTHH:MM+08:00');
    return this.store.transaction(() => {
      const now = this.now(), rejected = reason => ({ status: 'rejected', reason });
      if (this.worldStatus().paused) return rejected('world_paused');
      const out = this.#requestOut(capabilityId, input.streamId, input.requestId);
      if (!out) return rejected('request_closed');
      if (!out.intentIds.includes(input.target)) return rejected('not_visible');
      const found = this.#openIntent(input.target, out.item.personId, now);
      if (!found) return rejected('not_open');
      {
        const { body } = found, once = (body.repeat ?? 'once') === 'once';
        if (input.progress !== undefined && input.progress.trim().length > TIMED.progressChars) return rejected('progress_too_long');
        if (input.progress !== undefined && NOTE_DELIMITER.test(input.progress)) return rejected('unsafe_text');
        if (at !== null && at < now - now % MINUTE + TIMED.selfMinMs) return rejected('timed_too_soon');
        if (at !== null && input.night === undefined && this.timedInNight(at)) return rejected('timed_at_night');
        if (at !== null) {
          const nextAt = once ? at : Math.min(at, body.nextAt ?? Infinity);
          Object.assign(body, { nextAt, dueDate: atDay(nextAt), ...(once ? { timedAt: atText(at), expiresAt: intentExpiresAt(atDay(at), now) } : {}), ...(input.night && nextAt === at ? { night: input.night } : {}) });
          delete body.last;
        }
        if (input.progress !== undefined) Object.assign(body, { progress: input.progress.trim(), progressAt: now });
        if (input.op !== 'settle' || input.progress !== undefined) this.#putIntent(found.id, body);
      }
      if (input.op === 'settle') this.settleIntentNow(found.entityId, found.id);
      // IDs and the operation only: no text.
      this.store.audit({ type: 'memory.maintained', entityId: found.entityId, capabilityId, stream: opaqueStream(capabilityId, input.streamId), person: opaquePerson(out.item.personId), op: input.op === 'settle' ? 'settle' : at === null ? 'progress' : 'retime', targets: [found.id], id: found.id, revision: this.store.get('revision'), at: now });
      return { status: 'accepted', id: found.id, ...(at === null ? {} : { nextAt: found.body.nextAt }) };
    });
  }
  /** Is a time (ms) in her night? In the night drawn already, when it is that night's (within twelve hours of it), else
   * by the two centres of the settings, each moved by the most a night is ever moved (SLEEP.jitterMs). One that
   * repeats is held to the centres as well (its later nights are not drawn yet). Her choice (`night`) is asked for
   * then; nothing here picks it. Not a route. */
  timedInNight(at, repeat = 'once') {
    if (!Number.isFinite(at)) return false;
    const own = this.#initiative(), night = own.sleep, { sleepAt, wakeAt } = this.#sleepSettings(own);
    const jitter = SLEEP.jitterMs / MINUTE, minute = Math.floor(((at + 8 * 3600000) % DAY) / MINUTE), from = (sleepAt - jitter + 1440) % 1440;
    const byCentres = (minute - from + 1440) % 1440 < nightMinutes(sleepAt, wakeAt) + 2 * jitter;
    const drawn = night && Number.isSafeInteger(night.sleepAt) && at >= night.sleepAt - 12 * 3600000 && at < night.wakeAt + 12 * 3600000 ? at >= night.sleepAt && at < night.wakeAt : null;
    return (drawn ?? byCentres) || repeat !== 'once' && byCentres;
  }
  /** Does something set for a time in tonight's night with `stay` still wait: a person's timed intent or one of her own
   * timers due before her time to wake, or a request of such one not closed yet? Then she stays up. */
  #stayPending(state, own, night) {
    if (state.items.some(item => item.kind === 'timed' && item.night === 'stay' && item.status !== 'closed')) return true;
    if ((own.timers ?? []).some(timer => timer.night === 'stay' && Number.isSafeInteger(timer.nextAt) && timer.nextAt < night.wakeAt)) return true;
    if (own.out?.reason === 'timer' && own.out.night === 'stay') return true;
    return !!this.store.db.prepare(`SELECT 1 FROM memory_items m WHERE m.collection='notes' AND m.kind='intent' AND m.status='active' AND ${TIMED_SQL} AND json_extract(m.body,'$.night')='stay'
      AND json_extract(m.body,'$.nextAt')<? AND ${OPEN_INTENT_SQL} LIMIT 1`).get(night.wakeAt, this.now());
  }
  /** A request from a wake-up was closed: what that means for the lasting record. One that went out (or may have:
   * `unknown`) counts as a reach-out to that person; one that was delivered settles the intents it showed her that
   * were due; the wake-up's log entry gets the outcome. Loads and saves her own state itself. */
  #reachEnded(state, item, now, world) {
    const own = this.#initiative(), log = this.#wakeLog(), outcome = item.outcome;
    if (['sent', 'partial', 'unknown'].includes(outcome) && !item.counted) {
      const record = ((own.reach ||= {}).people ||= {})[item.personId] ||= {}, stats = this.#personStats(own, item.entityId, item.personId, now);
      record.unanswered = stats.unanswered + 1; record.lastAt = now;
      record.ats = [...(record.ats ?? []).filter(at => at >= now - REACH.reachedMs), now];
      item.counted = true;
    }
    if (['sent', 'partial'].includes(outcome)) for (const id of item.intentIds ?? []) this.settleIntentNow(item.entityId, id);
    if (outcome === 'deferred:budget') own.deferredDay = beijingDay(now);
    // A turn of more messages than the bridge's split allows (`dropped:fuse_messages`) is only that turn dropped: the
    // outcome is kept here and in the wake log, and nothing else stops. The one fuse is reach-outs a day.
    const shown = log.find(entry => entry.type === 'wake' && entry.id === item.wakeId)?.reach?.find(entry => entry.initiationId === item.id);
    if (shown) shown.outcome = outcome;
    this.#saveInitiative(own); this.#saveWakeLog(log);
  }
  /** Wake-ups that ran (or may have) on the Beijing day of `now` (not the short ones after a video): one the daily spend cap refused or the bridge never started does not count. */
  #wokeToday(log, now) {
    const day = beijingDay(now);
    return log.filter(entry => entry.type === 'wake' && beijingDay(entry.at) === day && entry.reason !== 'watched' && entry.reason !== 'timer' && entry.outcome !== 'deferred:budget' && !entry.outcome.startsWith('dropped:')).length;
  }
  /** A wake-up that was due and did not happen (or a fuse that was hit): counted by reason, merged into one entry a Beijing day. */
  #skip(log, reason, now) {
    const day = beijingDay(now);
    let entry = log.findLast(item => item.type === 'skip' && item.day === day);
    if (!entry) { entry = { type: 'skip', day, at: now, counts: {} }; log.push(entry); }
    entry.counts[reason] = (entry.counts[reason] ?? 0) + 1; entry.at = now;
  }
  /** What would stop a wake-up as things stand (the bridge being busy aside), or null. `asleep`: she is asleep now. */
  #wakeBlocked(own, world, now, asleep = false) {
    const today = beijingDay(now);
    return world.paused ? 'paused' : asleep ? 'asleep' : own.deferredDay === today ? 'budget' : own.fuse?.day === today ? 'fuse' : null;
  }
  /** Is her wake-up due on this channel, and may it happen now? Returns the request to hand out, 'out' while one is
   * out, or null. Only the channel the owner last spoke on carries wake-ups (so one bridge runs them). Decided here
   * and nowhere else: the caller only says whether it has turns queued. A wake-up that is due and may not happen is
   * counted with its reason and not made up for (a busy bridge only puts it off by a few minutes; one the operator
   * asked for, like a timer of hers, just waits for the bridge's next ask). */
  #wakeNext(capabilityId, { busy, world, now, state, asleep = false, videos = false }) {
    const target = this.#recentStream(OWNER);
    if (!target || target.capabilityId !== capabilityId) return null;
    const own = this.#initiative(), stored = JSON.stringify(own), log = this.#wakeLog(), logged = JSON.stringify(log), random = this.random ?? Math.random;
    const done = value => { if (JSON.stringify(own) !== stored) this.#saveInitiative(own); if (JSON.stringify(log) !== logged) this.#saveWakeLog(log); return value; };
    if (own.out) {
      if (now - own.out.issuedAt < INITIATION.reportMs) return done('out');
      // Fetched and never reported: what became of it is unknown, and nobody is reached out to from it. The bridge's
      // own report may still replace the outcome.
      this.#wakeEnd(own, log, 'unknown', now, state, world, { unreported: true });
    }
    const settings = this.#wakeSettings(own), manual = own.manualAt !== undefined;
    if (!settings.enabled) {
      // Off: nothing is scheduled; only a wake-up the operator asked for is counted.
      if (manual) this.#skip(log, 'off', now);
      delete own.manualAt; delete own.nextAt; delete own.slotAt; delete own.plan; delete own.holdUntil; delete own.workNext; delete own.watched;
      return done(null);
    }
    // Her work time (work.js), asked for in the wake-up that just ended: before anything that came due meanwhile. Asleep
    // she does not work: it is not given (`work_asleep`), as a wake-up due in her night is skipped.
    if (own.workNext) { const work = this.#workNext(own, log, capabilityId, { busy, world, now, asleep }); if (work) return done(work); }
    // A video she chose was watched to its end: the short wake-up that shows her what was made of it. Held (not used up)
    // while she may not wake.
    if (own.watched?.length) { const watched = this.#watchedNext(own, log, capabilityId, { busy, world, now, asleep }); if (watched) return done(watched); }
    // The day's times are drawn once and kept with the schedule (`plan`), so a restart does not draw them again.
    const schedule = () => { const next = nextWake(now, settings, own.plan, own.slotAt, random); own.nextAt = next.at; own.slotAt = next.at; own.plan = next.plan; };
    // A schedule without its plan is one of a release before this one (fixed times of day): it is replaced from now on.
    if (!own.plan) { delete own.nextAt; own.slotAt = now; }
    // One of a release before her own time keeps its times; which of them are hers is drawn now.
    else own.plan = withOwnTimes(own.plan, settings.ownCount, random);
    if (!Number.isSafeInteger(own.nextAt) || !Number.isSafeInteger(own.slotAt)) schedule();
    // Nobody asked while it was due (the bridge was down, or busy all along): an hour past its time it is missed.
    if (now > own.slotAt + WAKE.lateMs) { this.#skip(log, 'missed', now); schedule(); }
    // One of her own timers whose time has come: a wake-up of its own (reason `timer`), before anything scheduled. Her
    // night does not hold it back (asleep, it is her own time: nothing of anybody is put before her).
    const due = this.#dueTimer(own, log, now), scheduled = now >= own.nextAt;
    // The hold a busy bridge caused is a scheduled wake-up's only.
    if (!due && !manual && (!scheduled || now < (own.holdUntil ?? 0))) return done(null);
    if (!due) delete own.holdUntil;
    const streamId = selfStream(capabilityId), reason = due ? 'timer' : manual ? 'manual' : 'schedule';
    const bound = this.store.db.prepare('SELECT person_id AS personId,audience,entity_id AS entityId FROM streams WHERE capability_id=? AND stream_id=?').get(capabilityId, streamId);
    const blocked = this.#wakeBlocked(own, world, now, asleep && !due) ?? (busy ? 'busy' : bound && (bound.personId !== SELF_PERSON || bound.audience !== 'private') ? 'target' : null);
    // A timer waits for the bridge's next ask (within TIMED.lateMs), and so does one the operator asked for (also when a
    // scheduled one is due too); a scheduled one is put off a little.
    if (blocked === 'busy') { if (due || manual) return done(null); this.#skip(log, blocked, now); own.holdUntil = now + WAKE.busyRetryMs; return done(null); }
    // From here on what was due is used up, whether or not she wakes.
    if (due) this.#timerMoved(own, due.timer, now); else { delete own.manualAt; if (scheduled) delete own.nextAt; }
    if (blocked) { this.#skip(log, due ? `timer_${blocked}` : blocked, now); return done(null); }
    // Her own conversation on this channel: bound to the reserved person, who is nobody.
    const entityId = bound?.entityId ?? target.entityId;
    if (!bound) {
      this.store.db.prepare('INSERT INTO streams(capability_id,stream_id,person_id,audience,entity_id) VALUES(?,?,?,?,?)').run(capabilityId, streamId, SELF_PERSON, 'private', entityId);
      this.adminAudit('stream.bind', { capabilityId, streamId, personId: SELF_PERSON, audience: 'private', entityId });
    }
    const entity = this.entity(entityId), cardId = this.currentCardId(entityId), midnight = beijingMidnight(now);
    // Her own time, when the time that is due was drawn as such: nothing of anybody is put before her (no card, and no
    // diary, which is mostly about people), and nobody can be named. One the operator asked for never is.
    const ownTime = due ? asleep : !manual && own.plan.own.includes(own.slotAt);
    // Clean time (see the head of this file): a scheduled time of her own, not a timer of hers that went off in her night.
    const clean = ownTime && !due;
    // Her diary and her mood are subjective memory: only what was written under the persona card now current is read back.
    // In clean time only a mood written in clean time; when there is none, nothing is said of a mood.
    const diary = ownTime ? null : this.latestPrivateDiary(entityId, cardId), mood = this.selfRecordList('mood', { cardId, clean, limit: 1 })[0] ?? (clean ? undefined : null);
    const { cards, refs, excluded, digestsCut } = ownTime ? { cards: [], refs: {}, excluded: {}, digestsCut: 0 } : this.#cards(own, entityId, now);
    if (digestsCut) this.ceilingHit('wake.card_digests', { digests: digestsCut, max: REACH.digestChars });
    const reachedToday = Object.values(own.reach?.people ?? {}).filter(record => (record.ats ?? []).some(at => at >= midnight)).length;
    // Her own, of the same card: her newest notes; what she has been thinking about; her self document. These are in
    // no association of her conversation (memory.js), so nothing is shown twice.
    const essays = [], newestNotes = this.selfRecordList('essay', { cardId, clean, limit: BRIEFING.essays }); let essayChars = 0, essaysCut = 0;
    for (const note of newestNotes) {
      const text = clip(note.text, BRIEFING.essayChars - essayChars);
      if ([...text].length < 2) break;
      essayChars += [...text].length; essays.push({ text, at: note.at }); if (text !== note.text) essaysCut++;
    }
    essaysCut += newestNotes.length - essays.length;
    if (essaysCut) this.ceilingHit('wake.essays', { essays: essaysCut, max: BRIEFING.essayChars });
    const thoughts = this.#onHerMind(entityId, cardId, clean), selfDoc = clean ? this.ownSelfDoc(entityId, cardId) : this.currentSelfDoc(entityId, cardId);
    const reads = ownTime ? this.#recentReads(own, cardId).filter(read => read.title).map(({ kind, host, title, at }) => ({ kind, host, title, at })) : [];
    // Her own timers, each under a short ref of this wake-up (by which she may change or cancel one).
    const timers = this.#listedTimers(own, clean);
    // What she made herself and may show somebody, where there are cards, each under a short ref (`made`).
    const made = cards.length ? this.#madeFiles(own) : [];
    // `candidates` (label -> person) stays here: it is what `reach` is held against, and it is never shown or logged.
    // `shownIds`: what this briefing showed her that can be forgotten (her diary, the digests and intents of the cards):
    // IDs only. Whatever she writes in this wake-up was written after reading those (`forgetInitiative` below).
    own.out = { id: randomUUID(), capabilityId, streamId, entityId, memoryEpoch: this.streamEpoch(entity, capabilityId, streamId), issuedAt: now, reason, ...(ownTime ? { ownTime: true } : {}), ...(clean ? { clean: true } : {}),
      counts: { cards: cards.length, excluded, diary: !!diary, mood: !!mood, ...(ownTime ? { reads: reads.length } : {}) }, candidates: Object.fromEntries(cards.map(card => [card.label, card.personId])), did: {},
      shownIds: [...new Set([...(diary ? [diary.id] : []), ...cards.flatMap(card => card.ids), ...thoughts.map(item => item.id), ...(selfDoc ? [selfDoc.id] : [])])],
      // The short refs of "what she has been thinking about" in this briefing -> the item each stands for (never shown);
      // `cardRefs`: those of the lines on the cards.
      itemRefs: Object.fromEntries(thoughts.map(item => [item.ref, item.id])), timerRefs: Object.fromEntries(timers.map(timer => [timer.ref, timer.id])), cardRefs: refs, madeRefs: Object.fromEntries(made.map(file => [file.ref, file.path])),
      ...(due ? { timerId: due.timer.id, ...(due.timer.night ? { night: due.timer.night } : {}) } : {}) };
    own.lastWakeAt = now;
    // The operator asked to clear her workspace: this run carries it (the executor empties it before the run).
    if (own.workspaceClear) own.out.workspaceClear = true;
    return done({ id: own.out.id, kind: 'wake', streamId, memoryEpoch: own.out.memoryEpoch, expiresAt: now + INITIATION.ttlMs, ...(own.workspaceClear ? { workspaceClear: true } : {}),
      briefing: renderBriefing({ now, reason, diary: diary && { day: diary.day, text: diary.text }, mood: mood && { text: mood.text, at: mood.at }, cards: cards.map(card => card.text), reachedToday,
        essays, items: thoughts.map(({ id, ...shown }) => shown), doc: selfDoc?.text ?? null, doneToday: (own.activityDay?.day === beijingDay(now) ? own.activityDay.count : 0) + this.#videosToday(own, now), ownTime, reads, made, videos: videos && this.#videosToday(own, now) < ACTIVITY.videosPerDay,
        timers: timers.map(({ id, ...shown }) => shown), ...(due ? { timer: { text: due.timer.text, at: due.fireAt, repeat: due.timer.repeat, late: now - due.fireAt } } : {}) }) });
  }
  /** Videos she started on her own on the Beijing day of `now`. */
  #videosToday(own, now) { return own.videoDay?.day === beijingDay(now) ? own.videoDay.count : 0; }
  /** The newest pages she read on her own to the end, under this persona card, of which anything was kept; newest first. */
  #recentReads(own, cardId) {
    return this.selfRecordList('activity', { cardId, done: true, limit: WORK.reads });
  }
  /** A wake-up ends: one log entry. After one that ran, each person she named and Authority accepted is held against
   * the forced rules and the fuses once more, and a request to that person is registered (`state.items`; the caller
   * saves it). The log keeps the label, the result of the checks and, for an accepted one, her reason; the request
   * carries the ID of what `about` pointed to and never the reason. */
  #wakeEnd(own, log, outcome, now, state, world, { unreported = false } = {}) {
    const out = own.out; delete own.out;
    // Her work time (work.js): one log entry of its own; nobody is reached out to from it.
    if (out.kind === 'work') {
      log.push({ id: out.id, type: 'work', at: out.issuedAt, endedAt: now, reason: 'work', outcome, wakeId: out.wakeId, counts: out.counts, did: out.did, ...(unreported ? { unreported: true } : {}), shownIds: out.shownIds });
      if (outcome === 'deferred:budget') own.deferredDay = beijingDay(now);
      return;
    }
    // The short one after a video, which the bridge did not run: the note waits for another, unless it was forgotten meanwhile.
    if (out.watched && (outcome === 'deferred:budget' || outcome.startsWith('dropped:')) && (out.watched.tries ?? 1) < ACTIVITY.watchedTries && this.#record('activity', out.watched.activityId)) {
      own.watched = [{ ...out.watched, tries: (out.watched.tries ?? 1) + 1 }, ...(own.watched ?? [])];
    }
    // A wake-up that ran and in which she asked for her work time: it is handed out next (`#workNext`).
    if (out.work === 'accepted' && outcome === 'done') own.workNext = { wakeId: out.id, at: now };
    const reach = (out.reach ?? []).map(({ personId, about, file, ...shown }) => shown);
    const entry = { id: out.id, type: 'wake', at: out.issuedAt, endedAt: now, reason: out.reason, ...(out.ownTime ? { ownTime: true } : {}), outcome, counts: out.counts, did: { ...out.did, rested: outcome === 'done' && !Object.keys(out.did).length }, reach, fuses: [], ...(unreported ? { unreported: true } : {}),
      // A wake-up handed out by a release before this one has none.
      ...(Array.isArray(out.shownIds) ? { shownIds: out.shownIds } : {}) };
    for (const [index, item] of (out.reach ?? []).entries()) {
      if (item.check !== 'accepted') continue;
      const shown = reach[index];
      if (outcome !== 'done') { shown.check = 'rejected:wake_not_done'; continue; }
      const refused = this.#reachRefusal(own, out.entityId, item.personId, now);
      if (refused) { shown.check = `rejected:${refused}`; continue; }
      const fuse = this.#fuse(own, state.items, now);
      if (fuse) { entry.fuses.push(`fuse:${fuse}`); shown.check = `rejected:fuse:${fuse}`; this.#tripFuse(own, log, state.items, fuse, now, world); continue; }
      const target = this.#recentStream(item.personId);
      const request = {
        id: randomUUID(), kind: 'proactive', source: 'reach', wakeId: out.id, capabilityId: target.capabilityId, streamId: target.streamId, personId: item.personId, entityId: target.entityId,
        memoryEpoch: this.streamEpoch(this.entity(target.entityId), target.capabilityId, target.streamId), worldRevision: world.revision,
        afterRow: this.store.db.prepare('SELECT MAX(rowid) AS n FROM observations').get().n ?? 0, createdAt: now, expiresAt: now + REACH.ttlMs, status: 'waiting', ...(item.about ? { about: item.about } : {}), ...(item.file ? { file: item.file } : {}),
      };
      state.items.push(request); shown.initiationId = request.id; shown.outcome = null;
    }
    // The gateway's spend cap refused the run: no wake-up for the rest of that Beijing day.
    if (outcome === 'deferred:budget') own.deferredDay = beijingDay(now);
    log.push(entry);
  }
  /** The short wake-up after a video of hers (`own.watched`, the oldest first), handed out now on this channel, or null:
   * held while something stops her waking. One that waited too long, or that another persona card chose, is dropped and counted
   * (its activity record stays). It is not one of the day's wake-ups. */
  #watchedNext(own, log, capabilityId, { busy, world, now, asleep = false }) {
    const streamId = selfStream(capabilityId);
    const bound = this.store.db.prepare('SELECT person_id AS personId,audience,entity_id AS entityId FROM streams WHERE capability_id=? AND stream_id=?').get(capabilityId, streamId);
    const cardId = bound ? this.currentCardId(bound.entityId) : null, kept = own.watched.filter(item => now < item.at + ACTIVITY.watchedTtlMs && (!cardId || item.cardId === cardId));
    for (let missed = own.watched.length - kept.length; missed > 0; missed--) this.#skip(log, 'watched_missed', now);
    own.watched = kept;
    if (!kept.length || busy || this.#wakeBlocked(own, world, now, asleep) || !bound || bound.personId !== SELF_PERSON || bound.audience !== 'private') return null;
    const watched = own.watched.shift();
    own.out = { id: randomUUID(), capabilityId, streamId, entityId: bound.entityId, memoryEpoch: this.streamEpoch(this.entity(bound.entityId), capabilityId, streamId), issuedAt: now, reason: 'watched',
      // Outside content is before her from the start: what she writes in it is marked, and nobody is reached out to.
      afterRead: true, watched, counts: { cards: 0, excluded: {}, diary: false, mood: false }, candidates: {}, did: {}, shownIds: watched.shownIds, itemRefs: {} };
    return { id: own.out.id, kind: 'wake', streamId, memoryEpoch: own.out.memoryEpoch, expiresAt: now + INITIATION.ttlMs, briefing: renderWatchedBriefing({ now, title: watched.title, note: watched.note, chosenAt: watched.chosenAt }) };
  }
  /** What she has been thinking about, for a briefing: her `wonder`s and open `want`s of this card, freshest first
   * while they fit BRIEFING.itemChars, each under a short ref. The rest is not lost: her `recall` finds it.
   * `clean`: only those of her own material (origin 'own'): one that came of somebody's chats, or of a release before
   * origins were kept, is left out. */
  #onHerMind(entityId, cardId, clean) {
    const shown = []; let used = 0;
    for (const item of this.liveSelfItems(entityId, cardId).filter(entry => entry.kind !== 'view' && (!clean || entry.origin === OWN_ORIGIN))) {
      const size = [...item.text].length;
      if (used + size > BRIEFING.itemChars) break;
      used += size; shown.push({ ref: 'i' + (shown.length + 1), id: item.id, kind: item.kind, text: item.text, sourceType: item.sourceType, at: item.at });
    }
    return shown;
  }
  /** The files she may show somebody, as the executor last reported her workspace (work.js `keptSummary`): those marked
   * `own`, newest first, each under a short ref. None while a clear of the workspace is asked for. */
  #madeFiles(own, limit = WORK.madeFiles) {
    return own.workspaceClear ? [] : (own.workspace?.list ?? []).filter(file => file.own === true).slice(0, limit).map((file, index) => ({ ref: 'w' + (index + 1), path: file.path, at: file.at }));
  }
  /** The same files, as the line a private chat's note says of them (engine.js context: `madeText`). */
  madeText() { return renderMade(this.#madeFiles(this.#initiative(), Infinity), this.now()); }
  /** Her work time (work.js) asked for in the wake-up that just ended, handed out now on this channel, or null (held
   * while the bridge is busy; dropped, and counted, once something stops it or an hour after she asked). */
  #workNext(own, log, capabilityId, { busy, world, now, asleep = false }) {
    const asked = own.workNext, streamId = selfStream(capabilityId);
    const bound = this.store.db.prepare('SELECT person_id AS personId,audience,entity_id AS entityId FROM streams WHERE capability_id=? AND stream_id=?').get(capabilityId, streamId);
    const blocked = this.#wakeBlocked(own, world, now, asleep) ?? (now > asked.at + WAKE.lateMs ? 'missed' : !bound || bound.personId !== SELF_PERSON || bound.audience !== 'private' ? 'target' : busy ? 'busy' : null);
    if (blocked === 'busy') return null;
    delete own.workNext;
    if (blocked) { this.#skip(log, `work_${blocked}`, now); return null; }
    const entityId = bound.entityId, entity = this.entity(entityId), cardId = this.currentCardId(entityId);
    // Her own, of the card now current: what she has been thinking about (as in a wake-up, each under a short ref), her
    // self document, the pages she read on her own lately. Clean time: the first two only of origin 'own'.
    const items = this.#onHerMind(entityId, cardId, true), selfDoc = this.ownSelfDoc(entityId, cardId);
    const reads = this.#recentReads(own, cardId);
    own.out = { id: randomUUID(), kind: 'work', clean: true, capabilityId, streamId, entityId, memoryEpoch: this.streamEpoch(entity, capabilityId, streamId), issuedAt: now, reason: 'work', wakeId: asked.wakeId,
      counts: { items: items.length, reads: reads.length }, candidates: {}, did: {},
      shownIds: [...new Set([...items.map(item => item.id), ...(selfDoc ? [selfDoc.id] : [])])], itemRefs: Object.fromEntries(items.map(item => [item.ref, item.id])) };
    // A clear the operator asked for rides on this run too; what she is told then does not name the old files.
    const clear = !!own.workspaceClear;
    if (clear) own.out.workspaceClear = true;
    return { id: own.out.id, kind: 'wake', streamId, memoryEpoch: own.out.memoryEpoch, expiresAt: now + INITIATION.ttlMs, timeoutMs: WORK.timeoutMs, ...(clear ? { workspaceClear: true } : {}),
      briefing: renderWorkBriefing({ now, workspace: clear ? null : own.workspace ?? null, items: items.map(({ id, ...shown }) => shown), reads: reads.map(read => ({ kind: read.kind, host: read.host, title: read.title, excerpt: read.excerpt, at: read.at })), doc: selfDoc?.text ?? null }) };
  }
  /** What her memory tools (memory.js: search, read, recall) gave back in her own conversation `streamId` while a
   * wake-up or a work time is out there counts as what its briefing showed her: the IDs join its `shownIds` (so a
   * forget of any of them removes what she made in it), and when any was made from outside content the run is after a
   * read from now on (`afterRead`: a mood or a note marked), as after a page she read in it. Nothing else changes; no run out there: nothing. */
  recalledInRun(capabilityId, streamId, ids, outside) {
    const own = this.#initiative(), out = own.out;
    if (!out || out.capabilityId !== capabilityId || out.streamId !== streamId) return;
    const before = Array.isArray(out.shownIds) ? out.shownIds : [], shown = [...new Set([...before, ...ids])];
    if (shown.length === before.length && (!outside || out.afterRead)) return;
    out.shownIds = shown;
    if (outside) out.afterRead = true;
    this.#saveInitiative(own);
  }
  /** Is her work time out on this channel's conversation `streamId` now? (engine.js context: `work`.) */
  workOut(capabilityId, streamId) {
    const out = this.#initiative().out;
    return out?.kind === 'work' && out.capabilityId === capabilityId && out.streamId === streamId;
  }
  /** Is a clean time of hers (the head of this file) out on this channel's conversation `streamId` now? (engine.js context:
   * `clean`; memory.js: what she may look up in it.) */
  cleanOut(capabilityId, streamId) {
    const out = this.#initiative().out;
    return out?.clean === true && out.capabilityId === capabilityId && out.streamId === streamId;
  }
  /** The bridge's report about a wake-up, or null when `input.id` is not one. Reported once, like any request. */
  #wakeAck(capabilityId, input, now, state) {
    const own = this.#initiative(), log = this.#wakeLog(), wakeOutcome = WAKE_OUTCOMES.includes(input.outcome) || DROPPED.test(input.outcome);
    if (own.out?.id === input.id) {
      if (own.out.capabilityId !== capabilityId) fail('CONFLICT', 'Initiation is not out', 409);
      if (!wakeOutcome) fail('VALIDATION_ERROR', 'Unsupported wake outcome');
      this.#wakeEnd(own, log, input.outcome, now, state, this.worldStatus());
      this.#saveInitiative(own); this.#saveWakeLog(log); this.#save(state);
      return { status: 'recorded' };
    }
    const entry = log.find(item => (item.type === 'wake' || item.type === 'work') && item.id === input.id);
    if (!entry) return null;
    if (entry.outcome === input.outcome) return { status: 'recorded', replayed: true };
    if (!entry.unreported || !wakeOutcome) fail('CONFLICT', 'Initiation was already reported', 409);
    // Closed for want of a report, and the report came after all (what she did in it is already in the entry; nobody
    // is reached out to from a wake-up that was closed this way).
    entry.outcome = input.outcome; entry.endedAt = now; delete entry.unreported;
    if (input.outcome === 'deferred:budget') { own.deferredDay = beijingDay(now); this.#saveInitiative(own); }
    this.#saveWakeLog(log);
    return { status: 'recorded' };
  }
  /** A conversation channel's credential, from inside the wake-up that is out on that channel (the model tool
   * `companion_self`): what she writes down for herself, and whom she wants to reach out to.
   * `{streamId,mood?,note?,reach?}`; the conversation must be the one the wake-up was handed out for. A mood (<=120
   * characters) and a note (<=400) pass the checks of a machine digest or are refused with the reason; they are read
   * by the operator's page and her next briefing (the mood) only. Each is kept with an ID of its own and with what
   * this wake-up's briefing showed (`shownIds`, IDs only), so a forget of any of that removes it.
   * `reach`: at most one `{label,reason,about?}`. Each is checked here and now, and she is told `accepted` or
   * `rejected:<reason>`: in a wake-up that is her own time every entry is refused (`own_time`); the label must be one of this wake-up's cards (`not_candidate`; twice the same, `duplicate`);
   * the reason passes the checks of a mood (at most 80 characters) or the entry is dropped whole, its reason kept
   * nowhere. It is for the owner's page only and never goes into anybody's conversation, so nothing else is asked of it.
   * `about`: the short number of what she wants to pick up with that person (`#reachAbout`); one that does not hold is
   * left out and counted (`reachAboutIgnored` of the answer, `aboutIgnored` of the log), and the entry stands.
   * A later `reach` in the same wake-up replaces the earlier one. Nothing is registered until the wake-up ends.
   * `activity`: what she wants to do on her own now, asked before the executor does it: `{action:'search',query,about?}`
   * or `{action:'read',url,about?}`. Answered `accepted` (a read also gets `activityId`) or `rejected:<reason>`: the
   * spend cap refused her work today (`budget`), a fuse was hit today (`fuse`), `about` is not a ref of this wake-up's
   * briefing (`about`), this wake-up has had its searches or its one read (`wake_limit`), today's reads are used up
   * (`daily_limit`), or the query does not pass the filter of her own items (wake.js `refusedSelfText`: it leaves her
   * space for a search provider, so it may carry nothing of a person). Authority cannot see where a link came from:
   * that a read only opens a link a search of this wake-up returned is the executor's rule (tools.js). An item named
   * by `about` is marked used and lives on from now. Of the query and the link nothing is kept but the link's host.
   * `activityResult`: `{id,title?,excerpt?}`, the executor's report that the read `id` of this wake-up was done. The
   * title (<=80) and an excerpt (<=300) are kept as machine-cut outside content, each dropped when a note
   * delimiter is in it; a `want` the read was about is done. `recorded`, or `rejected:unknown`. From then on the wake-up is
   * after a read: a mood or a note written in it is marked (`afterRead`; her diary is told so). */
  selfRecord(capabilityId, input) {
    closed(input, ['streamId', 'mood', 'note', 'reach', 'activity', 'activityResult', 'work', 'workspace', 'workspaceCleared', 'timer'], ['streamId']); identifier(input.streamId);
    if (input.timer !== undefined) {
      const timer = input.timer;
      closed(timer, ['ref', 'text', 'at', 'repeat', 'night', 'cancel'], []);
      if (timer.ref !== undefined && (typeof timer.ref !== 'string' || !/^t\d{1,2}$/.test(timer.ref))) fail('VALIDATION_ERROR', 'ref is a timer ref of the briefing');
      if (timer.text !== undefined && (typeof timer.text !== 'string' || timer.text.length > 2000)) fail('VALIDATION_ERROR', 'text is a bounded string');
      if (timer.at !== undefined && !Number.isFinite(parseAt(timer.at))) fail('VALIDATION_ERROR', 'at must be a Beijing time YYYY-MM-DDTHH:MM+08:00');
      if (timer.repeat !== undefined) enumeration(timer.repeat, TIMED.repeats);
      if (timer.night !== undefined) enumeration(timer.night, TIMED.nights);
      if (timer.cancel !== undefined && (timer.cancel !== true || timer.ref === undefined || Object.keys(timer).length !== 2)) fail('VALIDATION_ERROR', 'cancel is {ref,cancel:true}');
      if (timer.ref === undefined && (timer.text === undefined || timer.at === undefined)) fail('VALIDATION_ERROR', 'a new timer has text and at');
    }
    if (input.work !== undefined && input.work !== true) fail('VALIDATION_ERROR', 'work is true');
    if (input.workspace !== undefined && (input.workspace === null || typeof input.workspace !== 'object' || Array.isArray(input.workspace))) fail('VALIDATION_ERROR', 'workspace is a report');
    if (input.workspaceCleared !== undefined) {
      const cleared = input.workspaceCleared, count = value => Number.isSafeInteger(value) && value >= 0;
      closed(cleared, ['files', 'dirs', 'failed'], ['files', 'dirs']);
      if (!count(cleared.files) || !count(cleared.dirs) || cleared.failed !== undefined && (typeof cleared.failed !== 'string' || !/^[A-Z_]{1,64}$/.test(cleared.failed))) fail('VALIDATION_ERROR', 'workspaceCleared is {files,dirs,failed?}');
    }
    if (input.activity !== undefined) {
      closed(input.activity, ['action', 'query', 'url', 'about'], ['action']); enumeration(input.activity.action, ['search', 'read', 'videos', 'watch', 'make']);
      const { action, query, url, about } = input.activity;
      if (['videos', 'watch', 'make'].includes(action)) { if (query !== undefined || url !== undefined || action === 'videos' && about !== undefined) fail('VALIDATION_ERROR', 'activity is {action:videos}, {action:watch,about?} or {action:make,about?}'); }
      else if (action === 'search' ? typeof query !== 'string' || query.length > 512 || url !== undefined : typeof url !== 'string' || url.length > ACTIVITY.urlChars || !webHost(url) || query !== undefined) fail('VALIDATION_ERROR', 'activity is {action:search,query} or {action:read,url}');
      if (about !== undefined && (typeof about !== 'string' || !about || about.length > 8)) fail('VALIDATION_ERROR', 'about is a ref of the briefing');
    }
    if (input.activityResult !== undefined) {
      closed(input.activityResult, ['id', 'title', 'excerpt', 'outcome', 'code'], ['id']); identifier(input.activityResult.id);
      if (input.activityResult.outcome !== undefined) { enumeration(input.activityResult.outcome, ['watching', 'refused', 'made', 'unmade']); if (input.activityResult.outcome !== 'made' && (input.activityResult.title !== undefined || input.activityResult.excerpt !== undefined)) fail('VALIDATION_ERROR', 'outcome stands alone'); }
      if ((input.activityResult.outcome === 'unmade') !== (input.activityResult.code !== undefined) || input.activityResult.code !== undefined && !/^[a-z_]{1,32}$/.test(input.activityResult.code)) fail('VALIDATION_ERROR', 'code says why a piece was not made');
      if (['title', 'excerpt'].some(key => input.activityResult[key] !== undefined && (typeof input.activityResult[key] !== 'string' || input.activityResult[key].length > 4000))) fail('VALIDATION_ERROR', 'title and excerpt are bounded strings');
    }
    for (const key of ['mood', 'note']) if (input[key] !== undefined && typeof input[key] !== 'string') fail('VALIDATION_ERROR', `${key} must be a string`);
    if (input.reach !== undefined) {
      if (!Array.isArray(input.reach) || input.reach.length > REACH.perWake) fail('VALIDATION_ERROR', 'reach names at most one person');
      for (const item of input.reach) { closed(item, ['label', 'reason', 'about'], ['label', 'reason']); if (typeof item.label !== 'string' || item.label.length > 64 || typeof item.reason !== 'string' || item.reason.length > 2000 || item.about !== undefined && (typeof item.about !== 'string' || item.about.length > 64)) fail('VALIDATION_ERROR', 'reach entries are {label,reason,about?}'); }
    }
    if (capability(this.store, capabilityId).policy !== 'conversation.v1') fail('FORBIDDEN', 'Not a conversation channel', 403);
    return this.store.transaction(() => {
      const own = this.#initiative(), out = own.out, now = this.now();
      if (!out || out.capabilityId !== capabilityId || out.streamId !== input.streamId) fail('CONFLICT', 'No wake-up is out for this conversation', 409);
      if (this.worldStatus().paused) fail('CONFLICT', 'World is paused', 409);
      // In her work time only what she does on the web and the executor's report of her workspace; the report and the
      // asking for work time nowhere else.
      // A clear the operator asked for (workspaceClearRequest) is reported from the run that carried it, a wake-up or a
      // work time, with the report of what is left.
      if (out.kind === 'work' ? ['mood', 'note', 'reach', 'work', 'timer'].some(key => input[key] !== undefined) : input.workspace !== undefined && input.workspaceCleared === undefined) fail('CONFLICT', out.kind === 'work' ? 'Not in a wake-up' : 'Not in a work time', 409);
      if (out.kind === 'work' && ['videos', 'watch'].includes(input.activity?.action)) fail('CONFLICT', 'Not in a wake-up', 409);
      // The workshop is handed something, and what it made is taken in, from inside her work time only.
      if (out.kind !== 'work' && (input.activity?.action === 'make' || ['made', 'unmade'].includes(input.activityResult?.outcome))) fail('CONFLICT', 'Not in a work time', 409);
      const cardId = this.currentCardId(out.entityId), result = {};
      if (input.workspaceCleared !== undefined) {
        const { files, dirs, failed } = input.workspaceCleared;
        if (!out.workspaceClear || !own.workspaceClear) result.workspaceCleared = 'rejected:not_asked';
        else {
          // Reported once per run. Done: the request is gone and what was removed is kept (counts only). Failed: the
          // request stays for the next run, with why it failed this time.
          delete out.workspaceClear;
          if (failed) own.workspaceClear.failed = { code: failed, files, dirs, at: now };
          else { delete own.workspaceClear; own.workspaceCleared = { files, dirs, at: now }; }
          this.store.audit({ type: failed ? 'workspace.clear-failed' : 'workspace.cleared', files, dirs, ...(failed ? { code: failed } : {}), at: now });
          result.workspaceCleared = 'recorded';
        }
      }
      if (input.work) {
        // Asked again in the same wake-up: the same answer, counted once.
        const today = beijingDay(now), day = own.activityDay?.day === today ? own.activityDay : { day: today, count: 0 };
        const refused = out.work === 'accepted' ? null : workRefusal({ today, deferredDay: own.deferredDay, fuseDay: own.fuse?.day, done: day.count, perDay: ACTIVITY.perDay });
        if (!refused && out.work !== 'accepted') { day.count++; own.activityDay = day; }
        result.work = out.did.work = refused ? `rejected:${refused}` : 'accepted';
        if (!refused) out.work = 'accepted';
      }
      if (input.workspace !== undefined) {
        const kept = keptSummary(input.workspace, now);
        result.workspace = kept ? 'recorded' : 'rejected:invalid';
        if (kept) { own.workspace = kept; if (input.workspaceCleared === undefined) out.did.wrote = (out.did.wrote ?? 0) + 1; }
      }
      // A page read in this wake-up was put before her: whatever she writes from now on in it may carry outside
      // content. A report of a read in the same call counts as before what is written in it.
      // (A video that was not started put nothing before her.)
      if (input.activityResult !== undefined && input.activityResult.outcome !== 'refused') out.afterRead = true;
      // Each is kept as a row of its own (self-records.js), all of them: nothing old is dropped to make room.
      for (const [key, list, max] of [['mood', 'moods', WAKE.moodChars], ['note', 'notes', WAKE.noteChars]]) {
        if (input[key] === undefined) continue;
        const refused = refusedText(input[key], max);
        result[key] = out.did[key] = refused ? `rejected:${refused}` : 'accepted';
        if (!refused) this.#putRecord(out.entityId, list, { id: randomUUID(), text: input[key].trim(), at: now, wakeId: out.id, cardId, ...(Array.isArray(out.shownIds) ? { shownIds: out.shownIds } : {}), ...(out.afterRead ? { afterRead: true } : {}), ...(out.clean ? { clean: true } : {}) });
      }
      if (input.reach !== undefined) {
        const candidates = out.candidates ?? {}, seen = new Set(); let ignored = 0;
        out.reach = input.reach.map(({ label, reason, about }) => {
          // A label that is not a candidate is logged as given only when it has the shape of one.
          const person = /^p-[0-9a-f]{6}$/.test(label) ? label : null, personId = Object.hasOwn(candidates, label) ? candidates[label] : null;
          // Her own time: nobody at all, whatever the label (one she remembers from an earlier wake-up is a real one).
          if (out.ownTime) return { person, check: 'rejected:own_time' };
          if (!personId) return { person, check: 'rejected:not_candidate' };
          if (seen.has(label)) return { person, check: 'rejected:duplicate' };
          seen.add(label);
          const named = { person, ...(personId === OWNER ? { owner: true } : {}) }, refused = refusedText(reason, REACH.reasonChars);
          if (refused) return { ...named, check: `rejected:${refused}` };
          // Something she made (w1..): kept by its path, which holds nothing of anybody; read again when the turn goes out.
          const file = about !== undefined && Object.hasOwn(out.madeRefs ?? {}, about) ? out.madeRefs[about] : null;
          const id = about === undefined || file ? null : this.#reachAbout(out, personId, about);
          if (about !== undefined && !id && !file) ignored++;
          return { ...named, personId, check: 'accepted', reason: reason.trim(), ...(id ? { about: id } : {}), ...(file ? { file } : {}) };
        });
        if (ignored) { result.reachAboutIgnored = ignored; out.did.aboutIgnored = (out.did.aboutIgnored ?? 0) + ignored; }
        result.reach = out.reach.map(item => item.check); out.did.reach = out.reach.length;
      }
      if (input.activity !== undefined) {
        const { action, query, url, about } = input.activity, today = beijingDay(now), done = out.activity ||= { searches: 0, reads: 0 };
        const day = own.activityDay?.day === today ? own.activityDay : { day: today, count: 0 };
        // The item it is about: one of the refs this wake-up's briefing showed, and nothing else.
        const aboutId = about === undefined ? null : Object.hasOwn(out.itemRefs ?? {}, about) ? out.itemRefs[about] : undefined;
        const video = action === 'videos' || action === 'watch', videoDay = own.videoDay?.day === today ? own.videoDay : { day: today, count: 0 };
        const refused = own.deferredDay === today ? 'budget' : own.fuse?.day === today ? 'fuse' : aboutId === undefined ? 'about'
          : video ? (out.reason === 'watched' ? 'watched' : (done.videos ?? 0) >= ACTIVITY.videosPerWake ? 'wake_limit' : videoDay.count >= ACTIVITY.videosPerDay ? 'daily_limit' : null)
          : action === 'make' ? null : action === 'search' ? (done.searches >= ACTIVITY.searchesPerWake ? 'wake_limit' : refusedSelfText(query, ACTIVITY.queryChars, { ...this.selfTextGuard(out.entityId, now), clean: out.clean === true }))
            : done.reads >= ACTIVITY.readsPerWake ? 'wake_limit' : day.count >= ACTIVITY.perDay ? 'daily_limit' : null;
        result.activity = refused ? `rejected:${refused}` : 'accepted';
        if (video && refused === 'wake_limit') this.ceilingHit('wake.videos', { max: ACTIVITY.videosPerWake });
        if (video && refused === 'daily_limit') this.ceilingHit('wake.videos_day', { max: ACTIVITY.videosPerDay });
        if (refused) out.did.activityRefused = (out.did.activityRefused ?? 0) + 1;
        else {
          if (action === 'search') out.did.search = ++done.searches;
          // Looking at what there is: titles only, nothing is started and nothing is marked by it.
          else if (action === 'videos') out.did.videos = (out.did.videos ?? 0) + 1;
          else if (action === 'watch') {
            out.did.watch = done.videos = (done.videos ?? 0) + 1; videoDay.count++; own.videoDay = videoDay;
            // `started` until the job is taken in (`#takeOwn`), which may be hours later: it carries what this
            // wake-up's briefing showed itself, so that a forget reaches it and what comes of it.
            result.activityId = randomUUID();
            this.#putRecord(out.entityId, 'activities', { id: result.activityId, at: now, day: today, wakeId: out.id, cardId, kind: 'video', ...(aboutId ? { about: aboutId } : {}), host: null, title: '', excerpt: '', status: 'started', ...(Array.isArray(out.shownIds) ? { shownIds: out.shownIds } : {}) });
          }
          else if (action === 'make') {
            // Handed to the workshop (its own limits are the executor's to meet): `started` until a later work time takes in
            // what came of it. It carries what this briefing showed, like a video.
            out.did.make = (out.did.make ?? 0) + 1;
            result.activityId = randomUUID();
            this.#putRecord(out.entityId, 'activities', { id: result.activityId, at: now, day: today, wakeId: out.id, cardId, kind: 'workshop', ...(aboutId ? { about: aboutId } : {}), host: null, title: '', excerpt: '', status: 'started', ...(Array.isArray(out.shownIds) ? { shownIds: out.shownIds } : {}) });
          }
          else {
            out.did.read = ++done.reads; day.count++; own.activityDay = day;
            // Counted and listed from now on, whether or not the executor reports back: `started` until it does.
            result.activityId = randomUUID();
            this.#putRecord(out.entityId, 'activities', { id: result.activityId, at: now, day: today, wakeId: out.id, cardId, kind: 'web', ...(aboutId ? { about: aboutId } : {}), host: webHost(url), title: '', excerpt: '', status: 'started' });
          }
          if (aboutId) this.#useSelfItem(out.entityId, aboutId, now, false);
        }
      }
      if (input.timer !== undefined) {
        const answer = this.#setTimer(own, out, input.timer, now, cardId);
        result.timer = out.did.timer = answer.check;
        if (answer.nextAt !== undefined) result.timerNextAt = answer.nextAt;
      }
      if (input.activityResult !== undefined) {
        const { outcome } = input.activityResult, ended = ['made', 'unmade'].includes(outcome);
        // What the workshop ended was handed to it in an earlier work time.
        const found = this.#record('activity', input.activityResult.id), record = found && (ended ? found.record.kind === 'workshop' : found.record.wakeId === out.id) && found.record.status === 'started' ? found.record : null;
        // A video goes on in the background: this only says whether it was started (`outcome`); what comes of it is taken in later.
        const fits = record && (ended || (record.kind === 'web' ? outcome === undefined : outcome === 'refused' || outcome === 'watching' && record.kind === 'video'));
        result.activityResult = fits ? 'recorded' : 'rejected:unknown';
        if (fits && outcome === 'refused') {
          // Not started: as if it had not been asked for.
          this.#deleteRecords([record.id]);
          if (record.kind === 'workshop') { if (!--out.did.make) delete out.did.make; }
          else { if (own.videoDay?.day === record.day) own.videoDay.count--; out.activity.videos--; delete out.did.watch; }
          out.did.activityRefused = (out.did.activityRefused ?? 0) + 1;
        } else if (fits && outcome === 'unmade') this.#putRecord(found.entityId, 'activities', { ...record, status: 'failed', code: input.activityResult.code, doneAt: now });
        else if (fits && outcome !== 'watching') {
          record.title = keptOutside(input.activityResult.title, ACTIVITY.titleChars); record.excerpt = keptOutside(input.activityResult.excerpt, ACTIVITY.excerptChars);
          record.status = 'done'; record.doneAt = now;
          this.#putRecord(found.entityId, 'activities', record);
          if (record.about) this.#useSelfItem(out.entityId, record.about, now, true);
        }
      }
      this.#saveInitiative(own);
      return result;
    });
  }
  /** The item the `about` of a reach towards `personId` points to, or null: a line on that person's own card of this
   * wake-up, or one of the thoughts its briefing listed; and in either case only what that person's own conversation may
   * read (memory.js `readableBy`), so a want, a thought of mixed origin or one of somebody unrelated never holds. */
  #reachAbout(out, personId, about) {
    const of = refs => Object.hasOwn(refs ?? {}, about) ? refs[about] : null, card = of(out.cardRefs);
    const id = card ? card.personId === personId ? card.id : null : of(out.itemRefs);
    return id && this.readableBy(out.entityId, personId, id) ? id : null;
  }
  // ---- Her own timers (`own.timers`; intents.js TIMED): what she set for herself, in a wake-up, for a time of her own. ----
  // Stored in her own state (the metadata key 'initiative', beside her settings and schedule): nobody's, in no memory
  // and no retrieval, never read in anybody's conversation. Each `{id,text,timedAt,repeat,night?,nextAt,at,wakeId,cardId,
  // shownIds}`; one that will not come again is removed. When its time comes it is a private wake-up of its own (reason
  // `timer`), with the text before her; what she does then is hers. A forget of anything the wake-up she set it in had
  // shown her removes it (`forgetInitiative`), as it does her moods and notes.
  /** `selfRecord` `timer`: set one (`text`, `at`, `repeat?`, `night?`), change one by the ref this wake-up showed it under
   * (any of those), or cancel one (`{ref,cancel:true}`). `{check}` (`accepted` or `rejected:<reason>`) and, when it was
   * set, `nextAt`. Reasons: `ref` (no such ref in this wake-up), the checks of a note on its text (wake.js refusedText),
   * `at_passed`, `night` (its time is in her night and she gave no `night`), `limit` (TIMED.selfMax). */
  #setTimer(own, out, input, now, cardId) {
    const timers = own.timers ||= [], id = input.ref === undefined ? null : out.timerRefs?.[input.ref], found = id ? timers.find(timer => timer.id === id) : null;
    if (input.ref !== undefined && !found) return { check: 'rejected:ref' };
    if (input.cancel) { own.timers = timers.filter(timer => timer !== found); return { check: 'accepted' }; }
    const text = input.text ?? found.text, at = parseAt(input.at ?? found.timedAt), repeat = input.repeat ?? found?.repeat ?? 'once', night = input.night ?? (input.at === undefined ? found?.night : undefined);
    const refused = refusedText(text, TIMED.selfChars) ?? (!(at > now) ? 'at_passed' : night === undefined && this.timedInNight(at, repeat) ? 'night' : !found && timers.length >= TIMED.selfMax ? 'limit' : null);
    if (refused) return { check: `rejected:${refused}` };
    const timer = { id: found?.id ?? randomUUID(), text: text.trim(), timedAt: atText(at), repeat, ...(night ? { night } : {}), nextAt: at, at: now, wakeId: out.id, cardId, ...(Array.isArray(out.shownIds) ? { shownIds: out.shownIds } : {}), ...(out.clean ? { clean: true } : {}) };
    own.timers = found ? timers.map(item => item === found ? timer : item) : [...timers, timer];
    return { check: 'accepted', nextAt: at };
  }
  /** Her timers as a briefing lists them (the soonest first, at most TIMED_LISTED), each under a short ref of this run.
   * `clean`: only those set in clean time (the text of another may rest on somebody's card). */
  #listedTimers(own, clean = false) {
    return [...(own.timers ?? [])].filter(timer => Number.isSafeInteger(timer.nextAt) && (!clean || timer.clean === true)).sort((a, b) => a.nextAt - b.nextAt).slice(0, TIMED_LISTED).map((timer, index) => ({ ref: 't' + (index + 1), id: timer.id, text: timer.text, at: timer.nextAt, repeat: timer.repeat, night: timer.night ?? null }));
  }
  /** The soonest of her timers whose time has come and that is not later than TIMED.lateMs (one that is is moved on, or
   * removed, and counted in the log as `timer_late`): `{timer, fireAt}`, or null. */
  #dueTimer(own, log, now) {
    for (const timer of [...(own.timers ?? [])].sort((a, b) => a.nextAt - b.nextAt)) {
      if (!Number.isSafeInteger(timer.nextAt) || timer.nextAt > now) continue;
      const fireAt = dueOccurrence(parseAt(timer.timedAt), timer.repeat, timer.nextAt, now);
      if (now - fireAt <= TIMED.lateMs) return { timer, fireAt };
      this.#skip(log, 'timer_late', now); this.#timerMoved(own, timer, now);
    }
    return null;
  }
  /** One of her timers went off (or was missed): the next time of one that repeats, none for a 'once' one (removed). */
  #timerMoved(own, timer, now) {
    const next = timer.repeat === 'once' ? null : nextOccurrence(parseAt(timer.timedAt), timer.repeat, now);
    own.timers = next === null ? (own.timers ?? []).filter(item => item.id !== timer.id) : (own.timers ?? []).map(item => item.id === timer.id ? { ...item, nextAt: next } : item);
  }
  /** Operator only: removes one of her timers (`{id}`, as the page lists it). */
  deleteSelfTimer(input) {
    closed(input, ['id']); identifier(input.id);
    return this.store.transaction(() => {
      const own = this.#initiative();
      if (!(own.timers ?? []).some(timer => timer.id === input.id)) fail('CONFLICT', 'Timer not found', 409);
      own.timers = own.timers.filter(timer => timer.id !== input.id);
      this.#saveInitiative(own);
      const revision = this.store.nextRevision();
      this.store.audit({ type: 'initiative.timer-deleted', id: input.id, revision, at: this.now() });
      return { id: input.id, deleted: true, revision };
    });
  }
  /** What people wrote lately (their own lines, not forgotten) and the names known: no query she sends out on her own may
   * repeat them (wake.js `refusedSelfText`). Not a route. */
  selfTextGuard(entityId, now) {
    const words = this.store.db.prepare(`SELECT json_extract(o.body,'$.text') AS text FROM observations o JOIN streams s ON s.capability_id=o.capability_id AND s.stream_id=o.stream_id
      WHERE s.entity_id=? AND o.forgotten=0 AND json_extract(o.body,'$.role')='user' AND json_extract(o.body,'$.at')>=? ORDER BY o.rowid DESC LIMIT ?`).all(entityId, now - REFLECTION.wordsDays * DAY, REFLECTION.wordsRows).map(row => row.text).filter(text => typeof text === 'string');
    const cards = this.store.groups ? this.store.db.prepare('SELECT DISTINCT name FROM group_members').all().map(row => row.name) : [];
    const facts = this.store.db.prepare("SELECT json_extract(body,'$.key') AS key,json_extract(body,'$.value') AS value FROM memory_items WHERE entity_id=? AND collection='facts' AND status='active'").all(entityId)
      .filter(row => typeof row.key === 'string' && /名|称呼|昵称|name/i.test(row.key)).map(row => row.value);
    return { words, names: [...cards, ...facts].filter(name => typeof name === 'string' && name !== '（群友）') };
  }
  /** One of her own items (self-items.js) was what an activity of a wake-up was about: a `wonder` or an open
   * `want` is marked used, which keeps it fresh (self-items.js freshAt); with `done`, a `want` is settled (what she wanted to do, she did). */
  #useSelfItem(entityId, id, now, done) {
    const row = this.store.db.prepare("SELECT body FROM memory_items WHERE id=? AND entity_id=? AND person_id=? AND collection='notes' AND kind IN ('wonder','want') AND status='active'").get(id, entityId, SELF_PERSON);
    const body = row ? JSON.parse(row.body) : null;
    if (!body || !['active', 'open'].includes(selfItemState(body))) return;
    const next = done && body.kind === 'want' ? { ...body, lastUsedAt: now, state: 'done', settledAt: now } : { ...body, lastUsedAt: now };
    this.store.db.prepare('UPDATE memory_items SET body=?,revision=? WHERE id=?').run(JSON.stringify(next), this.store.nextRevision(), id);
  }
  /** For a forget (memory.js `forgetPreview`; not a route). `ids`: the memory items and diaries that are being
   * removed. A wake-up whose briefing showed one of them (`shownIds`) is affected, and what she made in it was made
   * after reading that: its moods and notes go, her accepted reasons of it are blanked in the wake log, and a request
   * from it that still waits is closed (`dropped:forgotten`). A mood or a note carries its wake-up's `shownIds`
   * itself, so this holds after the log entry has been dropped. One hop: nothing here is followed further (memory.js
   * removes her own items made from the moods and notes named here).
   * Returns `{wakeIds,moodIds,noteIds,reasons,requestIds}` and changes nothing. A wake-up, mood or note of a release
   * before `shownIds` is never affected; `selfRecords()` is what the owner is given a hint from.
   * What she read on her own goes the same way (`activityIds`, present only when there are any): a read made in an
   * affected wake-up, and a read that was about one of her items now being removed. Left behind, its excerpt would be
   * material of the next reflection and bring the forgotten topic back as a view. */
  forgetInitiative(ids) {
    const own = this.#initiative(), log = this.#wakeLog();
    const hit = list => Array.isArray(list) && list.some(id => ids.has(id));
    const affected = new Set([...log.filter(entry => (entry.type === 'wake' || entry.type === 'work') && hit(entry.shownIds)).map(entry => entry.id), ...(own.out && hit(own.out.shownIds) ? [own.out.id] : [])]);
    const removed = kind => this.selfRecordList(kind).reverse().filter(item => affected.has(item.wakeId) || hit(item.shownIds)).map(recordId);
    const activityIds = this.selfRecordList('activity').reverse().filter(item => affected.has(item.wakeId) || ids.has(item.about) || hit(item.shownIds)).map(item => item.id);
    // Her timers set in an affected wake-up go the same way (`timerIds`, present only when there are any).
    const timerIds = (own.timers ?? []).filter(timer => affected.has(timer.wakeId) || hit(timer.shownIds)).map(timer => timer.id);
    return { wakeIds: [...affected], moodIds: removed('mood'), noteIds: removed('essay'), ...(activityIds.length ? { activityIds } : {}), ...(timerIds.length ? { timerIds } : {}), ...this.#blankReasons(own, log, this.#state(), affected, false) };
  }
  /** The same, done: what `forgetInitiative` named is removed, inside the forget's transaction (memory.js `forgetApply`). */
  forgetInitiativeApply(found) {
    const own = this.#initiative(), log = this.#wakeLog(), state = this.#state();
    this.#blankReasons(own, log, state, new Set(found.wakeIds), true);
    this.#deleteRecords([...found.moodIds, ...found.noteIds, ...(found.activityIds ?? [])]);
    if (own.watched) own.watched = own.watched.filter(item => !found.activityIds?.includes(item.activityId));
    if (found.timerIds?.length) own.timers = (own.timers ?? []).filter(timer => !found.timerIds.includes(timer.id));
    // Her conversation is retired by every forget, and with it the content service's jobs in it: what is still being watched ends here. What the workshop is still making is kept no record of either.
    for (const row of this.store.db.prepare("SELECT entity_id AS entityId,body FROM memory_items WHERE person_id=? AND collection='notes' AND kind='activity' AND json_extract(body,'$.activity') IN ('video','workshop') AND json_extract(body,'$.status')='started'").all(SELF_PERSON)) {
      this.#putRecord(row.entityId, 'activities', { ...recordOf(JSON.parse(row.body)), status: 'failed', code: 'interrupted' });
    }
    this.#saveInitiative(own); this.#saveWakeLog(log); this.#save(state);
  }
  /** Her reasons for reaching out, of the `affected` wake-ups: `{reasons,requestIds}`, how many there are and which
   * requests still wait. With `apply` they are blanked (the caller saves) and those requests are closed. */
  #blankReasons(own, log, state, affected, apply) {
    const result = { reasons: 0, requestIds: [] }, now = this.now(), known = new Set(log.filter(entry => entry.type === 'wake').map(entry => entry.id));
    for (const entry of log) if (entry.type === 'wake' && affected.has(entry.id)) for (const item of entry.reach ?? []) {
      if (typeof item.reason !== 'string') continue;
      result.reasons++;
      if (apply) { item.reason = null; item.reasonErased = true; }
    }
    if (own.out && affected.has(own.out.id) && Array.isArray(own.out.reach)) {
      result.reasons += own.out.reach.filter(item => typeof item.reason === 'string').length;
      // Nobody is reached out to from it: each entry is kept as refused, without its reason and its person.
      if (apply) own.out.reach = own.out.reach.map(({ person, owner }) => ({ person, ...(owner ? { owner } : {}), check: 'rejected:forgotten' }));
    }
    for (const item of state.items) {
      if (item.source !== 'reach') continue;
      const waiting = item.status === 'waiting' && affected.has(item.wakeId);
      if (waiting) result.requestIds.push(item.id);
      if (!apply) continue;
      if (waiting) {
        this.#close(item, 'dropped:forgotten', now);
        const shown = log.find(entry => entry.type === 'wake' && entry.id === item.wakeId)?.reach?.find(entry => entry.initiationId === item.id);
        if (shown) shown.outcome = item.outcome;
      }
      // The reason a request of an earlier release carries: of an affected wake-up, and of a closed request whose wake-up is no longer in
      // the log (what it was shown cannot be told any more; nothing reads the reason of a closed request).
      if (typeof item.reason === 'string' && (affected.has(item.wakeId) || item.status === 'closed' && !known.has(item.wakeId))) { delete item.reason; item.reasonErased = true; }
    }
    return result;
  }
  /** Read-only, for the operator's page (reflection.js `reflectionView`; not a route): what she did on her own,
   * newest first, a page at a time (`limit`, default SELF_PAGE.activities; `before`, a time: older than that): when,
   * of which kind, the host, what was kept of it and how it stands (`started`: the executor never reported back;
   * `done`). `{items, more}`. Never a full link, a query or what it was about. */
  selfActivities({ limit = SELF_PAGE.activities, before } = {}) {
    const rows = this.selfRecordList('activity', { before, limit: limit + 1 });
    return { items: rows.slice(0, limit).map(item => ({ id: item.id, at: item.at, kind: item.kind, host: item.host ?? null, title: item.title ?? '', excerpt: item.excerpt ?? '', status: item.status, ...(item.code ? { code: item.code } : {}), cardId: item.cardId ?? DEFAULT_CARD_ID })), more: rows.length > limit };
  }
  /** Her moods and notes as they stand: `[{kind:'mood'|'note',id,text}]`. For a forget's hint to the owner (which of
   * them may still speak of what is forgotten); not a route. */
  selfRecords() {
    return Object.entries(RECORD_KINDS).flatMap(([kind, rowKind]) => this.selfRecordList(rowKind).reverse().map(item => ({ kind, id: recordId(item), text: String(item.text ?? '') })));
  }
  /** Operator only: removes one page she read or video she watched on her own (`{kind:'activity',id}`, the ID as
   * `/self/reflection` lists it). Not a forget: no pause, no conversation is retired, and whatever it was written after
   * stays. Her own items made from it (self-items.js `derivedFrom.initiative`) are removed with it, and what was made
   * from those. A mood or a note (`{kind:'mood'|'note'}`) is not removed here: it may be what a diary
   * were written from, so it goes by a forget (`forgetPreview` with its ID), which takes all of that along; refused
   * with 409 (`reason: 'use_forget'`). */
  deleteSelfRecord(input) {
    closed(input, ['kind', 'id']); enumeration(input.kind, DELETABLE_KINDS); identifier(input.id);
    if (input.kind !== 'activity') throw Object.assign(new AuthorityError('CONFLICT', 'A mood or a note is removed by a forget', 409), { reason: 'use_forget' });
    return this.store.transaction(() => {
      const own = this.#initiative();
      // Already gone: the page is out of date.
      if (!this.#record('activity', input.id)) fail('CONFLICT', 'Record not found', 409);
      this.#deleteRecords([input.id]);
      if (own.watched) own.watched = own.watched.filter(item => item.activityId !== input.id);
      this.#saveInitiative(own);
      const selfItemIds = this.removeSelfItemsFrom(input.id), revision = this.store.nextRevision();
      this.store.audit({ type: 'initiative.record-deleted', kind: input.kind, id: input.id, selfItemIds, revision, at: this.now() });
      return { kind: input.kind, id: input.id, deleted: true, selfItemIds, revision };
    });
  }
  /** Operator only: wake her now. Every rule still applies when the bridge next asks (the switch, a pause, the spend
   * cap, a fuse hit today, a busy bridge); `blocked` is what would stop it as things stand. The
   * request names nothing and nobody. */
  initiativeWake(input = {}) {
    closed(input, [], []);
    return this.store.transaction(() => {
      const own = this.#initiative(), now = this.now();
      own.manualAt = now;
      this.#saveInitiative(own);
      return { scheduledAt: now, blocked: !this.#wakeSettings(own).enabled ? 'off' : this.#wakeBlocked(own, this.worldStatus(), now, this.#asleepStored(own, now)) };
    });
  }
  /** Operator only: clear her workspace (work.js). Only asked for here (`workspaceClear.requestedAt`; asked again, the
   * same request): the next wake-up or work time handed out carries `workspaceClear`, the executor empties the
   * workspace before that run and reports what it removed (selfRecord `workspaceCleared`), and only then is the request
   * gone. Refused (`workspace_unavailable`) while no executor has ever reported a workspace: Authority cannot see the
   * executor's operator/workspace.json, and that report is its only sign that one is there. */
  workspaceClearRequest(input = {}) {
    closed(input, [], []);
    return this.store.transaction(() => {
      const own = this.#initiative(), now = this.now();
      if (!own.workspace) throw Object.assign(new AuthorityError('CONFLICT', 'No workspace has been reported', 409), { reason: 'workspace_unavailable' });
      if (!own.workspaceClear) {
        own.workspaceClear = { requestedAt: now };
        this.#saveInitiative(own);
        this.store.audit({ type: 'workspace.clear-requested', at: now });
      }
      return { requestedAt: own.workspaceClear.requestedAt };
    });
  }
  /** What the operator sees of the two switches and of each person (opaque labels, times and counts; no text). */
  #reachView(own, now) {
    const settings = this.#reachSettings(own), entityId = this.#recentStream(OWNER)?.entityId, open = entityId ? this.openIntentCounts({ entityId }) : {};
    return {
      enabled: settings.enabled, recentMinutes: settings.recentMs / MINUTE, fuses: settings.fuses, perWake: REACH.perWake,
      people: (entityId ? this.#people(entityId) : []).map(personId => {
        const stats = this.#personStats(own, entityId, personId, now);
        return { person: opaquePerson(personId), owner: personId === OWNER, enabled: this.#switchOn(own, personId), lastAt: stats.lastAt, reachedAt: stats.reachedAt, unanswered: stats.unanswered, reached7: stats.reached7, openIntents: open[personId] ?? 0 };
      }).sort((a, b) => b.owner - a.owner || (a.person < b.person ? -1 : 1)),
    };
  }
  /** The timed intents of each person (opaque labels), open ones and those settled within the last TIMED_VIEW_DAYS, the
   * soonest first, and her own timers. `{people:[{person,owner,items:[{id,entityId,at,repeat,night,nextAt,state,quiet?,toldAt?}]}],self:[...]}`
   * (`toldAt`, of a `quiet` one: when the person last heard of it, null when never). */
  #timedView(own, now) {
    const people = new Map();
    for (const row of this.store.db.prepare(`SELECT m.id,m.entity_id AS entityId,m.person_id AS personId,m.body FROM memory_items m WHERE m.collection='notes' AND m.kind='intent' AND m.status='active' AND m.person_id IS NOT NULL AND ${TIMED_SQL} ORDER BY m.rowid`).all()) {
      const body = JSON.parse(row.body), state = intentState(body, now);
      if (state !== 'open' && !(state === 'done' && body.settledAt >= now - TIMED_VIEW_DAYS * DAY)) continue;
      if (!people.has(row.personId)) people.set(row.personId, []);
      people.get(row.personId).push({ id: row.id, entityId: row.entityId, at: body.timedAt, repeat: body.repeat ?? 'once', night: body.night ?? null, nextAt: state === 'open' ? body.nextAt ?? null : null, state, ...(body.quiet ? { quiet: true, toldAt: body.toldAt ?? null } : {}) });
    }
    const soonest = (a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity);
    return {
      people: [...people].map(([personId, items]) => ({ person: opaquePerson(personId), owner: personId === OWNER, items: items.sort(soonest) })).sort((a, b) => b.owner - a.owner || (a.person < b.person ? -1 : 1)),
      self: (own.timers ?? []).map(timer => ({ id: timer.id, at: timer.timedAt, repeat: timer.repeat, night: timer.night ?? null, nextAt: timer.nextAt ?? null, state: 'open' })).sort(soonest),
    };
  }
  /** Operator only, read-only: the switches, the times of day and the schedule, each person's switch and soft facts,
   * her moods and notes (her own words, newest first), and the wake log, newest first: when and why she woke, how
   * many cards she was given, what she did, whom she named, what the checks said and what became of each request;
   * and each person's inbox, with the rule each entry waits on. Opaque labels only; no message text, no intent text,
   * no account. */
  initiativeView(jobs = [], { limit = SELF_PAGE.records, logLimit = SELF_PAGE.log, before } = {}) {
    this.store.check();
    const own = this.#initiative(), log = this.#wakeLog(), now = this.now(), settings = this.#wakeSettings(own);
    // Her moods and notes, and the wake log, a page at a time, newest first (`before`: older than that time);
    // `more` says which of them go on.
    const page = kind => this.selfRecordList(kind, { before, limit: limit + 1 }).map(item => ({ id: recordId(item), text: item.text, at: item.at, wakeId: item.wakeId, cardId: item.cardId ?? DEFAULT_CARD_ID }));
    const moods = page('mood'), notes = page('essay'), entries = [...log].sort((a, b) => b.at - a.at).filter(entry => before === undefined || entry.at < before);
    return {
      // Besides the settings, fixed values shown read-only: the most times a day, and the fault guard on what she reads
      // on her own a day.
      wake: { enabled: settings.enabled, count: settings.count, ownCount: settings.ownCount, from: clock(settings.from), to: clock(settings.to), maxCount: WAKE.maxCount, activityPerDay: ACTIVITY.perDay, videosPerDay: ACTIVITY.videosPerDay },
      // Her night: the two centres, and the night as stored (nothing is drawn or settled here), the next or the
      // current one, and whether she is asleep now.
      sleep: { ...this.#sleepClock(own), ...this.#sleepView(own, now) },
      reach: this.#reachView(own, now), fuse: own.fuse?.day === beijingDay(now) ? { name: own.fuse.name, at: own.fuse.at } : null,
      nextAt: settings.enabled && Number.isSafeInteger(own.nextAt) && Number.isSafeInteger(own.slotAt) ? own.nextAt : null, lastWakeAt: own.lastWakeAt ?? null, out: own.out ? { id: own.out.id, issuedAt: own.out.issuedAt, ...(own.out.kind === 'work' ? { kind: 'work' } : {}) } : null,
      wokeToday: this.#wokeToday(log, now), moods: moods.slice(0, limit), notes: notes.slice(0, limit),
      // Each person's inbox (`jobs`: the content service's untold list, when the operator route could ask for it).
      inbox: this.#inbox(this.#state(), jobs, this.worldStatus(), now), rules: INBOX_RULES,
      // Her workspace as the executor last reported it (work.js; sizes, names and times only), and whether a work time
      // she asked for waits to be handed out.
      workspace: own.workspace ?? null, workPending: !!own.workNext,
      // Timed: each person's timed intents and her own timers: times, how each repeats, the next time and how it stands;
      // no text, no account (intents.js TIMED).
      timed: this.#timedView(own, now),
      // The operator's clear (workspaceClearRequest): asked for and not done yet (with why the last try failed), and
      // the last one done (counts and time).
      workspaceClear: own.workspaceClear ?? null, workspaceCleared: own.workspaceCleared ?? null,
      log: entries.slice(0, logLimit),
      more: { moods: moods.length > limit, notes: notes.length > limit, log: entries.length > logLimit },
    };
  }
}
