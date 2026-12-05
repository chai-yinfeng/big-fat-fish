import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { beijingDay, yuan } from './spend.mjs';

/** Why a call was refused before it ran. `daily_limit` is no longer given (no capability has a daily count limit);
 * it stays readable in the rows and history an older release wrote.
 * `spend_tier`: the daily spend cap refused it. */
export const DENIAL_REASONS = Object.freeze(['daily_limit', 'spend_tier', 'paused', 'quiet_hours', 'cooldown', 'not_configured', 'busy', 'blocked']);
export const HISTORY_DAYS = 90;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const failure = (code, message) => Object.assign(new Error(message), { code });
const invalid = () => failure('INVALID_REQUEST', 'Invalid usage report');

async function readPrivate(file, limit) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > limit) throw new Error('Unsafe gateway file');
    return await handle.readFile('utf8');
  } finally { await handle.close(); }
}
async function writePrivate(file, text) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await fs.open(temporary, 'wx', 0o600); await handle.writeFile(text); await handle.sync(); await handle.close(); handle = undefined;
    await fs.rename(temporary, file);
    const directory = await fs.open(path.dirname(file), 'r'); try { await directory.sync(); } finally { await directory.close(); }
  } finally { await handle?.close(); await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

/**
 * Daily usage ledger (Beijing day): per declared capability, how often it was tried, how it ended,
 * why it was refused, its own units, what it cost and how long it took. It only observes and shows (it
 * refuses nothing: no capability has a daily count limit);
 * money stays with the spend meter (spend.json), and a capability with a `legacyCounter` keeps its
 * daily count where it was (`external(day)` reads it).
 *
 * Files in `directory`: usage-ledger.json (today) and usage-history.jsonl (one line per finished day,
 * the newest HISTORY_DAYS kept). An unreadable or invalid file is started afresh: it never stops the
 * gateway. usage-limits.json (an older release's daily limits) is neither read nor touched.
 */
export function createUsageLedger({ directory, capabilities, external = () => ({}), clock = Date.now }) {
  const stateFile = path.join(directory, 'usage-ledger.json'), historyFile = path.join(directory, 'usage-history.jsonl');
  const declared = new Map(capabilities.map(item => [item.id, item]));
  const emptyRow = () => ({ calls: 0, ok: 0, failed: 0, reserved: 0, denied: {}, units: {}, costMicros: 0, busyMs: 0 });
  const fresh = day => ({ schema: 1, day, rows: {} });
  let state = fresh(beijingDay(clock())), queue = Promise.resolve();
  const serial = operation => { const next = queue.then(operation); queue = next.catch(() => {}); return next; };
  /** One capability's numbers as shown: `used` is the day's count (vision and web: their counter in capability-usage.json). */
  function shown(id, row = emptyRow(), day = state.day) {
    const { meter } = declared.get(id);
    // A capability that takes slots before it runs (sticker, video-frame, a provider operation…) shows the slots taken.
    const used = meter.legacyCounter ? external(day)[id] ?? 0 : Math.max(row.reserved, row.calls);
    return { used, calls: row.calls, ok: row.ok, failed: row.failed, denied: { ...row.denied }, units: { ...row.units }, costMicros: row.costMicros, busyMs: row.busyMs };
  }
  function storedRow(value) {
    if (!object(value) || !['calls', 'ok', 'failed', 'reserved', 'costMicros', 'busyMs'].every(key => count(value[key])) || !object(value.denied) || !object(value.units)) return null;
    return {
      ...emptyRow(), ...Object.fromEntries(['calls', 'ok', 'failed', 'reserved', 'costMicros', 'busyMs'].map(key => [key, value[key]])),
      denied: Object.fromEntries(Object.entries(value.denied).filter(([reason, n]) => DENIAL_REASONS.includes(reason) && count(n))),
      units: Object.fromEntries(Object.entries(value.units).filter(([, n]) => typeof n === 'number' && Number.isFinite(n) && n >= 0)),
    };
  }
  async function historyLines() {
    try { return (await readPrivate(historyFile, 1048576)).split('\n').flatMap(line => { try { const value = JSON.parse(line); return object(value) && typeof value.day === 'string' && object(value.rows) ? [value] : []; } catch { return []; } }); }
    catch { return []; }
  }
  /** A new Beijing day: the finished day becomes one history line, today starts empty. */
  async function roll() {
    const day = beijingDay(clock());
    if (state.day === day) return;
    const finished = state;
    state = fresh(day);
    const rows = Object.fromEntries([...declared.keys()].map(id => [id, shown(id, finished.rows[id], finished.day)]).filter(([, row]) => row.used || row.calls || Object.keys(row.denied).length));
    if (!Object.keys(rows).length) return;
    const lines = [...(await historyLines()).filter(line => line.day !== finished.day), { day: finished.day, rows }].slice(-HISTORY_DAYS);
    await writePrivate(historyFile, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  }
  /** Apply `change(row)` to today's row of `id` and persist. */
  async function update(id, change) {
    // A day that cannot be archived still starts: counting today matters more than yesterday's line.
    await roll().catch(() => {});
    const row = state.rows[id] ?? emptyRow(), result = change(row);
    state = { ...state, rows: { ...state.rows, [id]: row } };
    await writePrivate(stateFile, JSON.stringify(state));
    return result;
  }
  function entryOf(input) {
    const { outcome, reason, units = {}, busyMs = 0, costMicros = 0 } = input;
    if (!['ok', 'failed', 'denied'].includes(outcome) || (outcome === 'denied' ? !DENIAL_REASONS.includes(reason) : reason !== undefined)
      || !count(busyMs) || busyMs > 86400000 || !count(costMicros) || !object(units)
      || Object.values(units).some(value => typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1e7)) throw invalid();
    return { outcome, reason, units, busyMs, costMicros };
  }
  function record(id, input) {
    if (!declared.has(id) || !object(input)) return Promise.reject(invalid());
    let entry; try { entry = entryOf(input); } catch (error) { return Promise.reject(error); }
    if (Object.keys(entry.units).some(unit => !declared.get(id).meter.units.includes(unit))) return Promise.reject(invalid());
    return serial(() => update(id, row => {
      if (entry.outcome === 'denied') { row.denied[entry.reason] = (row.denied[entry.reason] ?? 0) + 1; return; }
      row.calls++; row[entry.outcome]++; row.busyMs += entry.busyMs; row.costMicros += entry.costMicros;
      for (const [unit, value] of Object.entries(entry.units)) row.units[unit] = Math.round(((row.units[unit] ?? 0) + value) * 1000) / 1000;
    }));
  }
  /** One of today's slots of `id`: counted, never refused. */
  const slot = id => serial(() => update(id, row => { row.reserved++; }));
  const view = () => ({
    day: state.day, timezone: 'Asia/Shanghai',
    rows: [...declared.values()].map(({ id, title, meter }) => {
      const { costMicros, ...row } = shown(id, state.rows[id]);
      return { id, title, kind: meter.kind, unit: meter.unit, ...row, costYuan: yuan(costMicros), spendCategory: meter.spendCategory };
    }),
  });
  return {
    async start() {
      try {
        const stored = JSON.parse(await readPrivate(stateFile, 262144));
        if (stored?.schema === 1 && typeof stored.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(stored.day) && object(stored.rows)) {
          // A row of a capability this release does not declare (a newer release counted it before a rollback) is kept
          // for the day, unseen: its count and daily slots are still there when that release runs again.
          state = { schema: 1, day: stored.day, rows: Object.fromEntries(Object.entries(stored.rows).map(([id, row]) => [id, storedRow(row)]).filter(([, row]) => row)) };
        }
      } catch {}
      await serial(() => roll().catch(() => {}));
    },
    /** Counted by the gateway itself at its own exits. `costMicros` is what the spend meter charged. */
    record,
    /** What another process reports about a capability it runs (`source: 'reported'`); it cannot report money. */
    report(input) {
      if (!object(input) || Object.keys(input).some(key => !['capability', 'outcome', 'reason', 'units', 'busyMs'].includes(key)) || declared.get(input.capability)?.meter.source !== 'reported') return Promise.reject(invalid());
      const { capability, ...entry } = input;
      return record(capability, entry);
    },
    /** Take one of today's slots of a reported capability (counted before it runs; never refused). */
    reserve(id) {
      if (declared.get(id)?.meter.source !== 'reported') return Promise.reject(invalid());
      return slot(id);
    },
    /** The same slot for a capability the gateway runs at its own exit (a provider adapter's operation). */
    take(id) {
      if (declared.get(id)?.meter.source !== 'gateway' || declared.get(id).meter.legacyCounter) return Promise.reject(invalid());
      return slot(id);
    },
    status: () => serial(async () => { await roll().catch(() => {}); return view(); }),
    /** The newest `days` finished days, newest first. */
    history(days = 7) {
      if (!Number.isSafeInteger(days) || days < 1 || days > HISTORY_DAYS) return Promise.reject(failure('INVALID_REQUEST', 'Invalid usage history request'));
      return serial(async () => {
        await roll().catch(() => {});
        const lines = (await historyLines()).slice(-days).reverse();
        return { timezone: 'Asia/Shanghai', days: lines.map(line => ({ day: line.day, rows: Object.fromEntries(Object.entries(line.rows).filter(([id, row]) => declared.has(id) && object(row)).map(([id, { costMicros, ...row }]) => [id, { ...row, costYuan: yuan(count(costMicros) ? costMicros : 0) }])) })) };
      });
    },
    close: () => queue,
  };
}
