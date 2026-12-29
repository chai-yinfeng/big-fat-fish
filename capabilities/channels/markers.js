// The markers in her reply that never reach a chat: `[表情:词]`, her request for a sticker (sent on a channel that has her
// library; a channel without one takes it out all the same), what imitates the delivery lines of her history, and the mark
// that she says nothing.
import { DECLINE_MARK } from '../conversation/executor.js';

/** She chose to say nothing: the mark anywhere in the reply (full-width brackets too) means nothing is sent. */
export const DECLINED = new RegExp(`[<＜]\\s*${DECLINE_MARK.slice(1, -1)}\\s*[>＞]`, 'u');
/** Safety value, not a style rule: at most this many stickers for one reply; later markers are dropped (logged). */
export const MAX_STICKERS_PER_REPLY = 1;
const MARKER = /\[表情[:：]\s*([^[\]\n]{1,12}?)\s*\]/g;

/** Her reply without `[表情:词]` markers, and the word of the first (null when there is none). */
export function takeStickerMarker(text, log = message => process.stderr.write(message + '\n')) {
  const words = [...text.matchAll(MARKER)].map(match => match[1]).filter(word => word.trim());
  // A reply without a marker is left exactly as written.
  if (!words.length) return { text, word: null };
  if (words.length > MAX_STICKERS_PER_REPLY) log('Sticker markers beyond the per-reply safety value were dropped.');
  const stripped = text.replace(MARKER, '').replace(/[ \t]+\n/g, '\n').replace(/[ \t]{2,}/g, ' ').trim();
  return { text: stripped, word: words[0] ?? null };
}
/** Every `[表情:词]` of her reply as she wrote it, in order (`word` null: no word in it). takeStickerMarker takes all
 * of them out and sends at most the first with a word; the delivery report names each by these exact characters. */
export function stickerMarkers(text) {
  return [...text.matchAll(MARKER)].map(match => ({ marker: match[0], word: match[1].trim() ? match[1] : null }));
}
const ECHO = /[\[［]\s*(?:表情包|送达情况)\s*[:：][^\[\]［］\n]*[\]］]/g;
/** Her text without bracketed pieces that imitate what the executor shows her about delivery (`[表情包：…]`,
 * `[送达情况：…]`; full-width brackets and either colon too): those are lines of her replayed history, never words for
 * the chat. Whole pieces only, and the lines they leave empty; `stripped` says whether anything was taken out. A
 * `[表情包：词]` is not read as a sticker request: what follows the colon in her history is a description, not a word. */
export function stripDeliveryEcho(text) {
  if (!ECHO.test(text)) return { text, stripped: false };
  ECHO.lastIndex = 0;
  return { text: text.replace(ECHO, '').split('\n').map(line => line.replace(/[ \t]{2,}/g, ' ').trimEnd()).filter((line, index, lines) => line.trim() || !index || lines[index - 1].trim()).join('\n').trim(), stripped: true };
}
