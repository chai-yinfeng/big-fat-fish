// What the operator's console shows and changes of all this (map: initiations.js): the inbox of each person, the wake log, her
// records, the settings; also what the room shows of her. Nothing here hands a request out.
import { AuthorityError, closed, enumeration, fail, identifier } from './identity.js';
import { opaquePerson } from './context.js';
import { roomProjection } from './room.js';
import { DEFAULT_CARD_ID } from './cards.js';
import { TIMED_SQL, intentState } from './intents.js';
import { ACTIVITY, REACH, SELF_PERSON, WAKE, beijingDay } from './wake.js';
import { WakeupDomain } from './wakeups.js';
import { FUSE_MAX, INITIATION, INBOX_RULES, validJob, OWNER, recordId, clock, validNight } from './initiative-state.js';

const MINUTE = 60000, DAY = 24 * 3600000;
/** Settled timed intents the operator's page still lists, by days since they were settled. */
const TIMED_VIEW_DAYS = 7;
/** Her moods and notes by the names the operator's routes use -> the kind of their rows (self-records.js). */
const RECORD_KINDS = Object.freeze({ mood: 'mood', note: 'essay' });
/** The kinds the owner's delete names: a mood or a note (refused there: a forget removes it), and a page she read on
 * her own (an activity record). */
const DELETABLE_KINDS = Object.freeze([...Object.keys(RECORD_KINDS), 'activity']);
/** The operator's pages of her records: moods and notes (each), the wake log, and activities, newest first. */
export const SELF_PAGE = Object.freeze({ records: 50, log: 200, activities: 50, max: 200 });

export class InitiativeViewDomain extends WakeupDomain {
  _view(item) {
    return { id: item.id, kind: item.kind, source: item.source, person: opaquePerson(item.personId), owner: item.personId === OWNER, status: item.status, outcome: item.outcome ?? null, createdAt: item.createdAt, issuedAt: item.issuedAt ?? null, endedAt: item.endedAt ?? null, ...(item.mergedInto ? { mergedInto: item.mergedInto } : {}) };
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
    const asleep = this._asleepStored(this._initiative(), now);
    for (const [index, item] of open.entries()) {
      const morning = item.kind === 'morning', refused = morning ? this._morningRefusal(item, now) : this._refusal(item, world, now);
      const rule = item.status === 'issued' ? 'out' : refused?.slice('dropped:'.length) ?? (morning ? this._morningHold(item, world, now) : asleep && item.kind !== 'notice' && item.kind !== 'timed' ? 'asleep' : null) ?? holding(item.capabilityId, index);
      // A morning request names a conversation: its person is whoever that conversation is bound to now (a merge moves it).
      const personId = morning ? this._streamPerson(item.capabilityId, item.streamId) ?? item.personId : item.personId;
      add(personId, { id: item.id, kind: item.kind, source: item.source, status: item.status, rule, createdAt: item.createdAt, expiresAt: item.expiresAt ?? null, ...(item.mergedInto ? { mergedInto: item.mergedInto } : {}) });
    }
    const channels = this.store.db.prepare("SELECT s.capability_id AS id FROM streams s JOIN capabilities c ON c.id=s.capability_id AND c.policy='conversation.v1' WHERE s.stream_id=?");
    for (const job of Array.isArray(jobs) ? jobs.filter(validJob) : []) {
      if (state.items.some(item => item.jobRef === job.id) || typeof job.scope.personId !== 'string' || job.scope.personId === SELF_PERSON) continue;
      const bound = typeof job.scope.streamId === 'string' ? channels.all(job.scope.streamId).map(row => row.id) : [];
      const refused = bound.length === 1 ? this._jobRefusal(job, bound[0]) : 'dropped:target', hold = refused ? null : this._jobHold(job, world, now);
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
    const now = this.now(), own = this._initiative();
    const lastAts = this.store.db.prepare("SELECT json_extract(body,'$.at') AS at,json_extract(body,'$.role') AS role FROM observations ORDER BY rowid DESC LIMIT 64").all().filter(row => row.role === 'assistant').map(row => row.at);
    return roomProjection({ now, paused: this.worldStatus().paused, quiet: { now: this._asleepStored(own, now), since: own.sleep?.fellAt }, jobs: listing?.jobs, lastAts });
  }

  /** Operator only: the newest requests and how each ended. Opaque labels and times, no text, no account.
   * Reading it also closes what can no longer go out, so the list never shows a dead request as waiting. */
  initiationLog() {
    return this.store.transaction(() => {
      const state = this._state(), stored = JSON.stringify(state), now = this.now();
      this._settle(state, this.worldStatus(), now);
      if (JSON.stringify(state) !== stored) this._save(state);
      return {
        deferredAt: state.deferredAt ?? null,
        items: state.items.map(item => this._view(item)).reverse(),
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
        const stored = this._wakeSettings(this._initiative());
        plan = { count: input.wake.count ?? stored.count, from: input.wake.from === undefined ? stored.from : minuteOf(input.wake.from), to: input.wake.to === undefined ? stored.to : minuteOf(input.wake.to) };
        if (plan.to - plan.from < plan.count) fail('VALIDATION_ERROR', 'from must come before to');
        const { ownCount } = input.wake;
        if (ownCount !== undefined && !(Number.isInteger(ownCount) && ownCount >= 0 && ownCount <= plan.count)) fail('VALIDATION_ERROR', 'ownCount is out of range');
      }
      if (['sleepAt', 'wakeAt'].some(key => input.wake[key] !== undefined)) {
        const stored = this._sleepSettings(this._initiative());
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
      const own = this._initiative();
      if (input.wake) {
        const { enabled, count, from, to } = this._wakeSettings(own), ownCount = input.wake.ownCount ?? own.wake?.ownCount, stored = own.wake?.sleepAt === undefined ? {} : this._sleepSettings(own);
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
          const entityId = this._recentStream(OWNER)?.entityId, known = new Map((entityId ? this._people(entityId) : []).map(personId => [opaquePerson(personId), personId]));
          for (const [label, enabled] of Object.entries(reach.people)) {
            if (!known.has(label)) fail('VALIDATION_ERROR', 'Unknown person');
            ((stored.people ||= {})[known.get(label)] ||= {}).enabled = enabled;
          }
        }
      }
      if (input.wake || reach) this._saveInitiative(own);
      const wake = this._wakeSettings(own);
      return {
        ...(input.wake ? { wake: { enabled: wake.enabled, count: wake.count, ownCount: wake.ownCount, from: clock(wake.from), to: clock(wake.to) } } : {}), ...(night ? { sleep: this._sleepClock(own) } : {}), ...(reach ? { reach: this.#reachView(own, now) } : {}),
      };
    });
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
      const own = this._initiative();
      // Already gone: the page is out of date.
      if (!this._record('activity', input.id)) fail('CONFLICT', 'Record not found', 409);
      this._deleteRecords([input.id]);
      if (own.watched) own.watched = own.watched.filter(item => item.activityId !== input.id);
      this._saveInitiative(own);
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
      const own = this._initiative(), now = this.now();
      own.manualAt = now;
      this._saveInitiative(own);
      return { scheduledAt: now, blocked: !this._wakeSettings(own).enabled ? 'off' : this._wakeBlocked(own, this.worldStatus(), now, this._asleepStored(own, now)) };
    });
  }

  /** Operator only: clear her workspace (workspace.js). Only asked for here (`workspaceClear.requestedAt`; asked again, the
   * same request): the next wake-up handed out carries `workspaceClear`, the executor empties the
   * workspace before that run and reports what it removed (selfRecord `workspaceCleared`), and only then is the request
   * gone. Refused (`workspace_unavailable`) while no executor has ever reported a workspace: Authority cannot see the
   * executor's operator/workspace.json, and that report is its only sign that one is there. */
  workspaceClearRequest(input = {}) {
    closed(input, [], []);
    return this.store.transaction(() => {
      const own = this._initiative(), now = this.now();
      if (!own.workspace) throw Object.assign(new AuthorityError('CONFLICT', 'No workspace has been reported', 409), { reason: 'workspace_unavailable' });
      if (!own.workspaceClear) {
        own.workspaceClear = { requestedAt: now };
        this._saveInitiative(own);
        this.store.audit({ type: 'workspace.clear-requested', at: now });
      }
      return { requestedAt: own.workspaceClear.requestedAt };
    });
  }

  /** What the operator sees of the two switches and of each person (opaque labels, times and counts; no text). */
  #reachView(own, now) {
    const settings = this._reachSettings(own), entityId = this._recentStream(OWNER)?.entityId, open = entityId ? this.openIntentCounts({ entityId }) : {};
    return {
      enabled: settings.enabled, recentMinutes: settings.recentMs / MINUTE, fuses: settings.fuses, perWake: REACH.perWake,
      people: (entityId ? this._people(entityId) : []).map(personId => {
        const stats = this._personStats(own, entityId, personId, now);
        return { person: opaquePerson(personId), owner: personId === OWNER, enabled: this._switchOn(own, personId), lastAt: stats.lastAt, reachedAt: stats.reachedAt, unanswered: stats.unanswered, reached7: stats.reached7, openIntents: open[personId] ?? 0 };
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
    const own = this._initiative(), log = this._wakeLog(), now = this.now(), settings = this._wakeSettings(own);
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
      sleep: { ...this._sleepClock(own), ...this._sleepView(own, now) },
      reach: this.#reachView(own, now), fuse: own.fuse?.day === beijingDay(now) ? { name: own.fuse.name, at: own.fuse.at } : null,
      nextAt: settings.enabled && Number.isSafeInteger(own.nextAt) && Number.isSafeInteger(own.slotAt) ? own.nextAt : null, lastWakeAt: own.lastWakeAt ?? null, out: own.out ? { id: own.out.id, issuedAt: own.out.issuedAt, ...(own.out.clean ? { clean: true } : {}) } : null,
      wokeToday: this._wokeToday(log, now), moods: moods.slice(0, limit), notes: notes.slice(0, limit),
      // Each person's inbox (`jobs`: the content service's untold list, when the operator route could ask for it).
      inbox: this.#inbox(this._state(), jobs, this.worldStatus(), now), rules: INBOX_RULES,
      // Her workspace as the executor last reported it (workspace.js; sizes, names and times only).
      workspace: own.workspace ?? null,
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
