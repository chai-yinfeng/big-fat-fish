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
// - `timed` (`source: 'promise'`): a timed intent of a person whose time has come: timed.js.
// A third kind is handed out through the same `next` and reported through the same `ack`, and reaches nobody:
// - `wake`: her private wake-up (wakeups.js, wake.js). It runs in her own conversation, sends nothing, and is kept apart from the
//   requests above (metadata keys 'initiative' and 'initiative.log').
// The domain is one object in six files, each a class on top of the one before (a leading `_`: shared between them, no
// route calls it):
//   initiative-state.js  what is stored, its settings, whom she may reach, her fuse, the owner's notices
//   night.js             her sleep and the morning turns
//   timed.js             timed intents and her own timers
//   wakeups.js           her private wake-ups, her own time among them, and what she does in one
//   initiative-view.js   what the operator's console reads and sets, and the room
//   initiations.js       this file: the scheduler and the inbox (register, hand out, merge, carry, report)
import { randomUUID } from 'node:crypto';
import { capability, closed, fail, identifier } from './identity.js';
import { SELF_PERSON, WAKE_OUTCOMES, beijingDay, renderReachEvent } from './wake.js';
import { InitiativeViewDomain } from './initiative-view.js';
import { INITIATION, validJob, DROPPED, OWNER } from './initiative-state.js';
export { INITIATION, INBOX_RULES } from './initiative-state.js';

/** How a fetched request may end, as the bridge reports it; besides these, `dropped:<reason>`. */
// `reminded`: a timed turn on time ended with the bridge's fixed line, delivered (she did not speak).
export const INITIATION_OUTCOMES = Object.freeze(['sent', 'partial', 'unknown', 'failed', 'declined', 'deferred:budget', 'carried', 'reminded']);
/** A finished job with one of these outcomes is settled: she was told (or may have been), or it can never be told.
 * Any other outcome means nothing reached her or the person, and the result still rides on the person's next message. */
const SETTLED = ['sent', 'partial', 'unknown', 'declined', 'carried', 'dropped:target', 'dropped:epoch', 'dropped:forgotten'];

export class InitiationDomain extends InitiativeViewDomain {
  // What the content service is to be told about its finished jobs (handed out, settled, carry-only). The transport
  // drains it after each call; a report that is lost is made again when the job is next listed.
  _notices = [];
  drainJobNotices() { return this._notices.splice(0); }

  /** Closes what can no longer go out: a waiting request that is refused now, and a fetched request without a
   * report (its delivery is unknown, and it is never handed out again). */
  _settle(state, world, now) {
    for (const item of state.items) {
      if (item.status === 'issued' && now - item.issuedAt >= INITIATION.reportMs) { this._close(item, 'unknown', now); item.unreported = true; if (item.jobRef) this._notices.push({ id: item.jobRef, state: 'closed', outcome: 'unknown' }); }
      else if (item.status === 'waiting') { const refusal = item.kind === 'morning' ? this._morningRefusal(item, now) : this._refusal(item, world, now); if (refusal) this._close(item, refusal, now); }
      else continue;
      if (item.status === 'closed' && item.source === 'reach') this._reachEnded(state, item, now, world);
      if (item.status === 'closed' && item.intentId) this._timedEnded(item, now);
    }
  }

  /** Why a waiting request may not go out now (`dropped:<reason>`), or null. */
  _refusal(item, world, now) {
    // Paused now, or paused and resumed since it was registered: nothing is made up for afterwards.
    if (world.paused || world.revision !== item.worldRevision) return 'dropped:paused';
    if (item.kind === 'timed') return this._timedRefusal(item, now);
    if (now >= item.expiresAt) return 'dropped:expired';
    // Only a proactive request or a notice ever waits here; a completion is created handed out, under its own rule below.
    const reach = item.kind === 'proactive' && item.source === 'reach';
    if (item.kind !== 'proactive' && item.kind !== 'notice') return 'dropped:target';
    // The operator's poke and a notice go to the owner only; a request from a wake-up goes to the person she named.
    // Either way: the private conversation that person last spoke in, as Authority's own bindings stand now.
    if (!reach && item.personId !== OWNER) return 'dropped:target';
    const target = this._recentStream(item.personId);
    if (!target || target.capabilityId !== item.capabilityId || target.streamId !== item.streamId || target.entityId !== item.entityId) return 'dropped:target';
    if (this.streamEpoch(this.entity(item.entityId), item.capabilityId, item.streamId) !== item.memoryEpoch) return 'dropped:epoch';
    if (item.kind === 'notice') return null;
    // The forced rules of reaching out, as they stand now (a switch turned off meanwhile, a fuse hit, the daily spend cap).
    if (reach) { const refused = this._reachRefusal(this._initiative(), item.entityId, item.personId, now); if (refused) return `dropped:${refused}`; }
    // The person has spoken since: their message gets an ordinary reply instead.
    if (this.store.db.prepare("SELECT 1 FROM observations WHERE capability_id=? AND stream_id=? AND rowid>? AND json_extract(body,'$.role')='user' LIMIT 1").get(item.capabilityId, item.streamId, item.afterRow)) return 'dropped:person_spoke';
    return null;
  }

  /** Why a finished job can never be told (`dropped:<reason>`), or null. The target is the conversation the job was
   * registered in, held against Authority's own bindings now: still bound on `capabilityId`, still private, still the
   * same person and entity, an account of that person still bound on that channel, the same memory epoch, and the
   * message that asked for the job (when one did) not forgotten. */
  _jobRefusal(job, capabilityId) {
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
  _jobHold(job, world, now) {
    if (world.paused || world.revision !== job.worldRevision) return 'dropped:paused';
    // (One of a `quiet` timed intent still open is told however late: nobody would hear of it otherwise.)
    if (now - job.endedAt >= INITIATION.completionMs && !this.#jobIntent(job, now)?.body.quiet) return 'dropped:expired';
    return null;
  }

  /** The timed intent a job was handed over for (`source.intentId`, put there by the server, see `requestIntent`), as it
   * stands: still that person's and open. Null otherwise: the job is then told like any other. */
  #jobIntent(job, now) { return typeof job.source?.intentId === 'string' ? this._openIntent(job.source.intentId, job.scope.personId, now) : null; }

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
      if (items.some(item => item.status !== 'closed')) { this._notices.push({ id: job.id, state: 'issued' }); continue; }
      if (settled) { this._notices.push({ id: job.id, state: 'closed', outcome: settled.outcome }); continue; }
      const refusal = bound.length === 1 ? this._jobRefusal(job, capabilityId) : 'dropped:target';
      if (refusal) { this._notices.push({ id: job.id, state: 'closed', outcome: refusal }); continue; }
      untold.push(job);
    }
    return untold;
  }

  /** A finished job is handed out: from here on it is never offered again. */
  #issue(state, job, capabilityId, now, carried, mergedInto = null) {
    const item = {
      id: randomUUID(), kind: 'completion', source: 'job', capabilityId, streamId: job.scope.streamId, personId: job.scope.personId, entityId: job.scope.entityId,
      memoryEpoch: job.scope.memoryEpoch, jobRef: job.id, keepUntil: job.expiresAt, ...(this.#jobIntent(job, now) ? { intentId: job.source.intentId } : {}), ...(carried ? { carried: true } : {}), ...(mergedInto ? { mergedInto } : {}), createdAt: now, issuedAt: now, expiresAt: now + INITIATION.ttlMs, status: 'issued',
    };
    state.items.push(item); this._notices.push({ id: job.id, state: 'issued' });
    return { id: item.id, kind: item.kind, streamId: item.streamId, memoryEpoch: item.memoryEpoch, expiresAt: item.expiresAt, jobRef: item.jobRef, ...(carried ? { carried: true } : {}), ...(mergedInto ? {} : this._aboutIntents([item], now)) };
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
      const state = this._state(), world = this.worldStatus(), now = this.now();
      this._settle(state, world, now);
      const target = this._recentStream(OWNER);
      if (!target) fail('CONFLICT', 'Bind the owner before initiating', 409);
      const open = state.items.find(item => item.status !== 'closed' && item.source === 'poke');
      if (open) { this._save(state); return { ...this._view(open), already: true }; }
      const item = {
        id: randomUUID(), kind: 'proactive', source: 'poke', capabilityId: target.capabilityId, streamId: target.streamId, personId: OWNER, entityId: target.entityId,
        memoryEpoch: this.streamEpoch(this.entity(target.entityId), target.capabilityId, target.streamId), worldRevision: world.revision,
        afterRow: this.store.db.prepare('SELECT MAX(rowid) AS n FROM observations').get().n ?? 0, createdAt: now, expiresAt: now + INITIATION.ttlMs, status: 'waiting',
      };
      const refusal = this._refusal(item, world, now);
      if (refusal) this._close(item, refusal, now);
      state.items.push(item);
      this._save(state);
      return this._view(item);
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
      const state = this._state(), stored = JSON.stringify(state), world = this.worldStatus(), now = this.now();
      // Timed intents whose time has come: a request each (before her night is settled: a `stay` one keeps her up).
      this._timedDue(state, world, now);
      // Her night first: it may end now (and leave her morning requests in `state`), or begin.
      const asleep = this._sleepNow(state, now);
      this._settle(state, world, now);
      this._takeOwn(jobs, now);
      let initiation = null, reason = world.paused ? 'paused' : 'idle';
      // A finished job she may not start a turn about now becomes carry-only, whether or not anything is handed out.
      // Asleep: none is looked at (each stays as it is; past INITIATION.completionMs it rides on the next turn).
      const ready = asleep ? [] : this.#untold(state, jobs, capabilityId).filter(job => job.notice !== 'carry').filter(job => {
        const hold = this._jobHold(job, world, now);
        if (hold) this._notices.push({ id: job.id, state: 'carry', outcome: hold });
        return !hold;
      });
      if (state.items.some(item => item.status === 'issued' && item.capabilityId === capabilityId)) reason = 'busy';
      else {
        // Asleep, only a fixed notice to the owner goes out; a morning request waits for its summary and through a pause.
        // A timed turn is not held by her night, and goes before anything else that waits.
        const ripe = entry => entry.status === 'waiting' && entry.capabilityId === capabilityId && (entry.kind === 'notice' || entry.kind === 'timed' || !asleep) && (entry.kind !== 'morning' || !this._morningHold(entry, world, now));
        const item = state.items.find(entry => entry.kind === 'timed' && ripe(entry)) ?? state.items.find(ripe);
        if (item?.kind === 'morning') initiation = this._morningOut(state, item, now);
        else if (item?.kind === 'timed') initiation = this._timedOut(item, now);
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
            const own = this._initiative(), made = item.file && !own.workspaceClear ? own.workspace?.list?.find(file => file.own === true && file.path === item.file) : null;
            initiation.event = renderReachEvent({ about: item.about ? this.readableBy(item.entityId, item.personId, item.about) : null, made: made?.path ?? null, intents, stats: this._personStats(this._initiative(), item.entityId, item.personId, now), now });
            // Merged with finished jobs of the same conversation, the turn is no longer light: it answers what the
            // person asked for, as a completion's turn does.
            const jobRefs = input.merge === true ? this.#merge(state, item, ready, capabilityId, now) : [];
            if (jobRefs.length) { item.jobRefs = jobRefs; initiation.jobRefs = jobRefs; Object.assign(initiation, this._aboutIntents(state.items.filter(entry => entry.mergedInto === item.id), now)); } else initiation.light = true;
          }
        } else if (ready.length) {
          initiation = this.#issue(state, ready[0], capabilityId, now, false);
          if (input.merge === true) {
            const primary = state.items.at(-1), jobRefs = this.#merge(state, primary, ready.slice(1), capabilityId, now);
            if (jobRefs.length) { primary.jobRefs = jobRefs; initiation.jobRefs = [primary.jobRef, ...jobRefs]; Object.assign(initiation, this._aboutIntents([primary, ...state.items.filter(entry => entry.mergedInto === primary.id)], now)); }
          }
        }
        // Nothing for anybody: her own wake-up may be due (a request to a person always goes first).
        else {
          const wake = this._wakeNext(capabilityId, { busy: input.busy === true, world, now, state, asleep, videos: ownVideos > 0 });
          if (wake === 'out') reason = 'busy'; else if (wake) initiation = wake;
        }
      }
      // An idle poll writes nothing.
      if (JSON.stringify(state) !== stored) this._save(state);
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
      const state = this._state(), stored = JSON.stringify(state), world = this.worldStatus(), now = this.now();
      if (input.night === true && !world.paused) {
        this._sleepNow(state, now); this._settle(state, world, now);
        const morning = state.items.find(item => item.kind === 'morning' && item.status === 'waiting' && item.capabilityId === capabilityId && item.streamId === input.streamId);
        const initiation = morning ? this._morningOut(state, morning, now, true) : null;
        if (initiation) { this._save(state); return { initiation }; }
      }
      const job = this.#untold(state, jobs, capabilityId).find(entry => entry.scope.streamId === input.streamId);
      const initiation = job && !world.paused ? this.#issue(state, job, capabilityId, now, true) : null;
      if (JSON.stringify(state) !== stored) this._save(state);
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
      const state = this._state(), now = this.now(), item = state.items.find(entry => entry.id === input.id);
      const wake = item ? null : this._wakeAck(capabilityId, input, now, state);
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
        this._close(ended, input.outcome, now); delete ended.unreported;
        if (ended.intentId) this._timedEnded(ended, now);
        if (ended.jobRef) this._notices.push({ id: ended.jobRef, state: SETTLED.includes(input.outcome) ? 'closed' : 'carry', outcome: input.outcome });
      }
      // The gateway's spend cap refused the run (it stops this kind of work first): recorded, nothing is retried.
      if (input.outcome === 'deferred:budget') state.deferredAt = now;
      if (item.source === 'reach') this._reachEnded(state, item, now, this.worldStatus());
      this._save(state);
      return { status: 'recorded' };
    });
  }
}
