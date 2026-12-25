import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { IMAGE, IMAGE_CONTENT_SHA256, PROJECT, CONTAINER, LOGIN_PORT, renderCompose, renderFiles, composeSha256, prepare } from './prepare.mjs';
import { renderFiles as renderQQ } from '../qq/prepare.mjs';
import { prepareWeChat } from '../authority/prepare-wechat.mjs';
import { DRIVER_VERSION } from '../../capabilities/wechat/driver-client.js';
import { remoteCommand, tunnelArgs, loginUrl, printedCommands } from './open-login.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = name => fs.readFileSync(path.join(here, name), 'utf8');
const ids = { uid: 1001, gid: 1001 };
const temp = t => { const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wx-runtime-'))); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const mode = file => fs.statSync(file).mode & 0o777;
/** Host paths of the bind mounts and their container targets. */
const mounts = compose => [...compose.matchAll(/^ {6}- (\.\/[^:]+):([^:\n]+)(:ro)?$/gm)].map(([, host, target, ro]) => ({ host, target, ro: Boolean(ro) }));

test('compose: its own project and container, separate from QQ; only loopback ports; not root; no capabilities; never pulls', () => {
  const compose = renderCompose(ids), qq = renderQQ({ webuiToken: 'a'.repeat(64), onebotToken: 'b'.repeat(64), uid: 1001, gid: 1001, arch: 'x64' })['compose.yaml'];
  assert.match(compose, new RegExp(`^name: ${PROJECT}\n`));
  assert.notEqual(PROJECT, /^name: (.*)$/m.exec(qq)[1]);
  assert.ok(!/napcat/i.test(compose));
  assert.match(compose, new RegExp(`container_name: ${CONTAINER}\n`));
  assert.match(compose, new RegExp(`image: ${IMAGE.replace(/[.]/g, '\\.')}\n    pull_policy: never\n`));
  assert.deepEqual(compose.match(/^ {6}- "[^"]*:\d+"$/gm), [`      - "127.0.0.1:${LOGIN_PORT}:${LOGIN_PORT}"`]);
  assert.match(compose, /user: "1001:1001"\n/);
  assert.match(compose, /cap_drop:\n {6}- ALL\n/);
  assert.match(compose, /no-new-privileges:true/);
  assert.ok(!/privileged|cap_add|docker\.sock|network_mode|pid:|ipc:|devices:|env_file|environment:/.test(compose));
  assert.throws(() => renderCompose({ uid: 0, gid: 1001 }), /NON_ROOT_OPERATOR_REQUIRED/);
  assert.throws(() => renderCompose({ uid: 1001, gid: 0 }), /NON_ROOT_OPERATOR_REQUIRED/);
});

test('compose mounts only the socket directory, the login data, the driver state and the HMAC key (read-only), never the runtime root', () => {
  const list = mounts(renderCompose(ids));
  assert.deepEqual(list, [
    { host: './data/home', target: '/home/wx', ro: false },
    { host: './data/state', target: '/state', ro: false },
    { host: './socket', target: '/run/wxscreen-sock', ro: false },
    { host: './private/wxscreen.hmac', target: '/run/secrets/wxscreen.hmac', ro: true },
  ]);
  for (const { host } of list) assert.ok(host !== './' && host !== '.' && !host.includes('..') && host !== './private' && host !== './data', host);
  // Exactly these four volume lines: nothing else (compose.yaml, prepared.json) is visible in the container.
  assert.equal((renderCompose(ids).match(/^ {6}- \.\//gm) || []).length, 4);
});

test('the bridge, the driver config and the compose file agree on the socket and the key', t => {
  const compose = renderCompose(ids), driver = JSON.parse(read('wxscreen.json'));
  const socketMount = mounts(compose).find(row => row.host === './socket');
  assert.equal(path.posix.dirname(driver.socket_path), socketMount.target);
  assert.equal(driver.socket_mode, 0o600);
  assert.equal(driver.hmac_key_path, mounts(compose).find(row => row.host === './private/wxscreen.hmac').target);
  assert.ok(driver.state_dir.startsWith('/state/'));
  assert.ok(driver.shot_dir.startsWith('/run/wx/') && /- \/run\/wx:size=\d+m,mode=0700,uid=1001,gid=1001\n/.test(compose), 'shots stay on the tmpfs');
  // ops/prepare-wechat.mjs points the bridge at the host side of the same mount.
  const root = temp(t), base = path.join(root, 'companion-world-v1');
  for (const dir of ['operator', 'service-config']) fs.mkdirSync(path.join(base, dir), { recursive: true });
  fs.writeFileSync(path.join(base, 'operator/authority.json'), JSON.stringify({ credentials: [], capabilities: [], operator: {} }), { mode: 0o600 });
  for (const file of ['operator/console.token', 'service-config/inference.token']) fs.writeFileSync(path.join(base, file), 'x\n', { mode: 0o600 });
  prepareWeChat(base);
  const bridge = JSON.parse(fs.readFileSync(path.join(base, 'operator/wechat-bridge.json'), 'utf8'));
  assert.equal(bridge.driverSocket, path.join(base, 'wechat-runtime', socketMount.host, path.posix.basename(driver.socket_path)));
  // The driver accepts its config (unknown keys would refuse the start).
  const python = spawnSync('python3', ['-I', '-c', 'import sys; sys.path.insert(0, sys.argv[1]); import config; config.load(sys.argv[2]); print("ok")', path.join(here, '../../capabilities/wechat/screen'), path.join(here, 'wxscreen.json')], { encoding: 'utf8' });
  if (!python.error) assert.equal(python.stdout.trim(), 'ok', python.stderr);
});

test('the image carries no secret and runs as wx = companion, never root; VNC starts only on demand', () => {
  const dockerfile = read('Dockerfile'), code = dockerfile.replace(/^#.*$/gm, '');
  assert.match(code, /^USER \$\{WX_UID\}:\$\{WX_GID\}$/m);
  assert.match(code, /test "\$WX_UID" -gt 0 && test "\$WX_GID" -gt 0/);
  assert.ok(!/(HTTP|HTTPS)_PROXY|7890|token|password|passwd|\.hmac|vnc\.pass|secrets/i.test(code), 'no proxy, token or password in the image');
  assert.deepEqual([...code.matchAll(/^ARG (\w+)/gm)].map(m => m[1]), ['WX_UID', 'WX_GID', 'WECHAT_DEB', 'PIP_INDEX_URL']);
  assert.ok(!/^COPY .*(private|socket|data\/)/m.test(code));
  assert.match(code, /--require-hashes/);
  assert.match(code, /sha256sum -c -/);
  assert.ok(!/probe\.py/.test(code));
  const entry = read('entrypoint.sh');
  assert.match(entry, /refusing to run as root/);
  assert.match(entry, /"\$uid" = "\$\{WX_UID:-\}"/);
  assert.ok(!/x11vnc|websockify/.test(entry.replace(/^#.*$/gm, '').replace(/wx-vnc stop/g, '')), 'no VNC at start');
  const vnc = read('wx-vnc');
  assert.match(vnc, /for _ in range\(8\)/);
  assert.match(vnc, /-passwdfile "rm:\$DIR\/pass"/);
  assert.match(vnc, /x11vnc -display :99 -localhost/);
  assert.ok(!/echo .*\$pass.*>/.test(vnc.replace(/printf '%s\\n' "\$pass" >"\$DIR\/pass"/, '')), 'the password goes to the terminal and the tmpfs file only');
  const ignore = fs.readFileSync(path.join(here, '../../.gitignore'), 'utf8');
  assert.match(ignore, /^\/deploy\/wechat\/vendor\/\*\.deb$/m);
  assert.match(read('vendor/SHA256SUMS'), /^[a-f0-9]{64} {2}WeChatLinux_x86_64\.deb$/m);
});

/** One sha256 over what the Dockerfile puts into the image from this repository: the Dockerfile, every file it copies
 * (the WeChat deb by its line in vendor/SHA256SUMS) and the driver source. Not the driver's tests and notes: they are
 * copied along but never run there. */
function imageContent() {
  const screen = path.join(here, '../../capabilities/wechat/screen');
  const copies = [...read('Dockerfile').matchAll(/^COPY (?!--from)(.+) \S+$/gm)].flatMap(([, sources]) => sources.split(' ')).filter(source => source !== 'vendor/${WECHAT_DEB}');
  const source = fs.readdirSync(screen, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => path.relative(screen, path.join(entry.parentPath, entry.name)))
    .filter(name => !/(^|\/)(tests|__pycache__|\.[^/]*)(\/|$)|(^|\/)README\.md$|^run_tests\.sh$/.test(name));
  const files = [...['Dockerfile', ...copies].map(name => [name, path.join(here, name)]), ...source.map(name => ['screen/' + name, path.join(screen, name)])];
  files.sort(([a], [b]) => a < b ? -1 : 1);
  return { names: files.map(([name]) => name), sha256: createHash('sha256').update(files.map(([name, file]) => `${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}  ${name}\n`).join('')).digest('hex') };
}

test('what goes into the image does not change under the same tag', () => {
  const { names, sha256 } = imageContent();
  for (const name of ['Dockerfile', 'entrypoint.sh', 'wx-vnc', 'wx-netcheck', 'xdg-open', 'wx-link.desktop', 'wxscreen.json', 'requirements.lock', 'vendor/SHA256SUMS', 'screen/main.py', 'screen/loop.py', 'screen/calibration.py']) assert.ok(names.includes(name), name);
  assert.equal(sha256, IMAGE_CONTENT_SHA256, 'the image content changed: raise VERSION (capabilities/wechat/screen/config.py), DRIVER_VERSION (capabilities/wechat/driver-client.js) and the tag IMAGE (deploy/wechat/prepare.mjs), then set IMAGE_CONTENT_SHA256 to the actual value here');
  // The tag carries the driver's version, and the bridge expects that one.
  const version = /^VERSION = '([^']+)'$/m.exec(fs.readFileSync(path.join(here, '../../capabilities/wechat/screen/config.py'), 'utf8'))[1];
  assert.equal(DRIVER_VERSION, version);
  assert.ok(IMAGE.startsWith(`companion-wechat-driver:${version}-wechat`), IMAGE);
});

test('xdg-open writes down one web address and nothing else, starts nothing, says nothing', t => {
  const dir = temp(t), script = path.join(here, 'xdg-open');
  const run = (...args) => {
    const { status, stdout, stderr } = spawnSync('bash', [script, ...args], { env: { PATH: process.env.PATH, WX_LINK_DIR: dir }, encoding: 'utf8' });
    assert.deepEqual([status, stdout, stderr], [0, '', '']);
    return fs.readdirSync(dir).map(name => { const file = path.join(dir, name), text = fs.readFileSync(file, 'utf8'); assert.match(name, /^url\.\w+$/); assert.equal(fs.statSync(file).mode & 0o777, 0o600); fs.unlinkSync(file); return text; });
  };
  for (const url of ['https://a.mock.example/v?x=1&y=$(touch%20z)`id`;*', 'HTTP://a.mock.example/']) assert.deepEqual(run(url), [url]);
  for (const args of [[], [''], ['/etc/passwd'], ['file:///etc/passwd'], ['weixin://x'], ['javascript:alert(1)'], ['https://'], ['https://a b'], ['https://a\nhttps://b'], ['https://合成.example'], ['--help'], ['https://a.example', 'https://b.example'], ['https://' + 'x'.repeat(2050)]]) assert.deepEqual(run(...args), [], JSON.stringify(args));
});

test('prepare writes 0700/0600, confirms on a rerun without rewriting, refuses a changed compose file, upgrades only on request', t => {
  const runtime = path.join(temp(t), 'wechat-runtime');
  // ops/prepare-wechat.mjs may have run first and made socket/.
  fs.mkdirSync(path.join(runtime, 'socket'), { recursive: true, mode: 0o700 });
  const uid = process.getuid(), gid = process.getgid();
  const first = prepare(runtime);
  assert.deepEqual({ ...first, runtime: null }, { prepared: true, upgraded: false, runtime: null, image: IMAGE, composeSha256: composeSha256({ uid, gid }), started: false });
  for (const dir of ['', 'private', 'data', 'data/home', 'data/state', 'socket']) assert.equal(mode(path.join(runtime, dir)), 0o700, dir);
  for (const file of ['compose.yaml', 'prepared.json', 'private/wxscreen.hmac']) assert.equal(mode(path.join(runtime, file)), 0o600, file);
  const key = fs.readFileSync(path.join(runtime, 'private/wxscreen.hmac'));
  assert.equal(key.length, 32);
  assert.ok(!JSON.stringify(first).includes(key.toString('hex')));
  assert.equal(createHash('sha256').update(fs.readFileSync(path.join(runtime, 'compose.yaml'))).digest('hex'), first.composeSha256);
  // Rerun: confirms, same key.
  assert.equal(prepare(runtime).prepared, false);
  assert.ok(fs.readFileSync(path.join(runtime, 'private/wxscreen.hmac')).equals(key));
  // A compose file someone edited is refused, with or without --upgrade.
  const composeFile = path.join(runtime, 'compose.yaml'), original = fs.readFileSync(composeFile, 'utf8');
  fs.writeFileSync(composeFile, original.replace('cap_drop:', 'privileged: true\n    cap_drop:'));
  assert.throws(() => prepare(runtime), /COMPOSE_MODIFIED/);
  fs.writeFileSync(composeFile, original);
  // Prepared for an older image: refused, and --upgrade rewrites compose and marker only.
  fs.writeFileSync(path.join(runtime, 'prepared.json'), JSON.stringify({ schema: 1, image: 'companion-wechat-driver:0-old' }), { mode: 0o600 });
  fs.writeFileSync(composeFile, original.replace(IMAGE, 'companion-wechat-driver:0-old'));
  assert.throws(() => prepare(runtime), /EXISTING_RUNTIME_VERSION_MISMATCH/);
  const upgraded = prepare(runtime, { upgrade: true });
  assert.equal(upgraded.upgraded, true);
  assert.equal(fs.readFileSync(composeFile, 'utf8'), original);
  assert.equal(mode(composeFile), 0o600);
  assert.ok(fs.readFileSync(path.join(runtime, 'private/wxscreen.hmac')).equals(key));
  // An interrupted run (no marker) is refused.
  fs.rmSync(path.join(runtime, 'prepared.json'));
  assert.throws(() => prepare(runtime), /ENOENT|UNSAFE_PRIVATE_FILE/);
});

test('the expected compose sha256 is the same everywhere: CLI, renderer, rendered files', () => {
  const out = spawnSync(process.execPath, [path.join(here, 'prepare.mjs'), '--expected-sha256', '1001', '1001'], { encoding: 'utf8' });
  assert.equal(out.status, 0);
  assert.equal(out.stdout.split(' ')[0], composeSha256(ids));
  assert.equal(createHash('sha256').update(renderFiles({ hmacKey: Buffer.alloc(32, 7), ...ids })['compose.yaml']).digest('hex'), composeSha256(ids));
  assert.equal(spawnSync(process.execPath, [path.join(here, 'prepare.mjs'), '--expected-sha256', '0', '1001'], { encoding: 'utf8' }).status, 1);
});

test('open-login: sudo docker exec on the named container only, a loopback tunnel, a URL without the password', () => {
  assert.equal(remoteCommand('start'), `sudo docker exec ${CONTAINER} wx-vnc start`);
  assert.throws(() => remoteCommand('start; rm -rf /'), /INVALID_ACTION/);
  assert.ok(tunnelArgs('home-agent').includes(`127.0.0.1:${LOGIN_PORT}:127.0.0.1:${LOGIN_PORT}`));
  const url = new URL(loginUrl());
  assert.equal(url.origin, `http://127.0.0.1:${LOGIN_PORT}`);
  assert.ok(!url.searchParams.has('password'));
  const lines = printedCommands('home-agent');
  assert.equal(lines.length, 4);
  assert.ok(lines[0].includes('wx-vnc start') && lines[3].includes('wx-vnc stop'));
  assert.ok(!lines.some(line => /prune|compose|rm |napcat/i.test(line)));
});
