// Group chat, what only QQ has: mentions of accounts, quotes, voice replies, member lists (the rest:
// capabilities/channels/group.js).
import { GROUP as SHARED, GROUP_RANGES, speaker } from '../channels/group.js';
import { settingsFrom } from '../channels/pacing.js';
import { MENTION_OPEN, MENTION_CLOSE } from './source.js';

/** The shared numbers, and:
 * - voicePerHour: voice messages to one group in an hour; over it the reply is text.
 * - groupConcurrency: group turns running at once, of the bridge's two; the rest stays free for private chat.
 * - memberRefreshMs: how often each enabled group's member list is read again.
 * The member list of a group larger than `maxMembers` is not read. */
export const GROUP = Object.freeze({ ...SHARED, voicePerHour: 3, groupConcurrency: 1, memberRefreshMs: 600000 });
const RANGES = { ...GROUP_RANGES, voicePerHour: [0, 100], groupConcurrency: [1, 2], memberRefreshMs: [10000, 86400000], maxMembers: [2, 200] };
/** The settings with qq-bridge.json's optional `group` overrides; throws on an unknown key or a value out of range. */
export const groupFrom = overrides => settingsFrom(GROUP, RANGES, overrides, 'QQ_CONFIG');

/** `text` with every mention of another member (source.js MENTION_OPEN…MENTION_CLOSE) written as `@card〔label〕`;
 * `who(uid)` gives `{ name, label }` or null for somebody the bridge does not know. Done after `flat`, so the
 * brackets of a label are the bridge's own. */
export function withMentions(text, who) {
  return text.replace(new RegExp(`${MENTION_OPEN}(\\d{1,20})${MENTION_CLOSE}`, 'g'), (_, uid) => { const member = who(uid); return member ? `@${speaker(member)}` : '@某人'; });
}
/** The line put before a group message that quotes another: whose words (her own, or a member's) and what they say. */
export function groupQuoteLine(who, text) {
  return !text || !who ? '［引用了一条消息］' : `［引用 ${who === 'self' ? '你之前说的' : `${speaker(who)} 之前说的`}：${text}］`;
}
