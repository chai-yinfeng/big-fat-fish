#!/usr/bin/env node
// Owner's Mac only: screenshots of the owner's own chat with her WeChat account, for calibrating the screen driver
// offline (voice, links, mini programs, files, pictures, quotes as the real client draws them).
//   node deploy/wechat/capture.mjs <remark code> [seconds]      e.g. Z01 300 (20..900, default 600)
// Start it, wait for "Send now", then send her account the messages from your own WeChat; the driver opens the chat to
// read them, and capture.py (which says what may leave the container and what is dropped there) takes the chat area.
// Each screenshot kept prints its number and the time: send the next message then. Ctrl-C ends it at any moment.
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
  const [code, seconds = '600'] = argv;
  if (argv.length < 1 || argv.length > 2 || !/^Z\d{2}$/.test(code) || !/^\d{2,3}$/.test(seconds) || Number(seconds) < 20 || Number(seconds) > 900) throw Error('USAGE');
  return { code, seconds: Number(seconds) };
}

/** The remote command: capture.py travels as base64 inside it, so nothing is copied to the host or the container.
 * `-i` carries nothing in: its end is how capture.py learns that this side is gone (docker passes no signal on). */
export function remoteCommand({ code, seconds }) {
  if (!/^Z\d{2}$/.test(code) || !Number.isInteger(seconds)) throw Error('USAGE');
  const program = fs.readFileSync(path.join(here, 'capture.py')).toString('base64');
  return `sudo -p '${SUDO_PROMPT}' docker exec -i ${CONTAINER} /opt/wxscreen-venv/bin/python -I -B -c 'import base64;exec(compile(base64.b64decode("${program}"),"capture","exec"))' ${code} ${seconds}`;
}

/** One frame as capture.py reports it -> the PNG, or null when it is not a whole picture of the chat area. */
export function frameOf(row) {
  if (typeof row.png !== 'string') return null;
  const data = Buffer.from(row.png, 'base64');
  if (createHash('sha256').update(data).digest('hex') !== row.sha256 || !data.subarray(0, 8).equals(PNG)) return null;
  return data.length > 24 && data.readUInt32BE(16) === WIDTH && data.readUInt32BE(20) === HEIGHT ? data : null;
}

/** Runs the capture. `say`: one line to the owner. -> { directory (null: nothing kept), saved, refused, dropped (null: no
 * report came), early, error (null, or the code of what ended it) }. A failure with nothing kept is thrown instead. */
export async function capture(options, { host = PRODUCTION_HOST, root = OUTPUT_ROOT, say = line => process.stdout.write(line + '\r\n') } = {}) {   // \r: ssh -t holds the terminal in raw mode
  let directory = null, saved = 0, refused = 0, done = false, dropped = null, minute = Math.ceil(options.seconds / 60), ready = false, failed = null, interrupted = false;
  const keep = row => {
    const data = frameOf(row);
    if (!data) { refused++; return; }
    if (!directory) {
      fs.mkdirSync(root, { recursive: true, mode: 0o700 }); fs.chmodSync(root, 0o700);
      directory = fs.mkdtempSync(path.join(fs.realpathSync(root), new Date().toISOString().slice(0, 19).replace(/[-:]/g, '') + '-'));
    }
    const file = path.join(directory, `frame-${String(saved + 1).padStart(3, '0')}.png`);
    try { fs.writeFileSync(file, data, { flag: 'wx', mode: 0o600 }); }
    catch (error) {
      try { fs.rmSync(file, { force: true }); if (!saved) fs.rmdirSync(directory); } catch { /* it stays in the directory */ }
      throw error;
    }
    saved++;
    say(`${saved} kept at ${new Date().toTimeString().slice(0, 8)}`);
  };
  const take = line => {
    if (failed) return;
    const at = line.indexOf(MARK);
    if (at < 0) return;               // sudo's, docker's or the engine's own lines: not shown, not kept
    let row; try { row = JSON.parse(line.slice(at + MARK.length)); } catch { refused++; return; }
    if (row.ready) { ready = true; say(`Send now (${options.seconds} s): voice, link, mini program, file, picture, sticker, a reply that quotes. Send one, wait for a new "kept" line, send the next. Ctrl-C when you are done.`); }
    else if (row.png) { try { keep(row); } catch { failed = 'WRITE_FAILED'; child.kill('SIGTERM'); } }
    else if (row.done) { done = true; dropped = row.dropped; }
    else if (row.error) failed = 'CAPTURE_FAILED_IN_CONTAINER';
    else if (Number.isInteger(row.left)) {
      dropped = row.dropped;
      if (row.left < (minute - 1) * 60) say(`${row.left} s left`), minute = Math.ceil(row.left / 60);
    }
  };
  const child = spawn('ssh', ['-t', host, remoteCommand(options)], { stdio: ['inherit', 'pipe', 'inherit'] });
  // Ctrl-C: once ssh holds the terminal it reaches the remote docker client as a key, before that it comes here. Either
  // way ssh ends, capture.py's standard input closes, what was kept stays, and the summary is still printed.
  const interrupt = () => { interrupted = true; child.kill('SIGTERM'); };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, interrupt);
  let pending = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    pending += chunk;
    // The remote terminal's echo of the key: how a Ctrl-C there is told from a lost connection (ssh may end 255 for both).
    if (pending.includes('^C')) interrupted = true;
    const lines = pending.split('\n'); pending = lines.pop();
    for (const line of lines) take(line);
    // sudo's question has no line end: shown once each time it is asked.
    if (pending.includes(SUDO_PROMPT)) { process.stderr.write(SUDO_PROMPT); pending = pending.split(SUDO_PROMPT).pop(); }
  });
  const status = await new Promise(resolve => { child.on('error', () => resolve(255)); child.on('close', code => resolve(code ?? 1)); });
  for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, interrupt);
  if (!failed && !done && !(ready && interrupted) && (ready || status !== 0)) failed = status === 255 ? 'SSH_FAILED' : ready ? 'CAPTURE_CUT_SHORT' : 'CAPTURE_NOT_STARTED';
  if (failed && !saved) throw Error(failed);
  return { directory, saved, refused, dropped, early: !done, error: failed };
}

const REASONS = { other_chat: 'not the owner\'s chat, or the title was not sure', changing: 'the chat was just opened or left', screen: 'not logged in, or a popup or another window', layout: 'the chat area was not where it should be', unreadable: 'the frame could not be read' };
export function summary({ directory, saved, refused, dropped, early, error }) {
  const lost = Object.entries(dropped ?? {}), total = lost.reduce((n, [, count]) => n + count, 0);
  return [
    `Kept ${saved} screenshots${directory ? ` in ${directory}` : ''}.`,
    ...(early ? [`Ended early${error ? ` because of an error (${error})` : ''}; the capture in the container ends by itself.`] : []),
    dropped ? `Dropped ${total} looks inside the container (never sent)${early ? ', as last reported about a second before the end' : ''}${total ? ':' : '.'}` : 'How many looks were dropped is not known; none of them was sent.',
    ...lost.map(([reason, count]) => `  ${count}  ${REASONS[reason] ?? 'other'}`),
    ...(refused ? [`Refused ${refused} here: damaged, or not the size of the chat area.`] : []),
    ...(directory ? ['They show your chat with her, the messages before the test included. Look through them, and delete them once the calibration is done:', `  rm -r '${directory}'`] : []),
  ].join('\n');
}

/** The command -> its exit code: 0, or 1 when it failed (what was kept before that is still summed up). */
export async function main(argv, { tty = process.stdin.isTTY, out = text => process.stdout.write(text), err = text => process.stderr.write(text), ...options } = {}) {
  try {
    if (!tty) throw Error('TERMINAL_REQUIRED');
    const result = await capture(parseArguments(argv), options);
    out(summary(result) + '\n');
    return result.error ? 1 : 0;
  } catch (error) {
    err(`WeChat capture stopped (${errorCode(error)}). Usage: node deploy/wechat/capture.mjs <remark code, e.g. Z01> [seconds 20..900]. Check SSH, sudo and that ${CONTAINER} is running.\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
