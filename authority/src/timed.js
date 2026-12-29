// What comes at a time that was set (map: initiations.js): the timed intents of a person, and her own timers.
// `timed` (`source: 'promise'`): a timed intent of a person (intents.js TIMED) whose time has come: a turn in the private
// conversation that person last spoke in, its event block saying what she promised to do at this time. Registered when
// a bridge asks (`_timedDue`; one request per occurrence, its ID derived from the intent and the time, and the intent's
// next time moved on in the same transaction, so a restart never makes a second one). It is what the person asked for,
// not her reaching out: no switch, no boundary, no fuse of hers and the person speaking first hold it back; it waits
// for a turn of the person instead (the bridge). Not held back by her night either (`night: 'rise'` is what makes a
// time in her night possible; with `stay` she stays up until it went out). Handed out within TIMED.onTimeMs of its time
// it is on time (`mustSpeak`): if she declines, the model fails or the spend cap stops her, the bridge sends a fixed
// line holding the task's text (outcome `reminded`), which is no
// speech of hers. Later than that (a bridge was down) she is told how late and may say nothing; later than
// TIMED.lateMs it is closed as `dropped:late`. A 'once' one is settled when it went out (or may have, or she declined
// it late); otherwise it stays open for her to see in the next chat. One that repeats moves on to its next time.
// A `quiet` one is something to do, not to say: she speaks only when there is a reason to, it is late for nothing,
// speaking does not settle it, a turn that failed or could not go out is tried again an hour later, and the third
// failure in a row ends with a fixed line saying so. A 'once' one that would lapse unsettled gets a last turn, in which
// she must speak. In any timed turn she may hand work over (the job keeps the intent's ID, `requestIntent`), and in it
// and in the turn that tells that work's result she may note how far she got, set her next time or settle it
// (`timedMaintain`: that intent only, by the request that is out).
// Its own fault guard: TIMED.perDay a Beijing day (`dropped:timed_fuse`), not her reach-outs' fuse.
import { createHash, randomUUID } from 'node:crypto';
import { closed, fail, identifier } from './identity.js';
import { opaquePerson, opaqueStream } from './context.js';
import { NOTE_DELIMITER } from './policies.js';
import { OPEN_INTENT_SQL, TIMED, TIMED_SQL, atDay, atText, dueOccurrence, intentExpiresAt, intentState, nextOccurrence, parseAt } from './intents.js';
import { SLEEP, beijingDay, nightMinutes, refusedText, renderQuietEvent, renderTimedAbout, renderTimedEvent } from './wake.js';
import { NightDomain } from './night.js';
import { INITIATION } from './initiative-state.js';

const MINUTE = 60000, DAY = 24 * 3600000;
/** The ID of the request of one occurrence of a timed intent: the same intent and time always give the same ID. */
const timedRequestId = (intentId, fireAt) => 't-' + createHash('sha256').update(`${intentId}\0${fireAt}`).digest('hex').slice(0, 40);
/** Outcomes of a timed turn after which a 'once' one is settled: it went out, may have, or she declined it (late). */
const TIMED_DONE = ['sent', 'partial', 'unknown', 'reminded', 'declined'];
/** Of a `quiet` one: the person heard of it (or may have); the turn came to nothing (she is asked again, and it counts). */
const TIMED_TOLD = ['sent', 'partial', 'unknown', 'reminded', 'carried'], TIMED_FAILED = ['failed', 'deferred:budget', 'dropped:fuse_messages'];
/** SQL over memory_items `m`: a `quiet` 'once' intent nobody settled that lapses by the first bound time and has nothing to
 * come after the second (its last turn not given yet). */
const LAPSING_SQL = "(json_extract(m.body,'$.state')='open' AND json_extract(m.body,'$.quiet')=1 AND json_extract(m.body,'$.repeat')='once' AND json_extract(m.body,'$.last') IS NULL AND json_extract(m.body,'$.expiresAt')<=? AND COALESCE(json_extract(m.body,'$.nextAt'),0)<=?)";
/** Her own timers a briefing lists (with refs she can change or cancel them by). */
const TIMED_LISTED = 10;

export class TimedDomain extends NightDomain {
  /** An open intent by its ID (of `personId`, when given): `{id,entityId,body}`, or null. */
  _openIntent(id, personId, now) {
    const row = this.store.db.prepare("SELECT entity_id AS entityId,body FROM memory_items WHERE id=? AND person_id=COALESCE(?,person_id) AND collection='notes' AND kind='intent' AND status='active'").get(id, personId), body = row && JSON.parse(row.body);
    return body && intentState(body, now) === 'open' ? { id, entityId: row.entityId, body } : null;
  }

  /** What the timed intents behind these handed-out jobs are, for the turn that tells the results (`about`), or null. */
  _aboutIntents(items, now) {
    const ids = [...new Set(items.map(item => item.intentId).filter(Boolean))];
    const blocks = ids.map(id => this._openIntent(id, items[0].personId, now)).filter(Boolean).map(({ id, body }) => renderTimedAbout({ ...this.#timedFacts(id, body), now }));
    return blocks.length ? { about: blocks.join('\n\n') } : {};
  }

  /** What her turns about a timed intent say of it. */
  #timedFacts(id, body) {
    return { id, text: String(body.text ?? ''), repeat: body.repeat ?? 'once', progress: body.progress, progressAt: body.progressAt, toldAt: body.toldAt, setAt: body.evidence?.at, heard: this.store.heard(body) };
  }

  /** Every timed intent of a person whose time has come gets one request for that occurrence (the latest one due, when a
   * bridge was down past several), and its next time is moved on in the same transaction: none for a 'once' one, the
   * next one to come for one that repeats. Closed at once when it is already later than TIMED.lateMs (`dropped:late`),
   * the person has no private conversation (`dropped:target`) or the day's fault guard of timed turns is hit
   * (`dropped:timed_fuse`, and the ceiling record). A `quiet` one is something to do, so it is never too late for it and
   * it waits through a pause; a 'once' one about to lapse unsettled, with nothing to come, gets its last turn (`last`).
   * Inside the caller's transaction; the caller saves `state`. */
  _timedDue(state, world, now) {
    const rows = this.store.db.prepare(`SELECT m.id,m.entity_id AS entityId,m.person_id AS personId,m.body FROM memory_items m WHERE m.collection='notes' AND m.kind='intent' AND m.status='active' AND m.person_id IS NOT NULL
      AND ${TIMED_SQL} AND (json_extract(m.body,'$.nextAt')<=? AND ${OPEN_INTENT_SQL} OR ${LAPSING_SQL}) ORDER BY json_extract(m.body,'$.nextAt'),m.rowid`).all(now, now, now + TIMED.lastMs, now);
    if (!rows.length) return;
    const own = this._initiative(), stored = JSON.stringify(own), today = beijingDay(now);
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
      const target = this._recentStream(row.personId), day = own.timedDay?.day === today ? own.timedDay : { day: today, count: 0 };
      const item = { id, kind: 'timed', source: 'promise', intentId: row.id, personId: row.personId, entityId: row.entityId, ...(target ? { capabilityId: target.capabilityId, streamId: target.streamId } : {}),
        fireAt, repeat, ...(body.night ? { night: body.night } : {}), worldRevision: world.revision, createdAt: now, expiresAt: (quiet ? now : fireAt) + TIMED.lateMs, status: 'waiting' };
      const refusal = now >= item.expiresAt ? 'dropped:late' : !target || target.entityId !== row.entityId ? 'dropped:target' : day.count >= TIMED.perDay ? 'dropped:timed_fuse' : null;
      if (refusal === 'dropped:timed_fuse') this.ceilingHit('timed.per_day', { max: TIMED.perDay });
      if (!refusal) { day.count++; own.timedDay = day; }
      state.items.push(item);
      if (refusal) { this._close(item, refusal, now); this._timedEnded(item, now); }
    }
    if (JSON.stringify(own) !== stored) this._saveInitiative(own);
  }

  /** Why a timed request may not go out now (`dropped:<reason>`), or null (a pause is checked before). It follows the
   * person to the private conversation they last spoke in (it is theirs, not a conversation's). */
  _timedRefusal(item, now) {
    if (now >= item.expiresAt) return 'dropped:late';
    const row = this.store.db.prepare("SELECT status,body FROM memory_items WHERE id=? AND collection='notes' AND kind='intent'").get(item.intentId);
    if (!row || row.status !== 'active') return 'dropped:forgotten';
    if (intentState(JSON.parse(row.body), now) !== 'open') return 'dropped:settled';
    const target = this._recentStream(item.personId);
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
  _timedOut(item, now) {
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
  _timedEnded(item, now) {
    const found = this._openIntent(item.intentId, null, now);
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
    const state = this._state(), item = state.items.find(entry => entry.id === id);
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
      const found = this._openIntent(input.target, out.item.personId, now);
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
    const own = this._initiative(), night = own.sleep, { sleepAt, wakeAt } = this._sleepSettings(own);
    const jitter = SLEEP.jitterMs / MINUTE, minute = Math.floor(((at + 8 * 3600000) % DAY) / MINUTE), from = (sleepAt - jitter + 1440) % 1440;
    const byCentres = (minute - from + 1440) % 1440 < nightMinutes(sleepAt, wakeAt) + 2 * jitter;
    const drawn = night && Number.isSafeInteger(night.sleepAt) && at >= night.sleepAt - 12 * 3600000 && at < night.wakeAt + 12 * 3600000 ? at >= night.sleepAt && at < night.wakeAt : null;
    return (drawn ?? byCentres) || repeat !== 'once' && byCentres;
  }

  /** Does something set for a time in tonight's night with `stay` still wait: a person's timed intent or one of her own
   * timers due before her time to wake, or a request of such one not closed yet? Then she stays up. */
  _stayPending(state, own, night) {
    if (state.items.some(item => item.kind === 'timed' && item.night === 'stay' && item.status !== 'closed')) return true;
    if ((own.timers ?? []).some(timer => timer.night === 'stay' && Number.isSafeInteger(timer.nextAt) && timer.nextAt < night.wakeAt)) return true;
    if (own.out?.reason === 'timer' && own.out.night === 'stay') return true;
    return !!this.store.db.prepare(`SELECT 1 FROM memory_items m WHERE m.collection='notes' AND m.kind='intent' AND m.status='active' AND ${TIMED_SQL} AND json_extract(m.body,'$.night')='stay'
      AND json_extract(m.body,'$.nextAt')<? AND ${OPEN_INTENT_SQL} LIMIT 1`).get(night.wakeAt, this.now());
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
  _setTimer(own, out, input, now, cardId) {
    const timers = own.timers ||= [], id = input.ref === undefined ? null : out.timerRefs?.[input.ref], found = id ? timers.find(timer => timer.id === id) : null;
    if (input.ref !== undefined && !found) return { check: 'rejected:ref' };
    if (input.cancel) { own.timers = timers.filter(timer => timer !== found); return { check: 'accepted' }; }
    const text = input.text ?? found.text, at = parseAt(input.at ?? found.timedAt), repeat = input.repeat ?? found?.repeat ?? 'once', night = input.night ?? (input.at === undefined ? found?.night : undefined);
    const refused = refusedText(text, TIMED.selfChars) ?? (!(at > now) ? 'at_passed' : night === undefined && this.timedInNight(at, repeat) ? 'night' : !found && timers.length >= TIMED.selfMax ? 'limit' : null);
    if (refused) return { check: `rejected:${refused}` };
    const timer = { id: found?.id ?? randomUUID(), text: text.trim(), timedAt: atText(at), repeat, ...(night ? { night } : {}), nextAt: at, at: now, wakeId: out.id, cardId, ...(Array.isArray(out.shownIds) ? { shownIds: out.shownIds } : {}), ...(out.clean && !out.unmarked ? { clean: true } : {}) };
    own.timers = found ? timers.map(item => item === found ? timer : item) : [...timers, timer];
    return { check: 'accepted', nextAt: at };
  }

  /** Her timers as a briefing lists them (the soonest first, at most TIMED_LISTED), each under a short ref of this run.
   * `clean`: only those set in her own time (the text of another may rest on somebody's card). */
  _listedTimers(own, clean = false) {
    return [...(own.timers ?? [])].filter(timer => Number.isSafeInteger(timer.nextAt) && (!clean || timer.clean === true)).sort((a, b) => a.nextAt - b.nextAt).slice(0, TIMED_LISTED).map((timer, index) => ({ ref: 't' + (index + 1), id: timer.id, text: timer.text, at: timer.nextAt, repeat: timer.repeat, night: timer.night ?? null }));
  }

  /** The soonest of her timers whose time has come and that is not later than TIMED.lateMs (one that is is moved on, or
   * removed, and counted in the log as `timer_late`): `{timer, fireAt}`, or null. */
  _dueTimer(own, log, now) {
    for (const timer of [...(own.timers ?? [])].sort((a, b) => a.nextAt - b.nextAt)) {
      if (!Number.isSafeInteger(timer.nextAt) || timer.nextAt > now) continue;
      const fireAt = dueOccurrence(parseAt(timer.timedAt), timer.repeat, timer.nextAt, now);
      if (now - fireAt <= TIMED.lateMs) return { timer, fireAt };
      this._skip(log, 'timer_late', now); this._timerMoved(own, timer, now);
    }
    return null;
  }

  /** One of her timers went off (or was missed): the next time of one that repeats, none for a 'once' one (removed). */
  _timerMoved(own, timer, now) {
    const next = timer.repeat === 'once' ? null : nextOccurrence(parseAt(timer.timedAt), timer.repeat, now);
    own.timers = next === null ? (own.timers ?? []).filter(item => item.id !== timer.id) : (own.timers ?? []).map(item => item.id === timer.id ? { ...item, nextAt: next } : item);
  }

  /** Operator only: removes one of her timers (`{id}`, as the page lists it). */
  deleteSelfTimer(input) {
    closed(input, ['id']); identifier(input.id);
    return this.store.transaction(() => {
      const own = this._initiative();
      if (!(own.timers ?? []).some(timer => timer.id === input.id)) fail('CONFLICT', 'Timer not found', 409);
      own.timers = own.timers.filter(timer => timer.id !== input.id);
      this._saveInitiative(own);
      const revision = this.store.nextRevision();
      this.store.audit({ type: 'initiative.timer-deleted', id: input.id, revision, at: this.now() });
      return { id: input.id, deleted: true, revision };
    });
  }
}
