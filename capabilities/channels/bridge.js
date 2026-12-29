// The bridge of a chat channel: everything about a turn that does not depend on the platform. The QQ bridge (capabilities/
// qq/bridge.js) and the WeChat bridge (capabilities/wechat/bridge.js) are each this class and what their platform is like.
//
//   bridge.js       taking a private message, the private turn, sending a reply, receipts, delivery reports, forgetting
//   initiations.js  what Authority hands out: runs she starts, timed turns, her morning, her wake-up, notices
//   groups.js       group turns and heartbeats
//   turns.js        the queue per conversation, bursts, the turn lease, messages kept over a restart
//
// The way of a private message: the channel's `receive` reads the event -> `take` (a record, her night, the memory scope) ->
// a burst (turns.js) -> `process` (observe, prepare, ask the executor, plan) -> `sendReply` -> `settle` (delivery report).
//
// Rules that hold on every channel:
// - A message is handed to the platform once. Its record is `unknown` from that moment until the platform has answered, and
//   an unknown one is never sent again: not later in the turn, not after a restart.
// - Before each message the conversation must still be `current`: the world not paused, the same memory epoch and person.
// - Only what was delivered is observed as hers, as it went out.
//
// What a channel gives (HOOKS below: what it may leave out):
//   online(cfg)                    the platform is connected and `cfg` (the settings) complete: she can start something
//   sameAccount(cfg)               the platform account and the settings are still the ones the turn began with
//   currentQuery(observation), queryOf(message)   the `query` sent along when Authority is asked for the scope
//   requestIdOf(observation)       the opaque id of a message
//   readChars(message)             how many characters she reads of it (pacing)
//   prepare(turn, context)         the turn's executor input without its evidence, `{ input, timeoutMs?, voice? }`, or null
//                                  when the turn is no longer current
//   planReply(context)             the messages to send, `{ outgoing: [{ part, record, follows }], marks }` (`marks`: the
//                                  delivery parts of her sticker markers), or null when the turn is no longer current
//   markerParts(reply)             those delivery parts
//   handOver(part, context)        hands one message to the platform -> `{ status: 'sent' | 'failed' | 'unknown' | 'newer',
//                                  receipt? }`; one that throws was handed over, with no known outcome
//   keepReceipt(observation, item, receipt)   -> the id the delivered message is observed under
//   fixedLine({ item, streamId, address, requestId, key, text })   sends one fixed text -> 'sent' | 'failed' | 'unknown'
//   hasContent, callContent(scope, action, fields)   the content service
//   for initiations.js: ownerOf(cfg), addressOf(streamId, cfg), reaches(address)
//   for groups.js: canListGroups(), openGroup(streamId), groupAddress(group), speakerOf(group, line), groupExtras(called, context),
//   groupObservation(row, group), and what is in HOOKS
// `address`: whom a private conversation is sent to (a QQ number, a WeChat remark code).
import fs from 'node:fs';
import path from 'node:path';
import { createCleanupParty } from '../../authority/src/cleanup-party.js';
import { reportCeiling } from '../../authority/src/ceilings.js';
import { beijingDay } from '../../authority/src/wake.js';
import { executeConversation, reportDelivery, MAX_DELIVERY_MARKER_CHARS } from '../conversation/executor.js';
import { replayDelivered } from '../conversation/delivery.js';
import { channel } from './index.js';
import { TurnQueue, pendingFileOf, NEWER_RETRIES } from './turns.js';
import { MAX_TURN_CHARS, MAX_MEDIA_REFS, MEDIA_TIMEOUT_MS, takeCarried, withCarried, carried, carryEnded } from './completion.js';
import { PACING, segmentGap, firstDelay } from './pacing.js';
import { GroupBuffer, Limiter } from './group.js';
import { splitReply } from './split.js';
import { DECLINED, takeStickerMarker, stripDeliveryEcho } from './markers.js';
import { forgetRecords, forgetKept } from './forget.js';
import * as initiations from './initiations.js';
import * as groups from './groups.js';

/** Turns at once, across conversations. */
export const CONCURRENCY = 2;
const STREAM_QUEUE_LIMIT = 10;

/** An error's code for a log line (never its text). */
export const codeOf = error => typeof error?.code === 'string' && /^[A-Z_]{1,64}$/.test(error.code) ? error.code : 'failed';
/** The delivery part (conversation/executor.js `validDelivery`) of one text message, not sent yet. */
export const textPart = text => ({ kind: 'text', status: 'unsent', chars: text.length });
/** Her marker as a delivery part names it; one too long for a part is left out. */
export const markerOf = marker => marker.length <= MAX_DELIVERY_MARKER_CHARS ? { marker } : {};
/** What an observation of hers says for one message she meant to send, or for one `[表情:词]` of hers, from that part's
 * own delivery record, worded as her replayed history words it (conversation/delivery.js `replayDelivered`, the one
 * definition): her text unchanged when it went out whole as text; a sticker, picture or file as what it was, in place of
 * her marker; otherwise her text with one `[送达情况：…]` line (voice, a text fallback, not sent, status unknown). The
 * night's consolidation reads these observations, so it sees what really went out. */
export function observedText(text, record) {
  const content = record.kind === 'text' || record.kind === 'voice' ? text : record.marker ?? '';
  return replayDelivered({ role: 'assistant', content: [{ type: 'text', text: content }], delivery: { parts: [record] } }, plain => plain).content.map(block => block.text).join('').trim();
}

export class ChannelBridge {
  /** id: the channel's id (index.js). options: what the bridge runs on. authority, port, executor; settingsFile, stateFile;
   * pacing: pacing.js; group: the channel's GROUP; clock, sleep, random, setTimer, clearTimer: tests pass their own; log: one
   * line to the service's output (never message text).
   * limits, measure: what one burst may hold (turns.js). state: a new state file's content.
   * rules: where the channels go different ways in the shared flow:
   * - mergesJobs: this bridge asks Authority to merge several things of one conversation into one turn (`jobRefs`).
   * - emptyReply: the status of a private turn whose reply left nothing to send.
   * - reportsEmptyTimed: such a reply of a timed turn is reported before the fixed line goes out in its place.
   * - spendCodes, groupSpendCodes: errors that end a private or a group turn as `budget_restricted` (silence).
   * - logsBudget: a private turn the daily cap stopped is logged, with the reason in its record.
   * - forgottenCallStays: a forgotten call keeps its place in its group turn (its record ends with the turn's status).
   * - settledAsFailed: record statuses reported to Authority as `failed`. */
  constructor(id, { authority, port, executor, settingsFile, stateFile, clock = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), pacing = PACING, group, random = Math.random,
    setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = timer => clearTimeout(timer), log = line => process.stderr.write(line + '\n') }, { limits, measure, rules, state = { records: {} } }) {
    Object.assign(this, { id, authority, port, executor, settingsFile, stateFile, clock, sleep, pacing, random, setTimer, clearTimer, log, rules });
    this.settings = fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, 'utf8')) : null;
    // records: one per message (by its opaque request id) and per run she starts: its status, never its text.
    this.state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : state;
    this.state.records ||= {};
    this.connected = false; this.admitted = new Set(); this.arrivals = 0;
    this.turns = new TurnQueue(this, { concurrency: CONCURRENCY, streamQueueLimit: STREAM_QUEUE_LIMIT, limits, measure, pendingFile: pendingFileOf(stateFile) });
    // A restart: a message received in the last RECOVER_MS whose turn had not started sending is answered again (recover);
    // any other queued one is interrupted; what was being sent is unknown, never sent again.
    this.turns.restart(this.state.records);
    // The turns (their records) that have handed a message to the platform and have not ended: a stop waits for these.
    this.handing = new Set(); this.stopping = false; this.stopped = new Promise(resolve => { this.markStopped = resolve; });
    // Groups, in memory only: the enabled ones (each with the lines kept until she is called), the names she answers to,
    // the sliding-window limits, and until when heartbeats rest after the daily cap stopped a group turn.
    this.groupSettings = group; this.groups = new Map(); this.callNames = []; this.groupLimits = new Limiter(); this.groupActive = 0; this.groupWaiting = []; this.groupProbe = null; this.heartbeatsRestUntil = 0;
    // Forgetting while the bridge stays up (pollForget below); `startedAt` in a confirmation says which process forgot.
    const startedAt = clock();
    this.cleanup = createCleanupParty({ authority, party: 'bridge', forget: async job => ({ ...this.forgetDispatch(job), startedAt }) });
  }
  // ---- HOOKS: what a channel may leave as it is here. ----
  /** What a restart found unanswered can be taken up now. */
  canRecover(cfg) { return this.online(cfg); }
  /** After the scope is known and before the message joins its burst: what of it only the platform has (a quote, a picture). */
  async complete(message, address) {}
  /** A message kept for her morning: what it says beyond its observation. */
  overnight(message, requestId) {}
  /** `{ files: true }` when she may attach a file to this turn's reply. */
  mayAttach(item) { return {}; }
  /** The files she attached to the reply of run `requestId`, as messages to send (`outgoing`). */
  async attached(scope, requestId, item) { return []; }
  /** Her morning (as Authority sent it) with what the bridge kept of its messages. `nightOf`: a handle on that, or null. */
  nightOf(morning, night) { return null; }
  async nightContent(streamId, morning, night, room) { return { morning, refs: [] }; }
  nightOver(streamId, night) {}
  /** The platform can take a message now (it may be waited for). */
  async ready() { return true; }
  /** Right before a message is handed over; a status ends the reply there. */
  async beforeHandOver(part, record, context) { return null; }
  /** The record of a reply while it is being sent: `keepParts` with each change, `betweenMessages`, `replyOver`. */
  keepParts(item, streamId, parts) {}
  betweenMessages(item) {}
  replyOver(item) {}
  /** The person said more that no turn has taken (asked right before a message goes out). */
  newerWaiting(streamId) { return this.turns.newerWaiting(streamId); }
  /** A private turn ended in an error before or while sending; its status is set. */
  async turnFailed(context) {}
  /** What is kept in memory of recent messages is dropped. */
  forgetMemory(job) {}
  // Groups (groups.js): the enabled ones were read (`added`: new ones); what a line says and who said it; the labels
  // Authority gave (`names`: actor -> name); how many of the messages this hour still takes; a group turn ended in an error.
  async groupsListed(added) {}
  groupLineText(group, line) { return line.text; }
  groupLineName(group, line) { return line.name; }
  membersKnown(group, names, labels) {}
  groupRoom(streamId, outgoing) { return outgoing; }
  groupTurnFailed(error) {}
  // ---- State. ----
  write(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = file + '.tmp'; fs.writeFileSync(temporary, JSON.stringify(value) + '\n', { mode: 0o600 }); fs.renameSync(temporary, file);
  }
  save() { this.write(this.stateFile, this.state); }
  // The queue's state (turns.js), as the bridge has always shown it.
  get streams() { return this.turns.streams; }
  get bursts() { return this.turns.bursts; }
  get active() { return this.turns.active; }
  get waiting() { return this.turns.waiting; }
  peopleStatus() { return { admitted: this.admitted.size, active: this.active, waiting: this.waiting.length, conversationsQueued: this.streams.size }; }
  /** An error of this channel. */
  fail(code) { const name = `${this.id.toUpperCase()}_${code}`; return Object.assign(new Error(name), { code: name }); }
  ceiling(name, numbers) { reportCeiling(this.authority, this.log, `${this.id}.${name}`, numbers); }
  /** Whether a turn of `cfg` may go on: the scope, the world and the account are the ones it began with. */
  async current(cfg, observation, item) {
    const scope = await this.authority.context({ streamId: observation.streamId, query: this.currentQuery(observation), budgetChars: 1 }), world = (await this.authority.health()).world;
    return scope.memoryEpoch === item.memoryEpoch && scope.entityId === item.entityId && !world.paused && world.revision === item.worldRevision && this.sameAccount(cfg);
  }
  /** Whether Authority's answer names a memory scope a turn can run in. */
  usable(scope) { return Number.isSafeInteger(scope?.memoryEpoch) && scope.memoryEpoch >= 0 && typeof scope.entityId === 'string'; }
  /** The entries of a burst whose conversation is still current; the others end here. */
  async stillCurrent(entries, observationOf, holds = () => true) {
    const turn = [];
    for (const entry of entries) {
      let current; try { current = holds() && await this.current(entry.cfg, observationOf(entry), entry.item); } catch { entry.item.status = 'failed'; this.save(); continue; }
      if (current) turn.push(entry); else { entry.item.status = 'paused'; this.save(); }
    }
    return turn;
  }
  /** Is she asleep now (authority/src/initiations.js "Her night")? An Authority without it, or not answering: awake. */
  async asleep() {
    if (typeof this.authority.sleepState !== 'function') return false;
    try { return (await this.authority.sleepState())?.asleep === true; } catch { return false; }
  }
  /** The daily cap stopped a turn in `streamId`: Authority is told (`kind`), and Authority alone decides whether the owner
   * hears of it. Once a Beijing day per kind and conversation from here; a report that failed is made again with the next
   * refused turn. */
  async limitHit(streamId, kind) {
    const day = beijingDay(this.clock());
    if (this.limitReports?.day !== day) this.limitReports = { day, keys: new Set() };
    const key = kind + '\0' + streamId;
    if (this.limitReports.keys.has(key)) return;
    try { await this.authority.limitsHit({ streamId, kind }); this.limitReports.keys.add(key); } catch {}
  }
  // ---- Taking a private message. ----
  /** Somebody new is admitted by Authority, which is told the account and, in the channel's own terms, its actor and its
   * conversation (the owner is bound already, and once is enough: `admitted`). -> whether the person may be answered. */
  async admit(address, { actorId, streamId }) {
    try { await this.authority.admitPerson({ uid: address, actorId, streamId }); this.admitted.add(address); return true; } catch { return false; }
  }
  /** A message that has a record already, unless a restart takes it up again. */
  isTaken(requestId) { const record = this.state.records[requestId]; return Boolean(record) && !this.turns.resumes(requestId, record); }
  /** The record of a message that is taken; its event is kept until its turn has ended (a restart meanwhile answers it). */
  accept(requestId, event, recovered) {
    // Taken up again after a restart: what its reply had attached stays with it (the content service hands that out once).
    const files = this.state.records[requestId]?.files, item = this.state.records[requestId] = { status: 'queued', ...(files === undefined ? {} : { files }) }; this.save();
    const receivedAt = recovered?.receivedAt ?? this.clock();
    this.turns.remember(requestId, event, receivedAt);
    return { item, receivedAt };
  }
  /** A person's private message, read and allowed by the channel: it joins its conversation's burst. `event`: the
   * platform's own, for a restart; `recovered`: what the restart kept of it. -> { done } (the turn that answers it) or null
   * when none will (paused, the queue full, kept for her morning, no scope). */
  async take({ cfg, message, event, address, arrival, recovered }) {
    const { observation } = message, { streamId } = observation, requestId = this.requestIdOf(observation), { item, receivedAt } = this.accept(requestId, event, recovered);
    let done = null;
    try {
      const world = (await this.authority.health()).world; item.worldRevision = world.revision;
      if (world.paused || this.turns.full(streamId)) {
        if (!world.paused) this.ceiling('stream_queue', { queued: this.turns.queued(streamId), max: this.turns.streamQueueLimit });
        item.status = 'paused'; this.save(); return null;
      }
      if (await this.setAside(message, requestId, item, address)) return null;
      const scope = await this.authority.context({ streamId, query: this.queryOf(message).slice(0, 512), budgetChars: 1 });
      if (!this.usable(scope)) { item.status = 'failed'; this.save(); return null; }
      item.memoryEpoch = scope.memoryEpoch; item.entityId = scope.entityId;
      await this.complete(message, address);
      done = this.turns.gather(streamId, { cfg, message, address, requestId, item, arrival, receivedAt, ...(recovered ? { recovered: true } : {}) }, { run: entries => this.process(entries) }).finally(() => this.turns.forget(requestId));
      return { done };
    } finally { if (!done) this.turns.forget(requestId); }
  }
  /** A message that gets no turn of its own now (its record says why). Here: one she sleeps through. */
  setAside(message, requestId, item, address) { return this.keptForMorning(message, requestId, item); }
  /** A person's private message while she may be asleep: Authority keeps it (as the observation it would be anyway) for her
   * morning turn and says so, or says she is awake and keeps nothing (the message gets its turn as usual). Kept: the record
   * says `night` (or `forgotten`), and nothing else is done; no turn, no lease, no model. An Authority without it, or not
   * answering: awake (the turn's own observe then says what is wrong). */
  async keptForMorning(message, requestId, item) {
    if (typeof this.authority.asleepObserve !== 'function') return false;
    let kept; try { kept = await this.authority.asleepObserve(message.observation); } catch { return false; }
    if (kept?.asleep !== true) return false;
    if (!kept.forgotten) this.overnight(message, requestId);
    item.status = kept.forgotten ? 'forgotten' : 'night'; this.save();
    return true;
  }
  /** After a restart, once the channel can answer and the enabled groups are read: the messages it found unanswered go
   * through `receive` again (turns.js `resume`). Once: -> the same promise, which resolves when their turns have ended. */
  recover() {
    if (this.recovering) return this.recovering;
    if (!this.turns.recoverable.length || !this.canRecover(this.settings)) return Promise.resolve();
    this.recovering = (async () => {
      await this.refreshGroups();
      await this.turns.resume(async entry => { const taken = await this.receive(entry.event, entry); await taken?.done; }, this.state.records);
    })();
    this.recovering.catch(() => {});
    return this.recovering;
  }
  // ---- The private turn. ----
  /** One turn answering a burst of the person's messages (one or more, in the order they arrived; turns.js `gather`). Each
   * message is observed on its own, under its own record; the turn's input carries them in order (`prepare`), one evidence
   * ref each. The reply belongs to the last message (its request id and source event); its receipts are kept on that
   * message's record, and every message of the turn ends with the same status. Her morning of this conversation or a
   * finished job of it may ride on the turn (completion.js). A poke (QQ) is no words: it is not observed and is no
   * evidence, and pokes alone make a turn with no message of the person (`poked`). */
  async process(entries) {
    const turn = await this.stillCurrent(entries, entry => entry.message.observation);
    if (!turn.length) return;
    if (turn.every(entry => entry.message.poke)) return this.poked(turn);
    const { cfg, address } = turn.at(-1), said = () => turn.findLast(entry => !entry.message.poke);
    let { message: { observation }, item } = said();
    const { streamId } = observation, scope = { streamId, memoryEpoch: item.memoryEpoch };
    const end = status => { for (const entry of turn) entry.item.status = status; this.save(); };
    const report = this.newReport();
    let prepared = null, carry = null, night = null, stopped = false;
    try {
      end('processing');
      // Observed one by one, in order. A forgotten one leaves the turn as a tombstone; the rest are still answered.
      for (const entry of [...turn]) {
        if (entry.message.poke) continue;
        const observed = await this.port.observe(entry.message.observation);
        if (observed?.forgotten) { entry.item.status = 'forgotten'; this.save(); turn.splice(turn.indexOf(entry), 1); continue; }
        entry.observationId = this.filed(observed);
      }
      // Only pokes left: they go with the turn's status, unanswered.
      if (!said()) return end('dropped:forgotten');
      ({ message: { observation }, item } = said());
      const { requestId } = said();
      prepared = await this.prepare(turn, { cfg, address, scope, observation, item });
      if (!prepared) return end('paused');
      let input = { ...prepared.input, evidence: turn.filter(entry => !entry.message.poke).map(entry => ({ ref: entry.observationId, eventId: entry.message.observation.eventId, role: entry.message.observation.role })) };
      this.fits(input.text);
      // A turn taken up again after a restart takes nothing along: if the executor had already run it, its stored reply is
      // replayed, and what was handed out now would be counted as told without reaching her.
      carry = turn.some(entry => entry.recovered) ? null : await this.carry(scope, input.files);
      if (carry?.morning) {
        night = this.nightOf(carry.morning, carry.night);
        const kept = await this.nightContent(streamId, carry.morning, night, MAX_TURN_CHARS - carry.morning.text.length - 1 - input.text.length);
        carry.morning = kept.morning;
        if (kept.refs.length) input.mediaRefs = [...kept.refs, ...(input.mediaRefs ?? [])].slice(-MAX_MEDIA_REFS);
      }
      ({ input, carry } = withCarried(this, carry, input));
      await this.turns.renew(streamId);
      const reply = await executeConversation(this.executor, { scope, requestId, input, timeoutMs: input.mediaRefs?.length ? MEDIA_TIMEOUT_MS : prepared.timeoutMs }), text = this.sayable(reply);
      // The night's messages were in a stored turn: she has read them, whether or not she answers.
      if (carry?.morning) carried(this, carry);
      // The executor's output guard left nothing to say (or she said nothing): nothing is sent.
      if (DECLINED.test(text)) return end('declined');
      // The executor has stored her reply: what becomes of it is reported when the turn ends (finally), wherever it ends.
      this.replied(report, requestId, reply, text);
      // She has the result now, in a stored turn: it counts as told, whatever becomes of sending the reply.
      carried(this, carry);
      const plan = await this.planReply({ cfg, observation, item, scope, requestId, reply, text, source: observation.eventId, voice: prepared.voice });
      if (!plan) return end('paused');
      this.planned(report, plan);
      if (!plan.outgoing.length) return end(this.rules.emptyReply);
      const status = await this.sendReply({ cfg, observation, item, scope, requestId, report, outgoing: plan.outgoing, address, mark: end, first: prepared.voice ? null : this.typing(turn), newer: true });
      stopped = status.endsWith(':newer');
      end(status);
    } catch (error) {
      const unsent = !report.sending && !item.receipts?.length, capped = unsent && error?.code === 'BUDGET_EXHAUSTED', restricted = unsent && this.rules.spendCodes.includes(error?.code);
      // Where such a turn is not logged, its last message's record is written before Authority is told and the rest after.
      if (capped && !this.rules.logsBudget) { item.status = 'budget_exhausted'; this.save(); }
      else end(capped ? 'budget_exhausted' : restricted ? 'budget_restricted' : this.brokenOff(report, item));
      if (!capped || this.rules.logsBudget) this.failedBecause(turn.map(entry => entry.item), error, 'turn');
      // The daily cap stopped this turn: silence for the person; Authority is told and tells the owner once a day.
      if (capped) { await this.limitHit(streamId, 'budget_exhausted'); if (!this.rules.logsBudget) end('budget_exhausted'); }
      else if (!restricted) await this.turnFailed({ turn, cfg, address, observation, item, end, prepared, report });
    } finally {
      // Turns stopped for newer messages are counted per conversation (NEWER_RETRIES); any other end starts over.
      this.turns.newerEnded(streamId, stopped);
      await this.settle({ cfg, observation, item, scope, report });
      this.replyOver(item); this.nightOver(streamId, night);
      // The turn ended before she had what it carried: reported as failed, so it rides on a later message.
      await carryEnded(this, carry);
      this.turnEnded(item);
    }
  }
  /** Authority filed an observation. -> its id. */
  filed(observed) {
    if (typeof observed?.observationId !== 'string' || !observed.observationId) throw this.fail('OBSERVATION_UNAVAILABLE');
    return observed.observationId;
  }
  /** The executor takes no longer text. */
  fits(text) { if (text.length > MAX_TURN_CHARS) throw this.fail('MEDIA_CONTEXT_LIMIT'); }
  /** As an ordinary turn begins: what rides on it (completion.js `takeCarried`). Whatever goes wrong here, the turn itself
   * goes on without it. files: she may attach one to this turn's reply. */
  async carry(scope, files = false) {
    if (!this.hasContent) return null;
    return takeCarried(this, scope, { prefix: initiations.prefixOf(this), files, read: ref => this.jobResult(scope, ref) });
  }
  /** A finished job's result, read from the content service inside this conversation's own scope; Authority never carries
   * the text, and a job of another conversation cannot be read here. */
  jobResult(scope, ref) { return this.callContent(scope, 'jobResult', { ref }); }
  /** The status of a turn an error ended: what was being sent stays unknown. */
  brokenOff(report, item) { return report.sending ? item.receipts?.length ? 'partial_unknown' : 'unknown' : item.receipts?.length ? 'partial' : 'failed'; }
  /** A turn that ended without her reply: why (an error code, never any text), in the log and with each message's record. */
  failedBecause(items, error, what) {
    const code = [error?.code, error?.message].find(value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value)) ?? 'ERROR';
    for (const item of items) if (!['sent', 'sent_unobserved'].includes(item.status)) item.reason = code;
    this.save();
    this.log(`${this.id} ${what} ended: ${items[0]?.status ?? 'failed'} - ${code}`);
  }
  // ---- Her reply. ----
  /** Her reply as it may go to the chat: without sticker markers and without anything that imitates the delivery lines of
   * her replayed history (logged, without content). */
  sayable(reply) {
    const { text, stripped } = stripDeliveryEcho(takeStickerMarker(reply, this.markerLog).text);
    if (stripped) this.log(`${this.id} delivery echo stripped`);
    return text;
  }
  /** `text` as the messages to send, at most `max` (what would be further ones stays in the last one, nothing is cut). */
  textMessages(text, max = Infinity) {
    const all = splitReply(text), pieces = all.length > max ? [...all.slice(0, max - 1), all.slice(max - 1).join('\n')] : all;
    return pieces.map((piece, index) => ({ part: { type: 'text', text: piece }, record: textPart(piece), follows: index > 0 })).filter(({ part }) => part.text.trim());
  }
  /** What becomes of one reply, kept by the turn until `settle`. parts: its delivery parts (null: she has not replied); each
   * starts `unsent`, is `unknown` from the moment it is handed to the platform and `sent` only with the platform's receipt.
   * meant: the text of each part (never reported). sending: a message is with the platform right now. */
  newReport() { return { requestId: null, parts: null, meant: new Map(), sending: false }; }
  /** She has replied, nothing is planned yet. */
  replied(report, requestId, reply, text) {
    Object.assign(report, { requestId, parts: [{ kind: 'text', status: 'unsent' }, ...this.markerParts(reply)] });
    report.meant.set(report.parts[0], text);
  }
  /** The messages are planned: a part for each and for each marker. Nothing to send at all: her words did not go out. */
  planned(report, { outgoing, marks }) {
    report.parts = [...outgoing.map(({ record }) => record).filter(record => !marks.includes(record)), ...marks];
    for (const { part, record } of outgoing) report.meant.set(record, part.text ?? '');
    if (!report.parts.length) report.parts = [{ kind: 'text', status: 'unsent' }];
  }
  /** Before the first message of a reply to `turn`: what is left of reading the person's messages and typing it, since the
   * last of them arrived. */
  typing(turn) {
    const chars = turn.reduce((total, entry) => total + this.readChars(entry.message), 0), lastAt = turn.length ? Math.max(...turn.map(entry => entry.receivedAt)) : this.clock();
    return text => firstDelay(text, chars, this.clock() - lastAt, this.pacing, this.random);
  }
  /** Sends the messages of one reply in order, each with its own receipt and record. Before each: the pause (the first:
   * `first`, `typing` above; the next text ones: the time typing them takes), the platform must be `ready`, the conversation
   * still current. The first one that is not `sent` ends the reply; nothing is sent twice.
   * newer (a private reply to the person's messages): the person must not have said more meanwhile either. If they have, this
   * one and the rest are not sent (`dropped:newer` / `partial:newer`, their parts unsent with reason `newer`) and the next
   * turn answers; after NEWER_RETRIES such turns in a row the reply goes all the same (ceiling `<channel>.newer_retries`).
   * A stop of the process ends the reply before its next message (`partial`; see `stop`).
   * mark: the turn's `end`: every message the turn answers is `sending` from the first handover on, so a restart answers none
   * of them again. group, quote: a group's reply and the message its first one quotes. -> the status the turn ends with; it
   * throws what `handOver` throws (report.sending then says that a message is with the platform). */
  async sendReply({ cfg, observation, item, scope, requestId, report, outgoing, address, mark, first = null, newer = false, group = null, quote }) {
    const { streamId } = observation, checkNewer = newer && this.turns.newerCount(streamId) < NEWER_RETRIES;
    const or = status => item.receipts?.length ? 'partial' : status;
    let capped = false;
    const held = index => {
      for (const { record } of outgoing.slice(index)) if (['text', 'voice', 'attachment'].includes(record.kind) && record.status !== 'sent') Object.assign(record, { status: 'unsent', reason: 'newer' });
      this.log(`${this.id} send: the person said more first; held for the next turn`);
      return item.receipts?.length ? 'partial:newer' : 'dropped:newer';
    };
    // What comes before each message; -> the status that ends the reply here, 'newer', or nothing (it may go).
    const before = async (index, { part, follows }) => {
      if (index && follows) await this.sleep(segmentGap(part.text ?? '', this.pacing, this.random));
      else if (!index && first && part.type === 'text') await this.sleep(first(part.text));
      if (!await this.ready()) return or('held');
      if (!await this.current(cfg, observation, item)) return or('paused');
      if (newer && await this.newerWaiting(streamId)) {
        if (checkNewer) return 'newer';
        if (!capped) { capped = true; this.ceiling('newer_retries', { retries: this.turns.newerCount(streamId), max: NEWER_RETRIES }); }
      }
      await this.turns.renew(streamId);
    };
    for (const [index, one] of outgoing.entries()) {
      const { part, record } = one, context = { scope, address, requestId, index, checkNewer, group, ...(index ? {} : { quote }) };
      const ended = await (index ? Promise.race([this.stopped.then(() => 'partial'), before(index, one)]) : before(index, one));
      if (ended) return ended === 'newer' ? held(index) : ended;
      if (this.stopping) { if (index) return 'partial'; await this.mayHandOver(); }
      const refused = await this.beforeHandOver(part, record, context);
      if (refused) return or(refused);
      report.sending = true; this.handing.add(item);
      record.status = 'unknown'; this.keepParts(item, streamId, report.parts); mark('sending');
      const { status, receipt } = await this.handOver(part, context);
      if (status !== 'sent') {
        report.sending = false;
        if (status === 'newer') { await this.newerWaiting(streamId); return held(index); }
        if (status === 'failed') { record.status = 'unsent'; return or('failed'); }
        return item.receipts?.length ? 'partial_unknown' : 'unknown';
      }
      record.status = 'sent'; this.keepParts(item, streamId, report.parts);
      await this.delivered(observation, item, receipt, observedText(part.text ?? '', record));
      this.betweenMessages(item); report.sending = false;
    }
    return item.unobserved ? 'sent_unobserved' : 'sent';
  }
  /** Her delivered message, observed as hers. */
  async delivered(observation, item, receipt, text) {
    item.receipts ||= []; const id = this.keepReceipt(observation, item, receipt); this.save();
    await this.observeHers(`${this.id}:sent:${id}`, observation.streamId, item, text);
  }
  async observeHers(eventId, streamId, item, text) {
    try { await this.port.observe({ eventId, streamId, actorId: `${this.id}:model`, role: 'assistant', text, at: this.clock() }); }
    catch { item.unobserved = true; this.save(); }
  }
  /** As a turn ends: tells the executor what became of the reply, so her next turn sees what really went out, and observes
   * what did not go out. */
  async settle({ cfg, observation, item, scope, report: { requestId, parts, meant } }) {
    if (!parts?.length) return;
    await this.tellDelivery(scope, requestId, parts);
    await this.undelivered(cfg, observation, item, requestId, parts, meant);
  }
  /** What of her reply did not go out, or may not have (no receipt), as one observation of hers, worded like the delivered
   * ones (observedText). Nothing is written once the conversation has moved on (paused, another memory epoch: what was
   * forgotten is not written back). */
  async undelivered(cfg, observation, item, requestId, parts, meant) {
    const lines = parts.filter(part => part.status !== 'sent').map(part => part.kind === 'text' || part.kind === 'voice' ? meant.get(part)?.trim() ? observedText(meant.get(part), part) : '' : observedText('', part)).filter(Boolean);
    if (!lines.length || !await this.current(cfg, observation, item).catch(() => false)) return;
    await this.observeHers(`${this.id}:undelivered:${requestId}`, observation.streamId, item, lines.join('\n'));
  }
  /** Best effort: the turn's outcome never depends on it, and a backend that keeps no such record is told nothing. -> false
   * when the executor could not be reached (it may be told again). */
  async tellDelivery(scope, requestId, parts) {
    try { await reportDelivery(this.executor, { scope, requestId, delivery: { parts } }); }
    catch (error) { this.log(`${this.id} delivery report: ${codeOf(error)}`); return error?.code !== 'CONVERSATION_UNAVAILABLE'; }
    return true;
  }
  // ---- A stop of the process (WeChat's main.mjs waits for it; QQ's lets what is under way run out by itself). ----
  /** No message is handed to the platform from here on. -> resolves once every turn that had already handed one over has
   * ended as any turn does (its rest unsent, `partial`, reported and observed); at once when there is none. A turn that had
   * handed over nothing stops where it is, and the next start takes it up again (turns.js `restart`). The caller bounds the
   * wait. */
  stop() {
    this.stopping = true; this.markStopped();
    return new Promise(resolve => { this.allEnded = resolve; this.turnEnded(null); });
  }
  turnEnded(item) { this.handing.delete(item); if (this.stopping && !this.handing.size) this.allEnded(); }
  /** Asked right before a turn hands over its first message; while stopping it never answers. */
  mayHandOver() { return this.stopping ? new Promise(() => {}) : undefined; }
  // ---- Forgetting. ----
  /** One round of forgetting: ask Authority for the cleanup jobs this bridge has not confirmed, forget, confirm. The same
   * timer as the initiated runs calls it, whether or not the platform is connected. */
  pollForget() { return channel(this.id).forget ? this.cleanup.runOnce() : Promise.resolve({ completed: 0 }); }
  /** Forgetting inside the running bridge: this channel's part of a cleanup job, as Authority handed it out
   * (`{ sourceEvents: [{ streamId, eventId }] }`). The record of each forgotten message becomes a tombstone in the records
   * this process holds, and the file is written at once: one synchronous step, like every other write of that file, so none
   * can fall in between, and a turn still holding the old record changes nothing that is stored. The kept event of one not
   * answered yet goes (it holds the message's text), and what is only kept in memory about recent messages is dropped, as a
   * restart would. The same job again finds only tombstones. */
  forgetDispatch(job) {
    if (!Array.isArray(job?.sourceEvents)) throw new Error(`${this.id.toUpperCase()}_FORGET_PLAN`);
    const requestIdOf = source => this.requestIdOf(source), dispatchForgotten = forgetRecords(this.state.records, job.sourceEvents, requestIdOf);
    if (dispatchForgotten) this.save();
    if (forgetKept(this.turns.pending, job.sourceEvents, requestIdOf)) this.turns.savePending();
    this.forgetMemory(job);
    // The group lines kept in memory go as well (one of them may be what was forgotten).
    for (const group of this.groups.values()) { group.buffer = new GroupBuffer(this.groupSettings); group.pending = 0; }
    return { dispatchForgotten };
  }
  // ---- initiations.js and groups.js. ----
  pollInitiations() { return initiations.poll(this); }
  reportInitiations() { return initiations.report(this); }
  refreshGroups() { return groups.refresh(this); }
  heartbeatTick() { return groups.heartbeatTick(this); }
}
