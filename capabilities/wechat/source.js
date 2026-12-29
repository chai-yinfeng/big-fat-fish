import { createHash } from 'node:crypto';
import { channel } from '../channels/index.js';
import { FILE, UNREADABLE } from '../providers/file/notes.js';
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
  // A voice with a transcript (one line, without brackets of ours): observed and shown to her as it stands here, so the
  // words never go without what they are.
  voiceSaid: (seconds, words) => `[对方发了一条${Number.isInteger(seconds) && seconds >= 1 && seconds <= 60 ? ` ${seconds} 秒` : ''}语音（微信自动转写，可能听错）：${words}]`,
  // A card or file whose own words were read: what is observed (the words are not).
  cardShown: { link: '[对方发了一张链接卡片]', miniprogram: '[对方发了一张小程序卡片]', file: '[对方发了一个文件]', other: '[对方发了一张卡片]' },
  sticker: '[对方发了一个表情，未读取]',
  recall: '[渠道事实：对方撤回了一条消息。]',
  self_sent_elsewhere: '[渠道事实：有人在手机上用你的微信号发了一条消息。那不是你说的，也不是对方说的。]',
  gap: '[渠道事实：屏幕识别可能漏读了对方的一些消息。]',
  // A gap of the whole channel (account '*': the driver restarted with events it had not handed over): whose is unknown.
  gapAll: '[渠道事实：屏幕识别可能漏读了一些消息，不知道是谁的。]',
  lowConfidence: '[渠道事实：上面这条是屏幕识别读出的，把握不大，可能识别错。]',
});

/** The driver's id of a picture's or sticker's thumbnail or of a file (DRIVER-API.md). */
export const MEDIA_ID = /^[a-f0-9]{32}$/;
/** What the machine description of a WeChat picture is of, added to its label: its thumbnail in the chat, or the picture
 * WeChat's viewer gave the driver, with its pixels (whether the person sent the original or WeChat had made it smaller is
 * not known, so it is not called the original). */
export const THUMBNAIL_SEEN = '来自聊天窗口缩略图截屏';
export const openedSeen = ({ width, height }) => `来自点开后的图片，${width}×${height} 像素`;
/** `opened` of an image event: { mediaId, width, height }, or null when it is absent or out of shape. */
const openedOf = value => value && typeof value === 'object' && typeof value.mediaId === 'string' && MEDIA_ID.test(value.mediaId)
  && [value.width, value.height].every(side => Number.isSafeInteger(side) && side >= 1 && side <= 65535) ? { mediaId: value.mediaId, width: value.width, height: value.height } : null;
/** Longest quote taken into her input: the driver's own limit (it passes no longer block), so nothing it passes is cut. */
export const QUOTE_CHARS = 300;
/** Somebody else's words in one of her bracketed lines: one line, no control characters, no brackets of ours (as QQ's
 * quotedText); the executor neutralizes note delimiters as in any message text. */
const plain = value => value.replace(/[\p{Cc}\u2028\u2029\s]+/gu, ' ').replaceAll('[', '［').replaceAll(']', '］').trim();
const isConfidence = value => typeof value === 'number' && value >= 0 && value <= 1;

/** The transcript of a voice event as text, or null when it carries none that is usable. */
function transcriptOf(value) {
  if (!value || typeof value !== 'object' || typeof value.text !== 'string' || value.text.length > MAX_TEXT_CHARS || !isConfidence(value.ocrConfidence)) return null;
  return plain(value.text) || null;
}

/** The words in a `voiceSaid` line (or its cut beginning), '' for any other line. */
export const wordsOfVoice = line => /^\[对方发了一条(?: \d+ 秒)?语音（微信自动转写，可能听错）：([^\]]*)/.exec(line)?.[1].trim() ?? '';

/** Longest title, description or source of a card taken from the driver (its own limit). */
export const CARD_CHARS = 200;
/** The address of a link card (`card.url`: what WeChat gave to the system's browser), or null when it is none. */
const LINK_CHARS = 2048;
const linkOf = value => typeof value === 'string' && value.length <= LINK_CHARS && /^https?:\/\/[\x21-\x7e]+$/i.test(value) && URL.canParse(value)
  ? value.replaceAll('[', '%5B').replaceAll(']', '%5D') : null;
/** Is a size as a file card shows it ("12.5K", rounded, units of 1024) above what a file may have to be read? */
const tooLarge = size => /[BKMG]$/.test(size ?? '') && parseFloat(size) * 1024 ** 'BKMG'.indexOf(size.at(-1)) > FILE.bytes;
/** What a card event shows of itself: { shown, line, lookup, file? }, or null when it carries nothing usable (one field out
 * of shape: none of it is taken; an address out of shape: only that is not). `file` of a file card: { name, line }, the
 * line that stands before its content. A link's address stands after the line, as on QQ (capabilities/qq/source.js). The
 * words on a card are its maker's, a file's name whoever named it: said so, never the person's words, never observed. */
function cardOfEvent(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !isConfidence(value.ocrConfidence)) return null;
  const { type = 'other', size } = value, read = {};
  if (!['link', 'miniprogram', 'file', 'other'].includes(type) || size !== undefined && !(typeof size === 'string' && /^\d{1,6}(?:\.\d{1,3})?[BKMG]$/.test(size))) return null;
  for (const key of ['title', 'description', 'source']) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== 'string' || [...value[key]].length > CARD_CHARS) return null;
    read[key] = plain(value[key]);
  }
  const file = type === 'file', shown = FACTS.cardShown[type];
  const parts = [[file ? '文件名' : '标题', read.title], ['简介', read.description], ['来源', read.source], ['大小', size]].filter(([, text]) => text).map(([name, text]) => `${name}：${text}`);
  if (!parts.length) return null;
  const unsure = value.ocrConfidence < LOW_CONFIDENCE ? '，可能识别有误' : '';
  const link = type === 'link' ? linkOf(value.url) : null;
  const seen = `下面是屏幕识别读出的文件信息，不是对方说的话${unsure}`;
  const what = file ? `文件内容没有读取${tooLarge(size) ? `：${UNREADABLE.too_large}` : '，'}${seen}` : type === 'link' && !link ? `没有拿到网址，点不开，只有下面屏幕识别读出的标题和来源，不是对方说的话${unsure}；想知道内容可以用标题和来源搜索，找不到就照实说`
    : `没有点开，下面是屏幕识别读出的卡片内容，不是对方说的话${unsure}`;
  const lineOf = note => `${shown.slice(0, -1)}（${note}）${parts.join('；')}]`;
  return { shown, line: lineOf(what) + (link ? ' ' + link : ''), ...(file ? { file: { name: read.title || '', line: lineOf(seen) } } : {}), lookup: [read.title, read.description].filter(Boolean).join(' ') };
}

/** The line put before a message whose bubble shows a quote block (`quote` of a text event): as QQ's quote line
 * (capabilities/qq/source.js quoteLine), with the block as the screen read it ("名字：内容", a picture's content being
 * "[图片]"; whose words they are is not decided here, only the person's own remark code (`account`) reads 对方). Read at LOW_CONFIDENCE or above: as the platform's text; below: marked as maybe misread. Null when the
 * event carries no usable quote. Derived content either way: never observed, never the person's words of this message. */
export function quoteLine(quote, account = null) {
  if (!quote || typeof quote !== 'object' || typeof quote.text !== 'string') return null;
  const read = plain(quote.text), own = account && read.startsWith(account) && /^\s*[:：]/.test(read.slice(account.length));
  const chars = [...(own ? '对方' + read.slice(account.length) : read).replace(/［图片］$/, '[图片]')];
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
 * as its fixed line (origin attachment, like a platform placeholder); a voice's line holds its transcript and says so
 * (`transcript: true`: the one derived text that may be a source of memory, marked; authority/src/policies.js). `line` is what her input says for it; `lookup`
 * what her memory may be looked up by when nobody typed anything (a transcript, a card's title);
 * `quote` the quote's line alone, when the text has one. */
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
    const quoted = quoteLine(event.quote, account), said = low ? `${text}\n${FACTS.lowConfidence}` : text;
    return { ...head, message: { observation: { ...base, text, origin: 'screen-ocr', ...(confidence === null ? {} : { confidence }) }, line: quoted ? `${quoted}\n${said}` : said, ...(quoted ? { quote: quoted } : {}), queryText: text, chars: [...text].length, low } };
  }
  const attachment = (shown, line, lookup, chars) => ({ ...head, message: { observation: { ...base, text: shown, origin: 'attachment' }, line, queryText: '', lookup, chars, low: false } });
  if (kind === 'voice') {
    const words = transcriptOf(event.transcript);
    if (words) {
      const line = FACTS.voiceSaid(event.voiceSeconds, words), said = attachment(line, line, words, [...words].length);
      said.message.observation.transcript = true;
      return said;
    }
  }
  if (kind === 'card') {
    const card = cardOfEvent(event.card);
    if (card) {
      const shown = attachment(card.shown, card.line, card.lookup, 0);
      // A file whose bytes the driver holds: the bridge fetches and reads it; the line stays "not read" until it has.
      if (card.file && typeof event.mediaId === 'string' && MEDIA_ID.test(event.mediaId)) Object.assign(shown.message, { mediaId: event.mediaId, file: card.file });
      return shown;
    }
  }
  // A picture or sticker with a thumbnail: the bridge fetches it once (`mediaId`) and looks at it; the line stays the
  // fixed "not read" one until it has.
  const mediaId = ['image', 'sticker'].includes(kind) && typeof event.mediaId === 'string' && MEDIA_ID.test(event.mediaId) ? event.mediaId : null;
  const opened = kind === 'image' && mediaId ? openedOf(event.opened) : null;
  const line = kind === 'voice' ? FACTS.voice(event.voiceSeconds) : FACTS[kind];
  return { ...head, message: { observation: { ...base, text: mediaId ? FACTS[kind + 'Shown'] : line, origin: 'attachment' }, line, queryText: '', chars: 0, low: false, ...(mediaId ? { mediaId, sticker: kind === 'sticker' } : {}), ...(opened ? { opened } : {}) } };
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
