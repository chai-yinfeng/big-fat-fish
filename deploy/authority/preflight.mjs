#!/usr/bin/env node
// Read-only deploy preflight. companion-deploy runs it from the NEW release (ops/preflight.mjs),
// as the service user, against the existing data root, before it stops any unit or switches
// `current`. It validates every operator/service config the new release will read and the
// absolute paths they reference, and reads the Authority database's schema state: the migrations
// the new release would apply on its first start, and whether it could back the database up first.
// Output is stable codes, file labels and key names only:
// never values, paths or tokens. Exit 1 refuses the deploy.
//   node ops/preflight.mjs [--base <data root>] [--release <release dir>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

const here = path.dirname(fileURLToPath(import.meta.url));
// Release: ops/ sits next to capabilities/; checkout: deploy/authority/.
const tree = fs.existsSync(path.join(here, '../capabilities')) ? path.resolve(here, '..') : path.resolve(here, '../..');
const RELEASE_NAME = /^authority-\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?-[0-9a-f]{12}$/;

const fail = code => Object.assign(new Error(code), { code });
const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const absolute = value => typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0');

function readPrivate(file, { size, owner }) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || (size && stat.size > size) || (stat.mode & 0o077) || (owner && stat.uid !== process.getuid())) throw fail('CONFIG_PERMISSIONS');
  return readJson(file);
}
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw fail('CONFIG_UNREADABLE'); }
}
async function load(relative) { return import(pathToFileURL(path.join(tree, relative)).href); }

async function conversationConfig(file) {
  const module = await load(fs.existsSync(path.join(tree, 'capabilities/conversation/conversation.mjs')) ? 'capabilities/conversation/conversation.mjs' : 'capabilities/conversation/main.mjs');
  return module.loadConfig(file);
}

// Each check mirrors what that service does at startup (see the named entry point). `required` may depend on the data
// root (a function of it).
const CHECKS = [
  // authority/src/config.js load, as authority/src/main.js reads it (strict: unknown keys refused). Its paths are
  // sandbox paths (/authority/...), not host paths.
  { label: 'authority.json', required: true, hostPaths: false, check: async file => (await load('authority/src/config.js')).load(file, { strict: true }) },
  // model-gateway/config.mjs load, as model-gateway/main.mjs reads it; an unknown key is refused here (strict), only
  // ignored at startup, so a rollback never meets a key it does not know.
  { label: 'model-gateway.json', required: true, check: async file => (await load('model-gateway/config.mjs')).load(file, { strict: true }) },
  // capabilities/conversation/main.mjs loadConfig (bundled into conversation.mjs in a release).
  { label: 'conversation.json', required: true, check: conversationConfig },
  // capabilities/qq/config.js load, as capabilities/qq/main.mjs reads it (strict: unknown keys refused). Keys only
  // DSH-era releases wrote are a warning.
  { label: 'qq-bridge.json', required: true, check: async (file, report) => (await load('capabilities/qq/config.js')).load(file, { strict: true, legacy: keys => keys.forEach(key => report.warn('qq-bridge.json', 'IGNORED_LEGACY_FIELD', key)) }) },
  // WeChat (ops/prepare-wechat.mjs writes both files): capabilities/wechat/config.js load, as capabilities/wechat/main.mjs
  // reads it (strict: unknown keys refused), and its own executor's configuration (the same loadConfig as
  // conversation.json). Absent: not prepared, and both units stay up idle; once the bridge's file is there, the
  // executor's is required too.
  { label: 'wechat-bridge.json', required: false, check: async file => (await load('capabilities/wechat/config.js')).load(file, { strict: true }) },
  { label: 'conversation-wechat.json', required: base => fs.existsSync(path.join(base, 'operator/wechat-bridge.json')), check: conversationConfig },
  // Her workspace (capabilities/conversation/workspace.js loadWorkspaceConfig, as both executors read it beside their
  // own configuration). Absent: her own time has no workspace, which the runtime tolerates. Its root is the one
  // prepare-conversation makes, <base>/workspace, so it never shares a directory with a credential, the Authority
  // database or anybody's conversation data.
  { label: 'workspace.json', required: false, check: async (file, report, base) => {
    const config = (await load('capabilities/conversation/workspace.js')).loadWorkspaceConfig(file);
    if (config.root !== path.join(base, 'workspace')) throw fail('WORKSPACE_ROOT');
    return config;
  } },
  // The workshop as the executors reach it (capabilities/workshop/config.js loadClientConfig, read beside their own
  // configuration). Absent: there is no workshop, and she is not offered one. The service's own file is not here.
  { label: 'workshop.json', required: false, check: async file => (await load('capabilities/workshop/config.js')).loadClientConfig(file) },
  // capabilities/memory/config.js load, as capabilities/memory/main.mjs reads it (strict: unknown keys refused). Keys
  // the worker no longer reads (purgeModule, stateFile, ...) are a warning.
  { label: 'memory-worker.json', required: true, check: async (file, report) => (await load('capabilities/memory/config.js')).load(file, { strict: true, legacy: keys => keys.forEach(key => report.warn('memory-worker.json', 'IGNORED_LEGACY_FIELD', key)) }) },
  // capabilities/media/config.js load, as capabilities/media/main.mjs reads it (strict: unknown keys refused).
  { label: 'content.json', required: true, check: async file => (await load('capabilities/media/config.js')).load(file, { strict: true }) },
  // capabilities/providers/video/config.js load, as the content service's video provider reads it (strict: unknown
  // keys refused). Absent: watching videos is off, which the runtime tolerates. The label has no '/' (companion-deploy's
  // line format); the file is operator/providers/video.json.
  { label: 'video.json', file: 'providers/video.json', required: false, check: async file => (await load('capabilities/providers/video/config.js')).load(file, { strict: true }) },
  // capabilities/providers/video/feeds-config.js load, likewise. Absent: she watches nothing on her own.
  { label: 'video-feeds.json', file: 'providers/video-feeds.json', required: false, check: async file => (await load('capabilities/providers/video/feeds-config.js')).load(file, { strict: true }) },
  // capabilities/speech/config.js loadSpeechConfig; absent until prepare-speech, which the runtime tolerates.
  { label: 'speech.json', required: false, check: async file => (await load('capabilities/speech/config.js')).loadSpeechConfig(file) },
  { label: 'speech-models.json', required: false, check: async file => {
    const { SCHEMA_VERSION } = await load('capabilities/speech/config.js');
    const c = readJson(file);
    if (c?.schemaVersion !== SCHEMA_VERSION) throw fail('SPEECH_CONFIG_SCHEMA');
    return c;
  } },
  // deploy/authority/purge-execution.mjs and prepare-content expect execution layout v2.
  { label: 'execution-storage.json', required: true, hostPaths: false, check: file => {
    const c = readJson(file);
    if (c?.version !== 2 || c.sessionsRoot !== 'conversation-data/sessions') throw fail('EXECUTION_LAYOUT');
    return c;
  } },
];

const mustExist = key => key === 'nodeExecutable' || /(^t|T)okenFile$/.test(key);

/** Every absolute string in a host config: not pinned to a release directory, and present when required. */
export function checkPaths(label, config, { release, ignored = [] }, report) {
  const releases = release && path.dirname(release), currentPrefix = releases && path.join(releases, 'current') + path.sep;
  let realReleases = null;
  try { realReleases = releases && fs.realpathSync(releases); } catch { /* no releases directory */ }
  const inReleases = (value, root) => Boolean(root && value) && (value === root || value.startsWith(root + path.sep));
  (function walk(value, keys) {
    if (Array.isArray(value)) { value.forEach((item, index) => walk(item, [...keys, String(index)])); return; }
    if (plain(value)) { for (const [key, item] of Object.entries(value)) walk(item, [...keys, key]); return; }
    if (!absolute(value)) return;
    const field = keys.join('.'), key = keys.filter(k => !/^\d+$/.test(k)).at(-1) || '';
    // Real path of the deepest existing ancestor, so a symlink into a release is seen even when the leaf is gone.
    let real = null, probe = value, rest = '';
    for (;;) {
      try { real = path.join(fs.realpathSync(probe), rest); break; } catch { /* go up */ }
      if (probe === path.dirname(probe)) break;
      rest = path.join(path.basename(probe), rest); probe = path.dirname(probe);
    }
    if (releases && value.startsWith(currentPrefix)) {
      // `current` will name the new release after the switch: the path must exist there.
      if (!fs.existsSync(path.join(release, value.slice(currentPrefix.length)))) report.fail(label, 'RELEASE_PATH_MISSING', field);
      return;
    }
    if (releases && (inReleases(value, releases) || inReleases(real, realReleases))) {
      // A path into one versioned release breaks once retention prunes that release.
      if (keys.length === 1 && ignored.includes(key)) report.warn(label, 'IGNORED_LEGACY_FIELD', field);
      else report.fail(label, 'RELEASE_PINNED_PATH', field);
      return;
    }
    if (mustExist(key) && !fs.existsSync(value)) report.fail(label, 'MISSING_PATH', field);
  })(config, []);
}

// isolation/launch.py binds <base>/authority-data at this sandbox path.
const SANDBOX_STATE = '/authority/state/';
const BACKUP_MARGIN_BYTES = 16 * 1024 * 1024;
const freeBytesOf = directory => { const stat = fs.statfsSync(directory); return stat.bavail * stat.bsize; };

/** ROLLBACK_LEVEL of an installed release, read as text (its code is not run); 0 before migrations.js existed. */
function rollbackLevel(release) {
  let text = '';
  try { text = fs.readFileSync(path.join(release, 'authority/src/migrations.js'), 'utf8'); } catch { return 0; }
  const found = /^export const ROLLBACK_LEVEL = (\d+);$/m.exec(text);
  if (!found) throw fail('MIGRATION_ROLLBACK_UNSAFE');
  return Number(found[1]);
}

/** Read-only: what the new release's Authority would do to the existing database when it opens it. */
async function checkDatabase(base, release, config, { migrations, freeBytes = freeBytesOf }, report) {
  const label = 'authority-db', root = path.join(base, 'authority-data');
  const file = config.databasePath.startsWith(SANDBOX_STATE) ? path.join(root, config.databasePath.slice(SANDBOX_STATE.length)) : null;
  if (!file || path.dirname(file) !== root) { report.warn(label, 'DATABASE_NOT_CHECKED'); return false; }
  if (!fs.existsSync(file)) return false;  // initialized but never started
  const { inspect } = await load('authority/src/store.js'), registry = await load('authority/src/migrations.js');
  // The running Authority keeps the writer lock for as long as it lives; immutable=1 reads the file
  // without taking a lock and cannot write. A read that races a commit is retried.
  const url = pathToFileURL(file); url.searchParams.set('immutable', '1');
  let plan = null, code = 'DATABASE_UNREADABLE';
  for (let attempt = 0; attempt < 3 && !plan; attempt++) {
    let db = null;
    try {
      db = new DatabaseSync(url, { readOnly: true });
      if (!inspect(db)) return false;  // empty file: the new release creates the schema
      plan = registry.plan(db, migrations ?? registry.MIGRATIONS);
    } catch (error) {
      if (typeof error?.code === 'string' && /^(SCHEMA_ERROR|MIGRATION_INVALID)$/.test(error.code)) { code = error.code; break; }
      await new Promise(resolve => setTimeout(resolve, 200));
    } finally { try { db?.close(); } catch { /* nothing was written */ } }
  }
  if (!plan) { report.fail(label, code); return true; }
  // Migrations this release does not know: the database was migrated by a newer release. `rollback` is the way back to an older one.
  for (const row of plan.unknown.slice(0, 5)) report.fail(label, 'MIGRATION_UNKNOWN', `m${row.id}-${row.name}`.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64));
  if (!plan.pending.length) return true;
  for (const migration of plan.pending.slice(0, 10)) report.warn(label, 'MIGRATION_PENDING', `m${migration.id}-${migration.name}`);
  const backups = registry.backupDirectory(file), parent = fs.existsSync(backups) ? backups : root;
  try {
    if (!fs.statSync(parent).isDirectory()) throw fail('MIGRATION_BACKUP_UNWRITABLE');
    fs.accessSync(parent, fs.constants.W_OK | fs.constants.X_OK);
    // The backup is at most as large as the database, and the migration's rollback journal needs room as well.
    if (freeBytes(parent) < 2 * fs.statSync(file).size + BACKUP_MARGIN_BYTES) report.fail(label, 'MIGRATION_DISK_SPACE');
  } catch { report.fail(label, 'MIGRATION_BACKUP_UNWRITABLE'); }
  // A column added to an existing table is only safe to roll back from when the release now running names its INSERT columns.
  const widening = plan.pending.find(migration => (migration.rollbackLevel ?? 0) > 0);
  if (widening && !release) report.warn(label, 'MIGRATION_ROLLBACK_NOT_CHECKED');
  else if (widening) {
    let level = -1;
    try { level = rollbackLevel(path.join(path.dirname(release), 'current')); } catch { /* unreadable: refuse */ }
    if (plan.pending.some(migration => (migration.rollbackLevel ?? 0) > level)) report.fail(label, 'MIGRATION_ROLLBACK_UNSAFE', `m${widening.id}-${widening.name}`);
  }
  return true;
}

/** The room page (companion-room.service, room/serve.mjs): its credential pair in the data root and the files it
 * serves from this release. An unprepared world (neither file) passes: the page then answers 503 for its state. */
async function checkRoom(base, authority, report, result) {
  const label = 'room-credential.json', hashFile = path.join(base, 'operator', label), tokenFile = path.join(base, 'room-config/room.token');
  // Listed in authority.json it would be accepted by this release but refused by an older one after a rollback.
  if (authority?.credentials.some(row => row?.role === 'room')) report.fail('authority.json', 'ROOM_CREDENTIAL_INLINE', 'credentials');
  if (fs.existsSync(hashFile) || fs.existsSync(tokenFile)) {
    try {
      if (!fs.existsSync(hashFile)) throw fail('ROOM_CREDENTIAL_MISSING');
      // authority/src/main.js reads it the same way.
      const c = readPrivate(hashFile, { size: 4096, owner: true });
      if (!plain(c) || c.schemaVersion !== 1 || Object.keys(c).some(key => !['schemaVersion', 'hash'].includes(key)) || !/^[a-f0-9]{64}$/.test(c.hash)) throw fail('CONFIG_INVALID');
      if (authority?.credentials.some(row => row?.hash === c.hash)) throw fail('ROOM_CREDENTIAL_DUPLICATE');
      // room/serve.mjs authorityReader reads the token the same way, on each request.
      if (!fs.existsSync(tokenFile)) throw fail('ROOM_TOKEN_MISSING');
      const stat = fs.lstatSync(tokenFile);
      if (!stat.isFile() || stat.size > 1024 || (stat.mode & 0o077) || stat.uid !== process.getuid()) throw fail('CONFIG_PERMISSIONS');
      const token = fs.readFileSync(tokenFile, 'utf8').trim();
      if (!/^[A-Za-z0-9_-]{32,256}$/.test(token) || createHash('sha256').update(token).digest('hex') !== c.hash) throw fail('ROOM_TOKEN_MISMATCH');
      result.checked.push(label);
    } catch (error) { report.fail(label, typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : 'CONFIG_INVALID'); }
  }
  // What the unit starts and the page asks for: the server, a valid asset manifest and every file it names.
  const room = path.join(tree, 'room');
  try {
    if (!fs.existsSync(path.join(room, 'serve.mjs'))) throw fail('ROOM_FILES_MISSING');
    const manifest = (await load('room/manifest.js')).validateManifest(readJson(path.join(room, 'manifest.json')));
    const named = [manifest.base.src, ...Object.values(manifest.poses).flatMap(pose => [pose.src, pose.poster])].filter(Boolean);
    if (named.some(src => !fs.statSync(path.join(room, src), { throwIfNoEntry: false })?.isFile())) throw fail('ROOM_ASSET_MISSING');
  } catch (error) { report.fail('room', typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : 'ROOM_FILES_MISSING'); }
}

/** `migrations` and `freeBytes` are for tests; the release's own list and statfs are used otherwise. */
export async function preflight({ base = path.join(os.homedir(), '.local/share/companion-world-v1'), release = RELEASE_NAME.test(path.basename(tree)) ? tree : null, migrations, freeBytes } = {}) {
  const result = { failures: [], warnings: [], checked: [] };
  const report = {
    fail: (label, code, field) => result.failures.push({ label, code, ...(field ? { field } : {}) }),
    warn: (label, code, field) => result.warnings.push({ label, code, ...(field ? { field } : {}) }),
  };
  if (!fs.existsSync(base)) { report.warn('world', 'NO_WORLD'); return result; }
  if (release) release = path.resolve(release);
  let authority = null;
  for (const spec of CHECKS) {
    const file = path.join(base, 'operator', spec.file ?? spec.label);
    if (!fs.existsSync(file)) { if (typeof spec.required === 'function' ? spec.required(base) : spec.required) report.fail(spec.label, 'MISSING_CONFIG'); continue; }
    let config;
    try { config = await spec.check(file, report, base); } catch (error) {
      // One line per unknown key (key names only, made safe for the line format by the config module).
      if (error?.code === 'CONFIG_UNKNOWN_KEY' && Array.isArray(error.fields)) { for (const field of error.fields.slice(0, 10)) report.fail(spec.label, 'CONFIG_UNKNOWN_KEY', field); continue; }
      report.fail(spec.label, typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : 'CONFIG_INVALID');
      continue;
    }
    if (spec.hostPaths !== false) checkPaths(spec.label, config, { release, ignored: spec.ignored }, report);
    result.checked.push(spec.label);
    if (spec.label === 'authority.json') authority = config;
  }
  // The operator's diary trigger is for staging and tests; no prepare script writes the switch. A warning, not a
  // refusal: staging runs this same preflight with the switch on, and the route only has the day's diary written early.
  if (authority?.operator.allowDiaryTrigger !== undefined) report.warn('authority.json', 'DIARY_TRIGGER_ENABLED', 'operator.allowDiaryTrigger');
  await checkRoom(base, authority, report, result);
  if (authority && await checkDatabase(base, release, authority, { migrations, freeBytes }, report)) result.checked.push('authority-db');
  return result;
}

function option(argv, name) {
  const at = argv.indexOf(name);
  if (at < 0) return undefined;
  if (!absolute(argv[at + 1])) throw fail('PREFLIGHT_ARGUMENTS');
  return argv[at + 1];
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    const argv = process.argv.slice(2), base = option(argv, '--base'), release = option(argv, '--release');
    const result = await preflight({ ...(base ? { base } : {}), ...(release ? { release } : {}) });
    const line = (kind, row) => `PREFLIGHT ${kind} ${row.label} ${row.code}${row.field ? ' ' + row.field : ''}`;
    for (const row of result.failures.slice(0, 40)) process.stdout.write(line('FAIL', row) + '\n');
    for (const row of result.warnings.slice(0, 20)) process.stdout.write(line('WARN', row) + '\n');
    process.stdout.write(`PREFLIGHT ${result.failures.length ? 'REFUSED' : 'OK'} checked=${result.checked.length} failures=${result.failures.length} warnings=${result.warnings.length}\n`);
    if (result.failures.length) process.exitCode = 1;
  } catch (error) {
    process.stdout.write(`PREFLIGHT ERROR ${error?.code === 'PREFLIGHT_ARGUMENTS' ? 'PREFLIGHT_ARGUMENTS' : 'PREFLIGHT_CRASHED'}\n`);
    process.exitCode = 1;
  }
}
