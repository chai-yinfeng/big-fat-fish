import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OUTPUT_ROOT, capture, frameOf, parseArguments, remoteCommand, summary } from './capture.mjs';
import { CONTAINER } from './prepare.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), TEST = path.join(here, 'test_capture.py');
const PYTHON = process.env.PYTHON || 'python3';
const SKIP = spawnSync(PYTHON, ['-I', '-c', 'import numpy'], { stdio: 'ignore' }).status === 0 ? false : `SKIP: ${PYTHON} has no numpy (set PYTHON)`;
const temp = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-capture-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };

test('the command only reads: one docker exec of the container\'s Python, no shell, no file, no other verb', () => {
  const command = remoteCommand({ code: 'Z01', seconds: 90 });
  assert.match(command, new RegExp(`^sudo -p '[^']*' docker exec ${CONTAINER} /opt/wxscreen-venv/bin/python -I -B -c 'import base64;exec\\(compile\\(base64\\.b64decode\\("[A-Za-z0-9+/=]+"\\),"capture","exec"\\)\\)' Z01 90$`));
  assert.ok(command.length < 100000, 'fits one argument');
  const program = fs.readFileSync(path.join(here, 'capture.py'), 'utf8');
  assert.ok(!/\bopen\(|subprocess|os\.(kill|remove|unlink|rename|replace|system|makedirs)|\.(click|key|scroll|set_clipboard|move_resize)\b|save_thumbnail|urllib|http/.test(program));
  for (const bad of [[], ['Z1'], ['Z01; id'], ['Z01', '5'], ['Z01', '500'], ['Z01', '90', 'x']]) assert.throws(() => parseArguments(bad), /USAGE/);
  assert.deepEqual(parseArguments(['Z01']), { code: 'Z01', seconds: 90 });
});

test('the output directory is ignored by Git; a picture of any other size is refused', () => {
  assert.equal(spawnSync('git', ['check-ignore', '-q', path.join(OUTPUT_ROOT, 'x/frame-001.png')], { cwd: here }).status, 0);
  assert.equal(frameOf({ png: 'AAAA', sha256: 'x' }), null); assert.equal(frameOf({}), null);
});

test('capture.py on synthetic screens: the owner\'s chat area and nothing else leaves', { skip: SKIP }, () => {
  const run = spawnSync(PYTHON, ['-I', '-B', TEST], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr.slice(-4000));
});

test('end to end with stand-ins for ssh, sudo and the container: private files, counts, how to delete', { skip: SKIP }, async t => {
  const dir = temp(t), root = path.join(dir, 'out'), said = [];
  const script = (name, body) => fs.writeFileSync(path.join(dir, name), '#!/bin/sh\n' + body, { mode: 0o755 });
  script('ssh', '[ "$1" = -t ] && [ "$2" = mock-host ] || exit 255\nexec sh -c "$3"\n');
  script('sudo', '[ "$1" = -p ] || exit 1\nprintf "%s" "$2"; echo; shift 2; exec "$@"\n');
  script('docker', `[ "$1 $2" = "exec ${CONTAINER}" ] || exit 1\nshift 3\necho "noise 合成"\nexec "${PYTHON}" -I -B "${TEST}" --container "$@"\n`);
  const before = process.env.PATH; process.env.PATH = dir + ':' + before; t.after(() => { process.env.PATH = before; });
  const result = await capture({ code: 'Z01', seconds: 4 }, { host: 'mock-host', root, say: line => said.push(line) });
  assert.equal(result.saved, 1); assert.equal(result.refused, 0); assert.ok(result.dropped.changing > 0);
  for (const each of [root, result.directory]) assert.equal(fs.statSync(each).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(result.directory), ['frame-001.png']);
  assert.equal(fs.statSync(path.join(result.directory, 'frame-001.png')).mode & 0o777, 0o600);
  assert.ok(said.some(line => line.startsWith('Send now')) && !said.join('').includes('noise'));
  const text = summary(result);
  assert.match(text, /Kept 1 screenshots/); assert.match(text, /Dropped \d+ looks/); assert.ok(text.includes(`rm -r '${result.directory}'`));
  // Another person's code: nothing is kept, and no directory is made.
  const none = await capture({ code: 'Z02', seconds: 4 }, { host: 'mock-host', root: path.join(dir, 'none'), say() {} });
  assert.deepEqual([none.saved, none.directory, fs.existsSync(path.join(dir, 'none'))], [0, null, false]); assert.ok(none.dropped.other_chat > 0);
  script('docker', 'echo "Error: No such container" >&2; exit 1\n');
  await assert.rejects(capture({ code: 'Z01', seconds: 4 }, { host: 'mock-host', root, say() {} }), /CAPTURE_NOT_STARTED/);
  await assert.rejects(capture({ code: 'Z01', seconds: 4 }, { host: 'elsewhere', root, say() {} }), /SSH_FAILED/);
});
