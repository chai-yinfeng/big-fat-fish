// Videos for herself: the list the owner keeps on the console for her to choose from, what the accounts she follows
// posted lately (./feeds.js, when the operator configured it), and what she has watched of both.
// Owner's data and her own record only: nothing here reads the public cache or what anybody shared, and nothing of it
// is shown to anybody she talks to. One JSON file in the data root (mode 0600, atomic write); it belongs to no
// conversation, so a forget does not touch it.
//
// An entry is added with its link alone. Its title, uploader and length are asked for once in the background (`probe`,
// the provider's yt-dlp metadata run); whatever stops that is kept as a fixed code and is not tried again unless the
// owner adds the link again.
//
// Her side (the capability `video-self`, ../video-self/manifest.js; only inside her own conversation, person:self):
// `feed` gives her some of the entries to choose from under short numbers of that one answer, never a link; `watch` names
// one of those numbers. The answer's id and the number lead back to the entry here, so neither the model nor the
// executor ever holds a link, and a number or an id that was not given out is refused. Watching is a job
// of its own kind behind everybody else's (jobs.js `behind`); its note is handed to Authority (`handover`) and filed
// nowhere else: no note reference is stored, and nobody is told that a video was already in the cache.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SENSITIVE } from '../../../authority/src/policies.js';
import { plain, ownNote, excerptOf } from './note.js';
import { fail, LIMITS, matchSite } from './source.js';

export const OWN = Object.freeze({
  /** Entries the list holds (a guard against a runaway list, not a budget): one more is refused as `full`. */
  items: 200,
  /** What she has watched: the newest so many video numbers. */
  seen: 2000,
  metadataMs: 60000, titleChars: 120, uploaderChars: 40,
  /** Entries one answer to `feed` holds, how long its numbers are good for, and how many answers are remembered. */
  choices: 10, feedMs: 3600000, feeds: 8,
  /** Of those, how many the accounts she follows get when the owner's list alone would fill the answer. */
  followed: 4,
  /** Videos that are not on the owner's list and could not be watched: the newest so many. */
  missed: 200,
  excerptChars: 300,
});
/** A title or uploader that could pass for a memory-hub note or carries an account-like number: the same pattern as
 * Authority's UNSAFE_DIGEST (capabilities/media/video.test.js holds the two together). */
export const UNSAFE_TITLE = /[<＜]{3,}|[>＞]{3,}|记忆中枢附注|\d{7,}/u;
const SELF = 'person:self', SOURCES = { list: '主人放进清单的', feed: '你关注的人新发的' };
const derived = value => ({ ...value, derived: true, isNewEvidence: false, isVerbatimUserText: false });
const refused = code => derived({ status: 'failed', code });
// What ends a job without saying anything about the video: it may be chosen again later.
const NOT_THE_VIDEO = ['blocked', 'paused', 'closing', 'cancelled', 'not_configured'];
const withheld = item => [item.title, item.uploader].some(value => SENSITIVE.test(value) || UNSAFE_TITLE.test(value));

/**
 * `file`: the list's file. `config()`: the operator's video configuration or null. `probe(url, signal)` ->
 * `{ key, meta }`, or rejects with a fixed code. `blocked(site)`: is that site stopped until the operator clears it?
 * `listen({ input, signal, stage, scope })` -> the cached entry of a watched video (provider.js). `jobs()`: the
 * background jobs. `deadlineMs`: of one watching job. `feed`: what the accounts she follows posted (./feeds.js createFeed).
 */
export function createOwnVideos({ file, config, probe, blocked, listen, jobs, feed, deadlineMs, random = Math.random, clock = Date.now, log = line => process.stderr.write(line + '\n') }) {
  if (!path.isAbsolute(file)) throw fail('VIDEO_CONFIG');
  let state = { schema: 1, items: [], seen: [], missed: [] }, working = false, current = null, closed = false;
  const save = () => { const temporary = `${file}.tmp`; fs.writeFileSync(temporary, JSON.stringify(state) + '\n', { mode: 0o600 }); fs.renameSync(temporary, file); };
  if (fs.existsSync(file)) {
    try {
      const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (stored?.schema !== 1 || !Array.isArray(stored.items) || !Array.isArray(stored.seen)) throw fail('VIDEO_OWN_STATE');
      state = { schema: 1, items: stored.items, seen: stored.seen, missed: Array.isArray(stored.missed) ? stored.missed : [] };
    } catch { fs.renameSync(file, file + '.invalid'); log('VIDEO_OWN_INVALID the list of videos for her was unreadable and set aside; starting with an empty one.'); }
    // Asked about when the last process ended: said to the owner, not asked again (a link that ends the service would
    // end it at every start).
    for (const item of state.items) if (item.status === 'checking' && item.asked) Object.assign(item, { status: 'failed', code: 'interrupted' });
  }
  // The answers to `feed` her conversation was given lately: id -> { at, keys } (the number v1 is keys[0]). In memory only.
  const feeds = new Map();
  const watchedAt = key => (key && state.seen.findLast(entry => entry.key === key)?.at) ?? null;
  /** Why an entry is not offered to her as things stand now (the operator's file may have changed since), or null. */
  function refusal(item, configNow) {
    if (item.status === 'failed') return item.code;
    if (item.status !== 'ready') return null;
    const site = configNow && matchSite(configNow, item.url)?.site;
    if (!configNow) return 'not_configured';
    if (!site) return 'unsupported_link';
    if (item.failed) return item.failed;
    if (item.durationMs > configNow.limits.maxDurationSeconds * 1000) return 'too_long';
    if (withheld(item)) return 'title';
    return blocked(site) ? 'blocked' : null;
  }
  /** The entries she may choose from now: readable, not seen by her yet, not being watched. */
  function open() {
    const configNow = config(), busy = new Set(jobs().keys('video-self'));
    return configNow ? state.items.filter(item => item.status === 'ready' && refusal(item, configNow) === null && watchedAt(item.key) === null && !busy.has(item.key)) : [];
  }
  /** What the accounts she follows posted that she may choose from now; the owner's list answers for a video that is on both. */
  function followed() {
    const configNow = config(), busy = new Set(jobs().keys('video-self')), listed = new Set(state.items.map(item => item.key)), missed = new Set(state.missed);
    return configNow ? feed.items().map(item => ({ ...item, source: 'feed', status: 'ready' })).filter(item => !listed.has(item.key) && !missed.has(item.key) && refusal(item, configNow) === null && watchedAt(item.key) === null && !busy.has(item.key)) : [];
  }
  const shown = (item, configNow) => ({ id: item.id, source: item.source, url: item.url, title: item.title, uploader: item.uploader, durationMs: item.durationMs, addedAt: item.addedAt, status: item.status, code: refusal(item, configNow), watchedAt: watchedAt(item.key) });

  async function check(item) {
    const controller = current = new AbortController(), timer = setTimeout(() => controller.abort(fail('timeout')), OWN.metadataMs);
    item.asked = true; save();
    try {
      const { key, meta } = await probe(item.url, controller.signal), configNow = config();
      const same = state.items.find(other => other !== item && other.key === key);
      Object.assign(item, { key: same ? null : key, title: plain(meta.title, OWN.titleChars), uploader: plain(meta.uploader, OWN.uploaderChars), durationMs: meta.durationMs });
      // Only now known to be a video that is on the list already (a link without its number), or too long for her.
      const code = same ? 'duplicate' : configNow && meta.durationMs > configNow.limits.maxDurationSeconds * 1000 ? 'too_long' : null;
      Object.assign(item, code ? { status: 'failed', code } : { status: 'ready', code: null });
    } catch (error) {
      // Stopping: left as it was asked, which the next start reads as interrupted.
      if (closed) return;
      Object.assign(item, { status: 'failed', code: /^[a-z_]{1,32}$/.test(error?.code ?? '') ? error.code : 'failed' });
    } finally { clearTimeout(timer); current = null; }
    // Removed by the owner meanwhile: `item` is no longer in the list, and nothing of it is written.
    delete item.asked; save();
  }
  /** The links that still have to be asked about, one at a time. */
  async function work() {
    if (working || closed) return;
    working = true;
    try { for (let item; !closed && (item = state.items.find(entry => entry.status === 'checking'));) await check(item); } finally { working = false; }
  }
  const kick = () => { void work().catch(() => {}); };

  return {
    start: kick,
    /** The owner's side (the content service's `/videos`, asked by Authority's operator port): `list`, `add { url }`
     * -> `{ added }` or `{ refused: <code> }`, `remove { id }`. What a refused link was refused for is said here and
     * now when it can be told from the link; the rest shows in the list once the metadata is there. */
    operator(input) {
      const only = (...keys) => { if (Object.keys(input).some(key => !['action', ...keys].includes(key))) throw fail('MEDIA_INPUT_INVALID'); };
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail('MEDIA_INPUT_INVALID');
      const configNow = config();
      if (input.action === 'list') {
        only();
        return { configured: Boolean(configNow), limits: { items: OWN.items, maxDurationSeconds: configNow?.limits.maxDurationSeconds ?? null }, items: state.items.map(item => shown(item, configNow)).reverse(), feed: feed.status() };
      }
      if (input.action === 'add') {
        only('url');
        if (typeof input.url !== 'string') throw fail('MEDIA_INPUT_INVALID');
        const url = input.url.trim();
        if (!url || url.length > LIMITS.url) return { refused: 'unsupported_link' };
        if (!configNow) return { refused: 'not_configured' };
        const matched = matchSite(configNow, url);
        if (!matched) return { refused: 'unsupported_link' };
        if (blocked(matched.site)) return { refused: 'blocked' };
        const same = state.items.find(item => item.url === url || matched.key && item.key === matched.key);
        // One that could not be read (or watched) before is asked about again: the owner asked for it.
        if (same && same.status !== 'failed' && !same.failed) return { refused: 'duplicate' };
        const item = same ?? { id: 'own:' + randomUUID(), source: 'list', title: '', uploader: '', durationMs: null };
        if (!same) {
          if (state.items.length >= OWN.items) return { refused: 'full' };
          state.items.push(item);
        }
        delete item.failed;
        Object.assign(item, { url, key: matched.key, addedAt: clock(), status: 'checking', code: null });
        save(); kick();
        return { added: shown(item, configNow) };
      }
      if (input.action === 'remove') {
        only('id');
        const kept = state.items.filter(item => item.id !== input.id);
        if (kept.length === state.items.length) return { refused: 'unknown' };
        state.items = kept; save();
        return { removed: input.id };
      }
      throw fail('MEDIA_INPUT_INVALID');
    },
    /** How many entries she could choose from now (Authority's briefing says that there are some, or nothing). What the
     * accounts she follows posted is only asked for when she asks: until then it counts as one. */
    get open() { return open().length + Math.max(followed().length, feed.due ? 1 : 0); },
    /** The background job (capabilities/media/jobs.js): registered by `watch` below and by nothing else. */
    runner: {
      title: '她自己看视频', action: 'watch', priority: 'yielding', deadlineMs, behind: true,
      input(raw) {
        if (!raw || typeof raw !== 'object' || Object.keys(raw).sort().join() !== 'activityId,key,title,url' || Object.values(raw).some(value => typeof value !== 'string')) throw fail('MEDIA_INPUT_INVALID');
        return { ...raw };
      },
      dedupe: input => input.key,
      async run({ input, signal, stage, scope }) {
        const mark = change => { for (const item of state.items) if (item.key === input.key) change(item); save(); };
        try {
          const entry = await listen({ input, signal, stage, scope }), note = ownNote(entry.note);
          signal.throwIfAborted();
          state.seen = [...state.seen.filter(seen => seen.key !== input.key), { key: input.key, at: clock() }].slice(-OWN.seen);
          mark(item => { delete item.failed; });
          return { text: note, excerpt: excerptOf(note, OWN.excerptChars) };
        } catch (error) {
          // A video that could not be watched is not offered to her again until the owner adds it again.
          const code = signal.aborted ? signal.reason?.code : error?.code, known = /^[a-z_]{1,32}$/.test(code ?? '') ? code : 'failed';
          if (!NOT_THE_VIDEO.includes(known)) {
            if (!state.items.some(item => item.key === input.key)) state.missed = [...state.missed.filter(key => key !== input.key), input.key].slice(-OWN.missed);
            mark(item => { item.failed = known; });
          }
          throw error;
        }
      },
      handover: job => ({ activityId: job.input.activityId, title: job.input.title, note: job.result?.text ?? null, excerpt: job.result?.excerpt ?? null }),
    },
    /** Her side, through the content service's `activity` action inside the scope Authority derived. `feed {}` ->
     * `{ status: 'done', feed, total, videos: [{ pick, from, title, uploader, minutes }] }` or `none`. `watch
     * { feed, pick, activityId }` (`activityId`: Authority's, handed back with the result) -> `processing` with the title,
     * or `failed` with a fixed code. */
    async call(scope, { activity, input = {} } = {}) {
      if (scope.personId !== SELF || scope.audience !== 'private') return refused('not_allowed');
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail('MEDIA_INPUT_INVALID');
      const now = clock();
      for (const [id, feed] of feeds) if (now - feed.at >= OWN.feedMs) feeds.delete(id);
      if (activity === 'feed') {
        if (Object.keys(input).length) throw fail('MEDIA_INPUT_INVALID');
        if (!config()) return refused('not_configured');
        await feed.refresh();
        const left = open(), posted = followed(), total = left.length + posted.length, chosen = [], room = OWN.choices - Math.min(posted.length, OWN.followed);
        // The owner's come first, drawn at random when there are more than fit, so an old entry is not always behind the
        // new ones; then the newest of the accounts she follows.
        while (left.length && chosen.length < room) chosen.push(left.splice(Math.floor(random() * left.length), 1)[0]);
        chosen.push(...posted.slice(0, OWN.choices - chosen.length));
        if (!total) return derived({ status: 'none' });
        const id = randomUUID();
        feeds.set(id, { at: now, keys: chosen.map(item => item.key) });
        while (feeds.size > OWN.feeds) feeds.delete(feeds.keys().next().value);
        return derived({ status: 'done', feed: id, total, videos: chosen.map((item, index) => ({ pick: `v${index + 1}`, from: SOURCES[item.source] ?? '', title: item.title, uploader: item.uploader, minutes: Math.max(1, Math.round(item.durationMs / 60000)) })) });
      }
      if (activity !== 'watch') throw fail('MEDIA_ACTION_DENIED');
      if (Object.keys(input).sort().join() !== 'activityId,feed,pick' || Object.values(input).some(value => typeof value !== 'string' || !value || value.length > 64)) throw fail('MEDIA_INPUT_INVALID');
      const number = /^v([1-9]\d?)$/.exec(input.pick)?.[1], key = number && feeds.get(input.feed)?.keys[number - 1];
      if (!key) return refused('no_such_pick');
      // As things stand now: the owner may have removed it, or it is being watched already.
      const item = [...open(), ...followed()].find(entry => entry.key === key);
      if (!item) return refused('unavailable');
      const job = await jobs().register(scope, { capability: 'video-self', input: { url: item.url, key: item.key, title: item.title, activityId: input.activityId } });
      if (job.status === 'rejected') return refused(job.failureCode);
      return job.duplicate ? refused('unavailable') : derived({ status: 'processing', title: item.title });
    },
    async close() {
      closed = true; current?.abort(fail('closing')); feed.close();
      while (working) await new Promise(resolve => setTimeout(resolve, 5));
    },
  };
}
