// What the accounts she follows posted lately: where her own videos come from (./own.js). One page of one address the
// operator names (operator/providers/video-feeds.json, ./feeds-config.js), asked for with the operator's cookies by the
// system's curl, in the same sandbox as yt-dlp. Curl speaks as itself: no browser's name, no signature, no redirect
// followed. A refusal stops the source until the operator clears it.
//
// It is asked only when she asks what there is, at most once an hour, the first page only. What was read is kept in
// one file (mode 0600, atomic write): number, title, uploader and length of each video, nothing of the raw answer. After
// a failure the last page that could be read serves for a day.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { plain } from './note.js';
import { fail, matchSite, COOKIES, childCommand, runChild } from './source.js';
import { load } from './feeds-config.js';

export const FEED = Object.freeze({ everyMs: 3600000, staleMs: 86400000, timeoutMs: 25000, answerBytes: 2 * 1024 * 1024, entries: 50, titleChars: 120, uploaderChars: 40 });
/** The one program that asks a real address (./feeds-config.js `curl`: a stand-in only for a .invalid one). */
export const CURL = Object.freeze(['/usr/bin/curl']);
/** The one command line (`-q` first: no curlrc). The last line of the output is the HTTP status. */
export const feedArgs = url => ['-q', '--silent', '--globoff', '--proto', '=https', '--max-redirs', '0', '--connect-timeout', '10', '--max-time', '20', '--max-filesize', String(FEED.answerBytes), '--cookie', COOKIES.name, '--write-out', '\\n%{http_code}', '--url', url];

/** The value at a dotted path, own properties only; undefined when any step is missing. */
export function at(value, dotted) {
  for (const key of dotted.split('.')) { if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined; value = value[key]; }
  return value;
}
/** Seconds, or `m:ss` / `h:mm:ss`, as milliseconds; null when it is neither or nothing. */
export function durationOf(value) {
  const parts = typeof value === 'string' ? /^(?:(\d{1,2}):)?(\d{1,3}):([0-5]\d)$/.exec(value.trim()) : null;
  const seconds = parts ? Number(parts[1] ?? 0) * 3600 + Number(parts[2]) * 60 + Number(parts[3]) : typeof value === 'number' ? value : NaN;
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null;
}
/**
 * One answer read with the operator's paths. -> `{ code: 'ok', total, skipped, items: [{ key, url, title, uploader,
 * durationMs }] }`, or `{ code }`: `blocked` | `login_required` | `failed` | `format`. An entry without one of its
 * fields, or whose link is not one of the site's, is skipped and counted; none left of some is `format`.
 */
export function readFeed(feed, config, stdout) {
  const cut = stdout.lastIndexOf('\n'), http = Number(stdout.slice(cut + 1));
  if (feed.blockedHttp.includes(http)) return { code: 'blocked', http };
  let answer; try { answer = JSON.parse(stdout.slice(0, Math.max(0, cut))); } catch { return { code: http === 200 ? 'format' : 'failed', http }; }
  const said = at(answer, feed.code), result = Number.isSafeInteger(said) ? { http, said } : { http };
  if (feed.blockedCodes.includes(said)) return { code: 'blocked', ...result };
  if (feed.loginCodes.includes(said)) return { code: 'login_required', ...result };
  if (http !== 200) return { code: 'failed', ...result };
  if (!Number.isSafeInteger(said)) return { code: 'format', ...result };
  if (!feed.okCodes.includes(said)) return { code: 'failed', ...result };
  const list = at(answer, feed.items);
  if (!Array.isArray(list)) return { code: 'format', ...result };
  const entries = list.slice(0, FEED.entries), items = [];
  for (const entry of entries) {
    const [id, title, uploader, duration] = ['id', 'title', 'uploader', 'duration'].map(name => at(entry, feed.fields[name]));
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) continue;
    const url = feed.link.replace('{id}', () => id), matched = matchSite(config, url), durationMs = durationOf(duration);
    const item = { key: matched?.key, url, title: typeof title === 'string' ? plain(title, FEED.titleChars) : '', uploader: typeof uploader === 'string' ? plain(uploader, FEED.uploaderChars) : '', durationMs };
    if (matched?.site.id === feed.site && item.key && item.title && item.uploader && durationMs) items.push(item);
  }
  return { code: entries.length && !items.length ? 'format' : 'ok', ...result, total: entries.length, skipped: entries.length - items.length, items };
}

/**
 * `configFile`: operator/providers/video-feeds.json (absent or not given: the source is off). `file`: what was read
 * last. `blockedFile`: there while the source is stopped (the operator removes it). `config()`: the video configuration
 * or null. `siteBlocked(site)`: is that site itself stopped? `cookies()` -> `{ state, stamp }` (`stamp` changes with the file). `work(run)`: runs
 * `run(workDir, copied)` in a work directory of its own with a copy of the cookies, removed afterwards.
 */
export function createFeed({ configFile, file, blockedFile, config, siteBlocked, cookies, work, writeJson, spawn, clock, log }) {
  let complained = false, warned = false, asking = null, current = null;
  let state = { schema: 1, triedAt: null, code: null, basis: null, gotAt: null, total: 0, skipped: 0, items: [] };
  try { const stored = JSON.parse(fs.readFileSync(file, 'utf8')); if (stored?.schema === 1 && Array.isArray(stored.items)) state = { ...state, ...stored }; } catch {}
  /** The configuration, null without one, or 'invalid'. */
  function settings() {
    if (!configFile) return null;
    try { return load(configFile, { warn: line => { if (!warned) { warned = true; log(line); } } }); }
    catch { if (!complained) { complained = true; log('VIDEO_FEEDS_CONFIG_INVALID operator/providers/video-feeds.json is not usable; the feed is off.'); } return 'invalid'; }
  }
  /** How things stand: `{ code, feed }`, `code` null when the source may be used, else why it may not. `basis`: what the
   * last answer depended on; once the operator changes the file or the cookies, it says nothing any more. */
  function standing() {
    const feed = settings();
    if (!feed) return { code: 'off' };
    if (feed === 'invalid') return { code: 'invalid' };
    const configNow = config(), site = configNow?.sites.find(entry => entry.id === feed.site), jar = cookies();
    if (!configNow) return { code: 'not_configured' };
    if (!site) return { code: 'site_unknown' };
    if (fs.existsSync(blockedFile) || siteBlocked(site)) return { code: 'blocked' };
    if (jar.state !== 'configured') return { code: 'no_cookies' };
    return { code: null, feed, configNow, basis: createHash('sha256').update(JSON.stringify([feed, jar.stamp])).digest('hex') };
  }
  /** May it be asked now? At most once an hour, and not again with cookies it called signed out. */
  const due = now => now.code === null && (now.basis !== state.basis || state.code !== 'login_required' && clock() - state.triedAt >= FEED.everyMs);
  async function ask({ feed, configNow, basis }) {
    const controller = current = new AbortController(), timer = setTimeout(() => controller.abort(fail('timeout')), FEED.timeoutMs);
    let result;
    try {
      result = await work(async (workDir, copied) => {
        if (!copied) return { code: 'no_cookies' };
        const { code, stdout } = await runChild(childCommand(configNow, { workDir, network: true }, [...(feed.curl ?? CURL), ...feedArgs(feed.url)]), { signal: controller.signal, stdoutBytes: FEED.answerBytes + 16, spawn });
        return code === 0 ? readFeed(feed, configNow, stdout) : { code: code === 28 ? 'timeout' : 'failed' };
      });
    } catch (error) {
      if (error?.code === 'closing') return;
      result = { code: error?.code === 'timeout' ? 'timeout' : 'failed' };
    } finally { clearTimeout(timer); current = null; }
    const now = clock();
    if (result.code === 'blocked') writeJson(blockedFile, { schema: 1, at: now });
    Object.assign(state, { triedAt: now, code: result.code, basis });
    if (result.items) Object.assign(state, { total: result.total, skipped: result.skipped });
    if (result.code === 'ok') Object.assign(state, { gotAt: now, items: result.items });
    // Numbers and fixed words only: never the address, the answer or what curl said.
    else log(`VIDEO_FEED ${result.code}${result.http ? ` http=${result.http}` : ''}${result.said === undefined ? '' : ` code=${result.said}`}${result.code === 'blocked' ? ': stopped until the operator clears it.' : ''}`);
    writeJson(file, state);
  }
  return {
    /** Asks for the page when it is time to. Never throws for what the source did. */
    async refresh() {
      if (!asking) { const now = standing(); if (!due(now)) return; asking = ask(now).finally(() => { asking = null; }); }
      await asking;
    },
    /** The last page that could be read, at most a day old; nothing while the source is off or stopped. */
    items() { const { code } = standing(); return ['off', 'invalid', 'not_configured', 'site_unknown', 'blocked'].includes(code) || state.gotAt === null || clock() - state.gotAt >= FEED.staleMs ? [] : state.items; },
    /** Would asking what there is now ask the source? */
    get due() { return due(standing()); },
    /** For the owner's console: null without a configuration, else `{ code, triedAt, gotAt, total, skipped }`. `code`: how the
     * last request ended, why none is made, or `waiting` (none yet with this file and these cookies). */
    status() {
      const { code, basis } = standing();
      return code === 'off' ? null : { code: code ?? (basis === state.basis ? state.code : 'waiting'), triedAt: state.triedAt, gotAt: state.gotAt, total: state.total, skipped: state.skipped };
    },
    close() { current?.abort(fail('closing')); },
  };
}
