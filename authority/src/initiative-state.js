// What stands behind every turn she starts (map: initiations.js): the two stores under the metadata keys 'initiations'
// (requests) and 'initiative' (settings, her night, her timers, the wake-up that is out; its log 'initiative.log'), the rows of
// what she wrote (self-records.js), the settings with their defaults, whether a person may be reached now, and the one fuse.
import { randomUUID } from 'node:crypto';
import { DEFAULT_CARD_ID } from './cards.js';
import { recordBody, recordOf, writeRecord } from './self-records.js';
import { REACH, SELF_PERSON, SLEEP, WAKE, beijingDay, beijingMidnight, defaultOwnCount, nightMinutes } from './wake.js';
import { OpenDiaryDomain } from './open-diary.js';

const MINUTE = 60000, DAY = 24 * 3600000;
/** The most the operator may set a high fuse to. */
export const FUSE_MAX = 1000;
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
export const validJob = job => job !== null && typeof job === 'object' && typeof job.id === 'string' && /^job:[a-f0-9-]{36}$/.test(job.id) && Number.isSafeInteger(job.endedAt) && Number.isSafeInteger(job.expiresAt) && job.scope !== null && typeof job.scope === 'object';
export const DROPPED = /^dropped:[a-z_]{1,32}$/;
export const OWNER = 'person:owner';
/** The ID of a mood or a note. One written by a release before they had IDs is named by its wake-up and its time. */
export const recordId = item => item.id ?? `${item.wakeId}:${item.at}`;
export const clock = minute => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
export const validMinute = value => Number.isInteger(value) && value >= 0 && value < 1440;
export const validNight = (sleepAt, wakeAt) => validMinute(sleepAt) && validMinute(wakeAt) && nightMinutes(sleepAt, wakeAt) >= SLEEP.minMinutes && nightMinutes(sleepAt, wakeAt) <= SLEEP.maxMinutes;

export class InitiativeStateDomain extends OpenDiaryDomain {
  _state() {
    const row = this.store.db.prepare("SELECT value FROM metadata WHERE key='initiations'").get();
    return row ? JSON.parse(row.value) : { items: [] };
  }

  _save(state) {
    // A settled completion stays as long as its job may still be listed: that record is what forbids a second telling.
    const now = this.now(), closedItems = state.items.filter(item => item.status === 'closed' && !(item.jobRef && item.keepUntil > now));
    const dropped = new Set(closedItems.slice(0, Math.max(0, closedItems.length - INITIATION.kept)));
    state.items = state.items.filter(item => !dropped.has(item));
    this.store.db.prepare("INSERT INTO metadata(key,value) VALUES('initiations',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(state));
  }

  // A closed morning request keeps no summary text (only its counts).
  _close(item, outcome, now) { item.status = 'closed'; item.outcome = outcome; item.endedAt = now; if (item.summary) delete item.summary.text; }

  /** The private conversation a person is to be reached in: the one, on any conversation channel where an account
   * of theirs is still bound, in which they last spoke (by Authority's own order of arrival); if they never spoke,
   * the one bound last. Null when there is none. */
  _recentStream(personId) {
    return this.store.db.prepare(`SELECT s.capability_id AS capabilityId,s.stream_id AS streamId,s.entity_id AS entityId,
      (SELECT MAX(o.rowid) FROM observations o WHERE o.capability_id=s.capability_id AND o.stream_id=s.stream_id AND json_extract(o.body,'$.role')='user') AS spoke
      FROM streams s JOIN capabilities c ON c.id=s.capability_id AND c.policy='conversation.v1'
      WHERE s.person_id=? AND s.audience='private' AND EXISTS (SELECT 1 FROM actors a WHERE a.capability_id=s.capability_id AND a.person_id=s.person_id)
      ORDER BY spoke IS NULL,spoke DESC,s.rowid DESC LIMIT 1`).get(personId) ?? null;
  }

  /** The person a conversation is bound to now, or null. */
  _streamPerson(capabilityId, streamId) { return this.store.db.prepare('SELECT person_id AS personId FROM streams WHERE capability_id=? AND stream_id=?').get(capabilityId, streamId)?.personId ?? null; }
  _streamEntity(item) { return this.store.db.prepare('SELECT entity_id AS entityId FROM streams WHERE capability_id=? AND stream_id=?').get(item.capabilityId, item.streamId)?.entityId ?? null; }

  _initiative() {
    const row = this.store.db.prepare("SELECT value FROM metadata WHERE key='initiative'").get();
    return row ? JSON.parse(row.value) : {};
  }

  /** Never with the lists her records were kept in before they were rows (self-records.js): a forget would not reach them. */
  _saveInitiative({ moods: _moods, notes: _notes, activities: _activities, ...own }) { this.store.db.prepare("INSERT INTO metadata(key,value) VALUES('initiative',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(own)); }

  // Her own records (self-records.js): memory_items rows, all kept, read back by time.
  /** Her records of one kind ('mood', 'essay' or 'activity'), newest first, each as the metadata list held it (an
   * activity's `kind` is 'web', 'video' or 'workshop'). Optional: `entityId`; `cardId` (one written without a card is the default
   * card's); `since` (at or after) and `before` (earlier than), times; `done`, an activity read or watched to the end of
   * which anything was kept; `clean`, only those written in her own time (one of a release before the mark is not); `limit`.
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
  _record(kind, id) {
    const row = this.store.db.prepare("SELECT entity_id AS entityId,body FROM memory_items WHERE id=? AND person_id=? AND collection='notes' AND kind=?").get(id, SELF_PERSON, kind);
    return row ? { entityId: row.entityId, record: recordOf(JSON.parse(row.body)) } : null;
  }

  /** Writes one record of a metadata list (`moods`, `notes`, `activities`) as its row, new or changed. */
  _putRecord(entityId, list, item) { writeRecord(this.store.db, entityId, recordBody(list, item), this.worldStatus().worldNow); }

  /** Removes records of hers by ID (their tokens go with them). */
  _deleteRecords(ids) { for (const id of ids) this.store.db.prepare("DELETE FROM memory_items WHERE id=? AND person_id=? AND collection='notes' AND kind IN ('mood','essay','activity')").run(id, SELF_PERSON); }

  _wakeLog() {
    const row = this.store.db.prepare("SELECT value FROM metadata WHERE key='initiative.log'").get();
    return row ? JSON.parse(row.value) : [];
  }

  /** The wake log keeps WAKE.logDays of entries (by their time). */
  _saveWakeLog(log) {
    const from = this.now() - WAKE.logDays * DAY;
    this.store.db.prepare("INSERT INTO metadata(key,value) VALUES('initiative.log',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(log.filter(entry => !(Number.isFinite(entry?.at) && entry.at < from))));
  }

  /** The switch, how many times a day and the window they are drawn in (minutes of the Beijing day). What an earlier
   * release stored (`perDay`; `minutes`, fixed times of day) is ignored: without a valid count and window the defaults
   * apply. `ownCount`: how many of the times are her own time, the operator's number or two thirds. */
  _wakeSettings(own) {
    const { count, from, to, ownCount } = own.wake ?? {}, valid = Number.isInteger(count) && count >= 1 && count <= WAKE.maxCount && validMinute(from) && validMinute(to) && to - from >= count;
    const day = valid ? { count, from, to } : { count: WAKE.count, from: WAKE.from, to: WAKE.to };
    return { enabled: own.wake?.enabled === true, ...day, ownCount: Number.isInteger(ownCount) && ownCount >= 0 ? Math.min(ownCount, day.count) : defaultOwnCount(day.count) };
  }

  /** Reaching out: the switch (off until the operator turns it on), how recent a chat keeps a person out, the fuse.
   * Of the stored fuses only the ones wake.js knows are read: an earlier release's other three are ignored. */
  _reachSettings(own) {
    const stored = own.reach ?? {}, valid = value => Number.isInteger(value) && value >= 1 && value <= FUSE_MAX;
    return {
      enabled: stored.enabled === true, recentMs: Number.isInteger(stored.recentMinutes) && stored.recentMinutes >= 0 && stored.recentMinutes <= 1440 ? stored.recentMinutes * MINUTE : REACH.recentMs,
      fuses: Object.fromEntries(Object.entries(REACH.fuses).map(([name, limit]) => [name, valid(stored.fuses?.[name]) ? stored.fuses[name] : limit])),
    };
  }

  /** One person's switch: on until the operator turns it off (a switch stored off stays off). It holds back her reaching
   * out only: a timed turn the person asked for is not hers to start, and no switch holds it. */
  _switchOn(own, personId) { const set = own.reach?.people?.[personId]?.enabled; return typeof set === 'boolean' ? set : true; }

  /** Everyone with an account and a private conversation on a conversation channel (her own conversation is nobody's). */
  _people(entityId) {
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
  _personStats(own, entityId, personId, now) {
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
  _reachRefusal(own, entityId, personId, now) {
    const today = beijingDay(now);
    return !this._reachSettings(own).enabled ? 'reach_off' : !this._switchOn(own, personId) ? 'switch' : own.fuse?.day === today ? 'fuse' : own.deferredDay === today ? 'budget'
      : this.#boundary(entityId, personId, now) ? 'boundary' : !this._recentStream(personId) ? 'target' : null;
  }

  /** Whether one more reach-out would hit the high fuse (reach-outs a Beijing day, to anybody): 'per_day', or
   * null. Counted from the lasting record of what went out (or may have) plus the requests still open. */
  _fuse(own, items, now) {
    const day = beijingMidnight(now);
    const sent = [...Object.values(own.reach?.people ?? {}).flatMap(record => record.ats ?? []),
      ...items.filter(item => item.source === 'reach' && item.status !== 'closed').map(item => item.createdAt)];
    return sent.filter(at => at >= day).length >= this._reachSettings(own).fuses.per_day ? 'per_day' : null;
  }

  /** A high fuse was hit: a fault, not a limit. It is counted in the day's log, and the first one of a Beijing day
   * stops everything she starts for the rest of that day and tells the owner once: a fixed notice, registered here
   * and sent by the bridge without any model. */
  _tripFuse(own, log, items, name, now, world) {
    const day = beijingDay(now);
    this._skip(log, `fuse:${name}`, now);
    if (own.fuse?.day === day) return;
    own.fuse = { day, name, at: now };
    this.#ownerNotice(items, 'fuse', 'fuse', now, world);
  }

  /** A fixed notice to the owner, waiting for the bridge of the private conversation the owner last spoke in; none
   * when the owner has none. It goes out once or not at all, like every request here. A fuse notice is void after
   * REACH.ttlMs; a spend-limit one (`source: 'limit'`) waits for a bridge to ask until its Beijing day ends. */
  #ownerNotice(items, notice, source, now, world) {
    const target = this._recentStream(OWNER);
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
    const state = this._state(), now = this.now(), day = beijingDay(now);
    if (state.limitNotices?.[notice] === day) return false;
    state.limitNotices = { ...state.limitNotices, [notice]: day };
    this.#ownerNotice(state.items, notice, 'limit', now, this.worldStatus());
    this._save(state);
    return true;
  }
}
