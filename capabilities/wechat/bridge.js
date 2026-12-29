// The WeChat bridge: capabilities/channels/bridge.js (what every chat channel does) and what only WeChat has. The screen
// driver (DRIVER-API.md) behind it: its events and cursor, its login, a send id for each message; texts as OCR read them,
// pictures and files fetched from it, files sent, channel facts, what a night's messages said (night.js), groups known by
// title. The screen gives no platform receipt: the driver says what it saw (`sent`, `failed`, `unknown`).
import { createHash } from 'node:crypto';
import { DRIVER_VERSION } from './driver-client.js';
import { ACCOUNT, MAX_TEXT_CHARS, eventFromDriver, streamOf, actorOf, wechatRequestId, GROUP_FACTS, GROUP_ACCOUNT, FACTS, THUMBNAIL_SEEN, openedSeen } from './source.js';
import { GROUP, GROUP_STREAM, MAX_TITLE_CHARS, cardOf, groupCode, groupStream, normal } from './group.js';
import { NIGHT_LOOK_WAIT_MS, NightContent, nightFileOf, nightOf, withNight } from './night.js';
import { opaqueMember } from '../../authority/src/context.js';
import { typedLength } from '../conversation/executor.js';
import { channel } from '../channels/index.js';
import { ChannelBridge, codeOf, markerOf } from '../channels/bridge.js';
import { MAX_MEDIA_REFS, MAX_TURN_CHARS } from '../channels/completion.js';
import { addressed, flat } from '../channels/group.js';
import { firstHeard, lineWords, takeLine } from '../channels/groups.js';
import { stickerMarkers } from '../channels/markers.js';
import { BURST_MAX_CHARS } from '../channels/pacing.js';
import { perceive, perceiveFile, derivedBlock } from '../channels/perception.js';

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
const TARGET = /^wechat:private:(Z\d{2})$/;
/** Channel facts kept per conversation until its next turn (memory only). */
const MAX_FACTS = 20;
const HOUR_MS = 3600000;
/** Gateway answers that mean the day's cap is used up: group heartbeats rest for an hour after one. */
const SPEND_CODES = ['BUDGET_EXHAUSTED', 'SPEND_RESTRICTED', 'CONTENT_SPEND_RESTRICTED'];
/** The one id the driver gets for one message: the same request and position always give the same id, so a send is
 * never made twice under two ids. */
export const sendIdOf = (requestId, index) => createHash('sha256').update(`${requestId}\0${index}`).digest('hex').slice(0, 32);

export class WeChatBridge extends ChannelBridge {
  /** options: channels/bridge.js, and driver: a DriverClient (DRIVER-API.md). content: the content service through Authority
   * (capabilities/media/client.js ContentClient, this channel's credential), always in the scope of the conversation at
   * hand: a finished background job's result, and the person's pictures and stickers (filed under their message, looked
   * at); without it no job is told here and no picture is looked at. holdMs: SEND_HOLD_MS. */
  constructor({ driver, content, holdMs = SEND_HOLD_MS, group = GROUP, ...options }) {
    super('wechat', { ...options, group }, {
      limits: { media: Infinity, chars: BURST_MAX_CHARS }, measure: entry => ({ chars: entry.message.chars }), state: { cursor: null, records: {}, sends: {} },
      // `budget_person` is left in the state by an older release.
      rules: { mergesJobs: false, emptyReply: 'failed', reportsEmptyTimed: true, spendCodes: [], groupSpendCodes: SPEND_CODES, logsBudget: true, forgottenCallStays: true, settledAsFailed: ['interrupted', 'budget_person'] },
    });
    Object.assign(this, { driver, content, holdMs });
    // sends: one per message handed to the driver (by sendId: status, time, length; never the text); cursor: the last driver
    // event taken. What a restart found being sent is unknown, and stays so.
    this.state.sends ||= {}; if (this.state.cursor === undefined) this.state.cursor = null;
    for (const send of Object.values(this.state.sends)) if (send.status === 'sending') send.status = 'unknown';
    // driverVersion, driverFiles: what the driver says it is and whether it can send files, asked once per connection.
    this.driverState = null; this.driverVersion = null; this.driverFiles = false;
    // Driver events being taken now (by seq): the long poll and the look before a send may both get one.
    this.taking = new Set();
    // Replies with a file that a restart cut off after sending had begun: what became of them is told once (settleCut).
    this.cut = Object.entries(this.state.records).filter(([requestId, item]) => item.parts && !this.turns.recoverable.some(entry => entry.requestId === requestId));
    // What messages of her night say beyond their observation, until her morning turn (night.js). Never a new turn.
    this.night = new NightContent({ file: nightFileOf(this.stateFile), clock: this.clock, log: line => this.log(line) });
    // Channel facts (recall, gap, sent from the phone) by conversation, until its next turn. Memory only. Facts of the
    // whole channel (a gap with account '*') go to the next turn of every conversation: `wide` holds the latest few, and
    // `wideTaken` per conversation the arrival up to which it has had them.
    this.facts = new Map(); this.wide = []; this.wideTaken = new Map();
    // In memory only: the groups seen lately with their titles (for the operator's list; nothing of what was said), codes
    // two titles share, and the driver's own list.
    this.seenGroups = new Map(); this.collided = new Set(); this.driverGroups = [];
  }
  // ---- The driver and the settings. ----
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
  online(cfg) { return Boolean(cfg?.ownerAccount) && this.connected; }
  /** With the first round of events: whether the driver answers does not matter yet. */
  canRecover(cfg) { return Boolean(cfg?.ownerAccount); }
  sameAccount(cfg) { return this.settings?.ownerAccount === cfg.ownerAccount; }
  ownerOf(cfg) { return cfg.ownerAccount; }
  addressOf(streamId) { return TARGET.exec(streamId)?.[1] ?? null; }
  /** Any account with a remark code: only the owner gives one. */
  reaches() { return true; }
  currentQuery() { return ''; }
  queryOf(message) { return message.queryText; }
  requestIdOf(observation) { return wechatRequestId(observation); }
  readChars(message) { return message.chars; }
  get hasContent() { return Boolean(this.content); }
  callContent({ streamId, memoryEpoch }, action, fields) { return this.content.call({ streamId, memoryEpoch, action, ...fields }); }
  // ---- Taking events. ----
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
      if (read > MAX_TEXT_CHARS) this.ceiling('ocr_text', { chars: read, max: MAX_TEXT_CHARS });
      return null;
    }
    if (event.at < this.clock() - STALE_EVENT_MS) { this.log('wechat event ignored: stale'); return null; }
    if (event.group) return this.receiveGroup(event, cfg, arrival, raw, recovered);
    if (event.channelWide) { this.wide = [...this.wide, { arrival, at: this.clock(), line: event.fact }].slice(-MAX_FACTS); return null; }
    const { account, message } = event, streamId = streamOf(account);
    if (event.fact) { this.addFact(streamId, arrival, event.fact); return null; }
    if (account !== cfg.ownerAccount && !this.admitted.has(account) && !await this.admit(account, { actorId: actorOf(account), streamId }) || this.isTaken(wechatRequestId(message.observation))) return null;
    return this.take({ cfg, message, event: raw, address: account, arrival, recovered });
  }
  complete(message) { return this.fetchMedia(message); }
  /** A picture or sticker of the person with a thumbnail, or a file whose bytes the driver has (`mediaId`): fetched once
   * from the driver (each id is answered once, for 10 minutes), kept on the message in memory only until its turn looks
   * at it. A picture the driver opened (`opened`) comes instead of its thumbnail when it is there. Not fetched (no content service, the driver no longer has it, or it did not answer): the message keeps its
   * line. */
  async fetchMedia(message) {
    if (!message.mediaId || !this.content) return;
    const what = message.file ? 'file' : 'picture', { opened } = message;
    if (opened) {
      try { const data = await this.driver.picture(opened.mediaId); if (data) { message.media = data; message.seen = openedSeen(opened); return; } }
      catch (error) { this.log(`wechat picture: the opened one not fetched - ${codeOf(error)}`); }
    }
    try { const data = await (message.file ? this.driver.file(message.mediaId) : this.driver.media(message.mediaId)); if (data) message.media = data; else this.log(`wechat ${what}: no longer held by the driver`); }
    catch (error) { this.log(`wechat ${what}: not fetched - ${codeOf(error)}`); }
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
      const call = (action, fields) => this.callContent(scope, action, fields);
      if (file) {
        const { refs, descriptions } = await perceiveFile(call, message.observation.eventId, { data: media, name: file.name });
        return { line: file.line + derivedBlock(descriptions, refs), refs };
      }
      const { refs, descriptions } = await perceive(call, message.observation.eventId, [{ kind: 'image', ...(sticker ? { sticker: true, collect: false } : {}) }], { bytes: () => media.toString('base64'), seen: message.seen ?? THUMBNAIL_SEEN });
      return { line: FACTS[sticker ? 'stickerShown' : 'imageShown'] + derivedBlock(descriptions, refs), refs };
    } catch (error) {
      this.log(`wechat ${file ? 'file: not read' : 'picture: not looked at'} - ${codeOf(error)}`);
      return { line: message.line, refs: [] };
    }
  }
  /** What a message of her night says beyond its observation is kept for her morning turn (night.js; a voice's
   * transcript is in its observation). A picture, sticker or file is fetched and looked at now, beside everything else (the
   * driver holds it for 10 minutes only): no turn, no lease, and no later message waits for it. One that cannot be
   * looked at keeps its observation's line (a file: its card's). */
  overnight(message, requestId) {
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
  nightOf(morning, night) { return nightOf(morning, night); }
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
    if (left) this.ceiling('night_content', { left, max: MAX_TURN_CHARS });
    return value;
  }
  /** Her morning turn, or the turn it rode on, is over, however it ended: Authority hands that night out once, so what
   * was kept of it goes. */
  nightOver(streamId, night) {
    if (!night) return;
    try { this.night.remove([...night.earlier, ...night.shown.map(row => row.eventId)].map(eventId => wechatRequestId({ streamId, eventId }))); }
    catch { this.log('wechat night content: not written'); }
  }
  forgetMemory(job) {
    // What is kept of a night's message, and the result of a look at its picture still under way.
    this.night.remove(job.sourceEvents.map(wechatRequestId));
    this.facts.clear(); this.wide = [];
  }
  pollInitiations() { this.night.prune(); return super.pollInitiations(); }
  // ---- The private turn. ----
  /** The person's messages in order with the channel facts that came before the last one where they stand (never observed, no
   * evidence), a low-confidence text marked, and the channel's OCR line once at the end. */
  async prepare(turn, { cfg, scope, observation, item }) {
    // Pictures, stickers and files that were fetched are looked at now (their message is filed: the content service
    // keeps what it makes under it, and forgetting the message takes it).
    const seen = [];
    for (const entry of turn) seen.push(await this.seeMedia(scope, entry));
    // Past the most refs a turn takes she still has the descriptions, only not the refs to look again.
    const mediaRefs = seen.flatMap(one => one.refs).slice(0, MAX_MEDIA_REFS);
    const rows = [...this.takeFacts(scope.streamId, turn.at(-1).arrival), ...turn.map((entry, index) => ({ arrival: entry.arrival, line: seen[index].line }))].sort((a, b) => a.arrival - b.arrival);
    const may = this.mayAttach(item), text = [...rows.map(row => row.line), channel('wechat').turnPolicy.ocr].join('\n');
    this.fits(text);
    // What her memory is looked up by: the person's words; a turn without any (pictures, stickers, voice, cards only)
    // goes by what a voice's transcript or a card says and what was seen in the pictures, else by nothing (the executor
    // refuses an empty one).
    const queryText = (turn.map(entry => entry.message.queryText).filter(Boolean).join('\n') || turn.map((entry, index) => entry.message.lookup || (seen[index].refs.length ? seen[index].line : '')).filter(Boolean).join('\n')).slice(-512);
    // What the person typed themselves (`queryText` is a text message's words, '' for anything else).
    const typedChars = turn.reduce((total, entry) => total + typedLength(entry.message.queryText), 0);
    if (!await this.current(cfg, observation, item)) return null;
    return { input: { text, ...(queryText ? { queryText } : {}), typedChars, ...may, ...(mediaRefs.length ? { mediaRefs } : {}) } };
  }
  // ---- Her reply. This channel sends no stickers: her markers are taken out and reported as not sent. ----
  markerLog() {}
  markerParts(reply) { return stickerMarkers(reply).map(({ marker }) => ({ kind: 'sticker', status: 'unsent', reason: 'none', ...markerOf(marker) })); }
  async planReply({ scope, requestId, item, reply, text, group }) {
    if (group) return { outgoing: this.textMessages(text, this.groupSettings.replyMaxMessages), marks: [] };
    return { outgoing: [...this.textMessages(text), ...await this.attached(scope, requestId, item)], marks: this.markerParts(reply) };
  }
  /** A turn begins: whether she may attach a file to its reply is settled here (`item.files`: true), so that the executor,
   * the event she is told of and a restart all go by the same. -> the executor input's `files`. */
  mayAttach(item) {
    if (item.files === undefined && this.sendsFiles) { item.files = true; this.save(); }
    return item.files === undefined ? {} : { files: true };
  }
  /** The files she attached to the reply of this run (capabilities/media/service.js `pending`, handed out once): the
   * references are kept with the record, the names only in memory. Each goes after the words, as a message of its own. */
  async attached(scope, requestId, item) {
    if (item.files === undefined) return [];
    let files;
    if (Array.isArray(item.files)) files = item.files.map(ref => ({ ref }));
    else {
      let parts = [];
      try { parts = (await this.callContent(scope, 'pending', { requestId }))?.parts ?? []; }
      catch { this.log('wechat files: what the reply attached is not known'); }
      files = parts.filter(part => part?.type === 'task-file' && typeof part.ref === 'string');
      item.files = files.map(({ ref }) => ref); this.save();
    }
    return files.map(({ ref, name }) => ({ part: { type: 'file', ref }, record: { kind: 'attachment', status: 'unsent', ...(name ? { description: name } : {}) }, follows: true }));
  }
  /** What stands for each part of a reply with a file is kept with its record while it is being sent (no text, no name). */
  keepParts(item, streamId, parts) {
    if (Array.isArray(item.files) && item.files.length) item.parts = { streamId, list: parts.map(({ kind, status, chars, reason }) => ({ kind, status, ...(chars === undefined ? {} : { chars }), ...(reason ? { reason } : {}) })) };
  }
  replyOver(item) { if (item.parts) { delete item.parts; this.save(); } }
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
  // ---- Sending. ----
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
  async ready() {
    if (await this.waitForLogin()) return true;
    this.log('wechat send: held too long while the driver was not logged in');
    return false;
  }
  /** Before a reply goes out: the driver's events now (no wait), then whether the person said more in this conversation
   * that no turn has taken yet. The driver not answering: what the bridge has already is all it knows. */
  async newerWaiting(streamId) {
    if (this.state.cursor !== null) {
      try { const answer = await this.driver.events({ after: this.state.cursor, wait: 0 }); if (answer.lastEventSeq >= this.state.cursor) await this.takeEvents(answer.events); } catch {}
    }
    return this.turns.newerWaiting(streamId);
  }
  /** A file's bytes are read from the content service as its turn comes (one that is gone: `failed`). */
  async beforeHandOver(part, record, { scope }) {
    if (part.type !== 'file') return null;
    try { const { name, data } = await this.callContent(scope, 'asset', { ref: part.ref }); part.file = { name, data: Buffer.from(data, 'base64') }; record.description = name; return null; }
    catch { this.log('wechat file: not read'); return 'failed'; }
  }
  /** `newer`: as it opened the chat, the driver saw that the person had said more (checkNewer), and typed nothing. */
  async handOver({ text, ref, file }, { address, requestId, index, checkNewer }) {
    const sendId = sendIdOf(requestId, file ? `file\0${ref}` : index);
    return { status: await this.sendOne({ account: address, ...(file ? { file } : { text }), sendId, checkNewer }), receipt: sendId };
  }
  keepReceipt(observation, item, sendId) { item.receipts.push(sendId); return sendId; }
  /** Between two messages of a reply a restart finds the turn `interrupted`, not `unknown`: nothing is under way. */
  betweenMessages(item) { item.status = 'processing'; }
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
  /** Only while logged in; otherwise `failed`. */
  async fixedLine({ item, address, requestId, key, text }) {
    if (!await this.waitForLogin()) return 'failed';
    await this.mayHandOver();
    this.handing.add(item); item.status = 'sending'; this.save();
    return this.sendOne({ account: address, text, sendId: sendIdOf(requestId, key) });
  }
  // ---- Groups (channels/groups.js). ----
  canListGroups() { return true; }
  openGroup(streamId) { const code = GROUP_STREAM.exec(streamId)?.[1]; return code ? { code, account: null } : null; }
  async groupsListed() { this.learnGroups(this.driverGroups); }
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
  /** A member's message in a group. The group is remembered for the operator's list (its title, never what was said).
   * Not an enabled group: dropped at once. A code two titles share: dropped. There is no quote to her on this screen. */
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
      if (firstHeard(group, eventId)) group.buffer.push({ eventId, system: true, text: read ? `${head} ${flat(read)}` : head, at: event.at, arrival }, this.clock());
      return null;
    }
    const { message } = event, { observation } = message;
    if (this.isTaken(wechatRequestId(observation)) || !firstHeard(group, observation.eventId)) return null;
    // A mention is plain text here: `@` and a name that is none of hers mentions somebody else (`@所有人` included).
    const own = this.callNames.map(name => normal(name).toLowerCase()).filter(Boolean);
    const mentions = [...message.typedText.matchAll(/@(\S+)/gu)].map(match => normal(match[1]).toLowerCase()).filter(word => !own.some(name => word.startsWith(name)));
    const by = addressed({ mentionsSelf, mentions, typedText: message.typedText }, { callNames: this.callNames });
    const said = lineWords(this, message.typedText, by);
    const line = { eventId: observation.eventId, actorId, name: cardOf(speaker), observation, text: message.typedText ? said + (message.low ? ' ' + GROUP_FACTS.lowConfidence : '') : message.line, at: observation.at, arrival };
    return takeLine(this, group, { cfg, message, event: raw, line, by, arrival, recovered });
  }
  groupAddress(group) { return group.account; }
  speakerOf({ streamId }, { name, actorId }) { return { name, label: opaqueMember('wechat', streamId, actorId) }; }
  groupObservation({ line }) { return line.observation; }
  async groupExtras() { return { lines: [channel('wechat').turnPolicy.ocr] }; }
  /** What still fits in this hour; counted as handed over: a message whose result is unknown may still have gone out. */
  groupRoom(streamId, outgoing) {
    const key = `sent\0${streamId}`, room = outgoing.slice(0, Math.max(0, this.groupSettings.perGroupMessagesPerHour - this.groupLimits.count(key, HOUR_MS, this.clock())));
    for (let i = 0; i < room.length; i++) this.groupLimits.add(key, this.clock());
    return room;
  }
  groupTurnFailed(error) {
    if (SPEND_CODES.includes(error?.code)) this.heartbeatsRestUntil = this.clock() + HOUR_MS;
    if (error?.status === 403) void this.refreshGroups();
  }
}
