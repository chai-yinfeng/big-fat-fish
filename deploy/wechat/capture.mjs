#!/usr/bin/env node
// Owner's Mac only: screenshots of the owner's own chat with her WeChat account, for calibrating the screen driver
// offline (voice, links, mini programs, files, pictures, quotes as the real client draws them).
//   node deploy/wechat/capture.mjs <remark code> [seconds]      e.g. Z01 90 (20..120, default 90)
// Start it, wait for "Send now", then send her account the messages from your own WeChat; the driver opens the chat to
// read them, and capture.py (which says what may leave the container and what is dropped there) takes the chat area.
// One remote step, `sudo docker exec` with capture.py as an argument, through `ssh -t` on this terminal: sudo asks here,
// this script never sees the password. The container is only read: nothing is written, clicked, restarted or installed.
// The frames go to .data/wechat-capture/<time>/ in this checkout (ignored by Git; 0700, files 0600).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PRODUCTION_HOST, SUDO_PROMPT, errorCode } from '../authority/companion-sudo.mjs';
import { CONTAINER } from './prepare.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const OUTPUT_ROOT = path.join(here, '../../.data/wechat-capture');
const MARK = '@@wxcap@@';
/** The chat area of the driver's screen (screen/calibration.py regions.chat): a picture of any other size is refused. */
const WIDTH = 965, HEIGHT = 569;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function parseArguments(argv) {
  const [code, seconds = '90'] = argv;
  if (argv.length < 1 || argv.length > 2 || !/^Z\d{2}$/.test(code) || !/^\d{2,3}$/.test(seconds) || Number(seconds) < 20 || Number(seconds) > 120) throw Error('USAGE');
  return { code, seconds: Number(seconds) };
}

/** The remote command: capture.py travels as base64 inside it, so nothing is copied to the host or the container. */
export function remoteCommand({ code, seconds }) {
  if (!/^Z\d{2}$/.test(code) || !Number.isInteger(seconds)) throw Error('USAGE');
  const program = fs.readFileSync(path.join(here, 'capture.py')).toString('base64');
  return `sudo -p '${SUDO_PROMPT}' docker exec ${CONTAINER} /opt/wxscreen-venv/bin/python -I -B -c 'import base64;exec(compile(base64.b64decode("${program}"),"capture","exec"))' ${code} ${seconds}`;
}

/** One frame as capture.py reports it -> the PNG, or null when it is not a whole picture of the chat area. */
export function frameOf(row) {
  if (typeof row.png !== 'string') return null;
  const data = Buffer.from(row.png, 'base64');
  if (createHash('sha256').update(data).digest('hex') !== row.sha256 || !data.subarray(0, 8).equals(PNG)) return null;
  return data.length > 24 && data.readUInt32BE(16) === WIDTH && data.readUInt32BE(20) === HEIGHT ? data : null;
}

/** Runs the capture. `say`: one line to the owner. -> { directory (null: nothing kept), saved, refused, dropped }. */
export async function capture(options, { host = PRODUCTION_HOST, root = OUTPUT_ROOT, say = line => process.stdout.write(line + '\n') } = {}) {
  let directory = null, saved = 0, refused = 0, done = null, ready = false, failed = null;
  const keep = row => {
    const data = frameOf(row);
    if (!data) { refused++; return; }
    if (!directory) {
      fs.mkdirSync(root, { recursive: true, mode: 0o700 }); fs.chmodSync(root, 0o700);
      directory = fs.mkdtempSync(path.join(fs.realpathSync(root), new Date().toISOString().slice(0, 19).replace(/[-:]/g, '') + '-'));
    }
    fs.writeFileSync(path.join(directory, `frame-${String(++saved).padStart(3, '0')}.png`), data, { flag: 'wx', mode: 0o600 });
    say(`${saved} kept`);
  };
  const take = line => {
    const at = line.indexOf(MARK);
    if (at < 0) return;               // sudo's, docker's or the engine's own lines: not shown, not kept
    let row; try { row = JSON.parse(line.slice(at + MARK.length)); } catch { refused++; return; }
    if (row.ready) { ready = true; say(`Send now (${options.seconds} s): voice, link, mini program, file, picture, sticker, a reply that quotes. Send one, wait for her chat to be read, send the next.`); }
    else if (row.png) keep(row);
    else if (row.done) done = row;
    else if (row.error) failed = 'CAPTURE_FAILED_IN_CONTAINER';
    else if (Number.isInteger(row.left)) say(`${row.left} s left, ${saved} kept`);
  };
  const child = spawn('ssh', ['-t', host, remoteCommand(options)], { stdio: ['inherit', 'pipe', 'inherit'] });
  // Ctrl-C: ssh ends, what was kept stays, and the summary below is still printed.
  const interrupt = () => child.kill('SIGTERM');
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, interrupt);
  let pending = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    pending += chunk;
    const lines = pending.split('\n'); pending = lines.pop();
    for (const line of lines) take(line);
    // sudo's question has no line end: shown once each time it is asked.
    if (pending.includes(SUDO_PROMPT)) { process.stderr.write(SUDO_PROMPT); pending = pending.split(SUDO_PROMPT).pop(); }
  });
  const status = await new Promise(resolve => { child.on('error', () => resolve(255)); child.on('close', code => resolve(code ?? 1)); });
  for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, interrupt);
  if (failed || (!ready && status !== 0)) throw Error(failed ?? (status === 255 ? 'SSH_FAILED' : 'CAPTURE_NOT_STARTED'));
  return { directory, saved, refused, dropped: done?.dropped ?? null };
}

const REASONS = { other_chat: 'not the owner\'s chat, or the title was not sure', changing: 'the chat was just opened or left', screen: 'not logged in, or a popup or another window', layout: 'the chat area was not where it should be', unreadable: 'the frame could not be read' };
export function summary({ directory, saved, refused, dropped }) {
  const lost = Object.entries(dropped ?? {}), total = lost.reduce((n, [, count]) => n + count, 0);
  return [
    `Kept ${saved} screenshots${directory ? ` in ${directory}` : ''}.`,
    dropped ? `Dropped ${total} looks inside the container (never sent):` : 'Ended early: how many were dropped is not known; none of them was sent.',
    ...lost.map(([reason, count]) => `  ${count}  ${REASONS[reason] ?? 'other'}`),
    ...(refused ? [`Refused ${refused} here: damaged, or not the size of the chat area.`] : []),
    ...(directory ? ['They show your chat with her, the messages before the test included. Look through them, and delete them once the calibration is done:', `  rm -r '${directory}'`] : []),
  ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    if (!process.stdin.isTTY) throw Error('TERMINAL_REQUIRED');
    process.stdout.write(summary(await capture(parseArguments(process.argv.slice(2)))) + '\n');
  } catch (error) {
    process.stderr.write(`WeChat capture stopped (${errorCode(error)}). Usage: node deploy/wechat/capture.mjs <remark code, e.g. Z01> [seconds 20..120]. Check SSH, sudo and that ${CONTAINER} is running.\n`);
    process.exitCode = 1;
  }
}
