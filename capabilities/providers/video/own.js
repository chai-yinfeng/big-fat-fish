// Videos for herself: the list the owner keeps on the console for her to choose from, and what she has watched of it.
// Owner's data and her own record only: nothing here reads the public cache or what anybody shared, and nothing of it
// is shown to anybody she talks to. One JSON file in the data root (mode 0600, atomic write); it belongs to no
// conversation, so a forget does not touch it.
//
// An entry is added with its link alone. Its title, uploader and length are asked for once in the background (`probe`,
// the provider's yt-dlp metadata run); whatever stops that is kept as a fixed code and is not tried again unless the
// owner adds the link again.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SENSITIVE } from '../../../authority/src/policies.js';
import { plain } from './note.js';
import { fail, LIMITS, matchSite } from './source.js';

export const OWN = Object.freeze({
  /** Entries the list holds (a guard against a runaway list, not a budget): one more is refused as `full`. */
  items: 200,
  /** What she has watched: the newest so many video numbers. */
  seen: 2000,
  metadataMs: 60000, titleChars: 120, uploaderChars: 40,
});
/** A title or uploader that could pass for a memory-hub note or carries an account-like number: the same pattern as
 * Authority's UNSAFE_DIGEST (capabilities/media/video.test.js holds the two together). */
export const UNSAFE_TITLE = /[<＜]{3,}|[>＞]{3,}|记忆中枢附注|\d{7,}/u;
const withheld = item => [item.title, item.uploader].some(value => SENSITIVE.test(value) || UNSAFE_TITLE.test(value));

/**
 * `file`: the list's file. `config()`: the operator's video configuration or null. `probe(url, signal)` ->
 * `{ key, meta }`, or rejects with a fixed code. `blocked(site)`: is that site stopped until the operator clears it?
 */
export function createOwnVideos({ file, config, probe, blocked, clock = Date.now, log = line => process.stderr.write(line + '\n') }) {
  if (!path.isAbsolute(file)) throw fail('VIDEO_CONFIG');
  let state = { schema: 1, items: [], seen: [] }, working = false, current = null, closed = false;
  const save = () => { const temporary = `${file}.tmp`; fs.writeFileSync(temporary, JSON.stringify(state) + '\n', { mode: 0o600 }); fs.renameSync(temporary, file); };
  if (fs.existsSync(file)) {
    try {
      const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (stored?.schema !== 1 || !Array.isArray(stored.items) || !Array.isArray(stored.seen)) throw fail('VIDEO_OWN_STATE');
      state = { schema: 1, items: stored.items, seen: stored.seen };
    } catch { fs.renameSync(file, file + '.invalid'); log('VIDEO_OWN_INVALID the list of videos for her was unreadable and set aside; starting with an empty one.'); }
    // Asked about when the last process ended: said to the owner, not asked again (a link that ends the service would
    // end it at every start).
    for (const item of state.items) if (item.status === 'checking' && item.asked) Object.assign(item, { status: 'failed', code: 'interrupted' });
  }
  const watchedAt = key => (key && state.seen.findLast(entry => entry.key === key)?.at) ?? null;
  /** Why an entry is not offered to her as things stand now (the operator's file may have changed since), or null. */
  function refusal(item, configNow) {
    if (item.status === 'failed') return item.code;
    if (item.status !== 'ready') return null;
    const site = configNow && matchSite(configNow, item.url)?.site;
    if (!configNow) return 'not_configured';
    if (!site) return 'unsupported_link';
    if (item.durationMs > configNow.limits.maxDurationSeconds * 1000) return 'too_long';
    if (withheld(item)) return 'title';
    return blocked(site) ? 'blocked' : null;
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
        return { configured: Boolean(configNow), limits: { items: OWN.items, maxDurationSeconds: configNow?.limits.maxDurationSeconds ?? null }, items: state.items.map(item => shown(item, configNow)).reverse() };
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
        // One that could not be read before is asked about again: the owner asked for it.
        if (same && same.status !== 'failed') return { refused: 'duplicate' };
        const item = same ?? { id: 'own:' + randomUUID(), source: 'list', title: '', uploader: '', durationMs: null };
        if (!same) {
          if (state.items.length >= OWN.items) return { refused: 'full' };
          state.items.push(item);
        }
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
    async close() {
      closed = true; current?.abort(fail('closing'));
      while (working) await new Promise(resolve => setTimeout(resolve, 5));
    },
  };
}
