// Ceiling record: where a fixed limit cut, skipped or dropped something, so a limit that is reached is seen rather than
// silent. Only the limit's name (a fixed short code below), how often and when it was last reached, per Beijing day;
// never any text, person, account or file name. The process that meets a limit also writes one line of its own log
// with the name and the numbers (lengths, counts). Authority records its own; a bridge or conversation executor
// reports with its capability credential (`POST /v1/ceilings/hit`), the memory worker with its maintenance credential
// (`POST /v1/maintenance/ceilings/hit`), the content service with the list of untold jobs it is asked for; a name outside that party's list is refused. A failed report changes nothing.
// Storage (no schema change): the metadata key 'ceilings', `{ days: { 'YYYY-MM-DD': { name: { count, lastAt } } } }`,
// the newest CEILING_DAYS Beijing days. The console reads it (`GET /ceilings`, operator, read-only).
import { beijingDay } from './wake.js';

export const CEILINGS_KEY = 'ceilings';
/** Beijing days kept. */
export const CEILING_DAYS = 7;
/** Every name, by who may report it. */
export const CEILINGS = Object.freeze({
  // Met inside Authority.
  authority: Object.freeze([
    'context.profile', 'context.profile_pinned', 'context.portrait', 'context.continuation', 'context.window_gap',
    // A person's relations that did not fit their standing profile; people or facts left out of the relations input.
    'context.relations', 'relations.input',
    // A persona document longer than a request of the memory worker takes (consolidation.js `nightPersona`).
    'consolidation.persona',
    'consolidation.input_line', 'consolidation.known_keys', 'consolidation.known_intents', 'consolidation.items',
    'diary.input', 'reflection.input', 'wake.essays', 'wake.card_digests',
    // Videos she starts on her own: a wake-up's one, the day's fault guard.
    'wake.videos', 'wake.videos_day',
    'morning.line', 'morning.summary_input', 'morning.summary',
    // Timed turns a Beijing day (intents.js TIMED.perDay, a fault guard).
    'timed.per_day',
  ]),
  // Met by the memory worker (capabilities/memory).
  maintenance: Object.freeze([
    'consolidation.summary', 'consolidation.feeling', 'consolidation.facts', 'consolidation.intents', 'consolidation.malformed',
    'consolidation.malformed_ops', 'consolidation.ops', 'consolidation.portrait_ops',
    'memory.persona', 'memory.material',
  ]),
  // Met by the content service: it is asked, it never calls (its answer to `pending`, server.js `untoldJobs`). The bounds
  // of one task handed over in a chat (capabilities/providers/task/limits.js).
  content: Object.freeze(['task.run_time', 'task.model_calls', 'task.input_uncached', 'task.input_total', 'task.output', 'task.work_size']),
  // Met by a channel's bridge or conversation executor.
  channel: Object.freeze([
    'qq.group_line', 'qq.stream_queue', 'qq.inbound_text', 'qq.inbound_segments', 'qq.inbound_voice', 'qq.inbound_unreadable', 'qq.newer_retries',
    'wechat.group_line', 'wechat.ocr_text', 'wechat.stream_queue', 'wechat.newer_retries', 'wechat.night_content', 'workspace.state', 'conversation.tool_results', 'conversation.window',
    // The workshop (capabilities/workshop/limits.js): pieces a day, what is handed in, one piece's time and work directory, what is taken back.
    'workshop.per_day', 'workshop.input', 'workshop.run_time', 'workshop.work_size', 'workshop.product',
  ]),
});
export const CEILING_NAMES = Object.freeze([...CEILINGS.authority, ...CEILINGS.maintenance, ...CEILINGS.content, ...CEILINGS.channel]);

const read = store => {
  const row = store.db.prepare('SELECT value FROM metadata WHERE key=?').get(CEILINGS_KEY);
  try { const value = row ? JSON.parse(row.value) : null; return value && typeof value.days === 'object' && value.days ? value : { days: {} }; } catch { return { days: {} }; }
};

/** One hit of `name` at `at`: counted under its Beijing day; days past the newest CEILING_DAYS are dropped. */
export function recordCeiling(store, name, at) {
  const all = read(store), day = beijingDay(at), today = all.days[day] ?? {};
  const row = today[name] ?? { count: 0, lastAt: 0 };
  all.days[day] = { ...today, [name]: { count: row.count + 1, lastAt: Math.max(row.lastAt, at) } };
  for (const old of Object.keys(all.days).sort().slice(0, -CEILING_DAYS)) delete all.days[old];
  store.db.prepare('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(CEILINGS_KEY, JSON.stringify(all));
}

/** The console's view: every name ever recorded in the kept days, today's count, the kept days' count and the last time. */
export function ceilingsView(store, now) {
  const all = read(store), today = beijingDay(now), rows = new Map();
  for (const [day, names] of Object.entries(all.days)) for (const [name, row] of Object.entries(names)) {
    if (!CEILING_NAMES.includes(name)) continue;
    const seen = rows.get(name) ?? { name, today: 0, days: 0, lastAt: 0 };
    seen.days += row.count; if (day === today) seen.today += row.count; seen.lastAt = Math.max(seen.lastAt, row.lastAt);
    rows.set(name, seen);
  }
  return { day: today, keptDays: CEILING_DAYS, rows: [...rows.values()].sort((a, b) => b.lastAt - a.lastAt).map(row => ({ ...row, lastAt: new Date(row.lastAt).toISOString() })) };
}

/** A log line: the name and its numbers only (`{ skipped: 3, budget: 1500 }`). */
export function ceilingLine(name, numbers = {}) {
  const parts = Object.entries(numbers).filter(([key, value]) => /^[A-Za-z]+$/.test(key) && Number.isFinite(value)).map(([key, value]) => `${key}=${value}`);
  return `ceiling reached: ${name}${parts.length ? ' ' + parts.join(' ') : ''}`;
}

/** For a bridge or a conversation executor: one log line (`log`), and the name reported over its capability
 * credential (`authority`, an AuthorityClient) without waiting; a report that fails changes nothing. */
export function reportCeiling(authority, log, name, numbers) {
  try { log?.(ceilingLine(name, numbers)); } catch {}
  try { Promise.resolve(authority?.ceilingHit?.({ name })).catch(() => {}); } catch {}
}
