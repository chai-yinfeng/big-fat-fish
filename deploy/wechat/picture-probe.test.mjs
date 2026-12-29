import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, parseArguments, remoteCommand } from './picture-probe.mjs';
import { CONTAINER } from './prepare.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), TEST = path.join(here, 'test_picture_probe.py');
const PYTHON = process.env.PYTHON || 'python3';
const SKIP = spawnSync(PYTHON, ['-I', '-c', 'import numpy, PIL'], { stdio: 'ignore' }).status === 0 ? false : `SKIP: ${PYTHON} has no numpy or Pillow (set PYTHON)`;

test('no menu line is clicked unless one is named by number and code; the command is one docker exec that fits one argument', () => {
  assert.deepEqual(parseArguments(['Z01']), { code: 'Z01', mode: 'look', copy: '-' });
  assert.deepEqual(parseArguments(['Z01', '--click-copy', '3:0123456789ab']), { code: 'Z01', mode: 'copy', copy: '3:0123456789ab' });
  assert.equal(parseArguments(['Z01', '--clean']).mode, 'clean');
  for (const bad of [[], ['Z1'], ['Z01; id'], ['Z01', '--click-copy'], ['Z01', '--click-copy', '3'], ['Z01', '--click-copy', '0:0123456789ab'], ['Z01', '--click-copy', '3:0123456789ab;id'], ['Z01', '--clean', '--click-copy', '3:0123456789ab'], ['Z01', '--send']]) assert.throws(() => parseArguments(bad), /USAGE/, bad.join(' '));
  const command = remoteCommand(parseArguments(['Z01']));
  assert.match(command, new RegExp(`^sudo -p '[^']*' docker exec -i ${CONTAINER} /opt/wxscreen-venv/bin/python -I -B -c '[^']+' Z01 look -$`));
  assert.ok(command.length < 100000);
  assert.throws(() => remoteCommand({ code: 'Z01', mode: 'copy', copy: '-' }), /USAGE/);
});

test('picture_probe.py on synthetic screens: nothing is sent, only the owner\'s chat, doubt stops it, what is said and left', { skip: SKIP }, () => {
  const run = spawnSync(PYTHON, ['-I', '-B', TEST], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr.slice(-4000));
});

test('end to end with stand-ins for ssh, sudo and the container: both rounds, the pictures and the report', { skip: SKIP }, async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wx-picture-'))), root = path.join(dir, 'out'), run = path.join(dir, 'run');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(run);
  const script = (name, body) => fs.writeFileSync(path.join(dir, name), '#!/bin/sh\n' + body, { mode: 0o755 });
  script('ssh', '[ "$1" = -t ] && [ "$2" = mock-host ] || exit 255\nexec sh -c "$3"\n');
  script('sudo', '[ "$1" = -p ] || exit 1\nprintf "%s" "$2"; echo; shift 2; exec "$@"\n');
  script('docker', `[ "$1 $2 $3" = "exec -i ${CONTAINER}" ] || exit 1\nshift 4\nexec "${PYTHON}" -I -B "${TEST}" --container "$@"\n`);
  const saved = { PATH: process.env.PATH, PROBE_TEST_DIR: process.env.PROBE_TEST_DIR };
  Object.assign(process.env, { PATH: dir + ':' + process.env.PATH, PROBE_TEST_DIR: run });
  t.after(() => { process.env.PATH = saved.PATH; if (saved.PROBE_TEST_DIR === undefined) delete process.env.PROBE_TEST_DIR; else process.env.PROBE_TEST_DIR = saved.PROBE_TEST_DIR; });
  const go = async args => {
    let out = '', err = ''; const said = [];
    // An open pipe, as the terminal: a standard input that has ended means that nobody is there.
    const code = await main(args, { tty: true, host: 'mock-host', root, out: text => { out += text; }, err: text => { err += text; }, say: line => { said.push(line); } });
    return { code, out, err, said: said.join('\n') };
  };
  const result = await go(['Z01']);
  assert.equal(result.code, 0, result.said + result.err + result.out);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(run, 'left.json'), 'utf8')), { current: true, windows: 1, held: false, sent: 0, clicked: ['picture', 'right'] });
  const [name] = fs.readdirSync(root), kept = path.join(root, name), files = fs.readdirSync(kept);
  assert.ok(name.includes('-picture-') && result.out.includes(`rm -r '${kept}'`));
  for (const label of ['round1-001-chat', 'viewer', 'round2-', 'menu']) assert.ok(files.some(file => file.includes(label)), label);
  assert.equal(fs.readFileSync(path.join(kept, 'report.txt'), 'utf8'), result.said + '\n');
  assert.match(result.said, /path 1 \(Ctrl\+C in the viewer\): YES/); assert.match(result.said, /line 3 at y \d+-\d+: 3:[0-9a-f]{12}/);
  for (const [file, mode] of [[root, 0o700], [kept, 0o700], [path.join(kept, 'report.txt'), 0o600], [path.join(kept, files[0]), 0o600]]) assert.equal(fs.statSync(file).mode & 0o777, mode);

  const copied = await go(['Z01', '--click-copy', /3:[0-9a-f]{12}/.exec(result.said)[0]]);
  assert.equal(copied.code, 0, copied.said + copied.err);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(run, 'left.json'), 'utf8')).clicked, ['right', '复制']);
  assert.match((await go(['Z01', '--click-copy', '2'])).err, /USAGE/);
});
