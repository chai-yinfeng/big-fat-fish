import { createHash } from 'node:crypto';
import { channel } from '../channels/index.js';
import { normal, groupCode, groupStream, memberActor, MAX_TITLE_CHARS, MAX_NICK_CHARS } from './group.js';

/** A remark code: the account of a WeChat conversation (channel declaration `account`). */
export const ACCOUNT = new RegExp(channel('wechat').account, 'u');
export const actorOf = account => `wechat:user:${account}`, streamOf = account => `wechat:private:${account}`;
/** Below this OCR confidence a message is marked "may be misread" in her input. Keep it equal to Authority's
 * SCREEN_OCR_MIN_CONFIDENCE (authority/src/policies.js), below which a screen read is no memory evidence. */
export const LOW_CONFIDENCE = 0.9;
/** Longest message text taken from the driver. */
export const MAX_TEXT_CHARS = 4000;
const KINDS = ['text', 'image', 'voice', 'card', 'sticker', 'recall', 'self_sent_elsewhere', 'gap'];
/** Kinds that are messages of the person (observed, answered); the rest are channel facts only. */
const MESSAGES = ['text', 'image', 'voice', 'card', 'sticker'];

/** Fixed lines (channel facts): what she is told in place of what was not read. Never anybody's words. */
export const FACTS = Object.freeze({
  image: '[对方发了一张图片，未读取]',
  // A picture or sticker whose thumbnail the driver offered (`mediaId`): what it is stays the same whether or not the
  // bridge got to look at it (so a message observed again after a restart is the same observation).
  imageShown: '[对方发了一张图片]',
  stickerShown: '[对方发了一个表情]',
  voice: seconds => Number.isInteger(seconds) && seconds >= 1 && seconds <= 60 ? `[对方发了一条 ${seconds} 秒语音，未转写]` : '[对方发了一条语音，未转写]',
  card: '[对方发了一张卡片（链接、名片或小程序），未读取]',
  sticker: '[对方发了一个表情，未读取]',
  recall: '[渠道事实：对方撤回了一条消息。]',
  self_sent_elsewhere: '[渠道事实：有人在手机上用你的微信号发了一条消息。那不是你说的，也不是对方说的。]',
  gap: '[渠道事实：屏幕识别可能漏读了对方的一些消息。]',
  // A gap of the whole channel (account '*': the driver restarted with events it had not handed over): whose is unknown.
  gapAll: '[渠道事实：屏幕识别可能漏读了一些消息，不知道是谁的。]',
  lowConfidence: '[渠道事实：上面这条是屏幕识别读出的，把握不大，可能识别错。]',
});

/** The driver's id of a picture or sticker thumbnail (DRIVER-API.md "Pictures, stickers and quotes"). */
export const MEDIA_ID = /^[a-f0-9]{32}$/;
/** What the machine description of a WeChat picture is, added to its label: never the original picture. */
export const THUMBNAIL_SEEN = '来自聊天窗口缩略图截屏';
/** Longest quote taken into her input: the driver's own limit (it passes no longer block), so nothing it passes is cut. */
export const QUOTE_CHARS = 300;
/** The line put before a message whose bubble shows a quote block (`quote` of a text event): as QQ's quote line
 * (capabilities/qq/source.js quoteLine), with the block as the screen read it ("名字：内容"; whose words they are is not
 * decided here). Read at LOW_CONFIDENCE or above: as the platform's text; below: marked as maybe misread. Null when the
 * event carries no usable quote. Derived content either way: never observed, never the person's words of this message. */
export function quoteLine(quote) {
  if (!quote || typeof quote !== 'object' || typeof quote.text !== 'string') return null;
  const chars = [...quote.text.replace(/\s+/g, ' ').trim()];
  if (!chars.length) return null;
  const text = chars.length > QUOTE_CHARS ? chars.slice(0, QUOTE_CHARS).join('') + '…' : chars.join('');
  const sure = typeof quote.ocrConfidence === 'number' && quote.ocrConfidence >= LOW_CONFIDENCE && quote.ocrConfidence <= 1;
  return sure ? `[引用：${text}]` : `[引用（屏幕识别，可能识别有误）：${text}]`;
}

const digest = value => createHash('sha256').update(value).digest('hex');
/** Stable dedupe key of one message (an opaque hash: the record keeps no account or text). */
export function wechatRequestId({ streamId, eventId }) {
  if (typeof streamId !== 'string' || typeof eventId !== 'string') throw Object.assign(new Error('WECHAT_INPUT_UNTRUSTED'), { code: 'WECHAT_INPUT_UNTRUSTED' });
  return `wechat-message-${digest(`${streamId}\0${eventId}`)}`;
}

/** One driver event (DRIVER-API.md `GET /events`) as the bridge takes it, or null when it is not one it takes:
 *   { seq, account, kind, at, message: { observation, line, queryText, chars } }   a message of the person
 *   { seq, account, kind, at, fact: line }                                          a channel fact only
 *   { seq, account: '*', kind: 'gap', at, fact: line, channelWide: true }           a gap of the whole channel
 * `observation` is what Authority keeps: a text as OCR read it (origin screen-ocr, with its confidence), anything else
 * as its fixed line (origin attachment, like a platform placeholder). `line` is what her input says for it. */
export function eventFromDriver(event, { now = Date.now() } = {}) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return null;
  if (typeof event.account === 'string' && event.account.startsWith(GROUP_ACCOUNT)) return groupEventFromDriver(event, now);
  const { seq, account, kind } = event;
  if (!Number.isSafeInteger(seq) || seq < 1 || typeof account !== 'string' || !(ACCOUNT.test(account) || account === '*' && kind === 'gap') || !KINDS.includes(kind) || event.eventId !== `wechat:${account}:${seq}`) return null;
  const parsed = typeof event.at === 'string' ? Date.parse(event.at) : NaN, at = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : now;
  const head = { seq, account, kind, at };
  if (account === '*') return { ...head, fact: FACTS.gapAll, channelWide: true };
  if (!MESSAGES.includes(kind)) return { ...head, fact: FACTS[kind] };
  const base = { eventId: event.eventId, streamId: streamOf(account), actorId: actorOf(account), role: 'user', at };
  if (kind === 'text') {
    const text = typeof event.text === 'string' ? event.text.replace(/\r\n?/g, '\n').trim() : '';
    if (!text || text.length > MAX_TEXT_CHARS) return null;
    const confidence = typeof event.ocrConfidence === 'number' && event.ocrConfidence >= 0 && event.ocrConfidence <= 1 ? event.ocrConfidence : null;
    // Unknown confidence counts as low: she is told it may be misread.
    const low = confidence === null || confidence < LOW_CONFIDENCE;
    // A quote block under the bubble: its line goes before the person's words (her input only).
    const quoted = quoteLine(event.quote), said = low ? `${text}\n${FACTS.lowConfidence}` : text;
    return { ...head, message: { observation: { ...base, text, origin: 'screen-ocr', ...(confidence === null ? {} : { confidence }) }, line: quoted ? `${quoted}\n${said}` : said, queryText: text, chars: [...text].length, low } };
  }
  // A picture or sticker with a thumbnail: the bridge fetches it once (`mediaId`) and looks at it; the line stays the
  // fixed "not read" one until it has.
  const mediaId = ['image', 'sticker'].includes(kind) && typeof event.mediaId === 'string' && MEDIA_ID.test(event.mediaId) ? event.mediaId : null;
  const line = kind === 'voice' ? FACTS.voice(event.voiceSeconds) : FACTS[kind];
  return { ...head, message: { observation: { ...base, text: mediaId ? FACTS[kind + 'Shown'] : line, origin: 'attachment' }, line, queryText: '', chars: 0, low: false, ...(mediaId ? { mediaId, sticker: kind === 'sticker' } : {}) } };
}

/** A group event's account: `group:` and the group's title as the screen shows it (DRIVER-API.md). */
export const GROUP_ACCOUNT = 'group:';
/** What a member's message that was not read is, in a group (never anybody's words). */
export const GROUP_FACTS = Object.freeze({
  image: '[发了一张图片，未读取]', voice: '[发了一条语音，未转写]', card: '[发了一张卡片（链接、名片或小程序），未读取]', sticker: '[发了一个表情，未读取]',
  lowConfidence: '（这条是屏幕识别读出的，把握不大）',
});
/** A group's system line (`group.system: true`: a recall, ...): what she is told for it. Never anybody's words, never a
 * call, never recorded; a text one is the screen's reading, under `text`'s head. */
export const GROUP_NOTICES = Object.freeze({
  text: '[群系统提示，没有发言人，不是谁说的话；屏幕识别读出]',
  recall: '[群系统提示：有人撤回了一条消息]',
  gap: '[群系统提示：屏幕识别可能漏读了群里的一些消息]',
  self_sent_elsewhere: '[群系统提示：有人在手机上用你的微信号在群里发了一条消息，那不是你说的]',
});
/** One group event of the driver, or null when it is not one the bridge takes. A member's message (text, image,
 * voice, card, sticker, with a speaker):
 *   { seq, account, kind, at, group: { title, code, streamId, speaker, actorId, mentionsSelf, memberCount },
 *     message: { observation, typedText, line, queryText, chars, low } }
 * A system line (`group.system: true`, DRIVER-API.md; it has no speaker): a text, recall, gap or message from the phone,
 *   { seq, account, kind, at, group: { title, code, streamId, speaker: null, actorId: null, mentionsSelf: false, memberCount, system: true },
 *     notice: { eventId, head, read } }
 * `title` and `speaker` are normalized (group.js `normal`); the observation's eventId is `wechat:group:<code>:<seq>`,
 * so neither the title nor a nickname is ever an identifier. `line` is what the member's line says (not yet flat);
 * `notice.head` is the fixed line she is told; `read` what the screen read of a text one (not yet flat; '' otherwise). */
function groupEventFromDriver(event, now) {
  const { seq, account, kind } = event, info = event.group;
  if (!Number.isSafeInteger(seq) || seq < 1 || event.eventId !== `wechat:${account}:${seq}` || !info || typeof info !== 'object' || Array.isArray(info)) return null;
  // A member's line whose nickname was not read (`speaker: null` without `system`) is not taken: nobody to attribute it to.
  const system = info.system === true;
  if (!(system ? Object.hasOwn(GROUP_NOTICES, kind) : MESSAGES.includes(kind))) return null;
  const raw = account.slice(GROUP_ACCOUNT.length), title = normal(raw), speaker = system ? null : normal(info.speaker);
  if (info.title !== raw || !title || [...title].length > MAX_TITLE_CHARS || !system && (!speaker || [...speaker].length > MAX_NICK_CHARS)) return null;
  const code = groupCode(title), streamId = groupStream(code), actorId = system ? null : memberActor(code, speaker);
  const parsed = typeof event.at === 'string' ? Date.parse(event.at) : NaN, at = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : now;
  const memberCount = Number.isSafeInteger(info.memberCount) && info.memberCount >= 1 && info.memberCount <= 10000 ? info.memberCount : null;
  if (system) {
    const read = kind === 'text' && typeof event.text === 'string' ? event.text.replace(/\r\n?/g, '\n').trim() : '';
    if (kind === 'text' && (!read || read.length > MAX_TEXT_CHARS)) return null;
    return { seq, account, kind, at, group: { title, code, streamId, speaker: null, actorId: null, mentionsSelf: false, memberCount, system: true }, notice: { eventId: `wechat:group:${code}:${seq}`, head: GROUP_NOTICES[kind], read } };
  }
  const head = { seq, account, kind, at, group: { title, code, streamId, speaker, actorId, mentionsSelf: info.mentionsSelf === true, memberCount } };
  const base = { eventId: `wechat:group:${code}:${seq}`, streamId, actorId, role: 'user', at };
  if (kind === 'text') {
    const text = typeof event.text === 'string' ? event.text.replace(/\r\n?/g, '\n').trim() : '';
    if (!text || text.length > MAX_TEXT_CHARS) return null;
    const confidence = typeof event.ocrConfidence === 'number' && event.ocrConfidence >= 0 && event.ocrConfidence <= 1 ? event.ocrConfidence : null, low = confidence === null || confidence < LOW_CONFIDENCE;
    return { ...head, message: { observation: { ...base, text, origin: 'screen-ocr', ...(confidence === null ? {} : { confidence }) }, typedText: text, line: text, queryText: text, chars: [...text].length, low } };
  }
  const line = GROUP_FACTS[kind];
  return { ...head, message: { observation: { ...base, text: line, origin: 'attachment' }, typedText: '', line, queryText: '', chars: 0, low: false } };
}
