/** Her own stickers on QQ (K4, K7, K8 of the stickers design): she writes `[表情:词]` in a reply, the bridge takes the
 * marker out of the text and asks the content service for a library sticker close to the word, sent as a message of
 * its own after her last text message. */

// How she is told to use it is part of QQ's channel declaration (capabilities/channels/qq/manifest.js `prompt`).
/** How many of her latest replies the frequency line counts. */
export const RECENT_REPLIES = 10;
/** "收下这个" refers to the last picture of the owner's own conversation at most this long ago. */
export const KEEP_WINDOW_MS = 10 * 60000;
/** Safety value: at most this many pictures (the latest of the window) for one "收下这些". */
export const MAX_KEEP_PER_REQUEST = 10;
/** The owner asking her to keep a picture: a short message saying 收下这个 / 收下这张 / 收下它. */
export function asksToKeep(text) {
  return typeof text === 'string' && [...text].length <= 40 && /收下(?:这个|这张|它)/.test(text);
}
/** The owner asking her to keep the pictures sent lately: a short message such as 这些都收下 / 把刚才的都收了 /
 * 收下这几张. It names several pictures, so 收下它 stays the one picture of asksToKeep and 我都收了 is nothing. */
export function asksToKeepMany(text) {
  if (typeof text !== 'string' || [...text].length > 40) return false;
  const these = '(?:这些|这几张|这几个|刚才的|刚刚的|刚发的|上面的|它们|全部|所有)';
  return new RegExp(`收下${these}|${these}(?:图|图片|表情|表情包)?(?:都|全|全都|全部)?收(?:下|了|进)|^\\s*(?:都|全|全都|全部)收下`).test(text);
}
/** The fact line about how often she sent a sticker lately (soft: whether to send one is hers to judge). */
export function frequencyLine(recent) {
  if (!recent?.length) return '';
  return `\n[渠道事实：你最近 ${recent.length} 条回复里发过 ${recent.filter(Boolean).length} 次表情包。]`;
}
