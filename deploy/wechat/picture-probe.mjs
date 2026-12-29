#!/usr/bin/env node
// Owner's Mac only: how the real WeChat lets go of a picture as it was sent, tried on the newest picture the owner sent, in
// the owner's own chat with her account. Nothing is ever sent.
//   node deploy/wechat/picture-probe.mjs Z01                               click it (its window, Ctrl+C, new files), then look at its menu
//   node deploy/wechat/picture-probe.mjs Z01 --click-copy 2:0123456789ab   only the menu, and click this line of it once: number and
//                                                                          code as the first run printed them beside the menu's picture
//   node deploy/wechat/picture-probe.mjs Z01 --clean                       after a run that was cut off: tidy up
// One remote step, as file-probe.mjs; picture_probe.py says what it does there. The pictures and report.txt (what was said
// here) go to .data/wechat-capture/<time>-picture-*/ in this checkout (ignored by Git; 0700, files 0600).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SUDO_PROMPT, errorCode } from '../authority/companion-sudo.mjs';
import { probe } from './file-probe.mjs';
import { CONTAINER } from './prepare.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const LINE = /^[1-9]\d?:[0-9a-f]{12}$/;

export function parseArguments(argv) {
  const [code, flag, line, ...rest] = argv;
  if (!/^Z\d{2}$/.test(code ?? '') || rest.length) throw Error('USAGE');
  if (flag === undefined) return { code, mode: 'look', copy: '-' };
  if (flag === '--clean' && line === undefined) return { code, mode: 'clean', copy: '-' };
  if (flag === '--click-copy' && LINE.test(line ?? '')) return { code, mode: 'copy', copy: line };
  throw Error('USAGE');
}

/** The remote command: both programs travel inside it, file_probe.py as the module picture_probe.py imports. */
export function remoteCommand({ code, mode, copy }) {
  if (!/^Z\d{2}$/.test(code) || !['look', 'copy', 'clean'].includes(mode) || !(mode === 'copy' ? LINE.test(copy) : copy === '-')) throw Error('USAGE');
  const [base, program] = ['file_probe.py', 'picture_probe.py'].map(name => fs.readFileSync(path.join(here, name)).toString('base64'));
  return `sudo -p '${SUDO_PROMPT}' docker exec -i ${CONTAINER} /opt/wxscreen-venv/bin/python -I -B -c 'import base64,sys,types;m=types.ModuleType("file_probe");sys.modules["file_probe"]=m;exec(compile(base64.b64decode("${base}"),"file_probe","exec"),m.__dict__);exec(compile(base64.b64decode("${program}"),"probe","exec"))' ${code} ${mode} ${copy}`;
}

export function summary({ directory, saved, ok, ready, error }, { code }) {
  return [
    ok ? 'Done. Every step went through and left the screen as it was.' : `Not every step went through${error ? ` (${error})` : ''}: the lines above say which.`,
    ...(!ok && ready ? ['Only if a line above says NOT RESTORED or cut off, or you pressed Ctrl-C: wait a minute and a half, then', `  node deploy/wechat/picture-probe.mjs ${code} --clean`] : []),
    ...(directory ? [`${saved} pictures and report.txt in ${directory}`, 'They show your chat with her and the picture. Delete them once this is settled:', `  rm -r '${directory}'`] : ['No picture was kept.']),
  ].join('\n');
}

export async function main(argv, { tty = process.stdin.isTTY, out = text => process.stdout.write(text), err = text => process.stderr.write(text), say = line => process.stdout.write(line + '\r\n'), ...rest } = {}) {
  try {
    if (!tty) throw Error('TERMINAL_REQUIRED');
    const options = parseArguments(argv), said = [];
    const result = await probe(options, { ...rest, command: remoteCommand(options), kind: 'picture', say: line => { said.push(line); say(line); } });
    if (result.directory) fs.writeFileSync(path.join(result.directory, 'report.txt'), said.join('\n') + '\n', { flag: 'wx', mode: 0o600 });
    out(summary(result, options) + '\n');
    return result.ok ? 0 : 1;
  } catch (error) {
    err(`WeChat picture probe stopped (${errorCode(error)}). Usage: node deploy/wechat/picture-probe.mjs <remark code, e.g. Z01> [--click-copy <number>:<code of a menu line, from an earlier run> | --clean]\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
