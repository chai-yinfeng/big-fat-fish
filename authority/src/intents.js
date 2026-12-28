// Her intents ("打算"): a short to-do she leaves herself about one person, optionally with a Beijing date
// ("把答应的书单发给对方"): something they asked of her, something she promised them, or something that matters a lot to
// them on a fixed date. Only the two prompts say so (capabilities/memory/consolidation.js, the tool remember);
// nothing here judges the kind. Stored like any reviewed memory (no schema change): a memory_items row, collection 'notes',
// kind 'intent', owned by that person and private. The body carries `dueDate` (Beijing YYYY-MM-DD or null),
// `state` ('open' | 'done' | 'expired') and `expiresAt` (ms), fixed when it is written. Nothing here sends a message.

const DAY = 86400000, BEIJING = 8 * 3600000;
export const INTENT = Object.freeze({
  /** Unsettled intents one person may have at a time; a proposal over it is refused (`intent_limit_reached`). */
  openPerPerson: 5,
  /** An intent with a date lapses this many days after that day; one without a date (which consolidation
   * settles, consolidation.js) this many days after it was written, when nothing settled it. */
  graceDays: 3, undatedDays: 90,
  /** Its text. */
  chars: 500,
  /** Intents consolidation may propose from one batch. */
  perBatch: 2,
});
export const INTENT_STATES = ['open', 'done', 'expired'];

/** A Beijing calendar date `YYYY-MM-DD` that exists, or false. */
export function validDueDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const at = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value;
}
/** When an intent written at `at` lapses: the end of its Beijing due day plus the grace days, or INTENT.undatedDays after `at`. */
export function intentExpiresAt(dueDate, at) {
  if (dueDate == null) return at + INTENT.undatedDays * DAY;
  return Date.parse(dueDate + 'T00:00:00Z') - BEIJING + (1 + INTENT.graceDays) * DAY;
}
/** What an intent is at `now`: its stored state, except that an open one past its `expiresAt` has expired. */
export function intentState(entry, now) {
  const state = INTENT_STATES.includes(entry?.state) ? entry.state : 'open';
  return state === 'open' && Number.isFinite(entry?.expiresAt) && now >= entry.expiresAt ? 'expired' : state;
}
/** SQL over memory_items `m`: the row is not an intent, or is one still open at the bound time (one `?` argument: now). */
export const OPEN_INTENT_SQL = "(COALESCE(m.kind,'')<>'intent' OR (json_extract(m.body,'$.state')='open' AND json_extract(m.body,'$.expiresAt')>?))";

// Timed intents (定时任务, the half of what she does on her own that is not her wake-up): an intent with a time of day
// (`timedAt`, Beijing, to the minute; `at` in what is proposed) she promised one person, optionally repeated. At that time a turn is started in that
// person's private chat (initiations.js, kind `timed`). The body carries, besides the fields above: `timedAt` (the time as
// given, `YYYY-MM-DDTHH:MM+08:00`), `repeat` ('once' | 'daily' | 'weekly'), `night` ('stay' | 'rise', only when the time
// falls in her night) and `nextAt` (ms of the occurrence still to come, null once a 'once' one went out). `dueDate` is
// the Beijing day of `nextAt` (of `timedAt` once it went out); one that repeats never lapses (`expiresAt` TIMED.foreverAt).
// Timed intents do not count against INTENT.openPerPerson; they have a fault guard of their own.
// One that is `quiet` (true, else absent) is something to do rather than to say: at its time she does the step and speaks
// only when there is a reason to. Speaking does not end it: a 'once' one stays open until she or the person settles it.
// Of such a one the body also keeps `toldAt` (ms, when the person last heard of it), `failures` (turns in a row that came to
// nothing) and `last` (true: it had come to its end unsettled and was given one more turn, in which she must speak). Any
// timed one may carry `progress` and `progressAt`: how far she got, her own machine record written in a turn of that very
// intent (initiations.js `timedMaintain`), never evidence of anything and never shown to consolidation or the portrait.
const MINUTE = 60000, HOUR = 60 * MINUTE;
export const TIMED = Object.freeze({
  /** Unsettled timed intents one person may have (a fault guard, not a limit she plans by): `timed_limit_reached`. */
  perPerson: 50,
  /** Her own timers (initiations.js `own.timers`), the same kind of guard. */
  selfMax: 50,
  /** An occurrence that could not go out at its time (no bridge asked, the world paused) still goes out this late; later
   * it is closed as `dropped:late` (a 'once' one stays open: she sees it in the next chat). */
  lateMs: 6 * HOUR,
  /** Handed out within this much of its time it is on time: she must say something (a fixed line goes out if she does
   * not); later she may say nothing. */
  onTimeMs: 10 * MINUTE,
  /** Timed turns started a Beijing day, to anybody (a fault guard of its own: it is not her reach-outs' fuse). */
  perDay: 200,
  /** Of a `quiet` one. A turn that failed or could not go out is tried again after `againMs`; from the `failures`th failure
   * in a row the bridge says in a fixed line that it cannot be done. */
  againMs: HOUR, failures: 3,
  /** A 'once' one still unsettled this long before it lapses gets its last turn (noon of its last Beijing day). */
  lastMs: 12 * HOUR,
  /** The soonest next time she may set herself, in a turn of the intent (a time the person names is not held to it). */
  selfMinMs: HOUR,
  /** What she notes of how far she got; longer is refused, never cut. */
  progressChars: 600,
  /** The text of one of her own timers. */
  selfChars: 200,
  repeats: Object.freeze(['once', 'daily', 'weekly']),
  nights: Object.freeze(['stay', 'rise']),
  /** `expiresAt` of one that repeats: it lapses never (until settled or removed). */
  foreverAt: Date.parse('9999-12-31T00:00:00Z'),
});
const PERIOD = { daily: 24 * HOUR, weekly: 7 * 24 * HOUR };
/** A Beijing time to the minute, `YYYY-MM-DDTHH:MM+08:00` (`:00` seconds allowed), as ms; NaN when it is not one that exists. */
export function parseAt(value) {
  const match = typeof value === 'string' ? /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d)(?::00)?\+08:00$/.exec(value) : null;
  if (!match || !validDueDate(match[1])) return NaN;
  return Date.parse(`${match[1]}T${match[2]}:${match[3]}:00+08:00`);
}
/** A time (ms) as the canonical `at`: `YYYY-MM-DDTHH:MM+08:00`. */
export const atText = at => new Date(at + 8 * HOUR).toISOString().slice(0, 16) + '+08:00';
/** The Beijing day of a time (ms). */
export const atDay = at => new Date(at + 8 * HOUR).toISOString().slice(0, 10);
/** The first occurrence of a task set for `at` (ms) that is later than `after`; null for a 'once' one already past. */
export function nextOccurrence(at, repeat, after) {
  if (at > after) return at;
  const period = PERIOD[repeat];
  return period ? at + (Math.floor((after - at) / period) + 1) * period : null;
}
/** The latest occurrence at or before `now`, not before `from` (an occurrence due); null when there is none. */
export function dueOccurrence(at, repeat, from, now) {
  if (from > now) return null;
  const period = PERIOD[repeat];
  return period ? Math.max(from, at + Math.floor((now - at) / period) * period) : from;
}
/** SQL over memory_items `m`: the row is a timed intent (has `timedAt`). */
export const TIMED_SQL = "json_extract(m.body,'$.timedAt') IS NOT NULL";
