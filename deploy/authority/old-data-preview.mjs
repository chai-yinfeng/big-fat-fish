#!/usr/bin/env node
// Old data preview: how much of each kind of data the current release no longer reads (or no longer writes) is still
// in a data root, so the owner can decide what to delete. It ONLY COUNTS: it deletes, changes and migrates nothing.
// The owner runs it on the production host as the service user:
//   sudo -u companion -H bash -c 'cd ~ && ~/.local/opt/companion/bin/node ~/src/companion/current/ops/old-data-preview.mjs'
//   ... ops/old-data-preview.mjs --json              the same, as JSON
//   ... ops/old-data-preview.mjs --base <data root>  another data root (default ~/.local/share/companion-world-v1)
// Read-only: the Authority database is opened as ops/preflight.mjs and ops/diag-export.mjs open it: immutable=1 and
// read-only, so no lock is taken and nothing can be written (Authority keeps the rollback journal, not WAL; a read that
// races a commit is retried). Every other file is only stat'ed and read with readFileSync. No file is written, no
// network, no token. The configuration files read (operator/authority.json, model-gateway.json, content.json,
// qq-bridge.json, wechat-bridge.json) are read only for the paths in them; the gateway's credentials file
// (settings.json) is never opened.
// Output: per kind, a count, the earliest and latest time (Beijing time), about how many bytes, and what deleting it
// would mean. Never a text, a name, an account, a tag or a key: only numbers, fixed words and code-made key names.
// A file that is not there is "不存在"; one that cannot be read (permissions, invalid JSON) is "读不到" and the rest goes on.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

export const DEFAULT_BASE = path.join(os.homedir(), '.local/share/companion-world-v1');
const BEIJING = 8 * 3600_000;
/** Metadata keys the current release reads or writes (authority/src). Anything else is not read by anyone.
 * `memory.settings` is no longer read either, but a rollback to 1fd34d7 still goes by it: not to be reported as unknown. */
export const KNOWN_METADATA_KEYS = Object.freeze(['state', 'revision', 'streamEpochs', 'reflection', 'initiative', 'initiative.log', 'initiations',
  'consolidation', 'cleanupAcks', 'personaCards', 'openDiary', 'spend.tagKey', 'conversation.settings', 'groups.settings', 'personaInbox.imported', 'memory.settings']);
const OLD_SPEND_SETTINGS = Object.freeze(['reducedPercent', 'restrictedPercent', 'personPercent']);
const OLD_INITIATIVE = Object.freeze(['outreach', 'due', 'nextReason']);
const OLD_FUSES = Object.freeze(['per_person_day', 'per_person_week', 'per_hour']);
const SAFE_KEY = /^[A-Za-z0-9._-]{1,40}$/;

const bytesOf = value => value === undefined ? 0 : Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value));
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const time = value => Number.isSafeInteger(value) && value > 0 ? value : null;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const beijing = ms => Number.isFinite(ms) ? new Date(ms + BEIJING).toISOString().slice(0, 16).replace('T', ' ') : null;

/** A JSON file: `{ status: 'ok', value, size, mtimeMs }`, `{ status: 'missing' }` or `{ status: 'unreadable' }`. */
function readJson(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return { status: 'unreadable' };
    return { status: 'ok', value: JSON.parse(fs.readFileSync(file, 'utf8')), size: stat.size, mtimeMs: stat.mtimeMs };
  } catch (error) { return { status: error?.code === 'ENOENT' ? 'missing' : 'unreadable' }; }
}
/** A JSON-lines file, each line parsed (a bad line is null). */
function readJsonLines(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return { status: 'unreadable' };
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } });
    return { status: 'ok', value: lines, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch (error) { return { status: error?.code === 'ENOENT' ? 'missing' : 'unreadable' }; }
}
/** A path named in a config file (absolute), else the default under the data root. */
const configured = (base, config, key, fallback) => {
  const file = readJson(path.join(base, 'operator', config));
  const value = file.status === 'ok' ? file.value?.[key] : undefined;
  return typeof value === 'string' && path.isAbsolute(value) ? value : path.join(base, fallback);
};
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Reads what this preview needs from the Authority database: `{ status, data? }`. */
function readDatabase(base) {
  const authority = readJson(path.join(base, 'operator/authority.json'));
  if (authority.status !== 'ok') return { status: authority.status };
  const prefix = '/authority/state/', databasePath = authority.value?.databasePath;
  if (typeof databasePath !== 'string' || !databasePath.startsWith(prefix)) return { status: 'unreadable' };
  const file = path.join(base, 'authority-data', databasePath.slice(prefix.length));
  if (path.dirname(file) !== path.join(base, 'authority-data')) return { status: 'unreadable' };
  try { fs.accessSync(file, fs.constants.R_OK); } catch (error) { return { status: error?.code === 'ENOENT' ? 'missing' : 'unreadable' }; }
  const url = pathToFileURL(file); url.searchParams.set('immutable', '1');
  for (let attempt = 0; attempt < 3; attempt++) {
    let db = null;
    try {
      db = new DatabaseSync(url, { readOnly: true });
      const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
      const metadata = tables.has('metadata') ? db.prepare('SELECT key,value FROM metadata').all() : [];
      const diaries = tables.has('diaries') ? db.prepare('SELECT id,kind,status,world_at AS worldAt,body FROM diaries').all() : [];
      const sources = tables.has('diary_sources') ? new Map(db.prepare('SELECT diary_id AS id,COUNT(*) AS n FROM diary_sources GROUP BY diary_id').all().map(row => [row.id, row.n])) : new Map();
      return { status: 'ok', data: { metadata, diaries, sources } };
    } catch { sleep(200); }
    finally { try { db?.close(); } catch { /* nothing was written */ } }
  }
  return { status: 'unreadable' };
}

/** One kind of old data. `times`: ms or YYYY-MM-DD strings. `detail`: numbers only. */
function row(id, title, source, effect, { status = 'ok', count = 0, times = [], bytes = 0, detail } = {}) {
  const stamps = times.map(value => typeof value === 'string' && DAY.test(value) ? Date.parse(value + 'T00:00:00+08:00') : time(value)).filter(value => value !== null).sort((a, b) => a - b);
  return { id, title, source, status, count: status === 'ok' ? count : null, earliest: status === 'ok' && stamps.length ? stamps[0] : null,
    latest: status === 'ok' && stamps.length ? stamps.at(-1) : null, bytes: status === 'ok' ? bytes : null, ...(detail && status === 'ok' ? { detail } : {}), effect };
}
const metaValue = (db, key) => {
  const found = db.data.metadata.find(entry => entry.key === key);
  if (!found) return { present: false };
  try { return { present: true, value: JSON.parse(found.value), bytes: bytesOf(found.value) }; } catch { return { present: true, value: undefined, bytes: bytesOf(found.value) }; }
};

/** Every kind, counted. `base`: the data root. */
export function preview(base = DEFAULT_BASE) {
  const db = readDatabase(base), rows = [];
  const dbStatus = db.status, fromDb = dbStatus === 'ok';

  // 1, 2. Diaries of the old format: the console (console/view.js `dated`) shows any diary that is not v 2 with a day
  // and kind private/open under the "旧版" mark; the diary writer, the wake briefing and the reflection read v 2 only.
  const dated = (diary, body) => body?.v === 2 && typeof body.day === 'string' && (diary.kind === 'private' || diary.kind === 'open');
  const legacy = { private: [], public: [], other: [] };
  if (fromDb) for (const diary of db.data.diaries) {
    let body = null; try { body = JSON.parse(diary.body); } catch { /* counted as old */ }
    if (dated(diary, body)) continue;
    legacy[diary.kind === 'private' ? 'private' : diary.kind === 'public' ? 'public' : 'other'].push({ diary, at: time(body?.at) ?? time(diary.worldAt) });
  }
  const diaryRow = list => ({ status: dbStatus, count: list.length, times: list.map(item => item.at), bytes: list.reduce((sum, item) => sum + bytesOf(item.diary.body), 0),
    detail: { sources: list.reduce((sum, item) => sum + (db.data?.sources.get(item.diary.id) ?? 0), 0) } });
  rows.push(row('diary.legacyPrivate', '旧版自动日记（旧格式私密日记）', 'Authority 库 diaries 表：kind=private，body.v 不是 2',
    '控制台「日记」里带“旧版自动日记”标签的条目不再显示；新版日记、醒来简报和自省整理只读 v2 日记，不受影响。明细 sources 是它们挂着的 diary_sources 行数。',
    diaryRow(legacy.private)));
  const publicRow = diaryRow(legacy.public);
  publicRow.detail = { ...publicRow.detail, drafts: legacy.public.filter(item => item.diary.status === 'draft').length, published: legacy.public.filter(item => item.diary.status === 'published').length };
  rows.push(row('diary.legacyPublic', '旧版公开日记（草稿和已发布）', 'Authority 库 diaries 表：kind=public',
    '控制台「日记」里带“旧版”标签的公开日记草稿/已发布条目不再显示，草稿也不能再点“发布”；公开日记已停止生成，新版不读。', publicRow));
  rows.push(row('diary.legacyOther', '其他旧格式日记', 'Authority 库 diaries 表：kind 不是 private/public，且不是 v2 的 open',
    '同上：控制台按旧格式列出，新版不读。', diaryRow(legacy.other)));

  // 3. The wake log: an entry of the release before reach-outs (e1fb7b2) has no `reach` array; the console shows it as
  // "旧版本记录". `intentDue`: wake-ups for the old reason intent_due; `oldSkipDays`: days skipped for daily_limit or
  // quiet_hours, reasons no release since writes.
  {
    const log = fromDb ? metaValue(db, 'initiative.log') : null, list = Array.isArray(log?.value) ? log.value : [];
    const old = list.filter(entry => isObject(entry) && entry.type !== 'skip' && !Array.isArray(entry.reach));
    const oldSkips = list.filter(entry => isObject(entry) && entry.type === 'skip' && isObject(entry.counts) && ['daily_limit', 'quiet_hours'].some(reason => entry.counts[reason] > 0));
    rows.push(row('wake.oldEntries', '醒来日志里的旧版本记录', "Authority 库 metadata 'initiative.log'：不是 skip 且没有 reach 数组的条目",
      '控制台「醒来日志」里标“旧版本记录（当时只演算、不发送）”的行消失；调度、保险和找人只看新记录。日志本身只留最新 300 条，旧记录也会被逐步挤掉。',
      { status: dbStatus, count: old.length, times: old.map(entry => entry.at), bytes: old.reduce((sum, entry) => sum + bytesOf(entry), 0),
        detail: { logEntries: list.length, intentDue: list.filter(entry => isObject(entry) && entry.reason === 'intent_due').length, oldSkipDays: oldSkips.length } }));
  }

  // 4. ownerDecisions (c312fd6, removed by f773f94 "One spend cap"; both after f8ebe02): not read by any release since.
  {
    const value = fromDb ? metaValue(db, 'ownerDecisions') : null, list = Array.isArray(value?.value) ? value.value : [];
    rows.push(row('metadata.ownerDecisions', "metadata 'ownerDecisions'（旧“待你决定”）", "Authority 库 metadata 'ownerDecisions'（authority/src/limits.js 注释：不再读）",
      '新版不读；这个键在 f8ebe02 之后加入、在 a6a636e 里去掉，回退到 f8ebe02 也不读。条目里可能有被提醒人的名字，删掉少存一份。',
      { status: dbStatus, count: value?.present ? (Array.isArray(value.value) ? list.length : 1) : 0, times: list.map(entry => entry?.createdAt), bytes: value?.bytes ?? 0,
        detail: { open: list.filter(entry => entry?.status === 'open').length, withName: list.filter(entry => typeof entry?.name === 'string').length } }));
  }

  // 5, 6. The initiations key: `quiet` (removed by 8be3654 "Remove quiet hours") and, on items, `fields`/`decisionId`
  // (the person-share notices of c312fd6/0f4f06c, removed by f773f94).
  {
    const value = fromDb ? metaValue(db, 'initiations') : null, state = isObject(value?.value) ? value.value : {};
    const quiet = Object.hasOwn(state, 'quiet');
    rows.push(row('initiations.quiet', "metadata 'initiations' 里的 quiet（安静时段）", "Authority 库 metadata 'initiations'.quiet（authority/src/initiations.js 注释：不再读）",
      '新版不读（已没有安静时段）。回退到 a6a636e 之前的版本（如 f8ebe02）时安静时段回到默认 23:30–08:00，主人改过的时间丢失。',
      { status: dbStatus, count: quiet ? 1 : 0, bytes: quiet ? bytesOf(state.quiet) : 0 }));
    const items = Array.isArray(state.items) ? state.items.filter(isObject) : [];
    const old = items.filter(item => Object.hasOwn(item, 'fields') || Object.hasOwn(item, 'decisionId') || item.notice === 'person_share');
    rows.push(row('initiations.oldNoticeFields', '主动记录里旧版提醒的字段（fields / decisionId / person_share）', "Authority 库 metadata 'initiations'.items",
      '新版只显示这些已结束请求的结果，不读这两个字段（fields.label 里曾是人名和账号）。请求记录本身最多保留 50 条，会被自然挤掉；这两个字段在 f8ebe02 之后加入、a6a636e 里去掉。',
      { status: dbStatus, count: old.length, times: old.map(item => item.createdAt ?? item.endedAt), bytes: old.reduce((sum, item) => sum + bytesOf(item.fields) + bytesOf(item.decisionId), 0),
        detail: { withFields: old.filter(item => Object.hasOwn(item, 'fields')).length, withDecisionId: old.filter(item => Object.hasOwn(item, 'decisionId')).length, items: items.length } }));
  }

  // 7. The initiative key: `wake.perDay` ("What an earlier release stored (`perDay`) is ignored") and the 6b fields
  // `outreach`, `due`, `nextReason` (e7b923e, removed by e1fb7b2).
  {
    const value = fromDb ? metaValue(db, 'initiative') : null, own = isObject(value?.value) ? value.value : {};
    const present = { perDay: isObject(own.wake) && Object.hasOwn(own.wake, 'perDay'), ...Object.fromEntries(OLD_INITIATIVE.map(key => [key, Object.hasOwn(own, key)])) };
    rows.push(row('initiative.oldFields', "metadata 'initiative' 里的旧字段（wake.perDay、outreach、due、nextReason）", "Authority 库 metadata 'initiative'（authority/src/initiative-state.js _wakeSettings 注释）",
      '新版不读；这些是 6b 版醒来（e7b923e，早于 f8ebe02）的字段，f8ebe02 起就不再读，回退到 f8ebe02 也不受影响。',
      { status: dbStatus, count: Object.values(present).filter(Boolean).length, times: [own.outreach?.at],
        bytes: (present.perDay ? bytesOf(own.wake.perDay) : 0) + OLD_INITIATIVE.reduce((sum, key) => sum + (present[key] ? bytesOf(own[key]) : 0), 0),
        detail: Object.fromEntries(Object.entries(present).map(([key, on]) => [key, on ? 1 : 0])) }));
    // The three reach-out fuses besides `per_day` (authority/src/wake.js REACH.fuses: only `per_day` is read now;
    // initiative-state.js keeps the stored ones as they are when the fuse is written).
    const fuses = isObject(own.reach?.fuses) ? own.reach.fuses : {}, oldFuses = OLD_FUSES.filter(key => Object.hasOwn(fuses, key));
    rows.push(row('initiative.oldFuses', "metadata 'initiative' 里的旧保险（reach.fuses 的 per_person_day、per_person_week、per_hour）", "Authority 库 metadata 'initiative'.reach.fuses（authority/src/wake.js REACH.fuses 注释）",
      '新版只读 per_day（每天找人次数），这三项不读；改保险时原样保留。回退到这一版之前的版本时它们照旧生效；删掉的话回退后这三个保险回到默认 4 / 12 / 3。',
      { status: dbStatus, count: oldFuses.length, bytes: oldFuses.reduce((sum, key) => sum + bytesOf(fuses[key]), 0),
        detail: Object.fromEntries(OLD_FUSES.map(key => [key, oldFuses.includes(key) ? 1 : 0])) }));
  }

  // 8. Metadata keys no code reads or writes.
  {
    const unknown = fromDb ? db.data.metadata.filter(entry => !KNOWN_METADATA_KEYS.includes(entry.key) && entry.key !== 'ownerDecisions') : [];
    rows.push(row('metadata.unknownKeys', 'metadata 里没有代码读写的其他键', 'Authority 库 metadata 表，对照 authority/src 里用到的全部键',
      '没有代码读写这些键；删掉前先确认来源。明细 keys 只列由字母数字和 ._- 组成的键名。',
      { status: dbStatus, count: unknown.length, bytes: unknown.reduce((sum, entry) => sum + bytesOf(entry.value), 0),
        detail: { keys: unknown.map(entry => SAFE_KEY.test(entry.key) ? entry.key : '(不显示)') } }));
  }

  // 9-11. The model gateway's directory (next to its settings file, as model-gateway/server.mjs has it). The gateway
  // runs as the same service user, so these are readable; the credentials file settings.json is never opened.
  const gateway = path.dirname(configured(base, 'model-gateway.json', 'settingsFile', 'model-data/settings.json'));
  {
    const file = readJson(path.join(gateway, 'spend-settings.json')), value = isObject(file.value) ? file.value : {};
    const present = OLD_SPEND_SETTINGS.filter(key => Object.hasOwn(value, key));
    rows.push(row('gateway.spendSettingsOld', 'spend-settings.json 的档位/每人份额字段', '模型网关目录 spend-settings.json（model-gateway/spend.mjs validSpendSettings：只读 dailyCapYuan）',
      '新版只读 dailyCapYuan，改上限时会原样保留这些字段以便回退。删掉后回退到 a6a636e 之前的版本（如 f8ebe02）时，60%/80% 两档和每人份额（40%）回到默认值，主人改过的值丢失。',
      { status: file.status, count: present.length, times: present.length ? [file.mtimeMs] : [], bytes: present.reduce((sum, key) => sum + bytesOf(key) + bytesOf(value[key]) + 4, 0),
        detail: Object.fromEntries(OLD_SPEND_SETTINGS.map(key => [key, present.includes(key) ? 1 : 0])) }));
  }
  {
    const file = readJson(path.join(gateway, 'spend.json')), value = isObject(file.value) ? file.value : {};
    const grants = isObject(value.grants) ? Object.keys(value.grants).length : 0;
    rows.push(row('gateway.spendGrants', 'spend.json 的 grants（每人多给的份额）', '模型网关目录 spend.json（f773f94 起不再读）',
      '新版不读；北京时间翻日时网关重开当天状态，grants 自然消失。只在 f8ebe02 之后、a6a636e 之前的代码里读过。',
      { status: file.status, count: Object.hasOwn(value, 'grants') ? grants : 0, times: Object.hasOwn(value, 'grants') && typeof value.day === 'string' ? [value.day] : [], bytes: bytesOf(value.grants),
        detail: { present: Object.hasOwn(value, 'grants') ? 1 : 0 } }));
  }
  {
    const file = readJson(path.join(gateway, 'usage-limits.json')), limits = isObject(file.value?.limits) ? Object.keys(file.value.limits).length : 0;
    rows.push(row('gateway.usageLimits', 'usage-limits.json（各能力每日次数上限）', '模型网关目录 usage-limits.json（model-gateway/usage-ledger.mjs：既不读也不写）',
      '新版既不读也不写。删掉后回退到 a6a636e 之前的版本（如 f8ebe02）时各能力每日次数上限回到默认值，主人改过的值丢失。count 是文件里的上限条数。',
      { status: file.status, count: limits, times: file.status === 'ok' ? [file.mtimeMs] : [], bytes: file.size ?? 0 }));
  }

  // 12. The bridges' dispatch state: `personNotices` (person-share notices; QQ since before f8ebe02, WeChat from
  // c312fd6; both removed by f773f94).
  const NOTICE_EFFECT = {
    qq: '新版桥不读；只是某天给某个会话发过“份额用完”提醒的记录，只对记录里那一天有用。f8ebe02 读它：若在记录的当天删掉并回退到 f8ebe02，同一个人当天可能再收到一次提醒。',
    wechat: '新版桥不读；只是某天给某个会话发过“份额用完”提醒的记录。只在 f8ebe02 之后、a6a636e 之前的代码里读过，回退到 f8ebe02 也不读。',
  };
  for (const [channel, config, fallback] of [['qq', 'qq-bridge.json', 'qq-data/dispatch.json'], ['wechat', 'wechat-bridge.json', 'wechat-data/dispatch.json']]) {
    const file = readJson(configured(base, config, 'stateFile', fallback)), value = isObject(file.value) ? file.value : {};
    const notices = value.personNotices, streams = isObject(notices?.streams) ? Object.keys(notices.streams).length : 0;
    rows.push(row(`${channel}.personNotices`, `${channel === 'qq' ? 'QQ' : '微信'}桥状态里的 personNotices（每人份额用完的提醒）`, `${fallback}（或 ${config} 的 stateFile）`,
      NOTICE_EFFECT[channel],
      { status: file.status, count: notices === undefined ? 0 : streams, times: typeof notices?.day === 'string' ? [notices.day] : [], bytes: bytesOf(notices),
        detail: { present: notices === undefined ? 0 : 1 } }));
  }

  // 13-15. The demonstration job (its code, capabilities/media/demo-job.js, has been removed; the data remains): its job records,
  // its rows in the usage ledger, and the completion requests that told about it.
  const content = readJson(path.join(base, 'operator/content.json'));
  const mediaRoot = typeof content.value?.store?.root === 'string' && path.isAbsolute(content.value.store.root) ? content.value.store.root : path.join(base, 'media-data');
  const jobsFile = readJson(path.join(mediaRoot, 'jobs.json'));
  const demoJobs = Array.isArray(jobsFile.value?.jobs) ? jobsFile.value.jobs.filter(job => isObject(job) && job.capability === 'demo') : [];
  rows.push(row('demo.jobs', '演示任务的任务记录', '内容服务 media-data/jobs.json：capability=demo',
    '控制台「后台任务」列表里的演示任务记录消失；已结束的记录本身最多保留 100 条，会被自然挤掉。演示任务的代码已删除，这些记录没有对应的执行者，但数据还在。',
    { status: jobsFile.status, count: demoJobs.length, times: demoJobs.map(job => job.createdAt), bytes: demoJobs.reduce((sum, job) => sum + bytesOf(job), 0),
      detail: { queuedOrRunning: demoJobs.filter(job => ['queued', 'running'].includes(job.status)).length, jobs: Array.isArray(jobsFile.value?.jobs) ? jobsFile.value.jobs.length : 0 } }));
  {
    const today = readJson(path.join(gateway, 'usage-ledger.json')), history = readJsonLines(path.join(gateway, 'usage-history.jsonl'));
    const days = [];
    if (isObject(today.value?.rows?.demo)) days.push({ day: today.value.day, row: today.value.rows.demo });
    for (const line of history.value ?? []) if (isObject(line?.rows?.demo)) days.push({ day: line.day, row: line.rows.demo });
    const status = today.status === 'unreadable' || history.status === 'unreadable' ? 'unreadable' : today.status === 'missing' && history.status === 'missing' ? 'missing' : 'ok';
    rows.push(row('demo.ledger', '用量账本里演示任务的行', '模型网关目录 usage-ledger.json（今天）和 usage-history.jsonl（历史）：rows.demo',
      '控制台用量里不再有演示任务那一行；演示任务不调用模型、不花钱，金额不受影响。count 是有演示行的天数。',
      { status, count: days.length, times: days.map(entry => entry.day), bytes: days.reduce((sum, entry) => sum + bytesOf(entry.row) + 7, 0),
        detail: { calls: days.reduce((sum, entry) => sum + (Number.isSafeInteger(entry.row.calls) ? entry.row.calls : 0), 0), todayHasDemo: isObject(today.value?.rows?.demo) ? 1 : 0 } }));
  }
  {
    const value = fromDb ? metaValue(db, 'initiations') : null, items = Array.isArray(value?.value?.items) ? value.value.items.filter(isObject) : [];
    const ids = new Set(demoJobs.map(job => job.id)), told = items.filter(item => item.kind === 'completion' && ids.has(item.jobRef));
    rows.push(row('demo.completions', '告知演示任务完成的主动请求', "Authority 库 metadata 'initiations'.items：kind=completion，jobRef 指向上面的演示任务",
      '控制台主动记录列表少这几行。一条完成告知在任务还会被列出时用来防止重复告知，要删应先删对应的演示任务记录。jobs.json 读不到时这里也标读不到；任务记录已被挤掉的旧告知认不出来。',
      { status: fromDb ? (jobsFile.status === 'unreadable' ? 'unreadable' : 'ok') : dbStatus, count: told.length, times: told.map(item => item.createdAt), bytes: told.reduce((sum, item) => sum + bytesOf(item), 0) }));
  }
  return { base, database: dbStatus, generatedAt: Date.now(), rows };
}

// ---- output ----
const STATUS = { ok: '可读', missing: '不存在', unreadable: '读不到' };
const width = text => [...String(text)].reduce((sum, char) => sum + (char.codePointAt(0) > 0x2e7f ? 2 : 1), 0);
const pad = (text, size) => String(text) + ' '.repeat(Math.max(0, size - width(text)));
const size = bytes => bytes === null ? '—' : bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
const detailText = detail => Object.entries(detail ?? {}).map(([key, value]) => `${key}=${Array.isArray(value) ? (value.join(',') || '无') : value}`).join(' ');

export function table(result) {
  const head = ['#', '类别', '状态', '条数', '最早（北京时间）', '最晚（北京时间）', '约占'];
  const body = result.rows.map((entry, index) => [String(index + 1), entry.title, STATUS[entry.status] ?? entry.status, entry.count ?? '—',
    beijing(entry.earliest) ?? '—', beijing(entry.latest) ?? '—', size(entry.bytes)]);
  const widths = head.map((_, column) => Math.max(...[head, ...body].map(line => width(line[column]))));
  const line = cells => cells.map((cell, column) => pad(cell, widths[column])).join('  ').trimEnd();
  const out = [`旧数据预览（只读，只数数）  数据根：${result.base}  Authority 库：${STATUS[result.database] ?? result.database}`, '', line(head), line(widths.map(n => '-'.repeat(n))), ...body.map(line), ''];
  result.rows.forEach((entry, index) => {
    out.push(`${index + 1}. ${entry.title}`, `   出处：${entry.source}`);
    if (entry.detail) out.push(`   明细：${detailText(entry.detail)}`);
    out.push(`   删掉会怎样：${entry.effect}`);
  });
  out.push('', '这个脚本没有删除或修改任何东西。');
  return out.join('\n') + '\n';
}

function main(argv) {
  const args = [...argv];
  let base = DEFAULT_BASE, json = false;
  while (args.length) {
    const flag = args.shift();
    if (flag === '--json') json = true;
    else if (flag === '--base' && args.length && path.isAbsolute(args[0])) base = args.shift();
    else { process.stderr.write('usage: old-data-preview.mjs [--json] [--base <absolute data root>]\n'); return 2; }
  }
  const result = preview(base);
  process.stdout.write(json ? JSON.stringify(result, null, 2) + '\n' : table(result));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
