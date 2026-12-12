// operator/providers/video-feeds.json: where her own feed of new videos comes from (./feeds.js) and how its answer is
// read. Optional; which site it is and what its answer looks like are the operator's, never this repository's. Same
// rules as ./config.js: an unknown key is refused by the preflight (`strict`) and ignored with one warning at run time;
// any other problem is VIDEO_FEEDS_CONFIG (the feed is then off, and only the feed; the preflight refuses the deploy).
import fs from 'node:fs';
import path from 'node:path';

const FIELDS = ['id', 'title', 'uploader', 'duration'];

/** Every key this release reads. */
export const KEYS = Object.freeze({
  schemaVersion: { required: true, range: '1', since: '0.10.0' },
  site: { required: true, range: 'the id of a site of providers/video.json', since: '0.10.0' },
  url: { required: true, range: 'https://..., the one page that is asked for', since: '0.10.0' },
  link: { required: true, range: 'https://... with {id} once: the link of one video', since: '0.10.0' },
  items: { required: true, range: 'dotted path to the list of entries', since: '0.10.0' },
  fields: { required: true, range: 'dotted paths inside one entry', since: '0.10.0', keys: FIELDS },
  code: { required: true, range: 'dotted path to the answer\'s own result code (a number)', since: '0.10.0' },
  okCodes: { required: true, range: '1..8 integers', since: '0.10.0' },
  loginCodes: { required: true, range: '1..8 integers: not signed in', since: '0.10.0' },
  blockedCodes: { required: true, range: '1..8 integers: refused', since: '0.10.0' },
  blockedHttp: { required: true, range: '1..8 HTTP statuses 400..599: refused', since: '0.10.0' },
  curl: { required: false, range: '[absolute executable, ...fixed arguments], at most 8 strings; a stand-in, only while `url` and `link` are both on a .invalid host', since: '0.10.0' },
});

const fail = (code, fields) => Object.assign(new Error(code), { code, ...(fields ? { fields } : {}) });
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fieldName = name => String(name).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || '_';
const dotted = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}(\.[A-Za-z0-9_-]{1,64}){0,11}$/.test(value);
const integers = (value, min, max) => Array.isArray(value) && value.length >= 1 && value.length <= 8 && value.every(item => Number.isSafeInteger(item) && item >= min && item <= max);
function address(value) {
  if (typeof value !== 'string' || value.length > 2048 || !value.startsWith('https://') || /[\s\u0000-\u001f\u007f]/.test(value)) return false;
  try { const url = new URL(value); return !url.username && !url.password; } catch { return false; }
}

// What stands in for curl in staging and tests. Names under .invalid never lead anywhere (RFC 2606), so a file with a
// real address can only be asked for by the system's curl: with any other program it is not a valid file.
const standIn = c => Array.isArray(c.curl) && c.curl.length >= 1 && c.curl.length <= 8 && c.curl.every(item => typeof item === 'string' && item && item.length <= 1024 && !item.includes('\0')) && path.isAbsolute(c.curl[0])
  && [c.url, c.link].every(value => new URL(value).hostname.endsWith('.invalid'));

/** -> { config, unknown: [field] }; throws VIDEO_FEEDS_CONFIG. */
export function validate(c) {
  if (!plainObject(c)) throw fail('VIDEO_FEEDS_CONFIG');
  const unknown = Object.keys(c).filter(key => !Object.hasOwn(KEYS, key)).map(fieldName);
  if (plainObject(c.fields)) unknown.push(...Object.keys(c.fields).filter(key => !FIELDS.includes(key)).map(key => 'fields.' + fieldName(key)));
  const code = Number.MAX_SAFE_INTEGER;
  if (c.schemaVersion !== 1 || typeof c.site !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(c.site) || !address(c.url)
    || !address(c.link) || c.link.split('{id}').length !== 2 || !dotted(c.items) || !dotted(c.code)
    || !plainObject(c.fields) || !FIELDS.every(key => dotted(c.fields[key]))
    || !['okCodes', 'loginCodes', 'blockedCodes'].every(key => integers(c[key], -code, code)) || !integers(c.blockedHttp, 400, 599)
    || c.curl !== undefined && !standIn(c)) throw fail('VIDEO_FEEDS_CONFIG');
  return { config: { ...Object.fromEntries(Object.keys(KEYS).filter(key => c[key] !== undefined).map(key => [key, c[key]])), fields: Object.fromEntries(FIELDS.map(key => [key, c.fields[key]])) }, unknown };
}

/** The checked config, or null when the operator has not written the file. Same demands on the file and same `strict`
 * and `warn` as ./config.js `load`. */
export function load(file, { strict = false, warn = line => process.stderr.write(line + '\n') } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw fail('VIDEO_FEEDS_CONFIG');
  let stat; try { stat = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw fail('VIDEO_FEEDS_CONFIG'); }
  if (!stat.isFile() || stat.size > 65536 || (stat.mode & 0o077) !== 0) throw fail('VIDEO_FEEDS_CONFIG');
  let raw; try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw fail('VIDEO_FEEDS_CONFIG'); }
  const { config, unknown } = validate(raw);
  if (unknown.length && strict) throw fail('CONFIG_UNKNOWN_KEY', unknown);
  if (unknown.length) warn(`providers/video-feeds.json: ignoring unknown keys ${unknown.join(', ')}`);
  return config;
}
