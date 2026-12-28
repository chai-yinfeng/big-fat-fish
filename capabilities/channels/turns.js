// When a channel bridge runs a turn: the part the QQ and WeChat bridges share. One serial queue per conversation, at
// most `concurrency` turns at once across conversations, at most `streamQueueLimit` turns queued per conversation, and
// the burst of a person's messages in quick succession answered by one turn (the numbers are the bridge's pacing:
// capabilities/qq/pacing.js). Also shared: the turn lease Authority holds per person (one turn of a person at a time
// across channels: authority/src/turns.js), and the messages received but not yet answered, kept on disk until their
// turn ends so that a restart answers them instead of dropping them. What is the channel's own (how a message is read,
// sent, worded) stays in its bridge.
//
// The bridge is the host: its `pacing`, `clock`, `sleep`, `setTimer`, `clearTimer`, `authority`, `log` and `save` are
// read at the moment they are needed, so a test that replaces one on the bridge changes them here too.
import fs from 'node:fs';
import path from 'node:path';
import { TURN_LEASE_TTL_MS } from '../../authority/src/turns.js';
import { typedLength } from '../conversation/executor.js';

/** How many turns in a row of one conversation may be stopped because the person said more before the reply went out;
 * the next one is sent all the same (and the ceiling record `<channel>.newer_retries` says so). */
export const NEWER_RETRIES = 2;
/** A message received longer ago than this when the bridge starts again is not answered (its record: `interrupted`). */
export const RECOVER_MS = 10 * 60000;
/** Where a bridge keeps the messages it has not answered yet: beside its state file (dispatch.json ->
 * dispatch.pending.json). */
export const pendingFileOf = stateFile => stateFile.replace(/\.json$/, '') + '.pending.json';
/** Her morning turn as Authority hands it out (authority/src/initiations.js, kind `morning`, also riding on a turn of
 * the person: `carried`): the executor input it makes (`{text, queryText?, typedChars?, evidence}`, without the `morning` flag), or
 * null when it is not one. `typedChars`: of the shown messages, by where Authority says they stand and which were typed
 * (`night.shown`; left out when it does not say). Every evidence ref is a message of the person. */
export function morningInput(initiation) {
  const { text, queryText, evidence } = initiation ?? {};
  if (initiation?.kind !== 'morning' || typeof text !== 'string' || !text || text.length > 12000 || queryText !== undefined && (typeof queryText !== 'string' || !queryText.trim() || queryText.length > 512)) return null;
  if (!Array.isArray(evidence) || !evidence.length || evidence.length > 8 || evidence.some(item => typeof item?.ref !== 'string' || !item.ref || item.ref.length > 256 || typeof item.eventId !== 'string' || !item.eventId || item.eventId.length > 256 || item.role !== 'user')) return null;
  const shown = initiation.night?.shown, placed = Array.isArray(shown) && shown.length === evidence.length && shown.every(row => Number.isSafeInteger(row?.at) && Number.isSafeInteger(row.length) && typeof row.typed === 'boolean');
  return { text, ...(queryText === undefined ? {} : { queryText }), ...(placed ? { typedChars: shown.reduce((total, { at, length, typed }) => total + (typed ? typedLength(text.slice(at, at + length)) : 0), 0) } : {}), evidence: evidence.map(({ ref, eventId, role }) => ({ ref, eventId, role })) };
}

export class TurnQueue {
  /** host: the bridge. concurrency: turns at once. streamQueueLimit: turns queued per conversation (`full`).
   * limits: what one burst may hold besides pacing.burstMaxMessages (`media`, `chars`). measure(entry): how much a
   * message adds to its burst (`{ media, chars }`). pendingFile: the messages not answered yet (pendingFileOf). */
  constructor(host, { concurrency, streamQueueLimit, limits, measure, pendingFile }) {
    Object.assign(this, { host, concurrency, streamQueueLimit, limits, measure, pendingFile });
    // One serial queue per conversation, at most `concurrency` conversations at once.
    this.streams = new Map(); this.active = 0; this.waiting = [];
    // Per conversation, the burst of the person's messages not yet taken by a turn (see gather).
    this.bursts = new Map();
    // The lease each conversation holds while its turn runs (in memory only).
    this.leases = new Map();
    // Bursts queued but not started yet, per conversation (a burst closed for its size leaves `bursts` at once).
    this.unstarted = new Map();
    // Per conversation, how many turns in a row were stopped before sending because the person said more (newer).
    this.newerDrops = new Map();
    // The messages not answered yet, by request id: { event (the channel's raw event), receivedAt }. Private text: the
    // file is the bridge's own (0600), written whole, and an entry goes as soon as its turn has ended, whatever the end.
    this.pending = {};
    if (pendingFile) { try { const value = JSON.parse(fs.readFileSync(pendingFile, 'utf8')); if (value && typeof value === 'object' && !Array.isArray(value)) this.pending = value; } catch {} }
    // What a restart takes up again (resume), and the request ids that may still be taken although they have a record.
    this.recoverable = []; this.resuming = new Set();
  }
  /** Turns queued or running in this conversation. */
  queued(streamId) { return this.streams.get(streamId)?.queued ?? 0; }
  /** The conversation has as many turns queued as it may. */
  full(streamId) { return this.queued(streamId) >= this.streamQueueLimit; }
  /** Anything queued, running or gathering here. */
  busy() { return this.active > 0 || this.waiting.length > 0 || this.streams.size > 0 || this.bursts.size > 0; }
  /** Run `job` after earlier jobs of the same conversation, holding one of `concurrency` slots. `gate` (a group
   * turn's): what the job passes before it takes a slot. `lease`: `{ requestId }` waits for the person's turn lease
   * first (acquire; waiting holds no slot), `{ leaseId }` is one taken already (tryLease); either is ended when the job
   * has ended. */
  enqueue(streamId, job, gate, lease) {
    let lane = this.streams.get(streamId);
    if (!lane) { lane = { tail: Promise.resolve(), queued: 0 }; this.streams.set(streamId, lane); }
    lane.queued++;
    const task = lane.tail.then(async () => {
      const leaseId = lease?.requestId ? await this.acquire(streamId, typeof lease.requestId === 'function' ? lease.requestId() : lease.requestId) : lease?.leaseId ?? null;
      if (leaseId) this.leases.set(streamId, leaseId);
      // The lease is renewed as the job starts (it may have waited for a slot).
      const run = async () => { await this.renew(streamId); return job(); };
      try { return await (gate ? gate(() => this.slot(run)) : this.slot(run)); }
      finally { if (leaseId) { if (this.leases.get(streamId) === leaseId) this.leases.delete(streamId); await this.end(leaseId); } }
    });
    lane.tail = task.catch(() => {}).finally(() => { lane.queued--; if (!lane.queued && this.streams.get(streamId) === lane) this.streams.delete(streamId); });
    return task;
  }
  async slot(job) {
    if (this.active >= this.concurrency) await new Promise(resolve => this.waiting.push(resolve)); else this.active++;
    // A released slot is handed directly to the next waiter, so `active` never overshoots.
    try { return await job(); } finally { const next = this.waiting.shift(); if (next) next(); else this.active--; }
  }
  /** Adds a message to its conversation's burst; resolves when the turn that answers the burst has ended. The burst
   * waits for the person to be quiet for burstQuietMs (each message restarts the wait), at most burstMaxWaitMs after its
   * first message, then queues one turn in the conversation's queue. Until that turn starts (e.g. while an earlier turn
   * of the conversation is still running, or while it waits for the person's lease) later messages still join it; once
   * it has started they begin the next burst. A message that would make the burst too big (`max`, `limits`) closes it
   * and begins the next one. `run`: the turn. `gate`: what the turn passes before it takes a slot (a group's). `lease`:
   * whether the turn waits for the person's turn lease (a group's does not: a group is nobody's). */
  gather(streamId, entry, { max = this.host.pacing.burstMaxMessages, run, gate, lease = true } = {}) {
    let burst = this.bursts.get(streamId);
    const { media = 0, chars = 0 } = this.measure(entry);
    if (burst && (burst.entries.length >= max || burst.media + media > this.limits.media || burst.chars + chars > this.limits.chars)) { this.bursts.delete(streamId); if (!burst.queued) this.flush(streamId, burst); burst = null; }
    if (!burst) {
      burst = { entries: [], media: 0, chars: 0, firstAt: this.host.clock(), timer: null, queued: false, run, gate, lease };
      burst.done = new Promise((resolve, reject) => { burst.resolve = resolve; burst.reject = reject; });
      this.bursts.set(streamId, burst);
    }
    burst.entries.push(entry); burst.media += media; burst.chars += chars;
    if (!burst.queued) {
      if (burst.timer !== null) this.host.clearTimer(burst.timer);
      const pacing = this.host.pacing, wait = Math.max(0, Math.min(pacing.burstQuietMs, burst.firstAt + pacing.burstMaxWaitMs - this.host.clock()));
      burst.timer = this.host.setTimer(() => this.flush(streamId, burst), wait);
    }
    return burst.done;
  }
  flush(streamId, burst) {
    if (burst.queued) return;
    if (burst.timer !== null) { this.host.clearTimer(burst.timer); burst.timer = null; }
    burst.queued = true;
    if (!this.unstarted.has(streamId)) this.unstarted.set(streamId, new Set());
    this.unstarted.get(streamId).add(burst);
    this.enqueue(streamId, () => {
      if (this.bursts.get(streamId) === burst) this.bursts.delete(streamId);
      this.unstarted.get(streamId)?.delete(burst); if (!this.unstarted.get(streamId)?.size) this.unstarted.delete(streamId);
      return burst.run(burst.entries.sort((a, b) => a.arrival - b.arrival));
    }, burst.gate, burst.lease ? { requestId: () => burst.entries.at(-1).requestId } : undefined).then(burst.resolve, burst.reject);
  }
  // ---- Before a reply goes out: has the person said more? ----
  /** A message of the person waits in this conversation that no running turn has taken (gathering, or queued behind
   * the running turn). A poke is not words and does not count. */
  newerWaiting(streamId) {
    const said = burst => burst.entries.some(entry => !entry.message?.poke);
    const gathering = this.bursts.get(streamId);
    return Boolean(gathering && said(gathering)) || [...(this.unstarted.get(streamId) ?? [])].some(said);
  }
  /** How many turns of this conversation in a row were stopped for newer messages (NEWER_RETRIES: then one goes). */
  newerCount(streamId) { return this.newerDrops.get(streamId) ?? 0; }
  /** A turn of this conversation ended: stopped for newer messages (counted) or any other way (the count starts over). */
  newerEnded(streamId, stopped) {
    if (stopped) { this.newerDrops.set(streamId, this.newerCount(streamId) + 1); while (this.newerDrops.size > 200) this.newerDrops.delete(this.newerDrops.keys().next().value); }
    else this.newerDrops.delete(streamId);
  }
  // ---- The turn lease (authority/src/turns.js). Authority unreachable, or a fake without it: the turn runs as it
  // always did, nothing is dropped for it. ----
  /** One ask. -> Authority's answer, or null when it could not be asked. */
  async begin(streamId, requestId) {
    if (typeof this.host.authority?.turnBegin !== 'function') return null;
    try { const answer = await this.host.authority.turnBegin({ streamId, requestId }); return typeof answer?.granted === 'boolean' ? answer : null; }
    catch { return null; }
  }
  /** Waits for the person's lease: asks again after Authority's retryAfterMs, for at most one lease time; then (the
   * lease holder must have lapsed by then) the turn runs without it. -> the lease id, or null. */
  async acquire(streamId, requestId) {
    for (let waited = 0; ;) {
      const answer = await this.begin(streamId, requestId);
      if (!answer) return null;
      if (answer.granted) return typeof answer.leaseId === 'string' ? answer.leaseId : null;
      if (waited >= TURN_LEASE_TTL_MS) { this.host.log('turn lease: not granted within a lease time; the turn runs'); return null; }
      const ms = Number.isSafeInteger(answer.retryAfterMs) ? Math.min(Math.max(answer.retryAfterMs, 100), 60000) : 2000;
      await this.host.sleep(ms); waited += ms;
    }
  }
  /** One ask, no wait (a run she starts herself: a person busy elsewhere is busy here too). -> `{ leaseId }` (null
   * when Authority could not be asked or gave none), or null when it was refused. */
  async tryLease(streamId, requestId) {
    const answer = await this.begin(streamId, requestId);
    if (!answer) return { leaseId: null };
    return answer.granted ? { leaseId: typeof answer.leaseId === 'string' ? answer.leaseId : null } : null;
  }
  /** The turn of this conversation is still under way (before the executor is asked and before each message sent). */
  async renew(streamId) {
    const leaseId = this.leases.get(streamId);
    if (!leaseId) return;
    try { const answer = await this.host.authority.turnRenew({ leaseId }); if (answer?.renewed !== true) this.host.log('turn lease: not renewed'); } catch {}
  }
  async end(leaseId) {
    try { await this.host.authority.turnEnd({ leaseId }); } catch {}
  }
  // ---- Messages not answered yet. ----
  savePending() {
    if (!this.pendingFile) return;
    fs.mkdirSync(path.dirname(this.pendingFile), { recursive: true, mode: 0o700 });
    const temporary = this.pendingFile + '.tmp'; fs.writeFileSync(temporary, JSON.stringify(this.pending) + '\n', { mode: 0o600 }); fs.renameSync(temporary, this.pendingFile);
  }
  /** A message taken (its record written): kept until its turn ends. */
  remember(requestId, event, receivedAt) { this.pending[requestId] = { event, receivedAt }; this.savePending(); }
  /** Its turn ended, or it was dropped or forgotten. */
  forget(requestId) { if (Object.hasOwn(this.pending, requestId)) { delete this.pending[requestId]; this.savePending(); } }
  /** As the bridge starts, over its records: a message queued or under way whose event is kept and was received within
   * RECOVER_MS is taken up again (resume); any other is `interrupted`, as before, and its kept event goes. What was
   * being sent is `unknown` and is never sent again. Kept events without such a record go. The caller saves. */
  restart(records) {
    const now = this.host.clock();
    for (const [requestId, item] of Object.entries(records)) {
      if (item.status === 'sending') { item.status = 'unknown'; continue; }
      if (!['queued', 'processing'].includes(item.status)) continue;
      const kept = this.pending[requestId];
      // A turn that has already delivered a message (WeChat's record is back to `processing` between messages) had
      // started sending: it is not run again.
      if (kept && !item.receipts?.length &&typeof kept === 'object' && Number.isSafeInteger(kept.receivedAt) && now - kept.receivedAt <= RECOVER_MS && kept.event !== undefined) { this.recoverable.push({ requestId, item, ...kept }); continue; }
      item.status = 'interrupted';
    }
    const taken = new Set(this.recoverable.map(entry => entry.requestId));
    let changed = false;
    for (const requestId of Object.keys(this.pending)) if (!taken.has(requestId)) { delete this.pending[requestId]; changed = true; }
    if (changed) this.savePending();
    this.recoverable.sort((a, b) => a.receivedAt - b.receivedAt);
  }
  /** Whether a message that has a record may be taken again: it is one this restart takes up, its record still as
   * the restart found it (not forgotten meanwhile). Asked once: a later copy of it is a duplicate. */
  resumes(requestId, record) {
    if (!this.resuming.has(requestId)) return false;
    this.resuming.delete(requestId);
    return ['queued', 'processing'].includes(record?.status);
  }
  /** Takes up what the restart found (once): each message goes through the bridge's own way in again
   * (`receive(entry)`, resolving when its turn has ended), in the order they were received. The ones whose turn was
   * under way go first and alone, so that they make the same turn again (the executor may have its reply stored under
   * that turn's request id: it then returns it as it was); the queued ones follow once those have ended. One the
   * bridge does not take again (dropped on the way, or forgotten) is `interrupted` and its kept event goes. */
  async resume(receive, records) {
    const list = this.recoverable; this.recoverable = [];
    if (!list.length) return;
    for (const entry of list) this.resuming.add(entry.requestId);
    for (const phase of [list.filter(entry => entry.item.status === 'processing'), list.filter(entry => entry.item.status !== 'processing')]) {
      await Promise.allSettled(phase.map(entry => Promise.resolve().then(() => receive(entry))));
    }
    for (const entry of list) {
      this.resuming.delete(entry.requestId);
      if (records[entry.requestId] === entry.item && ['queued', 'processing'].includes(entry.item.status)) entry.item.status = 'interrupted';
      this.forget(entry.requestId);
    }
    this.host.save();
  }
}
