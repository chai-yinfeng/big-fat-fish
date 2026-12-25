// A generic video source: yt-dlp and ffmpeg as child processes. Nothing here knows any particular site. Which links
// are accepted, which media hosts to avoid and what a site's "blocked" looks like are the operator's, in the data
// root (operator/providers/video.json); this repository and its tests only ever name the MOCK site.
import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { CEILINGS, defaults } from './config.js';

export const fail = code => Object.assign(new Error(code), { code });
export const LIMITS = Object.freeze({
  /** Default bounds of one video and stills of one video the vision model may look at (cached with the video, so per
   * video); `limits` in the operator file may lower or raise them within these ceilings. Both live in ./config.js. */
  ...defaults.limits,
  ceilings: CEILINGS,
  /** yt-dlp's JSON answer and what is kept of a child's stderr (its end; never written to a log as it is). */
  jsonBytes: 2 * 1024 * 1024, stderrBytes: 65536,
  url: 2048,
});
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** operator/providers/video.json: see ./config.js (its `load`, under the name the provider and tests use). */
export { load as loadVideoConfig } from './config.js';

/**
 * The site a link belongs to, or null: the whole link must match one of that site's patterns. `key` names the video
 * itself (site, number, part) when the link carries its number, so a video already known is found without any
 * request; otherwise null and the number comes from the metadata. `dedupe` always names this link's video.
 */
export function matchSite(config, url) {
  if (typeof url !== 'string' || !url || url.length > LIMITS.url || url.startsWith('-') || /[\s\u0000-\u001f\u007f]/.test(url)) return null;
  for (const site of config.sites) for (const pattern of site.patterns) {
    const match = pattern.exec(url);
    if (!match || match[0] !== url) continue;
    const id = match.groups?.id, part = Number(match.groups?.part ?? 1);
    const key = typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id) && Number.isSafeInteger(part) && part >= 1 && part <= 9999 ? videoKey(site.id, id, part) : null;
    return { site, key, dedupe: key ?? `${site.id}:link:${createHash('sha256').update(url).digest('hex').slice(0, 32)}` };
  }
  return null;
}
export const videoKey = (siteId, id, part = 1) => `${siteId}:${id}${part > 1 ? `:p${part}` : ''}`;

// The operator's cookies (operator/secrets/video-cookies.txt, Netscape format, put there by the operator): never read
// for what they say, only copied into one job's work directory, where yt-dlp may rewrite its own copy. The original
// is used only while it is a regular file of this service's user that nobody else may read or write.
export const COOKIES = Object.freeze({ name: 'cookies.txt', bytes: 1024 * 1024 });
/** What a stat of the cookie file says: 'configured', 'unsafe' (a link, another owner, or readable or writable by
 * group or others) or 'invalid' (not a regular file, or over COOKIES.bytes). */
function cookieJudge(stat, uid) {
  if (stat.isSymbolicLink()) return 'unsafe';
  if (!stat.isFile() || stat.size > COOKIES.bytes) return 'invalid';
  return (stat.mode & 0o077) !== 0 || (uid !== undefined && stat.uid !== uid) ? 'unsafe' : 'configured';
}
const ownUid = () => (typeof process.getuid === 'function' ? process.getuid() : undefined);
/** The cookie file's state without reading it: 'none' (absent), 'configured', 'unsafe' or 'invalid'. */
export function cookieState(file, { uid = ownUid() } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return 'none';
  try { return cookieJudge(fs.lstatSync(file), uid); } catch (error) { return error?.code === 'ENOENT' ? 'none' : 'invalid'; }
}
/** Copies the cookie file into `workDir` as COOKIES.name (0600) when it is usable; -> its state ('configured' when the
 * copy is there). The file is opened without following a link and judged on what was opened. */
export function copyCookies(file, workDir, { uid = ownUid() } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return 'none';
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (error) { return error?.code === 'ENOENT' ? 'none' : error?.code === 'ELOOP' ? 'unsafe' : 'invalid'; }
  try {
    const state = cookieJudge(fs.fstatSync(fd), uid);
    if (state !== 'configured') return state;
    const bytes = fs.readFileSync(fd);
    if (bytes.length > COOKIES.bytes) return 'invalid';
    fs.writeFileSync(path.join(workDir, COOKIES.name), bytes, { mode: 0o600, flag: 'wx' });
    return 'configured';
  } finally { fs.closeSync(fd); }
}

// Every command line is one of these fixed templates. Only generic options are used; the link goes after `--`
// (and was refused above if it begins with `-`), a format is a name yt-dlp itself listed.
const COMMON = ['--ignore-config', '--no-cache-dir', '--no-playlist', '--socket-timeout', '20'];
export const metadataArgs = url => [...COMMON, '--retries', '1', '-J', '--', url];
/** With the job's copy of the operator's cookies (in the work directory): these go before any template. */
export const cookieArgs = present => present ? ['--cookies', COOKIES.name] : [];
/** The platform's own subtitles only (no media): Chinese, uploaded or AI-made, written as subs.<language>.srt. */
export const SUBTITLE_LANGS = 'zh.*,ai-zh';
export const subtitleArgs = url => [...COMMON, '--retries', '1', '--skip-download', '--write-subs', '--write-auto-subs', '--sub-langs', SUBTITLE_LANGS, '--sub-format', 'srt/best', '-o', 'subs.%(ext)s', '--', url];
export const downloadArgs = ({ format, maxFilesizeMiB }) => [...COMMON, '--retries', '2', '--max-filesize', `${maxFilesizeMiB}M`, '--load-info-json', 'info.json', '-f', format, '-o', 'audio.%(ext)s'];
/** The lowest-quality video stream, for stills only (no sound needed). */
export const videoDownloadArgs = ({ format, maxFilesizeMiB }) => [...COMMON, '--retries', '2', '--max-filesize', `${maxFilesizeMiB}M`, '--load-info-json', 'info.json', '-f', format, '-o', 'video.%(ext)s'];
/** Where the picture changes (ffmpeg's scene score over FRAMES.sceneThreshold): the times go to `scenes.txt`, nothing else is written. */
export const sceneArgs = ({ input }) => ['-nostdin', '-v', 'error', '-i', './' + input, '-an', '-sn', '-dn', '-vf', `select=gt(scene\\,${FRAMES.sceneThreshold}),metadata=print:file=scenes.txt`, '-f', 'null', '-'];
/** One still at `seconds`: a JPEG of at most 512x512 for the vision model, and the same picture as 8x8 grey bytes for its hash. */
export const grabArgs = ({ input, seconds, name }) => ['-nostdin', '-v', 'error', '-ss', seconds.toFixed(3), '-i', './' + input, '-an', '-sn', '-dn',
  '-frames:v', '1', '-vf', 'scale=w=512:h=512:force_original_aspect_ratio=decrease', '-q:v', '5', `${name}.jpg`,
  '-frames:v', '1', '-vf', 'scale=8:8:flags=area,format=gray', '-f', 'rawvideo', `${name}.gray`];
export const FRAMES = Object.freeze({ sceneThreshold: 0.3 });
export const convertArgs = ({ input, pieceSeconds }) => ['-nostdin', '-v', 'error', '-i', './' + input, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'segment', '-segment_time', String(pieceSeconds), '-reset_timestamps', '1', 'piece-%04d.wav'];

/**
 * How a child is started. In bubblewrap it sees the system runtime and the operator's listed directories read-only,
 * its own work directory as the only writable place (`/work`, also its HOME) and nothing of the data root; the
 * environment is empty but for HOME, PATH and LANG. `network` false also takes the network away (ffmpeg needs none).
 * Without a sandbox (a development machine, or a host where bubblewrap cannot keep the network) the child is an
 * ordinary process of this service with the same environment: it could read what this service can.
 * `mounts` (further bubblewrap arguments, after the listed directories) and `env` (further variables) are the workshop's
 * (../../workshop/sandbox.js).
 */
export function childCommand(config, { workDir, network, mounts = [], env = {} }, argv, { exists = fs.existsSync, realpath = fs.realpathSync } = {}) {
  const environment = home => ({ HOME: home, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', ...env });
  if (config.sandbox.kind === 'none') return { command: argv[0], args: argv.slice(1), cwd: workDir, env: environment(workDir) };
  const args = ['--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', ...(network ? [] : ['--unshare-net']), '--disable-userns', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/run'];
  if (exists('/usr/lib64')) args.push('--symlink', 'usr/lib64', '/lib64');
  // The dynamic linker's cache, and Debian's alternatives (links back into /usr: ffmpeg finds libblas through them).
  for (const file of ['/etc/ld.so.cache', '/etc/alternatives']) if (exists(file)) args.push('--ro-bind', file, file);
  // Name resolution and certificates, nothing else of /etc. resolv.conf is often a link into /run: its target is bound.
  if (network) for (const file of ['/etc/resolv.conf', '/etc/hosts', '/etc/nsswitch.conf', '/etc/ssl', '/etc/ca-certificates']) if (exists(file)) args.push('--ro-bind', realpath(file), file);
  for (const directory of config.sandbox.readOnly) args.push('--ro-bind', directory, directory);
  args.push(...mounts, '--bind', workDir, '/work', '--chdir', '/work');
  for (const [key, value] of Object.entries(environment('/work'))) args.push('--setenv', key, value);
  return { command: config.sandbox.bwrap, args: [...args, '--', ...argv], cwd: workDir, env: {} };
}

/**
 * Runs one child to its end. -> `{ code, stdout, stderr }` (stdout whole, at most `stdoutBytes`, else `too_much_output`;
 * `stdoutBytes: 0` reads and drops it, for a child whose stdout is only progress; stderr only its last LIMITS.stderrBytes). The whole process group is killed when `signal` aborts, and the
 * rejection is then the signal's reason. `input`: what the child reads on its stdin (without it, stdin is closed).
 * `onData`: gets stdout and stderr as they come, together at most `stdoutBytes`, and neither is returned.
 */
export function runChild({ command, args, cwd, env }, { signal, stdoutBytes = 65536, input, onData, spawn = nodeSpawn } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    let child;
    try { child = spawn(command, args, { cwd, env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], detached: true }); } catch { reject(fail('not_configured')); return; }
    const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} } };
    const chunks = []; let size = 0, overflow = false, stderr = Buffer.alloc(0);
    // A child that ends without reading all of its input says so by its exit code.
    if (input !== undefined) { child.stdin.on('error', () => {}); child.stdin.end(input); }
    const take = chunk => { if (!stdoutBytes) return; size += chunk.length; if (size > stdoutBytes) { overflow = true; chunks.length = 0; kill(); } else if (onData) onData(chunk); else chunks.push(chunk); };
    child.stdout.on('data', take);
    child.stderr.on('data', onData ? take : chunk => { stderr = Buffer.concat([stderr, chunk]).subarray(-LIMITS.stderrBytes); });
    const onAbort = () => kill();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', () => { signal?.removeEventListener('abort', onAbort); reject(fail('not_configured')); });
    child.on('close', code => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) reject(signal.reason);
      else if (overflow) reject(fail('too_much_output'));
      else resolve({ code, stdout: Buffer.concat(chunks).toString('utf8'), stderr: stderr.toString('utf8') });
    });
  });
}

/** Why yt-dlp failed, as one of the fixed codes, from the operator's descriptions of that site's refusals. */
export function refusalCode(site, stderr) {
  for (const [code, key] of [['blocked', 'blocked'], ['login_required', 'loginRequired'], ['unavailable', 'unavailable']]) if (site[key].some(pattern => pattern.test(stderr))) return code;
  return 'failed';
}

const text = (value, max) => typeof value === 'string' ? value.slice(0, max) : '';
/** What is kept of yt-dlp's metadata (all of it external text, bounded here and cleaned where it is rendered). */
export function metadataOf(info) {
  if (!plainObject(info)) throw fail('failed');
  const duration = Number(info.duration);
  // No length (a live stream, a page that is not one video): not something to listen to from start to end.
  if (info.is_live === true || !Number.isFinite(duration) || duration <= 0) throw fail('unavailable');
  const chapters = (Array.isArray(info.chapters) ? info.chapters : []).slice(0, 40).flatMap(chapter => Number.isFinite(chapter?.start_time) && Number.isFinite(chapter?.end_time) ? [{ startMs: Math.round(chapter.start_time * 1000), endMs: Math.round(chapter.end_time * 1000), title: text(chapter.title, 80) }] : []);
  return {
    id: typeof info.id === 'string' && /^[A-Za-z0-9_.-]{1,96}$/.test(info.id) ? info.id : null,
    title: text(info.title, 300), uploader: text(info.uploader, 120) || text(info.channel, 120), durationMs: Math.round(duration * 1000),
    uploadDate: /^\d{8}$/.test(info.upload_date ?? '') ? info.upload_date : '', description: text(info.description, 1200),
    tags: (Array.isArray(info.tags) ? info.tags : []).filter(tag => typeof tag === 'string' && tag).slice(0, 16).map(tag => tag.slice(0, 40)), chapters,
  };
}
/**
 * The format to download for listening: the audio-only one with the lowest bitrate whose media host is not one the
 * operator said to skip; without any audio-only format, the smallest format that has sound. Null when there is none.
 */
export function audioFormat(info, site) {
  const host = format => { try { return new URL(format.url).hostname.toLowerCase(); } catch { return ''; } };
  const usable = (Array.isArray(info?.formats) ? info.formats : []).filter(format => plainObject(format) && typeof format.format_id === 'string' && /^[A-Za-z0-9_.+-]{1,64}$/.test(format.format_id) && !format.format_id.startsWith('-')
    && typeof format.acodec === 'string' && format.acodec !== 'none' && !site.skipHosts.includes(host(format)));
  const rate = format => [format.abr, format.tbr].find(value => Number.isFinite(value) && value > 0) ?? Infinity;
  const audioOnly = usable.filter(format => format.vcodec === 'none').sort((a, b) => rate(a) - rate(b));
  return (audioOnly[0] ?? usable.sort((a, b) => rate(a) - rate(b))[0])?.format_id ?? null;
}
/**
 * The format to download for stills: the video stream with the fewest lines (then the lowest bitrate) whose media host
 * is not one the operator said to skip; sound does not matter. Null when there is none.
 */
export function videoFormat(info, site) {
  const host = format => { try { return new URL(format.url).hostname.toLowerCase(); } catch { return ''; } };
  const usable = (Array.isArray(info?.formats) ? info.formats : []).filter(format => plainObject(format) && typeof format.format_id === 'string' && /^[A-Za-z0-9_.+-]{1,64}$/.test(format.format_id) && !format.format_id.startsWith('-')
    && typeof format.vcodec === 'string' && format.vcodec !== 'none' && format.ext !== 'mhtml' && !site.skipHosts.includes(host(format)));
  const lines = format => Number.isFinite(format.height) && format.height >= 100 ? format.height : Infinity;
  const rate = format => [format.tbr, format.vbr].find(value => Number.isFinite(value) && value > 0) ?? Infinity;
  return usable.sort((a, b) => lines(a) - lines(b) || rate(a) - rate(b))[0]?.format_id ?? null;
}

// Platform subtitles: external text like the rest, bounded here. yt-dlp writes them as SubRip (subs.<language>.srt).
export const SUBTITLES = Object.freeze({ fileBytes: 2 * 1024 * 1024, cues: 4000, cueChars: 300, totalChars: 200000 });
/**
 * Which subtitle file to read among the work directory's `names`: an uploaded Chinese one before an AI-made one (its
 * language begins `ai-`), then by name. -> { name, kind: 'uploaded' | 'ai' } or null.
 */
export function subtitleFile(names) {
  const found = names.flatMap(name => {
    const language = /^subs\.([A-Za-z0-9_-]{1,32})\.srt$/.exec(name)?.[1];
    return language && /^(?:ai-)?zh/i.test(language) ? [{ name, kind: /^ai-/i.test(language) ? 'ai' : 'uploaded' }] : [];
  }).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'uploaded' ? -1 : 1) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return found[0] ?? null;
}
const STAMP = /^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})/;
/**
 * A SubRip text as timed segments `[{ startMs, endMs, text }]` in time order: markup and control characters out, each
 * cue at most SUBTITLES.cueChars characters, at most SUBTITLES.cues cues and SUBTITLES.totalChars characters in all
 * (the rest is left out). Anything that is not a cue is skipped.
 */
export function parseSrt(input) {
  if (typeof input !== 'string') return [];
  const segments = []; let total = 0;
  for (const block of input.slice(0, SUBTITLES.fileBytes).replace(/^﻿/, '').replace(/\r\n?/g, '\n').split(/\n[ \t]*\n/)) {
    if (segments.length >= SUBTITLES.cues || total >= SUBTITLES.totalChars) break;
    const lines = block.replace(/^\n+/, '').split('\n'), at = lines.findIndex(line => STAMP.test(line.trim()));
    // A cue is an optional number line, the times, then its text.
    if (at < 0 || at > 1) continue;
    const [h1, m1, s1, ms1, h2, m2, s2, ms2] = STAMP.exec(lines[at].trim()).slice(1).map(Number);
    if (m1 > 59 || s1 > 59 || m2 > 59 || s2 > 59) continue;
    const startMs = ((h1 * 60 + m1) * 60 + s1) * 1000 + ms1, endMs = ((h2 * 60 + m2) * 60 + s2) * 1000 + ms2;
    if (endMs < startMs) continue;
    const text = lines.slice(at + 1).join(' ').replace(/<[^>]{0,64}>|\{\\[^}]{0,64}\}/g, '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()
      .slice(0, Math.min(SUBTITLES.cueChars, SUBTITLES.totalChars - total));
    if (!text) continue;
    segments.push({ startMs, endMs, text }); total += text.length;
  }
  return segments.sort((a, b) => a.startMs - b.startMs);
}
