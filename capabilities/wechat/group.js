// WeChat groups: pure functions and default numbers; the bridge (bridge.js) does the rest. A group has no stable id
// on the screen, only its title, and a member only a nickname: both are turned into fixed opaque codes here.
// Every number is a default; wechat-bridge.json may override any of them under an optional `group` object (checked by
// `groupFrom`; the bridge refuses to start on a bad value). No release writes that key.
import { createHash } from 'node:crypto';
import { GROUP as SHARED, GROUP_RANGES } from '../channels/group.js';
import { settingsFrom } from '../channels/pacing.js';

/** The shared numbers (capabilities/channels/group.js says what each means), and the heartbeat:
 * - heartbeatMinNew: lines nobody called her with, new since her last turn and since the group's last heartbeat,
 *   before a heartbeat may run.
 * - heartbeatIntervalMs: at least this long between two heartbeats of one group.
 * - heartbeatPerHour / heartbeatPerDay: heartbeats of one group in an hour / a Beijing day (0: none). */
export const GROUP = Object.freeze({ ...SHARED, heartbeatMinNew: 3, heartbeatIntervalMs: 180000, heartbeatPerHour: 6, heartbeatPerDay: 40 });
const RANGES = { ...GROUP_RANGES, maxMembers: [2, 500], heartbeatMinNew: [1, 50], heartbeatIntervalMs: [30000, 86400000], heartbeatPerHour: [0, 60], heartbeatPerDay: [0, 1000] };
/** How often the bridge looks whether a heartbeat is due (not configurable). */
export const HEARTBEAT_CHECK_MS = 30000;
/** The settings with wechat-bridge.json's optional `group` overrides; throws on an unknown key or a value out of range. */
export const groupFrom = overrides => settingsFrom(GROUP, RANGES, overrides, 'WECHAT_CONFIG');

const digest = value => createHash('sha256').update(value).digest('hex');
/** A title or nickname as it is compared: NFKC, no control or format characters, spaces collapsed, trimmed. Case is
 * kept (WeChat keeps it). */
export const normal = value => String(value ?? '').normalize('NFKC').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim();
export const MAX_TITLE_CHARS = 64, MAX_NICK_CHARS = 64;
/** The fixed opaque code of a group: from its normalized title (the screen shows nothing else). Two groups with the
 * same title are one group here; a renamed group is a new one. 16 hex digits: two different titles share a code with
 * odds of about one in 10^19 per pair; the bridge still checks (a code it has seen with another title is dropped). */
export const groupCode = title => digest(`wechat-group\0${normal(title)}`).slice(0, 16);
export const groupStream = code => `wechat:group:${code}`;
export const GROUP_STREAM = /^wechat:group:([0-9a-f]{16})$/;
/** A member's actor: from the group's code and the normalized nickname (no account is shown in a group). A changed
 * nickname is a new member; the same nickname in another group is another actor. */
export const memberActor = (code, nickname) => `wechat:member:${code}:${digest(`${code}\0${normal(nickname)}`).slice(0, 16)}`;
/** A nickname as she sees it on a line (untrusted, like a QQ card): no brackets of any kind, at most 12 characters. */
export const cardOf = nickname => [...normal(nickname).replace(/[[\]［］【】〔〕〖〗「」『』《》〈〉<>＜＞(){}（）｛｝]/gu, '')].slice(0, 12).join('').trim();
/** The head of a heartbeat's text (in place of capabilities/channels/group.js `groupHead`): nobody called her. */
export const HEARTBEAT_HEAD = '[群聊 · 下面是你上次说话之后群里的几句，没有人叫你]';

/** Whether a heartbeat of one group is due now: null when it is, otherwise the first condition that holds it back.
 * `group`: { pending (new uncalled lines since her last turn or the last heartbeat), lastHeartbeatAt, busy (a call is
 * queued or running) }; `hour` / `day`: heartbeats of this group in the last hour / this Beijing day. */
export function heartbeatHeld({ pending, lastHeartbeatAt, busy }, { hour, day }, settings, now) {
  if (busy) return 'busy';
  if (pending < settings.heartbeatMinNew) return 'quiet';
  if (now - lastHeartbeatAt < settings.heartbeatIntervalMs) return 'interval';
  if (hour >= settings.heartbeatPerHour) return 'perHour';
  if (day >= settings.heartbeatPerDay) return 'perDay';
  return null;
}
