// Her sleep and the turn of the morning (map: initiations.js).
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
import { randomUUID } from 'node:crypto';
import { capability, closed, enumeration, fail, identifier } from './identity.js';
import { NOTE_DELIMITER } from './policies.js';
import { MORNING, SELF_PERSON, SLEEP, beijingMidnight, clip, nightPlan, renderMorning } from './wake.js';
import { InitiativeStateDomain, INITIATION, clock, validNight } from './initiative-state.js';

const DAY = 24 * 3600000;

export class NightDomain extends InitiativeStateDomain {
  /** The two centres of her night (minutes of the Beijing day): the stored ones, or the defaults. */
  _sleepSettings(own) {
    const { sleepAt, wakeAt } = own.wake ?? {};
    return validNight(sleepAt, wakeAt) ? { sleepAt, wakeAt } : { sleepAt: SLEEP.sleepAt, wakeAt: SLEEP.wakeAt };
  }
  _sleepClock(own) { const { sleepAt, wakeAt } = this._sleepSettings(own); return { sleepAt: clock(sleepAt), wakeAt: clock(wakeAt) }; }

  /** Asleep as the stored night says (nothing is drawn or settled): she fell asleep, nobody woke her, her time to wake
   * has not come. */
  _asleepStored(own, now) { const night = own.sleep; return !!night && Number.isSafeInteger(night.fellAt) && !night.endedAt && now < night.wakeAt; }

  /** The stored night for the operator: times only. */
  _sleepView(own, now) {
    const night = own.sleep;
    return { asleep: this._asleepStored(own, now), night: night ? { day: night.day, sleepAt: night.sleepAt, wakeAt: night.wakeAt, fellAt: night.fellAt ?? null, postponed: night.postponed === true, endedAt: night.endedAt ?? null, ended: night.ended ?? null } : null };
  }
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
  _sleepNow(state, now) {
    const own = this._initiative(), stored = JSON.stringify(own), log = this._wakeLog(), logged = JSON.stringify(log);
    let night = own.sleep;
    // Kept up past her time to wake, she did not sleep this night at all.
    if (night && !night.endedAt && now >= night.wakeAt) this.#nightEnd(own, log, state, night.wakeAt, now, Number.isSafeInteger(night.fellAt) ? 'schedule' : 'chatting');
    night = own.sleep;
    if (!night || night.endedAt) {
      // The next night: the one ending today, unless it is over or is the one that just ended; then tomorrow's.
      const settings = this._sleepSettings(own), random = this.random ?? Math.random, midnight = beijingMidnight(now);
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
        const lastAt = this.#lastPrivateAt(), recentMs = this._reachSettings(own).recentMs;
        const turning = [...(this.turnLeases?.byPerson?.values() ?? [])].some(lease => lease.expiresAt > now);
        // Something set for tonight with `stay` (a timed intent of a person, a timer of hers) keeps her up until it went out.
        if (turning || lastAt !== null && now - lastAt < recentMs || this._stayPending(state, own, night)) night.postponed = true;
        else { night.fellAt = Math.min(now, Math.max(night.sleepAt, (lastAt ?? 0) + recentMs)); night.fellRow = this.#lastRow(); asleep = true; }
      }
    }
    if (JSON.stringify(own) !== stored) this._saveInitiative(own);
    if (JSON.stringify(log) !== logged) this._saveWakeLog(log);
    return asleep;
  }

  /** Inside a transaction (engine.js `observe` with `night`, `sleepState`): her night settled as of now; whether she
   * is asleep. */
  asleepNow() {
    const state = this._state(), stored = JSON.stringify(state), asleep = this._sleepNow(state, this.now());
    if (JSON.stringify(state) !== stored) this._save(state);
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
        const item = { id: randomUUID(), kind: 'morning', source: 'night', capabilityId, streamId, personId: this._streamPerson(capabilityId, streamId), fromRow, toRow, createdAt: now, expiresAt: now + MORNING.ttlMs, status: 'waiting' };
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
  _morningRefusal(item, now) {
    if (now >= item.expiresAt) return 'dropped:expired';
    const stream = this.store.db.prepare('SELECT person_id AS personId,audience FROM streams WHERE capability_id=? AND stream_id=?').get(item.capabilityId, item.streamId);
    if (!stream || stream.audience !== 'private' || stream.personId === SELF_PERSON || !this.store.db.prepare('SELECT 1 FROM actors WHERE capability_id=? AND person_id=? LIMIT 1').get(item.capabilityId, stream.personId)) return 'dropped:target';
    return this.#nightLines(item).shown.length ? null : 'dropped:forgotten';
  }

  /** What holds a morning request back for now (a rule of INBOX_RULES), or null. */
  _morningHold(item, world, now) {
    if (world.paused) return 'held_paused';
    return item.summary?.state === 'pending' && now - item.summary.since < MORNING.summaryWaitMs ? 'summary' : null;
  }

  /** A morning request goes out (to the bridge's ask, or riding on a turn of the person: `carried`): its event, built
   * now from the night's messages as they stand, in the conversation's memory epoch as it stands now (a forget
   * meanwhile does not void it), for whoever the conversation is bound to now. A summary not made by now is given up:
   * she is told how many earlier messages there are and that they could not be summarized. Null (the request closed)
   * when nothing of the night is left. */
  _morningOut(state, item, now, carried = false) {
    const { shown, earlier } = this.#nightLines(item);
    if (!shown.length) { this._close(item, 'dropped:forgotten', now); return null; }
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
      const state = this._state(), now = this.now();
      if (this.worldStatus().paused) return { task: null, reason: 'paused' };
      const item = state.items.find(entry => entry.kind === 'morning' && entry.status === 'waiting' && entry.summary?.state === 'pending' && now - entry.summary.since < MORNING.summaryWaitMs
        && !(now - (entry.summary.issuedAt ?? -Infinity) < MORNING.summaryRetryMs) && this._streamEntity(entry) === entityId);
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
      this._save(state);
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
      const state = this._state(), item = state.items.find(entry => entry.id === input.taskId && entry.kind === 'morning');
      if (!item || item.status !== 'waiting' || item.summary?.state !== 'pending' || !item.summary.issuedAt || this._streamEntity(item) !== entityId) return { status: 'skipped' };
      const text = input.outcome === 'ok' && typeof input.summary === 'string' ? clip(input.summary.replace(/\s+/g, ' ').trim(), MORNING.summaryChars) : '';
      if (text && [...input.summary.replace(/\s+/g, ' ').trim()].length > MORNING.summaryChars) this.ceilingHit('morning.summary', { chars: [...input.summary.replace(/\s+/g, ' ').trim()].length, max: MORNING.summaryChars });
      const kept = Boolean(text) && !NOTE_DELIMITER.test(text);
      if (kept) Object.assign(item.summary, { state: 'done', text }); else item.summary.state = 'failed';
      delete item.summary.issuedAt;
      this._save(state);
      return { status: kept ? 'committed' : 'failed' };
    });
  }

  /** For a forget (memory.js `forgetApply`, inside its transaction): a summary of a night that was made, or is being
   * made, from a message now forgotten is dropped and made again from what is left (a task out for it is no longer
   * taken). The morning request itself reads the night's messages as they stand when it goes out. */
  forgetNight(preview) {
    const state = this._state(), now = this.now(), gone = new Set(preview.sourceObservationIds ?? []);
    let changed = false;
    for (const item of state.items) {
      if (item.kind !== 'morning' || item.status === 'closed' || !item.summary || !(item.summary.sourceIds ?? []).some(id => gone.has(id))) continue;
      item.summary = { state: 'pending', since: now }; changed = true;
    }
    if (changed) this._save(state);
  }

  /** Operator only: wake her now. Ends this night only, as at her time to wake (her morning requests are made), when
   * it is under way: she is asleep, or it is her bed time and she is still up (then she does not sleep tonight).
   * `{ended, woke, morning}`: whether a night was ended, whether she was asleep, how many morning requests it made.
   * The request names nothing and nobody. */
  sleepWake(input = {}) {
    closed(input, [], []);
    return this.store.transaction(() => {
      const state = this._state(), now = this.now(), asleep = this._sleepNow(state, now), own = this._initiative(), night = own.sleep;
      if (!night || night.endedAt || now < night.sleepAt) { this._save(state); return { ended: false, woke: false, morning: 0 }; }
      const log = this._wakeLog(), before = state.items.length;
      this.#nightEnd(own, log, state, now, now, 'manual');
      this._saveInitiative(own); this._saveWakeLog(log); this._save(state);
      this.store.audit({ type: 'initiative.sleep-woken', asleep, morning: state.items.length - before, at: now });
      return { ended: true, woke: asleep, morning: state.items.length - before };
    });
  }
}
