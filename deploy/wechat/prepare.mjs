#!/usr/bin/env node
// Preparation only, the way deploy/qq/prepare.mjs does it for NapCat: no Docker, SSH, service change, image load or
// account discovery. Run on the production host as companion; writes ~/.local/share/companion-world-v1/wechat-runtime/:
//   compose.yaml            project companion-world-wechat, the pinned driver image, user = this uid:gid
//   private/wxscreen.hmac   32 random bytes, the driver's HMAC key (tails, send ledger); never printed, never rotated
//   data/home, data/state   the two persistent mounts: WeChat's login data, the driver's state
//   socket/                 the driver's socket directory (ops/prepare-wechat.mjs points the bridge at socket/driver.sock)
//   prepared.json           marker, written last
// Directories 0700, files 0600. Run again: only confirms (never rewrites a key or the compose file); refuses an
// incomplete or foreign directory, and a compose.yaml that differs from what this script renders (someone changed it).
// With --upgrade, a runtime prepared for an older IMAGE gets the new compose.yaml and marker; nothing else changes.
//   node deploy/wechat/prepare.mjs [--upgrade]
//   node deploy/wechat/prepare.mjs --expected-sha256 <uid> <gid>   (anywhere: the sha256 compose.yaml must have)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

/** The image: the driver's version (capabilities/wechat/screen/config.py VERSION) and WeChat's. A new tag is a new image,
 * and compose names exactly one. When what goes into the image changes, raise VERSION, driver-client.js DRIVER_VERSION
 * and this tag together, then record the new IMAGE_CONTENT_SHA256 (prepare.test.mjs computes it and says so). The
 * container that is running keeps the image in its own compose.yaml until `--upgrade` and a recreate. */
export const IMAGE = 'companion-wechat-driver:0.4.0-wechat4.1.13.29';
export const IMAGE_CONTENT_SHA256 = '7c893c319bc51df17b9a527d3943b723198cc803498014958069050af9dfb8f2';
export const PROJECT = 'companion-world-wechat';
export const CONTAINER = 'companion-wechat-driver';
export const LOGIN_PORT = 6080;
export const defaultRuntime = () => path.join(os.homedir(), '.local/share/companion-world-v1/wechat-runtime');
const MARKER = { schema: 1 };
const DIRECTORIES = ['private', 'data', 'data/home', 'data/state', 'socket'];

const checkIds = (uid, gid) => { if (![uid, gid].every(value => Number.isSafeInteger(value) && value > 0)) throw new Error('NON_ROOT_OPERATOR_REQUIRED'); };

/** The compose file, fully determined by the image and companion's uid/gid (so its sha256 can be computed anywhere). */
export function renderCompose({ uid, gid }) {
  checkIds(uid, gid);
  return `name: ${PROJECT}
services:
  wechat:
    image: ${IMAGE}
    pull_policy: never
    platform: linux/amd64
    container_name: ${CONTAINER}
    user: "${uid}:${gid}"
    restart: unless-stopped
    init: true
    shm_size: 512m
    ports:
      - "127.0.0.1:${LOGIN_PORT}:${LOGIN_PORT}"
    volumes:
      - ./data/home:/home/wx
      - ./data/state:/state
      - ./socket:/run/wxscreen-sock
      - ./private/wxscreen.hmac:/run/secrets/wxscreen.hmac:ro
    tmpfs:
      - /run/wx:size=64m,mode=0700,uid=${uid},gid=${gid}
      - /tmp:size=256m,mode=1777
      - /tmp/.X11-unix:size=1m,mode=1777
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
    ulimits:
      core: 0
    logging:
      driver: json-file
      options:
        max-size: "1m"
        max-file: "3"
`;
}

export const composeSha256 = ids => createHash('sha256').update(renderCompose(ids)).digest('hex');

export function renderFiles({ hmacKey, uid, gid }) {
  if (!Buffer.isBuffer(hmacKey) || hmacKey.length !== 32) throw new Error('INVALID_KEY');
  return {
    'private/wxscreen.hmac': hmacKey,
    'compose.yaml': renderCompose({ uid, gid }),
    'prepared.json': JSON.stringify({ ...MARKER, image: IMAGE }, null, 2) + '\n',
  };
}

// Reject existing symlink components rather than following a private path elsewhere (as deploy/qq/prepare.mjs).
function ensureDirectory(directory, privateMode = false) {
  const absolute = path.resolve(directory);
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try { fs.mkdirSync(current, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('UNSAFE_DIRECTORY');
  }
  if (privateMode) {
    if (fs.statSync(absolute).uid !== process.getuid()) throw new Error('DIRECTORY_OWNER_MISMATCH');
    fs.chmodSync(absolute, 0o700);
  }
}

function privateFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('UNSAFE_PRIVATE_FILE');
}

function replace(file, contents) {
  const temporary = path.join(path.dirname(file), '.' + path.basename(file) + '.' + process.pid + '.tmp');
  fs.writeFileSync(temporary, contents, { flag: 'wx', mode: 0o600 });
  fs.renameSync(temporary, file);
}

export function prepare(runtime = defaultRuntime(), { upgrade = false, uid = process.getuid?.(), gid = process.getgid?.() } = {}) {
  if (!uid || !gid) throw new Error('RUN_AS_NON_ROOT');
  runtime = path.resolve(runtime);
  ensureDirectory(runtime, true);
  // ops/prepare-wechat.mjs may have made socket/ already; anything else means an earlier run.
  const existing = fs.readdirSync(runtime).filter(name => name !== 'socket');
  if (existing.length) {
    for (const directory of DIRECTORIES) ensureDirectory(path.join(runtime, directory), true);
    for (const name of ['prepared.json', 'private/wxscreen.hmac', 'compose.yaml']) privateFile(path.join(runtime, name));
    if (fs.statSync(path.join(runtime, 'private/wxscreen.hmac')).size < 16) throw new Error('UNSAFE_PRIVATE_FILE');
    const marker = JSON.parse(fs.readFileSync(path.join(runtime, 'prepared.json'), 'utf8'));
    if (marker.schema !== MARKER.schema) throw new Error('EXISTING_RUNTIME_VERSION_MISMATCH');
    const compose = fs.readFileSync(path.join(runtime, 'compose.yaml'), 'utf8');
    if (marker.image === IMAGE) {
      if (compose !== renderCompose({ uid, gid })) throw new Error('COMPOSE_MODIFIED');
      return { prepared: false, upgraded: false, runtime, image: IMAGE, composeSha256: composeSha256({ uid, gid }), started: false };
    }
    if (!upgrade) throw new Error('EXISTING_RUNTIME_VERSION_MISMATCH');
    replace(path.join(runtime, 'compose.yaml'), renderCompose({ uid, gid }));
    replace(path.join(runtime, 'prepared.json'), JSON.stringify({ ...MARKER, image: IMAGE }, null, 2) + '\n');
    return { prepared: false, upgraded: true, runtime, image: IMAGE, composeSha256: composeSha256({ uid, gid }), started: false };
  }
  for (const directory of DIRECTORIES) ensureDirectory(path.join(runtime, directory), true);
  const files = renderFiles({ hmacKey: randomBytes(32), uid, gid });
  // Marker is last: interruption leaves an incomplete directory which reruns refuse.
  for (const [name, contents] of Object.entries(files)) fs.writeFileSync(path.join(runtime, name), contents, { flag: 'wx', mode: 0o600 });
  return { prepared: true, upgraded: false, runtime, image: IMAGE, composeSha256: composeSha256({ uid, gid }), started: false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2);
  try {
    if (args[0] === '--expected-sha256') {
      if (args.length !== 3 || !args.slice(1).every(value => /^[1-9][0-9]{0,9}$/.test(value))) throw new Error('USAGE');
      process.stdout.write(`${composeSha256({ uid: Number(args[1]), gid: Number(args[2]) })}  compose.yaml (${IMAGE}, user ${args[1]}:${args[2]})\n`);
    } else {
      if (args.length > 1 || (args.length === 1 && args[0] !== '--upgrade')) throw new Error('USAGE');
      if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('LINUX_X64_ONLY');
      process.stdout.write(JSON.stringify(prepare(defaultRuntime(), { upgrade: args[0] === '--upgrade' })) + '\n');
    }
  } catch (error) {
    const code = /^[A-Z][A-Z0-9_]+$/.test(error?.message || '') ? error.message : 'UNEXPECTED_ERROR';
    process.stderr.write(`WeChat driver preparation refused (${code}); check the host (x86_64 Linux), non-root ownership, and whether wechat-runtime is incomplete, changed or prepared for another image (then --upgrade). Nothing was started.\n`);
    process.exitCode = 1;
  }
}
