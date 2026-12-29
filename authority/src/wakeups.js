// Her private wake-ups (map: initiations.js): when one is due and which of the two kinds it is, its briefing, what she writes
// or does in it (`selfRecord`), how it ends, and what a forget takes out of all that. The texts and the draw of the times: wake.js.
// What she does on her own that outlives its wake-up: a video she chose (selfRecord `activity`
// `watch`) is watched by a background job of the content service registered in her own conversation. Such a job is told
// to nobody: it is in no person's inbox and never a completion. When it is listed as finished, Authority takes it in
// (`_takeOwn`): title and excerpt go into the activity record it was started under, and its note waits
// (`own.watched`) for one wake-up of its own (`reason: 'watched'`), in which she reaches out to nobody and
// starts no other video. A result whose record is gone (forgotten, or deleted by the owner) is dropped.
// Her own time (`own.out.clean`, `#ownTime`) and a wake-up with cards (`_wakeNext`): which of the two a wake-up is goes by whether
// anything of a person may be before her. A scheduled one drawn as her own, a timer she set and a video she chose in an
// earlier own time (each carries `clean`) are her own time; every other one, and any without that mark, is not. In her own
// time what is put before her rests on nothing of any person, by where it came from (`origin`, or the `clean` mark Authority
// put on what she wrote) and never by its words: `#onHerMind`, the briefing, and memory.js `visibility()` for what she looks
// up. Only there does she have her workspace and the workshop; what she makes she may later show to somebody
// (`own.workspace`, the executor's report: a file with `own`; `reach` with `about` w1..). A file without the mark `own` may
// hold anything: once she has read one (`out.unmarked`, told by the executor) nothing she writes down carries `clean`.
import { randomUUID } from 'node:crypto';
import { capability, closed, enumeration, fail, identifier } from './identity.js';
import { opaquePerson } from './context.js';
import { NOTE_DELIMITER } from './policies.js';
import { TIMED, parseAt } from './intents.js';
import { BRIEFING, OWN_ORIGIN, REFLECTION, selfItemState } from './self-items.js';
import { WORKSPACE, keptSummary, renderMade } from './workspace.js';
import { recordOf } from './self-records.js';
import { ACTIVITY, REACH, SELF_PERSON, WAKE, WAKE_OUTCOMES, beijingDay, beijingMidnight, clip, keptOutside, nextWake, refusedSelfText, refusedText, renderBriefing, renderCard, renderWatchedBriefing, cardOrder, selfStream, webHost, withOwnTimes } from './wake.js';
import { TimedDomain } from './timed.js';
import { INITIATION, validJob, DROPPED, OWNER, recordId } from './initiative-state.js';

const DAY = 24 * 3600000;

export class WakeupDomain extends TimedDomain {
  /** Finished jobs of her own conversation, taken in here and told to nobody (see the head of this file). */
  _takeOwn(jobs, now) {
    const mine = Array.isArray(jobs) ? jobs.filter(job => validJob(job) && job.scope.personId === SELF_PERSON) : [];
    if (!mine.length) return;
    const own = this._initiative();
    for (const job of mine) {
      const close = outcome => this._notices.push({ id: job.id, state: 'closed', outcome });
      const bound = typeof job.scope.streamId === 'string' ? this.store.db.prepare('SELECT capability_id AS id,entity_id AS entityId FROM streams WHERE stream_id=? AND person_id=?').get(job.scope.streamId, SELF_PERSON) : null;
      if (!bound || bound.entityId !== job.scope.entityId) { close('dropped:target'); continue; }
      const found = typeof job.own?.activityId === 'string' ? this._record('activity', job.own.activityId) : null, record = found?.record.kind === 'video' ? found.record : null;
      if (!record || this.streamEpoch(this.entity(bound.entityId), bound.id, job.scope.streamId) !== job.scope.memoryEpoch) { close('dropped:forgotten'); continue; }
      // Taken in before: the notice about it was lost.
      if (record.status === 'started') {
        const { title, note, excerpt } = job.own;
        record.title = keptOutside(title, ACTIVITY.titleChars); record.doneAt = now;
        if (job.status === 'done' && typeof note === 'string' && note) {
          record.status = 'done'; record.excerpt = keptOutside(excerpt, ACTIVITY.excerptChars);
          own.watched = [...(own.watched ?? []), { activityId: record.id, title: record.title, note: clip(note, ACTIVITY.noteChars), at: now, chosenAt: record.at, cardId: record.cardId, ...(record.clean ? { clean: true } : {}), shownIds: [record.id, ...(record.about ? [record.about] : []), ...(record.shownIds ?? [])] }];
          if (record.about) this.#useSelfItem(bound.entityId, record.about, now, true);
        } else { record.status = 'failed'; record.code = /^[a-z_]{1,32}$/.test(job.failureCode ?? '') ? job.failureCode : 'failed'; }
        this._putRecord(found.entityId, 'activities', record);
      }
      close('taken');
    }
    this._saveInitiative(own);
  }

  /** The cards of one wake-up: one for every person she may reach out to now, and how many people were left out, by
   * reason. Nobody is a candidate while reaching out is switched off. The order (wake.js cardOrder) only decides who
   * comes first, and so who is left out when the cards do not all fit; it excludes nobody. */
  #cards(own, entityId, now) {
    const settings = this._reachSettings(own), cards = [], excluded = {}, candidates = [];
    let chars = 0, digestsCut = 0;
    for (const personId of this._people(entityId)) {
      const stats = this._personStats(own, entityId, personId, now);
      const reason = this._reachRefusal(own, entityId, personId, now) ?? (stats.lastAt !== null && now - stats.lastAt < settings.recentMs ? 'recent' : null);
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

  /** A request from a wake-up was closed: what that means for the lasting record. One that went out (or may have:
   * `unknown`) counts as a reach-out to that person; one that was delivered settles the intents it showed her that
   * were due; the wake-up's log entry gets the outcome. Loads and saves her own state itself. */
  _reachEnded(state, item, now, world) {
    const own = this._initiative(), log = this._wakeLog(), outcome = item.outcome;
    if (['sent', 'partial', 'unknown'].includes(outcome) && !item.counted) {
      const record = ((own.reach ||= {}).people ||= {})[item.personId] ||= {}, stats = this._personStats(own, item.entityId, item.personId, now);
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
    this._saveInitiative(own); this._saveWakeLog(log);
  }

  /** Wake-ups that ran (or may have) on the Beijing day of `now` (not the short ones after a video): one the daily spend cap refused or the bridge never started does not count. */
  _wokeToday(log, now) {
    const day = beijingDay(now);
    return log.filter(entry => entry.type === 'wake' && beijingDay(entry.at) === day && entry.reason !== 'watched' && entry.reason !== 'timer' && entry.outcome !== 'deferred:budget' && !entry.outcome.startsWith('dropped:')).length;
  }

  /** A wake-up that was due and did not happen (or a fuse that was hit): counted by reason, merged into one entry a Beijing day. */
  _skip(log, reason, now) {
    const day = beijingDay(now);
    let entry = log.findLast(item => item.type === 'skip' && item.day === day);
    if (!entry) { entry = { type: 'skip', day, at: now, counts: {} }; log.push(entry); }
    entry.counts[reason] = (entry.counts[reason] ?? 0) + 1; entry.at = now;
  }

  /** What would stop a wake-up as things stand (the bridge being busy aside), or null. `asleep`: she is asleep now. */
  _wakeBlocked(own, world, now, asleep = false) {
    const today = beijingDay(now);
    return world.paused ? 'paused' : asleep ? 'asleep' : own.deferredDay === today ? 'budget' : own.fuse?.day === today ? 'fuse' : null;
  }

  /** Is her wake-up due on this channel, and may it happen now? Returns the request to hand out, 'out' while one is
   * out, or null. Only the channel the owner last spoke on carries wake-ups (so one bridge runs them). Decided here
   * and nowhere else: the caller only says whether it has turns queued. A wake-up that is due and may not happen is
   * counted with its reason and not made up for (a busy bridge only puts it off by a few minutes; one the operator
   * asked for, like a timer of hers, just waits for the bridge's next ask). */
  _wakeNext(capabilityId, { busy, world, now, state, asleep = false, videos = false }) {
    const target = this._recentStream(OWNER);
    if (!target || target.capabilityId !== capabilityId) return null;
    const own = this._initiative(), stored = JSON.stringify(own), log = this._wakeLog(), logged = JSON.stringify(log), random = this.random ?? Math.random;
    const done = value => { if (JSON.stringify(own) !== stored) this._saveInitiative(own); if (JSON.stringify(log) !== logged) this._saveWakeLog(log); return value; };
    if (own.out) {
      if (now - own.out.issuedAt < INITIATION.reportMs) return done('out');
      // Fetched and never reported: what became of it is unknown, and nobody is reached out to from it. The bridge's
      // own report may still replace the outcome.
      this.#wakeEnd(own, log, 'unknown', now, state, world, { unreported: true });
    }
    const settings = this._wakeSettings(own), manual = own.manualAt !== undefined;
    if (!settings.enabled) {
      // Off: nothing is scheduled; only a wake-up the operator asked for is counted.
      if (manual) this._skip(log, 'off', now);
      delete own.manualAt; delete own.nextAt; delete own.slotAt; delete own.plan; delete own.holdUntil; delete own.workNext; delete own.watched;
      return done(null);
    }
    // Left by a release that had a work time of its own.
    delete own.workNext;
    // A video she chose was watched to its end: the wake-up that shows her what was made of it. Held (not used up)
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
    if (now > own.slotAt + WAKE.lateMs) { this._skip(log, 'missed', now); schedule(); }
    // One of her own timers whose time has come: a wake-up of its own (reason `timer`), before anything scheduled. Her
    // night does not hold it back (asleep, it is her own time: nothing of anybody is put before her).
    const due = this._dueTimer(own, log, now), scheduled = now >= own.nextAt;
    // The hold a busy bridge caused is a scheduled wake-up's only.
    if (!due && !manual && (!scheduled || now < (own.holdUntil ?? 0))) return done(null);
    if (!due) delete own.holdUntil;
    const streamId = selfStream(capabilityId), reason = due ? 'timer' : manual ? 'manual' : 'schedule';
    const bound = this.store.db.prepare('SELECT person_id AS personId,audience,entity_id AS entityId FROM streams WHERE capability_id=? AND stream_id=?').get(capabilityId, streamId);
    const blocked = this._wakeBlocked(own, world, now, asleep && !due) ?? (busy ? 'busy' : bound && (bound.personId !== SELF_PERSON || bound.audience !== 'private') ? 'target' : null);
    // A timer waits for the bridge's next ask (within TIMED.lateMs), and so does one the operator asked for (also when a
    // scheduled one is due too); a scheduled one is put off a little.
    if (blocked === 'busy') { if (due || manual) return done(null); this._skip(log, blocked, now); own.holdUntil = now + WAKE.busyRetryMs; return done(null); }
    // From here on what was due is used up, whether or not she wakes.
    if (due) this._timerMoved(own, due.timer, now); else { delete own.manualAt; if (scheduled) delete own.nextAt; }
    if (blocked) { this._skip(log, due ? `timer_${blocked}` : blocked, now); return done(null); }
    // Her own conversation on this channel: bound to the reserved person, who is nobody.
    const entityId = bound?.entityId ?? target.entityId;
    if (!bound) {
      this.store.db.prepare('INSERT INTO streams(capability_id,stream_id,person_id,audience,entity_id) VALUES(?,?,?,?,?)').run(capabilityId, streamId, SELF_PERSON, 'private', entityId);
      this.adminAudit('stream.bind', { capabilityId, streamId, personId: SELF_PERSON, audience: 'private', entityId });
    }
    const entity = this.entity(entityId), cardId = this.currentCardId(entityId), midnight = beijingMidnight(now);
    // Her own time (see the head of this file): a scheduled time drawn as such, or a timer she set in one. One the operator
    // asked for never is, nor a timer that went off in her night.
    if (due ? !asleep && due.timer.clean === true : !manual && own.plan.own.includes(own.slotAt)) return done(this.#ownTime(own, { capabilityId, streamId, entityId, now, reason, due, videos }));
    // A timer that went off in her night: nothing of anybody is put before her (no card, and no diary, which is mostly
    // about people), and nobody can be named.
    const ownTime = asleep;
    // Her diary and her mood are subjective memory: only what was written under the persona card now current is read back.
    const diary = ownTime ? null : this.latestPrivateDiary(entityId, cardId), mood = this.selfRecordList('mood', { cardId, limit: 1 })[0] ?? null;
    const { cards, refs, excluded, digestsCut } = ownTime ? { cards: [], refs: {}, excluded: {}, digestsCut: 0 } : this.#cards(own, entityId, now);
    if (digestsCut) this.ceilingHit('wake.card_digests', { digests: digestsCut, max: REACH.digestChars });
    const reachedToday = Object.values(own.reach?.people ?? {}).filter(record => (record.ats ?? []).some(at => at >= midnight)).length;
    // Her own, of the same card: her newest notes; what she has been thinking about; her self document. These are in
    // no association of her conversation (memory.js), so nothing is shown twice.
    const essays = this.#recentEssays(cardId, false), thoughts = this.#onHerMind(entityId, cardId, false), selfDoc = this.currentSelfDoc(entityId, cardId);
    const reads = ownTime ? this.#recentReads(own, cardId).filter(read => read.title).map(({ kind, host, title, at }) => ({ kind, host, title, at })) : [];
    // Her own timers, each under a short ref of this wake-up (by which she may change or cancel one).
    const timers = this._listedTimers(own);
    // What she made herself and may show somebody, where there are cards, each under a short ref (`made`).
    const made = cards.length ? this.#madeFiles(own) : [];
    // `candidates` (label -> person) stays here: it is what `reach` is held against, and it is never shown or logged.
    // `shownIds`: what this briefing showed her that can be forgotten (her diary, the digests and intents of the cards):
    // IDs only. Whatever she writes in this wake-up was written after reading those (`forgetInitiative` below).
    own.out = { id: randomUUID(), capabilityId, streamId, entityId, memoryEpoch: this.streamEpoch(entity, capabilityId, streamId), issuedAt: now, reason, ...(ownTime ? { ownTime: true } : {}),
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
        essays, items: thoughts.map(({ id, ...shown }) => shown), doc: selfDoc?.text ?? null, doneToday: this.#doneToday(own, now), ownTime, reads, made, videos: videos && this.#videosToday(own, now) < ACTIVITY.videosPerDay,
        timers: timers.map(({ id, ...shown }) => shown), ...(due ? { timer: { text: due.timer.text, at: due.fireAt, repeat: due.timer.repeat, late: now - due.fireAt } } : {}) }) });
  }

  /** Her own time, handed out now on this channel: her own material only, her workspace, and a run as long as a file needs.
   * `due`: the timer she set in an earlier one went off; `watched`: the video she chose in one was watched to its end. */
  #ownTime(own, { capabilityId, streamId, entityId, now, reason, due = null, watched = null, videos = false }) {
    const cardId = this.currentCardId(entityId), mood = this.selfRecordList('mood', { cardId, clean: true, limit: 1 })[0];
    const essays = this.#recentEssays(cardId, true), thoughts = this.#onHerMind(entityId, cardId, true), selfDoc = this.ownSelfDoc(entityId, cardId), reads = this.#recentReads(own, cardId).filter(read => read.title), timers = this._listedTimers(own, true);
    own.out = { id: randomUUID(), capabilityId, streamId, entityId, memoryEpoch: this.streamEpoch(this.entity(entityId), capabilityId, streamId), issuedAt: now, reason, ownTime: true, clean: true,
      counts: { cards: 0, excluded: {}, diary: false, mood: !!mood, reads: reads.length }, candidates: {}, did: {},
      shownIds: [...new Set([...(watched?.shownIds ?? []), ...thoughts.map(item => item.id), ...(selfDoc ? [selfDoc.id] : [])])],
      itemRefs: Object.fromEntries(thoughts.map(item => [item.ref, item.id])), timerRefs: Object.fromEntries(timers.map(timer => [timer.ref, timer.id])),
      ...(due ? { timerId: due.timer.id, ...(due.timer.night ? { night: due.timer.night } : {}) } : {}),
      // The note of a video is outside content: what she writes after it is marked.
      ...(watched ? { afterRead: true, watched } : {}) };
    if (!watched) own.lastWakeAt = now;
    // A clear the operator asked for rides on this run (the executor empties the workspace before it): the old files are not named.
    const clear = !!own.workspaceClear;
    if (clear) own.out.workspaceClear = true;
    return { id: own.out.id, kind: 'wake', streamId, memoryEpoch: own.out.memoryEpoch, expiresAt: now + INITIATION.ttlMs, timeoutMs: WAKE.ownTimeoutMs, ...(clear ? { workspaceClear: true } : {}),
      briefing: renderBriefing({ now, reason, ownTime: true, mood: mood && { text: mood.text, at: mood.at }, essays, items: thoughts.map(({ id, ...shown }) => shown), doc: selfDoc?.text ?? null, doneToday: this.#doneToday(own, now),
        reads: reads.map(({ kind, host, title, at }) => ({ kind, host, title, at })), workspace: clear ? null : own.workspace ?? null, watched, videos: videos && !watched && this.#videosToday(own, now) < ACTIVITY.videosPerDay,
        timers: timers.map(({ id, ...shown }) => shown), ...(due ? { timer: { text: due.timer.text, at: due.fireAt, repeat: due.timer.repeat, late: now - due.fireAt } } : {}) }) };
  }

  /** Her newest notes for a briefing, as far as they fit BRIEFING.essayChars. `clean`: only those written in her own time. */
  #recentEssays(cardId, clean) {
    const essays = [], newest = this.selfRecordList('essay', { cardId, clean, limit: BRIEFING.essays }); let chars = 0, cut = 0;
    for (const note of newest) {
      const text = clip(note.text, BRIEFING.essayChars - chars);
      if ([...text].length < 2) break;
      chars += [...text].length; essays.push({ text, at: note.at }); if (text !== note.text) cut++;
    }
    cut += newest.length - essays.length;
    if (cut) this.ceilingHit('wake.essays', { essays: cut, max: BRIEFING.essayChars });
    return essays;
  }

  /** The pages she read and the videos she started on her own today. */
  #doneToday(own, now) { return (own.activityDay?.day === beijingDay(now) ? own.activityDay.count : 0) + this.#videosToday(own, now); }

  /** Videos she started on her own on the Beijing day of `now`. */
  #videosToday(own, now) { return own.videoDay?.day === beijingDay(now) ? own.videoDay.count : 0; }

  /** The newest pages she read on her own to the end, under this persona card, of which anything was kept; newest first. */
  #recentReads(own, cardId) {
    return this.selfRecordList('activity', { cardId, done: true, limit: WORKSPACE.reads });
  }

  /** A wake-up ends: one log entry. After one that ran, each person she named and Authority accepted is held against
   * the forced rules and the fuses once more, and a request to that person is registered (`state.items`; the caller
   * saves it). The log keeps the label, the result of the checks and, for an accepted one, her reason; the request
   * carries the ID of what `about` pointed to and never the reason. */
  #wakeEnd(own, log, outcome, now, state, world, { unreported = false } = {}) {
    const out = own.out; delete own.out;
    // One after a video, which the bridge did not run: the note waits for another, unless it was forgotten meanwhile.
    if (out.watched && (outcome === 'deferred:budget' || outcome.startsWith('dropped:')) && (out.watched.tries ?? 1) < ACTIVITY.watchedTries && this._record('activity', out.watched.activityId)) {
      own.watched = [{ ...out.watched, tries: (out.watched.tries ?? 1) + 1 }, ...(own.watched ?? [])];
    }
    const reach = (out.reach ?? []).map(({ personId, about, file, ...shown }) => shown);
    const entry = { id: out.id, type: 'wake', at: out.issuedAt, endedAt: now, reason: out.reason, ...(out.ownTime ? { ownTime: true } : {}), outcome, counts: out.counts, did: { ...out.did, rested: outcome === 'done' && !Object.keys(out.did).length }, reach, fuses: [], ...(unreported ? { unreported: true } : {}),
      // A wake-up handed out by a release before this one has none.
      ...(Array.isArray(out.shownIds) ? { shownIds: out.shownIds } : {}) };
    for (const [index, item] of (out.reach ?? []).entries()) {
      if (item.check !== 'accepted') continue;
      const shown = reach[index];
      if (outcome !== 'done') { shown.check = 'rejected:wake_not_done'; continue; }
      const refused = this._reachRefusal(own, out.entityId, item.personId, now);
      if (refused) { shown.check = `rejected:${refused}`; continue; }
      const fuse = this._fuse(own, state.items, now);
      if (fuse) { entry.fuses.push(`fuse:${fuse}`); shown.check = `rejected:fuse:${fuse}`; this._tripFuse(own, log, state.items, fuse, now, world); continue; }
      const target = this._recentStream(item.personId);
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

  /** The wake-up after a video of hers (`own.watched`, the oldest first), handed out now on this channel, or null: her own
   * time when she chose it in one, a short one with nothing but the note otherwise;
   * held while something stops her waking. One that waited too long, or that another persona card chose, is dropped and counted
   * (its activity record stays). It is not one of the day's wake-ups. */
  #watchedNext(own, log, capabilityId, { busy, world, now, asleep = false }) {
    const streamId = selfStream(capabilityId);
    const bound = this.store.db.prepare('SELECT person_id AS personId,audience,entity_id AS entityId FROM streams WHERE capability_id=? AND stream_id=?').get(capabilityId, streamId);
    const cardId = bound ? this.currentCardId(bound.entityId) : null, kept = own.watched.filter(item => now < item.at + ACTIVITY.watchedTtlMs && (!cardId || item.cardId === cardId));
    for (let missed = own.watched.length - kept.length; missed > 0; missed--) this._skip(log, 'watched_missed', now);
    own.watched = kept;
    if (!kept.length || busy || this._wakeBlocked(own, world, now, asleep) || !bound || bound.personId !== SELF_PERSON || bound.audience !== 'private') return null;
    const watched = own.watched.shift();
    if (watched.clean === true) return this.#ownTime(own, { capabilityId, streamId, entityId: bound.entityId, now, reason: 'watched', watched });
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

  /** The files she may show somebody, as the executor last reported her workspace (workspace.js `keptSummary`): those marked
   * `own`, newest first, each under a short ref. None while a clear of the workspace is asked for. */
  #madeFiles(own, limit = WORKSPACE.madeFiles) {
    return own.workspaceClear ? [] : (own.workspace?.list ?? []).filter(file => file.own === true).slice(0, limit).map((file, index) => ({ ref: 'w' + (index + 1), path: file.path, at: file.at }));
  }

  /** The same files, as the line a private chat's note says of them (engine.js context: `madeText`). */
  madeText() { return renderMade(this.#madeFiles(this._initiative(), Infinity), this.now()); }

  /** What her memory tools (memory.js: search, read, recall) gave back in her own conversation `streamId` while a
   * wake-up is out there counts as what its briefing showed her: the IDs join its `shownIds` (so a
   * forget of any of them removes what she made in it), and when any was made from outside content the run is after a
   * read from now on (`afterRead`: a mood or a note marked), as after a page she read in it. Nothing else changes; no run out there: nothing. */
  recalledInRun(capabilityId, streamId, ids, outside) {
    const own = this._initiative(), out = own.out;
    if (!out || out.capabilityId !== capabilityId || out.streamId !== streamId) return;
    const before = Array.isArray(out.shownIds) ? out.shownIds : [], shown = [...new Set([...before, ...ids])];
    if (shown.length === before.length && (!outside || out.afterRead)) return;
    out.shownIds = shown;
    if (outside) out.afterRead = true;
    this._saveInitiative(own);
  }

  /** Is her own time (the head of this file) out on this channel's conversation `streamId` now? (engine.js context:
   * `clean`; memory.js: what she may look up in it.) */
  cleanOut(capabilityId, streamId) {
    const out = this._initiative().out;
    return out?.clean === true && out.capabilityId === capabilityId && out.streamId === streamId;
  }

  /** Has the wake-up that is out had outside content before her? (engine.js context: `outside`.) */
  outsideOut() { return this._initiative().out?.afterRead === true; }

  /** The bridge's report about a wake-up, or null when `input.id` is not one. Reported once, like any request. */
  _wakeAck(capabilityId, input, now, state) {
    const own = this._initiative(), log = this._wakeLog(), wakeOutcome = WAKE_OUTCOMES.includes(input.outcome) || DROPPED.test(input.outcome);
    if (own.out?.id === input.id) {
      if (own.out.capabilityId !== capabilityId) fail('CONFLICT', 'Initiation is not out', 409);
      if (!wakeOutcome) fail('VALIDATION_ERROR', 'Unsupported wake outcome');
      this.#wakeEnd(own, log, input.outcome, now, state, this.worldStatus());
      this._saveInitiative(own); this._saveWakeLog(log); this._save(state);
      return { status: 'recorded' };
    }
    const entry = log.find(item => (item.type === 'wake' || item.type === 'work') && item.id === input.id);
    if (!entry) return null;
    if (entry.outcome === input.outcome) return { status: 'recorded', replayed: true };
    if (!entry.unreported || !wakeOutcome) fail('CONFLICT', 'Initiation was already reported', 409);
    // Closed for want of a report, and the report came after all (what she did in it is already in the entry; nobody
    // is reached out to from a wake-up that was closed this way).
    entry.outcome = input.outcome; entry.endedAt = now; delete entry.unreported;
    if (input.outcome === 'deferred:budget') { own.deferredDay = beijingDay(now); this._saveInitiative(own); }
    this._saveWakeLog(log);
    return { status: 'recorded' };
  }

  /** A conversation channel's credential, from inside the wake-up that is out on that channel (the model tool
   * `companion_self`): what she writes down for herself, and whom she wants to reach out to.
   * `{streamId,mood?,note?,reach?,…}`; the conversation must be the one the wake-up was handed out for. A mood (<=120
   * characters) and a note (<=400) pass the checks of a machine digest or are refused with the reason; they are read
   * by the operator's page and her next briefing (the mood) only. Each is kept with an ID of its own and with what
   * this wake-up's briefing showed (`shownIds`, IDs only), so a forget of any of that removes it.
   * `workspace` and `workspaceRead` are the executor's, from her own time only: what the workspace holds after a write
   * (workspace.js), and that she read a file of it holding outside content (`outside`) or without the mark `own` (`unmarked`).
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
    closed(input, ['streamId', 'mood', 'note', 'reach', 'activity', 'activityResult', 'workspace', 'workspaceRead', 'workspaceCleared', 'timer'], ['streamId']); identifier(input.streamId);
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
    if (input.workspace !== undefined && (input.workspace === null || typeof input.workspace !== 'object' || Array.isArray(input.workspace))) fail('VALIDATION_ERROR', 'workspace is a report');
    if (input.workspaceRead !== undefined) {
      closed(input.workspaceRead, ['outside', 'unmarked'], []);
      if (Object.values(input.workspaceRead).some(value => value !== true)) fail('VALIDATION_ERROR', 'workspaceRead is {outside?:true,unmarked?:true}');
    }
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
      const own = this._initiative(), out = own.out, now = this.now();
      if (!out || out.capabilityId !== capabilityId || out.streamId !== input.streamId) fail('CONFLICT', 'No wake-up is out for this conversation', 409);
      if (this.worldStatus().paused) fail('CONFLICT', 'World is paused', 409);
      // Her workspace and the workshop are there in her own time only. A clear the operator asked for (workspaceClearRequest) is
      // reported from whichever run carried it, with the report of what is left.
      const ownOnly = input.workspace !== undefined && input.workspaceCleared === undefined || input.workspaceRead !== undefined || input.activity?.action === 'make' || ['made', 'unmade'].includes(input.activityResult?.outcome);
      if (ownOnly && !out.clean) fail('CONFLICT', 'Not in her own time', 409);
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
      if (input.workspaceRead?.outside) out.afterRead = true;
      if (input.workspaceRead?.unmarked) out.unmarked = true;
      // What she writes down from here on rests on nothing of anybody: the mark by which a later own time may have it again.
      const clean = out.clean === true && !out.unmarked;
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
        if (!refused) this._putRecord(out.entityId, list, { id: randomUUID(), text: input[key].trim(), at: now, wakeId: out.id, cardId, ...(Array.isArray(out.shownIds) ? { shownIds: out.shownIds } : {}), ...(out.afterRead ? { afterRead: true } : {}), ...(clean ? { clean: true } : {}) });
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
          : action === 'make' ? null : action === 'search' ? (done.searches >= ACTIVITY.searchesPerWake ? 'wake_limit' : refusedSelfText(query, ACTIVITY.queryChars, { ...this.selfTextGuard(out.entityId, now), clean }))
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
            // `started` until the job is taken in (`_takeOwn`), which may be hours later: it carries what this
            // wake-up's briefing showed itself, so that a forget reaches it and what comes of it.
            result.activityId = randomUUID();
            this._putRecord(out.entityId, 'activities', { id: result.activityId, at: now, day: today, wakeId: out.id, cardId, kind: 'video', ...(clean ? { clean: true } : {}), ...(aboutId ? { about: aboutId } : {}), host: null, title: '', excerpt: '', status: 'started', ...(Array.isArray(out.shownIds) ? { shownIds: out.shownIds } : {}) });
          }
          else if (action === 'make') {
            // Handed to the workshop (its own limits are the executor's to meet): `started` until a later own time takes in
            // what came of it. It carries what this briefing showed, like a video.
            out.did.make = (out.did.make ?? 0) + 1;
            result.activityId = randomUUID();
            this._putRecord(out.entityId, 'activities', { id: result.activityId, at: now, day: today, wakeId: out.id, cardId, kind: 'workshop', ...(aboutId ? { about: aboutId } : {}), host: null, title: '', excerpt: '', status: 'started', ...(Array.isArray(out.shownIds) ? { shownIds: out.shownIds } : {}) });
          }
          else {
            out.did.read = ++done.reads; day.count++; own.activityDay = day;
            // Counted and listed from now on, whether or not the executor reports back: `started` until it does.
            result.activityId = randomUUID();
            this._putRecord(out.entityId, 'activities', { id: result.activityId, at: now, day: today, wakeId: out.id, cardId, kind: 'web', ...(aboutId ? { about: aboutId } : {}), host: webHost(url), title: '', excerpt: '', status: 'started' });
          }
          if (aboutId) this.#useSelfItem(out.entityId, aboutId, now, false);
        }
      }
      if (input.timer !== undefined) {
        const answer = this._setTimer(own, out, input.timer, now, cardId);
        result.timer = out.did.timer = answer.check;
        if (answer.nextAt !== undefined) result.timerNextAt = answer.nextAt;
      }
      if (input.activityResult !== undefined) {
        const { outcome } = input.activityResult, ended = ['made', 'unmade'].includes(outcome);
        // What the workshop ended was handed to it in an earlier own time.
        const found = this._record('activity', input.activityResult.id), record = found && (ended ? found.record.kind === 'workshop' : found.record.wakeId === out.id) && found.record.status === 'started' ? found.record : null;
        // A video goes on in the background: this only says whether it was started (`outcome`); what comes of it is taken in later.
        const fits = record && (ended || (record.kind === 'web' ? outcome === undefined : outcome === 'refused' || outcome === 'watching' && record.kind === 'video'));
        result.activityResult = fits ? 'recorded' : 'rejected:unknown';
        if (fits && outcome === 'refused') {
          // Not started: as if it had not been asked for.
          this._deleteRecords([record.id]);
          if (record.kind === 'workshop') { if (!--out.did.make) delete out.did.make; }
          else { if (own.videoDay?.day === record.day) own.videoDay.count--; out.activity.videos--; delete out.did.watch; }
          out.did.activityRefused = (out.did.activityRefused ?? 0) + 1;
        } else if (fits && outcome === 'unmade') this._putRecord(found.entityId, 'activities', { ...record, status: 'failed', code: input.activityResult.code, doneAt: now });
        else if (fits && outcome !== 'watching') {
          record.title = keptOutside(input.activityResult.title, ACTIVITY.titleChars); record.excerpt = keptOutside(input.activityResult.excerpt, ACTIVITY.excerptChars);
          record.status = 'done'; record.doneAt = now;
          this._putRecord(found.entityId, 'activities', record);
          if (record.about) this.#useSelfItem(out.entityId, record.about, now, true);
        }
      }
      this._saveInitiative(own);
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
    const own = this._initiative(), log = this._wakeLog();
    const hit = list => Array.isArray(list) && list.some(id => ids.has(id));
    const affected = new Set([...log.filter(entry => (entry.type === 'wake' || entry.type === 'work') && hit(entry.shownIds)).map(entry => entry.id), ...(own.out && hit(own.out.shownIds) ? [own.out.id] : [])]);
    const removed = kind => this.selfRecordList(kind).reverse().filter(item => affected.has(item.wakeId) || hit(item.shownIds)).map(recordId);
    const activityIds = this.selfRecordList('activity').reverse().filter(item => affected.has(item.wakeId) || ids.has(item.about) || hit(item.shownIds)).map(item => item.id);
    // Her timers set in an affected wake-up go the same way (`timerIds`, present only when there are any).
    const timerIds = (own.timers ?? []).filter(timer => affected.has(timer.wakeId) || hit(timer.shownIds)).map(timer => timer.id);
    return { wakeIds: [...affected], moodIds: removed('mood'), noteIds: removed('essay'), ...(activityIds.length ? { activityIds } : {}), ...(timerIds.length ? { timerIds } : {}), ...this.#blankReasons(own, log, this._state(), affected, false) };
  }

  /** The same, done: what `forgetInitiative` named is removed, inside the forget's transaction (memory.js `forgetApply`). */
  forgetInitiativeApply(found) {
    const own = this._initiative(), log = this._wakeLog(), state = this._state();
    this.#blankReasons(own, log, state, new Set(found.wakeIds), true);
    this._deleteRecords([...found.moodIds, ...found.noteIds, ...(found.activityIds ?? [])]);
    if (own.watched) own.watched = own.watched.filter(item => !found.activityIds?.includes(item.activityId));
    if (found.timerIds?.length) own.timers = (own.timers ?? []).filter(timer => !found.timerIds.includes(timer.id));
    // Her conversation is retired by every forget, and with it the content service's jobs in it: what is still being watched ends here. What the workshop is still making is kept no record of either.
    for (const row of this.store.db.prepare("SELECT entity_id AS entityId,body FROM memory_items WHERE person_id=? AND collection='notes' AND kind='activity' AND json_extract(body,'$.activity') IN ('video','workshop') AND json_extract(body,'$.status')='started'").all(SELF_PERSON)) {
      this._putRecord(row.entityId, 'activities', { ...recordOf(JSON.parse(row.body)), status: 'failed', code: 'interrupted' });
    }
    this._saveInitiative(own); this._saveWakeLog(log); this._save(state);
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
        this._close(item, 'dropped:forgotten', now);
        const shown = log.find(entry => entry.type === 'wake' && entry.id === item.wakeId)?.reach?.find(entry => entry.initiationId === item.id);
        if (shown) shown.outcome = item.outcome;
      }
      // The reason a request of an earlier release carries: of an affected wake-up, and of a closed request whose wake-up is no longer in
      // the log (what it was shown cannot be told any more; nothing reads the reason of a closed request).
      if (typeof item.reason === 'string' && (affected.has(item.wakeId) || item.status === 'closed' && !known.has(item.wakeId))) { delete item.reason; item.reasonErased = true; }
    }
    return result;
  }
}
