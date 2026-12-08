import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { SPEND_CATEGORIES } from '../capabilities/providers/index.js';

// Money is kept in integer micro-yuan (1 CNY = 1e6) to avoid float drift.
const MICROS = 1_000_000;
const BEIJING_MS = 8 * 3600000; // Asia/Shanghai has no DST; independent of the host TZ.
const DAY_MS = 24 * 3600000;
/** Token numbers are kept for this many Beijing days, today included. */
export const TOKEN_DAYS = 7;
// The spend categories come from the capability declarations (capabilities/providers/index.js: SPEND_CATEGORIES),
// e.g. `proactive`: the chat completions of a run she starts herself; `activity`: model work for something she does
// besides talking. They are only counted apart: the one daily cap stops all of them at once.
/** Categories no declaration is charged to yet. `generation`: what a provider adapter makes (model-gateway/providers.mjs:
 * pictures, video, converted voice); reserved here until a declaration for picture generation claims it. */
export const RESERVED_CATEGORIES = Object.freeze(['generation']);
export const CATEGORIES = Object.freeze([...SPEND_CATEGORIES.map(row => row.category), ...RESERVED_CATEGORIES]);
export const DEFAULT_SPEND_SETTINGS = Object.freeze({ dailyCapYuan: 5 });
/** The opaque tag Authority gives a person for the day (what their spend is counted under); the gateway knows nothing else of them. */
export const PERSON_TAG = /^[A-Za-z0-9_-]{22}$/;
// The most tags a day's state keeps (about 40 people at most use this): the state file stays small enough to be read.
const MAX_TAGS = 256;
const days = (first, count) => Array.from({ length: count }, (_, i) => new Date(Date.parse(first + 'T00:00:00Z') + i * 86400000).toISOString().slice(0, 10));
/** Chinese statutory holidays (the days off) from the State Council General Office notices.
 * DeepSeek bills them off-peak all day. Make-up working days are Saturdays/Sundays, which the
 * price page keeps off-peak, so they need no entry. A year without data gets no holiday
 * discount (weekdays at peak price): the cap can only trigger early, never late. */
export const CN_HOLIDAYS = Object.freeze({
  // 国办发明电〔2025〕7号 (2025-11-04): 元旦, 春节, 清明, 劳动节, 端午, 中秋, 国庆.
  2026: [...days('2026-01-01', 3), ...days('2026-02-15', 9), ...days('2026-04-04', 3), ...days('2026-05-01', 5), ...days('2026-06-19', 3), ...days('2026-09-25', 3), ...days('2026-10-01', 7)],
  // 国办发明电〔2026〕10号 (2026-11-05).
  2027: [...days('2027-01-01', 3), ...days('2027-02-05', 9), ...days('2027-04-03', 3), ...days('2027-05-01', 5), '2027-06-09', '2027-09-15', ...days('2027-10-01', 7)],
});
const HOLIDAYS = Object.values(CN_HOLIDAYS).flat();
/** DeepSeek official prices (CNY per 1M tokens; web per call), verified 2026-11-10 at
 * https://api-docs.deepseek.com/zh-cn/quick_start/pricing — peak is Beijing time
 * Mon–Fri 09:00–12:00 and 14:00–18:00 except Chinese statutory holidays; every other
 * time (weekends and holidays all day) is off-peak at half price. Holidays are the
 * dates in `offPeakDates`. Vision has no separate price; it is charged per call at a
 * conservative estimate. */
export const DEFAULT_PRICING = Object.freeze({
  schema: 1, currency: 'CNY', source: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing', verifiedAt: '2026-11-10',
  peak: { weekdays: [1, 2, 3, 4, 5], windows: [['09:00', '12:00'], ['14:00', '18:00']], offPeakDates: HOLIDAYS },
  models: {
    'deepseek-flash': { peak: { cacheHit: 0.04, cacheMiss: 2, output: 8 }, offPeak: { cacheHit: 0.02, cacheMiss: 1, output: 4 } },
    'deepseek-v4-pro': { peak: { cacheHit: 0.3, cacheMiss: 9, output: 27 }, offPeak: { cacheHit: 0.15, cacheMiss: 4.5, output: 13.5 } },
  },
  perCall: { web: 0.005, vision: 0.01 },
});
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const price = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 10000;
const hhmm = value => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/.test(value);
const minutes = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
export const beijingDay = ms => new Date(ms + BEIJING_MS).toISOString().slice(0, 10);
export const yuan = micros => Math.round(micros) / MICROS;

export function validPricing(value) {
  if (!object(value) || value.schema !== 1 || !object(value.peak) || !object(value.models) || !object(value.perCall)) return false;
  const { weekdays, windows, offPeakDates = [] } = value.peak;
  if (!Array.isArray(weekdays) || weekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6)) return false;
  if (!Array.isArray(windows) || windows.length > 12 || windows.some(w => !Array.isArray(w) || w.length !== 2 || !hhmm(w[0]) || !hhmm(w[1]) || minutes(w[0]) >= minutes(w[1]))) return false;
  if (!Array.isArray(offPeakDates) || offPeakDates.length > 400 || offPeakDates.some(d => typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d))) return false;
  const models = Object.entries(value.models);
  if (!models.length || models.some(([, m]) => !object(m) || ['peak', 'offPeak'].some(w => !object(m[w]) || !['cacheHit', 'cacheMiss', 'output'].every(k => price(m[w][k]))))) return false;
  return ['web', 'vision'].every(k => price(value.perCall[k]));
}
/** Missing file → verified defaults are written; unreadable/invalid file → every hour at peak price. */
function fallbackPricing() {
  const models = Object.fromEntries(Object.entries(DEFAULT_PRICING.models).map(([id, m]) => [id, { peak: m.peak, offPeak: m.peak }]));
  return { ...DEFAULT_PRICING, models };
}
export function isPeak(pricing, ms) {
  const local = new Date(ms + BEIJING_MS), day = local.toISOString().slice(0, 10), minute = local.getUTCHours() * 60 + local.getUTCMinutes();
  if ((pricing.peak.offPeakDates || []).includes(day) || !pricing.peak.weekdays.includes(local.getUTCDay())) return false;
  return pricing.peak.windows.some(([from, to]) => minute >= minutes(from) && minute < minutes(to));
}
function modelPrices(pricing, model) {
  if (pricing.models[model]) return pricing.models[model];
  // Unknown model: the most expensive configured entry.
  return Object.values(pricing.models).sort((a, b) => b.peak.output - a.peak.output)[0];
}
/** Token usage from a DeepSeek response; output includes reasoning tokens. */
export function parseUsage(value) {
  if (!object(value)) return null;
  const n = key => Number.isSafeInteger(value[key]) && value[key] >= 0 ? value[key] : null;
  const prompt = n('prompt_tokens'), hit = n('prompt_cache_hit_tokens'), miss = n('prompt_cache_miss_tokens');
  let output = n('completion_tokens');
  const reasoning = object(value.completion_tokens_details) && Number.isSafeInteger(value.completion_tokens_details.reasoning_tokens) ? value.completion_tokens_details.reasoning_tokens : 0;
  if (output === null && prompt === null && hit === null && miss === null) return null;
  if (output === null) output = reasoning;
  const cacheHit = hit ?? 0, cacheMiss = miss ?? Math.max(0, (prompt ?? 0) - cacheHit);
  return { cacheHit, cacheMiss, output, reasoning };
}
export function usageCost(pricing, model, usage, at) {
  const p = modelPrices(pricing, model)[isPeak(pricing, at) ? 'peak' : 'offPeak'];
  // tokens × (CNY per 1M tokens) = micro-yuan.
  return Math.ceil(usage.cacheHit * p.cacheHit + usage.cacheMiss * p.cacheMiss + usage.output * p.output);
}
/** Conservative pre-call estimate: one token per prompt character at the miss price, plus max output. */
export function chatEstimate(pricing, model, body, maxTokens, at) {
  const p = modelPrices(pricing, model)[isPeak(pricing, at) ? 'peak' : 'offPeak'];
  const chars = JSON.stringify([body.messages ?? [], body.tools ?? []]).length;
  return Math.ceil(chars * p.cacheMiss + maxTokens * p.output);
}
/** The settings file's one field this release reads. Fields an older release wrote (its tier and person-share
 * percentages) are left in the file untouched and ignored. */
export function validSpendSettings(value) {
  return object(value) && typeof value.dailyCapYuan === 'number' && Number.isFinite(value.dailyCapYuan) && value.dailyCapYuan >= 0.01 && value.dailyCapYuan <= 1000;
}
/** Passes body bytes through unchanged while reading `usage` from SSE `data:` lines or a JSON body. */
export function usageTap(streaming, onUsage) {
  const decoder = new StringDecoder('utf8'), whole = [];
  let buffer = '', size = 0;
  const scan = line => {
    if (!line.startsWith('data:') || !line.includes('"usage"')) return;
    try { const value = JSON.parse(line.slice(5)); if (object(value?.usage)) onUsage(value.usage); } catch {}
  };
  return new Transform({
    transform(chunk, _encoding, callback) {
      if (streaming) {
        buffer += decoder.write(chunk);
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) { scan(buffer.slice(0, index).trim()); buffer = buffer.slice(index + 1); }
        if (buffer.length > 1048576) buffer = '';
      } else if (size <= 2 * 1048576) { size += chunk.length; whole.push(chunk); }
      callback(null, chunk);
    },
    flush(callback) {
      if (streaming) scan((buffer + decoder.end()).trim());
      else if (size <= 2 * 1048576) { try { const value = JSON.parse(Buffer.concat(whole).toString('utf8')); if (object(value?.usage)) onUsage(value.usage); } catch {} }
      callback();
    },
  });
}
async function readPrivate(file) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 65536) throw new Error('Unsafe gateway file');
    return JSON.parse(await handle.readFile('utf8'));
  } finally { await handle.close(); }
}
async function writePrivate(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await fs.open(temporary, 'wx', 0o600); await handle.writeFile(JSON.stringify(value, null, 2)); await handle.sync(); await handle.close(); handle = undefined;
    await fs.rename(temporary, file);
    const directory = await fs.open(path.dirname(file), 'r'); try { await directory.sync(); } finally { await directory.close(); }
  } finally { await handle?.close(); await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}
const budgetError = () => Object.assign(new Error('The daily capability budget is exhausted'), { code: 'BUDGET_EXHAUSTED' });

/**
 * Daily spend meter (Beijing day). Reserve an estimate before a provider call, settle
 * after it (unreported usage charges the reservation). One limit: below 100% of the daily cap everything runs; from
 * 100% on every reservation is refused (BUDGET_EXHAUSTED) until the Beijing day ends.
 * A call reserved for a person (their tag) is also counted under it, for the operator to see who used what; it is
 * never refused for that.
 * It also adds up the day's reported chat token usage (measurement only: never used for the cap), in all and by spend
 * category, and keeps those numbers of the TOKEN_DAYS - 1 Beijing days before (`history`; days with nothing are absent).
 */
export function createSpendMeter({ stateFile, settingsFile, pricingFile, clock = Date.now }) {
  // `storedSettings`: the settings file as read, older releases' fields and all; a change is written over it, so a
  // release rolled back to still finds its own fields.
  let settings = { ...DEFAULT_SPEND_SETTINGS }, storedSettings = {}, pricing = DEFAULT_PRICING, pricingSource = 'default', queue = Promise.resolve();
  const TOKENS = ['requests', 'cacheHit', 'cacheMiss', 'output', 'reasoning'];
  const noTokens = () => Object.fromEntries(TOKENS.map(key => [key, 0]));
  const validTokens = value => object(value) && TOKENS.every(k => Number.isSafeInteger(value[k]) && value[k] >= 0);
  const keptTokens = value => validTokens(value) ? Object.fromEntries(TOKENS.map(k => [k, value[k]])) : noTokens();
  // By category: only known categories with valid numbers are kept (anything else, from an older or damaged file, is dropped).
  const keptBy = value => Object.fromEntries(Object.entries(object(value) ? value : {}).filter(([category, tokens]) => CATEGORIES.includes(category) && validTokens(tokens)).map(([category, tokens]) => [category, keptTokens(tokens)]));
  const add = (tokens, usage) => ({ requests: tokens.requests + 1, cacheHit: tokens.cacheHit + usage.cacheHit, cacheMiss: tokens.cacheMiss + usage.cacheMiss, output: tokens.output + usage.output, reasoning: tokens.reasoning + usage.reasoning });
  /** The days kept before `day`: the TOKEN_DAYS - 1 before it at most, oldest first. */
  const recent = (history, day) => { const from = beijingDay(Date.parse(`${day}T00:00:00+08:00`) - (TOKEN_DAYS - 1) * DAY_MS); return history.filter(entry => entry.day >= from && entry.day < day).slice(-(TOKEN_DAYS - 1)); };
  const fresh = day => ({ schema: 1, day, spentMicros: 0, reservedMicros: 0, byTier: Object.fromEntries(CATEGORIES.map(c => [c, 0])), calls: 0, unreported: 0, tokens: noTokens(), tokensBy: {}, history: [], byPerson: {} });
  let state = fresh(beijingDay(clock()));
  const reservations = new Map();
  const serial = operation => { const next = queue.then(operation); queue = next.catch(() => {}); return next; };
  function roll() {
    const day = beijingDay(clock());
    // In-flight reservations from the previous day are carried into (and settle in) the new day.
    if (state.day !== day) {
      // The day's token numbers go into the history (when it had any).
      const history = recent([...state.history, ...(state.tokens.requests ? [{ day: state.day, tokens: state.tokens, tokensBy: state.tokensBy }] : [])], day);
      state = { ...fresh(day), reservedMicros: [...reservations.values()].reduce((sum, r) => sum + r.amount, 0), history };
      for (const { person, amount } of reservations.values()) count(person, amount);
    }
  }
  /** Adds to (or takes from) what is counted under a tag: spent, with what is held for calls in flight. */
  function count(person, micros) {
    if (!person || !Object.hasOwn(state.byPerson, person) && Object.keys(state.byPerson).length >= MAX_TAGS) return;
    state = { ...state, byPerson: { ...state.byPerson, [person]: Math.max(0, (state.byPerson[person] ?? 0) + micros) } };
  }
  const percent = () => (state.spentMicros + state.reservedMicros) / (settings.dailyCapYuan * MICROS) * 100;
  const exhausted = () => percent() >= 100;
  async function loadPricing() {
    // A price file written before the holiday data existed (offPeakDates: []) still gets the built-in holidays.
    const withHolidays = value => ({ ...value, peak: { ...value.peak, offPeakDates: [...new Set([...(value.peak.offPeakDates || []), ...HOLIDAYS])] } });
    try { const value = await readPrivate(pricingFile); if (validPricing(value)) { pricing = withHolidays(value); pricingSource = 'file'; } else { pricing = fallbackPricing(); pricingSource = 'fallback'; } }
    catch (error) {
      if (error.code !== 'ENOENT') { pricing = fallbackPricing(); pricingSource = 'fallback'; return; }
      pricing = DEFAULT_PRICING; pricingSource = 'default';
      await writePrivate(pricingFile, DEFAULT_PRICING).catch(() => {});
    }
  }
  return {
    async start() {
      try {
        const stored = await readPrivate(settingsFile);
        if (validSpendSettings(stored)) { settings = { dailyCapYuan: stored.dailyCapYuan }; storedSettings = stored; }
      }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      try {
        const stored = await readPrivate(stateFile);
        if (stored?.schema === 1 && typeof stored.day === 'string' && ['spentMicros', 'reservedMicros', 'calls', 'unreported'].every(k => Number.isSafeInteger(stored[k]) && stored[k] >= 0) && object(stored.byTier)) {
          // A reservation held across a restart is charged: its call may have been billed.
          // A state file from a release without token totals starts them at zero.
          const tokens = keptTokens(stored.tokens), tokensBy = keptBy(stored.tokensBy);
          const history = recent((Array.isArray(stored.history) ? stored.history : []).filter(entry => object(entry) && typeof entry.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(entry.day) && validTokens(entry.tokens))
            .map(entry => ({ day: entry.day, tokens: keptTokens(entry.tokens), tokensBy: keptBy(entry.tokensBy) })), stored.day);
          // A tag's number already holds what was in flight for it.
          const byPerson = Object.fromEntries(Object.entries(object(stored.byPerson) ? stored.byPerson : {}).filter(([tag, micros]) => PERSON_TAG.test(tag) && Number.isSafeInteger(micros) && micros >= 0).slice(0, MAX_TAGS));
          state = { ...fresh(stored.day), ...stored, spentMicros: stored.spentMicros + stored.reservedMicros, reservedMicros: 0, byTier: { ...fresh(stored.day).byTier, ...stored.byTier }, tokens, tokensBy, history, byPerson };
        }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      roll();
      await loadPricing();
    },
    status() {
      roll();
      return {
        day: state.day, timezone: 'Asia/Shanghai', spentYuan: yuan(state.spentMicros), reservedYuan: yuan(state.reservedMicros), capYuan: settings.dailyCapYuan,
        // `tier`: `normal` below the cap, `exhausted` from 100% on (everything paid is refused).
        percent: Math.round(percent() * 10) / 10, tier: exhausted() ? 'exhausted' : 'normal',
        byTier: Object.fromEntries(CATEGORIES.map(c => [c, yuan(state.byTier[c] ?? 0)])), calls: state.calls, unreportedUsage: state.unreported,
        // The declared categories, each with the capabilities charged to it (the console's spend card: one line each).
        categories: SPEND_CATEGORIES.map(row => ({ category: row.category, capabilities: row.capabilities.map(({ id, title }) => ({ id, title })) })),
        window: isPeak(pricing, clock()) ? 'peak' : 'offPeak', pricing: pricingSource,
        // Today's chat-completion token totals as the provider reported them (`requests` = responses that
        // reported usage; `reasoning` is part of `output`). Cache hit rate = cacheHit / (cacheHit + cacheMiss).
        tokens: { ...state.tokens },
        // The same by spend category (only categories with reported usage today), and the days before today that had
        // any (at most TOKEN_DAYS - 1, oldest first), each with its totals and its categories.
        tokensBy: Object.fromEntries(Object.entries(state.tokensBy).map(([category, tokens]) => [category, { ...tokens }])),
        history: state.history.map(entry => ({ day: entry.day, tokens: { ...entry.tokens }, tokensBy: Object.fromEntries(Object.entries(entry.tokensBy).map(([category, tokens]) => [category, { ...tokens }])) })),
      };
    },
    settings: () => ({ ...settings }),
    /** The operator's view of the day by tag (the control socket only): what is counted under each tag, with what is
     * held for calls in flight. The gateway still knows nobody: Authority, which makes the tags, matches them to
     * people. `totalYuan` is the day's spend with what is held, like `percent`. */
    people() {
      roll();
      return {
        day: state.day, capYuan: settings.dailyCapYuan, totalYuan: yuan(state.spentMicros + state.reservedMicros),
        tags: Object.entries(state.byPerson).map(([tag, micros]) => ({ tag, yuan: yuan(micros) })),
      };
    },
    updateSettings(input) {
      return serial(async () => {
        const next = { ...settings, ...input };
        if (!object(input) || Object.keys(input).some(k => !Object.hasOwn(DEFAULT_SPEND_SETTINGS, k)) || !validSpendSettings(next)) throw Object.assign(new Error('Invalid spend settings'), { code: 'INVALID_REQUEST' });
        const written = { ...storedSettings, ...next };
        await writePrivate(settingsFile, written);
        settings = next; storedSettings = written;
      });
    },
    /** `estimate(pricing, at)` returns micro-yuan. Throws BUDGET_EXHAUSTED once the day's cap is used up. `person` (a
     * tag; anything else is nobody) is whom the call is counted under. */
    reserve(category, estimate, person) {
      return serial(async () => {
        await loadPricing();
        roll();
        if (exhausted()) throw budgetError();
        const tag = typeof person === 'string' && PERSON_TAG.test(person) ? person : undefined;
        const at = clock(), amount = Math.max(0, Math.ceil(estimate(pricing, at)));
        const handle = { id: randomUUID(), category, amount, at, pricing, ...(tag ? { person: tag } : {}) };
        reservations.set(handle.id, handle);
        state = { ...state, reservedMicros: state.reservedMicros + amount };
        count(tag, amount);
        await writePrivate(stateFile, state);
        return handle;
      });
    },
    /** cost: micro-yuan (priced with handle.pricing at handle.at), or null when usage is unknown (charges the reservation). `charge:false` releases.
     * `usage` (parseUsage's shape) is added to the day's token totals when the call is charged.
     * Resolves to the micro-yuan charged (undefined for a handle that was already settled). */
    settle(handle, cost, { charge = true, usage = null } = {}) {
      return serial(async () => {
        if (!reservations.delete(handle.id)) return;
        roll();
        const amount = charge ? (cost === null ? handle.amount : Math.ceil(cost)) : 0;
        state = {
          ...state, reservedMicros: Math.max(0, state.reservedMicros - handle.amount), spentMicros: state.spentMicros + amount,
          byTier: { ...state.byTier, [handle.category]: (state.byTier[handle.category] ?? 0) + amount },
          calls: state.calls + (charge ? 1 : 0), unreported: state.unreported + (charge && cost === null ? 1 : 0),
          ...(charge && usage ? { tokens: add(state.tokens, usage), tokensBy: { ...state.tokensBy, [handle.category]: add(state.tokensBy[handle.category] ?? noTokens(), usage) } } : {}),
        };
        // What was held under the person's tag becomes what was charged.
        count(handle.person, amount - handle.amount);
        await writePrivate(stateFile, state);
        return amount;
      });
    },
    close: () => queue,
  };
}
