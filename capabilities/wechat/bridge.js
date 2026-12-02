import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ACCOUNT, eventFromDriver, streamOf, actorOf, wechatRequestId } from './source.js';
import { forgetRecords } from './dispatch-forget.js';
import { createCleanupParty } from '../../authority/src/cleanup-party.js';
import { executeConversation, reportDelivery, DECLINE_MARK, MAX_DELIVERY_MARKER_CHARS } from '../conversation/executor.js';
import { replayDelivered } from '../conversation/delivery.js';
import { channel } from '../channels/index.js';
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
const NOTICES = { fuse: '[系统提醒] 主动找人的保险触发了：今天已停止主动醒来和主动找人，明天自动恢复。详情见控制台“渠道”页的“她的私下时间”。' };
const MAX_INITIATED_MESSAGES = 4;
/** Her own conversation on this channel (authority/src/wake.js `selfStream`): where a private wake-up runs. */
const WAKE_STREAM = 'wechat:self';
const TARGET = /^wechat:private:(Z\d{2})$/;
/** Channel facts kept per conversation until its next turn (memory only). */
const MAX_FACTS = 20;
const DECLINED = new RegExp(`[<＜]\\s*${DECLINE_MARK.slice(1, -1)}\\s*[>＞]`, 'u');
const textPart = text => ({ kind: 'text', status: 'unsent', chars: text.length });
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
  /** driver: a DriverClient (DRIVER-API.md). pacing: capabilities/qq/pacing.js. holdMs: SEND_HOLD_MS. random, sleep,
   * clock, setTimer, clearTimer: tests pass their own. log: one line to the service's output (never message text). */
  constructor({ authority, port, driver, executor, settingsFile, stateFile, clock = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), pacing = PACING, holdMs = SEND_HOLD_MS,
    random = Math.random, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = timer => clearTimeout(timer), log = line => process.stderr.write(line + '\n') }) {
    Object.assign(this, { authority, port, driver, executor, settingsFile, stateFile, clock, sleep, pacing, holdMs, random, setTimer, clearTimer, log });
    this.settings = fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, 'utf8')) : null;
    // records: one per message (by its opaque request id) and per run she starts; sends: one per message handed to the
    // driver (by sendId: status, time, length; never the text); cursor: the last driver event taken.
    this.state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { cursor: null, records: {}, sends: {} };
    this.state.records ||= {}; this.state.sends ||= {}; if (this.state.cursor === undefined) this.state.cursor = null;
    // A restart: what was queued did not run; what was being sent is unknown, and stays so (never sent again).
    for (const item of Object.values(this.state.records)) { if (['queued', 'processing'].includes(item.status)) item.status = 'interrupted'; else if (item.status === 'sending') item.status = 'unknown'; }
    for (const send of Object.values(this.state.sends)) if (send.status === 'sending') send.status = 'unknown';
    this.connected = false; this.driverState = null; this.admitted = new Set();
    this.streams = new Map(); this.active = 0; this.waiting = [];
    this.bursts = new Map(); this.arrivals = 0;
    // Channel facts (recall, gap, sent from the phone) by conversation, until its next turn. Memory only. Facts of the
    // whole channel (a gap with account '*') go to the next turn of every conversation: `wide` holds the latest few, and
    // `wideTaken` per conversation the arrival up to which it has had them.
    this.facts = new Map(); this.wide = []; this.wideTaken = new Map();
    const startedAt = clock();
    this.cleanup = createCleanupParty({ authority, party: 'bridge', forget: async job => ({ ...this.forgetDispatch(job), startedAt }) });
  }
  write(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = file + '.tmp'; fs.writeFileSync(temporary, JSON.stringify(value) + '\n', { mode: 0o600 }); fs.renameSync(temporary, file);
  }
  save() { this.write(this.stateFile, this.state); }
  /** Reads the driver's state; unreachable: not connected, state unknown. */
  async refreshState() {
    try { const value = await this.driver.state(); this.connected = true; this.driverState = value.state; return value; }
    catch { this.connected = false; this.driverState = null; return null; }
  }
  get loggedIn() { return this.connected && this.driverState === 'LOGGED_IN'; }
  async status() {
    const world = (await this.authority.health()).world;
    return { connected: this.connected, loggedIn: this.loggedIn, driverState: this.driverState, configured: Boolean(this.settings?.ownerAccount), paused: world.paused };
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
   * event: nothing from before the bridge existed is answered. -> the turns started (promises; tests wait on them). */
  async pollEvents(wait = EVENTS_WAIT_S) {
    if (this.state.cursor === null) {
      const value = await this.driver.state();
      this.state.cursor = value.lastEventSeq; this.save();
      this.log(`wechat: reading events after ${value.lastEventSeq}`);
    }
    let answer;
    try { answer = await this.driver.events({ after: this.state.cursor, wait }); this.connected = true; }
    catch (error) { this.connected = false; throw error; }
    // The driver lost its counter: start again from its newest (what lies between is not known).
    if (answer.lastEventSeq < this.state.cursor) { this.log('wechat driver: event seq went back; reading from its newest'); this.state.cursor = answer.lastEventSeq; this.save(); return []; }
    const turns = [];
    for (const raw of answer.events.filter(event => Number.isSafeInteger(event?.seq) && event.seq > this.state.cursor).sort((a, b) => a.seq - b.seq)) {
      // A turn that fails is its record's status; nobody awaits it in the process (main.mjs), so it never goes unhandled.
      try { const taken = await this.receive(raw); if (taken?.done) { taken.done.catch(() => {}); turns.push(taken.done); } } catch { this.log('wechat event: not taken'); }
      this.state.cursor = raw.seq; this.save();
    }
    return turns;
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
  async receive(raw) {
    const cfg = this.settings, arrival = ++this.arrivals;
    if (!cfg?.ownerAccount) return null;
    const event = eventFromDriver(raw, { now: this.clock() });
    if (!event) { this.log('wechat event ignored: not a taken shape or account'); return null; }
    if (event.at < this.clock() - STALE_EVENT_MS) { this.log('wechat event ignored: stale'); return null; }
    if (event.channelWide) { this.wide = [...this.wide, { arrival, at: this.clock(), line: event.fact }].slice(-MAX_FACTS); return null; }
    const { account } = event, streamId = streamOf(account), owner = account === cfg.ownerAccount;
    if (event.fact) { this.addFact(streamId, arrival, event.fact); return null; }
    if (!owner && !this.admitted.has(account)) {
      try { await this.authority.admitPerson({ uid: account, actorId: actorOf(account), streamId }); this.admitted.add(account); } catch { return null; }
    }
    const message = event.message, { observation } = message, requestId = wechatRequestId(observation);
    if (this.state.records[requestId]) return null;
    const item = this.state.records[requestId] = { status: 'queued' }; this.save();
    const world = (await this.authority.health()).world; item.worldRevision = world.revision;
    if (world.paused || (this.streams.get(streamId)?.queued ?? 0) >= STREAM_QUEUE_LIMIT) { item.status = 'paused'; this.save(); return null; }
    const scope = await this.authority.context({ streamId, query: message.queryText.slice(0, 512), budgetChars: 1 });
    if (!Number.isSafeInteger(scope.memoryEpoch) || scope.memoryEpoch < 0 || typeof scope.entityId !== 'string') { item.status = 'failed'; this.save(); return null; }
    item.memoryEpoch = scope.memoryEpoch; item.entityId = scope.entityId;
    return { done: this.gather(streamId, { cfg, message, account, requestId, item, arrival, receivedAt: this.clock() }) };
  }
  /** As the QQ bridge's: the person's messages in quick succession make one turn (pacing.burst*). */
  gather(streamId, entry) {
    let burst = this.bursts.get(streamId);
    const chars = entry.message.chars;
    if (burst && (burst.entries.length >= this.pacing.burstMaxMessages || burst.chars + chars > BURST_MAX_CHARS)) { this.bursts.delete(streamId); if (!burst.queued) this.flush(streamId, burst); burst = null; }
    if (!burst) {
      burst = { entries: [], chars: 0, firstAt: this.clock(), timer: null, queued: false };
      burst.done = new Promise((resolve, reject) => { burst.resolve = resolve; burst.reject = reject; });
      this.bursts.set(streamId, burst);
    }
    burst.entries.push(entry); burst.chars += chars;
    if (!burst.queued) {
      if (burst.timer !== null) this.clearTimer(burst.timer);
      const wait = Math.max(0, Math.min(this.pacing.burstQuietMs, burst.firstAt + this.pacing.burstMaxWaitMs - this.clock()));
      burst.timer = this.setTimer(() => this.flush(streamId, burst), wait);
    }
    return burst.done;
  }
  flush(streamId, burst) {
    if (burst.queued) return;
    if (burst.timer !== null) { this.clearTimer(burst.timer); burst.timer = null; }
    burst.queued = true;
    this.enqueue(streamId, () => {
      if (this.bursts.get(streamId) === burst) this.bursts.delete(streamId);
      return this.process(burst.entries.sort((a, b) => a.arrival - b.arrival));
    }).then(burst.resolve, burst.reject);
  }
  enqueue(streamId, job) {
    let lane = this.streams.get(streamId);
    if (!lane) { lane = { tail: Promise.resolve(), queued: 0 }; this.streams.set(streamId, lane); }
    lane.queued++;
    const task = lane.tail.then(() => this.slot(job));
    lane.tail = task.catch(() => {}).finally(() => { lane.queued--; if (!lane.queued && this.streams.get(streamId) === lane) this.streams.delete(streamId); });
    return task;
  }
  async slot(job) {
    if (this.active >= CONCURRENCY) await new Promise(resolve => this.waiting.push(resolve)); else this.active++;
    try { return await job(); } finally { const next = this.waiting.shift(); if (next) next(); else this.active--; }
  }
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
   * answer, and any other `unknown`, stays `unknown`. -> 'sent' | 'failed' | 'unknown'. */
  async sendOne({ account, text, sendId }) {
    if (Object.hasOwn(this.state.sends, sendId)) { this.log('wechat send: already tried; not sent again'); return 'unknown'; }
    this.state.sends[sendId] = { status: 'sending', at: this.clock(), chars: text.length }; this.save();
    let status = 'unknown';
    try {
      let answer = await this.driver.send({ account, text, sendId });
      for (let asked = 0; answer.status === 'unknown' && answer.reason === 'in_progress' && asked < IN_PROGRESS_ASKS; asked++) answer = await this.driver.send({ account, text, sendId });
      status = answer.status;
    } catch {}
    this.state.sends[sendId].status = status; this.save();
    return status;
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
  async tellDelivery(scope, requestId, parts) {
    try { await reportDelivery(this.executor, { scope, requestId, delivery: { parts } }); }
    catch (error) { this.log(`wechat delivery report: ${typeof error?.code === 'string' && /^[A-Z_]{1,64}$/.test(error.code) ? error.code : 'failed'}`); }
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
   * sent twice. `failed` means nothing went out (unsent); anything unclear is `unknown`. -> the turn's status. */
  async sendPieces({ cfg, stream, item, account, requestId, pieces, parts, first }) {
    for (const [index, piece] of pieces.entries()) {
      if (index) await this.sleep(segmentGap(piece, this.pacing, this.random));
      else if (first) await this.sleep(first(piece));
      if (!await this.waitForLogin()) { this.log('wechat send: held too long while the driver was not logged in'); return item.receipts?.length ? 'partial' : 'held'; }
      if (!await this.current(cfg, stream, item)) return item.receipts?.length ? 'partial' : 'paused';
      item.status = 'sending'; parts[index].status = 'unknown'; this.save();
      const sendId = sendIdOf(requestId, index), status = await this.sendOne({ account, text: piece, sendId });
      if (status === 'failed') { parts[index].status = 'unsent'; return item.receipts?.length ? 'partial' : 'failed'; }
      if (status !== 'sent') return item.receipts?.length ? 'partial_unknown' : 'unknown';
      parts[index].status = 'sent';
      await this.delivered(stream, item, sendId, observedText(piece, parts[index]));
      item.status = 'processing';
    }
    return item.unobserved ? 'sent_unobserved' : 'sent';
  }
  /** One turn answering a burst of the person's messages, with the channel facts that came before its last one. Each
   * message is observed on its own (a text as OCR read it, `screen-ocr` with its confidence; anything else as its fixed
   * line); her input carries them in order, a low-confidence one marked, the facts as fixed lines where they stand, and
   * the channel's OCR line once at the end. The facts are never observed and are no evidence. */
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
    let report = null;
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
      const rows = [...this.takeFacts(streamId, last.arrival), ...turn.map(entry => ({ arrival: entry.arrival, line: entry.message.line }))].sort((a, b) => a.arrival - b.arrival);
      const text = [...rows.map(row => row.line), channel('wechat').turnPolicy.ocr].join('\n');
      const queryText = turn.map(entry => entry.message.queryText).filter(Boolean).join('\n').slice(-512);
      const evidence = turn.map(entry => ({ ref: entry.observationId, eventId: entry.message.observation.eventId, role: 'user' }));
      if (!await this.current(cfg, stream, item)) return end('paused');
      const requestId = last.requestId;
      const reply = await executeConversation(this.executor, { scope, requestId, input: { text, queryText, evidence } });
      const said = this.sayable(reply);
      if (DECLINED.test(said)) return end('declined');
      const pieces = splitReply(said).filter(piece => piece.trim());
      report = { requestId, parts: [...pieces.map(textPart), ...markerParts(reply)] };
      pieces.forEach((piece, index) => meant.set(report.parts[index], piece));
      if (!report.parts.length) report.parts = [{ kind: 'text', status: 'unsent' }];
      if (!pieces.length) return end('failed');
      const readChars = turn.reduce((n, entry) => n + entry.message.chars, 0), lastAt = Math.max(...turn.map(entry => entry.receivedAt));
      end(await this.sendPieces({ cfg, stream, item, account, requestId, pieces, parts: report.parts, first: piece => firstDelay(piece, readChars, this.clock() - lastAt, this.pacing, this.random) }));
    } catch (error) {
      const sending = item.status === 'sending';
      end(sending ? item.receipts?.length ? 'partial_unknown' : 'unknown' : item.receipts?.length ? 'partial' : error?.code === 'BUDGET_EXHAUSTED' ? 'budget_exhausted' : error?.code === 'PERSON_SPEND_LIMIT' ? 'budget_person' : 'failed');
    } finally {
      if (report?.parts.length) { await this.tellDelivery(scope, report.requestId, report.parts); await this.undelivered(cfg, stream, item, report.requestId, report.parts, meant); }
    }
  }
  /** Forgetting inside the running bridge (only once the channel declares `forget`; see its manifest): the record of
   * each forgotten message becomes a tombstone, and the channel facts kept in memory go. */
  forgetDispatch(job) {
    if (!Array.isArray(job?.sourceEvents)) throw new Error('WECHAT_FORGET_PLAN');
    const dispatchForgotten = forgetRecords(this.state.records, job.sourceEvents);
    if (dispatchForgotten) this.save();
    this.facts.clear(); this.wide = [];
    return { dispatchForgotten };
  }
  pollForget() { return channel('wechat').forget ? this.cleanup.runOnce() : Promise.resolve({ completed: 0 }); }
  /** One round of initiated runs (as on QQ): report earlier ones, ask Authority for the next, run it. Nothing happens
   * before the owner's conversation is configured or while the driver is unreachable. */
  async pollInitiations() {
    const cfg = this.settings;
    if (this.initiating || !cfg?.ownerAccount || !this.connected) return;
    this.initiating = true;
    try {
      await this.reportInitiations();
      const { initiation } = await this.authority.initiationNext({ busy: this.active > 0 || this.waiting.length > 0 || this.streams.size > 0 || this.bursts.size > 0 });
      if (initiation) { await this.initiate(cfg, initiation); await this.reportInitiations(); }
    } catch {} finally { this.initiating = false; }
  }
  async reportInitiations() {
    for (const [key, item] of Object.entries(this.state.records)) {
      if (!key.startsWith(INITIATION_PREFIX) || item.reported || ['queued', 'processing', 'sending'].includes(item.status)) continue;
      // A run a restart cut off before sending is `failed`; a person's spend share used up is `failed` there too.
      const outcome = ['interrupted', 'budget_person'].includes(item.status) ? 'failed' : item.status;
      try { await this.authority.initiationAck({ id: key.slice(INITIATION_PREFIX.length), outcome }); }
      catch (error) { if (error?.status !== 409 && error?.status !== 400) continue; }
      item.reported = true; this.save();
    }
  }
  /** A run she starts herself, as Authority handed it out; the target comes only from Authority. `proactive` without
   * an event block and `notice`: the owner's conversation only. `proactive` with Authority's event block: that
   * person's conversation (any remark-coded account). `wake`: her own conversation, nothing sent. `completion` needs
   * the content service, which this channel does not use: dropped. The same request twice does nothing. */
  async initiate(cfg, initiation) {
    const { id, kind, streamId, memoryEpoch, expiresAt } = initiation ?? {};
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return;
    const requestId = INITIATION_PREFIX + id;
    if (this.state.records[requestId]) return;
    const item = this.state.records[requestId] = { status: 'queued' }; this.save();
    const end = status => { item.status = status; this.save(); };
    try {
      if (kind === 'wake') return await this.wake({ requestId, item, end, streamId, memoryEpoch, expiresAt, briefing: initiation.briefing });
      const target = typeof streamId === 'string' ? TARGET.exec(streamId) : null;
      const notice = kind === 'notice', reach = kind === 'proactive' && initiation.event !== undefined;
      if (notice ? !Object.hasOwn(NOTICES, initiation.notice) : !Object.hasOwn(INITIATION_EVENTS, kind)) return end('dropped:unsupported');
      if (reach && (typeof initiation.event !== 'string' || !initiation.event || initiation.event.length > 4000)) return end('dropped:target');
      if (!target || !Number.isSafeInteger(memoryEpoch) || memoryEpoch < 0) return end('dropped:target');
      if (target[1] !== cfg.ownerAccount && !reach) return end('dropped:target');
      if (!(this.clock() < expiresAt)) return end('dropped:expired');
      const world = (await this.authority.health()).world, scope = await this.authority.context({ streamId, query: '', budgetChars: 1 });
      if (world.paused) return end('dropped:paused');
      if (scope.memoryEpoch !== memoryEpoch || typeof scope.entityId !== 'string') return end('dropped:epoch');
      if (this.streams.get(streamId)?.queued || this.bursts.has(streamId)) return end('dropped:person_spoke');
      Object.assign(item, { memoryEpoch, entityId: scope.entityId, worldRevision: world.revision }); this.save();
      if (notice) return await this.enqueue(streamId, () => this.notify({ requestId, item, end, account: target[1], text: NOTICES[initiation.notice] }));
      await this.enqueue(streamId, () => this.initiated({ cfg, kind, requestId, item, streamId, account: target[1], ...(reach ? { event: initiation.event, light: initiation.light === true } : {}) }));
    } catch { if (['queued', 'processing'].includes(item.status)) end('failed'); }
  }
  /** A fixed notice to the owner: no model, not observed. Sent once, only while logged in; otherwise `failed`. */
  async notify({ requestId, item, end, account, text }) {
    if (!await this.waitForLogin()) return end('failed');
    item.status = 'sending'; this.save();
    const status = await this.sendOne({ account, text, sendId: sendIdOf(requestId, 0) });
    end(status);
  }
  /** Her private wake-up (as on QQ): one run in her own conversation; nothing is sent or observed. */
  async wake({ requestId, item, end, streamId, memoryEpoch, expiresAt, briefing }) {
    if (streamId !== WAKE_STREAM || !Number.isSafeInteger(memoryEpoch) || memoryEpoch < 0 || typeof briefing !== 'string' || !briefing || briefing.length > 20000) return end('dropped:target');
    if (!(this.clock() < expiresAt)) return end('dropped:expired');
    const world = (await this.authority.health()).world, scope = await this.authority.context({ streamId, query: '', budgetChars: 1 });
    if (world.paused) return end('dropped:paused');
    if (scope.memoryEpoch !== memoryEpoch) return end('dropped:epoch');
    await this.enqueue(streamId, async () => {
      item.status = 'processing'; this.save();
      try { await executeConversation(this.executor, { scope: { streamId, memoryEpoch }, requestId, input: { text: briefing, wake: true } }); end('done'); }
      catch (error) { end(error?.code === 'BUDGET_EXHAUSTED' ? 'deferred:budget' : error?.code === 'WORLD_PAUSED' ? 'dropped:paused' : 'failed'); }
    });
  }
  /** The initiated run: a turn with no message of the person, its reply sent like any reply. */
  async initiated({ cfg, kind, requestId, item, streamId, account, event: given, light = false }) {
    const scope = { streamId, memoryEpoch: item.memoryEpoch }, stream = { streamId };
    const end = status => { item.status = status; this.save(); };
    let report = null;
    const meant = new Map();
    try {
      if (!await this.current(cfg, stream, item)) return end('dropped:stale');
      item.status = 'processing'; this.save();
      const reply = await executeConversation(this.executor, { scope, requestId, input: { text: given ?? INITIATION_EVENTS[kind], initiated: true, ...(light ? { light: true } : {}) } });
      const text = this.sayable(reply);
      if (DECLINED.test(text)) return end('declined');
      const pieces = splitReply(text).filter(piece => piece.trim());
      report = [...pieces.map(textPart), ...markerParts(reply)];
      pieces.forEach((piece, index) => meant.set(report[index], piece));
      if (!report.length) report = [{ kind: 'text', status: 'unsent' }];
      if (kind === 'proactive' && pieces.length > MAX_INITIATED_MESSAGES) return end('dropped:fuse_messages');
      if (!pieces.length) return end('failed');
      const status = await this.sendPieces({ cfg, stream, item, account, requestId, pieces, parts: report });
      // In the outcomes Authority knows (sendPieces only says paused or held before anything went out).
      end({ sent_unobserved: 'sent', partial_unknown: 'partial', paused: 'dropped:stale', held: 'dropped:offline' }[status] ?? status);
    } catch (error) {
      const sending = item.status === 'sending';
      end(sending ? 'unknown' : item.receipts?.length ? 'partial' : error?.code === 'BUDGET_EXHAUSTED' ? 'deferred:budget' : error?.code === 'PERSON_SPEND_LIMIT' ? 'budget_person' : error?.code === 'WORLD_PAUSED' ? 'dropped:paused' : 'failed');
    } finally {
      if (report) { await this.tellDelivery(scope, requestId, report); await this.undelivered(cfg, stream, item, requestId, report, meant); }
    }
  }
}
