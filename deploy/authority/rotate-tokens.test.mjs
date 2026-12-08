import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rotateTokens } from './rotate-tokens.mjs';
import { prepareMemory } from './prepare-memory.mjs';
import { prepareContent } from './prepare-content.mjs';
import { prepareConsole } from './prepare-console.mjs';
import { renderFiles } from '../qq/prepare.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const sha = value => createHash('sha256').update(value).digest('hex');
const idle = async () => [];

// Synthetic world built by the real bootstrap/prepare code plus NapCat fixtures.
function world(t, { webuiEqualsEnv = false } = {}) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-rotate-')));
  t.after(() => { assert.ok(temp.startsWith(fs.realpathSync(os.tmpdir()) + path.sep + 'fish-rotate-')); fs.rmSync(temp, { recursive: true }); });
  execFileSync(process.execPath, [path.join(here, 'bootstrap.mjs')], { env: { ...process.env, HOME: temp }, stdio: 'ignore' });
  const base = path.join(temp, '.local/share/companion-world-v1');
  prepareMemory(base);
  prepareContent(base, path.join(temp, 'speech-node'));
  prepareConsole(base);
  const runtime = path.join(base, 'qq-runtime');
  for (const dir of ['private', 'data/qq', 'data/config', 'data/plugins']) fs.mkdirSync(path.join(runtime, dir), { recursive: true, mode: 0o700 });
  const webuiToken = randomBytes(32).toString('hex');
  const files = renderFiles({ webuiToken, onebotToken: randomBytes(32).toString('hex'), uid: 1001, gid: 1001 });
  for (const [name, contents] of Object.entries(files)) fs.writeFileSync(path.join(runtime, name), contents, { mode: 0o600 });
  fs.copyFileSync(path.join(runtime, 'data/config/onebot11.json'), path.join(runtime, 'data/config/onebot11_10001.json'));
  // WebUI token changed in the WebUI after first start: differs from the env value.
  fs.writeFileSync(path.join(runtime, 'data/config/webui.json'), JSON.stringify({ host: '0.0.0.0', port: 6099, prefix: '', token: webuiEqualsEnv ? webuiToken : randomBytes(32).toString('hex'), loginRate: 10 }, null, 4), { mode: 0o600 });
  fs.writeFileSync(path.join(runtime, 'data/qq/login.db'), 'QQ LOGIN FIXTURE', { mode: 0o600 });
  fs.writeFileSync(path.join(base, 'authority-data/authority.sqlite'), 'SQLite format 3\0persona and memory fixture', { mode: 0o600 });
  fs.writeFileSync(path.join(base, 'model-data/settings.json'), '{"provider":"deepseek","apiKey":"user-entered"}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(base, 'qq-worker/capability.token.note'), 'not a token', { mode: 0o600 });
  return base;
}

function walk(root, skip = () => false) {
  const out = new Map();
  (function visit(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name), relative = path.relative(root, full);
      if (skip(relative)) continue;
      if (entry.isDirectory()) visit(full);
      else out.set(relative, { content: fs.readFileSync(full, 'utf8'), mode: fs.statSync(full).mode & 0o777 });
    }
  })(root);
  return out;
}

const TOKENS = ['operator/admin.token', 'operator/console.token', 'service-config/health.token', 'service-config/inference.token', 'qq-worker/capability.token', 'conversation-config/caller.token', 'authority-content/control.token', 'qq-runtime/private/onebot.token'];
function secrets(base) {
  const read = relative => fs.readFileSync(path.join(base, relative), 'utf8');
  const memory = fs.readdirSync(path.join(base, 'memory-config')).filter(name => name.endsWith('.token')).map(name => 'memory-config/' + name);
  const tokens = Object.fromEntries([...TOKENS, ...memory].map(relative => [relative, read(relative).trim()]));
  const webuiEnv = /^WEBUI_TOKEN=(.*)$/m.exec(read('qq-runtime/private/napcat.env'))[1];
  const webui = JSON.parse(read('qq-runtime/data/config/webui.json')).token;
  return { tokens, memory, webuiEnv, webui };
}

test('dry-run lists every planned change and writes nothing', async t => {
  const base = world(t), before = walk(base);
  const result = await rotateTokens({ base, dryRun: true, probe: idle });
  assert.equal(result.dryRun, true); assert.equal(result.backup, null);
  for (const relative of ['operator/authority.json', 'operator/model-gateway.json', 'operator/qq-bridge.json', 'qq-runtime/private/napcat.env', 'qq-runtime/data/config/webui.json', 'qq-runtime/data/config/onebot11.json', 'qq-runtime/data/config/onebot11_10001.json', 'operator/conversation.json', ...TOKENS]) assert.ok(result.changedFiles.includes(relative), relative);
  assert.ok(!result.changedFiles.includes('model-data/settings.json'));
  assert.deepEqual(walk(base), before);
  assert.ok(!fs.readdirSync(base).some(name => name.startsWith('rotation-backup-')));
});

test('rotation replaces every token and hash, preserves unrelated data, keeps a backup', async t => {
  const base = world(t), old = secrets(base), before = walk(base);
  const oldAuthority = JSON.parse(before.get('operator/authority.json').content);
  const result = await rotateTokens({ base, now: new Date('2026-11-04T01:02:03.004Z'), probe: idle });
  const out = JSON.stringify(result);
  const oldStrings = [...Object.values(old.tokens), ...Object.values(old.tokens).map(sha), old.webuiEnv, old.webui];
  for (const value of oldStrings) assert.ok(!out.includes(value), 'summary must not contain secrets');
  const now = secrets(base);
  for (const [relative, value] of Object.entries(now.tokens)) {
    assert.notEqual(value, old.tokens[relative], relative);
    assert.match(value, relative.endsWith('onebot.token') ? /^[a-f0-9]{64}$/ : /^[A-Za-z0-9_-]{43}$/);
    assert.equal(fs.readFileSync(path.join(base, relative), 'utf8'), value + '\n');
  }
  // Hash consumers match the new tokens.
  const read = relative => JSON.parse(fs.readFileSync(path.join(base, relative), 'utf8'));
  const authority = read('operator/authority.json'), gateway = read('operator/model-gateway.json'), qq = read('operator/qq-bridge.json');
  const console_ = sha(now.tokens['operator/console.token']);
  assert.equal(authority.operator.tokenHash, console_); assert.equal(gateway.operatorTokenHash, console_); assert.equal(qq.operatorTokenHash, console_);
  assert.equal(gateway.inferenceTokenHash, sha(now.tokens['service-config/inference.token']));
  assert.equal(read('operator/conversation.json').callerTokenHash, sha(now.tokens['conversation-config/caller.token']));
  const credential = predicate => authority.credentials.find(predicate).hash;
  assert.equal(credential(row => row.role === 'admin'), sha(now.tokens['operator/admin.token']));
  assert.equal(credential(row => row.capabilityId === 'health'), sha(now.tokens['service-config/health.token']));
  assert.equal(credential(row => row.capabilityId === 'qq'), sha(now.tokens['qq-worker/capability.token']));
  assert.equal(credential(row => row.role === 'maintenance'), sha(now.tokens[now.memory[0]]));
  // Plain-value consumers.
  for (const name of ['onebot11.json', 'onebot11_10001.json']) assert.equal(read('qq-runtime/data/config/' + name).network.websocketServers[0].token, now.tokens['qq-runtime/private/onebot.token']);
  assert.match(now.webuiEnv, /^[a-f0-9]{64}$/); assert.equal(now.webui, now.webuiEnv);
  // No old value remains anywhere outside the backup.
  const after = walk(base, relative => relative.startsWith('rotation-backup-'));
  for (const [relative, { content }] of after) for (const value of oldStrings) assert.ok(!content.includes(value), 'old value remains in ' + relative);
  // Only planned files changed; formatting and other fields preserved.
  for (const [relative, entry] of before) {
    if (!result.changedFiles.includes(relative)) assert.deepEqual(after.get(relative), entry, relative);
    else assert.equal(after.get(relative).mode, 0o600, relative);
  }
  assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort());
  assert.equal(after.get('operator/authority.json').content, JSON.stringify(authority, null, 2) + '\n');
  assert.equal(after.get('qq-runtime/data/config/webui.json').content, JSON.stringify(read('qq-runtime/data/config/webui.json'), null, 4));
  const strip = value => ({ ...value, operator: { ...value.operator, tokenHash: null }, credentials: value.credentials.map(row => ({ ...row, hash: null })) });
  assert.deepEqual(strip(authority), strip(oldAuthority));
  assert.equal(after.get('qq-runtime/private/napcat.env').content, before.get('qq-runtime/private/napcat.env').content.replace(old.webuiEnv, now.webuiEnv));
  // Backup mirrors the replaced files with their old contents.
  assert.equal(result.backup, path.join(base, 'rotation-backup-2026-11-04T01-02-03-004Z'));
  assert.equal(fs.statSync(result.backup).mode & 0o777, 0o700);
  const backup = walk(result.backup);
  assert.deepEqual([...backup.keys()].sort(), [...result.changedFiles].sort());
  for (const [relative, entry] of backup) { assert.equal(entry.content, before.get(relative).content); assert.equal(entry.mode, 0o600); }
});

test('refuses missing base, active services and unmanaged credentials without writing', async t => {
  await assert.rejects(rotateTokens({ base: path.join(os.tmpdir(), 'absent-' + process.pid, 'companion-world-v1'), probe: idle }), /BASE_MISSING/);
  await assert.rejects(rotateTokens({ base: '/tmp/not-a-world', probe: idle }), /BASE_INVALID/);
  const base = world(t);
  const before = walk(base);
  await assert.rejects(rotateTokens({ base, probe: async () => ['ipc/authority/authority.sock'] }), /SERVICES_ACTIVE/);
  const file = path.join(base, 'operator/authority.json'), authority = JSON.parse(fs.readFileSync(file, 'utf8'));
  authority.credentials.push({ hash: sha('leaked-extra'), role: 'capability', capabilityId: 'legacy' });
  fs.writeFileSync(file, JSON.stringify(authority, null, 2) + '\n', { mode: 0o600 });
  before.set('operator/authority.json', { content: fs.readFileSync(file, 'utf8'), mode: 0o600 });
  await assert.rejects(rotateTokens({ base, probe: idle }), /UNMANAGED_CREDENTIAL role=capability capabilityId=legacy/);
  assert.deepEqual(walk(base), before);
});

test('webui.json sharing the WEBUI_TOKEN env value (normal state) rotates to one new value', async t => {
  const base = world(t, { webuiEqualsEnv: true }), old = secrets(base);
  assert.equal(old.webui, old.webuiEnv);
  const result = await rotateTokens({ base, probe: idle });
  assert.ok(result.rotated.includes('qq-runtime/private/napcat.env WEBUI_TOKEN'));
  const now = secrets(base);
  assert.notEqual(now.webuiEnv, old.webuiEnv); assert.match(now.webuiEnv, /^[a-f0-9]{64}$/); assert.equal(now.webui, now.webuiEnv);
  for (const [relative, { content }] of walk(base, relative => relative.startsWith('rotation-backup-'))) assert.ok(!content.includes(old.webuiEnv), relative);
});

test('two inventory items sharing one value are refused with both labels and nothing written', async t => {
  const base = world(t);
  const shared = fs.readFileSync(path.join(base, 'operator/admin.token'), 'utf8');
  fs.writeFileSync(path.join(base, 'authority-content/control.token'), shared, { mode: 0o600 });
  const before = walk(base);
  await assert.rejects(rotateTokens({ base, probe: idle }), error => {
    assert.equal(error.message, 'DUPLICATE_SECRET operator/admin.token authority-content/control.token');
    assert.ok(!error.message.includes(shared.trim()));
    return true;
  });
  assert.deepEqual(walk(base), before);
});

test('CLI dry-run prints only a JSON summary', t => {
  const base = world(t), old = secrets(base);
  // Exercise the real CLI argument path; sockets/ports are probed but none belong to this temp world.
  let stdout;
  try { stdout = execFileSync(process.execPath, [path.join(here, 'rotate-tokens.mjs'), '--base', base, '--dry-run'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (error) { if (/SERVICES_ACTIVE 127\.0\.0\.1/.test(error.stderr)) { t.skip('a local loopback port is in use on this machine'); return; } throw error; }
  const summary = JSON.parse(stdout);
  assert.equal(summary.dryRun, true);
  for (const value of [...Object.values(old.tokens), ...Object.values(old.tokens).map(sha), old.webuiEnv, old.webui]) assert.ok(!stdout.includes(value));
});

test('the room credential is rotated with the rest: new token, new hash in its own file, authority.json still without it', async t => {
  const { prepareRoom } = await import('./prepare-room.mjs');
  const base = world(t);
  prepareRoom(base);
  const read = relative => fs.readFileSync(path.join(base, relative), 'utf8');
  const oldToken = read('room-config/room.token').trim();
  const result = await rotateTokens({ base, probe: idle });
  assert.ok(result.rotated.includes('room-config/room.token') && result.changedFiles.includes('operator/room-credential.json'));
  const token = read('room-config/room.token').trim();
  assert.notEqual(token, oldToken); assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(JSON.parse(read('operator/room-credential.json')), { schemaVersion: 1, hash: sha(token) });
  assert.ok(!JSON.parse(read('operator/authority.json')).credentials.some(row => row.role === 'room'));
  for (const relative of ['room-config/room.token', 'operator/room-credential.json']) assert.equal(fs.statSync(path.join(base, relative)).mode & 0o777, 0o600);
});

test('a world with WeChat prepared rotates its capability credential and executor caller token, and the bridge\'s operator hash', async t => {
  const { prepareWeChat } = await import('./prepare-wechat.mjs');
  const base = world(t);
  prepareWeChat(base);
  const read = relative => fs.readFileSync(path.join(base, relative), 'utf8');
  const json = relative => JSON.parse(read(relative));
  const names = ['wechat-worker/capability.token', 'conversation-wechat-config/caller.token', 'operator/console.token'];
  const old = Object.fromEntries(names.map(relative => [relative, read(relative).trim()]));
  const result = await rotateTokens({ base, probe: idle });
  for (const relative of ['wechat-worker/capability.token', 'conversation-wechat-config/caller.token']) assert.ok(result.rotated.includes(relative), relative);
  for (const relative of ['operator/wechat-bridge.json', 'operator/conversation-wechat.json', 'operator/authority.json']) assert.ok(result.changedFiles.includes(relative), relative);
  const now = Object.fromEntries(names.map(relative => [relative, read(relative).trim()]));
  for (const relative of names) { assert.notEqual(now[relative], old[relative], relative); assert.match(now[relative], /^[A-Za-z0-9_-]{43}$/); }
  const authority = json('operator/authority.json');
  assert.equal(authority.credentials.filter(row => row.capabilityId === 'wechat').length, 1);
  assert.equal(authority.credentials.find(row => row.capabilityId === 'wechat').hash, sha(now['wechat-worker/capability.token']));
  assert.equal(json('operator/conversation-wechat.json').callerTokenHash, sha(now['conversation-wechat-config/caller.token']));
  assert.equal(json('operator/wechat-bridge.json').operatorTokenHash, sha(now['operator/console.token']));
  // Files that only name the token files (read at start) are unchanged.
  assert.equal(json('operator/wechat-bridge.json').authority.tokenFile, path.join(base, 'wechat-worker/capability.token'));
  assert.equal(json('operator/conversation-wechat.json').authority.tokenFile, path.join(base, 'wechat-worker/capability.token'));
  const oldStrings = [...Object.values(old), ...Object.values(old).map(sha)];
  assert.ok(!oldStrings.some(value => JSON.stringify(result).includes(value)), 'summary must not contain secrets');
  for (const [relative, { content }] of walk(base, relative => relative.startsWith('rotation-backup-'))) for (const value of oldStrings) assert.ok(!content.includes(value), 'old value remains in ' + relative);
  for (const relative of [...names, 'operator/wechat-bridge.json', 'operator/conversation-wechat.json']) assert.equal(fs.statSync(path.join(base, relative)).mode & 0o777, 0o600, relative);
});
