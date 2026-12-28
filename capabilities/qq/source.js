// Pure OneBot v11 normalization. Call only after transport authentication.
// Account attribution comes from the envelope, never attachment text or OCR.
import { faceText } from './faces.js';

function id(value, signed = false) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error('INVALID_ONEBOT_ID');
    value = String(value);
  }
  if (typeof value !== 'string' || value.length > 20 || !(signed ? /^-?\d+$/ : /^\d+$/).test(value)) throw new Error('INVALID_ONEBOT_ID');
  const normalized = BigInt(value).toString();
  if (!signed && BigInt(normalized) <= 0n) throw new Error('INVALID_ONEBOT_ID');
  return normalized;
}
/** Most pictures and voice clips taken from one message. */
export const MAX_MEDIA = 4;
/** Most segments read from one message and most characters of its text: past them the rest is left out, the message is
 * still taken, and she is told (`inboundNotes`). Only the first voice clip of a message is taken. */
export const MAX_SEGMENTS = 32, MAX_TEXT_CHARS = 16000;
/** The channel lines for what was left out of one message (`inboundCut`), each a bracketed line of the channel (never
 * the person's words): `who` names the sender in a group ("这条消息" otherwise). */
export function inboundNotes(message, who = '这条消息') {
  const cut = message?.inboundCut ?? {}, lines = [];
  if (cut.text) lines.push(`[${who}原文更长（${cut.text} 字），这里只有前面 ${MAX_TEXT_CHARS} 字，后面的你没有看到]`);
  if (cut.segments) lines.push(`[${who}有 ${cut.segments} 段，只读了前 ${MAX_SEGMENTS} 段，后面的你没有看到]`);
  if (cut.voices) lines.push(`[${who}还有 ${cut.voices} 条语音没有处理：一条消息只处理第一条语音，你没有听到其余的]`);
  return lines;
}
const mediaFile = value => typeof value === 'string' && value.length > 0 && value.length <= 2048 && !value.includes('\0');
/** Is an image segment a sticker, and what is a mall sticker called: the two internal fields everything after the
 * bridge relies on (with the picture's hash). Both come from NapCat-only fields, known only second-hand: `emoji_id`
 * (a mall sticker, `summary` its name in brackets) and `sub_type: 1` (a sticker of someone's own). An implementation
 * without them gives neither: the picture is an ordinary image, looked at once like any other. */
function stickerOf(data) {
  const mall = typeof data.emoji_id === 'string' && data.emoji_id.length > 0;
  const name = mall && typeof data.summary === 'string' ? data.summary.trim().replace(/^\[(.*)\]$/s, '$1').trim() : '';
  return { sticker: mall || data.sub_type === 1 || data.sub_type === '1', ...(name && name.length <= 12 && !/[\n\0[\]]/.test(name) && !['动画表情', '图片', '表情'].includes(name) ? { stickerName: name } : {}) };
}
/** Share cards (`json` and `xml` segments) read from one message, the longest card read, link and title kept. */
export const CARD = Object.freeze({ perMessage: 2, chars: 16384, url: 1024, title: 40 });
const CQ_ESCAPES = { '&#44;': ',', '&#91;': '[', '&#93;': ']', '&amp;': '&' }, XML_ESCAPES = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': '\'', '&amp;': '&' };
const unescaped = (value, table) => value.replace(/&(?:#44|#91|#93|amp|lt|gt|quot|apos);/g, found => table[found] ?? found);
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
/** Only a whole http(s) link in printable ASCII is a link; it is kept exactly as the card has it. */
const cardLink = value => typeof value === 'string' && value.length <= CARD.url && /^https?:\/\/[\x21-\x7e]+$/.test(value) && URL.canParse(value) ? value : null;
/** A card's title is the platform's or a third party's text, not the person's: one short line without brackets. */
const cardTitle = value => typeof value === 'string' ? [...value.replace(/[\[\]\p{Cc}\u2028\u2029]/gu, ' ').replace(/\s+/g, ' ').trim()].slice(0, CARD.title).join('').trim() : '';
/** What a share card says, as one line of the person's message: `[分享] <title> <link>`, or null when the card
 * carries no usable link. A phone app usually shares a mini-app or link card instead of typing the link; which
 * fields carry it is NapCat's rendering of QQ's card (known second-hand, like the sticker fields): in a `json` card
 * `qqdocurl`, `jumpUrl` or `url` of an item directly under `meta`, in an `xml` card the `url` attribute of `<msg>`.
 * Nothing else of the card is read, nothing is fetched or followed, and another card shape is ignored. */
function cardText(type, data) {
  let raw = data?.data, link = null, title = '';
  if (type === 'json') {
    if (typeof raw === 'string') {
      if (raw.length > CARD.chars) return null;
      const text = raw;
      try { raw = JSON.parse(text); } catch { try { raw = JSON.parse(unescaped(text, CQ_ESCAPES)); } catch { return null; } }
    }
    if (!plain(raw) || !plain(raw.meta)) return null;
    for (const item of Object.values(raw.meta).slice(0, 8)) {
      if (!plain(item)) continue;
      const key = ['qqdocurl', 'jumpUrl', 'url'].find(name => cardLink(item[name]));
      if (!key) continue;
      // A mini-app card names the app in `title` and what was shared in `desc`; a link card has its title in `title`.
      link = item[key]; title = key === 'qqdocurl' ? cardTitle(item.desc) || cardTitle(item.title) : cardTitle(item.title);
      break;
    }
  } else {
    if (typeof raw !== 'string' || raw.length > CARD.chars) return null;
    const head = /<msg\b[^>]*>/.exec(raw)?.[0] ?? '', attribute = name => unescaped(new RegExp(`\\s${name}="([^"]*)"`).exec(head)?.[1] ?? '', XML_ESCAPES);
    link = cardLink(attribute('url'));
    title = cardTitle(unescaped(/<title>([^<]*)<\/title>/.exec(raw)?.[1] ?? '', XML_ESCAPES)) || cardTitle(attribute('brief'));
  }
  return link ? `[分享] ${title ? title + ' ' : ''}${link}` : null;
}
/** One log line per image segment of an inbound message, to see which NapCat-only fields really arrive: the names of
 * the segment's data fields, `sub_type`, whether `emoji_id` is there and the `summary` string. Never a value of any
 * other field (no file name, URL, account number or message text). */
export function imageProbeLines(event) {
  if (!Array.isArray(event?.message)) return [];
  return event.message.filter(segment => segment?.type === 'image' && segment.data && typeof segment.data === 'object').map(({ data }) => {
    const keys = Object.keys(data).filter(key => /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(key)).slice(0, 24).join(',');
    const subType = typeof data.sub_type === 'number' && Number.isSafeInteger(data.sub_type) || typeof data.sub_type === 'string' && /^\w{1,16}$/.test(data.sub_type) ? data.sub_type : data.sub_type === undefined ? '-' : '?';
    const summary = typeof data.summary === 'string' ? JSON.stringify(data.summary.slice(0, 24)) : '-';
    return `qq image segment: keys=${keys || '-'} sub_type=${subType} emoji_id=${data.emoji_id !== undefined && data.emoji_id !== '' ? 'yes' : 'no'} summary=${summary}`;
  });
}
/** One log line per `reply` segment of an inbound message, to see what NapCat really sends: the names of the
 * segment's data fields and whether `id` is a usable message id. Never a value. */
export function replyProbeLines(event) {
  if (!Array.isArray(event?.message)) return [];
  return event.message.filter(segment => segment?.type === 'reply' && segment.data && typeof segment.data === 'object').map(({ data }) => {
    const keys = Object.keys(data).filter(key => /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(key)).slice(0, 24).join(',');
    return `qq reply segment: keys=${keys || '-'} id=${replyId(data) ? 'yes' : 'no'}`;
  });
}
const replyId = data => { try { return id(data?.id, true); } catch { return null; } };
/** One log line per `at` segment of an inbound group message, to see what NapCat really sends: the names of the
 * segment's data fields and whom it names (this bot, everyone, somebody else, or nothing usable). Never a value. */
export function atProbeLines(event) {
  if (!Array.isArray(event?.message)) return [];
  const same = (a, b) => { try { return id(a) === id(b); } catch { return false; } };
  return event.message.filter(segment => segment?.type === 'at' && segment.data && typeof segment.data === 'object').map(({ data }) => {
    const keys = Object.keys(data).filter(key => /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(key)).slice(0, 24).join(',');
    return `qq at segment: keys=${keys || '-'} target=${data.qq === 'all' ? 'all' : same(data.qq, event.self_id) ? 'self' : atTarget(data) ? 'other' : '?'}`;
  });
}
/** One log line per group message, to see which fields of `sender` really arrive: the field names only. */
export function senderProbeLine(event) {
  const keys = Object.keys(event?.sender && typeof event.sender === 'object' ? event.sender : {}).filter(key => /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(key)).slice(0, 24).join(',');
  return `qq group sender: keys=${keys || '-'} card=${typeof event?.sender?.card === 'string' && event.sender.card ? 'yes' : 'no'}`;
}
const atTarget = data => { try { return id(data?.qq); } catch { return null; } };
/** Where a mention of another member stands in a group message's text: the bridge writes the member's card and label
 * there (bridge.js). The two marks are private-use characters, taken out of whatever a person typed in a group. */
export const MENTION_OPEN = '\uE000', MENTION_CLOSE = '\uE001';
const MENTION_MARKS = /[\uE000\uE001]/g;
/** A member's group card as the bridge shows it: untrusted text, so no control characters and no brackets of any
 * kind (it cannot open a line head or a label of its own), at most 12 characters, never an account-like run of
 * digits. '' when nothing is left. (Authority cleans what it keeps the same way: engine.js `memberName`.) */
export function cardName(value) {
  const cleaned = [...String(typeof value === 'string' ? value : '').normalize('NFKC').replace(/[\p{Cc}\u2028\u2029]/gu, ' ').replace(/[\p{Cf}\uE000\uE001\[\]［］【】〔〕〖〗「」『』《》〈〉<>＜＞(){}（）｛｝]/gu, '').replace(/\s+/g, ' ').trim()].slice(0, 12).join('').trim();
  return /\d{7,}/.test(cleaned) ? '（群友）' : cleaned;
}
const UNREAD = { image: '一张图片', record: '一条语音', video: '一段视频', file: '一个文件', json: '一张卡片', xml: '一张卡片', forward: '一段聊天记录', mface: '一个表情' };
/** What stands for a private message of which nothing can be read: a segment of `type` alone (a card without a usable
 * link, a video, a file, any other kind). */
export const unreadLine = type => `[对方发了${Object.hasOwn(UNREAD, type) ? UNREAD[type] : '一条消息'}，这里看不到内容]`;
/** What stands for a group message that only mentions her (no words, no attachment). */
export const AT_ONLY = '[在群里 @ 了你]';
/** At most this many characters of a quoted message reach the model. */
export const QUOTE_CHARS = 100;
/** What a quoted message says, as one line for the model, or '' when nothing readable is left: text and small faces
 * as they stand, a placeholder for a picture, voice clip, video or card. Only one level: a quote inside it is
 * skipped. The text is the quoted person's (or her own) words, so line breaks and control characters become spaces
 * and square brackets become full-width ones (it cannot close the quote line or open a bracketed line of its own);
 * note delimiters are neutralized by the executor like any message text. `message` is get_msg's `message` (an array
 * of segments) or her own sent text (a string). */
export function quotedText(message) {
  const plainText = value => value.replace(/[\p{Cc}\u2028\u2029]/gu, ' ').replaceAll('[', '［').replaceAll(']', '］');
  let text;
  if (typeof message === 'string') text = plainText(message.slice(0, 4000));
  else if (Array.isArray(message)) {
    const placeholders = { image: '[图片]', record: '[语音]', video: '[视频]', file: '[文件]', json: '[卡片]', xml: '[卡片]' };
    text = message.slice(0, 32).map(segment => {
      const data = segment?.data;
      if (segment?.type === 'text' && typeof data?.text === 'string') return plainText(data.text.slice(0, 4000));
      if (segment?.type === 'face' && /^\d{1,10}$/.test(String(data?.id))) return faceText(String(data.id));
      return placeholders[segment?.type] ?? '';
    }).join('');
  } else return '';
  const chars = [...text.replace(/\s+/g, ' ').trim()];
  return chars.length > QUOTE_CHARS ? chars.slice(0, QUOTE_CHARS).join('') + '…' : chars.join('');
}
/** The line put before a message that quotes another: whose words and what they say, or that some message was quoted. */
export function quoteLine(who, text) { return text ? `[引用 ${who === 'self' ? '你之前说的' : '对方之前说的'}：${text}]` : '[引用了一条消息]'; }
/** One log line per poke notice (whatever its target or conversation), to see NapCat's real fields: the field names,
 * whether it is in a group, and whether its target is this bot. Never an account number or any other value. */
export function pokeProbeLine(event) {
  const keys = Object.keys(event ?? {}).filter(key => /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(key)).slice(0, 24).join(',');
  const same = (a, b) => { try { return id(a) === id(b); } catch { return false; } };
  return `qq poke notice: keys=${keys || '-'} group=${event?.group_id !== undefined ? 'yes' : 'no'} target=${event?.target_id === undefined ? '-' : same(event.target_id, event.self_id) ? 'self' : 'other'} sender_id=${event?.sender_id === undefined ? '-' : same(event.sender_id, event.user_id) ? 'user' : 'other'}`;
}
/** A private poke at this bot (OneBot v11 `notice`, `notify`/`poke`; NapCat's own documentation of it is gone, so this
 * is the common form: `user_id` pokes `target_id`, a group poke has `group_id`), as a message with no words: null for
 * any other notice, a group poke, a poke at someone else or one of this bot's own. Account attribution comes from the
 * envelope, like a message. */
export function pokeFromOneBot(event, { expectedSelfId }) {
  if (event?.post_type !== 'notice' || event.notice_type !== 'notify' || event.sub_type !== 'poke' || event.group_id !== undefined) return null;
  const self = id(event.self_id);
  if (self !== id(expectedSelfId)) throw new Error('UNEXPECTED_ONEBOT_ACCOUNT');
  const sender = id(event.user_id);
  if (sender === self || id(event.target_id) !== self) return null;
  if (!Number.isSafeInteger(event.time) || event.time < 0 || event.time > Math.floor(Number.MAX_SAFE_INTEGER / 1000)) throw new Error('INVALID_ONEBOT_TIME');
  return { authoredText: '', media: [], skippedMedia: 0, poke: true, observation: { eventId: `onebot:v11:poke:${sender}:${event.time}`, streamId: `qq:${self}:private:${sender}`, actorId: `qq:${self}:user:${sender}`, role: 'user', text: '', at: event.time * 1000 } };
}
export function messageFromOneBot(event, { expectedSelfId }) {
  if (!event || typeof event !== 'object' || event.post_type !== 'message') return null;
  const self = id(event.self_id);
  if (self !== id(expectedSelfId)) throw new Error('UNEXPECTED_ONEBOT_ACCOUNT');
  const sender = id(event.user_id);
  if (event.sender?.user_id !== undefined && id(event.sender.user_id) !== sender) throw new Error('CONFLICTING_ONEBOT_SENDER');
  if (sender === self) return null;
  if (!['private', 'group'].includes(event.message_type)) throw new Error('INVALID_ONEBOT_CHANNEL');
  const group = event.message_type === 'group' ? id(event.group_id) : null, messageId = id(event.message_id, true);
  if (!Number.isSafeInteger(event.time) || event.time < 0 || event.time > Math.floor(Number.MAX_SAFE_INTEGER / 1000)) throw new Error('INVALID_ONEBOT_TIME');
  // Pictures and voice beyond MAX_MEDIA are not fetched; `skippedMedia` counts them, so the model is told.
  const media = [], cut = {}; let authoredText, skippedMedia = 0, audio = 0, replyTo = null, unread = null;
  // What the person typed themselves (text segments only: no card title or link, no face name). In a group also who the
  // message mentions (`at` segments: this bot, everyone, other members).
  const mentions = []; let mentionsSelf = false, typed = '';
  if (typeof event.message === 'string') authoredText = event.message; // CQ-looking text remains literal text.
  else if (Array.isArray(event.message)) {
    if (event.message.length > MAX_SEGMENTS) cut.segments = event.message.length;
    // Text segments joined by line breaks; a small face is its name (`[微笑]`) where it stands, not an attachment.
    // A share card is the line `[分享] <title> <link>` (cardText), at most CARD.perMessage of them.
    // A quote (`reply` segment) is only its message id here (the first one); the bridge looks up what it says.
    const pieces = []; let cards = 0;
    for (const [segmentIndex, segment] of event.message.slice(0, MAX_SEGMENTS).entries()) {
      const data = segment?.data;
      if (segment?.type === 'text' && typeof data?.text === 'string') { const said = group ? data.text.replace(MENTION_MARKS, '') : data.text; typed += said + '\n'; pieces.push({ text: said, line: true }); }
      // A mention: of her (not part of the text), of everyone (not a call to her), or of another member (a marked place
      // in the text). Only in a group; an `at` segment anywhere else is ignored as before.
      else if (group && segment?.type === 'at') {
        const target = data?.qq === 'all' ? 'all' : atTarget(data);
        if (target === self) mentionsSelf = true;
        else if (target === 'all') pieces.push({ text: '@全体成员 ' });
        else if (target) { if (!mentions.includes(target) && mentions.length < 16) mentions.push(target); pieces.push({ text: `${MENTION_OPEN}${target}${MENTION_CLOSE} ` }); }
      }
      else if (segment?.type === 'face' && /^\d{1,10}$/.test(String(data?.id))) pieces.push({ text: faceText(String(data.id)) });
      else if (segment?.type === 'record' && mediaFile(data?.file)) { audio++; if (audio > 1) cut.voices = audio - 1; else if (media.length < MAX_MEDIA) media.push({ kind: 'audio', file: data.file, segmentIndex }); else skippedMedia++; }
      else if (segment?.type === 'image' && mediaFile(data?.file)) { if (media.length < MAX_MEDIA) media.push({ kind: 'image', file: data.file, segmentIndex, ...stickerOf(data) }); else skippedMedia++; }
      else if (segment?.type === 'reply') replyTo ??= replyId(data);
      else if ((segment?.type === 'json' || segment?.type === 'xml') && cards < CARD.perMessage) { const shared = cardText(segment.type, data); if (shared) { cards++; pieces.push({ text: shared, line: true }); } else unread ??= segment.type; }
      else if (typeof segment?.type === 'string' && !['text', 'at'].includes(segment.type)) unread ??= segment.type;
    }
    authoredText = pieces.map((piece, index) => (piece.line && pieces[index - 1]?.line ? '\n' : '') + piece.text).join('');
  } else throw new Error('INVALID_ONEBOT_MESSAGE');
  // A group message that only mentions her says nothing else: it is still a message (AT_ONLY stands for it).
  const atOnly = group !== null && mentionsSelf && !authoredText.trim() && !media.length;
  // A private message of which nothing can be read: she is told that one came, so it gets an answer.
  const unreadOnly = group === null && unread !== null && !authoredText && !media.length;
  if (typeof authoredText !== 'string' || authoredText.includes('\0') || !authoredText && !media.length && !atOnly && !unreadOnly) throw new Error('INVALID_ONEBOT_MESSAGE');
  // Longer than MAX_TEXT_CHARS: the start is taken (still the person's own words), the rest left out and told.
  if (authoredText.length > MAX_TEXT_CHARS) { cut.text = authoredText.length; authoredText = authoredText.slice(0, MAX_TEXT_CHARS).replace(/[\uD800-\uDBFF]$/, ''); }
  const placeholder = unreadOnly ? unreadLine(unread) : media.length === 1 ? { audio: '[QQ语音消息]', image: '[QQ图片消息]' }[media[0].kind] : '[QQ附件消息]';
  const anonymous = event.anonymous != null;
  const inGroup = group === null ? { typedText: typeof event.message === 'string' ? event.message : typed } : { groupId: group, messageId, senderName: cardName(event.sender?.card) || cardName(event.sender?.nickname), mentionsSelf, mentions, typedText: typed, anonymous };
  return { authoredText, media, skippedMedia, ...(Object.keys(cut).length ? { inboundCut: cut } : {}), ...(replyTo ? { replyTo } : {}), ...inGroup, observation: { eventId: `onebot:v11:message:${messageId}`, streamId: group ? `qq:${self}:group:${group}` : `qq:${self}:private:${sender}`, actorId: anonymous ? `qq:${self}:anonymous` : `qq:${self}:user:${sender}`, role: anonymous ? 'external' : 'user', text: atOnly ? AT_ONLY : authoredText || placeholder, at: event.time * 1000, ...(!authoredText.trim() ? { origin: 'attachment' } : {}) } };
}
export function observationFromOneBot(event, config) { return messageFromOneBot(event, config)?.observation || null; }
