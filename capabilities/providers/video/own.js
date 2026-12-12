// Videos for herself: what the accounts she follows posted lately (./feeds.js, when the operator configured it), and
// what she has watched of it. Her own record only: nothing here reads the public cache or what anybody shared, and
// nothing of it is shown to anybody she talks to. One JSON file in the data root (mode 0600, atomic write); it belongs
// to no conversation, so a forget does not touch it.
//
// Her side (the capability `video-self`, ../video-self/manifest.js; only inside her own conversation, person:self):
// `feed` gives her some of the videos to choose from under short numbers of that one answer, never a link; `watch` names
// one of those numbers. The answer's id and the number lead back to the video here, so neither the model nor the
// executor ever holds a link, and a number or an id that was not given out is refused. Watching is a job
// of its own kind behind everybody else's (jobs.js `behind`); its note is handed to Authority (`handover`) and filed
// nowhere else: no note reference is stored, and nobody is told that a video was already in the cache.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SENSITIVE } from '../../../authority/src/policies.js';
import { ownNote, excerptOf } from './note.js';
import { fail, matchSite } from './source.js';

export const OWN = Object.freeze({
  /** The newest so many video numbers she has watched, and of those that could not be watched. */
  seen: 2000, missed: 200,
  /** Videos one answer to `feed` holds, how long its numbers are good for, and how many answers are remembered. */
  choices: 10, feedMs: 3600000, feeds: 8,
  excerptChars: 300,
});
/** A title or uploader that could pass for a memory-hub note or carries an account-like number: the same pattern as
 * Authority's UNSAFE_DIGEST (capabilities/media/video.test.js holds the two together). */
export const UNSAFE_TITLE = /[<＜]{3,}|[>＞]{3,}|记忆中枢附注|\d{7,}/u;
const SELF = 'person:self';
const derived = value => ({ ...value, derived: true, isNewEvidence: false, isVerbatimUserText: false });
const refused = code => derived({ status: 'failed', code });
// What ends a job without saying anything about the video: it may be chosen again later.
const NOT_THE_VIDEO = ['blocked', 'paused', 'closing', 'cancelled', 'not_configured'];
const withheld = item => [item.title, item.uploader].some(value => SENSITIVE.test(value) || UNSAFE_TITLE.test(value));

/**
 * `file`: her record's file. `config()`: the operator's video configuration or null. `feed`: what the accounts she
 * follows posted (./feeds.js createFeed). `listen({ input, signal, stage, scope })` -> the cached entry of a watched
 * video (provider.js). `jobs()`: the background jobs. `deadlineMs`: of one watching job.
 */
export function createOwnVideos({ file, config, feed, listen, jobs, deadlineMs, clock = Date.now, log = line => process.stderr.write(line + '\n') }) {
  if (!path.isAbsolute(file)) throw fail('VIDEO_CONFIG');
  let state = { schema: 1, seen: [], missed: [] };
  const save = () => { const temporary = `${file}.tmp`; fs.writeFileSync(temporary, JSON.stringify(state) + '\n', { mode: 0o600 }); fs.renameSync(temporary, file); };
  if (fs.existsSync(file)) {
    try {
      const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (stored?.schema !== 1 || !Array.isArray(stored.seen) || !Array.isArray(stored.missed)) throw fail('VIDEO_OWN_STATE');
      state = { schema: 1, seen: stored.seen, missed: stored.missed };
    } catch { fs.renameSync(file, file + '.invalid'); log('VIDEO_OWN_INVALID the record of what she watched was unreadable and set aside; starting with an empty one.'); }
  }
  // The answers to `feed` her conversation was given lately: id -> { at, keys } (the number v1 is keys[0]). In memory only.
  const feeds = new Map();
  /** What she may choose from now, the newest first: not watched or being watched by her, one that could be watched as far
   * as is known, short enough, of a configured site, and with a title fit to be shown to her. */
  function open() {
    const configNow = config();
    if (!configNow) return [];
    const not = new Set([...state.seen.map(entry => entry.key), ...state.missed, ...jobs().keys('video-self')]);
    return feed.items().filter(item => !not.has(item.key) && matchSite(configNow, item.url) && item.durationMs <= configNow.limits.maxDurationSeconds * 1000 && !withheld(item));
  }

  return {
    /** How many videos she could choose from now (Authority's briefing says that there are some, or nothing). The source is
     * only asked when she asks: until then it counts as one. */
    get open() { return Math.max(open().length, feed.due ? 1 : 0); },
    /** The background job (capabilities/media/jobs.js): registered by `watch` below and by nothing else. */
    runner: {
      title: '她自己看视频', action: 'watch', priority: 'yielding', deadlineMs, behind: true,
      input(raw) {
        if (!raw || typeof raw !== 'object' || Object.keys(raw).sort().join() !== 'activityId,key,title,url' || Object.values(raw).some(value => typeof value !== 'string')) throw fail('MEDIA_INPUT_INVALID');
        return { ...raw };
      },
      dedupe: input => input.key,
      async run({ input, signal, stage, scope }) {
        try {
          const entry = await listen({ input, signal, stage, scope }), note = ownNote(entry.note);
          signal.throwIfAborted();
          state.seen = [...state.seen.filter(seen => seen.key !== input.key), { key: input.key, at: clock() }].slice(-OWN.seen); save();
          return { text: note, excerpt: excerptOf(note, OWN.excerptChars) };
        } catch (error) {
          // A video that could not be watched is not offered to her again.
          const code = signal.aborted ? signal.reason?.code : error?.code;
          if (!NOT_THE_VIDEO.includes(code)) { state.missed = [...state.missed.filter(key => key !== input.key), input.key].slice(-OWN.missed); save(); }
          throw error;
        }
      },
      handover: job => ({ activityId: job.input.activityId, title: job.input.title, note: job.result?.text ?? null, excerpt: job.result?.excerpt ?? null }),
    },
    /** Her side, through the content service's `activity` action inside the scope Authority derived. `feed {}` ->
     * `{ status: 'done', feed, total, videos: [{ pick, title, uploader, minutes }] }` or `none`. `watch
     * { feed, pick, activityId }` (`activityId`: Authority's, handed back with the result) -> `processing` with the title,
     * or `failed` with a fixed code (`not_configured` without the operator's files). */
    async call(scope, { activity, input = {} } = {}) {
      if (scope.personId !== SELF || scope.audience !== 'private') return refused('not_allowed');
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail('MEDIA_INPUT_INVALID');
      const now = clock();
      for (const [id, given] of feeds) if (now - given.at >= OWN.feedMs) feeds.delete(id);
      if (activity === 'feed') {
        if (Object.keys(input).length) throw fail('MEDIA_INPUT_INVALID');
        if (!config() || !feed.status()) return refused('not_configured');
        await feed.refresh();
        const left = open(), chosen = left.slice(0, OWN.choices);
        if (!left.length) return derived({ status: 'none' });
        const id = randomUUID();
        feeds.set(id, { at: now, keys: chosen.map(item => item.key) });
        while (feeds.size > OWN.feeds) feeds.delete(feeds.keys().next().value);
        return derived({ status: 'done', feed: id, total: left.length, videos: chosen.map((item, index) => ({ pick: `v${index + 1}`, title: item.title, uploader: item.uploader, minutes: Math.max(1, Math.round(item.durationMs / 60000)) })) });
      }
      if (activity !== 'watch') throw fail('MEDIA_ACTION_DENIED');
      if (Object.keys(input).sort().join() !== 'activityId,feed,pick' || Object.values(input).some(value => typeof value !== 'string' || !value || value.length > 64)) throw fail('MEDIA_INPUT_INVALID');
      const number = /^v([1-9]\d?)$/.exec(input.pick)?.[1], key = number && feeds.get(input.feed)?.keys[number - 1];
      if (!key) return refused('no_such_pick');
      // As things stand now: it may be watched already, or the source was stopped.
      const item = open().find(entry => entry.key === key);
      if (!item) return refused('unavailable');
      const job = await jobs().register(scope, { capability: 'video-self', input: { url: item.url, key: item.key, title: item.title, activityId: input.activityId } });
      if (job.status === 'rejected') return refused(job.failureCode);
      return job.duplicate ? refused('unavailable') : derived({ status: 'processing', title: item.title });
    },
    close() { feed.close(); },
  };
}
