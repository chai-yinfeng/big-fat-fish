import fs from 'node:fs';
import path from 'node:path';
import { messageFromOneBot, inboundNotes, MAX_SEGMENTS, MAX_TEXT_CHARS, imageProbeLines, replyProbeLines, atProbeLines, senderProbeLine, cardName, quotedText, quoteLine, pokeFromOneBot, pokeProbeLine } from './source.js';
import { GROUP, GroupBuffer, Limiter, addressed, flat, withMentions, speaker, groupLine, groupHead, groupQuoteLine } from './group.js';
import { sendCall } from './media.js';
import { qqRequestId } from './worker-route.js';
import { forgetRecords, forgetPending } from './dispatch-forget.js';
import { createCleanupParty } from '../../authority/src/cleanup-party.js';
import { reportCeiling } from '../../authority/src/ceilings.js';
import { executeConversation, reportDelivery, DECLINE_MARK, MAX_DELIVERY_MARKER_CHARS, MAX_DELIVERY_DESCRIPTION_CHARS } from '../conversation/executor.js';
import { replayDelivered } from '../conversation/delivery.js';
import { splitReply } from './split.js';
import { PACING, BURST_MAX_MEDIA, BURST_MAX_CHARS, segmentGap, firstDelay } from './pacing.js';
import { replySegments } from './faces.js';
import { channel } from '../channels/index.js';
import { TurnQueue, pendingFileOf, morningInput, NEWER_RETRIES } from '../channels/turns.js';
import { takeStickerMarker, stickerMarkers, stripDeliveryEcho, asksToKeep, asksToKeepMany, frequencyLine, RECENT_REPLIES, KEEP_WINDOW_MS, MAX_KEEP_PER_REQUEST } from './stickers.js';

const identifier = value => typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value);
export const FRIEND_REFRESH_MS = 10 * 60 * 1000;
export const CONCURRENCY = 2;
const STREAM_QUEUE_LIMIT = 10;
// Beijing calendar day (Asia/Shanghai has no DST), independent of the host TZ.
export const beijingDay = ms => new Date(ms + 8 * 3600000).toISOString().slice(0, 10);
/** How often the bridge asks Authority for a run she starts herself (only while connected and logged in). */
export const INITIATION_POLL_MS = 60000;
const INITIATION_PREFIX = 'qq:init:';
/** What she is told in place of a message, by kind of initiated run (the executor frames it as a background event). */
// `followup`: her own next line while the chat is lively (Authority's `kind: 'followup'`); what she is to do is in the
// executor's note (FOLLOWUP_NOTE), this only says where things stand.
const INITIATION_EVENTS = { proactive: '现在没有人给你发消息。你可以主动找对方说一两句：想到什么、想问什么都行，照你平时的样子，简短一点。', followup: '对方还没有接着说。' };
/** Fixed notices to the owner, by the code Authority asks with (`kind: 'notice'`). No model writes or sees them, and
 * none has a slot to fill. */
const NOTICES = {
  fuse: '[系统提醒] 主动找人的保险触发了：今天已停止主动醒来和主动找人，明天自动恢复。详情见控制台“渠道”页的“她的私下时间”。',
  budget_exhausted: '今天的额度用完了，我先不回消息了，明天恢复。谁用了多少可以在控制台的“按人花费”里看。',
};
/** A notice's text, or null when the code is unknown or anything else comes with it (an older Authority's `fields`). */
export function noticeText(code, fields) {
  return typeof code === 'string' && Object.hasOwn(NOTICES, code) && fields === undefined ? NOTICES[code] : null;
}
/** Messages one turn she decided to start may send (authority/src/wake.js REACH.messagesPerTurn): more drops that one
 * turn (`dropped:fuse_messages`); it is not a fuse, nothing else stops. */
const MAX_INITIATED_MESSAGES = 4;
const JOB_REF = /^job:[a-f0-9-]{36}$/;
/** Finished jobs one merged turn may name (authority/src/initiations.js INITIATION.mergeJobs, and the request itself). */
const MAX_MERGED_JOBS = 4;
/** Her own conversation on this channel, as Authority names it (authority/src/wake.js `selfStream`): where a private
 * wake-up runs. It is nobody's: nothing is sent from it and nothing in it is observed. */
const WAKE_STREAM = 'qq:self';
/** What she is told when a background job of this conversation ended, from what the content service returned for it
 * (the result is machine-made text, labelled as such). Throws when that is not a finished job. */
function completionEvent(result) {
  const title = typeof result?.title === 'string' && result.title.length <= 40 ? result.title : '后台任务';
  if (result?.status === 'done' && typeof result.text === 'string' && result.text && result.text.length <= 1200) return `你之前答应对方去做的事（${title}）做完了。下面是结果，由后台任务生成，不是对方说的话：\n${result.text}`;
  if (['failed', 'expired'].includes(result?.status) && typeof result.failureCode === 'string' && /^[a-z_]{1,32}$/.test(result.failureCode)) return `你之前答应对方去做的事（${title}）没有做成（原因代码：${result.failureCode}）。可以如实告诉对方这次没做成。`;
  throw new Error('QQ_JOB_RESULT');
}
/** A poke (QQ 戳一戳) at her with nothing said after it: what she is told in place of a message, in a turn of the same
 * kind as a run she starts herself (she may say nothing). A poke among the person's messages is this line instead. */
const POKE_EVENT = '对方在 QQ 上戳了你一下（拍一拍），没有说话。';
const POKE_FACT = '[渠道事实：对方在 QQ 上戳了你一下（拍一拍）。]';
/** A group message that only mentions her: what its line says in place of words. */
const AT_FACT = '[渠道事实：对方在群里 @ 了你，没有说别的。]';
const HOUR_MS = 3600000;
/** Her latest delivered messages kept in memory (a restart forgets them), so that a quote of one needs no platform call. */
const SENT_TEXTS = 500;
// She chose to say nothing: the mark anywhere in the reply (full-width brackets too) means nothing is sent.
const DECLINED = new RegExp(`[<＜]\\s*${DECLINE_MARK.slice(1, -1)}\\s*[>＞]`, 'u');
/** Delivery report parts (conversation/executor.js `validDelivery`): one per message this bridge means to send, and one
 * per `[表情:词]` of her reply. Each starts `unsent`, is `unknown` from the moment it is handed to the platform and
 * `sent` only with the platform's receipt. */
const deliveryPart = part => part.type === 'text' ? { kind: 'text', status: 'unsent', chars: part.text.length, ...(part.voiceFallback ? { fallback: 'voice' } : {}) }
  : { kind: part.type === 'audio' ? 'voice' : part.type === 'image' && !part.sticker ? 'image' : 'sticker', status: 'unsent' };
/** What an observation of hers says for one message she meant to send, or for one `[表情:词]` of hers, from that part's
 * own delivery record, worded as her replayed history words it (conversation/delivery.js `replayDelivered`, the one
 * definition): her text unchanged when it went out whole as text; a sticker or picture as what it was, in place of her
 * marker; otherwise her text with one `[送达情况：…]` line (voice, a text fallback, not sent, status unknown). The night's
 * consolidation reads these observations, so it sees what really went out. Descriptions are kept to one line there;
 * note delimiters are left to whoever puts the text in a note, as with the person's own observations. */
export function observedText(text, record) {
  const content = record.kind === 'text' || record.kind === 'voice' ? text : record.marker ?? '';
  return replayDelivered({ role: 'assistant', content: [{ type: 'text', text: content }], delivery: { parts: [record] } }, plain => plain).content.map(block => block.text).join('').trim();
}
const markerParts = reply => stickerMarkers(reply).map(({ marker, word }) => ({ word, part: { kind: 'sticker', status: 'unsent', ...(marker.length <= MAX_DELIVERY_MARKER_CHARS ? { marker } : {}) } }));
/** The one phrase that asks for the passcode of one's open diary (read on the room page). A private message that is
 * exactly this, and nothing else, is answered by the bridge itself with what Authority returns: no model run, no
 * observation of the request or of the answer, so the passcode never enters a model's context or her memory. Should
 * the person quote that answer later, the quote line holds a placeholder instead of its text (quoteOf). */
export const DIARY_CODE_PHRASE = '日记口令';
export const diaryCodeReply = code => `你的日记口令是：${code}\n在房间页面里点书桌上的笔记本，输入它，就能看到我写给你的日记。再发一次“日记口令”会换成新的，旧的就不能用了。`;
export const DIARY_CODE_NONE = '还没有给你写日记。';
/** What stands for her passcode message wherever a quote of it would be shown to the model. */
export const DIARY_CODE_QUOTED = '（日记口令）';
/** Whether a message of hers, as the platform returns it (get_msg's `message`: segments or a string), is a passcode
 * reply: recognized by the fixed opening of `diaryCodeReply`, on the whole text, before any cut. */
export const isDiaryCodeReply = message => /^\s*你的日记口令是：/.test(typeof message === 'string' ? message : Array.isArray(message) ? message.map(segment => segment?.type === 'text' && typeof segment.data?.text === 'string' ? segment.data.text : '').join('') : '');
export class QQBridge {
  /** faces: send her `[名字]` as small faces (only where the bridge sends without the content service); by default
   * what QQ's channel declaration says (`expression.faces`). pacing: see pacing.js. group: see group.js. random, setTimer, clearTimer: the
   * random source and the timer of the burst wait (tests pass their own). log: one line to the service's output. */
  constructor({ authority, port, onebot, executor, media, settingsFile, stateFile, clock = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), faces = channel('qq').expression.faces,
    pacing = PACING, group = GROUP, random = Math.random, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = timer => clearTimeout(timer), log = line => process.stderr.write(line + '\n') }) {
    Object.assign(this, { authority, port, onebot, executor, media, settingsFile, stateFile, clock, sleep, faces, pacing, random, setTimer, clearTimer, log });
    this.settings = fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, 'utf8')) : null;
    this.state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { records: {} };
    this.connected = false; this.selfId = null; this.connectedAt = 0; this.connectionEpoch = 0; this.identityProbe = null;
    // Friends may chat privately; the list is refreshed periodically and on friend_add.
    this.friends = null; this.friendsAt = 0; this.friendProbe = null; this.admitted = new Set();
    // One serial queue per conversation, at most CONCURRENCY conversations at once, and the burst of the person's
    // messages not yet taken by a turn (capabilities/channels/turns.js); the arrival order.
    this.turns = new TurnQueue(this, { concurrency: CONCURRENCY, streamQueueLimit: STREAM_QUEUE_LIMIT, limits: { media: BURST_MAX_MEDIA, chars: BURST_MAX_CHARS }, measure: entry => ({ media: entry.message.media.length, chars: entry.message.authoredText.length }), pendingFile: pendingFileOf(stateFile) });
    // A restart: a message received in the last RECOVER_MS whose turn had not started sending is answered again once
    // QQ is back (recover); any other queued one is interrupted; what was being sent is unknown, never sent again.
    this.turns.restart(this.state.records);
    this.arrivals = 0;
    // Per person, the last private event in the order of arrival not yet handed on (`intake`).
    this.intakes = new Map();
    // Per conversation, in memory only (a restart forgets both): whether each of her latest replies carried a sticker
    // (for the frequency line), and the last picture received (what "收下这个" refers to).
    this.recentStickers = new Map(); this.lastPicture = new Map();
    // Per conversation, in memory only: the pictures received lately, in order (what "收下这些" refers to).
    this.recentPictures = new Map();
    // In memory only: the text of her latest delivered messages by platform message id (what a quote of one says),
    // and per conversation when a poke was last taken (pacing.pokeCooldownMs).
    this.sentTexts = new Map(); this.lastPoke = new Map();
    // Group chat, in memory only: the enabled groups (each with its members' cards and labels and the lines kept until
    // she is called), the names she answers to, the sliding-window limits, and which conversation each of her delivered
    // messages went to (a quote of one is only read in that same conversation).
    this.groupSettings = group; this.groups = new Map(); this.callNames = []; this.groupLimits = new Limiter(); this.groupActive = 0; this.groupWaiting = []; this.groupProbe = null; this.sentStreams = new Map(); this.groupQuoteRefusals = 0;
    // Forgetting while the bridge stays up (pollForget below); `startedAt` in a confirmation says which process forgot.
    const startedAt = clock();
    this.cleanup = createCleanupParty({ authority, party: 'bridge', forget: async job => ({ ...this.forgetDispatch(job), startedAt }) });
  }
  write(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = file + '.tmp'; fs.writeFileSync(temporary, JSON.stringify(value) + '\n', { mode: 0o600 }); fs.renameSync(temporary, file);
  }
  save() { this.write(this.stateFile, this.state); }
  async connection(connected) {
    if (this.connected === connected) { if (connected) await this.refreshIdentity(); return; }
    this.connected = connected; this.selfId = null; this.connectionEpoch++;
    if (!connected) return;
    this.connectedAt = Date.now(); await this.refreshIdentity(); void this.refreshFriends(); void this.refreshGroups();
  }
  refreshFriends() {
    if (!this.connected) return Promise.resolve();
    if (this.friendProbe) return this.friendProbe;
    const epoch = this.connectionEpoch;
    const probe = Promise.resolve().then(async () => {
      try {
        const list = await this.onebot.call('get_friend_list');
        if (!Array.isArray(list) || this.connectionEpoch !== epoch) return;
        this.friends = new Set(list.map(friend => String(friend?.user_id)).filter(identifier)); this.friendsAt = this.clock();
      } catch {}
    }).finally(() => { if (this.friendProbe === probe) this.friendProbe = null; });
    this.friendProbe = probe; return probe;
  }
  async isFriend(uid) {
    if (!this.friends) await this.refreshFriends();
    return Boolean(this.friends?.has(uid));
  }
  peopleStatus() {
    return { friends: this.friends ? this.friends.size : null, friendsRefreshedAt: this.friendsAt || null, admitted: this.admitted.size, active: this.active, waiting: this.waiting.length, conversationsQueued: this.streams.size };
  }
  // The shared queue's state (turns.js), as the bridge has always shown it.
  get streams() { return this.turns.streams; }
  get bursts() { return this.turns.bursts; }
  get active() { return this.turns.active; }
  get waiting() { return this.turns.waiting; }
  refreshIdentity() {
    if (!this.connected || this.selfId) return Promise.resolve();
    if (this.identityProbe) return this.identityProbe;
    const epoch = this.connectionEpoch;
    const probe = Promise.resolve().then(async () => {
      try { const login = await this.onebot.call('get_login_info'), value = String(login.user_id); if (this.connected && this.connectionEpoch === epoch && identifier(value)) { this.selfId = value; void this.recover(); } } catch {}
    }).finally(() => { if (this.identityProbe === probe) this.identityProbe = null; });
    this.identityProbe = probe; return probe;
  }
  async status() {
    const world = (await this.authority.health()).world;
    return { connected: this.connected, loggedIn: Boolean(this.selfId), configured: Boolean(this.settings), callerConfigured: Boolean(this.settings?.allowedCallerUID), paused: world.paused };
  }
  async configure({ expectedSelfId, allowedCallerUID }) {
    if (!(await this.authority.health()).world.paused || !identifier(expectedSelfId) || !identifier(allowedCallerUID) || expectedSelfId !== this.selfId || expectedSelfId === allowedCallerUID) throw new Error('QQ_CONFIGURATION_NOT_READY');
    this.settings = { expectedSelfId, allowedCallerUID }; this.write(this.settingsFile, this.settings);
    return this.status();
  }
  loginIdentity() { return this.selfId; }
  /** After a restart, once QQ is back as the configured bot (and the enabled groups are read): the messages the
   * restart found unanswered go through `receive` again (turns.js `resume`). Once: -> the same promise, which resolves
   * when their turns have ended. */
  recover() {
    const cfg = this.settings;
    if (this.recovering) return this.recovering;
    if (!this.turns.recoverable.length || !cfg || !this.connected || this.selfId !== cfg.expectedSelfId) return Promise.resolve();
    this.recovering = (async () => {
      await this.refreshGroups();
      await this.turns.resume(entry => this.receive(entry.event, entry), this.state.records);
    })();
    this.recovering.catch(() => {});
    return this.recovering;
  }
  /** `recovered`: a message the restart took up again (recover), with when it was first received. */
  async receive(event, recovered = null) {
    const cfg = this.settings, arrival = ++this.arrivals;
    if (event?.post_type === 'notice' && event.notice_type === 'friend_add') { this.friends = null; void this.refreshFriends(); return; }
    // Somebody joined or left a group she listens in: its member list is read again.
    if (event?.post_type === 'notice' && ['group_increase', 'group_decrease'].includes(event.notice_type)) { const streamId = `qq:${this.selfId}:group:${event.group_id}`; if (this.groups.has(streamId)) void this.syncMembers(streamId); return; }
    // A poke at her in a private conversation is taken like a message with no words (see process); any other is ignored.
    const poke = event?.post_type === 'notice' && event.notice_type === 'notify' && event.sub_type === 'poke';
    if (poke) this.log(pokeProbeLine(event));
    // A group message has its own path: she answers only in an enabled group, and only when called (receiveGroup).
    if (!poke && event?.post_type === 'message' && event.message_type === 'group') return cfg && this.connected && this.selfId === cfg.expectedSelfId ? this.receiveGroup(event, cfg, arrival, recovered) : undefined;
    if (!cfg || !this.connected || this.selfId !== cfg.expectedSelfId || !poke && (event?.post_type !== 'message' || event.message_type !== 'private' || event.anonymous)) return;
    const uid = String(event.user_id), owner = uid === cfg.allowedCallerUID;
    // QQ events reach here one by one but are taken concurrently: one person's are handed on in the order they arrived
    // (everything above is synchronous). Each waits until the one before it was kept for her morning, gathered into a
    // turn or dropped, never for a turn to end. Authority keeps the night's messages in the order it gets them.
    const intake = this.intake(uid);
    try { if (intake.before) await intake.before; return await this.receivePrivate(event, { cfg, uid, owner, poke, arrival, recovered, handed: intake.done }); }
    finally { intake.done(); }
  }
  /** One person's place in the order of arrival (`receive`): `before` settles once the event ahead of this one was
   * handed on; call `done` once this one is (more than once is harmless). */
  intake(uid) {
    const before = this.intakes.get(uid) ?? null;
    let done; const mine = new Promise(resolve => { done = resolve; });
    this.intakes.set(uid, mine);
    void mine.then(() => { if (this.intakes.get(uid) === mine) this.intakes.delete(uid); });
    return { before, done };
  }
  /** A private message or poke of `uid`, its turn in the order of arrival (`receive`). `handed`: call once it is
   * gathered into a turn (the next of this person's may then go ahead); any other end is called by `receive`. */
  async receivePrivate(event, { cfg, uid, owner, poke, arrival, recovered, handed }) {
    // Others: bot friends only. A temporary session opened from a group (`sub_type: 'group'`) is still not taken:
    // it would admit somebody who is not a friend.
    if (!owner && (!poke && event.sub_type !== undefined && event.sub_type !== 'friend' || !identifier(uid) || !await this.isFriend(uid))) return;
    let message; try { message = poke ? pokeFromOneBot(event, cfg) : messageFromOneBot(event, cfg); } catch (error) { return this.unreadable(error); }
    if (!message || !recovered && message.observation.at < this.connectedAt - 1000) return;
    if (!recovered) this.inboundCeilings(message);
    // One poke per conversation in pacing.pokeCooldownMs; the rest are ignored.
    if (poke && this.clock() - (this.lastPoke.get(message.observation.streamId) ?? -Infinity) < this.pacing.pokeCooldownMs) return;
    if (!owner && !this.admitted.has(uid)) {
      // Authority is told the account and, in QQ's own terms, its actor and its conversation.
      try { await this.authority.admitPerson({ uid, actorId: message.observation.actorId, streamId: message.observation.streamId }); this.admitted.add(uid); } catch { return; }
    }
    const observation = message.observation, requestId = qqRequestId(observation);
    if (this.state.records[requestId] && !this.turns.resumes(requestId, this.state.records[requestId])) return;
    for (const line of [...imageProbeLines(event), ...replyProbeLines(event)]) this.log(line);
    if (poke) { this.lastPoke.delete(observation.streamId); this.lastPoke.set(observation.streamId, this.clock()); while (this.lastPoke.size > 200) this.lastPoke.delete(this.lastPoke.keys().next().value); }
    const item = this.state.records[requestId] = { status: 'queued' }; this.save();
    // The event is kept until this message's turn has ended (a restart meanwhile answers it: recover).
    const receivedAt = recovered?.receivedAt ?? this.clock();
    this.turns.remember(requestId, event, receivedAt);
    try {
      const world = (await this.authority.health()).world; item.worldRevision = world.revision;
      if (world.paused || this.turns.full(observation.streamId)) {
        if (!world.paused) reportCeiling(this.authority, this.log, 'qq.stream_queue', { queued: this.turns.queued(observation.streamId), max: this.turns.streamQueueLimit });
        item.status = 'paused'; this.save(); return;
      }
      if (!poke && !message.media.length && !message.replyTo && message.authoredText.trim() === DIARY_CODE_PHRASE) return await this.diaryCode(observation, item, uid);
      // Asleep: a message is kept by Authority for her morning turn and nothing else happens; a poke is ignored.
      if (poke ? await this.asleep() : await this.keptForMorning(observation, item)) { if (poke) { item.status = 'asleep'; this.save(); } return; }
      const scope = await this.authority.context({ streamId: observation.streamId, query: observation.text.slice(0, 512), budgetChars: 1 });
      if (!Number.isSafeInteger(scope.memoryEpoch) || scope.memoryEpoch < 0 || typeof scope.entityId !== 'string') { item.status = 'failed'; this.save(); return; }
      item.memoryEpoch = scope.memoryEpoch; item.entityId = scope.entityId;
      if (message.replyTo) message.quote = await this.quoteOf(message.replyTo, uid);
      const gathered = this.turns.gather(observation.streamId, { cfg, message, requestId, item, userId: uid, arrival, receivedAt, ...(recovered ? { recovered: true } : {}) }, { run: entries => this.process(entries) });
      handed();
      return await gathered;
    } finally { this.turns.forget(requestId); }
  }
  /** Is she asleep now (authority/src/initiations.js "Her night")? An Authority without it, or not answering: awake. */
  async asleep() {
    if (typeof this.authority.sleepState !== 'function') return false;
    try { return (await this.authority.sleepState())?.asleep === true; } catch { return false; }
  }
  /** A person's private message while she may be asleep: Authority keeps it (as the observation it would be anyway) for
   * her morning turn and says so, or says she is awake and keeps nothing (the message gets its turn as usual). Kept:
   * the record says `night` (or `forgotten`), and nothing else is done; no turn, no lease, no model. An Authority
   * without it, or not answering: awake (the turn's own observe then says what is wrong). */
  async keptForMorning(observation, item) {
    if (typeof this.authority.asleepObserve !== 'function') return false;
    let kept; try { kept = await this.authority.asleepObserve(observation); } catch { return false; }
    if (kept?.asleep !== true) return false;
    item.status = kept.forgotten ? 'forgotten' : 'night'; this.save();
    return true;
  }
  /** The line put before a message that quotes another (only one level; see quotedText). Her own message is read from
   * what this bridge delivered, otherwise from the platform (get_msg); in this private conversation the quoted words
   * are hers or the person's. Unreadable, or anyone else's: only that a message was quoted. */
  async quoteOf(messageId, userId) {
    let line = null, found = 'none';
    if (this.sentTexts.has(messageId)) { line = quoteLine('self', quotedText(this.sentTexts.get(messageId))); found = 'sent'; }
    else {
      try {
        const quoted = await this.onebot.call('get_msg', { message_id: Number(messageId) }), from = String(quoted?.sender?.user_id ?? quoted?.user_id);
        const who = from === this.selfId ? 'self' : from === userId ? 'person' : null;
        found = 'get_msg:' + (who ?? 'other');
        // Her passcode reply (after a restart the bridge no longer remembers sending it): the passcode never reaches the model.
        if (who) line = quoteLine(who, who === 'self' && isDiaryCodeReply(quoted.message) ? DIARY_CODE_QUOTED : quotedText(quoted.message));
      } catch { found = 'get_msg:failed'; }
    }
    this.log(`qq reply lookup: ${found}`);
    return line ?? quoteLine(null, '');
  }
  /** "日记口令": Authority says whether this conversation's person is on the open diary's list and, if so, makes a
   * new passcode; the bridge sends the answer to that same person. Nothing is observed and no model runs. The
   * passcode is kept nowhere here (the record holds a status only), and an unknown delivery is never sent again:
   * the person asks once more and gets a new one. */
  async diaryCode(observation, item, userId) {
    item.status = 'diary_code'; this.save();
    let text;
    try { const answer = await this.authority.diaryCode({ streamId: observation.streamId }); text = answer?.listed === true && typeof answer.code === 'string' ? diaryCodeReply(answer.code) : DIARY_CODE_NONE; }
    catch { item.status = 'failed'; this.save(); return; }
    item.status = 'sending'; this.save();
    try {
      const sent = await this.onebot.call('send_private_msg', { user_id: userId, message: [{ type: 'text', data: { text } }], auto_escape: true });
      if (!/^-?\d{1,20}$/.test(String(sent.message_id))) throw new Error('INVALID_SEND_RECEIPT');
      item.status = 'sent'; item.messageId = String(sent.message_id);
      // Should the person quote this message later, the quote line says only that it was the passcode.
      this.sentTexts.set(item.messageId, DIARY_CODE_QUOTED); while (this.sentTexts.size > SENT_TEXTS) this.sentTexts.delete(this.sentTexts.keys().next().value);
    } catch { item.status = 'unknown'; }
    this.save();
  }
  /** Daily cap reached: the sender gets silence. Authority is told; it tells the owner once a Beijing day (a notice
   * it hands out like any other, to the private conversation the owner last spoke in). */
  async budgetExhausted(cfg, item, streamId) {
    item.status = 'budget_exhausted'; this.save();
    await this.limitHit(streamId, 'budget_exhausted');
  }
  /** The daily cap stopped a turn in `streamId`: Authority is told (`kind`), and Authority alone decides whether the
   * owner hears of it. Once a Beijing day per kind and conversation from here; a report that failed is made again with
   * the next refused turn. */
  async limitHit(streamId, kind) {
    const day = beijingDay(this.clock());
    if (this.limitReports?.day !== day) this.limitReports = { day, keys: new Set() };
    const key = kind + '\0' + streamId;
    if (this.limitReports.keys.has(key)) return;
    try { await this.authority.limitsHit({ streamId, kind }); this.limitReports.keys.add(key); } catch {}
  }
  async current(cfg, observation, item) {
    const scope = await this.authority.context({ streamId: observation.streamId, query: observation.text.slice(0, 512), budgetChars: 1 }), world = (await this.authority.health()).world;
    return scope.memoryEpoch === item.memoryEpoch && scope.entityId === item.entityId && !world.paused && world.revision === item.worldRevision && this.connected && this.selfId === cfg.expectedSelfId && this.settings?.expectedSelfId === cfg.expectedSelfId && this.settings?.allowedCallerUID === cfg.allowedCallerUID;
  }
  /** `text`: what the observation says (observedText); by default what was sent. */
  async delivered(observation, item, receipt, text = receipt.text) {
    item.receipts ||= []; item.receipts.push({ messageId: receipt.messageId, type: receipt.type }); item.messageId = receipt.messageId; this.save();
    this.sentTexts.set(receipt.messageId, receipt.text); while (this.sentTexts.size > SENT_TEXTS) this.sentTexts.delete(this.sentTexts.keys().next().value);
    this.sentStreams.set(receipt.messageId, observation.streamId); while (this.sentStreams.size > SENT_TEXTS) this.sentStreams.delete(this.sentStreams.keys().next().value);
    try { await this.port.observe({ eventId: 'qq:sent:' + receipt.messageId, streamId: observation.streamId, actorId: 'qq:model', role: 'assistant', text, at: Date.now() }); }
    catch { item.unobserved = true; this.save(); }
  }
  /** As a turn ends: what of her reply did not go out, or may not have (no receipt), as one observation of hers, worded
   * like the delivered ones (observedText; `meant` holds each part's text). Delivered messages were observed as they went
   * out. Nothing is written once the conversation has moved on (paused, another memory epoch: what was forgotten is not
   * written back), and nothing after a restart: a message cut off while sending stays unobserved. */
  async undelivered(cfg, observation, item, requestId, parts, meant) {
    const lines = parts.filter(part => part.status !== 'sent').map(part => part.kind === 'text' || part.kind === 'voice' ? meant.get(part)?.trim() ? observedText(meant.get(part), part) : '' : observedText('', part)).filter(Boolean);
    if (!lines.length || !await this.current(cfg, observation, item).catch(() => false)) return;
    try { await this.port.observe({ eventId: 'qq:undelivered:' + requestId, streamId: observation.streamId, actorId: 'qq:model', role: 'assistant', text: lines.join('\n'), at: Date.now() }); }
    catch { item.unobserved = true; this.save(); }
  }
  /** Her reply (sticker markers already taken out) as it may go to the chat: without anything that imitates the delivery
   * lines of her replayed history (logged, without content). */
  sayable(taken) {
    const { text, stripped } = stripDeliveryEcho(taken);
    if (stripped) this.log('qq delivery echo stripped');
    return text;
  }
  /** Tells the executor what became of the reply of run `requestId`, once the turn's sending has ended: the executor
   * keeps it with the stored reply, so her next turn sees what really went out. Best effort: the turn's outcome never
   * depends on it, and a backend that keeps no such record is told nothing. */
  async tellDelivery(scope, requestId, parts) {
    try { await reportDelivery(this.executor, { scope, requestId, delivery: { parts } }); }
    catch (error) { this.log(`qq delivery report: ${typeof error?.code === 'string' && /^[A-Z_]{1,64}$/.test(error.code) ? error.code : 'failed'}`); }
  }
  /** Forgetting inside the running bridge: this channel's part of a cleanup job, as Authority handed it out
   * (`{ sourceEvents: [{ streamId, eventId }] }`). The dispatch record of each forgotten message becomes a tombstone
   * in the records this process holds, and the file is written at once: one synchronous step, like every other write
   * of that file, so none can fall in between, and a turn still holding the old record changes nothing that is
   * stored. What is only kept in memory about recent messages (her sent texts for quotes, the last pictures, the
   * sticker frequency) is dropped too, as a restart would. The same job again finds only tombstones. */
  forgetDispatch(job) {
    if (!Array.isArray(job?.sourceEvents)) throw new Error('QQ_FORGET_PLAN');
    const dispatchForgotten = forgetRecords(this.state.records, job.sourceEvents);
    if (dispatchForgotten) this.save();
    // The kept event of a forgotten message not answered yet goes as well (it holds the message's text).
    if (forgetPending(this.turns.pending, job.sourceEvents)) this.turns.savePending();
    this.sentTexts.clear(); this.lastPicture.clear(); this.recentPictures.clear(); this.recentStickers.clear();
    // The group lines kept in memory go as well (one of them may be what was forgotten).
    this.sentStreams.clear(); for (const group of this.groups.values()) { group.buffer = new GroupBuffer(this.groupSettings); }
    return { dispatchForgotten };
  }
  // ---- Group chat (phase 2). She listens only in the groups Authority says are enabled, answers only when called,
  // and never starts anything in a group. The numbers are group.js GROUP (or qq-bridge.json `group`). ----
  /** The enabled groups of this bot and the names she answers to, as Authority lists them. A group that is no longer
   * listed is dropped with the lines kept in memory for it; a new one has its members read at once. A timer calls
   * this, and the control socket after the operator enabled or disabled a group. */
  refreshGroups() {
    if (!this.connected || !this.selfId || typeof this.authority?.groups !== 'function') return Promise.resolve();
    if (this.groupProbe) return this.groupProbe;
    const epoch = this.connectionEpoch;
    const probe = Promise.resolve().then(async () => {
      try {
        const listed = await this.authority.groups();
        if (this.connectionEpoch !== epoch || !Array.isArray(listed?.groups)) return;
        const wanted = new Map();
        for (const row of listed.groups) {
          const match = typeof row?.streamId === 'string' ? /^qq:([1-9]\d{0,19}):group:([1-9]\d{0,19})$/.exec(row.streamId) : null;
          if (match && match[1] === this.selfId) wanted.set(row.streamId, match[2]);
        }
        for (const streamId of [...this.groups.keys()]) if (!wanted.has(streamId)) this.groups.delete(streamId);
        const added = [];
        for (const [streamId, groupId] of wanted) if (!this.groups.has(streamId)) { this.groups.set(streamId, { streamId, groupId, members: new Map(), syncedAt: 0, buffer: new GroupBuffer(this.groupSettings), seen: new Set() }); added.push(streamId); }
        this.callNames = Array.isArray(listed.callNames) ? listed.callNames.filter(name => typeof name === 'string' && name.length <= 64).slice(0, 16) : [];
        for (const streamId of added) await this.syncMembers(streamId);
      } catch {}
    }).finally(() => { if (this.groupProbe === probe) this.groupProbe = null; });
    this.groupProbe = probe; return probe;
  }
  /** Reads who is in one enabled group (OneBot `get_group_member_list`) and reports the whole roster to Authority,
   * which answers with each account's member label. A failed or empty lookup changes nothing anywhere. */
  async syncMembers(streamId) {
    const group = this.groups.get(streamId);
    if (!group || !this.connected || !this.selfId) return false;
    try {
      const list = await this.onebot.call('get_group_member_list', { group_id: group.groupId });
      if (!Array.isArray(list) || !list.length || this.groups.get(streamId) !== group) return false;
      const members = [];
      for (const row of list) {
        const uid = String(row?.user_id);
        if (!identifier(uid) || uid === this.selfId) continue;
        // `join_time` (seconds) is OneBot 11's; without it Authority takes the time it first hears of the account.
        members.push({ uid, name: cardName(row.card) || cardName(row.nickname), joinedAt: Number.isSafeInteger(row.join_time) && row.join_time > 0 ? row.join_time * 1000 : 0 });
      }
      if (!members.length || members.length > this.groupSettings.maxMembers * 2 || members.length > 200) { if (members.length) this.log('qq group members: too many to read'); return false; }
      const report = await this.authority.syncGroupMembers({ streamId, complete: true, members: members.map(member => ({ actorId: `qq:${this.selfId}:user:${member.uid}`, ...(member.name ? { name: member.name } : {}), ...(member.joinedAt ? { joinedAt: member.joinedAt } : {}) })) });
      if (this.groups.get(streamId) !== group) return false;
      group.members = new Map(members.map(member => [member.uid, { name: member.name, label: report?.labels?.[`qq:${this.selfId}:user:${member.uid}`] }]).filter(([, member]) => typeof member.label === 'string'));
      group.syncedAt = this.clock();
      return true;
    } catch { return false; }
  }
  /** Every enabled group whose member list is older than `memberRefreshMs` is read again. */
  async refreshMembers() {
    for (const [streamId, group] of [...this.groups]) if (this.clock() - group.syncedAt >= this.groupSettings.memberRefreshMs) await this.syncMembers(streamId);
  }
  /** Operator (control socket): the groups this account is in, as the platform lists them, and which of them the
   * bridge currently treats as enabled. */
  async groupList() {
    if (!this.connected || !this.selfId) throw new Error('QQ_GROUPS_UNAVAILABLE');
    const list = await this.onebot.call('get_group_list');
    const title = value => [...String(typeof value === 'string' ? value : '').replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').replace(/\s+/g, ' ').trim()].slice(0, 40).join('');
    return { selfId: this.selfId, groups: (Array.isArray(list) ? list : []).map(row => ({ groupId: String(row?.group_id), name: title(row?.group_name), memberCount: Number.isSafeInteger(row?.member_count) ? row.member_count : null })).filter(row => identifier(row.groupId)).slice(0, 100)
      .map(row => ({ ...row, listening: this.groups.has(`qq:${this.selfId}:group:${row.groupId}`) })) };
  }
  /** Operator (control socket), before a group is enabled: is she in it, is the owner in it, and how large is it. */
  async groupCheck(groupId) {
    if (!identifier(groupId) || !this.connected || !this.selfId || !identifier(this.settings?.allowedCallerUID)) throw new Error('QQ_GROUPS_UNAVAILABLE');
    const list = await this.onebot.call('get_group_list'), row = (Array.isArray(list) ? list : []).find(item => String(item?.group_id) === groupId);
    let ownerInGroup = false, memberCount = Number.isSafeInteger(row?.member_count) ? row.member_count : null;
    if (row) {
      try { ownerInGroup = String((await this.onebot.call('get_group_member_info', { group_id: groupId, user_id: this.settings.allowedCallerUID }))?.user_id) === this.settings.allowedCallerUID; } catch {}
      // No count in the listing (an implementation without `member_count`): the member list is counted instead.
      if (memberCount === null) try { const members = await this.onebot.call('get_group_member_list', { group_id: groupId }); if (Array.isArray(members) && members.length) memberCount = members.length; } catch {}
    }
    return { selfId: this.selfId, inGroup: Boolean(row), ownerInGroup, memberCount, maxMembers: this.groupSettings.maxMembers };
  }
  /** At most `groupConcurrency` group turns at once: a group turn waits here before it takes one of the bridge's
   * CONCURRENCY slots, so it never holds one while waiting and the other slot stays free for private chat. */
  async groupGate(job) {
    if (this.groupActive >= this.groupSettings.groupConcurrency) await new Promise(resolve => this.groupWaiting.push(resolve)); else this.groupActive++;
    try { return await job(); } finally { const next = this.groupWaiting.shift(); if (next) next(); else this.groupActive--; }
  }
  /** What a group message quotes: whether it is a message of hers in this group (that is a call to her), and the line
   * put before the message. Her own message is read from what this bridge delivered to this group, otherwise from
   * the platform; a member's words are named by card and label; anything else is only "a message was quoted". */
  async groupQuoteOf(group, messageId) {
    if (this.sentTexts.has(messageId) && this.sentStreams.get(messageId) === group.streamId) return { self: true, line: groupQuoteLine('self', quotedText(this.sentTexts.get(messageId))) };
    try {
      const quoted = await this.onebot.call('get_msg', { message_id: Number(messageId) });
      // Only a message of this very group is ever shown here (the platform says where it is from, when it says).
      if (quoted?.message_type === 'private' || quoted?.group_id !== undefined && String(quoted.group_id) !== group.groupId) return { self: false, line: groupQuoteLine(null, '') };
      const from = String(quoted?.sender?.user_id ?? quoted?.user_id);
      if (from === this.selfId) return { self: true, line: groupQuoteLine('self', isDiaryCodeReply(quoted.message) ? DIARY_CODE_QUOTED : quotedText(quoted.message)) };
      const member = group.members.get(from);
      return { self: false, line: groupQuoteLine(member ?? null, member ? quotedText(quoted.message) : '') };
    } catch { return { self: false, line: groupQuoteLine(null, '') }; }
  }
  /** A turn that ended without her reply: why (an error code, never any text), in the log and with each message's record. */
  failedBecause(items, error, what) {
    const code = [error?.code, error?.message].find(value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value)) ?? 'ERROR';
    for (const item of items) if (!['sent', 'sent_unobserved'].includes(item.status)) item.reason = code;
    this.save();
    this.log(`${what} ended: ${items[0]?.status ?? 'failed'} - ${code}`);
  }
  /** A message that could not be read at all is not taken: one line without its content, and the ceiling record. */
  unreadable(error) {
    reportCeiling(this.authority, this.log, 'qq.inbound_unreadable', {});
    this.log(`qq inbound unreadable: ${typeof error?.message === 'string' && /^[A-Z_]{1,64}$/.test(error.message) ? error.message : 'unknown'}`);
  }
  /** What a message left out (source.js `inboundCut`): counted in the ceiling record, with its numbers in the log. */
  inboundCeilings(message) {
    const cut = message.inboundCut ?? {};
    if (cut.text) reportCeiling(this.authority, this.log, 'qq.inbound_text', { chars: cut.text, max: MAX_TEXT_CHARS });
    if (cut.segments) reportCeiling(this.authority, this.log, 'qq.inbound_segments', { segments: cut.segments, max: MAX_SEGMENTS });
    if (cut.voices) reportCeiling(this.authority, this.log, 'qq.inbound_voice', { voices: cut.voices + 1, max: 1 });
  }
  /** A message in a group. Not an enabled group: dropped at once (nothing kept, nothing asked, nothing logged).
   * Otherwise it is a line of that group, kept in memory only, unless it calls her (group.js `addressed`): then, within
   * the limits, it joins the group's burst and is answered by one group turn (processGroup). Over a limit she is
   * silent and the message is just a line. */
  async receiveGroup(event, cfg, arrival, recovered = null) {
    const streamId = `qq:${this.selfId}:group:${typeof event.group_id === 'number' || typeof event.group_id === 'string' ? event.group_id : ''}`, group = this.groups.get(streamId);
    if (!group || event.anonymous) return;
    let message; try { message = messageFromOneBot(event, cfg); } catch (error) { return this.unreadable(error); }
    if (!message || message.observation.streamId !== streamId || !recovered && message.observation.at < this.connectedAt - 1000) return;
    const uid = String(event.user_id), { observation } = message, requestId = qqRequestId(observation), now = this.clock(), settings = this.groupSettings;
    if (!identifier(uid) || this.state.records[requestId] && !this.turns.resumes(requestId, this.state.records[requestId]) || group.seen.has(observation.eventId)) return;
    group.seen.add(observation.eventId); while (group.seen.size > 500) group.seen.delete(group.seen.values().next().value);
    if (!recovered) this.inboundCeilings(message);
    for (const line of [...atProbeLines(event), ...replyProbeLines(event)]) this.log(line);
    if (!this.senderProbed) { this.senderProbed = true; this.log(senderProbeLine(event)); }
    const quoted = message.replyTo ? await this.groupQuoteOf(group, message.replyTo) : null;
    const by = addressed(message, { callNames: this.callNames, isReplyToHer: quoted?.self === true });
    // The line as it will be shown: what the person typed on one line, a placeholder for each picture or voice clip
    // (none is fetched unless this message calls her), the quote line before it. Mentions are filled in by the turn.
    const marks = message.media.map(part => part.kind === 'audio' ? '[语音]' : '[图片]').join(''), typed = flat(message.authoredText), cut = by ? 2000 : settings.contextLineChars;
    const said = [...typed].length > cut ? [...typed].slice(0, cut - 1).join('') + '…' : typed;
    if ([...typed].length > cut) reportCeiling(this.authority, this.log, 'qq.group_line', { chars: [...typed].length, max: cut });
    const line = { eventId: observation.eventId, actorId: observation.actorId, uid, name: message.senderName, text: [quoted?.line, [said, marks].filter(Boolean).join(' ') || AT_FACT].filter(Boolean).join(' '), at: observation.at, arrival };
    if (!by) { group.buffer.push(line, now); return; }
    const silent = name => { this.log(`qq group limited: ${name}`); group.buffer.push(line, now); };
    // Asleep: silent, before any limit counts the call.
    if (await this.asleep()) return silent('asleep');
    if (!this.groupLimits.allow(`sender\0${streamId}\0${uid}`, settings.perSenderTurns, settings.perSenderWindowMs, now)) return silent('perSenderTurns');
    if (this.groupTurnsToday(streamId) >= settings.perGroupTurnsPerDay) return silent('perGroupTurnsPerDay');
    // The group's burst not yet taken by a turn takes this call too; otherwise it would be one more turn in the queue.
    if (!this.bursts.has(streamId) && (this.streams.get(streamId)?.queued ?? 0) >= settings.queuedTurns) { this.state.records[requestId] = { status: 'dropped:busy' }; this.save(); return silent('queuedTurns'); }
    const item = this.state.records[requestId] = { status: 'queued' }; this.save();
    // Kept until this call's turn has ended (as in a private conversation).
    this.turns.remember(requestId, event, recovered?.receivedAt ?? this.clock());
    try {
      try {
        const world = (await this.authority.health()).world; item.worldRevision = world.revision;
        if (world.paused) { item.status = 'paused'; this.save(); return; }
        const scope = await this.authority.context({ streamId, query: '', budgetChars: 1 });
        if (!Number.isSafeInteger(scope.memoryEpoch) || scope.memoryEpoch < 0 || typeof scope.entityId !== 'string') throw new Error('QQ_GROUP_SCOPE');
        item.memoryEpoch = scope.memoryEpoch; item.entityId = scope.entityId;
      } catch (error) {
        // Authority no longer has this group enabled (403): she is silent, and the list is read again.
        item.status = error?.status === 403 ? 'dropped:disabled' : 'failed'; this.save();
        if (error?.status === 403) void this.refreshGroups();
        return;
      }
      // A group is nobody's: its turn takes no person's lease.
      return await this.turns.gather(streamId, { cfg, message, requestId, item, userId: uid, arrival, receivedAt: this.clock(), by, line }, { max: settings.burstMaxMessages, run: entries => this.processGroup(group, entries), gate: job => this.groupGate(job), lease: false });
    } finally { this.turns.forget(requestId); }
  }
  /** Turns of one group counted for today (Beijing day), kept in the state file: a restart does not reset them. */
  groupTurnsToday(streamId) {
    const day = beijingDay(this.clock());
    if (this.state.groupTurns?.day !== day) this.state.groupTurns = { day, counts: {} };
    return this.state.groupTurns.counts[streamId] ?? 0;
  }
  /** Sends one message of a group reply. `replyTo`: the message it quotes (the first message of a reply quotes the call
   * it answers). A send that fails is never made again, with or without the quote: the platform's refusal does not
   * prove that nothing went out. Should two quoted messages in a row be refused (an implementation that does not take
   * a `reply` segment in a group message), later messages go without a quote; one that goes through resets the count. */
  async sendGroup({ scope, target, part, replyTo }) {
    const quote = replyTo && this.groupQuoteRefusals < 2 ? replyTo : null;
    try {
      let receipt;
      if (this.media) receipt = await this.media.send({ scope, target, part, ...(quote ? { replyTo: quote } : {}) });
      else {
        const body = replySegments(part.text, this.faces);
        const sent = await this.onebot.call(...sendCall(target, quote ? [{ type: 'reply', data: { id: quote } }, ...body] : body));
        const messageId = String(sent.message_id); if (!/^-?\d{1,20}$/.test(messageId)) throw new Error('INVALID_SEND_RECEIPT');
        receipt = { messageId, type: 'text', text: part.text };
      }
      if (quote) this.groupQuoteRefusals = 0;
      return receipt;
    } catch (error) {
      if (quote && error?.message === 'ONEBOT_REJECTED' && ++this.groupQuoteRefusals === 2) this.log('qq group send: two quoted messages in a row were refused; sending without quotes');
      throw error;
    }
  }
  /** One turn in a group: it answers the messages that called her (one or more, of one or several people; see
   * receiveGroup) and shows her, before them, the group's lines since she last spoke (group.js GroupBuffer). Every
   * line shown is first observed under its own account, after the bridge told Authority who is speaking; only then is
   * the executor asked, with `group: true`. Her reply goes to the group as at most `replyMaxMessages` messages, the
   * first quoting the last call; each has its own receipt, the first that fails or is unknown ends the turn, nothing
   * is sent twice, and only delivered messages are observed as hers. Whatever stops the turn (a limit, the daily cap,
   * a pause, the group switched off, a failure), she is silent: nothing is said about it in the group or to the owner. */
  async processGroup(group, entries) {
    const { streamId } = group, settings = this.groupSettings, target = { groupId: group.groupId }, stream = { streamId, text: '' };
    const turn = [];
    for (const entry of entries) {
      let current; try { current = this.groups.get(streamId) === group && await this.current(entry.cfg, stream, entry.item); } catch { entry.item.status = 'failed'; this.save(); continue; }
      if (current) turn.push(entry); else { entry.item.status = 'paused'; this.save(); }
    }
    if (!turn.length) return;
    const last = turn.at(-1), { cfg, item, requestId } = last, scope = { streamId, memoryEpoch: item.memoryEpoch };
    const end = status => { for (const entry of turn) entry.item.status = status; this.save(); };
    const actorOf = uid => `qq:${this.selfId}:user:${uid}`, who = uid => group.members.get(uid) ?? null;
    let sending = false, report = null, called = [];
    const meant = new Map();
    try {
      if (this.groupTurnsToday(streamId) >= settings.perGroupTurnsPerDay) { this.log('qq group limited: perGroupTurnsPerDay'); return end('limited'); }
      this.state.groupTurns.counts[streamId] = this.groupTurnsToday(streamId) + 1;
      end('processing');
      // The lines before the last call that are still kept, then the calls themselves, in the order they arrived.
      const rows = [...group.buffer.take(this.clock()).filter(line => line.arrival < last.arrival).map(line => ({ line })), ...turn.map(entry => ({ line: entry.line, entry }))].sort((a, b) => a.line.arrival - b.line.arrival);
      // Authority is told who speaks in this turn (so each line can be observed under its account) and answers with
      // their member labels.
      const names = new Map(rows.map(({ line }) => [line.uid, line.name || who(line.uid)?.name || '']));
      const labels = (await this.authority.syncGroupMembers({ streamId, complete: false, members: [...names].map(([uid, name]) => ({ actorId: actorOf(uid), ...(name ? { name } : {}) })) }))?.labels;
      for (const [uid, name] of names) { if (typeof labels?.[actorOf(uid)] !== 'string') throw new Error('QQ_GROUP_MEMBERS'); group.members.set(uid, { name, label: labels[actorOf(uid)] }); }
      for (const row of rows) {
        const { line, entry } = row;
        row.text = withMentions(line.text, who);
        // Recorded by an earlier turn that ended before she had it: shown again, not observed again.
        if (line.observationId) continue;
        const observed = await this.port.observe({ eventId: line.eventId, streamId, actorId: line.actorId, role: 'user', text: row.text, at: line.at, ...(entry?.message.observation.origin ? { origin: entry.message.observation.origin } : {}) });
        if (observed?.forgotten) { row.forgotten = true; if (entry) { entry.item.status = 'forgotten'; this.save(); turn.splice(turn.indexOf(entry), 1); } continue; }
        if (typeof observed?.observationId !== 'string' || !observed.observationId) throw new Error('QQ_OBSERVATION_UNAVAILABLE');
        line.observationId = observed.observationId;
      }
      const shown = rows.filter(row => !row.forgotten);
      called = shown.filter(row => row.entry);
      if (!called.length) return;
      // Only a message that called her has its pictures looked at and its voice transcribed, and only a call by
      // mention may ask for a voice reply (within the hourly limit).
      const extras = [], mediaRefs = []; let voiceRequested = false;
      const policy = '\n' + channel('qq').turnPolicy.voice;
      if (this.media) for (const { entry, line } of called) {
        const part = await this.media.prepare(entry.message, scope), base = entry.message.authoredText || entry.message.observation.text;
        let extra = part.executionText.startsWith(base) ? part.executionText.slice(base.length) : '';
        if (extra.endsWith(policy)) extra = extra.slice(0, -policy.length);
        if (extra.trim()) extras.push(`[${speaker(who(line.uid))} 那条消息的附件]${extra}`);
        extras.push(...inboundNotes(entry.message, `${speaker(who(line.uid))} 那条消息`));
        mediaRefs.push(...part.mediaRefs);
        if (part.voiceRequested && entry.by === 'at') voiceRequested = true;
      }
      if (voiceRequested && this.groupLimits.count(`voice\0${streamId}`, HOUR_MS, this.clock()) >= settings.voicePerHour) { voiceRequested = false; this.log('qq group limited: voicePerHour'); }
      const text = [groupHead(shown.some(row => !row.entry)), ...shown.map(row => groupLine({ ...who(row.line.uid), text: row.text, called: Boolean(row.entry) })), ...extras].join('\n') + (voiceRequested ? policy : '');
      if (text.length > 24000) throw Object.assign(new Error('QQ_MEDIA_CONTEXT_LIMIT'), { code: 'QQ_MEDIA_CONTEXT_LIMIT' });
      if (!await this.current(cfg, stream, item)) return end('paused');
      // Retrieval goes by the calls alone, not by the chatter before them. The executor takes 16 evidence refs: every
      // call, then the newest other lines.
      const cited = [...called, ...shown.filter(row => !row.entry).reverse()].slice(0, 16).sort((a, b) => a.line.arrival - b.line.arrival);
      const input = { text, queryText: called.map(row => row.text).join('\n').slice(-512), ...(mediaRefs.length ? { mediaRefs } : {}), evidence: cited.map(row => ({ ref: row.line.observationId, eventId: row.line.eventId, role: 'user' })), group: true };
      const reply = await executeConversation(this.executor, { scope, requestId, input, timeoutMs: mediaRefs.length ? 420000 : 120000 });
      // Her run is stored with these lines in it: they are not shown again.
      group.buffer.drop(shown.map(row => row.line));
      const taken = takeStickerMarker(reply), word = taken.word, said = this.sayable(taken.text), marks = markerParts(reply), chosen = marks.find(mark => mark.word)?.part;
      // The executor's output guard left nothing to say: nothing is sent.
      if (DECLINED.test(said)) { report = { parts: [] }; return end('declined'); }
      report = { requestId, parts: [{ kind: 'text', status: 'unsent' }, ...marks.map(mark => mark.part)] };
      meant.set(report.parts[0], said);
      if (!await this.current(cfg, stream, item)) return end('paused');
      const sourceEventId = last.message.observation.eventId;
      const planned = this.media ? await this.media.plan({ scope, requestId, sourceEventId, text: said, voiceRequested }) : [{ type: 'text', text: said }];
      // At most `replyMaxMessages` messages: what would be further messages stays in the last one, nothing is cut.
      const pieces = whole => { const all = splitReply(whole); return all.length > settings.replyMaxMessages ? [...all.slice(0, settings.replyMaxMessages - 1), all.slice(settings.replyMaxMessages - 1).join('\n')] : all; };
      const parts = planned.flatMap(part => part.type === 'text' && !voiceRequested ? pieces(part.text).map((piece, index) => ({ type: 'text', text: piece, ...(index ? { follows: true } : {}) })) : [part]).filter(part => part.type !== 'text' || part.text.trim());
      let asked = false;
      const sticker = word && this.media && !voiceRequested ? await this.media.pickSticker(scope, word, sourceEventId).then(found => { asked = true; return found; }).catch(() => null) : null;
      const records = new Map(parts.map(part => [part, deliveryPart(part)]));
      for (const [part, record] of records) meant.set(record, part.text ?? '');
      if (sticker) { parts.push(sticker); records.set(sticker, chosen); if (sticker.description) Object.assign(chosen, { description: sticker.description.slice(0, MAX_DELIVERY_DESCRIPTION_CHARS), ...(sticker.machine ? { machine: true } : {}) }); }
      else if (asked && chosen) chosen.reason = 'none';
      report.parts = [...parts.filter(part => part !== sticker).map(part => records.get(part)), ...marks.map(mark => mark.part)];
      if (!report.parts.length) report.parts = [{ kind: 'text', status: 'unsent' }];
      for (const [index, part] of parts.entries()) {
        if (part.follows) await this.sleep(segmentGap(part.text, this.pacing, this.random));
        else if (!index && part.type === 'text' && !voiceRequested) await this.sleep(firstDelay(part.text, turn.reduce((n, entry) => n + [...entry.message.authoredText].length, 0), this.clock() - Math.max(...turn.map(entry => entry.receivedAt ?? this.clock())), this.pacing, this.random));
        if (!await this.current(cfg, stream, item)) return end(item.receipts?.length ? 'partial' : 'paused');
        if (this.groupLimits.count(`sent\0${streamId}`, HOUR_MS, this.clock()) >= settings.perGroupMessagesPerHour) { this.log('qq group limited: perGroupMessagesPerHour'); return end(item.receipts?.length ? 'partial' : 'limited'); }
        sending = true; end('sending'); records.get(part).status = 'unknown';
        // Counted as it is handed over: a message whose receipt is lost may still have gone out.
        this.groupLimits.add(`sent\0${streamId}`, this.clock()); if (part.type === 'audio') this.groupLimits.add(`voice\0${streamId}`, this.clock());
        const receipt = await this.sendGroup({ scope, target, part, ...(index ? {} : { replyTo: last.message.messageId }) });
        records.get(part).status = 'sent';
        await this.delivered(stream, item, receipt, observedText(part.text ?? '', records.get(part))); sending = false;
      }
      end(parts.length ? item.unobserved ? 'sent_unobserved' : 'sent' : 'failed');
    } catch (error) {
      // The daily cap used up stops group turns: silence, and no notice to the owner from here.
      const restricted = ['BUDGET_EXHAUSTED', 'CONTENT_SPEND_RESTRICTED'].includes(error?.code) && !sending && !item.receipts?.length;
      end(restricted ? 'budget_restricted' : sending ? item.receipts?.length ? 'partial_unknown' : 'unknown' : item.receipts?.length ? 'partial' : 'failed');
      this.failedBecause(turn.map(entry => entry.item), error, 'qq group turn');
      // She never had these calls: they stay as lines of the group for a later turn (already recorded, not recorded again).
      if (!report) for (const row of called.length ? called : turn.map(entry => ({ line: entry.line }))) group.buffer.push(row.line, this.clock());
    } finally {
      if (report?.parts.length) { await this.tellDelivery(scope, report.requestId, report.parts); await this.undelivered(cfg, stream, item, report.requestId, report.parts, meant); }
    }
  }
  /** One round of forgetting: ask Authority for the cleanup jobs this bridge has not confirmed, forget, confirm. The
   * same timer as the initiated runs calls it, whether or not QQ is connected. */
  pollForget() { return this.cleanup.runOnce(); }
  /** One round of initiated runs: report what earlier ones came to, ask Authority for the next, run it. A timer
   * calls this; nothing happens unless QQ is connected, logged in as the configured bot and idle here. */
  async pollInitiations() {
    const cfg = this.settings;
    if (this.initiating || !cfg || !this.connected || this.selfId !== cfg.expectedSelfId) return;
    this.initiating = true;
    try {
      await this.reportInitiations();
      // `busy`: turns are queued or running here. Authority holds her private wake-up back meanwhile; nothing else changes.
      // `merge`: this bridge runs one turn for several things of one conversation (`jobRefs`, below).
      const { initiation } = await this.authority.initiationNext({ busy: this.turns.busy(), merge: true });
      if (initiation) { await this.initiate(cfg, initiation); await this.reportInitiations(); }
    } catch {} finally { this.initiating = false; }
  }
  /** Tells Authority how each initiated run ended, once. A run a restart cut off before sending is `failed`, one cut
   * off while sending is `unknown`: neither is ever run or sent again. */
  async reportInitiations() {
    for (const [key, item] of Object.entries(this.state.records)) {
      if (!key.startsWith(INITIATION_PREFIX) || item.reported || ['queued', 'processing', 'sending'].includes(item.status)) continue;
      try { await this.authority.initiationAck({ id: key.slice(INITIATION_PREFIX.length), outcome: item.status === 'interrupted' ? 'failed' : item.status }); }
      // Refused (already settled there): final. Anything else is tried again on the next round.
      catch (error) { if (error?.status !== 409 && error?.status !== 400) continue; }
      item.reported = true; this.save();
    }
  }
  /** A run she starts herself, as Authority handed it out. The person it goes to comes only from the conversation
   * Authority named: neither this bridge nor the model picks or changes the target. Whom that may be depends on the
   * kind. `proactive` without an event block (the operator's "try it on me") and `notice`: this bot's private
   * conversation with the owner, nobody else. `proactive` with Authority's event block (she named this person in her
   * wake-up and Authority accepted it) and `completion` (a background job ended): this bot's private conversation with
   * that person, who must be the owner or still a friend. Never a group. The same request a second time does nothing.
   * Merged (this bridge asks with `merge`): `jobRefs`, the finished jobs of that same conversation told in the same turn,
   * after her reach-out's event block or as one completion turn. Each result is read here in that conversation's scope. */
  async initiate(cfg, initiation) {
    const { id, kind, streamId, memoryEpoch, expiresAt, jobRef, jobRefs } = initiation ?? {};
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return;
    const requestId = INITIATION_PREFIX + id;
    if (this.state.records[requestId]) return;
    const item = this.state.records[requestId] = { status: 'queued' }; this.save();
    const end = status => { item.status = status; this.save(); };
    try {
      if (kind === 'wake') return await this.wake({ requestId, item, end, streamId, memoryEpoch, expiresAt, briefing: initiation.briefing, timeoutMs: initiation.timeoutMs, workspaceClear: initiation.workspaceClear === true });
      const target = typeof streamId === 'string' ? /^qq:([1-9]\d{0,19}):private:([1-9]\d{0,19})$/.exec(streamId) : null;
      if (kind === 'morning') return await this.morning({ cfg, initiation, requestId, item, end, target });
      // `followup`: her own next line in this person's lively private chat; checked and run like her reach-out.
      const completion = kind === 'completion', notice = kind === 'notice', reach = kind === 'proactive' && initiation.event !== undefined, followup = kind === 'followup';
      const noticed = notice ? noticeText(initiation.notice, initiation.fields) : null;
      if (notice ? noticed === null : !completion && !Object.hasOwn(INITIATION_EVENTS, kind)) return end('dropped:unsupported');
      if (reach && (typeof initiation.event !== 'string' || !initiation.event || initiation.event.length > 4000)) return end('dropped:target');
      if (!target || target[1] !== this.selfId || target[1] !== cfg.expectedSelfId || !Number.isSafeInteger(memoryEpoch) || memoryEpoch < 0) return end('dropped:target');
      if (completion && (typeof jobRef !== 'string' || !JOB_REF.test(jobRef) || !this.media)) return end('dropped:target');
      if (jobRefs !== undefined && (!(completion || reach) || !Array.isArray(jobRefs) || !jobRefs.length || jobRefs.length > MAX_MERGED_JOBS || jobRefs.some(ref => typeof ref !== 'string' || !JOB_REF.test(ref)) || new Set(jobRefs).size !== jobRefs.length || completion && jobRefs[0] !== jobRef || !this.media)) return end('dropped:target');
      if (target[2] !== cfg.allowedCallerUID && !((completion || reach || followup) && await this.isFriend(target[2]))) return end('dropped:target');
      if (!(this.clock() < expiresAt)) return end('dropped:expired');
      const world = (await this.authority.health()).world, scope = await this.authority.context({ streamId, query: '', budgetChars: 1 });
      if (world.paused) return end('dropped:paused');
      if (scope.memoryEpoch !== memoryEpoch || typeof scope.entityId !== 'string') return end('dropped:epoch');
      // The person spoke first: their message is ahead in this conversation's queue and gets an ordinary reply.
      // Checked right before queueing, so a message that arrives later waits behind this run instead.
      // Not a notice: a fixed text Authority has already counted as told. It goes behind them (a burst still gathering
      // is answered first) and is sent once.
      if (!notice && (this.streams.get(streamId)?.queued || this.bursts.has(streamId))) return end('dropped:person_spoke');
      Object.assign(item, { memoryEpoch, entityId: scope.entityId, worldRevision: world.revision }); this.save();
      // A notice is a fixed text and is never dropped for a turn of the owner on another channel: it waits for the
      // owner's turn lease like any turn (waiting holds no slot), at most one lease time, then is sent anyway.
      if (notice) await this.bursts.get(streamId)?.done.catch(() => {});
      if (notice) return await this.turns.enqueue(streamId, () => this.notify({ item, end, streamId, userId: target[2], text: noticed }), undefined, { requestId });
      // The same with a turn of this person on another channel: the person's turn lease (one ask, no wait).
      const lease = await this.turns.tryLease(streamId, requestId);
      if (!lease) return end('dropped:person_spoke');
      await this.turns.enqueue(streamId, () => this.initiated({ cfg, kind, requestId, item, streamId, userId: target[2], ...(completion ? { jobRef } : {}), ...(jobRefs ? { jobRefs } : {}), ...(reach ? { event: initiation.event, light: initiation.light === true } : {}), ...(followup ? { light: true, followup: true } : {}) }), undefined, lease);
    } catch { if (['queued', 'processing'].includes(item.status)) end('failed'); }
  }
  /** Her morning turn in one private conversation, as Authority handed it out (`morning`): the person's messages of her
   * night (kept by Authority as they came, already observed: nothing is observed again) as the turn's text, each one
   * evidence. She may answer them or say nothing. The person must be the owner or still a friend. A turn of the person
   * already queued here, or on another channel, goes first: this one waits for the person's turn lease (waiting holds
   * no slot) and is never dropped for it. Sent and reported like a run she starts herself; nothing is sent twice. */
  async morning({ cfg, initiation, requestId, item, end, target }) {
    const { streamId, memoryEpoch, expiresAt } = initiation;
    const morning = morningInput(initiation);
    if (!morning || !target || target[1] !== this.selfId || target[1] !== cfg.expectedSelfId || !Number.isSafeInteger(memoryEpoch) || memoryEpoch < 0) return end('dropped:target');
    if (target[2] !== cfg.allowedCallerUID && !await this.isFriend(target[2])) return end('dropped:target');
    if (!(this.clock() < expiresAt)) return end('dropped:expired');
    const world = (await this.authority.health()).world, scope = await this.authority.context({ streamId, query: '', budgetChars: 1 });
    if (world.paused) return end('dropped:paused');
    if (scope.memoryEpoch !== memoryEpoch || typeof scope.entityId !== 'string') return end('dropped:epoch');
    Object.assign(item, { memoryEpoch, entityId: scope.entityId, worldRevision: world.revision }); this.save();
    await this.turns.enqueue(streamId, () => this.initiated({ cfg, kind: 'morning', requestId, item, streamId, userId: target[2], morning }), undefined, { requestId });
  }
  /** A fixed notice to the owner (NOTICES), as Authority asked for it: no model is asked, the text is this file's.
   * It is not her speech, so it is not observed and no conversation replays it. Sent once: without a platform receipt
   * it is `unknown` and never sent again. */
  async notify({ item, end, streamId, userId, text }) {
    let sending = false;
    try {
      item.status = 'sending'; this.save(); sending = true;
      if (this.media) await this.media.send({ scope: { streamId, memoryEpoch: item.memoryEpoch }, userId, part: { type: 'text', text } });
      else {
        const sent = await this.onebot.call('send_private_msg', { user_id: userId, message: [{ type: 'text', data: { text } }], auto_escape: true });
        if (!/^-?\d{1,20}$/.test(String(sent.message_id))) throw new Error('INVALID_SEND_RECEIPT');
      }
      end('sent');
    } catch { end(sending ? 'unknown' : 'failed'); }
  }
  /** Her private wake-up, as Authority handed it out: one run in her own conversation with Authority's briefing as its
   * text. It is only run: whatever she replies, nothing is sent, nothing is observed and no delivery is reported.
   * What she writes down goes from the executor straight to Authority. Reported once as `done`, or why it did not run. */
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
  /** The initiated run itself, in its conversation's queue: a turn with no message of the person. Her reply is split
   * and sent like any reply, each message with its own receipt; the first that fails or is unknown ends it, and
   * nothing is sent twice. Only delivered messages are observed as hers. */
  async initiated({ cfg, kind, requestId, item, streamId, userId, jobRef, jobRefs, event: given, light = false, poke = false, followup = false, morning = null }) {
    const scope = { streamId, memoryEpoch: item.memoryEpoch }, stream = { streamId, text: '' };
    const end = status => { item.status = status; this.save(); };
    let sending = false, report = null;
    const meant = new Map();
    try {
      if (!await this.current(cfg, stream, item)) return end('dropped:stale');
      item.status = 'processing'; this.save();
      // A finished job's result is read from the content service inside this conversation's own scope; Authority never
      // carries the text, and a job of another conversation cannot be read here.
      const told = async ref => completionEvent(await this.media.call(scope, 'jobResult', { ref }));
      // Merged: her reach-out's event block (when there is one), then each job's, one after the other.
      const event = morning ? null : jobRefs ? [...(given ? [given] : []), ...await Promise.all(jobRefs.map(told))].join('\n\n')
        : given ?? (jobRef ? await told(jobRef) : INITIATION_EVENTS[kind]);
      // A sticker marker is taken out and dropped: a run she starts herself sends no sticker yet. Nor does her morning turn.
      await this.turns.renew(streamId);
      const input = morning ? { ...morning, morning: true } : { text: event, initiated: true, ...(light ? { light: true } : {}), ...(poke ? { poke: true } : {}), ...(followup ? { followup: true } : {}) };
      const reply = await executeConversation(this.executor, { scope, requestId, input }), text = this.sayable(takeStickerMarker(reply).text);
      if (DECLINED.test(text)) return end('declined');
      const pieces = splitReply(text).filter(piece => piece.trim());
      // What becomes of each message, and of the dropped markers, is reported when the run ends (finally).
      report = [...pieces.map(piece => deliveryPart({ type: 'text', text: piece })), ...markerParts(reply).map(mark => mark.part)];
      pieces.forEach((piece, index) => meant.set(report[index], piece));
      if (!report.length) report = [{ kind: 'text', status: 'unsent' }];
      // A turn she decided to start herself never sends more than this many messages. More: none of them goes out and
      // Authority is told (it keeps the outcome; nothing else stops and the owner is not told).
      if ((kind === 'proactive' || kind === 'followup') && pieces.length > MAX_INITIATED_MESSAGES) { for (const part of report) part.status = 'unsent'; return end('dropped:fuse_messages'); }
      for (const [index, piece] of pieces.entries()) {
        if (index) await this.sleep(segmentGap(piece, this.pacing, this.random));
        if (!await this.current(cfg, stream, item)) return end(item.receipts?.length ? 'partial' : 'dropped:stale');
        await this.turns.renew(streamId);
        sending = true; item.status = 'sending'; this.save(); report[index].status = 'unknown';
        let receipt;
        if (this.media) receipt = await this.media.send({ scope, userId, part: { type: 'text', text: piece } });
        else {
          const sent = await this.onebot.call('send_private_msg', { user_id: userId, message: replySegments(piece, this.faces), auto_escape: true });
          const messageId = String(sent.message_id); if (!/^-?\d{1,20}$/.test(messageId)) throw new Error('INVALID_SEND_RECEIPT');
          receipt = { messageId, type: 'text', text: piece };
        }
        report[index].status = 'sent';
        await this.delivered(stream, item, receipt, observedText(piece, report[index])); sending = false;
      }
      // Nothing was left to say (only pieces that are never sent): nothing went out.
      end(pieces.length ? 'sent' : 'failed');
    } catch (error) {
      // The daily cap used up: recorded, no notice to the owner from here, nothing retried.
      end(sending ? 'unknown' : item.receipts?.length ? 'partial' : error?.code === 'BUDGET_EXHAUSTED' ? 'deferred:budget' : error?.code === 'WORLD_PAUSED' ? 'dropped:paused' : 'failed');
    } finally {
      if (report) { await this.tellDelivery(scope, requestId, report); await this.undelivered(cfg, stream, item, requestId, report, meant); }
    }
  }
  /** As an ordinary turn begins: a finished background job of this conversation the person was not told about yet.
   * Authority hands it out for this turn (so she starts no turn about it); its result becomes an event block after
   * the person's message. Whatever goes wrong here, the turn itself goes on without it. */
  async carry(scope) {
    if (!this.media || typeof this.authority.initiationCarry !== 'function') return null;
    try {
      // `night`: her morning request of this conversation, if it has not gone out yet, rides on this turn instead.
      const { initiation } = await this.authority.initiationCarry({ streamId: scope.streamId, night: true });
      const key = typeof initiation?.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(initiation.id) ? INITIATION_PREFIX + initiation.id : null;
      if (!key || this.state.records[key]) return null;
      const item = this.state.records[key] = { status: 'processing' }; this.carrying = true; this.save();
      try {
        if (initiation.kind === 'morning') {
          const morning = initiation.carried === true && initiation.streamId === scope.streamId && initiation.memoryEpoch === scope.memoryEpoch ? morningInput(initiation) : null;
          if (!morning) { item.status = 'dropped:target'; this.save(); return null; }
          return { item, morning };
        }
        if (initiation.kind !== 'completion' || initiation.streamId !== scope.streamId || initiation.memoryEpoch !== scope.memoryEpoch || typeof initiation.jobRef !== 'string' || !JOB_REF.test(initiation.jobRef)) { item.status = 'dropped:target'; this.save(); return null; }
        return { item, event: completionEvent(await this.media.call(scope, 'jobResult', { ref: initiation.jobRef })) };
      } catch { item.status = 'failed'; this.save(); return null; }
    } catch { return null; }
  }
  /** A turn of pokes alone (one, unless pacing.pokeCooldownMs is short): a turn with no message of the person, run like
   * one she starts herself, so she may say nothing (DECLINE_MARK) and nothing is sent. Nothing of the person is
   * observed; only her delivered messages are. Its model work is counted like a run she starts herself (proactive). */
  async poked(turn) {
    const last = turn.at(-1), { streamId } = last.message.observation;
    // `light`: a poke is a light turn; it thinks only when everyday chat does. `poke`: it answers the person, so it is
    // metered and stopped like ordinary chat, not like what she starts herself (both the executor's to apply).
    await this.initiated({ cfg: last.cfg, requestId: last.requestId, item: last.item, streamId, userId: last.userId, event: POKE_EVENT, light: true, poke: true });
    for (const entry of turn) entry.item.status = last.item.status;
    this.save();
  }
  noteSticker(streamId, sent) {
    const recent = [...(this.recentStickers.get(streamId) ?? []), sent].slice(-RECENT_REPLIES);
    this.recentStickers.delete(streamId); this.recentStickers.set(streamId, recent);
    // Bounded: the conversations heard from longest ago are forgotten first.
    while (this.recentStickers.size > 200) this.recentStickers.delete(this.recentStickers.keys().next().value);
  }
  /** The line added after a message of the turn when the owner says 收下这个 in the owner's own conversation: whether
   * the picture went into her library; for 收下这些, the pictures of the last KEEP_WINDOW_MS (this message's too, the
   * latest MAX_KEEP_PER_REQUEST, oldest first), each kept like one, and how many were kept, already there or failed.
   * Anyone else saying it changes nothing. (How often she sent a sticker lately is added once per turn, in process.) */
  async stickerFacts({ cfg, message, scope, userId, prepared }) {
    const streamId = message.observation.streamId, picture = prepared.mediaRefs.find(ref => ref.kind === 'image');
    const pictures = prepared.mediaRefs.filter(ref => ref.kind === 'image').map(ref => ({ ref: ref.id, at: this.clock() }));
    const lately = [...(this.recentPictures.get(streamId) ?? []).filter(item => this.clock() - item.at <= KEEP_WINDOW_MS), ...pictures];
    let kept = '';
    if (userId === cfg.allowedCallerUID && asksToKeepMany(message.authoredText)) {
      const refs = [...new Set(lately.map(item => item.ref))], chosen = refs.slice(-MAX_KEEP_PER_REQUEST), names = [];
      let already = 0, failed = 0;
      for (const ref of chosen) {
        try { const result = await this.media.keepSticker(scope, ref); if (result.already) already++; else names.push(result.name); }
        catch { failed++; }
      }
      kept = !chosen.length ? '\n[渠道事实：主人让你收下最近的几张图，但最近没有收到图，表情库没有变化。]'
        : `\n[渠道事实：主人让你收下最近的 ${chosen.length} 张图：收进表情库 ${names.length} 张${names.length ? `（名字：${names.join('、')}）` : ''}，本来就在库里 ${already} 张，没能收进 ${failed} 张${refs.length > chosen.length ? `；一次最多收 ${MAX_KEEP_PER_REQUEST} 张，更早的 ${refs.length - chosen.length} 张没有收` : ''}。]`;
    } else if (userId === cfg.allowedCallerUID && asksToKeep(message.authoredText)) {
      const last = this.lastPicture.get(streamId), ref = picture?.id ?? (last && this.clock() - last.at <= KEEP_WINDOW_MS ? last.ref : null);
      if (!ref) kept = '\n[渠道事实：主人让你收下一张图，但最近没有收到图，表情库没有变化。]';
      else {
        try { const result = await this.media.keepSticker(scope, ref); kept = `\n[渠道事实：${result.already ? '这张图本来就在你的表情库里' : '已把主人发的那张图收进你的表情库'}（名字：${result.name}）。]`; }
        catch { kept = '\n[渠道事实：这张图没能收进你的表情库。]'; }
      }
    }
    if (pictures.length) { this.recentPictures.delete(streamId); this.recentPictures.set(streamId, lately.slice(-MAX_KEEP_PER_REQUEST * 2)); while (this.recentPictures.size > 200) this.recentPictures.delete(this.recentPictures.keys().next().value); }
    if (picture) { this.lastPicture.delete(streamId); this.lastPicture.set(streamId, { ref: picture.id, at: this.clock() }); while (this.lastPicture.size > 200) this.lastPicture.delete(this.lastPicture.keys().next().value); }
    return kept;
  }
  /** One turn answering a burst of the person's messages (one or more, in the order they arrived; see gather). Each
   * message is still observed on its own, under its own record; the turn's input carries them in order, one evidence
   * ref each. The reply belongs to the last message (its request id and source event); its receipts are kept on that
   * message's record, and every message of the turn ends with the same status. A message that quotes another has
   * the quote line before its own text. A poke among the messages is a channel-fact line where it stands: it is not
   * observed and is no evidence. Pokes alone make a turn with no message of the person (see poked). */
  async process(entries) {
    const turn = [];
    for (const entry of entries) {
      let current; try { current = await this.current(entry.cfg, entry.message.observation, entry.item); } catch { entry.item.status = 'failed'; this.save(); continue; }
      if (current) turn.push(entry); else { entry.item.status = 'paused'; this.save(); }
    }
    if (!turn.length) return;
    if (turn.every(entry => entry.message.poke)) return this.poked(turn);
    const { cfg, userId = cfg.allowedCallerUID } = turn.at(-1), said = () => turn.findLast(entry => !entry.message.poke);
    let { observation } = said().message, { item } = said();
    const scope = { streamId: observation.streamId, memoryEpoch: item.memoryEpoch };
    const end = status => { for (const entry of turn) entry.item.status = status; this.save(); };
    let sending = false, prepared, carry = null, report = null, stopped = false;
    const meant = new Map();
    try {
      end('processing');
      // Observed one by one, in order. A forgotten one leaves the turn as a tombstone; the rest are still answered.
      for (const entry of [...turn]) {
        if (entry.message.poke) continue;
        const observed = await this.port.observe(entry.message.observation);
        if (observed?.forgotten) { entry.item.status = 'forgotten'; this.save(); turn.splice(turn.indexOf(entry), 1); continue; }
        if (typeof observed?.observationId !== 'string' || !observed.observationId) throw new Error('QQ_OBSERVATION_UNAVAILABLE');
        entry.observationId = observed.observationId;
      }
      // Only pokes left: they go with the turn's status, unanswered.
      if (!said()) { for (const entry of turn) { entry.item.status = 'dropped:forgotten'; } this.save(); return; }
      ({ observation } = said().message); ({ item } = said());
      if (turn.some(entry => entry.message.media.length) && !this.media) throw new Error('QQ_MEDIA_UNAVAILABLE');
      const each = [];
      for (const { message } of turn) {
        if (message.poke) { each.push({ executionText: POKE_FACT, queryText: '', mediaRefs: [], voiceRequested: false }); continue; }
        const part = this.media ? await this.media.prepare(message, scope) : { executionText: message.observation.text, queryText: message.observation.text.slice(0, 512), mediaRefs: [], voiceRequested: false };
        // What was left out of the message (too long, too many parts, more than one voice clip): she is told.
        for (const note of inboundNotes(message)) part.executionText += '\n' + note;
        if (message.quote) part.executionText = message.quote + '\n' + part.executionText;
        each.push(part);
      }
      if (!await this.current(cfg, observation, item)) { end('paused'); return; }
      // A message's channel fact (收下这个) right after it; how often she sent a sticker lately once, at the end.
      if (this.media) for (const [index, part] of each.entries()) part.executionText += await this.stickerFacts({ cfg, message: turn[index].message, scope, userId, prepared: part });
      const voice = each.find(part => part.voiceRequested);
      prepared = { executionText: each.map(part => part.executionText).join('\n'), queryText: each.map(part => part.queryText).filter(Boolean).join('\n').slice(-512), mediaRefs: each.flatMap(part => part.mediaRefs), voiceRequested: Boolean(voice), voiceProfile: voice?.voiceProfile };
      if (this.media && !prepared.voiceRequested) prepared.executionText += frequencyLine(this.recentStickers.get(observation.streamId));
      if (prepared.executionText.length > 24000) throw Object.assign(new Error('QQ_MEDIA_CONTEXT_LIMIT'), { code: 'QQ_MEDIA_CONTEXT_LIMIT' });
      // The executor derives its session from this scope. Only the original
      // observations are memory evidence; ASR/OCR/vision stay execution context.
      // A turn taken up again after a restart takes no finished job along: if the executor had already run it, its
      // stored reply is replayed and a result handed out now would be counted as told without reaching her.
      carry = turn.some(entry => entry.recovered) ? null : await this.carry(scope);
      const evidence = turn.filter(entry => !entry.message.poke).map(entry => ({ ref: entry.observationId, eventId: entry.message.observation.eventId, role: entry.message.observation.role }));
      // Her morning riding on this turn: the night's messages (and how many earlier ones) before the person's new ones.
      // Too long together: this turn goes without them (reported failed; they are not shown as read).
      let night = carry?.morning ?? null;
      if (night && night.text.length + 1 + prepared.executionText.length > 24000) { carry.item.status = 'failed'; this.save(); night = null; carry = null; }
      const input = night ? { text: night.text + '\n' + prepared.executionText, queryText: prepared.queryText, mediaRefs: prepared.mediaRefs, evidence: [...night.evidence, ...evidence], morning: true }
        : { text: prepared.executionText, queryText: prepared.queryText, mediaRefs: prepared.mediaRefs, evidence, ...(carry ? { event: carry.event } : {}) };
      const requestId = said().requestId;
      // `[表情:词]` never reaches the chat: taken out here, its word picks a sticker below.
      await this.turns.renew(scope.streamId);
      const reply = await executeConversation(this.executor, { scope, requestId, input, timeoutMs: this.media && (prepared.mediaRefs.length || /音频|语音|转写|识别|qwen/i.test(prepared.queryText)) ? 420000 : 120000 });
      const taken = takeStickerMarker(reply), word = taken.word, text = this.sayable(taken.text), marks = markerParts(reply), chosen = marks.find(mark => mark.word)?.part;
      // The night's messages were in a stored turn: she has read them, whether or not she answers.
      if (night) { carry.item.status = 'carried'; this.save(); }
      // The executor's output guard left nothing to say (or she said nothing): nothing is sent.
      if (DECLINED.test(text)) { end('declined'); return; }
      // The executor has stored her reply: what becomes of it is reported when the turn ends (finally), wherever it ends.
      report = { requestId, parts: [{ kind: 'text', status: 'unsent' }, ...marks.map(mark => mark.part)] };
      meant.set(report.parts[0], text);
      // She has the result now, in a stored turn: it counts as told, whatever becomes of sending the reply.
      if (carry) { carry.item.status = 'carried'; this.save(); }
      if (!await this.current(cfg, observation, item)) { end('paused'); return; }
      const planned = this.media ? await this.media.plan({ scope, requestId, sourceEventId: observation.eventId, text, voiceRequested: prepared.voiceRequested, voiceProfile: prepared.voiceProfile }) : [{ type: 'text', text }];
      // A long text reply goes out as a few short messages. Each is its own send with its own receipt, so the
      // loop below stops at the first one that fails or is unknown, and only delivered ones are observed.
      // A voice reply (and its text fallback) is never split and goes without the pauses.
      const parts = planned.flatMap(part => part.type === 'text' && !prepared.voiceRequested ? splitReply(part.text).map((piece, index) => ({ type: 'text', text: piece, ...(index ? { follows: true } : {}) })) : [part]).filter(part => part.type !== 'text' || part.text.trim());
      // A library sticker close to her word goes last, as a message of its own with its own receipt. Not with a voice
      // reply. Not found, or the content service failing: no sticker, the text goes as it is.
      let asked = false;
      const sticker = word && this.media && !prepared.voiceRequested ? await this.media.pickSticker(scope, word, observation.eventId).then(found => { asked = true; return found; }).catch(() => null) : null;
      const records = new Map(parts.map(part => [part, deliveryPart(part)]));
      for (const [part, record] of records) meant.set(record, part.text ?? '');
      if (sticker) { parts.push(sticker); records.set(sticker, chosen); if (sticker.description) Object.assign(chosen, { description: sticker.description.slice(0, MAX_DELIVERY_DESCRIPTION_CHARS), ...(sticker.machine ? { machine: true } : {}) }); }
      else if (asked && chosen) chosen.reason = 'none';
      report.parts = [...parts.filter(part => part !== sticker).map(part => records.get(part)), ...marks.map(mark => mark.part)];
      // Nothing left to send at all: her words did not go out.
      if (!report.parts.length) report.parts = [{ kind: 'text', status: 'unsent' }];
      if (this.media && !prepared.voiceRequested) this.noteSticker(observation.streamId, Boolean(sticker));
      // Before each message: the person must not have said more meanwhile (a message no turn has taken yet; a poke is
      // not words). If they have, this one and the rest are not sent (`dropped:newer` / `partial:newer`, her words
      // unsent with reason `newer`) and the next turn answers; after NEWER_RETRIES such turns in a row the reply goes
      // all the same (ceiling `qq.newer_retries`).
      const check = this.turns.newerCount(scope.streamId) < NEWER_RETRIES;
      let capped = false;
      for (const [index, part] of parts.entries()) {
        // Before a text reply, what is left of reading the person's messages and typing it (since the last of them
        // arrived); before each following message, the time typing it takes.
        if (part.follows) await this.sleep(segmentGap(part.text, this.pacing, this.random));
        else if (!index && part.type === 'text' && !prepared.voiceRequested) await this.sleep(firstDelay(part.text, turn.reduce((n, entry) => n + [...entry.message.authoredText].length, 0), this.clock() - Math.max(...turn.map(entry => entry.receivedAt ?? this.clock())), this.pacing, this.random));
        if (!await this.current(cfg, observation, item)) { end(item.receipts?.length ? 'partial' : 'paused'); return; }
        if (this.turns.newerWaiting(scope.streamId)) {
          if (check) {
            for (const record of parts.slice(index).map(rest => records.get(rest))) if (['text', 'voice'].includes(record?.kind) && record.status !== 'sent') Object.assign(record, { status: 'unsent', reason: 'newer' });
            stopped = true; this.log('qq send: the person said more first; held for the next turn');
            end(item.receipts?.length ? 'partial:newer' : 'dropped:newer'); return;
          }
          if (!capped) { capped = true; reportCeiling(this.authority, this.log, 'qq.newer_retries', { retries: this.turns.newerCount(scope.streamId), max: NEWER_RETRIES }); }
        }
        await this.turns.renew(scope.streamId);
        sending = true; end('sending'); records.get(part).status = 'unknown';
        let receipt;
        if (this.media) receipt = await this.media.send({ scope, userId, part });
        else {
          const sent = await this.onebot.call('send_private_msg', { user_id: userId, message: replySegments(part.text, this.faces), auto_escape: true });
          const messageId = String(sent.message_id); if (!/^-?\d{1,20}$/.test(messageId)) throw new Error('INVALID_SEND_RECEIPT');
          receipt = { messageId, type: 'text', text: part.text };
        }
        records.get(part).status = 'sent';
        await this.delivered(observation, item, receipt, observedText(part.text ?? '', records.get(part))); sending = false;
      }
      end(item.unobserved ? 'sent_unobserved' : 'sent');
    } catch (error) {
      if (error?.code === 'BUDGET_EXHAUSTED' && !sending && !item.receipts?.length) { await this.budgetExhausted(cfg, item, observation.streamId); end(item.status); return; }
      // The daily cap stopped vision/web: silence, like chat itself, not an apology per image.
      const restricted = error?.code === 'CONTENT_SPEND_RESTRICTED' && !sending && !item.receipts?.length;
      end(restricted ? 'budget_restricted' : sending ? item.receipts?.length ? 'partial_unknown' : 'unknown' : item.receipts?.length ? 'partial' : 'failed');
      this.failedBecause(turn.map(entry => entry.item), error, 'qq turn');
      // A failed perception must not be replaced by a hallucinated description.
      if (!restricted && !sending && !prepared && turn.some(entry => entry.message.media.length) && await this.current(cfg, observation, item).catch(() => false)) {
        const text = '这条附件暂时没有处理完成，我没有识别其内容。可以重试或改用文字。';
        try {
          const sent = await this.onebot.call('send_private_msg', { user_id: userId, message: [{ type: 'text', data: { text } }], auto_escape: true });
          const messageId = String(sent.message_id); if (!/^-?\d{1,20}$/.test(messageId)) throw new Error();
          await this.delivered(observation, item, { messageId, type: 'text', text }); end('failed_notified');
        } catch { end('unknown'); }
      }
    } finally {
      // Turns stopped for newer messages are counted per conversation (NEWER_RETRIES); any other end starts over.
      this.turns.newerEnded(scope.streamId, stopped);
      if (report?.parts.length) { await this.tellDelivery(scope, report.requestId, report.parts); await this.undelivered(cfg, observation, item, report.requestId, report.parts, meant); }
      // The turn ended before she had the carried result: reported as failed, so it rides on a later message.
      if (carry?.item.status === 'processing') { carry.item.status = 'failed'; this.save(); }
      // What became of a hand-out for this turn is reported now rather than on the next poll (an open one holds others back).
      if (this.carrying) { this.carrying = false; await this.reportInitiations().catch(() => {}); }
    }
  }
}
