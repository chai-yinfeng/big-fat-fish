#!/usr/bin/env node
// Per-incident diagnostic export (docs/DEV_WORKFLOW.md "生产问题的按次导出"). The owner runs it on the production host
// as the service user; running it is the owner's permission for that one export. It only READS the data root: the
// Authority database is opened with immutable=1 (no lock, cannot write, like ops/preflight.mjs) and every other file
// is read with readFileSync. Nothing under the data root is ever written.
//   --list                                   every conversation, no message text: channel, person label (as the
//                                            console's "人与会话" page shows it), conversation label, last activity,
//                                            messages in the last 24 hours / 7 days
//   --stream <s-xxxxxx> | --person <p-xxxxxx|owner>  [--since <time>] [--until <time>] [--wide] [--no-text]
//                                            export one conversation (or all private conversations of one person)
//                                            for a window (default the last 2 hours, at most 72 hours without --wide)
//   --out <dir> (default /srv/companion-diag), --base <data root> (default ~/.local/share/companion-world-v1)
// Times: ISO with a zone (2026-12-04T06:30:00Z), Beijing time without one (2026-12-04 14:30, 2026-12-04T14:30:00),
// or Beijing HH:MM of today. Output: a new directory <UTC stamp>-<label> under --out, directory 2750, files 0640.
// Exports older than 48 hours in --out (this tool's own directories only) are removed first.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
// Release: ops/ sits next to capabilities/; checkout: deploy/authority/.
const tree = fs.existsSync(path.join(here, '../capabilities')) ? path.resolve(here, '..') : path.resolve(here, '../..');
const load = relative => import(pathToFileURL(path.join(tree, relative)).href);
// All three are in a release (deploy/authority/build-release.mjs): the same labels and file names the running services use.
const { opaquePerson, opaqueStream, opaqueMember } = await load('authority/src/context.js');
const { conversationSessionId } = await load('capabilities/conversation/sessions.js');
const { qqRequestId } = await load('capabilities/qq/worker-route.js');

const HOUR = 3600_000, DAY = 24 * HOUR;
export const DEFAULT_WINDOW_MS = 2 * HOUR, MAX_WINDOW_MS = 72 * HOUR, KEEP_MS = 48 * HOUR;
export const DEFAULT_OUT = '/srv/companion-diag';
const BEIJING = 8 * HOUR, OWNER = 'person:owner', SELF = 'person:self', GROUP = 'group:';
const EXPORT_NAME = /^(\d{8}T\d{6}Z)-[A-Za-z0-9_-]{1,40}$/;
const fail = (code, detail) => Object.assign(new Error(code), { code, ...(detail ? { detail } : {}) });
const sha256 = value => createHash('sha256').update(value).digest('hex');

/** capabilities/wechat/source.js wechatRequestId: capabilities/wechat is not in a release, so the same algorithm is
 * here (diag-export.test.mjs checks both agree). */
export const wechatRequestId = ({ streamId, eventId }) => `wechat-message-${sha256(`${streamId}\0${eventId}`)}`;
/** capabilities/wechat/bridge.js sendIdOf, for the same reason. */
export const wechatSendId = (requestId, index) => sha256(`${requestId}\0${index}`).slice(0, 32);
// Each channel's executor config (its own session directory) and bridge config (its own dispatch state).
const CHANNELS = {
  qq: { executor: 'conversation.json', bridge: 'qq-bridge.json', fallbackSessions: 'conversation-data/sessions', fallbackState: 'qq-data/dispatch.json', requestId: qqRequestId },
  wechat: { executor: 'conversation-wechat.json', bridge: 'wechat-bridge.json', fallbackSessions: 'conversation-wechat-data/sessions', fallbackState: 'wechat-data/dispatch.json', requestId: wechatRequestId },
};

/** Event ids that carry an account number (QQ pokes: onebot:v11:poke:<account>:<time>) get the account replaced by a
 * short mark, the same for the same account within one export (keyed by `salt`, random per export and never written).
 * Message ids (onebot:v11:message:<id>) and WeChat's codes are not accounts and stay as they are. */
export function maskEventId(eventId, salt) {
  return typeof eventId === 'string' ? eventId.replace(/^(onebot:v11:poke:)(\d+)(:)/, (_, head, account, tail) => `${head}acct-${createHash('sha256').update(salt).update('\0').update(account).digest('hex').slice(0, 8)}${tail}`) : eventId;
}

export const beijing = ms => Number.isFinite(ms) ? new Date(ms + BEIJING).toISOString().slice(0, 19).replace('T', ' ') : null;
const beijingIso = ms => new Date(ms + BEIJING).toISOString().slice(0, 19) + '+08:00';

/** ISO with a zone, Beijing date/time without one, or Beijing HH:MM[:SS] of today. */
export function parseTime(text, now) {
  if (typeof text !== 'string') throw fail('DIAG_TIME');
  const value = text.trim();
  let ms = NaN;
  if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(value)) {
    const day = new Date(now + BEIJING).toISOString().slice(0, 10), [h, m, s = '0'] = value.split(':');
    ms = Date.parse(`${day}T${h.padStart(2, '0')}:${m}:${s.padStart(2, '0')}+08:00`);
  } else if (/^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?)?$/.test(value)) {
    const [day, time = '00:00:00'] = value.split(/[ T]/);
    ms = Date.parse(`${day}T${time.length === 5 ? time + ':00' : time}+08:00`);
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw fail('DIAG_TIME', value.slice(0, 40));
  return ms;
}

export function parseArgs(argv, now = Date.now()) {
  const opts = { base: path.join(os.homedir(), '.local/share/companion-world-v1'), out: DEFAULT_OUT, wide: false, noText: false, list: false };
  const value = at => { const v = argv[at + 1]; if (v === undefined || v.startsWith('--')) throw fail('DIAG_ARGUMENTS', argv[at]); return v; };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--list') opts.list = true;
    else if (arg === '--wide') opts.wide = true;
    else if (arg === '--no-text') opts.noText = true;
    else if (['--stream', '--person', '--since', '--until', '--out', '--base'].includes(arg)) { opts[arg.slice(2)] = value(i); i++; }
    else throw fail('DIAG_ARGUMENTS', arg.slice(0, 40));
  }
  for (const key of ['base', 'out']) if (!path.isAbsolute(opts[key])) throw fail('DIAG_ARGUMENTS', '--' + key);
  if (opts.list) { if (opts.stream || opts.person) throw fail('DIAG_ARGUMENTS', '--list'); return opts; }
  if (Boolean(opts.stream) === Boolean(opts.person)) throw fail('DIAG_ARGUMENTS', 'one of --stream / --person');
  if (opts.stream && !/^s-[a-f0-9]{6}$/.test(opts.stream)) throw fail('DIAG_ARGUMENTS', '--stream');
  if (opts.person && !/^(p-[a-f0-9]{6}|owner|主人)$/.test(opts.person)) throw fail('DIAG_ARGUMENTS', '--person');
  opts.until = opts.until === undefined ? now : parseTime(opts.until, now);
  opts.since = opts.since === undefined ? opts.until - DEFAULT_WINDOW_MS : parseTime(opts.since, now);
  if (!(opts.since < opts.until)) throw fail('DIAG_WINDOW_EMPTY');
  if (opts.until - opts.since > MAX_WINDOW_MS && !opts.wide) throw fail('DIAG_WINDOW_TOO_WIDE');
  return opts;
}

// ---- read-only sources ----

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return undefined; throw fail('DIAG_SOURCE_UNREADABLE', path.basename(file)); }
}
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The Authority database, opened as ops/preflight.mjs does: immutable=1, read-only, no lock; a read that races a commit
 * is retried. `read(db)` runs inside; the handle is closed afterwards. */
export function withDatabase(base, read) {
  const authority = readJson(path.join(base, 'operator/authority.json'));
  const prefix = '/authority/state/';
  if (typeof authority?.databasePath !== 'string' || !authority.databasePath.startsWith(prefix)) throw fail('DIAG_DATABASE_UNKNOWN');
  const file = path.join(base, 'authority-data', authority.databasePath.slice(prefix.length));
  if (path.dirname(file) !== path.join(base, 'authority-data') || !fs.existsSync(file)) throw fail('DIAG_DATABASE_UNKNOWN');
  const url = pathToFileURL(file); url.searchParams.set('immutable', '1');
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    let db = null;
    try { db = new DatabaseSync(url, { readOnly: true }); return read(db); }
    catch (error) { if (error?.code?.startsWith?.('DIAG_')) throw error; last = error; sleep(200); }
    finally { try { db?.close(); } catch { /* nothing was written */ } }
  }
  throw fail('DIAG_DATABASE_UNREADABLE', String(last?.message ?? '').slice(0, 80));
}
const hasTable = (db, name) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name) !== undefined;

/** Every conversation the console's "人与会话" page lists (her own conversation excluded), with labels and counts. */
export function conversations(db, now) {
  const flags = hasTable(db, 'conversation_flags');
  const bumps = JSON.parse(db.prepare("SELECT value FROM metadata WHERE key='streamEpochs'").get()?.value ?? '{}');
  const epochs = new Map(db.prepare('SELECT id,memory_epoch FROM entities').all().map(row => [row.id, row.memory_epoch]));
  const rows = db.prepare(`SELECT s.capability_id AS capabilityId,s.stream_id AS streamId,s.person_id AS personId,s.audience,s.entity_id AS entityId,
    (SELECT MAX(json_extract(o.body,'$.at')) FROM observations o WHERE o.capability_id=s.capability_id AND o.stream_id=s.stream_id) AS lastAt,
    (SELECT COUNT(*) FROM observations o WHERE o.capability_id=s.capability_id AND o.stream_id=s.stream_id AND o.forgotten=0 AND json_extract(o.body,'$.at')>=?) AS day,
    (SELECT COUNT(*) FROM observations o WHERE o.capability_id=s.capability_id AND o.stream_id=s.stream_id AND o.forgotten=0 AND json_extract(o.body,'$.at')>=?) AS week
    FROM streams s WHERE s.person_id<>?`).all(now - DAY, now - 7 * DAY, SELF);
  return rows.map(row => {
    const group = row.audience === 'shared' && row.personId === GROUP + row.streamId;
    const enabled = group && flags ? db.prepare('SELECT enabled FROM conversation_flags WHERE capability_id=? AND stream_id=?').get(row.capabilityId, row.streamId)?.enabled === 1 : false;
    return { ...row, group, enabled, label: opaqueStream(row.capabilityId, row.streamId), person: group ? 'group' : row.personId === OWNER ? 'owner' : opaquePerson(row.personId),
      memoryEpoch: (epochs.get(row.entityId) ?? 0) + (bumps[row.entityId]?.[`${row.capabilityId}\u0000${row.streamId}`] ?? 0) };
  }).sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
}

export function listText(rows) {
  const head = ['渠道', '人', '会话', '类型', '最近活动(北京时间)', '24h', '7天'];
  const lines = rows.map(row => [row.capabilityId, row.person === 'owner' ? 'owner(主人)' : row.person, row.label,
    row.group ? (row.enabled ? '群(已启用)' : '群(未启用)') : row.audience === 'private' ? '私聊' : row.audience, beijing(row.lastAt) ?? '—', String(row.day), String(row.week)]);
  const widths = head.map((h, i) => Math.max(h.length, ...lines.map(line => line[i].length)));
  return [head, ...lines].map(line => line.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd()).join('\n') + '\n';
}

// ---- text handling ----

const digest = value => ({ chars: value.length, sha256: sha256(value) });
// Session message keys whose string values are structure, not words (kept with --no-text).
const META = new Set(['role', 'type', 'stopReason', 'api', 'provider', 'model', 'toolName', 'toolCallId', 'id', 'requestId', 'mimeType', 'status', 'kind', 'memoryIds', 'responseId']);
/** --no-text: every string that is not structure becomes its length and hash. Image data is never exported as is. */
function redact(value, key = '', noText = false) {
  if (typeof value === 'string') {
    if (key === 'data') return { bytes: value.length, sha256: sha256(value) };
    return noText && !META.has(key) ? digest(value) : value;
  }
  if (Array.isArray(value)) return value.map(item => redact(item, key, noText));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k, noText)]));
  return value;
}

// ---- secret-shape screening of configuration-like content ----

const SECRET_KEY = /token|secret|passw|api_?key|credential|authori[sz]ation|cookie|tagkey|privatekey/i;
const SECRET_VALUE = [/\bsk-[A-Za-z0-9_-]{16,}/, /-----BEGIN [A-Z ]*KEY-----/, /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i, /^[A-Fa-f0-9]{64}$/, /^[A-Za-z0-9_-]{43}$/];
/** Throws DIAG_SECRET_SHAPE (naming where, never the value) when a string looks like a key, token or token hash. */
export function screen(value, where, at = []) {
  if (typeof value === 'string') {
    if ((at.length && SECRET_KEY.test(at.at(-1))) || SECRET_VALUE.some(pattern => pattern.test(value))) throw fail('DIAG_SECRET_SHAPE', `${where}:${at.join('.').slice(0, 80)}`);
  } else if (Array.isArray(value)) value.forEach((item, i) => screen(item, where, [...at, String(i)]));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { if (SECRET_KEY.test(k) && typeof v === 'string') throw fail('DIAG_SECRET_SHAPE', `${where}:${[...at, k].join('.').slice(0, 80)}`); screen(v, where, [...at, k]); }
}

// ---- export ----

function sessionsDir(base, capabilityId) {
  const spec = CHANNELS[capabilityId];
  if (!spec) return null;
  const dir = readJson(path.join(base, 'operator', spec.executor))?.sessionsDir;
  return typeof dir === 'string' && path.isAbsolute(dir) ? dir : path.join(base, spec.fallbackSessions);
}
function bridgeState(base, capabilityId) {
  const spec = CHANNELS[capabilityId];
  if (!spec) return undefined;
  const file = readJson(path.join(base, 'operator', spec.bridge))?.stateFile;
  return readJson(typeof file === 'string' && path.isAbsolute(file) ? file : path.join(base, spec.fallbackState));
}
/** The runs of one session file whose time falls in the window (a run without `at`: its newest message timestamp). */
function sessionRuns(file, since, until) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return { found: false, runs: [] }; throw fail('DIAG_SOURCE_UNREADABLE', 'session'); }
  const runs = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    let run; try { run = JSON.parse(line); } catch { continue; }  // an incomplete trailing line
    const at = Number.isFinite(run?.at) ? run.at : Math.max(-Infinity, ...(run?.messages ?? []).map(m => m?.timestamp).filter(Number.isFinite));
    if (at >= since && at <= until) runs.push({ at, run });
  }
  return { found: true, runs };
}

/** Builds every export file in memory (nothing is written here). -> { name, files: { file: text }, summary } */
export function buildExport(opts, now = Date.now(), salt = randomBytes(16)) {
  const { base, since, until, noText } = opts, mask = eventId => maskEventId(eventId, salt);
  const db = {};
  withDatabase(base, handle => {
    db.all = conversations(handle, now);
    const pick = opts.stream ? db.all.filter(row => row.label === opts.stream)
      : db.all.filter(row => !row.group && row.audience === 'private' && (opts.person === '主人' ? 'owner' : opts.person) === row.person);
    if (!pick.length) throw fail(opts.stream ? 'DIAG_STREAM_UNKNOWN' : 'DIAG_PERSON_UNKNOWN');
    if (opts.stream && pick.length > 1) throw fail('DIAG_STREAM_AMBIGUOUS');
    // A group only when it was named itself and is enabled.
    if (pick.some(row => row.group && !row.enabled) || pick.some(row => row.audience !== 'private' && !row.group)) throw fail('DIAG_STREAM_NOT_EXPORTABLE');
    db.targets = pick;
    db.observations = []; db.proposals = []; db.memory = [];
    const seen = new Set();
    for (const row of pick) {
      const list = handle.prepare(`SELECT id,event_id AS eventId,body FROM observations WHERE capability_id=? AND stream_id=? AND forgotten=0
        AND json_extract(body,'$.at')>=? AND json_extract(body,'$.at')<=? ORDER BY json_extract(body,'$.at'),rowid`).all(row.capabilityId, row.streamId, since, until);
      for (const o of list) {
        const body = JSON.parse(o.body);
        db.observations.push({ row, id: o.id, eventId: o.eventId, body });
        for (const p of handle.prepare('SELECT seq,proposal_id AS proposalId,body,policy,status,receipt FROM inbox WHERE observation_id=? AND forgotten=0 ORDER BY seq').all(o.id)) {
          const receipt = JSON.parse(p.receipt), proposal = JSON.parse(p.body);
          db.proposals.push({ conversation: row.label, eventId: mask(o.eventId), at: body.at, time: beijing(body.at), seq: p.seq, proposalId: p.proposalId, type: proposal.type ?? null, policy: p.policy, status: p.status, reason: receipt.reason ?? null, revision: receipt.revision ?? null });
        }
      }
      if (row.group || seen.has(row.personId)) continue;
      seen.add(row.personId);
      for (const m of handle.prepare(`SELECT id,collection,kind,status,visibility,importance,pinned,revision,superseded_by AS supersededBy,json_extract(body,'$.at') AS at,
          json_extract(body,'$.proposalId') AS proposalId,json_extract(body,'$.capabilityId') AS capabilityId FROM memory_items
          WHERE person_id=? AND json_extract(body,'$.at')>=? AND json_extract(body,'$.at')<=? ORDER BY json_extract(body,'$.at')`).all(row.personId, since, until)) {
        const sources = handle.prepare('SELECT o.event_id AS eventId,o.capability_id AS c,o.stream_id AS s FROM memory_sources ms JOIN observations o ON o.id=ms.observation_id WHERE ms.memory_id=?').all(m.id);
        db.memory.push({ ...m, pinned: m.pinned === 1, time: beijing(m.at), person: row.person,
          // Source lines of this person's exported conversations by event id; any other source only counted.
          sourceEventIds: sources.filter(s => pick.some(p => p.capabilityId === s.c && p.streamId === s.s)).map(s => mask(s.eventId)), otherSources: sources.filter(s => !pick.some(p => p.capabilityId === s.c && p.streamId === s.s)).length });
      }
    }
    db.schema = { userVersion: handle.prepare('PRAGMA user_version').get().user_version,
      migrations: hasTable(handle, 'schema_migrations') ? handle.prepare('SELECT id,name,applied_at AS appliedAt FROM schema_migrations ORDER BY id').all() : [] };
    db.schema.level = Math.max(0, ...db.schema.migrations.map(m => m.id));
  });

  const notes = [];
  const observations = db.observations.map(({ row, eventId, body }) => ({ conversation: row.label, channel: row.capabilityId, at: body.at, time: beijing(body.at), role: body.role, eventId: mask(eventId),
    ...(row.group && body.role !== 'assistant' ? { member: opaqueMember(row.capabilityId, row.streamId, body.actorId) } : {}),
    ...(noText ? { text: digest(body.text) } : { text: body.text }), ...(body.origin ? { origin: body.origin } : {}), ...(body.confidence !== undefined ? { confidence: body.confidence } : {}) }));

  const sessions = [];
  for (const row of db.targets) {
    const dir = sessionsDir(base, row.capabilityId), sessionId = conversationSessionId(row.streamId, row.memoryEpoch);
    if (!dir) { notes.push(`${row.label}: channel ${row.capabilityId} has no known executor`); continue; }
    const { found, runs } = sessionRuns(path.join(dir, sessionId + '.jsonl'), since, until);
    if (!found) notes.push(`${row.label}: no session file for memory epoch ${row.memoryEpoch}`);
    for (const { at, run } of runs) sessions.push({ conversation: row.label, sessionId, memoryEpoch: row.memoryEpoch, at, time: beijing(at), ...redact(run, '', noText) });
  }

  const dispatch = {};
  for (const row of db.targets) {
    const spec = CHANNELS[row.capabilityId], state = bridgeState(base, row.capabilityId);
    if (!spec || !state || typeof state.records !== 'object') { notes.push(`${row.label}: no dispatch state for ${row.capabilityId}`); continue; }
    const records = [];
    for (const o of db.observations.filter(o => o.row === row)) {
      const requestId = spec.requestId({ streamId: row.streamId, eventId: o.eventId }), record = state.records[requestId];
      if (!record) continue;
      const entry = { eventId: mask(o.eventId), at: o.body.at, time: beijing(o.body.at), requestId, record };
      if (row.capabilityId === 'wechat' && state.sends) {
        const sends = [];
        for (let i = 0; i < 64 && Object.hasOwn(state.sends, wechatSendId(requestId, i)); i++) sends.push({ index: i, ...state.sends[wechatSendId(requestId, i)] });
        if (sends.length) entry.sends = sends;
      }
      records.push(entry);
    }
    const notices = {};
    if (state.budgetNotice) notices.ownerBudgetNotice = { day: state.budgetNotice.day, status: state.budgetNotice.status };
    if (state.personNotices?.streams && Object.hasOwn(state.personNotices.streams, row.streamId)) notices.personShareNotice = { day: state.personNotices.day, status: state.personNotices.streams[row.streamId] };
    for (const key of ['groupTurns', 'heartbeats']) if (state[key]?.counts && Object.hasOwn(state[key].counts, row.streamId)) notices[key] = { day: state[key].day ?? null, count: state[key].counts[row.streamId] };
    dispatch[row.label] = { channel: row.capabilityId, records, notices };
  }

  const gatewayDir = (() => { const file = readJson(path.join(base, 'operator/model-gateway.json'))?.settingsFile; return typeof file === 'string' && path.isAbsolute(file) ? path.dirname(file) : path.join(base, 'model-data'); })();
  const spend = readJson(path.join(gatewayDir, 'spend.json'));
  const gateway = {
    // byPerson holds per-person spend tags: only how many there are.
    spend: spend && Object.fromEntries([...Object.entries(spend).filter(([key]) => key !== 'byPerson'), ['personTags', Object.keys(spend.byPerson ?? {}).length]]),
    usageLedger: readJson(path.join(gatewayDir, 'usage-ledger.json')) ?? null,
    capabilityUsage: readJson(path.join(gatewayDir, 'capability-usage.json')) ?? null,
  };

  const conversationsMeta = db.targets.map(row => ({ conversation: row.label, channel: row.capabilityId, person: row.person, audience: row.audience, ...(row.group ? { group: true, enabled: row.enabled } : {}), memoryEpoch: row.memoryEpoch, lastAt: row.lastAt, lastTime: beijing(row.lastAt) }));
  const memory = { proposals: db.proposals, memoryItems: db.memory };
  // Everything that is configuration or state, not words, is screened before anything is written.
  screen(dispatch, 'dispatch.json'); screen(gateway, 'gateway.json'); screen(memory, 'memory.json'); screen(conversationsMeta, 'manifest.json');

  const jsonl = rows => rows.map(row => JSON.stringify(row) + '\n').join('');
  const files = {
    'observations.jsonl': jsonl(observations),
    'sessions.jsonl': jsonl(sessions),
    'dispatch.json': JSON.stringify(dispatch, null, 2) + '\n',
    'memory.json': JSON.stringify(memory, null, 2) + '\n',
    'gateway.json': JSON.stringify(gateway, null, 2) + '\n',
  };
  const lines = text => text ? text.split('\n').length - 1 : 0;
  const release = (() => {
    const m = readJson(path.join(tree, 'source-manifest.json'));
    if (m) return { name: m.releaseName ?? null, version: m.productVersion ?? null, sourceRevision: m.sourceRevision ?? null };
    return { name: 'checkout', version: readJson(path.join(tree, 'package.json'))?.version ?? null, sourceRevision: null };
  })();
  const manifest = {
    schema: 1, tool: 'diag-export', release, exportedAt: new Date(now).toISOString(), exportedAtBeijing: beijingIso(now),
    params: { stream: opts.stream ?? null, person: opts.person ?? null, since, until, sinceBeijing: beijingIso(since), untilBeijing: beijingIso(until), wide: opts.wide, noText },
    conversations: conversationsMeta, database: db.schema, notes,
    files: Object.fromEntries(Object.entries(files).map(([name, text]) => [name, { lines: lines(text), bytes: Buffer.byteLength(text), sha256: sha256(text) }])),
  };
  files['manifest.json'] = JSON.stringify(manifest, null, 2) + '\n';
  const counts = { observations: observations.length, sessionRuns: sessions.length, dispatchRecords: Object.values(dispatch).reduce((n, d) => n + d.records.length, 0), proposals: db.proposals.length, memoryItems: db.memory.length };
  return { name: opts.stream ?? (opts.person === '主人' ? 'owner' : opts.person), files, manifest, counts };
}

/** Exports older than KEEP_MS (this tool's own directories, by the stamp in their name) are removed. -> how many. */
export function pruneOld(out, now) {
  let removed = 0;
  for (const name of fs.readdirSync(out)) {
    const match = EXPORT_NAME.exec(name);
    if (!match) continue;
    const s = match[1], at = Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`);
    const stat = fs.lstatSync(path.join(out, name));
    if (!stat.isDirectory() || stat.uid !== process.getuid() || !(now - at > KEEP_MS)) continue;
    fs.rmSync(path.join(out, name), { recursive: true, force: true }); removed++;
  }
  return removed;
}

export function checkOut(out) {
  try {
    if (!fs.statSync(out).isDirectory()) throw new Error();
    fs.accessSync(out, fs.constants.W_OK | fs.constants.X_OK);
  } catch { throw fail('DIAG_OUT_UNAVAILABLE'); }
}

/** Writes a built export into a new directory under `out`. -> the directory. */
export function writeExport(out, built, now) {
  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const dir = path.join(out, `${stamp}-${built.name}`);
  // Under a setgid directory the new one inherits its group (agent) and the setgid bit; it is not chmod-ed when its
  // permission bits are already right, since a chmod by a non-member of that group would drop the setgid bit.
  fs.mkdirSync(dir, { mode: 0o2750 });
  try {
    if ((fs.statSync(dir).mode & 0o777) !== 0o750) fs.chmodSync(dir, (fs.statSync(dir).mode & 0o2000) | 0o750);
    for (const [name, text] of Object.entries(built.files)) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, text, { flag: 'wx', mode: 0o640 });
      fs.chmodSync(file, 0o640);
    }
  } catch (error) { fs.rmSync(dir, { recursive: true, force: true }); throw error; }
  return dir;
}

const PREPARE = `一次性准备（主人在主机上以自己的账号运行）：
  echo 'd /srv/companion-diag 2750 companion agent 2d' | sudo tee /etc/tmpfiles.d/companion-diag.conf
  sudo systemd-tmpfiles --create /etc/tmpfiles.d/companion-diag.conf
  ls -ld /srv/companion-diag   # 应为 drwxr-s--- companion agent`;

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    const now = Date.now(), opts = parseArgs(process.argv.slice(2), now);
    if (opts.list) process.stdout.write(listText(withDatabase(opts.base, db => conversations(db, now))));
    else {
      checkOut(opts.out);
      const removed = pruneOld(opts.out, now), built = buildExport(opts, now), dir = writeExport(opts.out, built, now);
      const lines = Object.entries(built.manifest.files).map(([name, f]) => `  ${name.padEnd(20)} ${String(f.lines).padStart(6)} 行`);
      const groupOk = fs.statSync(dir).gid === fs.statSync(opts.out).gid;
      process.stdout.write([`DIAG EXPORT OK ${dir}`, `窗口（北京时间）：${built.manifest.params.sinceBeijing} — ${built.manifest.params.untilBeijing}${opts.noText ? '（--no-text：无正文）' : ''}`,
        `会话：${built.manifest.conversations.map(c => `${c.channel} ${c.person} ${c.conversation}`).join('；')}`,
        `原话 ${built.counts.observations} 条，执行回合 ${built.counts.sessionRuns} 个，分发记录 ${built.counts.dispatchRecords} 条，提案 ${built.counts.proposals} 条，记忆条目 ${built.counts.memoryItems} 条`,
        ...lines, '  manifest.json        （参数、版本、各文件行数与 sha256）', ...(built.manifest.notes.length ? [`说明：${built.manifest.notes.join('；')}`] : []),
        ...(groupOk ? [] : ['警告：导出目录的属组与输出目录不同，agent 账号可能读不到（输出目录不是 setgid？见准备命令）']),
        `自动清理：约 48 小时后（本工具每次运行先删 48 小时前的导出；systemd-tmpfiles 的 2 天规则兜底）。${removed ? `本次清掉旧导出 ${removed} 个。` : ''}`].join('\n') + '\n');
    }
  } catch (error) {
    const code = typeof error?.code === 'string' && /^DIAG_[A-Z_]+$/.test(error.code) ? error.code : 'DIAG_FAILED';
    process.stderr.write(`DIAG ERROR ${code}${error?.detail ? ' ' + error.detail : ''}\n`);
    if (code === 'DIAG_OUT_UNAVAILABLE') process.stderr.write(`输出目录不存在或不可写；本工具不会尝试提权。\n${PREPARE}\n`);
    if (code === 'DIAG_WINDOW_TOO_WIDE') process.stderr.write('窗口超过 72 小时；确需更宽时加 --wide。\n');
    if (code === 'DIAG_FAILED' && process.env.DIAG_DEBUG) process.stderr.write(String(error?.stack ?? error) + '\n');
    process.exitCode = 1;
  }
}
