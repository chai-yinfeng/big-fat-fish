import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DRIVER_VERSION } from './driver-client.js';
import { ACCOUNT, MAX_TEXT_CHARS, eventFromDriver, streamOf, actorOf, wechatRequestId, GROUP_FACTS, GROUP_ACCOUNT, FACTS, THUMBNAIL_SEEN, openedSeen } from './source.js';
import { GROUP, GROUP_STREAM, HEARTBEAT_HEAD, MAX_TITLE_CHARS, beijingDay, cardOf, groupCode, groupStream, heartbeatHeld, normal } from './group.js';
// QQ's group rules as they are (pure functions, no QQ state): who called her, how a line is written, the kept lines.
import { GroupBuffer, Limiter, addressed, flat, groupLine, groupHead } from '../qq/group.js';
import { opaqueMember } from '../../authority/src/context.js';
import { NIGHT_LOOK_WAIT_MS, NightContent, nightFileOf, nightOf, withNight } from './night.js';
import { forgetRecords, forgetPending } from './dispatch-forget.js';
import { createCleanupParty } from '../../authority/src/cleanup-party.js';
import { reportCeiling } from '../../authority/src/ceilings.js';
import { executeConversation, reportDelivery, typedLength, DECLINE_MARK, MAX_DELIVERY_MARKER_CHARS } from '../conversation/executor.js';
import { replayDelivered } from '../conversation/delivery.js';
import { channel } from '../channels/index.js';
import { TurnQueue, pendingFileOf, morningInput, NEWER_RETRIES } from '../channels/turns.js';
import { JOB_REF, MAX_TURN_CHARS, aboutOf, completionEvent, takeCarried, withCarried, carried, carryEnded } from '../channels/completion.js';
import { perceive, perceiveFile, derivedBlock } from '../channels/perception.js';
import { timedFallback, timedInput, timedTurn } from '../channels/timed.js';
// Shared with the QQ bridge as they are (pure functions, no QQ state): how a reply is cut into messages, the pauses
// between them, and how her reply is cleaned of markers this channel cannot carry.
import { splitReply } from '../qq/split.js';
import { PACING, BURST_MAX_CHARS, segmentGap, firstDelay } from '../qq/pacing.js';
import { takeStickerMarker, stickerMarkers, stripDeliveryEcho } from '../qq/stickers.js';

export const CONCURRENCY = 2;
const STREAM_QUEUE_LIMIT = 10;
/** How often the bridge asks Authority for a run she starts herself, and for cleanup jobs. */
export const INITIATION_POLL_MS = 60000;
/** How often the driver's state is read while nothing else asks for it, and while a send waits for the login. */
export const STATE_POLL_MS = 5000;
/** How long a reply that is ready waits for the driver to be logged in again before the turn is given up (its
 * messages stay unsent, and are never sent later). */
export const SEND_HOLD_MS = 15 * 60000;
/** A message the driver saw longer ago than this (the bridge was down meanwhile) is not answered. */
export const STALE_EVENT_MS = 10 * 60000;
/** Long poll of the driver's events (seconds, <= 30). */
export const EVENTS_WAIT_S = 25;
/** How many times a send the driver says is still in progress is asked again (same sendId: the result, never a resend). */
export const IN_PROGRESS_ASKS = 3;
const INITIATION_PREFIX = 'wechat:init:';
const INITIATION_EVENTS = { proactive: '现在没有人给你发消息。你可以主动找对方说一两句：想到什么、想问什么都行，照你平时的样子，简短一点。' };
// Fixed notices to the owner (as on QQ); none has a slot to fill.
const NOTICES = {
  fuse: '[系统提醒] 主动找人的保险触发了：今天已停止主动醒来和主动找人，明天自动恢复。详情见控制台“渠道”页的“她的私下时间”。',
  budget_exhausted: '今天的额度用完了，我先不回消息了，明天恢复。谁用了多少可以在控制台的“按人花费”里看。',
};
/** A notice's text, or null when the code is unknown or anything else comes with it (an older Authority's `fields`). */
export function noticeText(code, fields) {
  return typeof code === 'string' && Object.hasOwn(NOTICES, code) && fields === undefined ? NOTICES[code] : null;
}
const MAX_INITIATED_MESSAGES = 4;
/** Most media refs one turn's input carries (the executor's own limit). */
const MAX_MEDIA_REFS = 12;
/** Her own conversation on this channel (authority/src/wake.js `selfStream`): where a private wake-up runs. */
const WAKE_STREAM = 'wechat:self';
const TARGET = /^wechat:private:(Z\d{2})$/;
/** Channel facts kept per conversation until its next turn (memory only). */
const MAX_FACTS = 20;
const DECLINED = new RegExp(`[<＜]\\s*${DECLINE_MARK.slice(1, -1)}\\s*[>＞]`, 'u');
const HOUR_MS = 3600000;
/** Gateway answers that mean the day's cap is used up: group heartbeats rest for an hour after one. */
const SPEND_CODES = ['BUDGET_EXHAUSTED', 'SPEND_RESTRICTED', 'CONTENT_SPEND_RESTRICTED'];
const textPart = text => ({ kind: 'text', status: 'unsent', chars: text.length });
const filePart = ({ name }) => ({ kind: 'attachment', status: 'unsent', ...(name ? { description: name } : {}) });
const markerParts = reply => stickerMarkers(reply).map(({ marker }) => ({ kind: 'sticker', status: 'unsent', reason: 'none', ...(marker.length <= MAX_DELIVERY_MARKER_CHARS ? { marker } : {}) }));
/** What her observation says for one message she meant to send, from its delivery record (as the QQ bridge words it). */
function observedText(text, record) {
  const content = record.kind === 'text' ? text : record.marker ?? '';
  return replayDelivered({ role: 'assistant', content: [{ type: 'text', text: content }], delivery: { parts: [record] } }, plain => plain).content.map(block => block.text).join('').trim();
}
/** The one id the driver gets for one message: the same request and position always give the same id, so a send is
 * never made twice under two ids. */
export const sendIdOf = (requestId, index) => createHash('sha256').update(`${requestId}\0${index}`).digest('hex').slice(0, 32);

export class WeChatBridge {
  /** driver: a DriverClient (DRIVER-API.md). content: the content service through Authority (capabilities/media/
   * client.js ContentClient, this channel's credential), always in the scope of the conversation at hand: a finished
   * background job's result, and the person's pictures and stickers (filed under their message, looked at); without it
   * no job is told here and no picture is looked at. pacing: capabilities/qq/pacing.js.
   * holdMs: SEND_HOLD_MS. group: group.js GROUP (or its overrides). random, sleep, clock, setTimer, clearTimer: tests
   * pass their own. log: one line to the service's output (never message text). */
  constructor({ authority, port, driver, executor, content, settingsFile, stateFile, clock = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), pacing = PACING, holdMs = SEND_HOLD_MS, group = GROUP,
    random = Math.random, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = timer => clearTimeout(timer), log = line => process.stderr.write(line + '\n') }) {
    Object.assign(this, { authority, port, driver, executor, content, settingsFile, stateFile, clock, sleep, pacing, holdMs, random, setTimer, clearTimer, log });
    this.settings = fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, 'utf8')) : null;
    // records: one per message (by its opaque request id) and per run she starts; sends: one per message handed to the
    // driver (by sendId: status, time, length; never the text); cursor: the last driver event taken.
    this.state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { cursor: null, records: {}, sends: {} };
    this.state.records ||= {}; this.state.sends ||= {}; if (this.state.cursor === undefined) this.state.cursor = null;
    for (const send of Object.values(this.state.sends)) if (send.status === 'sending') send.status = 'unknown';
    // driverVersion, driverFiles: what the driver says it is and whether it can send files, asked once per connection.
    this.connected = false; this.driverState = null; this.driverVersion = null; this.driverFiles = false; this.admitted = new Set();
    // Driver events being taken now (by seq): the long poll and the look before a send may both get one.
    this.taking = new Set();
    // The turns (their records) that have handed a message to the driver and have not ended: a stop waits for these.
    this.handing = new Set(); this.stopping = false; this.stopped = new Promise(resolve => { this.markStopped = resolve; });
    // The serial queue per conversation, the slots and the bursts (capabilities/channels/turns.js, as on QQ).
    this.turns = new TurnQueue(this, { concurrency: CONCURRENCY, streamQueueLimit: STREAM_QUEUE_LIMIT, limits: { media: Infinity, chars: BURST_MAX_CHARS }, measure: entry => ({ chars: entry.message.chars }), pendingFile: pendingFileOf(stateFile) });
    // A restart: a message received in the last RECOVER_MS whose turn had not started sending is answered again (recover,
    // with the first round of events); any other queued one did not run; what was being sent is unknown, and stays so
    // (never sent again).
    this.turns.restart(this.state.records);
    // Replies with a file that a restart cut off after sending had begun: what became of them is told once (settleCut).
    this.cut = Object.entries(this.state.records).filter(([requestId, item]) => item.parts && !this.turns.recoverable.some(entry => entry.requestId === requestId));
    // What messages of her night say beyond their observation, until her morning turn (night.js). Never a new turn.
    this.night = new NightContent({ file: nightFileOf(stateFile), clock: this.clock, log: line => this.log(line) });
    this.arrivals = 0;
    // Channel facts (recall, gap, sent from the phone) by conversation, until its next turn. Memory only. Facts of the
    // whole channel (a gap with account '*') go to the next turn of every conversation: `wide` holds the latest few, and
    // `wideTaken` per conversation the arrival up to which it has had them.
    this.facts = new Map(); this.wide = []; this.wideTaken = new Map();
    // Groups, in memory only: the enabled ones (each with the lines kept until her next turn there), the groups seen
    // lately with their titles (for the operator's list; nothing of what was said), codes two titles share, the names
    // she answers to, the sliding-window limits, and until when heartbeats rest after the daily cap stopped one.
    this.groupSettings = group; this.groups = new Map(); this.seenGroups = new Map(); this.collided = new Set(); this.callNames = []; this.driverGroups = [];
    this.groupLimits = new Limiter(); this.groupActive = 0; this.groupWaiting = []; this.groupProbe = null; this.heartbeatsRestUntil = 0;
    const startedAt = clock();
    this.cleanup = createCleanupParty({ authority, party: 'bridge', forget: async job => ({ ...this.forgetDispatch(job), startedAt }) });
  }
  write(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = file + '.tmp'; fs.writeFileSync(temporary, JSON.stringify(value) + '\n', { mode: 0o600 }); fs.renameSync(temporary, file);
  }
  save() { this.write(this.stateFile, this.state); }
  /** The process is stopping: no message is handed to the driver from here on. -> resolves once every turn that had
   * already handed one over has ended as any turn does (its rest unsent, `partial`, reported and observed); at once
   * when there is none. A turn that had handed over nothing stops where it is, and the next start takes it up again
   * (turns.js `restart`). The caller bounds the wait (main.mjs). */
  stop() {
    this.stopping = true; this.markStopped();
    return new Promise(resolve => { this.allEnded = resolve; this.turnEnded(null); });
  }
  turnEnded(item) { this.handing.delete(item); if (this.stopping && !this.handing.size) this.allEnded(); }
  /** Asked right before a turn hands over its first message; while stopping it never answers. */
  mayHandOver() { return this.stopping ? new Promise(() => {}) : undefined; }
  /** Reads the driver's state; unreachable: not connected, state unknown. */
  async refreshState() {
    let value;
    try { value = await this.driver.state(); this.connected = true; this.driverState = value.state; this.learnGroups(value.groups); }
    catch { this.connected = false; this.driverState = null; this.driverVersion = null; this.driverFiles = false; return null; }
    if (this.driverVersion === null) { const { version, files } = await this.driver.health().catch(() => ({ version: null })); Object.assign(this, { driverVersion: version, driverFiles: files === true }); }
    return value;
  }
  /** Can a file be sent now? Only when the driver says so (`/health` `files`; one before 0.5.0 says nothing). */
  get sendsFiles() { return this.connected && this.driverFiles && Boolean(this.content); }
  get loggedIn() { return this.connected && this.driverState === 'LOGGED_IN'; }
  /** `driver`: the version of the running driver (null: not known now) and the one this release was made with. */
  async status() {
    const world = (await this.authority.health()).world;
    return { connected: this.connected, loggedIn: this.loggedIn, driverState: this.driverState, configured: Boolean(this.settings?.ownerAccount), paused: world.paused, driver: { version: this.driverVersion, expected: DRIVER_VERSION } };
  }
  /** The owner's own conversation: the remark code the owner has as a friend of this account. Only while paused. */
  async configure({ ownerAccount }) {
    if (!(await this.authority.health()).world.paused || typeof ownerAccount !== 'string' || !ACCOUNT.test(ownerAccount)) throw new Error('WECHAT_CONFIGURATION_NOT_READY');
    this.settings = { ownerAccount }; this.write(this.settingsFile, this.settings);
    return this.status();
  }
  peopleStatus() {
    return { admitted: this.admitted.size, active: this.active, waiting: this.waiting.length, conversationsQueued: this.streams.size };
  }
  /** One round of the driver's events: everything after the last one taken, in order. Each is taken (receive) before
   * the cursor moves past it, and the cursor is written at once. The first round ever starts at the driver's newest
   * event: nothing from before the bridge existed is answered. signal: the process is stopping: the wait ends at once
   * (DRIVER_ABORTED, which says nothing about the driver), and an event not begun yet is left for the next start (the
   * cursor has not passed it). -> the turns started (promises; tests wait on them). */
  async pollEvents(wait = EVENTS_WAIT_S, signal) {
    // What a restart found unanswered is taken up once, beside the first round (it does not hold the events back).
    await this.settleCut(); void this.recover();
    if (this.state.cursor === null) {
      const value = await this.driver.state({ signal });
      this.state.cursor = value.lastEventSeq; this.save();
      this.log(`wechat: reading events after ${value.lastEventSeq}`);
    }
    let answer;
    try { answer = await this.driver.events({ after: this.state.cursor, wait, signal }); this.connected = true; }
    catch (error) { if (error.code !== 'DRIVER_ABORTED') { this.connected = false; this.driverVersion = null; } throw error; }
    // The driver lost its counter: start again from its newest (what lies between is not known).
    if (answer.lastEventSeq < this.state.cursor) { this.log('wechat driver: event seq went back; reading from its newest'); this.state.cursor = answer.lastEventSeq; this.save(); return []; }
    return this.takeEvents(answer.events, signal);
  }
  /** Takes events after the cursor, in order, each once: one already taken or being taken (by the other caller) is
   * skipped, and the cursor only moves forward. -> the turns started. */
  async takeEvents(events, signal) {
    const turns = [];
    for (const raw of events.filter(event => Number.isSafeInteger(event?.seq) && event.seq > this.state.cursor).sort((a, b) => a.seq - b.seq)) {
      if (signal?.aborted) break;
      if (raw.seq <= this.state.cursor || this.taking.has(raw.seq)) continue;
      this.taking.add(raw.seq);
      // A turn that fails is its record's status; nobody awaits it in the process (main.mjs), so it never goes unhandled.
      try { const taken = await this.receive(raw); if (taken?.done) { taken.done.catch(() => {}); turns.push(taken.done); } } catch { this.log('wechat event: not taken'); }
      finally { this.taking.delete(raw.seq); }
      if (raw.seq > this.state.cursor) { this.state.cursor = raw.seq; this.save(); }
    }
    return turns;
  }
  /** Before a reply goes out: the driver's events now (no wait), then whether the person said more in this conversation
   * that no turn has taken yet. The driver not answering: what the bridge has already is all it knows. */
  async newerWaiting(streamId) {
    if (this.state.cursor !== null) {
      try { const answer = await this.driver.events({ after: this.state.cursor, wait: 0 }); if (answer.lastEventSeq >= this.state.cursor) await this.takeEvents(answer.events); } catch {}
    }
    return this.turns.newerWaiting(streamId);
  }
  addFact(streamId, arrival, line) {
    const list = [...(this.facts.get(streamId) ?? []), { arrival, line }].slice(-MAX_FACTS);
    this.facts.delete(streamId); this.facts.set(streamId, list);
    while (this.facts.size > 200) this.facts.delete(this.facts.keys().next().value);
  }
  /** The facts of a conversation that came before `arrival`, taken out, with the channel-wide ones it has not had yet
   * (of the last STALE_EVENT_MS only: an old gap says nothing about a conversation that starts now). */
  takeFacts(streamId, arrival) {
    const list = this.facts.get(streamId) ?? [], taken = list.filter(fact => fact.arrival < arrival), left = list.filter(fact => fact.arrival >= arrival);
    if (left.length) this.facts.set(streamId, left); else this.facts.delete(streamId);
    const since = this.wideTaken.get(streamId) ?? 0, wide = this.wide.filter(fact => fact.arrival > since && fact.arrival < arrival && this.clock() - fact.at <= STALE_EVENT_MS).map(({ arrival: at, line }) => ({ arrival: at, line }));
    if (wide.length) { this.wideTaken.delete(streamId); this.wideTaken.set(streamId, arrival); while (this.wideTaken.size > 200) this.wideTaken.delete(this.wideTaken.keys().next().value); }
    return [...taken, ...wide];
  }
  /** One driver event. Nothing is read before the owner's conversation is configured. A malformed event, an account
   * without a remark code and a stale event are dropped. A channel fact waits for the conversation's next turn. A
   * message of the person: the person is admitted (the owner is bound already), a record is written, and it joins its
   * conversation's burst. -> { done } (the turn that answers it) or null. */
  async receive(raw, recovered = null) {
    const cfg = this.settings, arrival = ++this.arrivals;
    if (!cfg?.ownerAccount) return null;
    const event = eventFromDriver(raw, { now: recovered?.receivedAt ?? this.clock() });
    if (!event) {
      this.log('wechat event ignored: not a taken shape or account');
      // A text the screen read that is longer than the bridge takes: dropped, and the ceiling record says so.
      const read = raw?.kind === 'text' && typeof raw.text === 'string' ? raw.text.replace(/\r\n?/g, '\n').trim().length : 0;
      if (read > MAX_TEXT_CHARS) reportCeiling(this.authority, this.log, 'wechat.ocr_text', { chars: read, max: MAX_TEXT_CHARS });
      return null;
    }
    if (event.at < this.clock() - STALE_EVENT_MS) { this.log('wechat event ignored: stale'); return null; }
    if (event.group) return this.receiveGroup(event, cfg, arrival, raw, recovered);
    if (event.channelWide) { this.wide = [...this.wide, { arrival, at: this.clock(), line: event.fact }].slice(-MAX_FACTS); return null; }
    const { account } = event, streamId = streamOf(account), owner = account === cfg.ownerAccount;
    if (event.fact) { this.addFact(streamId, arrival, event.fact); return null; }
    if (!owner && !this.admitted.has(account)) {
      try { await this.authority.admitPerson({ uid: account, actorId: actorOf(account), streamId }); this.admitted.add(account); } catch { return null; }
    }
    const message = event.message, { observation } = message, requestId = wechatRequestId(observation);
    if (this.state.records[requestId] && !this.turns.resumes(requestId, this.state.records[requestId])) return null;
    // Taken up again after a restart: what its reply had attached stays with it (the content service hands that out once).
    const attached = this.state.records[requestId]?.files, item = this.state.records[requestId] = { status: 'queued', ...(attached === undefined ? {} : { files: attached }) }; this.save();
    // The event is kept until this message's turn has ended (a restart meanwhile answers it: recover).
    const receivedAt = recovered?.receivedAt ?? this.clock();
    this.turns.remember(requestId, raw, receivedAt);
    let done = null;
    try {
      const world = (await this.authority.health()).world; item.worldRevision = world.revision;
      if (world.paused || this.turns.full(streamId)) {
        if (!world.paused) reportCeiling(this.authority, this.log, 'wechat.stream_queue', { queued: this.turns.queued(streamId), max: this.turns.streamQueueLimit });
        item.status = 'paused'; this.save(); return null;
      }
      // Asleep: Authority keeps the message for her morning turn and nothing else happens (as on QQ).
      if (await this.keptForMorning(message, requestId, item)) return null;
      const scope = await this.authority.context({ streamId, query: message.queryText.slice(0, 512), budgetChars: 1 });
      if (!Number.isSafeInteger(scope.memoryEpoch) || scope.memoryEpoch < 0 || typeof scope.entityId !== 'string') { item.status = 'failed'; this.save(); return null; }
      item.memoryEpoch = scope.memoryEpoch; item.entityId = scope.entityId;
      await this.fetchMedia(message);
      done = this.turns.gather(streamId, { cfg, message, account, requestId, item, arrival, receivedAt, ...(recovered ? { recovered: true } : {}) }, { run: entries => this.process(entries) }).finally(() => this.turns.forget(requestId));
      return { done };
    } finally { if (!done) this.turns.forget(requestId); }
  }
  /** A picture or sticker of the person with a thumbnail, or a file whose bytes the driver has (`mediaId`): fetched once
   * from the driver (each id is answered once, for 10 minutes), kept on the message in memory only until its turn looks
   * at it. A picture the driver opened (`opened`) comes instead of its thumbnail when it is there. Not fetched (no content service, the driver no longer has it, or it did not answer): the message keeps its
   * line. */
  async fetchMedia(message) {
    if (!message.mediaId || !this.content) return;
    const what = message.file ? 'file' : 'picture', { opened } = message;
    if (opened) {
      try { const data = await this.driver.picture(opened.mediaId); if (data) { message.media = data; message.seen = openedSeen(opened); return; } }
      catch (error) { this.log(`wechat picture: the opened one not fetched - ${typeof error?.code === 'string' && /^[A-Z_]{1,64}$/.test(error.code) ? error.code : 'failed'}`); }
    }
    try { const data = await (message.file ? this.driver.file(message.mediaId) : this.driver.media(message.mediaId)); if (data) message.media = data; else this.log(`wechat ${what}: no longer held by the driver`); }
    catch (error) { this.log(`wechat ${what}: not fetched - ${typeof error?.code === 'string' && /^[A-Z_]{1,64}$/.test(error.code) ? error.code : 'failed'}`); }
  }
  /** The line of a picture, sticker or file message that was fetched, once its observation is filed: its own line and
   * what the content service made of it (shared with QQ: capabilities/channels/perception.js), each description
   * labelled machine-made, and what it is of: a thumbnail cut from a screenshot, or the opened picture. A sticker is only recognised, never collected into
   * her library (`collect: false`); a file is read as its text or the reason it could not be. Anything that goes wrong: the "not read" line, as without the bytes. The
   * bytes leave the message here, whatever happens. -> { line, refs } */
  async seeMedia(scope, entry) {
    const { message } = entry, { media, file } = message; delete message.media;
    if (!media) return { line: message.line, refs: [] };
    const sticker = message.sticker === true;
    try {
      const call = (action, fields) => this.content.call({ streamId: scope.streamId, memoryEpoch: scope.memoryEpoch, action, ...fields });
      if (file) {
        const { refs, descriptions } = await perceiveFile(call, message.observation.eventId, { data: media, name: file.name });
        return { line: file.line + derivedBlock(descriptions, refs), refs };
      }
      const { refs, descriptions } = await perceive(call, message.observation.eventId, [{ kind: 'image', ...(sticker ? { sticker: true, collect: false } : {}) }], { bytes: () => media.toString('base64'), seen: message.seen ?? THUMBNAIL_SEEN });
      return { line: FACTS[sticker ? 'stickerShown' : 'imageShown'] + derivedBlock(descriptions, refs), refs };
    } catch (error) {
      this.log(`wechat ${file ? 'file: not read' : 'picture: not looked at'} - ${typeof error?.code === 'string' && /^[A-Z_]{1,64}$/.test(error.code) ? error.code : 'failed'}`);
      return { line: message.line, refs: [] };
    }
  }
  /** Is she asleep now (authority/src/initiations.js "Her night")? An Authority without it, or not answering: awake. */
  async asleep() {
    if (typeof this.authority.sleepState !== 'function') return false;
    try { return (await this.authority.sleepState())?.asleep === true; } catch { return false; }
  }
  /** A person's private message while she may be asleep (as on QQ): kept by Authority for her morning turn (the record
   * says `night`, or `forgotten`; no turn, no lease, no model), or she is awake and nothing is kept. */
  async keptForMorning(message, requestId, item) {
    const { observation } = message;
    if (typeof this.authority.asleepObserve !== 'function') return false;
    let kept; try { kept = await this.authority.asleepObserve(observation); } catch { return false; }
    if (kept?.asleep !== true) return false;
    if (!kept.forgotten) this.keepOvernight(message, requestId);
    item.status = kept.forgotten ? 'forgotten' : 'night'; this.save();
    return true;
  }
  /** What a message of her night says beyond its observation is kept for her morning turn (night.js; a voice's
   * transcript is in its observation). A picture, sticker or file is fetched and looked at now, beside everything else (the
   * driver holds it for 10 minutes only): no turn, no lease, and no later message waits for it. One that cannot be
   * looked at keeps its observation's line (a file: its card's). */
  keepOvernight(message, requestId) {
    const { streamId } = message.observation;
    if (message.quote || message.low) this.night.keep(requestId, streamId, { ...(message.quote ? { quote: message.quote } : {}), ...(message.low ? { low: true } : {}) });
    else if (message.lookup !== undefined && !message.observation.transcript) this.night.keep(requestId, streamId, { line: message.line, lookup: message.lookup });
    if (message.mediaId && this.content) {
      const fetched = this.fetchMedia(message);
      this.night.look(requestId, streamId, async () => {
        await fetched;
        if (!message.media) return null;
        const { memoryEpoch } = await this.authority.context({ streamId, query: '', budgetChars: 1 }), { line, refs } = await this.seeMedia({ streamId, memoryEpoch }, { message });
        return refs.length || line !== message.line ? { line, refs, ...(message.lookup === undefined ? {} : { lookup: message.lookup }) } : null;
      });
    }
  }
  /** Her morning (`night`: nightOf) with what is kept of its messages, within `room` characters more; pictures still
   * being looked at are waited for, at most NIGHT_LOOK_WAIT_MS. -> { morning, refs } */
  async nightContent(streamId, morning, night, room) {
    if (!night) return { morning, refs: [] };
    const looks = this.night.looks(streamId);
    if (looks.length) {
      let timer;
      await Promise.race([Promise.all(looks), new Promise(resolve => { timer = this.setTimer(resolve, NIGHT_LOOK_WAIT_MS); })]);
      this.clearTimer(timer);
    }
    const { left, ...value } = withNight(morning, night, eventId => this.night.entries[wechatRequestId({ streamId, eventId })], room);
    if (left) reportCeiling(this.authority, this.log, 'wechat.night_content', { left, max: MAX_TURN_CHARS });
    return value;
  }
  /** Her morning turn, or the turn it rode on, is over, however it ended: Authority hands that night out once, so what
   * was kept of it goes. */
  nightOver(streamId, night) {
    if (!night) return;
    try { this.night.remove([...night.earlier, ...night.shown.map(row => row.eventId)].map(eventId => wechatRequestId({ streamId, eventId }))); }
    catch { this.log('wechat night content: not written'); }
  }
  /** After a restart: the messages it found unanswered go through `receive` again, once the enabled groups are read
   * (turns.js `resume`). Once: -> the same promise, which resolves when their turns have ended. */
  recover() {
    if (this.recovering) return this.recovering;
    if (!this.turns.recoverable.length || !this.settings?.ownerAccount) return Promise.resolve();
    this.recovering = (async () => {
      await this.refreshGroups();
      await this.turns.resume(async entry => { const taken = await this.receive(entry.event, entry); await taken?.done; }, this.state.records);
    })();
    this.recovering.catch(() => {});
    return this.recovering;
  }
  // The shared queue's state (turns.js), as the bridge has always shown it.
  get streams() { return this.turns.streams; }
  get bursts() { return this.turns.bursts; }
  get active() { return this.turns.active; }
  get waiting() { return this.turns.waiting; }
  async current(cfg, observation, item) {
    const scope = await this.authority.context({ streamId: observation.streamId, query: '', budgetChars: 1 }), world = (await this.authority.health()).world;
    return scope.memoryEpoch === item.memoryEpoch && scope.entityId === item.entityId && !world.paused && world.revision === item.worldRevision && this.settings?.ownerAccount === cfg.ownerAccount;
  }
  /** Reads the driver's state now, then waits while it is not logged in, reading it every STATE_POLL_MS, at most
   * holdMs. -> logged in. */
  async waitForLogin() {
    await this.refreshState();
    for (let i = 0; !this.loggedIn; i++) {
      if (i >= Math.ceil(this.holdMs / STATE_POLL_MS)) return false;
      await this.sleep(STATE_POLL_MS); await this.refreshState();
    }
    return true;
  }
  /** One message to the driver, once: the record (`sending`) is written before the call; a send id that has a record
   * is never handed over again by a new attempt. The one exception is the driver's own answer `unknown` with reason
   * `in_progress` (it is still watching the bubble): the same sendId is asked again, at most IN_PROGRESS_ASKS times,
   * which the driver answers with that send's result and never sends again (DRIVER-API.md). A call without a usable
   * answer, and any other `unknown`, stays `unknown`. checkNewer: the driver looks at the chat first; `newer` when the
   * person had said more (nothing was typed: failed with reason `newer_messages`). -> 'sent' | 'failed' | 'unknown' |
   * 'newer'. file: `{ name, data }` in place of text (POST /send-file), by the same rules; one the client refuses to
   * hand over at all is `failed`. */
  async sendOne({ account, text, file, sendId, checkNewer = false }) {
    if (Object.hasOwn(this.state.sends, sendId)) { this.log('wechat send: already tried; not sent again'); return 'unknown'; }
    this.state.sends[sendId] = { status: 'sending', at: this.clock(), ...(file ? { bytes: file.data.length } : { chars: text.length }) }; this.save();
    const ask = () => file ? this.driver.sendFile({ account, name: file.name, data: file.data, sendId, checkNewer }) : this.driver.send({ account, text, sendId, checkNewer });
    let status = 'unknown', newer = false;
    try {
      let answer = await ask();
      for (let asked = 0; answer.status === 'unknown' && answer.reason === 'in_progress' && asked < IN_PROGRESS_ASKS; asked++) answer = await ask();
      status = answer.status; newer = status === 'failed' && answer.reason === 'newer_messages';
    } catch (error) { if (file && error?.code === 'DRIVER_REQUEST_INVALID') status = 'failed'; }
    this.state.sends[sendId].status = status; this.save();
    return newer ? 'newer' : status;
  }
  /** Her delivered message, observed as hers. */
  async delivered(observation, item, sendId, text) {
    item.receipts ||= []; item.receipts.push(sendId); this.save();
    try { await this.port.observe({ eventId: 'wechat:sent:' + sendId, streamId: observation.streamId, actorId: 'wechat:model', role: 'assistant', text, at: this.clock() }); }
    catch { item.unobserved = true; this.save(); }
  }
  /** As a turn ends: what of her reply did not go out, or may not have, as one observation of hers (as on QQ). */
  async undelivered(cfg, observation, item, requestId, parts, meant) {
    const lines = parts.filter(part => part.status !== 'sent').map(part => part.kind === 'text' ? meant.get(part)?.trim() ? observedText(meant.get(part), part) : '' : observedText('', part)).filter(Boolean);
    if (!lines.length || !await this.current(cfg, observation, item).catch(() => false)) return;
    try { await this.port.observe({ eventId: 'wechat:undelivered:' + requestId, streamId: observation.streamId, actorId: 'wechat:model', role: 'assistant', text: lines.join('\n'), at: this.clock() }); }
    catch { item.unobserved = true; this.save(); }
  }
  /** A turn begins: whether she may attach a file to its reply is settled here (`item.files`: true), so that the executor,
   * the event she is told of and a restart all go by the same. -> the executor input's `files`. */
  mayAttach(item) {
    if (item.files === undefined && this.sendsFiles) { item.files = true; this.save(); }
    return item.files === undefined ? {} : { files: true };
  }
  /** The files she attached to the reply of this run (capabilities/media/service.js `pending`, handed out once): the
   * references are kept with the record, the names only in memory. -> [{ ref, name? }] */
  async attached(scope, requestId, item) {
    if (item.files === undefined) return [];
    if (Array.isArray(item.files)) return item.files.map(ref => ({ ref }));
    let parts = [];
    try { parts = (await this.content.call({ streamId: scope.streamId, memoryEpoch: scope.memoryEpoch, action: 'pending', requestId }))?.parts ?? []; }
    catch { this.log('wechat files: what the reply attached is not known'); }
    const files = parts.filter(part => part?.type === 'task-file' && typeof part.ref === 'string').map(({ ref, name }) => ({ ref, name }));
    item.files = files.map(({ ref }) => ref); this.save();
    return files;
  }
  /** What stands for each part of a reply with a file is kept with its record while it is being sent (no text, no name). */
  keepParts(item, stream, parts) {
    if (Array.isArray(item.files) && item.files.length) item.parts = { streamId: stream.streamId, list: parts.map(({ kind, status, chars, reason }) => ({ kind, status, ...(chars === undefined ? {} : { chars }), ...(reason ? { reason } : {}) })) };
  }
  /** Once after a restart: the replies it cut off with a file still to send, or under way, are reported as they stood
   * (never sent again), so she does not take the file for delivered. */
  async settleCut() {
    const cut = this.cut; this.cut = [];
    for (const [requestId, item] of cut) {
      if (this.state.records[requestId] !== item) continue;
      const { streamId, list } = item.parts;
      // The executor not up yet: at the next round of events.
      if (!await this.tellDelivery({ streamId, memoryEpoch: item.memoryEpoch }, requestId, list)) { this.cut.push([requestId, item]); continue; }
      await this.undelivered(this.settings, { streamId }, item, requestId, list, new Map());
      delete item.parts; this.save();
    }
  }
  /** -> false when the executor could not be reached (it may be told again). */
  async tellDelivery(scope, requestId, parts) {
    try { await reportDelivery(this.executor, { scope, requestId, delivery: { parts } }); }
    catch (error) { this.log(`wechat delivery report: ${typeof error?.code === 'string' && /^[A-Z_]{1,64}$/.test(error.code) ? error.code : 'failed'}`); return error?.code !== 'CONVERSATION_UNAVAILABLE'; }
    return true;
  }
  /** Her reply as it may go to the chat: no sticker markers (this channel sends none) and nothing that imitates the
   * delivery lines of her replayed history. */
  sayable(reply) {
    const { text, stripped } = stripDeliveryEcho(takeStickerMarker(reply, () => {}).text);
    if (stripped) this.log('wechat delivery echo stripped');
    return text;
  }
  /** Sends the pieces of one reply in order, each its own message with its own sendId and record. Before each, the
   * pause (the first: what is left of reading and typing; the next ones: typing), then the conversation must still be
   * current and the driver logged in (waited for, at most holdMs). The first that is not `sent` ends it; nothing is
   * sent twice. `failed` means nothing went out (unsent); anything unclear is `unknown`. `newer` (a private reply to
   * the person's messages): before each, the person must not have said more meanwhile (asked here, and of the driver
   * as it opens the chat); if they have, this one and the rest are not sent (`dropped:newer` / `partial:newer`, their
   * parts unsent with reason `newer`) and the next turn answers. After NEWER_RETRIES such turns in a row the reply
   * goes all the same (ceiling `wechat.newer_retries`). A stop of the process ends it before the next one
   * (`partial`; see `stop`). mark: the turn's `end`: every message the turn answers is `sending` from the first
   * handover on, so a restart answers none of them again. files: what `attached` gave; each goes after the words, by all
   * the same rules, its bytes read from the content service as its turn comes (one that is gone is `failed`). parts has a
   * part for each piece, then for each file. -> the turn's status. */
  async sendPieces({ cfg, stream, item, mark, account, requestId, pieces, files = [], parts, first, newer = false }) {
    const check = newer && this.turns.newerCount(stream.streamId) < NEWER_RETRIES;
    let capped = false;
    const held = index => {
      for (const part of parts.slice(index)) if (['text', 'attachment'].includes(part.kind) && part.status !== 'sent') Object.assign(part, { status: 'unsent', reason: 'newer' });
      item.status = 'processing'; this.save();
      this.log('wechat send: the person said more first; held for the next turn');
      return item.receipts?.length ? 'partial:newer' : 'dropped:newer';
    };
    // What comes before each message; -> the status that ends the reply here, 'newer', or nothing (it may go).
    const before = async (index, piece) => {
      if (index) await this.sleep(segmentGap(piece, this.pacing, this.random));
      else if (first && piece) await this.sleep(first(piece));
      if (!await this.waitForLogin()) { this.log('wechat send: held too long while the driver was not logged in'); return item.receipts?.length ? 'partial' : 'held'; }
      if (!await this.current(cfg, stream, item)) return item.receipts?.length ? 'partial' : 'paused';
      if (newer && await this.newerWaiting(stream.streamId)) {
        if (check) return 'newer';
        if (!capped) { capped = true; reportCeiling(this.authority, this.log, 'wechat.newer_retries', { retries: this.turns.newerCount(stream.streamId), max: NEWER_RETRIES }); }
      }
      await this.turns.renew(stream.streamId);
    };
    for (const [index, piece] of [...pieces, ...files.map(() => '')].entries()) {
      const attached = files[index - pieces.length];
      const ended = await (index ? Promise.race([this.stopped.then(() => 'partial'), before(index, piece)]) : before(index, piece));
      if (ended) return ended === 'newer' ? held(index) : ended;
      if (this.stopping) { if (index) return 'partial'; await this.mayHandOver(); }
      let file;
      if (attached) {
        try { const { name, data } = await this.content.call({ streamId: stream.streamId, memoryEpoch: item.memoryEpoch, action: 'asset', ref: attached.ref }); file = { name, data: Buffer.from(data, 'base64') }; parts[index].description = name; }
        catch { this.log('wechat file: not read'); return item.receipts?.length ? 'partial' : 'failed'; }
      }
      this.handing.add(item);
      parts[index].status = 'unknown'; this.keepParts(item, stream, parts); mark('sending');
      const sendId = sendIdOf(requestId, attached ? `file\0${attached.ref}` : index), status = await this.sendOne({ account, ...(file ? { file } : { text: piece }), sendId, checkNewer: check });
      if (status === 'newer') { await this.newerWaiting(stream.streamId); return held(index); }
      if (status === 'failed') { parts[index].status = 'unsent'; return item.receipts?.length ? 'partial' : 'failed'; }
      if (status !== 'sent') return item.receipts?.length ? 'partial_unknown' : 'unknown';
      parts[index].status = 'sent'; this.keepParts(item, stream, parts);
      await this.delivered(stream, item, sendId, observedText(piece, parts[index]));
      item.status = 'processing';
    }
    return item.unobserved ? 'sent_unobserved' : 'sent';
  }
  /** One turn answering a burst of the person's messages, with the channel facts that came before its last one. Each
   * message is observed on its own (a text as OCR read it, `screen-ocr` with its confidence; anything else as its fixed
   * line); her input carries them in order, a low-confidence one marked, the facts as fixed lines where they stand, and
   * the channel's OCR line once at the end. The facts are never observed and are no evidence. As on QQ, her morning of
   * this conversation or a finished job of it may ride on the turn (`carry`, capabilities/channels/completion.js). */
  async process(entries) {
    const turn = [];
    for (const entry of entries) {
      let current; try { current = await this.current(entry.cfg, entry.message.observation, entry.item); } catch { entry.item.status = 'failed'; this.save(); continue; }
      if (current) turn.push(entry); else { entry.item.status = 'paused'; this.save(); }
    }
    if (!turn.length) return;
    const { cfg, account } = turn.at(-1), streamId = streamOf(account);
    let { item } = turn.at(-1);
    const scope = { streamId, memoryEpoch: item.memoryEpoch }, stream = { streamId };
    const end = status => { for (const entry of turn) entry.item.status = status; this.save(); };
    let report = null, stopped = false, carry = null, night = null;
    const meant = new Map();
    try {
      end('processing');
      for (const entry of [...turn]) {
        const observed = await this.port.observe(entry.message.observation);
        if (observed?.forgotten) { entry.item.status = 'forgotten'; this.save(); turn.splice(turn.indexOf(entry), 1); continue; }
        if (typeof observed?.observationId !== 'string' || !observed.observationId) throw new Error('WECHAT_OBSERVATION_UNAVAILABLE');
        entry.observationId = observed.observationId;
      }
      if (!turn.length) return;
      const last = turn.at(-1); ({ item } = last);
      // Pictures, stickers and files that were fetched are looked at now (their message is filed: the content service
      // keeps what it makes under it, and forgetting the message takes it).
      const seen = [];
      for (const entry of turn) seen.push(await this.seeMedia(scope, entry));
      // The executor takes at most MAX_MEDIA_REFS refs (capabilities/conversation/agent.js): past them she still has the
      // descriptions, only not the refs to look again.
      const mediaRefs = seen.flatMap(one => one.refs).slice(0, MAX_MEDIA_REFS);
      const rows = [...this.takeFacts(streamId, last.arrival), ...turn.map((entry, index) => ({ arrival: entry.arrival, line: seen[index].line }))].sort((a, b) => a.arrival - b.arrival);
      const may = this.mayAttach(item);
      const text = [...rows.map(row => row.line), channel('wechat').turnPolicy.ocr].join('\n');
      if (text.length > MAX_TURN_CHARS) throw Object.assign(new Error('WECHAT_MEDIA_CONTEXT_LIMIT'), { code: 'WECHAT_MEDIA_CONTEXT_LIMIT' });
      // What her memory is looked up by: the person's words; a turn without any (pictures, stickers, voice, cards only)
      // goes by what a voice's transcript or a card says and what was seen in the pictures (as on QQ), else by nothing
      // (the executor refuses an empty one).
      const queryText = (turn.map(entry => entry.message.queryText).filter(Boolean).join('\n') || turn.map((entry, index) => entry.message.lookup || (seen[index].refs.length ? seen[index].line : '')).filter(Boolean).join('\n')).slice(-512);
      // What the person typed themselves (`queryText` is a text message's words, '' for anything else).
      const typedChars = turn.reduce((total, entry) => total + typedLength(entry.message.queryText), 0);
      const evidence = turn.map(entry => ({ ref: entry.observationId, eventId: entry.message.observation.eventId, role: 'user' }));
      if (!await this.current(cfg, stream, item)) return end('paused');
      const requestId = last.requestId;
      // A turn taken up again after a restart takes nothing along: if the executor had already run it, its stored reply
      // is replayed and what was handed out now would be counted as told without reaching her.
      carry = turn.some(entry => entry.recovered) ? null : await this.carry(scope, may);
      let input, refs = mediaRefs;
      if (carry?.morning) {
        night = nightOf(carry.morning, carry.night);
        const kept = await this.nightContent(streamId, carry.morning, night, MAX_TURN_CHARS - carry.morning.text.length - 1 - text.length);
        carry.morning = kept.morning; refs = [...kept.refs, ...mediaRefs].slice(-MAX_MEDIA_REFS);
      }
      ({ input, carry } = withCarried(this, carry, { text, ...(queryText ? { queryText } : {}), typedChars, evidence, ...may, ...(refs.length ? { mediaRefs: refs } : {}) }));
      await this.turns.renew(streamId);
      // With a picture she may look at it again in the turn (as on QQ): the executor gets longer.
      const reply = await executeConversation(this.executor, { scope, requestId, input, ...(refs.length ? { timeoutMs: 420000 } : {}) });
      // The night's messages were in a stored turn: she has read them, whether or not she answers.
      if (carry?.morning) carried(this, carry);
      const said = this.sayable(reply);
      if (DECLINED.test(said)) return end('declined');
      // She has the result now, in a stored turn: it counts as told, whatever becomes of sending the reply.
      carried(this, carry);
      const pieces = splitReply(said).filter(piece => piece.trim()), files = await this.attached(scope, requestId, item);
      report = { requestId, parts: [...pieces.map(textPart), ...files.map(filePart), ...markerParts(reply)] };
      pieces.forEach((piece, index) => meant.set(report.parts[index], piece));
      if (!report.parts.length) report.parts = [{ kind: 'text', status: 'unsent' }];
      if (!pieces.length && !files.length) return end('failed');
      const readChars = turn.reduce((n, entry) => n + entry.message.chars, 0), lastAt = Math.max(...turn.map(entry => entry.receivedAt));
      const status = await this.sendPieces({ cfg, stream, item, mark: end, account, requestId, pieces, files, parts: report.parts, newer: true, first: piece => firstDelay(piece, readChars, this.clock() - lastAt, this.pacing, this.random) });
      stopped = status.endsWith(':newer');
      end(status);
    } catch (error) {
      const sending = item.status === 'sending';
      end(sending ? item.receipts?.length ? 'partial_unknown' : 'unknown' : item.receipts?.length ? 'partial' : error?.code === 'BUDGET_EXHAUSTED' ? 'budget_exhausted' : 'failed');
      this.failedBecause(turn.map(entry => entry.item), error, 'wechat turn');
      // The daily cap stopped this turn: Authority is told and tells the owner (the person gets silence, as before).
      if (!sending && !item.receipts?.length && error?.code === 'BUDGET_EXHAUSTED') await this.limitHit(streamId, 'budget_exhausted');
    } finally {
      // Turns stopped for newer messages are counted per conversation (NEWER_RETRIES); any other end starts over.
      this.turns.newerEnded(streamId, stopped);
      if (report?.parts.length) { await this.tellDelivery(scope, report.requestId, report.parts); await this.undelivered(cfg, stream, item, report.requestId, report.parts, meant); }
      if (item.parts) { delete item.parts; this.save(); }
      this.nightOver(streamId, night);
      await carryEnded(this, carry);
      this.turnEnded(item);
    }
  }
  /** As an ordinary turn of `scope` begins: what rides on it (capabilities/channels/completion.js `takeCarried`). */
  async carry(scope, may) {
    if (!this.content) return null;
    return takeCarried(this, scope, { prefix: INITIATION_PREFIX, ...may, read: ref => this.jobResult(scope, ref) });
  }
  /** A finished job's result, read from the content service inside this conversation's own scope; Authority never
   * carries the text, and a job of another conversation cannot be read here. */
  jobResult(scope, ref) { return this.content.call({ streamId: scope.streamId, memoryEpoch: scope.memoryEpoch, action: 'jobResult', ref }); }
  /** A turn that ended without her reply: why (an error code, never any text), in the log and with each message's record. */
  failedBecause(items, error, what) {
    const code = [error?.code, error?.message].find(value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value)) ?? 'ERROR';
    for (const item of new Set(items)) if (!['sent', 'sent_unobserved'].includes(item.status)) item.reason = code;
    this.save();
    this.log(`${what} ended: ${items[0]?.status ?? 'failed'} - ${code}`);
  }
  /** Forgetting inside the running bridge (only once the channel declares `forget`; see its manifest): the record of
   * each forgotten message becomes a tombstone, and the channel facts kept in memory go. */
  forgetDispatch(job) {
    if (!Array.isArray(job?.sourceEvents)) throw new Error('WECHAT_FORGET_PLAN');
    const dispatchForgotten = forgetRecords(this.state.records, job.sourceEvents);
    if (dispatchForgotten) this.save();
    if (forgetPending(this.turns.pending, job.sourceEvents)) this.turns.savePending();
    // What is kept of a night's message, and the result of a look at its picture still under way.
    this.night.remove(job.sourceEvents.map(wechatRequestId));
    this.facts.clear(); this.wide = [];
    // The group lines kept in memory go as well (one of them may be what was forgotten).
    for (const group of this.groups.values()) { group.buffer = new GroupBuffer(this.groupSettings); group.pending = 0; }
    return { dispatchForgotten };
  }
  // ---- Groups. She listens only in the groups Authority says are enabled; she answers when called (as on QQ), and
  // now and then looks in on the talk by herself (a heartbeat) and says something only if she wants to. The numbers
  // are group.js GROUP (or wechat-bridge.json `group`). ----
  /** The enabled groups of this channel and the names she answers to, as Authority lists them. A group no longer
   * listed is dropped with its kept lines; a new one starts empty. The initiation timer calls this, and the control
   * socket after the operator enabled or disabled a group. */
  refreshGroups() {
    if (typeof this.authority?.groups !== 'function') return Promise.resolve();
    if (this.groupProbe) return this.groupProbe;
    const probe = Promise.resolve().then(async () => {
      try {
        const listed = await this.authority.groups();
        if (!Array.isArray(listed?.groups)) return;
        const wanted = new Set(listed.groups.map(row => row?.streamId).filter(streamId => typeof streamId === 'string' && GROUP_STREAM.test(streamId)));
        for (const streamId of [...this.groups.keys()]) if (!wanted.has(streamId)) this.groups.delete(streamId);
        for (const streamId of wanted) if (!this.groups.has(streamId)) this.groups.set(streamId, { streamId, code: GROUP_STREAM.exec(streamId)[1], account: null, buffer: new GroupBuffer(this.groupSettings), seen: new Set(), pending: 0, lastHeartbeatAt: -Infinity });
        this.learnGroups(this.driverGroups);
        this.callNames = Array.isArray(listed.callNames) ? listed.callNames.filter(name => typeof name === 'string' && name.length <= 64).slice(0, 16) : [];
      } catch {}
    }).finally(() => { if (this.groupProbe === probe) this.groupProbe = null; });
    this.groupProbe = probe; return probe;
  }
  /** The driver's list of groups it has read since it started (`/state` `groups`, DRIVER-API.md), kept for the next
   * read of the enabled list. For each enabled group in it: its title is remembered for the operator's list and the
   * collision check (a code seen with another title is dropped, as for an event), and its account is taken for sending
   * and heartbeats when no event of it has come since the bridge started. Titles are never written to disk: after a
   * restart of both the bridge and the driver a group is known again only once it speaks. */
  learnGroups(rows) {
    if (!Array.isArray(rows)) return;
    this.driverGroups = rows;
    for (const row of rows) {
      const raw = typeof row?.title === 'string' ? row.title : '', title = normal(raw);
      if (row?.account !== GROUP_ACCOUNT + raw || !title || [...title].length > MAX_TITLE_CHARS) continue;
      const code = groupCode(title), group = this.groups.get(groupStream(code));
      if (!group) continue;
      const known = this.seenGroups.get(code);
      if (known && known.title !== title) this.collided.add(code);
      if (this.collided.has(code)) continue;
      const memberCount = Number.isSafeInteger(row.memberCount) && row.memberCount >= 1 && row.memberCount <= 10000 ? row.memberCount : null;
      if (!known) { this.seenGroups.set(code, { title, memberCount }); while (this.seenGroups.size > 40) this.seenGroups.delete(this.seenGroups.keys().next().value); }
      group.account ??= row.account;
    }
  }
  /** Operator (control socket): the groups the driver showed lately (title, size when the screen says it) and which
   * of them she listens in. A group never shows up here before somebody in it has written. */
  groupList() {
    return { groups: [...this.seenGroups].filter(([code]) => !this.collided.has(code)).map(([code, row]) => ({ groupId: code, name: row.title, memberCount: row.memberCount, listening: this.groups.has(groupStream(code)) })) };
  }
  /** Operator (control socket), before a group is enabled: has the driver shown it, and how large is it (null: the
   * screen did not say). Whether the owner is in it cannot be read from the screen. */
  groupCheck(groupId) {
    const row = typeof groupId === 'string' ? this.seenGroups.get(groupId) : undefined;
    return { seen: Boolean(row) && !this.collided.has(groupId), memberCount: row?.memberCount ?? null, maxMembers: this.groupSettings.maxMembers };
  }
  /** One group turn at a time (the screen has one input box); it waits here before it takes one of the slots. */
  async groupGate(job) {
    if (this.groupActive >= 1) await new Promise(resolve => this.groupWaiting.push(resolve)); else this.groupActive++;
    try { return await job(); } finally { const next = this.groupWaiting.shift(); if (next) next(); else this.groupActive--; }
  }
  /** A line nobody called her with: kept in memory only, and counted for the next heartbeat. */
  hear(group, line) { group.buffer.push(line, this.clock()); group.pending++; }
  /** A member's message in a group. The group is remembered for the operator's list (its title, never what was said).
   * Not an enabled group: dropped at once. A code two titles share: dropped. Otherwise it is a line of that group,
   * kept in memory only, unless it calls her (capabilities/qq/group.js `addressed`; there is no quote to her on this
   * screen): then, within the limits, it joins the group's burst and is answered by one group turn. */
  async receiveGroup(event, cfg, arrival, raw, recovered = null) {
    const { title, code, streamId, speaker, actorId, mentionsSelf, memberCount } = event.group, known = this.seenGroups.get(code);
    if (known && known.title !== title) this.collided.add(code);
    if (this.collided.has(code)) { this.log('wechat group: two titles share one code; not taken'); return null; }
    this.seenGroups.delete(code); this.seenGroups.set(code, { title, memberCount: memberCount ?? known?.memberCount ?? null });
    while (this.seenGroups.size > 40) this.seenGroups.delete(this.seenGroups.keys().next().value);
    const group = this.groups.get(streamId);
    if (!group) return null;
    group.account = event.account;
    // A system line (a recall, a join, ...): context only. Not a call, not counted for a heartbeat, never recorded.
    if (event.group.system) {
      const { eventId, head, read } = event.notice;
      if (group.seen.has(eventId)) return null;
      group.seen.add(eventId); while (group.seen.size > 500) group.seen.delete(group.seen.values().next().value);
      group.buffer.push({ eventId, system: true, text: read ? `${head} ${flat(read)}` : head, at: event.at, arrival }, this.clock());
      return null;
    }
    const { message } = event, { observation } = message, requestId = wechatRequestId(observation), settings = this.groupSettings;
    if (this.state.records[requestId] && !this.turns.resumes(requestId, this.state.records[requestId]) || group.seen.has(observation.eventId)) return null;
    group.seen.add(observation.eventId); while (group.seen.size > 500) group.seen.delete(group.seen.values().next().value);
    // A mention is plain text here: `@` and a name that is none of hers mentions somebody else (`@所有人` included).
    const own = this.callNames.map(name => normal(name).toLowerCase()).filter(Boolean);
    const mentions = [...message.typedText.matchAll(/@(\S+)/gu)].map(match => normal(match[1]).toLowerCase()).filter(word => !own.some(name => word.startsWith(name)));
    const by = addressed({ mentionsSelf, mentions, typedText: message.typedText }, { callNames: this.callNames });
    const cut = by ? 2000 : settings.contextLineChars, typed = flat(message.typedText);
    const said = [...typed].length > cut ? [...typed].slice(0, cut - 1).join('') + '…' : typed;
    if ([...typed].length > cut) reportCeiling(this.authority, this.log, 'wechat.group_line', { chars: [...typed].length, max: cut });
    const line = { eventId: observation.eventId, actorId, name: cardOf(speaker), observation, text: message.typedText ? said + (message.low ? ' ' + GROUP_FACTS.lowConfidence : '') : message.line, at: observation.at, arrival };
    if (!by) { this.hear(group, line); return null; }
    const silent = name => { this.log(`wechat group limited: ${name}`); this.hear(group, line); return null; };
    // Asleep: silent, before any limit counts the call.
    if (await this.asleep()) return silent('asleep');
    if (!this.groupLimits.allow(`sender\0${streamId}\0${actorId}`, settings.perSenderTurns, settings.perSenderWindowMs, this.clock())) return silent('perSenderTurns');
    if (this.groupTurnsToday(streamId) >= settings.perGroupTurnsPerDay) return silent('perGroupTurnsPerDay');
    if (!this.bursts.has(streamId) && (this.streams.get(streamId)?.queued ?? 0) >= settings.queuedTurns) { this.state.records[requestId] = { status: 'dropped:busy' }; this.save(); return silent('queuedTurns'); }
    const item = this.state.records[requestId] = { status: 'queued' }; this.save();
    // Kept until this call's turn has ended (as in a private conversation).
    this.turns.remember(requestId, raw, recovered?.receivedAt ?? this.clock());
    try {
      const world = (await this.authority.health()).world; item.worldRevision = world.revision;
      if (world.paused) { item.status = 'paused'; this.save(); this.turns.forget(requestId); return null; }
      const scope = await this.authority.context({ streamId, query: '', budgetChars: 1 });
      if (!Number.isSafeInteger(scope.memoryEpoch) || scope.memoryEpoch < 0 || typeof scope.entityId !== 'string') throw new Error('WECHAT_GROUP_SCOPE');
      item.memoryEpoch = scope.memoryEpoch; item.entityId = scope.entityId;
    } catch (error) {
      // Authority no longer has this group enabled (403): she is silent, and the list is read again.
      item.status = error?.status === 403 ? 'dropped:disabled' : 'failed'; this.save(); this.turns.forget(requestId);
      if (error?.status === 403) void this.refreshGroups();
      return null;
    }
    // A group is nobody's: its turn takes no person's lease.
    return { done: this.turns.gather(streamId, { cfg, message, requestId, item, arrival, receivedAt: this.clock(), by, line }, { max: settings.burstMaxMessages, run: entries => this.processGroup(group, entries), gate: job => this.groupGate(job), lease: false }).finally(() => this.turns.forget(requestId)) };
  }
  /** Turns (or heartbeats) of one group counted for today (Beijing day), kept in the state file: a restart does not
   * reset them. */
  countToday(key, streamId) {
    const day = beijingDay(this.clock());
    if (this.state[key]?.day !== day) this.state[key] = { day, counts: {} };
    return this.state[key].counts[streamId] ?? 0;
  }
  groupTurnsToday(streamId) { return this.countToday('groupTurns', streamId); }
  /** The turn answering the messages that called her in one group (see groupTurn). */
  async processGroup(group, entries) {
    const turn = [];
    for (const entry of entries) {
      let current; try { current = this.groups.get(group.streamId) === group && await this.current(entry.cfg, { streamId: group.streamId }, entry.item); } catch { entry.item.status = 'failed'; this.save(); continue; }
      if (current) turn.push(entry); else { entry.item.status = 'paused'; this.save(); }
    }
    if (!turn.length) return;
    const { cfg, item, requestId } = turn.at(-1);
    return this.groupTurn(group, { cfg, item, requestId, turn });
  }
  /** One round of heartbeats (a timer, every HEARTBEAT_CHECK_MS): each enabled group where enough new lines nobody
   * called her with have come (heartbeatMinNew), whose last heartbeat is long enough ago and whose hourly and daily
   * heartbeats are not used up, and where no call of hers is waiting or running, gets one. Nothing while the owner's
   * conversation is not configured, the driver is not logged in, the world is paused, or the daily cap stopped one
   * lately. -> the heartbeats started (promises; tests wait on them). */
  async heartbeatTick() {
    const cfg = this.settings, started = [];
    if (this.beating || !cfg?.ownerAccount || !this.loggedIn || !this.groups.size || this.clock() < this.heartbeatsRestUntil) return started;
    this.beating = true;
    try {
      const world = (await this.authority.health()).world;
      if (world.paused || await this.asleep()) return started;
      const now = this.clock(), settings = this.groupSettings;
      for (const group of this.groups.values()) {
        const { streamId } = group, key = `heartbeat\0${streamId}`, day = this.countToday('heartbeats', streamId);
        if (heartbeatHeld({ pending: group.pending, lastHeartbeatAt: group.lastHeartbeatAt, busy: !group.account || this.bursts.has(streamId) || this.streams.has(streamId) }, { hour: this.groupLimits.count(key, HOUR_MS, now), day }, settings, now)) continue;
        // Counted as it starts: one she lets pass counts as much as one she speaks in.
        group.pending = 0; group.lastHeartbeatAt = now; this.groupLimits.add(key, now); this.state.heartbeats.counts[streamId] = day + 1; this.save();
        const done = this.turns.enqueue(streamId, () => this.heartbeat(cfg, group, world), job => this.groupGate(job));
        done.catch(() => {}); started.push(done);
      }
    } catch {} finally { this.beating = false; }
    return started;
  }
  /** One heartbeat: a group turn nobody called her to. A call that came meanwhile goes first and this one is dropped. */
  async heartbeat(cfg, group, world) {
    const { streamId } = group;
    if (this.groups.get(streamId) !== group || this.bursts.has(streamId)) return;
    let scope;
    try { scope = await this.authority.context({ streamId, query: '', budgetChars: 1 }); }
    catch (error) { if (error?.status === 403) void this.refreshGroups(); return; }
    if (!Number.isSafeInteger(scope?.memoryEpoch) || scope.memoryEpoch < 0 || typeof scope.entityId !== 'string') return;
    const requestId = `wechat:heartbeat:${group.code}:${this.clock()}`;
    if (this.state.records[requestId]) return;
    const item = { status: 'queued', memoryEpoch: scope.memoryEpoch, entityId: scope.entityId, worldRevision: world.revision };
    return this.groupTurn(group, { cfg, item, requestId, turn: [], heartbeat: true });
  }
  /** One turn in a group: the lines kept since her last turn there, then (when she was called) the messages that
   * called her, marked so. A call: every line is recorded first (Authority is told who speaks, each line is observed
   * under its member's actor), then she is asked. A heartbeat: she is asked first, with nothing recorded; when she
   * lets it pass (DECLINE_MARK) nothing at all is recorded or sent and the lines stay here for a later turn; when she
   * speaks, the lines are recorded the same way, then her reply is sent. Her reply goes to the group as at most
   * `replyMaxMessages` messages, within `perGroupMessagesPerHour`, each with its own sendId; only delivered ones are
   * observed as hers. Whatever stops the turn, she is silent: nothing is said about it in the group. */
  async groupTurn(group, { cfg, item, requestId, turn, heartbeat = false }) {
    const { streamId } = group, settings = this.groupSettings, stream = { streamId }, scope = { streamId, memoryEpoch: item.memoryEpoch };
    const end = status => { item.status = status; for (const entry of turn) entry.item.status = status; this.save(); };
    let report = null, rows = [], recorded = !heartbeat;
    const meant = new Map();
    try {
      if (!heartbeat) {
        if (this.groupTurnsToday(streamId) >= settings.perGroupTurnsPerDay) { this.log('wechat group limited: perGroupTurnsPerDay'); return end('limited'); }
        this.state.groupTurns.counts[streamId] = this.groupTurnsToday(streamId) + 1;
        end('processing');
      }
      const lastArrival = heartbeat ? Infinity : turn.at(-1).arrival;
      rows = [...group.buffer.take(this.clock()).filter(line => line.arrival < lastArrival).map(line => ({ line })), ...turn.map(entry => ({ line: entry.line, entry }))].sort((a, b) => a.line.arrival - b.line.arrival);
      if (!rows.length) return heartbeat ? undefined : end('failed');
      // A system line (no speaker) is shown, never recorded: no member, no observation, no evidence.
      const record = async () => {
        const members = new Map(rows.filter(({ line }) => !line.system).map(({ line }) => [line.actorId, line.name]));
        const labels = members.size ? (await this.authority.syncGroupMembers({ streamId, complete: false, members: [...members].map(([actorId, name]) => ({ actorId, ...(name ? { name } : {}) })) }))?.labels : {};
        for (const actorId of members.keys()) if (typeof labels?.[actorId] !== 'string') throw new Error('WECHAT_GROUP_MEMBERS');
        for (const row of rows) {
          // Recorded by an earlier turn that ended before she had it: shown again, not observed again.
          if (row.line.system || row.line.observationId) continue;
          const observed = await this.port.observe(row.line.observation);
          if (observed?.forgotten) { row.forgotten = true; if (row.entry) { row.entry.item.status = 'forgotten'; this.save(); } continue; }
          if (typeof observed?.observationId !== 'string' || !observed.observationId) throw new Error('WECHAT_OBSERVATION_UNAVAILABLE');
          row.line.observationId = observed.observationId;
        }
      };
      if (!heartbeat) await record();
      const shown = rows.filter(row => !row.forgotten), called = shown.filter(row => row.entry);
      if (!heartbeat && !called.length) return;
      const lines = shown.map(row => row.line.system ? row.line.text : groupLine({ name: row.line.name, label: opaqueMember('wechat', streamId, row.line.actorId), text: row.line.text, called: Boolean(row.entry) }));
      const text = [heartbeat ? HEARTBEAT_HEAD : groupHead(shown.some(row => !row.entry)), ...lines, channel('wechat').turnPolicy.ocr].join('\n');
      if (!await this.current(cfg, stream, item)) return heartbeat ? undefined : end('paused');
      // Retrieval goes by the calls alone (a heartbeat: by the newest lines). The executor takes 16 evidence refs:
      // every call, then the newest other lines. A heartbeat has none: nothing of it is recorded before she speaks.
      const queryText = (heartbeat ? shown.filter(row => !row.line.system).slice(-3) : called).map(row => row.line.text).join('\n').slice(-512);
      const cited = [...called, ...shown.filter(row => !row.entry && !row.line.system).reverse()].slice(0, 16).sort((a, b) => a.line.arrival - b.line.arrival);
      const input = { text, ...(queryText.trim() ? { queryText } : {}), ...(heartbeat ? { heartbeat: true } : { evidence: cited.map(row => ({ ref: row.line.observationId, eventId: row.line.eventId, role: 'user' })) }), group: true };
      const reply = await executeConversation(this.executor, { scope, requestId, input });
      const said = this.sayable(reply);
      // She let a heartbeat pass: nothing is recorded anywhere, and the lines stay for a later turn.
      if (heartbeat && DECLINED.test(said)) return;
      // Her run is stored with these lines in it: they are not shown again, and the count for heartbeats starts over.
      group.buffer.drop(rows.map(row => row.line)); group.pending = 0;
      if (DECLINED.test(said)) return end('declined');
      const all = splitReply(said).filter(piece => piece.trim());
      const pieces = all.length > settings.replyMaxMessages ? [...all.slice(0, settings.replyMaxMessages - 1), all.slice(settings.replyMaxMessages - 1).join('\n')] : all;
      report = { requestId, parts: pieces.length ? pieces.map(textPart) : [{ kind: 'text', status: 'unsent' }] };
      pieces.forEach((piece, index) => meant.set(report.parts[index], piece));
      if (heartbeat) { this.state.records[requestId] = item; end('processing'); await record(); recorded = true; }
      if (!pieces.length || !group.account) return end('failed');
      const room = settings.perGroupMessagesPerHour - this.groupLimits.count(`sent\0${streamId}`, HOUR_MS, this.clock());
      if (room <= 0) { this.log('wechat group limited: perGroupMessagesPerHour'); return end('limited'); }
      const sending = pieces.slice(0, room);
      // Counted as they are handed over: a message whose result is unknown may still have gone out.
      for (const piece of sending) if (piece) this.groupLimits.add(`sent\0${streamId}`, this.clock());
      const readChars = turn.reduce((n, entry) => n + entry.message.chars, 0), lastAt = turn.length ? Math.max(...turn.map(entry => entry.receivedAt)) : this.clock();
      end(await this.sendPieces({ cfg, stream, item, mark: end, account: group.account, requestId, pieces: sending, parts: report.parts, first: piece => firstDelay(piece, readChars, this.clock() - lastAt, this.pacing, this.random) }));
    } catch (error) {
      if (SPEND_CODES.includes(error?.code)) this.heartbeatsRestUntil = this.clock() + HOUR_MS;
      if (error?.status === 403) void this.refreshGroups();
      // A heartbeat she spoke in whose lines could not all be recorded: nothing of her reply was handed to the driver
      // yet (recording comes before any send), so nothing is sent now; the lines go back for a later turn, which
      // records only those without an observation yet.
      if (heartbeat && !recorded) for (const row of rows.filter(row => !row.forgotten)) group.buffer.push(row.line, this.clock());
      // A heartbeat that recorded nothing leaves nothing behind.
      if (heartbeat && !Object.hasOwn(this.state.records, requestId)) return;
      const sending = item.status === 'sending', restricted = SPEND_CODES.includes(error?.code) && !sending && !item.receipts?.length;
      end(restricted ? 'budget_restricted' : sending ? item.receipts?.length ? 'partial_unknown' : 'unknown' : item.receipts?.length ? 'partial' : 'failed');
      this.failedBecause([item, ...turn.map(entry => entry.item)], error, 'wechat group turn');
      // She never had these calls: they stay as lines of the group for a later turn (already recorded, not recorded again).
      if (!report && !heartbeat) for (const row of rows.filter(row => row.entry)) group.buffer.push(row.line, this.clock());
    } finally {
      if (report?.parts.length) { await this.tellDelivery(scope, requestId, report.parts); await this.undelivered(cfg, stream, item, requestId, report.parts, meant); }
      this.turnEnded(item);
    }
  }
  pollForget() { return channel('wechat').forget ? this.cleanup.runOnce() : Promise.resolve({ completed: 0 }); }
  /** One round of initiated runs (as on QQ): report earlier ones, ask Authority for the next, run it. Nothing happens
   * before the owner's conversation is configured or while the driver is unreachable. */
  async pollInitiations() {
    this.night.prune();
    const cfg = this.settings;
    if (this.initiating || !cfg?.ownerAccount || !this.connected) return;
    this.initiating = true;
    try {
      await this.reportInitiations();
      const { initiation } = await this.authority.initiationNext({ busy: this.turns.busy() });
      if (initiation) { await this.initiate(cfg, initiation); await this.reportInitiations(); }
    } catch {} finally { this.initiating = false; }
  }
  async reportInitiations() {
    for (const [key, item] of Object.entries(this.state.records)) {
      if (!key.startsWith(INITIATION_PREFIX) || item.reported || ['queued', 'processing', 'sending'].includes(item.status)) continue;
      // A run a restart cut off before sending is `failed`; so is `budget_person`, left in the state by an older release.
      const outcome = ['interrupted', 'budget_person'].includes(item.status) ? 'failed' : item.status;
      try { await this.authority.initiationAck({ id: key.slice(INITIATION_PREFIX.length), outcome }); }
      catch (error) { if (error?.status !== 409 && error?.status !== 400) continue; }
      item.reported = true; this.save();
    }
  }
  /** A run she starts herself, as Authority handed it out; the target comes only from Authority. `proactive` without
   * an event block and `notice`: the owner's conversation only. `proactive` with Authority's event block and
   * `completion` (a background job of this conversation ended: its result is read through the content service in that
   * conversation's scope): that person's conversation (any remark-coded account). `wake`: her own conversation, nothing
   * sent. This bridge does not ask to merge (`jobRefs`): one thing, one turn. The same request twice does nothing. */
  async initiate(cfg, initiation) {
    const { id, kind, streamId, memoryEpoch, expiresAt, jobRef } = initiation ?? {};
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return;
    const requestId = INITIATION_PREFIX + id;
    if (this.state.records[requestId]) return;
    const item = this.state.records[requestId] = { status: 'queued' }; this.save();
    const end = status => { item.status = status; this.save(); };
    try {
      if (kind === 'wake') return await this.wake({ requestId, item, end, streamId, memoryEpoch, expiresAt, briefing: initiation.briefing, timeoutMs: initiation.timeoutMs, workspaceClear: initiation.workspaceClear === true });
      const target = typeof streamId === 'string' ? TARGET.exec(streamId) : null;
      if (kind === 'morning') return await this.morning({ cfg, initiation, requestId, item, end, target });
      // `timed`: what she promised this person for this time (capabilities/channels/timed.js). `about`: what finished work
      // was for, when it was handed over in such a turn (completion.js).
      const completion = kind === 'completion', notice = kind === 'notice', reach = kind === 'proactive' && initiation.event !== undefined, timed = kind === 'timed' ? timedInput(initiation) : null;
      const noticed = notice ? noticeText(initiation.notice, initiation.fields) : null;
      if (kind === 'timed' && !timed) return end('dropped:target');
      if (notice ? noticed === null : !completion && !timed && !Object.hasOwn(INITIATION_EVENTS, kind)) return end('dropped:unsupported');
      // Merged jobs are only handed to a bridge that asks to merge; not settled here, so they still ride on a message.
      if (initiation.jobRefs !== undefined) return end('dropped:unsupported');
      if (reach && (typeof initiation.event !== 'string' || !initiation.event || initiation.event.length > 4000)) return end('dropped:target');
      if (!target || !Number.isSafeInteger(memoryEpoch) || memoryEpoch < 0) return end('dropped:target');
      if (completion && (typeof jobRef !== 'string' || !JOB_REF.test(jobRef) || !this.content)) return end('dropped:target');
      if (target[1] !== cfg.ownerAccount && !reach && !completion && !timed) return end('dropped:target');
      if (!(this.clock() < expiresAt)) return end('dropped:expired');
      const world = (await this.authority.health()).world, scope = await this.authority.context({ streamId, query: '', budgetChars: 1 });
      if (world.paused) return end('dropped:paused');
      if (scope.memoryEpoch !== memoryEpoch || typeof scope.entityId !== 'string') return end('dropped:epoch');
      // Not a notice: a fixed text Authority has already counted as told. It goes behind them (a burst still gathering
      // is answered first) and is sent once.
      // A timed turn is what the person asked for: like a notice it is never dropped for a turn of theirs; it waits.
      if (!notice && !timed && (this.streams.get(streamId)?.queued || this.bursts.has(streamId))) return end('dropped:person_spoke');
      Object.assign(item, { memoryEpoch, entityId: scope.entityId, worldRevision: world.revision }); this.save();
      if (timed) {
        await this.bursts.get(streamId)?.done.catch(() => {});
        return await this.turns.enqueue(streamId, () => this.initiated({ cfg, kind, requestId, item, streamId, account: target[1], event: timed.event, timed }), undefined, { requestId });
      }
      // A notice is a fixed text and is never dropped for a turn of the owner on another channel: it waits for the
      // owner's turn lease like any turn (waiting holds no slot), at most one lease time, then is sent anyway.
      if (notice) await this.bursts.get(streamId)?.done.catch(() => {});
      if (notice) return await this.turns.enqueue(streamId, () => this.notify({ requestId, item, end, account: target[1], text: noticed }), undefined, { requestId });
      // The same with a turn of this person on another channel: the person's turn lease (one ask, no wait).
      const lease = await this.turns.tryLease(streamId, requestId);
      if (!lease) return end('dropped:person_spoke');
      await this.turns.enqueue(streamId, () => this.initiated({ cfg, kind, requestId, item, streamId, account: target[1], ...(completion ? { jobRef, ...aboutOf(initiation) } : {}), ...(reach ? { event: initiation.event, light: initiation.light === true } : {}) }), undefined, lease);
    } catch { if (['queued', 'processing'].includes(item.status)) end('failed'); }
  }
  /** Her morning turn in one private conversation (as on QQ): the person's messages of her night, already observed,
   * as the turn's text, each one evidence; she may answer or say nothing. Any remark-coded account. It waits behind a
   * turn of the person and for the person's turn lease, and is never dropped for them. */
  async morning({ cfg, initiation, requestId, item, end, target }) {
    const { streamId, memoryEpoch, expiresAt } = initiation, morning = morningInput(initiation);
    if (!morning || !target || !Number.isSafeInteger(memoryEpoch) || memoryEpoch < 0) return end('dropped:target');
    const night = nightOf(morning, initiation.night);
    try {
      if (!(this.clock() < expiresAt)) return end('dropped:expired');
      const world = (await this.authority.health()).world, scope = await this.authority.context({ streamId, query: '', budgetChars: 1 });
      if (world.paused) return end('dropped:paused');
      if (scope.memoryEpoch !== memoryEpoch || typeof scope.entityId !== 'string') return end('dropped:epoch');
      Object.assign(item, { memoryEpoch, entityId: scope.entityId, worldRevision: world.revision }); this.save();
      await this.turns.enqueue(streamId, () => this.initiated({ cfg, kind: 'morning', requestId, item, streamId, account: target[1], morning, night }), undefined, { requestId });
    } finally { this.nightOver(streamId, night); }
  }
  /** The daily cap stopped a turn in `streamId`: Authority is told (`kind`); it alone decides whether the owner hears
   * of it. Once a Beijing day per kind and conversation from here; a failed report is made again. */
  async limitHit(streamId, kind) {
    const day = beijingDay(this.clock());
    if (this.limitReports?.day !== day) this.limitReports = { day, keys: new Set() };
    const key = kind + '\0' + streamId;
    if (this.limitReports.keys.has(key)) return;
    try { await this.authority.limitsHit({ streamId, kind }); this.limitReports.keys.add(key); } catch {}
  }
  /** A fixed notice to the owner: no model, not observed. Sent once, only while logged in; otherwise `failed`. */
  async notify({ requestId, item, end, account, text }) {
    if (!await this.waitForLogin()) return end('failed');
    await this.mayHandOver();
    this.handing.add(item);
    try {
      item.status = 'sending'; this.save();
      end(await this.sendOne({ account, text, sendId: sendIdOf(requestId, 0) }));
    } finally { this.turnEnded(item); }
  }
  /** Her private wake-up (as on QQ): one run in her own conversation; nothing is sent or observed. */
  async wake({ requestId, item, end, streamId, memoryEpoch, expiresAt, briefing, timeoutMs, workspaceClear = false }) {
    // Authority may give a longer run (her work time, at most ten minutes); anything else keeps the default.
    const long = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 600_000 ? { timeoutMs } : {};
    if (streamId !== WAKE_STREAM || !Number.isSafeInteger(memoryEpoch) || memoryEpoch < 0 || typeof briefing !== 'string' || !briefing || briefing.length > 20000) return end('dropped:target');
    if (!(this.clock() < expiresAt)) return end('dropped:expired');
    const world = (await this.authority.health()).world, scope = await this.authority.context({ streamId, query: '', budgetChars: 1 });
    if (world.paused) return end('dropped:paused');
    if (scope.memoryEpoch !== memoryEpoch) return end('dropped:epoch');
    await this.turns.enqueue(streamId, async () => {
      item.status = 'processing'; this.save();
      try { await executeConversation(this.executor, { scope: { streamId, memoryEpoch }, requestId, input: { text: briefing, wake: true, ...(workspaceClear ? { workspaceClear: true } : {}) }, ...long }); end('done'); }
      catch (error) { end(error?.code === 'BUDGET_EXHAUSTED' ? 'deferred:budget' : error?.code === 'WORLD_PAUSED' ? 'dropped:paused' : 'failed'); }
    });
  }
  /** The initiated run: a turn with no message of the person, its reply sent like any reply. A finished job's result
   * (`jobRef`) is read first: one that cannot be read (or is not a finished job) runs nothing (`failed`). */
  async initiated({ cfg, kind, requestId, item, streamId, account, jobRef, event: given, light = false, morning = null, night = null, timed = null, about = '', request = null }) {
    const scope = { streamId, memoryEpoch: item.memoryEpoch }, stream = { streamId };
    const end = status => { item.status = status; this.save(); };
    // A timed turn she may not let pass ends with the fixed line instead (`reminded`; capabilities/channels/timed.js):
    // not observed, sent once, only while logged in.
    const remind = async () => {
      if (!await this.waitForLogin()) return end('failed');
      await this.mayHandOver();
      this.handing.add(item); item.status = 'sending'; this.save();
      const status = await this.sendOne({ account, text: timedFallback(timed), sendId: sendIdOf(requestId, 'remind') });
      end(status === 'sent' ? 'reminded' : status === 'unknown' ? 'unknown' : 'failed');
    };
    let report = null;
    const meant = new Map();
    try {
      if (!await this.current(cfg, stream, item)) return end('dropped:stale');
      item.status = 'processing'; this.save();
      const may = this.mayAttach(item);
      const event = morning ? null : given ?? (jobRef ? completionEvent(await this.jobResult(scope, jobRef), may) : INITIATION_EVENTS[kind]);
      await this.turns.renew(streamId);
      const kept = morning ? await this.nightContent(streamId, morning, night, MAX_TURN_CHARS - morning.text.length) : null, refs = kept?.refs.slice(-MAX_MEDIA_REFS) ?? [];
      const input = kept ? { ...kept.morning, ...may, ...(refs.length ? { mediaRefs: refs } : {}), morning: true } : { text: about ? `${event}\n\n${about}` : event, initiated: true, ...may, ...(light ? { light: true } : {}), ...(timed ? timedTurn(timed) : {}), ...(request ? { request } : {}) };
      const reply = await executeConversation(this.executor, { scope, requestId, input, ...(refs.length ? { timeoutMs: 420000 } : {}) });
      const text = this.sayable(reply);
      if (DECLINED.test(text)) return timed?.mustSpeak ? await remind() : end('declined');
      const pieces = splitReply(text).filter(piece => piece.trim()), files = await this.attached(scope, requestId, item);
      report = [...pieces.map(textPart), ...files.map(filePart), ...markerParts(reply)];
      pieces.forEach((piece, index) => meant.set(report[index], piece));
      if (!report.length) report = [{ kind: 'text', status: 'unsent' }];
      if ((kind === 'proactive' || timed) && pieces.length > MAX_INITIATED_MESSAGES) return timed?.mustSpeak ? await remind() : end('dropped:fuse_messages');
      if (!pieces.length && !files.length) return timed?.remind ? await remind() : end('failed');
      const status = await this.sendPieces({ cfg, stream, item, mark: end, account, requestId, pieces, files, parts: report });
      // In the outcomes Authority knows (sendPieces only says paused or held before anything went out).
      end({ sent_unobserved: 'sent', partial_unknown: 'partial', paused: 'dropped:stale', held: 'dropped:offline' }[status] ?? status);
    } catch (error) {
      const sending = item.status === 'sending';
      // A timed turn whose run failed before anything went out (the cap included): the fixed line, when it has one.
      if (timed?.remind && !sending && !item.receipts?.length && error?.code !== 'WORLD_PAUSED') { await remind(); return; }
      end(sending ? 'unknown' : item.receipts?.length ? 'partial' : error?.code === 'BUDGET_EXHAUSTED' ? 'deferred:budget' : error?.code === 'WORLD_PAUSED' ? 'dropped:paused' : 'failed');
    } finally {
      if (report) { await this.tellDelivery(scope, requestId, report); await this.undelivered(cfg, stream, item, requestId, report, meant); }
      if (item.parts) { delete item.parts; this.save(); }
      this.turnEnded(item);
    }
  }
}
