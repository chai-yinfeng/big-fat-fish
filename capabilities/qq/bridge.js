// The QQ bridge: capabilities/channels/bridge.js (what every chat channel does) and what only QQ has. OneBot events and calls,
// the bot's identity and friend list, voice and pictures (media.js), stickers, small faces, quotes, pokes, the diary passcode,
// group member lists. QQ answers every send with a message id: a send without one, refused ones included, is `unknown`.
import { messageFromOneBot, inboundNotes, MAX_SEGMENTS, MAX_TEXT_CHARS, imageProbeLines, replyProbeLines, atProbeLines, senderProbeLine, cardName, quotedText, quoteLine, pokeFromOneBot, pokeProbeLine } from './source.js';
import { GROUP, withMentions, groupQuoteLine } from './group.js';
import { sendCall } from './media.js';
import { qqRequestId } from './worker-route.js';
import { replySegments } from './faces.js';
import { asksToKeep, asksToKeepMany, frequencyLine, RECENT_REPLIES, KEEP_WINDOW_MS, MAX_KEEP_PER_REQUEST } from './stickers.js';
import { typedLength, MAX_DELIVERY_DESCRIPTION_CHARS } from '../conversation/executor.js';
import { channel } from '../channels/index.js';
import { ChannelBridge, markerOf, textPart } from '../channels/bridge.js';
import { MEDIA_TIMEOUT_MS } from '../channels/completion.js';
import { addressed, speaker } from '../channels/group.js';
import { firstHeard, lineWords, takeLine } from '../channels/groups.js';
import { initiated } from '../channels/initiations.js';
import { stickerMarkers } from '../channels/markers.js';
import { BURST_MAX_MEDIA, BURST_MAX_CHARS } from '../channels/pacing.js';

const identifier = value => typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value);
export const FRIEND_REFRESH_MS = 10 * 60 * 1000;
/** A poke (QQ 戳一戳) at her with nothing said after it: what she is told in place of a message, in a turn of the same
 * kind as a run she starts herself (she may say nothing). A poke among the person's messages is this line instead. */
const POKE_EVENT = '对方在 QQ 上戳了你一下（拍一拍），没有说话。';
const POKE_FACT = '[渠道事实：对方在 QQ 上戳了你一下（拍一拍）。]';
/** A group message that only mentions her: what its line says in place of words. */
const AT_FACT = '[渠道事实：对方在群里 @ 了你，没有说别的。]';
const HOUR_MS = 3600000;
/** Her latest delivered messages kept in memory (a restart forgets them), so that a quote of one needs no platform call. */
const SENT_TEXTS = 500;
/** The delivery part of one message to send (channels/bridge.js `newReport`). */
const deliveryPart = part => part.type === 'text' ? { ...textPart(part.text), ...(part.voiceFallback ? { fallback: 'voice' } : {}) }
  : { kind: part.type === 'audio' ? 'voice' : part.type === 'image' && !part.sticker ? 'image' : 'sticker', status: 'unsent' };
/** Keeps a map to its latest `max` keys. */
const latest = (map, key, value, max = 200) => { map.delete(key); map.set(key, value); while (map.size > max) map.delete(map.keys().next().value); };
/** The platform's id of a message it took; without one there is no receipt. */
function receiptOf(sent) {
  const messageId = String(sent.message_id);
  if (!/^-?\d{1,20}$/.test(messageId)) throw new Error('INVALID_SEND_RECEIPT');
  return messageId;
}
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
export class QQBridge extends ChannelBridge {
  /** options: channels/bridge.js, and onebot (onebot-client.js), media (media.js; without it only text is read and sent), faces:
   * send her `[名字]` as small faces (only where the bridge sends without the content service); by default what QQ's
   * channel declaration says (`expression.faces`). */
  constructor({ onebot, media, faces = channel('qq').expression.faces, group = GROUP, ...options }) {
    super('qq', { ...options, group }, {
      limits: { media: BURST_MAX_MEDIA, chars: BURST_MAX_CHARS }, measure: entry => ({ media: entry.message.media.length, chars: entry.message.authoredText.length }),
      rules: { mergesJobs: true, emptyReply: 'sent', reportsEmptyTimed: false, spendCodes: ['CONTENT_SPEND_RESTRICTED'], groupSpendCodes: ['BUDGET_EXHAUSTED', 'CONTENT_SPEND_RESTRICTED'], logsBudget: false, forgottenCallStays: false, settledAsFailed: ['interrupted'] },
    });
    Object.assign(this, { onebot, media, faces });
    this.selfId = null; this.connectedAt = 0; this.connectionEpoch = 0; this.identityProbe = null;
    // Friends may chat privately; the list is refreshed periodically and on friend_add.
    this.friends = null; this.friendsAt = 0; this.friendProbe = null;
    // Per person, the last private event in the order of arrival not yet handed on (`intake`).
    this.intakes = new Map();
    // All below in memory only (a restart forgets it). Per conversation: whether each of her latest replies carried a sticker
    // (for the frequency line), the last picture received (what "收下这个" refers to), the pictures received lately, in order
    // ("收下这些"), and when a poke was last taken (pacing.pokeCooldownMs).
    this.recentStickers = new Map(); this.lastPicture = new Map(); this.recentPictures = new Map(); this.lastPoke = new Map();
    // By platform message id, of her latest delivered messages: the text (what a quote of one says) and the conversation (a
    // quote of one in a group is only read in that same group).
    this.sentTexts = new Map(); this.sentStreams = new Map(); this.groupQuoteRefusals = 0;
  }
  // ---- Connection and settings. ----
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
  peopleStatus() { return { friends: this.friends ? this.friends.size : null, friendsRefreshedAt: this.friendsAt || null, ...super.peopleStatus() }; }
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
  /** QQ is there, logged in as the configured bot. */
  online(cfg) { return Boolean(cfg) && this.connected && this.selfId === cfg.expectedSelfId; }
  sameAccount(cfg) { return this.online(cfg) && this.settings?.expectedSelfId === cfg.expectedSelfId && this.settings?.allowedCallerUID === cfg.allowedCallerUID; }
  ownerOf(cfg) { return cfg.allowedCallerUID; }
  /** The person of a private conversation of this bot. */
  addressOf(streamId, cfg) {
    const target = /^qq:([1-9]\d{0,19}):private:([1-9]\d{0,19})$/.exec(streamId);
    return target && target[1] === this.selfId && target[1] === cfg.expectedSelfId ? target[2] : null;
  }
  /** She writes first only to the owner and to who is still a friend. */
  reaches(uid) { return this.isFriend(uid); }
  currentQuery(observation) { return observation.text.slice(0, 512); }
  queryOf(message) { return message.observation.text; }
  requestIdOf(observation) { return qqRequestId(observation); }
  readChars(message) { return [...message.authoredText].length; }
  get hasContent() { return Boolean(this.media); }
  callContent(scope, action, fields) { return this.media.call(scope, action, fields); }
  // ---- Taking events. ----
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
    const { observation } = message, { streamId } = observation;
    if (!owner && !this.admitted.has(uid) && !await this.admit(uid, observation) || this.isTaken(qqRequestId(observation))) return;
    for (const line of [...imageProbeLines(event), ...replyProbeLines(event)]) this.log(line);
    if (poke) latest(this.lastPoke, streamId, this.clock());
    const taken = await this.take({ cfg, message, event, address: uid, arrival, recovered });
    handed();
    return taken?.done;
  }
  /** Besides one she sleeps through: the diary passcode is answered at once, and a poke while she sleeps is ignored. */
  async setAside(message, requestId, item, uid) {
    if (message.poke) { if (!await this.asleep()) return false; item.status = 'asleep'; this.save(); return true; }
    if (!message.media.length && !message.replyTo && message.authoredText.trim() === DIARY_CODE_PHRASE) { await this.diaryCode(message.observation, item, uid); return true; }
    return super.setAside(message, requestId, item, uid);
  }
  async complete(message, uid) { if (message.replyTo) message.quote = await this.quoteOf(message.replyTo, uid); }
  /** A message that could not be read at all is not taken: one line without its content, and the ceiling record. */
  unreadable(error) {
    this.ceiling('inbound_unreadable', {});
    this.log(`qq inbound unreadable: ${typeof error?.message === 'string' && /^[A-Z_]{1,64}$/.test(error.message) ? error.message : 'unknown'}`);
  }
  /** What a message left out (source.js `inboundCut`): counted in the ceiling record, with its numbers in the log. */
  inboundCeilings(message) {
    const cut = message.inboundCut ?? {};
    if (cut.text) this.ceiling('inbound_text', { chars: cut.text, max: MAX_TEXT_CHARS });
    if (cut.segments) this.ceiling('inbound_segments', { segments: cut.segments, max: MAX_SEGMENTS });
    if (cut.voices) this.ceiling('inbound_voice', { voices: cut.voices + 1, max: 1 });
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
      item.messageId = await this.sendPrivate(userId, [{ type: 'text', data: { text } }]); item.status = 'sent';
      // Should the person quote this message later, the quote line says only that it was the passcode.
      latest(this.sentTexts, item.messageId, DIARY_CODE_QUOTED, SENT_TEXTS);
    } catch { item.status = 'unknown'; }
    this.save();
  }
  forgetMemory() { for (const kept of [this.sentTexts, this.sentStreams, this.lastPicture, this.recentPictures, this.recentStickers]) kept.clear(); }
  // ---- The private turn. ----
  /** Each message's text with what the content service made of its attachments; one that quotes another has the quote line
   * before it, a poke among them is a channel-fact line where it stands. */
  async prepare(turn, { cfg, address: userId, scope, observation, item }) {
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
    if (!await this.current(cfg, observation, item)) return null;
    // A message's channel fact (收下这个) right after it; how often she sent a sticker lately once, at the end.
    if (this.media) for (const [index, part] of each.entries()) part.executionText += await this.stickerFacts({ cfg, message: turn[index].message, scope, userId, prepared: part });
    const voice = each.find(part => part.voiceRequested), queryText = each.map(part => part.queryText).filter(Boolean).join('\n').slice(-512), mediaRefs = each.flatMap(part => part.mediaRefs);
    const text = each.map(part => part.executionText).join('\n') + (this.media && !voice ? frequencyLine(this.recentStickers.get(scope.streamId)) : '');
    const typedChars = turn.reduce((total, entry) => total + typedLength(entry.message.typedText ?? ''), 0);
    return { input: { text, ...(queryText ? { queryText } : {}), typedChars, mediaRefs }, voice: voice ? { voiceProfile: voice.voiceProfile } : null, ...(this.media && /音频|语音|转写|识别|qwen/i.test(queryText) ? { timeoutMs: MEDIA_TIMEOUT_MS } : {}) };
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
    if (pictures.length) latest(this.recentPictures, streamId, lately.slice(-MAX_KEEP_PER_REQUEST * 2));
    if (picture) latest(this.lastPicture, streamId, { ref: picture.id, at: this.clock() });
    return kept;
  }
  /** A turn of pokes alone (one, unless pacing.pokeCooldownMs is short): a turn with no message of the person, run like
   * one she starts herself, so she may say nothing (DECLINE_MARK) and nothing is sent. Nothing of the person is
   * observed; only her delivered messages are. Its model work is counted like a run she starts herself (proactive). */
  async poked(turn) {
    const last = turn.at(-1), { streamId } = last.message.observation;
    // `light`: a poke is a light turn; it thinks only when everyday chat does. `poke`: it answers the person, so it is
    // metered and stopped like ordinary chat, not like what she starts herself (both the executor's to apply).
    await initiated(this, { cfg: last.cfg, requestId: last.requestId, item: last.item, streamId, address: last.address, event: POKE_EVENT, light: true, poke: true });
    for (const entry of turn) entry.item.status = last.item.status;
    this.save();
  }
  /** A failed perception must not be replaced by a hallucinated description: the person is told so. */
  async turnFailed({ turn, cfg, address, observation, item, end, prepared, report }) {
    if (report.sending || prepared || !turn.some(entry => entry.message.media.length) || !await this.current(cfg, observation, item).catch(() => false)) return;
    const text = '这条附件暂时没有处理完成，我没有识别其内容。可以重试或改用文字。';
    try {
      const messageId = await this.sendPrivate(address, [{ type: 'text', data: { text } }]);
      await this.delivered(observation, item, { messageId, type: 'text', text }, text); end('failed_notified');
    } catch { end('unknown'); }
  }
  // ---- Her reply. ----
  markerParts(reply) { return stickerMarkers(reply).map(({ marker }) => ({ kind: 'sticker', status: 'unsent', ...markerOf(marker) })); }
  /** The content service plans what goes out (text, voice, a picture). A voice reply (and its text fallback) is never split
   * and goes without the pauses. A library sticker close to her word goes last, as a message of its own, not with a voice
   * reply; not found, or the content service failing: no sticker, the text goes as it is. */
  async planReply({ cfg, observation, item, scope, requestId, reply, text, source, voice, group }) {
    if (!await this.current(cfg, observation, item)) return null;
    const planned = this.media ? await this.media.plan({ scope, requestId, sourceEventId: source, text, voiceRequested: Boolean(voice), voiceProfile: voice?.voiceProfile }) : [{ type: 'text', text }];
    const outgoing = planned.flatMap(part => part.type === 'text' && !voice ? this.textMessages(part.text, group ? this.groupSettings.replyMaxMessages : undefined) : part.type !== 'text' || part.text.trim() ? [{ part, record: deliveryPart(part) }] : []);
    const marks = this.markerParts(reply), at = stickerMarkers(reply).findIndex(({ word }) => word), chosen = marks[at];
    let asked = false;
    const sticker = chosen && this.media && !voice ? await this.media.pickSticker(scope, stickerMarkers(reply)[at].word, source).then(found => { asked = true; return found; }).catch(() => null) : null;
    if (sticker) {
      outgoing.push({ part: sticker, record: chosen });
      if (sticker.description) Object.assign(chosen, { description: sticker.description.slice(0, MAX_DELIVERY_DESCRIPTION_CHARS), ...(sticker.machine ? { machine: true } : {}) });
    } else if (asked) chosen.reason = 'none';
    if (this.media && !voice && !group) this.noteSticker(scope.streamId, Boolean(sticker));
    return { outgoing, marks };
  }
  /** -> the platform's id of the message. */
  async sendPrivate(userId, message) { return receiptOf(await this.onebot.call('send_private_msg', { user_id: userId, message, auto_escape: true })); }
  /** In a group, the messages of this hour are counted right before each one. */
  async beforeHandOver(part, record, { scope, group }) {
    if (!group || this.groupLimits.count(`sent\0${scope.streamId}`, HOUR_MS, this.clock()) < this.groupSettings.perGroupMessagesPerHour) return null;
    this.log('qq group limited: perGroupMessagesPerHour');
    return 'limited';
  }
  async handOver(part, { scope, address, group, quote }) {
    if (group) {
      // Counted as it is handed over: a message whose receipt is lost may still have gone out.
      this.groupLimits.add(`sent\0${scope.streamId}`, this.clock()); if (part.type === 'audio') this.groupLimits.add(`voice\0${scope.streamId}`, this.clock());
      return { status: 'sent', receipt: await this.sendGroup({ scope, target: address, part, replyTo: quote }) };
    }
    return { status: 'sent', receipt: this.media ? await this.media.send({ scope, userId: address, part }) : { messageId: await this.sendPrivate(address, replySegments(part.text, this.faces)), type: 'text', text: part.text } };
  }
  keepReceipt({ streamId }, item, { messageId, type, text }) {
    item.receipts.push({ messageId, type }); item.messageId = messageId;
    latest(this.sentTexts, messageId, text, SENT_TEXTS); latest(this.sentStreams, messageId, streamId, SENT_TEXTS);
    return messageId;
  }
  /** `sent` with the platform's receipt, `unknown` without one. */
  async fixedLine({ item, streamId, address, text }) {
    try { item.status = 'sending'; this.save(); } catch { return 'failed'; }
    try {
      if (this.media) await this.media.send({ scope: { streamId, memoryEpoch: item.memoryEpoch }, userId: address, part: { type: 'text', text } });
      else await this.sendPrivate(address, [{ type: 'text', data: { text } }]);
      return 'sent';
    } catch { return 'unknown'; }
  }
  // ---- Groups (channels/groups.js). She never starts anything in a group here. ----
  canListGroups() { return this.connected && Boolean(this.selfId); }
  /** A group of this bot; its members are read at once (groupsListed) and every `memberRefreshMs`. */
  openGroup(streamId) {
    const match = /^qq:([1-9]\d{0,19}):group:([1-9]\d{0,19})$/.exec(streamId);
    return match && match[1] === this.selfId ? { groupId: match[2], members: new Map(), syncedAt: 0 } : null;
  }
  async groupsListed(added) { for (const streamId of added) await this.syncMembers(streamId); }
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
  /** A message in a group. Not an enabled group: dropped at once (nothing kept, nothing asked, nothing logged). */
  async receiveGroup(event, cfg, arrival, recovered = null) {
    const streamId = `qq:${this.selfId}:group:${typeof event.group_id === 'number' || typeof event.group_id === 'string' ? event.group_id : ''}`, group = this.groups.get(streamId);
    if (!group || event.anonymous) return;
    let message; try { message = messageFromOneBot(event, cfg); } catch (error) { return this.unreadable(error); }
    if (!message || message.observation.streamId !== streamId || !recovered && message.observation.at < this.connectedAt - 1000) return;
    const uid = String(event.user_id), { observation } = message;
    if (!identifier(uid) || this.isTaken(qqRequestId(observation)) || !firstHeard(group, observation.eventId)) return;
    if (!recovered) this.inboundCeilings(message);
    for (const line of [...atProbeLines(event), ...replyProbeLines(event)]) this.log(line);
    if (!this.senderProbed) { this.senderProbed = true; this.log(senderProbeLine(event)); }
    const quoted = message.replyTo ? await this.groupQuoteOf(group, message.replyTo) : null;
    const by = addressed(message, { callNames: this.callNames, isReplyToHer: quoted?.self === true });
    // The line as it will be shown: what the person typed on one line, a placeholder for each picture or voice clip
    // (none is fetched unless this message calls her), the quote line before it. Mentions are filled in by the turn.
    const marks = message.media.map(part => part.kind === 'audio' ? '[语音]' : '[图片]').join(''), said = lineWords(this, message.authoredText, by);
    const line = { eventId: observation.eventId, actorId: observation.actorId, uid, name: message.senderName, text: [quoted?.line, [said, marks].filter(Boolean).join(' ') || AT_FACT].filter(Boolean).join(' '), at: observation.at, arrival };
    return (await takeLine(this, group, { cfg, message, event, line, by, arrival, recovered }))?.done;
  }
  groupAddress(group) { return { groupId: group.groupId }; }
  speakerOf(group, line) { return group.members.get(line.uid) ?? null; }
  groupLineName(group, line) { return line.name || group.members.get(line.uid)?.name || ''; }
  groupLineText(group, line) { return withMentions(line.text, uid => group.members.get(uid) ?? null); }
  membersKnown(group, names, labels) { for (const [actorId, name] of names) group.members.set(actorId.split(':').at(-1), { name, label: labels[actorId] }); }
  groupObservation({ line, text, entry }, { streamId }) {
    const origin = entry?.message.observation.origin;
    return { eventId: line.eventId, streamId, actorId: line.actorId, role: 'user', text, at: line.at, ...(origin ? { origin } : {}) };
  }
  /** Only a message that called her has its pictures looked at and its voice transcribed, and only a call by mention may ask
   * for a voice reply (within the hourly limit). */
  async groupExtras(called, { group, scope }) {
    const lines = [], mediaRefs = [], { voice: policy } = channel('qq').turnPolicy; let voice = null;
    if (this.media) for (const { entry, line } of called) {
      const part = await this.media.prepare(entry.message, scope), base = entry.message.authoredText || entry.message.observation.text, who = speaker(this.speakerOf(group, line));
      let extra = part.executionText.startsWith(base) ? part.executionText.slice(base.length) : '';
      if (extra.endsWith('\n' + policy)) extra = extra.slice(0, -policy.length - 1);
      if (extra.trim()) lines.push(`[${who} 那条消息的附件]${extra}`);
      lines.push(...inboundNotes(entry.message, `${who} 那条消息`));
      mediaRefs.push(...part.mediaRefs);
      if (part.voiceRequested && entry.by === 'at') voice = {};
    }
    if (voice && this.groupLimits.count(`voice\0${group.streamId}`, HOUR_MS, this.clock()) >= this.groupSettings.voicePerHour) { voice = null; this.log('qq group limited: voicePerHour'); }
    return { lines: voice ? [...lines, policy] : lines, mediaRefs, voice };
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
      else receipt = { messageId: receiptOf(await this.onebot.call(...sendCall(target, [...(quote ? [{ type: 'reply', data: { id: quote } }] : []), ...replySegments(part.text, this.faces)]))), type: 'text', text: part.text };
      if (quote) this.groupQuoteRefusals = 0;
      return receipt;
    } catch (error) {
      if (quote && error?.message === 'ONEBOT_REJECTED' && ++this.groupQuoteRefusals === 2) this.log('qq group send: two quoted messages in a row were refused; sending without quotes');
      throw error;
    }
  }
}
