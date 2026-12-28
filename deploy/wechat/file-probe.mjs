#!/usr/bin/env node
// Owner's Mac only: how the real WeChat takes a pasted file, tried in the owner's own chat with her account.
//   node deploy/wechat/file-probe.mjs Z01                                  paste each file each way, never send
//   node deploy/wechat/file-probe.mjs Z01 --send --file txt --target uri   paste one file and press Enter once
//   node deploy/wechat/file-probe.mjs Z01 --clean                          after a run that was cut off: tidy up
// --file txt|xlsx, --target uri|gnome (text/uri-list, x-special/gnome-copied-files) also narrow the first form.
// As capture.mjs: one remote step, `sudo docker exec` with file_probe.py as an argument, through `ssh -t` on this
// terminal; sudo asks here, this script never sees the password. file_probe.py says what it does in the container, how
// it keeps the driver off the mouse meanwhile and how it puts the screen back.
// The pictures go to .data/wechat-capture/<time>-file/ in this checkout (ignored by Git; 0700, files 0600).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PRODUCTION_HOST, SUDO_PROMPT, errorCode } from '../authority/companion-sudo.mjs';
import { OUTPUT_ROOT } from './capture.mjs';
import { CONTAINER } from './prepare.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const MARK = '@@wxfile@@';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FILES = ['txt', 'xlsx'], TARGETS = ['uri', 'gnome'];

export function parseArguments(argv) {
  const [code, ...rest] = argv, options = { code, mode: 'look', file: 'all', target: 'all' };
  if (!/^Z\d{2}$/.test(code ?? '')) throw Error('USAGE');
  while (rest.length) {
    const flag = rest.shift();
    if ((flag === '--send' || flag === '--clean') && options.mode === 'look') options.mode = flag.slice(2);
    else if (flag === '--file' && FILES.includes(rest[0]) && options.file === 'all') options.file = rest.shift();
    else if (flag === '--target' && TARGETS.includes(rest[0]) && options.target === 'all') options.target = rest.shift();
    else throw Error('USAGE');
  }
  if (options.mode === 'send' && (options.file === 'all' || options.target === 'all')) throw Error('SEND_NEEDS_ONE_FILE_AND_TARGET');
  if (options.mode === 'clean' && (options.file !== 'all' || options.target !== 'all')) throw Error('USAGE');
  return options;
}

/** The remote command, as capture.mjs makes it: the program travels inside it, `-i` only tells it when this side is gone. */
export function remoteCommand({ code, mode, file, target }) {
  if (!/^Z\d{2}$/.test(code) || !['look', 'send', 'clean'].includes(mode) || ![...FILES, 'all'].includes(file) || ![...TARGETS, 'all'].includes(target)) throw Error('USAGE');
  const program = fs.readFileSync(path.join(here, 'file_probe.py')).toString('base64');
  return `sudo -p '${SUDO_PROMPT}' docker exec -i ${CONTAINER} /opt/wxscreen-venv/bin/python -I -B -c 'import base64;exec(compile(base64.b64decode("${program}"),"probe","exec"))' ${code} ${mode} ${file} ${target}`;
}

/** One picture as file_probe.py reports it -> { label, data }, or null when it is damaged or larger than the screen. */
export function pictureOf(row) {
  if (typeof row.png !== 'string' || !/^[a-z]{1,16}$/.test(row.label) || !Number.isSafeInteger(row.ms)) return null;
  const data = Buffer.from(row.png, 'base64');
  if (createHash('sha256').update(data).digest('hex') !== row.sha256 || data.length < 25 || !data.subarray(0, 8).equals(PNG)) return null;
  return data.readUInt32BE(16) <= 1280 && data.readUInt32BE(20) <= 800 ? { label: row.label, data } : null;
}

/** Runs it. -> { directory (null: no picture), saved, ok: every round went through and left the screen as it was, error } */
export async function probe(options, { host = PRODUCTION_HOST, root = OUTPUT_ROOT, say = line => process.stdout.write(line + '\r\n') } = {}) {
  let directory = null, saved = 0, done = null, ready = false, failed = null, interrupted = false, round = 1;
  const keep = row => {
    const picture = pictureOf(row);
    if (!picture) { say('  a picture came damaged and was not kept'); return; }
    if (!directory) {
      fs.mkdirSync(root, { recursive: true, mode: 0o700 }); fs.chmodSync(root, 0o700);
      directory = fs.mkdtempSync(path.join(fs.realpathSync(root), new Date().toISOString().slice(0, 19).replace(/[-:]/g, '') + '-file-'));
    }
    fs.writeFileSync(path.join(directory, `round${round}-${String(++saved).padStart(3, '0')}-${picture.label}-${row.ms}ms.png`), picture.data, { flag: 'wx', mode: 0o600 });
  };
  const take = line => {
    const at = line.indexOf(MARK);
    if (at < 0) return;               // sudo's, docker's or the engine's own lines: not shown, not kept
    let row; try { row = JSON.parse(line.slice(at + MARK.length)); } catch { return; }
    if (row.ready) { ready = true; say('Waiting for the driver to be idle. Do not write to her now. Ctrl-C stops; the container then still tidies up by itself.'); }
    // A picture that cannot be written does not end the run: the container is in the middle of its own.
    else if (row.png) { try { keep(row); } catch { failed = 'WRITE_FAILED'; } }
    else if (row.round) round++;
    else if (row.done) done = row;
    else if (row.error) failed = /^[a-z_]{1,40}$/.test(row.error) ? row.error.toUpperCase() : 'PROBE_FAILED_IN_CONTAINER';
    else if (typeof row.say === 'string') say('  ' + row.say.replace(/[^\x20-\x7e]/g, '?').slice(0, 200));
  };
  const child = spawn('ssh', ['-t', host, remoteCommand(options)], { stdio: ['inherit', 'pipe', 'inherit'] });
  const interrupt = () => { interrupted = true; child.kill('SIGTERM'); };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, interrupt);
  let pending = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    pending += chunk;
    if (pending.includes('^C')) interrupted = true;
    const lines = pending.split('\n'); pending = lines.pop();
    for (const line of lines) take(line);
    if (pending.includes(SUDO_PROMPT)) { process.stderr.write(SUDO_PROMPT); pending = pending.split(SUDO_PROMPT).pop(); }
  });
  const status = await new Promise(resolve => { child.on('error', () => resolve(255)); child.on('close', code => resolve(code ?? 1)); });
  for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, interrupt);
  if (!failed && !done) failed = !ready ? (status === 255 ? 'SSH_FAILED' : 'PROBE_NOT_STARTED') : interrupted ? 'INTERRUPTED' : 'PROBE_CUT_SHORT';
  return { directory, saved, ok: !failed && done.ok === true, ready, error: failed };
}

export function summary({ directory, saved, ok, ready, error }, { code }) {
  return [
    ok ? 'Done. Every round left the screen as it was.' : `Not finished${error ? ` (${error})` : ''}.`,
    ...(!ok && ready ? ['If a line above says NOT RESTORED or cut off, or you pressed Ctrl-C: wait a minute and a half, then', `  node deploy/wechat/file-probe.mjs ${code} --clean`] : []),
    ...(directory ? [`${saved} pictures in ${directory}`, 'They show your chat with her, the messages before the test included. Delete them once the calibration is done:', `  rm -r '${directory}'`] : ['No picture was kept.']),
  ].join('\n');
}

export async function main(argv, { tty = process.stdin.isTTY, out = text => process.stdout.write(text), err = text => process.stderr.write(text), ...rest } = {}) {
  try {
    if (!tty) throw Error('TERMINAL_REQUIRED');
    const options = parseArguments(argv), result = await probe(options, rest);
    out(summary(result, options) + '\n');
    return result.ok ? 0 : 1;
  } catch (error) {
    err(`WeChat file probe stopped (${errorCode(error)}). Usage: node deploy/wechat/file-probe.mjs <remark code, e.g. Z01> [--file txt|xlsx] [--target uri|gnome] [--send | --clean]; --send needs both --file and --target.\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
