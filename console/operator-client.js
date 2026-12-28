// Browser-only transport. Never attach this bearer to the conversation executor or model tools.
export const TOKEN_KEY = 'companion-world:operator:v1';
// The local port open-world.mjs forwards the room page to (not a secret; absent = no room button).
export const ROOM_PORT_KEY = 'companion-world:room-port:v1';
export function validRoomPort(value) {
  return typeof value === 'string' && /^[1-9]\d{3,4}$/.test(value) && Number(value) >= 1024 && Number(value) <= 65535 ? Number(value) : null;
}
// Only this operator access code (and the room's local port beside it) may enter sessionStorage; never model credentials.
export function consumeOperatorFragment({ location, history, storage }) {
  if (!location.hash?.startsWith('#companion-operator=')) return false;
  const match = /^#companion-operator=([A-Za-z0-9_-]{32,256})(?:&room=(\d+))?$/.exec(location.hash);
  try {
    if (!match || (match[2] !== undefined && !validRoomPort(match[2]))) return false;
    storage.setItem(TOKEN_KEY, match[1]);
    if (match[2] !== undefined) storage.setItem(ROOM_PORT_KEY, match[2]); else storage.removeItem?.(ROOM_PORT_KEY);
    return true;
  } catch { return false; }
  finally { history.replaceState(history.state, '', `${location.pathname}${location.search}`); }
}
export function modelPayload(model, apiKey = '') {
  return { model: model.trim(), ...(apiKey === '' ? {} : { apiKey }) };
}
export function validModel(value) {
  return value?.provider === 'deepseek' && typeof value.model === 'string'
    && typeof value.configured === 'boolean' && ['unconfigured', 'configured', 'verified', 'error'].includes(value.status)
    && (value.configured ? value.status !== 'unconfigured' : value.status === 'unconfigured')
    && (value.lastTest === undefined || (typeof value.lastTest?.ok === 'boolean' && Number.isFinite(value.lastTest.at)
      && (value.lastTest.code === undefined || typeof value.lastTest.code === 'string')));
}
export function qqPayload(allowedCallerUID) {
  const uid = allowedCallerUID.trim();
  if (!/^[0-9]+$/.test(uid)) throw Object.assign(new Error('invalid_qq_uid'), { code: 'invalid_qq_uid' });
  return { allowedCallerUID: uid };
}
/** The owner's WeChat conversation: the remark code the owner has as a friend of her WeChat account (Z00..Z99). */
export function wechatPayload(ownerAccount) {
  const account = String(ownerAccount ?? '').trim().toUpperCase();
  if (!/^Z\d{2}$/.test(account)) throw Object.assign(new Error('invalid_wechat_account'), { code: 'invalid_wechat_account' });
  return { ownerAccount: account };
}
/** GET /wechat: what the WeChat bridge reports (absent until ops/prepare-wechat.mjs has run). */
export function validWeChat(value) {
  return Boolean(value) && ['connected', 'loggedIn', 'configured', 'paused'].every(key => typeof value[key] === 'boolean')
    && (value.driverState === null || typeof value.driverState === 'string')
    && (value.driver === undefined || (typeof value.driver?.expected === 'string' && (value.driver.version === null || typeof value.driver.version === 'string')));
}
/** The daily cap (CNY, 0.01–1000): the only spend setting. Below it everything runs; at it every model call stops. */
export function spendPayload(draft) {
  const value = { dailyCapYuan: Number(draft?.dailyCapYuan) };
  if (!(value.dailyCapYuan >= 0.01 && value.dailyCapYuan <= 1000)) {
    throw Object.assign(new Error('invalid_spend_settings'), { code: 'invalid_spend_settings' });
  }
  return value;
}
export function validSpend(value) {
  return value && typeof value.day === 'string' && ['spentYuan', 'reservedYuan', 'capYuan', 'percent'].every(key => Number.isFinite(value[key]))
    && ['normal', 'exhausted'].includes(value.tier)
    && value.byTier && typeof value.byTier === 'object';
}
const usageNumbers = row => ['used', 'calls', 'ok', 'failed', 'busyMs', 'costYuan'].every(key => Number.isFinite(row?.[key]))
  && row.denied && typeof row.denied === 'object' && row.units && typeof row.units === 'object';
/** POST /providers/key: a provider's key as typed (trimmed, printable, no spaces). */
export function providerKeyPayload(provider, apiKey) {
  const key = String(apiKey ?? '').trim();
  if (typeof provider !== 'string' || !provider || !/^[\x21-\x7e]{1,4096}$/.test(key)) throw Object.assign(new Error('invalid_provider_key'), { code: 'invalid_provider_key' });
  return { provider, apiKey: key };
}
/** GET /providers: who holds a key, and who serves what. `managed: 'model'` is DeepSeek, whose key is set with the model
 * form; `'local'` is this host, which needs no key. `capabilities` (the rows it serves now) and `available` (true, false
 * with `unavailable` saying why, or null: the gateway does not run it) are absent from an older gateway. */
export function validProviders(value) {
  return Array.isArray(value?.providers) && value.providers.every(item => typeof item?.id === 'string' && typeof item.title === 'string' && typeof item.configured === 'boolean' && ['model', 'providers', 'local'].includes(item.managed)
    && (item.capabilities === undefined || Array.isArray(item.capabilities) && item.capabilities.every(entry => typeof entry?.id === 'string' && typeof entry.title === 'string'))
    && (item.available === undefined || item.available === null || typeof item.available === 'boolean') && (item.unavailable === undefined || typeof item.unavailable === 'string'));
}
/** GET /initiative/log: the newest runs she was asked to start herself, newest first. */
export function validInitiations(value) {
  return Array.isArray(value?.items) && value.items.every(item => typeof item?.id === 'string' && ['waiting', 'issued', 'closed'].includes(item.status)
    && (item.outcome === null || typeof item.outcome === 'string') && Number.isFinite(item.createdAt));
}
/** How one of them stands, as two label keys: `result` (waiting, issued, sent, partial, unknown, failed, declined,
 * dropped, deferred) and, for a dropped or deferred one, the `reason` it was not sent. */
export function initiationResult(item) {
  if (item.status !== 'closed') return { result: item.status, reason: null };
  const [result, reason] = String(item.outcome).split(':');
  return { result, reason: ['dropped', 'deferred'].includes(result) && /^[a-z_]{1,32}$/.test(reason ?? '') ? reason : null };
}
/** GET /jobs: the content service's background jobs, newest first (people as opaque labels). */
export function validJobs(value) {
  return Array.isArray(value?.jobs) && value.jobs.every(job => typeof job?.id === 'string' && typeof job.status === 'string' && Number.isFinite(job.createdAt)
    && (job.failureCode === null || typeof job.failureCode === 'string') && (job.result === null || typeof job.result === 'string') && typeof job.notice?.state === 'string');
}
/** How telling the person about a finished job stands, as two label keys: `state` (none, pending, carry, issued, or
 * for a closed one its outcome: sent, partial, unknown, declined, carried, expired, dropped) and a `reason` code. */
export function jobNotice(job) {
  const { state, outcome } = job.notice, [head, tail] = String(outcome ?? '').split(':'), reason = /^[a-z_]{1,32}$/.test(tail ?? '') ? tail : null;
  if (state === 'closed') return { state: /^[a-z_]{1,32}$/.test(head) ? head : 'closed', reason };
  return { state, reason: state === 'carry' ? reason ?? (/^[a-z_]{1,32}$/.test(head) ? head : null) : null };
}
/** GET /usage: today's row per capability (model-gateway usage ledger); counts only, no row has a limit. */
export function validUsage(value) {
  return value && typeof value.day === 'string' && Array.isArray(value.rows) && value.rows.every(row => typeof row.id === 'string' && typeof row.title === 'string' && ['paid', 'local'].includes(row.kind) && usageNumbers(row)
    // `provider`: who serves the row now (`deepseek`, `local` or an adapter's id); absent from an older gateway.
    && (row.provider === undefined || typeof row.provider === 'string'));
}
/** GET /usage/history: finished days, newest first; a day lists only the capabilities that were used. */
export function validUsageHistory(value) {
  return value && Array.isArray(value.days) && value.days.every(day => typeof day.day === 'string' && day.rows && typeof day.rows === 'object' && Object.values(day.rows).every(usageNumbers));
}
const STICKER_MIMES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'], STICKER_BYTES = 2 * 1024 * 1024;
const stickerWord = value => typeof value === 'string' && [...value].length >= 1 && value.length <= 12 && !/[\n\0]/.test(value);
/** GET /stickers: her sticker library. Each picture has a level (owner, public, pending) and how many different
 * people sent it: a number, never who. */
export function validStickers(value) {
  return Boolean(value) && Number.isInteger(value.publicThreshold) && Number.isFinite(value.rejected) && Array.isArray(value.stickers)
    && value.stickers.every(item => item && /^[a-f0-9]{64}$/.test(item.hash) && typeof item.name === 'string' && Array.isArray(item.tags) && item.tags.every(tag => typeof tag === 'string')
      && ['owner', 'public', 'pending'].includes(item.level) && ['active', 'disabled'].includes(item.status) && Number.isFinite(item.senders) && Number.isFinite(item.uses)
      && (item.description === undefined || typeof item.description === 'string'));
}
/** GET /stickers/image: one library picture as a data URL for an <img> (the page's policy allows `data:` images). */
export function stickerDataUrl(value) {
  if (!STICKER_MIMES.includes(value?.mime) || typeof value.data !== 'string' || value.data.length > Math.ceil(STICKER_BYTES / 3) * 4 + 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value.data)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' });
  return `data:${value.mime};base64,${value.data}`;
}
/** A sticker's name and tags as typed: a name of 1–12 characters, at most 6 tags of at most 12 (one line,
 * separated like a card's tags). */
export function stickerWords(name, line) {
  const word = String(name ?? '').trim(), tags = cardTags(line);
  if (!stickerWord(word) || tags.length > 6 || !tags.every(stickerWord)) throw Object.assign(new Error('invalid_sticker'), { code: 'invalid_sticker' });
  return { name: word, tags };
}
/** A picture chosen for upload as base64: PNG, JPEG, GIF or WebP of at most 2 MiB, checked here by its first bytes
 * (the content service checks again). Only the bytes are sent, never a file name or path. */
export async function readStickerFile(file) {
  const invalid = () => Object.assign(new Error('invalid_sticker_image'), { code: 'invalid_sticker_image' });
  if (!file || !(file.size > 0) || file.size > STICKER_BYTES) throw invalid();
  const bytes = new Uint8Array(await file.arrayBuffer()), ascii = (from, to) => String.fromCharCode(...bytes.subarray(from, to));
  const known = ascii(1, 4) === 'PNG' && bytes[0] === 137 || bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 || /^GIF8[79]a$/.test(ascii(0, 6)) || ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP';
  if (!known) throw invalid();
  let binary = ''; for (let p = 0; p < bytes.length; p += 8192) binary += String.fromCharCode(...bytes.subarray(p, p + 8192));
  return btoa(binary);
}
/** Read-only query of GET /people/merge/preview: two people by their opaque labels, `from` folded into `into`. */
export function mergeQuery({ from, into } = {}) {
  if (![from, into].every(label => typeof label === 'string' && LABEL.test(label)) || from === into) throw new Error('invalid_merge_query');
  return `?${new URLSearchParams({ from, into }).toString()}`;
}
/** GET /people/portrait: one person (by opaque label). */
export function portraitQuery({ person } = {}) {
  if (typeof person !== 'string' || !LABEL.test(person)) throw new Error('invalid_portrait_query');
  return `?${new URLSearchParams({ person }).toString()}`;
}
/** GET /people/portrait: the current portrait sentence by sentence (whether it is shown, what each rests on: a fact,
 * a digest, or gone), the versions it replaced, and whether it is locked. */
export function validPortrait(value) {
  const day = item => item === null || typeof item === 'string', at = item => item === null || Number.isFinite(item);
  const source = item => typeof item?.id === 'string' && (item.kind === 'gone' || item.kind === 'fact' && typeof item.key === 'string' && typeof item.value === 'string' || item.kind === 'digest' && typeof item.summary === 'string' || item.kind === 'relation' && typeof item.text === 'string');
  const version = item => typeof item?.id === 'string' && at(item.at) && day(item.day) && typeof item.text === 'string';
  return typeof value?.person === 'string' && LABEL.test(value.person) && typeof value.owner === 'boolean' && typeof value.locked === 'boolean'
    && (value.current === null || version(value.current) && Array.isArray(value.current.sentences) && value.current.sentences.every(item => typeof item?.text === 'string' && typeof item.shown === 'boolean' && Array.isArray(item.sources) && item.sources.every(source)))
    && Array.isArray(value.versions) && value.versions.every(version);
}
/** GET /people/relations: every relation kept between two people (relations.js), one per pair: the two opaque labels,
 * what a is to b and b to a, when it was written, whether it is shown now; and how the last nightly run went. No name. */
export function validRelations(value) {
  const day = item => item === null || typeof item === 'string', at = item => item === null || Number.isFinite(item);
  return Boolean(value) && Array.isArray(value.relations) && value.relations.every(item => typeof item?.id === 'string' && LABEL.test(item.a) && LABEL.test(item.b) && typeof item.aOwner === 'boolean' && typeof item.bOwner === 'boolean'
    && typeof item.relation === 'string' && typeof item.inverse === 'string' && day(item.day) && at(item.at) && typeof item.shown === 'boolean')
    && Boolean(value.state) && day(value.state.lastDay) && at(value.state.lastAt) && (value.state.last === null || typeof value.state.last === 'object' && Number.isFinite(value.state.last.written)) && Number.isSafeInteger(value.state.skipped);
}
/** GET /people/merge/preview: both sides (label, accounts, counts by kind), the conflicting facts, the settings as they
 * would be, and whether either is in a turn. */
export function validMergePreview(value) {
  const counts = side => side && LABEL.test(side.label) && typeof side.owner === 'boolean' && Array.isArray(side.actors) && ['facts', 'experiences', 'digests', 'notes', 'intents', 'appraisals'].every(key => Number.isSafeInteger(side.counts?.[key]))
    && Number.isSafeInteger(side.rows) && Number.isSafeInteger(side.conversations) && Number.isSafeInteger(side.diaries) && Number.isFinite(side.relationship);
  return Boolean(value) && counts(value.into) && counts(value.from) && Array.isArray(value.conflicts) && value.conflicts.every(pair => typeof pair?.key === 'string' && typeof pair.intoId === 'string' && typeof pair.fromId === 'string')
    && ['reach', 'openDiary'].every(key => ['into', 'from', 'merged'].every(part => typeof value.settings?.[key]?.[part] === 'boolean')) && typeof value.inTurn === 'boolean';
}
export function validPeople(value) {
  return value && Array.isArray(value.people) && value.people.every(p => typeof p.personId === 'string' && typeof p.label === 'string' && typeof p.owner === 'boolean' && Array.isArray(p.actors))
    && Number.isFinite(value.limit) && Number.isFinite(value.admitted);
}
/** GET /groups: her QQ groups (and WeChat groups, by the WeChat bridge's 16-hex code, when that bridge is there) with
 * Authority's switch and counts for each, and the group-chat settings. */
export function validGroups(value) {
  return Boolean(value) && typeof value.available === 'boolean' && (value.wechatAvailable === undefined || typeof value.wechatAvailable === 'boolean') && Array.isArray(value.settings?.callNames) && value.settings.callNames.every(name => typeof name === 'string')
    && Array.isArray(value.groups) && value.groups.every(row => typeof row?.groupId === 'string' && (row.capabilityId === 'wechat' ? /^[0-9a-f]{16}$/ : /^[1-9]\d{0,19}$/).test(row.groupId) && typeof row.name === 'string' && typeof row.present === 'boolean'
      && ['none', 'enabled', 'disabled'].includes(row.state) && (row.memberCount === null || Number.isFinite(row.memberCount)) && ['members', 'messages', 'digests'].every(key => Number.isFinite(row[key])) && (row.lastReplyAt === null || Number.isFinite(row.lastReplyAt)));
}
/** POST /groups/settings: the other names she answers to in a group, as typed (separated by commas): at most 8, each
 * of 2 to 12 characters. One character is refused: it would be "called" by ordinary sentences all the time. */
export function callNamesPayload(typed) {
  const names = [...new Set(String(typed ?? '').split(/[,，、\n]/).map(name => name.normalize('NFKC').trim()).filter(Boolean))];
  if (names.length > 8 || names.some(name => [...name].length < 2 || [...name].length > 12 || /[\p{Cc}]/u.test(name))) throw Object.assign(new Error('invalid_call_names'), { code: 'invalid_call_names' });
  return { callNames: names };
}
export function validConversations(value) {
  return Array.isArray(value) && value.every(c => typeof c.streamId === 'string' && typeof c.label === 'string' && typeof c.audience === 'string' && Number.isFinite(c.messages));
}
/** An account shown only partially (first two and last two characters): the last part of a channel's actor ID. */
export function maskAccount(externalActorId) {
  const uid = /:([^:]+)$/.exec(externalActorId || '')?.[1];
  return uid ? (uid.length <= 4 ? '****' : uid.slice(0, 2) + '*'.repeat(uid.length - 4) + uid.slice(-2)) : '—';
}
export function validQQ(value) {
  return value && ['loggedIn', 'connected', 'configured', 'callerConfigured', 'paused'].every(key => typeof value[key] === 'boolean')
    && (value.sessionId === undefined || typeof value.sessionId === 'string');
}
export function operatorOrigin(location, { sameOrigin = false } = {}) {
  if (location.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(location.hostname)) {
    throw Object.assign(new Error('loopback_required'), { code: 'loopback_required' });
  }
  const host = location.hostname === '::1' ? '[::1]' : location.hostname;
  if (sameOrigin) return `http://${host}${location.port ? ':' + location.port : ''}`;
  return `http://${host}:3082`;
}
// Authority operator codes (never its message) mapped to localized console codes.
const SERVER_ERRORS = { VALIDATION_ERROR: 'validation_error', INVALID_REQUEST: 'invalid_request', BODY_TOO_LARGE: 'body_too_large', OPERATION_FAILED: 'operation_failed', CONFLICT: 'revision_conflict' };
/** Read-only query of GET /memory: one owner (opaque label or "none") and the page cursor. Never a raw person ID. */
export function memoryQuery({ person, beforeRevision } = {}) {
  if (person !== undefined && !/^(p-[0-9a-f]{6}|none)$/.test(person) || beforeRevision !== undefined && !(Number.isSafeInteger(beforeRevision) && beforeRevision >= 0)) throw new Error('invalid_memory_query');
  const query = new URLSearchParams({ ...(person === undefined ? {} : { person }), ...(beforeRevision === undefined ? {} : { beforeRevision: String(beforeRevision) }) }).toString();
  return query ? `?${query}` : '';
}
/** The kinds of what she wrote (GET /self/written), in the order the page offers them. */
export const WRITTEN_TYPES = ['diary', 'digest', 'mood', 'note', 'self', 'activity', 'wake', 'portrait'];
/** Read-only query of GET /self/written: kinds, Beijing days, a substring, a person label, marked only, the page. */
export function writtenQuery({ types, from, to, q, person, flagged, offset, limit } = {}) {
  const day = value => value === undefined || value === '' || /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (types !== undefined && !(Array.isArray(types) && types.every(type => WRITTEN_TYPES.includes(type))) || !day(from) || !day(to)
    || q !== undefined && (typeof q !== 'string' || q.length > 100) || person !== undefined && person !== '' && !LABEL.test(person)
    || flagged !== undefined && typeof flagged !== 'boolean' || offset !== undefined && !(Number.isSafeInteger(offset) && offset >= 0) || limit !== undefined && !(Number.isSafeInteger(limit) && limit >= 1 && limit <= 100)) throw new Error('invalid_written_query');
  const query = new URLSearchParams({
    ...(types?.length ? { types: types.join(',') } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}), ...(q?.trim() ? { q: q.trim() } : {}),
    ...(person ? { person } : {}), ...(flagged ? { flagged: '1' } : {}), ...(offset ? { offset: String(offset) } : {}), ...(limit ? { limit: String(limit) } : {}),
  }).toString();
  return query ? `?${query}` : '';
}
/** GET /self/written: a page of entries (kind, time, ID, text, sources, person label, marks) with the totals and the rules. */
export function validWritten(value) {
  const entry = item => WRITTEN_TYPES.includes(item?.type) && typeof item.id === 'string' && (item.at === null || Number.isFinite(item.at)) && typeof item.text === 'string'
    && Array.isArray(item.sources) && Array.isArray(item.flags) && item.flags.every(flag => typeof flag?.rule === 'string' && typeof flag.match === 'string');
  return Boolean(value) && Array.isArray(value.items) && value.items.every(entry) && Number.isSafeInteger(value.total) && Number.isSafeInteger(value.offset) && typeof value.more === 'boolean'
    && Number.isSafeInteger(value.flaggedTotal) && Array.isArray(value.rules) && value.rules.every(rule => typeof rule?.name === 'string');
}
/** The entries as a file the browser saves (made here, sent nowhere): JSON (the entries as the route gave them) or
 * Markdown (one section an entry: kind, time, person, marks, ID, sources, then the full text). `words(key)` names
 * kinds and rules in the page's language. */
export function writtenExport(items, format, words = key => key, filters = {}) {
  if (format === 'json') return JSON.stringify({ exportedAt: new Date().toISOString(), filters, items }, null, 2);
  const stamp = at => at === null || at === undefined ? '—' : new Date(at).toISOString().replace('T', ' ').slice(0, 16) + 'Z';
  return [`# ${words('written.exportTitle')}`, '', ...items.flatMap(item => [
    `## ${words(`written.type.${item.type}`)} · ${stamp(item.at)}${item.person ? ` · ${item.person}` : ''}`, '',
    ...(item.flags.length ? [`- ${words('written.flags')}: ${item.flags.map(flag => `${words(`written.rule.${flag.rule}`)}（${flag.match}）`).join('；')}`] : []),
    `- ID: \`${item.id}\``, ...(item.sources.length ? [`- ${words('written.sources')}: ${item.sources.map(id => `\`${id}\``).join(', ')}`] : []), '',
    ...(item.text ? item.text.split('\n').map(line => `> ${line}`) : [`> —`]), '']),
  ].join('\n');
}
/** Read-only query of GET /stickers/image: the one library picture, by the hash of its bytes. */
export function stickerQuery({ hash } = {}) {
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('invalid_sticker_query');
  return `?${new URLSearchParams({ hash }).toString()}`;
}
/** Read-only query of GET /memory/sources: the one memory item whose source observations are read. */
/** GET /initiative: her private wake-up: the two switches, how many times a day and the window of the day, each
 * person's switch, her moods and notes and the wake log (a page each, newest first; `more`), and each person's inbox. */
export function validWake(value) {
  const words = list => Array.isArray(list) && list.every(item => typeof item?.text === 'string' && Number.isFinite(item.at));
  const people = list => Array.isArray(list) && list.every(item => typeof item?.person === 'string' && /^p-[0-9a-f]{6}$/.test(item.person) && typeof item.enabled === 'boolean');
  return typeof value?.wake?.enabled === 'boolean' && Number.isInteger(value.wake.count) && [value.wake.from, value.wake.to].every(item => typeof item === 'string' && /^\d\d:\d\d$/.test(item))
    && typeof value.reach?.enabled === 'boolean' && people(value.reach.people) && (value.fuse == null || typeof value.fuse.name === 'string') && words(value.moods) && words(value.notes)
    && Array.isArray(value.log) && value.log.every(entry => ['wake', 'skip', 'sleep', 'work'].includes(entry?.type) && Number.isFinite(entry.at))
    // Which of the lists go on past this page (an Authority before pages sends none).
    && (value.more === undefined || ['moods', 'notes', 'log'].every(key => typeof value.more?.[key] === 'boolean'))
    // Her night (an Authority before it sends none): its two centres, whether she is asleep, tonight's times or null.
    && (value.sleep === undefined || [value.sleep?.sleepAt, value.sleep?.wakeAt].every(item => typeof item === 'string' && /^\d\d:\d\d$/.test(item)) && typeof value.sleep.asleep === 'boolean'
      && (value.sleep.night === null || Number.isFinite(value.sleep.night?.sleepAt) && Number.isFinite(value.sleep.night.wakeAt)))
    // Each person's inbox (an Authority before it sends none).
    && (value.inbox === undefined || Array.isArray(value.inbox) && value.inbox.every(entry => typeof entry?.person === 'string' && /^p-[0-9a-f]{6}$/.test(entry.person) && Array.isArray(entry.items)
      && entry.items.every(item => typeof item?.id === 'string' && typeof item.kind === 'string' && typeof item.status === 'string' && typeof item.rule === 'string')))
    // Timed things (an Authority before them sends none): each person's (opaque labels) and hers; times and states, no text.
    && (value.timed === undefined || validTimed(value.timed))
    // Her workspace as the executor last reported it (an Authority before it sends none): sizes, names and times only.
    && (value.workspace == null || validWorkspace(value.workspace))
    // The operator's clear of it (an Authority before it sends none): asked for and not done (why the last try failed),
    // and the last one done; counts and times only.
    && (value.workspaceClear == null || Number.isFinite(value.workspaceClear.requestedAt) && (value.workspaceClear.failed === undefined || typeof value.workspaceClear.failed?.code === 'string' && Number.isFinite(value.workspaceClear.failed.at)))
    && (value.workspaceCleared == null || count(value.workspaceCleared.files) && count(value.workspaceCleared.dirs) && Number.isFinite(value.workspaceCleared.at));
}
const count = value => Number.isSafeInteger(value) && value >= 0;
function validTimed(value) {
  const item = entry => typeof entry?.id === 'string' && typeof entry.at === 'string' && ['once', 'daily', 'weekly'].includes(entry.repeat) && (entry.nextAt === null || Number.isFinite(entry.nextAt)) && typeof entry.state === 'string' && entry.text === undefined && entry.progress === undefined
    && (entry.quiet === undefined || entry.quiet === true && (entry.toldAt === null || Number.isFinite(entry.toldAt)));
  return Array.isArray(value?.people) && Array.isArray(value.self) && value.self.every(item)
    && value.people.every(entry => typeof entry?.person === 'string' && /^p-[0-9a-f]{6}$/.test(entry.person) && Array.isArray(entry.items) && entry.items.every(row => item(row) && typeof row.entityId === 'string'));
}
function validWorkspace(value) {
  return count(value.bytes) && count(value.files) && count(value.maxBytes) && Number.isFinite(value.at) && Array.isArray(value.list)
    && value.list.every(entry => typeof entry?.path === 'string' && count(entry.bytes) && Number.isFinite(entry.at) && (entry.outside === undefined || entry.outside === true));
}
/** GET /self/reflection: what she keeps for herself, persona card by persona card: her items, her self document and
 * the versions it replaced, the owner's lock; how the last nightly reflection went; and what she read on her own. */
export function validReflection(value) {
  // Where it came from: her own, one person (an opaque label), or mixed (an Authority before it sends none).
  const origin = item => (item.origin === undefined || ['own', 'mixed'].includes(item.origin) || item.origin === 'person' && LABEL.test(item.person)) && (item.share === undefined || item.share === true);
  const version = item => typeof item?.id === 'string' && typeof item.text === 'string' && origin(item);
  return Array.isArray(value?.cards) && value.cards.every(card => typeof card?.cardId === 'string' && typeof card.locked === 'boolean' && typeof card.current === 'boolean'
    && (card.doc === null || version(card.doc)) && Array.isArray(card.versions) && card.versions.every(version)
    && Array.isArray(card.items) && card.items.every(item => typeof item?.id === 'string' && ['wonder', 'want', 'view'].includes(item.kind) && typeof item.text === 'string' && typeof item.state === 'string' && origin(item)))
    && Boolean(value.reflection) && typeof value.reflection === 'object' && Number.isFinite(value.reflection.skipped)
    // What she read on her own (an Authority before it sends none).
    && (value.activities === undefined || Array.isArray(value.activities) && value.activities.every(row => typeof row?.id === 'string' && Number.isFinite(row.at) && typeof row.status === 'string'))
    && (value.activitiesMore === undefined || typeof value.activitiesMore === 'boolean');
}
const LABEL = /^p-[0-9a-f]{6}$/, money = value => Number.isFinite(value) && value >= 0;
/** GET /spend/people: today's spend by person (opaque labels), what matches nobody now, and the rest (the owner's own
 * chats, groups, her own runs, background work). */
export function validSpendPeople(value) {
  return typeof value?.day === 'string' && ['capYuan', 'totalYuan', 'unmatchedYuan', 'rest'].every(key => money(value[key])) && Array.isArray(value.people)
    && value.people.every(row => typeof row?.personId === 'string' && LABEL.test(row.label) && money(row.yuan) && Number.isFinite(row.percentOfCap));
}
/** The ceiling record (GET /ceilings): a short name, today's count, the kept days' count and the last time. */
export function validCeilings(value) {
  return typeof value?.day === 'string' && Number.isInteger(value.keptDays) && Array.isArray(value.rows) && value.rows.length <= 200
    && value.rows.every(row => typeof row?.name === 'string' && /^[a-z]+\.[a-z_]+$/.test(row.name) && [row.today, row.days].every(n => Number.isInteger(n) && n >= 0) && typeof row.lastAt === 'string' && Number.isFinite(Date.parse(row.lastAt)));
}
/** What changed from one version of a text to the next, by character: the part that went and the part that came
 * (what the two share at both ends is left out). */
export function textChange(from, to) {
  const a = [...String(from ?? '')], b = [...String(to ?? '')];
  let head = 0, tail = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return { removed: a.slice(head, a.length - tail).join(''), added: b.slice(head, b.length - tail).join('') };
}
/** Query of GET /initiative and GET /self/reflection: the page older than `before` (a time). */
export function pageQuery({ before } = {}) {
  if (!Number.isSafeInteger(before) || before < 0) throw new Error('invalid_page_query');
  return `?${new URLSearchParams({ before: String(before) }).toString()}`;
}
export function sourcesQuery({ id } = {}) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('invalid_memory_query');
  return `?${new URLSearchParams({ id }).toString()}`;
}
export async function operatorRequest({ location, token, path, payload, query, fetchImpl = fetch, signal, sameOrigin = false }) {
  if (!token) throw Object.assign(new Error('authorization_required'), { code: 'authorization_required' });
  if (!['/world', '/world/pause', '/persona', '/persona/preview', '/persona/cards', '/persona/cards/update', '/persona/cards/activate', '/persona/cards/delete', '/persona/inbox', '/persona/inbox/confirm', '/model', '/model/test', '/qq', '/wechat', '/memory', '/memory/consolidation', '/memory/sources', '/memory/retention', '/memory/public', '/memory/intent/delete', '/initiative/timer/delete', '/diary/publish', '/diary/open', '/diary/open/listed', '/diary/open/code', '/memory/forget-preview', '/memory/forget', '/memory/cleanup/pending', '/memory/cleanup/status', '/runtime', '/speech', '/voice/reference', '/voice/reference/remove', '/voice/default', '/voice/test', '/people', '/people/attach', '/people/merge/preview', '/people/merge', '/people/merge/undo', '/people/portrait', '/people/relations', '/people/relations/delete', '/conversations', '/spend', '/spend/settings', '/usage', '/usage/history', '/providers', '/providers/key', '/providers/clear', '/initiative/log', '/initiative/poke', '/initiative', '/initiative/wake', '/initiative/sleep/wake', '/initiative/settings', '/self/reflection', '/self/written', '/self/initiative/delete', '/self/doc/lock', '/self/doc/clear', '/self/item/delete', '/jobs', '/jobs/cancel', '/stickers', '/stickers/image', '/stickers/update', '/stickers/upload', '/stickers/describe', '/stickers/approve', '/stickers/reject', '/stickers/settings', '/conversation/settings', '/groups', '/groups/enable', '/groups/disable', '/groups/settings', '/spend/people', '/ceilings', '/workspace/clear'].includes(path)) throw new Error('unsupported_operator_path');
  if (['/model', '/model/test', '/memory/intent/delete', '/initiative/timer/delete', '/diary/open/listed', '/diary/open/code', '/persona/cards/update', '/persona/cards/activate', '/persona/cards/delete', '/persona/inbox/confirm', '/people/attach', '/people/merge', '/people/merge/undo', '/people/relations/delete', '/spend/settings', '/providers/key', '/providers/clear', '/initiative/poke', '/initiative/wake', '/initiative/sleep/wake', '/initiative/settings', '/self/initiative/delete', '/self/doc/lock', '/self/doc/clear', '/self/item/delete', '/jobs/cancel', '/stickers/update', '/stickers/upload', '/stickers/describe', '/stickers/approve', '/stickers/reject', '/stickers/settings', '/conversation/settings', '/speech', '/voice/reference', '/voice/reference/remove', '/voice/default', '/voice/test', '/groups/enable', '/groups/disable', '/groups/settings', '/workspace/clear'].includes(path) && payload === undefined) throw new Error('operator_post_required');
  if (['/runtime', '/diary/open', '/people', '/people/merge/preview', '/people/portrait', '/people/relations', '/conversations', '/spend', '/usage', '/usage/history', '/providers', '/initiative/log', '/initiative', '/self/reflection', '/self/written', '/jobs', '/stickers', '/stickers/image', '/memory/consolidation', '/memory/sources', '/memory/cleanup/status', '/groups', '/spend/people', '/ceilings'].includes(path) && payload !== undefined) throw new Error('operator_get_required');
  if (query !== undefined && (!['/memory', '/memory/sources', '/stickers/image', '/people/merge/preview', '/people/portrait', '/self/written', '/initiative', '/self/reflection'].includes(path) || payload !== undefined) || ['/memory/sources', '/stickers/image', '/people/merge/preview', '/people/portrait'].includes(path) && query === undefined) throw new Error('operator_query_unsupported');
  const response = await fetchImpl(`${operatorOrigin(location, { sameOrigin })}${path}${query === undefined ? '' : path === '/memory/sources' ? sourcesQuery(query) : path === '/stickers/image' ? stickerQuery(query) : path === '/people/merge/preview' ? mergeQuery(query) : path === '/people/portrait' ? portraitQuery(query) : path === '/self/written' ? writtenQuery(query) : ['/initiative', '/self/reflection'].includes(path) ? pageQuery(query) : memoryQuery(query)}`, {
    method: payload === undefined ? 'GET' : 'POST',
    mode: sameOrigin ? 'same-origin' : 'cors', credentials: 'omit', cache: 'no-store', redirect: 'error',
    headers: { Authorization: `Bearer ${token}`, ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    signal: signal || AbortSignal.timeout(12000),
  });
  let body;
  try { body = await response.json(); } catch { throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' }); }
  if (!response.ok || body?.ok !== true) {
    // Do not echo a remote message: it could reflect the credential or request headers.
    const code = response.status === 401 || response.status === 403 ? 'authorization_required'
      : response.status === 409 ? 'revision_conflict'
      : typeof body?.error?.code === 'string' && /^[a-z_]{1,64}$/.test(body.error.code) ? body.error.code
      : Object.hasOwn(SERVER_ERRORS, body?.error?.code) ? SERVER_ERRORS[body.error.code] : 'request_failed';
    // A validation error may name the field and the rule it broke (Authority never sends the content back).
    const error = body?.error, detail = code === 'validation_error' && typeof error?.field === 'string' && /^[A-Za-z]{1,32}$/.test(error.field) && ['maxChars', 'maxItems', 'required', 'invalid'].includes(error.rule)
      ? { field: error.field, rule: error.rule, ...(Number.isSafeInteger(error.limit) && error.limit > 0 ? { limit: error.limit } : {}) } : null;
    // A refused group operation says which condition was not met (a fixed word, never content).
    const reason = typeof error?.reason === 'string' && /^[a-z_]{1,32}$/.test(error.reason) ? error.reason : null;
    throw Object.assign(new Error(code), { code, status: response.status, ...(detail ? { detail } : {}), ...(reason ? { reason } : {}) });
  }
  return body.value;
}
const PERSONA_TEXT = ['name', 'userCallName', 'identity', 'speechStyle', 'relationshipStage'], PERSONA_LISTS = ['traits', 'boundaries', 'principles'];
export const PERSONA_FIELDS = [...PERSONA_TEXT, ...PERSONA_LISTS, 'examples'];
export function personaPatch(draft) {
  const patch = {};
  for (const key of PERSONA_TEXT) patch[key] = draft[key] || '';
  for (const key of PERSONA_LISTS) patch[key] = (draft[key] || '').split('\n').map(line => line.trim()).filter(Boolean);
  patch.examples = (draft.examples || []).map(({ user, assistant }) => ({ user: user || '', assistant: assistant || '' }));
  return patch;
}
export function personaDraft(value) {
  return Object.fromEntries(PERSONA_FIELDS.map(key => [key, key === 'examples'
    ? (Array.isArray(value.examples) ? value.examples : []).map(({ user, assistant }) => ({ user: user || '', assistant: assistant || '' }))
    : Array.isArray(value[key]) ? value[key].join('\n') : value[key] || '']));
}
/** Export format: the persona fields as pretty JSON, the same shape import accepts. */
export function personaExport(draft) {
  return JSON.stringify(personaPatch(draft), null, 2) + '\n';
}
/** Import a persona file into an editor draft; omitted fields take the default persona's values. Saving stays explicit. */
export function personaImport(source, defaults) {
  let value;
  try { value = JSON.parse(source); } catch { value = null; }
  if (value?.persona && typeof value.persona === 'object') value = value.persona;
  const bad = !value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !PERSONA_FIELDS.includes(key))
    || PERSONA_TEXT.some(key => key in value && typeof value[key] !== 'string')
    || PERSONA_LISTS.some(key => key in value && (!Array.isArray(value[key]) || value[key].some(item => typeof item !== 'string')))
    || ('examples' in value && (!Array.isArray(value.examples) || value.examples.some(item => typeof item?.user !== 'string' || typeof item?.assistant !== 'string')));
  if (bad) throw Object.assign(new Error('invalid_persona_file'), { code: 'invalid_persona_file' });
  return personaDraft({ ...defaults, ...value });
}
/** GET /persona/cards (and what the card operations answer): the library, exactly one card current. */
export function validCards(value) {
  return Boolean(value) && Number.isSafeInteger(value.personaRevision) && Array.isArray(value.cards)
    && value.cards.every(card => card && typeof card.id === 'string' && typeof card.title === 'string' && Array.isArray(card.tags) && card.tags.every(tag => typeof tag === 'string') && typeof card.summary === 'string' && typeof card.current === 'boolean' && card.persona && typeof card.persona === 'object')
    && value.cards.filter(card => card.current).length === 1;
}
/** A card's tags as typed on one line: separated by commas, 、 or spaces. */
export function cardTags(line) {
  return [...new Set(String(line || '').split(/[,，、;；\s]+/).map(tag => tag.trim()).filter(Boolean))];
}
/** A card bundle (deploy/persona/build-cards.mjs): several cards, each a title, tags, summary and persona fields.
 * Checked here for shape and the card limits; Authority checks the persona again when it is written. */
export function parseCardBundle(source) {
  let value;
  try { value = JSON.parse(source); } catch { value = null; }
  const text = (item, limit, empty) => typeof item === 'string' && item.trim().length <= limit && (empty || item.trim().length > 0) && !/[\u0000-\u001f\u007f]/u.test(item);
  const persona = item => Boolean(item) && typeof item === 'object' && !Array.isArray(item) && Object.keys(item).every(key => PERSONA_FIELDS.includes(key))
    && PERSONA_TEXT.every(key => !(key in item) || typeof item[key] === 'string')
    && PERSONA_LISTS.every(key => !(key in item) || (Array.isArray(item[key]) && item[key].every(entry => typeof entry === 'string')))
    && (!('examples' in item) || (Array.isArray(item.examples) && item.examples.every(entry => entry && typeof entry.user === 'string' && typeof entry.assistant === 'string' && Object.keys(entry).every(key => key === 'user' || key === 'assistant'))));
  const card = item => Boolean(item) && typeof item === 'object' && Object.keys(item).every(key => ['title', 'tags', 'summary', 'persona'].includes(key))
    && text(item.title, 40) && Array.isArray(item.tags) && item.tags.length <= 6 && item.tags.every(tag => text(tag, 12)) && text(item.summary, 60, true) && persona(item.persona);
  const ok = value && value.kind === 'big-fat-fish/persona-cards' && value.version === 1 && Array.isArray(value.cards) && value.cards.length > 0 && value.cards.length <= 24
    && value.cards.every(card) && new Set(value.cards.map(item => item.title.trim())).size === value.cards.length;
  if (!ok) throw Object.assign(new Error('invalid_card_bundle'), { code: 'invalid_card_bundle' });
  return value.cards.map(item => ({ title: item.title.trim(), tags: item.tags.map(tag => tag.trim()), summary: item.summary.trim(), persona: item.persona }));
}
/** What importing a bundle would do to the library, matched by title: per card 'create', 'update' (with the fields
 * that change) or 'same'. `blocked` is 'duplicate' (a title names two library cards) or 'full' (over the limit). */
export function cardSyncPlan(library, bundle) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  let blocked = null;
  const items = bundle.map(card => {
    const matches = library.cards.filter(existing => existing.title === card.title);
    if (matches.length > 1) blocked = 'duplicate';
    const existing = matches[0];
    if (!existing) return { title: card.title, action: 'create', changed: [], card };
    const changed = [...['tags', 'summary'].filter(key => !same(existing[key], card[key])), ...Object.keys(card.persona).filter(key => !same(existing.persona?.[key], card.persona[key]))];
    return { title: card.title, action: changed.length ? 'update' : 'same', id: existing.id, current: existing.current, changed, card };
  });
  const limit = Number.isFinite(library.limit) ? library.limit : 24;
  if (!blocked && library.cards.length + items.filter(item => item.action === 'create').length > limit) blocked = 'full';
  return { items, blocked };
}
/** GET /persona/inbox: off (`enabled: false`), or the card bundle in the persona inbox: none, invalid (`reason`),
 * pending (its sha256, file time and text, checked here like an uploaded bundle) or already imported (`importedAt`). */
export function validInbox(value) {
  if (!value || typeof value !== 'object' || typeof value.enabled !== 'boolean') return false;
  if (!value.enabled || value.state === 'none') return true;
  if (value.state === 'invalid') return typeof value.reason === 'string';
  const file = typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.sha256) && Number.isFinite(value.mtime);
  return value.state === 'pending' ? file && typeof value.source === 'string' : value.state === 'imported' && file && Number.isFinite(value.importedAt);
}
/** What a sync preview was made against: if this differs when it is confirmed, the library changed in between. */
export function cardLibraryStamp(library) {
  return JSON.stringify([library.personaRevision, library.cards.map(card => [card.id, card.title, card.tags, card.summary, card.persona, card.updatedAt])]);
}
export function validWorld(value) {
  return value && typeof value.world?.paused === 'boolean' && Number.isSafeInteger(value.world.revision)
    && Number.isSafeInteger(value.persona?.revision) && value.persona.value && value.counts
    && ['facts', 'notes', 'experiences', 'pending'].every(key => Number.isFinite(value.counts[key]))
    && Array.isArray(value.channels) && Array.isArray(value.bindings) && validModel(value.model);
}
