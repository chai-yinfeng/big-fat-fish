import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, parseArguments, pictureOf, remoteCommand } from './file-probe.mjs';
import { CONTAINER } from './prepare.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), TEST = path.join(here, 'test_file_probe.py');
const PYTHON = process.env.PYTHON || 'python3';
const SKIP = spawnSync(PYTHON, ['-I', '-c', 'import numpy'], { stdio: 'ignore' }).status === 0 ? false : `SKIP: ${PYTHON} has no numpy (set PYTHON)`;

test('nothing is sent unless --send names one file and one clipboard type; the command is one docker exec that fits one argument', () => {
  assert.deepEqual(parseArguments(['Z01']), { code: 'Z01', mode: 'look', file: 'all', target: 'all' });
  assert.deepEqual(parseArguments(['Z01', '--send', '--target', 'gnome', '--file', 'xlsx']), { code: 'Z01', mode: 'send', file: 'xlsx', target: 'gnome' });
  assert.equal(parseArguments(['Z01', '--clean']).mode, 'clean');
  for (const bad of [['Z01', '--send'], ['Z01', '--send', '--file', 'txt'], ['Z01', '--send', '--target', 'uri']]) assert.throws(() => parseArguments(bad), /SEND_NEEDS_ONE_FILE_AND_TARGET/);
  for (const bad of [[], ['Z1'], ['Z01; id'], ['Z01', '--clean', '--send'], ['Z01', '--clean', '--file', 'txt'], ['Z01', '--file', 'exe'], ['Z01', '--file'], ['Z01', '--file', 'txt', '--file', 'xlsx'], ['Z01', 'send']]) assert.throws(() => parseArguments(bad), /USAGE/, bad.join(' '));
  const command = remoteCommand(parseArguments(['Z01']));
  assert.match(command, new RegExp(`^sudo -p '[^']*' docker exec -i ${CONTAINER} /opt/wxscreen-venv/bin/python -I -B -c 'import base64;exec\\(compile\\(base64\\.b64decode\\("[A-Za-z0-9+/=]+"\\),"probe","exec"\\)\\)' Z01 look all all$`));
  assert.ok(command.length < 100000);
  assert.throws(() => remoteCommand({ code: 'Z01', mode: 'send;id', file: 'txt', target: 'uri' }), /USAGE/);
  assert.equal(pictureOf({ png: 'AAAA', sha256: 'x', label: 'before', ms: 1 }), null); assert.equal(pictureOf({}), null);
});

test('file_probe.py on synthetic screens: who touches the screen when, in which chat, and what is left', { skip: SKIP }, () => {
  const run = spawnSync(PYTHON, ['-I', '-B', TEST], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr.slice(-4000));
});

test('end to end with stand-ins for ssh, sudo and the container: pictures, exit codes; after Ctrl-C the container still tidies up', { skip: SKIP }, async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wx-probe-'))), root = path.join(dir, 'out'), run = path.join(dir, 'run');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(run); fs.mkdirSync(path.join(run, 'file-probe-old'));
  const script = (name, body) => fs.writeFileSync(path.join(dir, name), '#!/bin/sh\n' + body, { mode: 0o755 });
  script('ssh', '[ "$1" = -t ] && [ "$2" = mock-host ] || exit 255\nexec sh -c "$3"\n');
  script('sudo', '[ "$1" = -p ] || exit 1\nprintf "%s" "$2"; echo; shift 2; exec "$@"\n');
  // The container's process outlives its client, as with docker: the client that ends only closes its standard input.
  script('docker', `[ "$1 $2 $3" = "exec -i ${CONTAINER}" ] || exit 1\nshift 4\nexec "${PYTHON}" -I "${dir}/docker.py" "${PYTHON}" -I -B "${TEST}" --container "$@"\n`);
  fs.writeFileSync(path.join(dir, 'docker.py'), `import subprocess, sys
p = subprocess.Popen(sys.argv[1:], stdin=subprocess.PIPE, stdout=subprocess.PIPE, start_new_session=True)
for line in p.stdout:
    sys.stdout.buffer.write(line); sys.stdout.buffer.flush()
sys.exit(p.wait())
`);
  const saved = { PATH: process.env.PATH, PROBE_TEST_DIR: process.env.PROBE_TEST_DIR };
  Object.assign(process.env, { PATH: dir + ':' + process.env.PATH, PROBE_TEST_DIR: run });
  t.after(() => { process.env.PATH = saved.PATH; if (saved.PROBE_TEST_DIR === undefined) delete process.env.PROBE_TEST_DIR; else process.env.PROBE_TEST_DIR = saved.PROBE_TEST_DIR; });
  const go = async (args, say = () => {}) => {
    let out = '', err = ''; const said = [];
    const code = await main(args, { tty: true, host: 'mock-host', root, out: text => { out += text; }, err: text => { err += text; }, say: line => { said.push(line); say(line); } });
    return { code, out, err, said: said.join('\n') };
  };
  const left = () => JSON.parse(fs.readFileSync(path.join(run, 'left.json'), 'utf8')), TIDY = { current: true, waiting: null, held: false };

  const sent = await go(['Z01', '--send', '--file', 'txt', '--target', 'uri']);
  assert.equal(sent.code, 0, sent.said + sent.err);
  assert.deepEqual(left(), { ...TIDY, sent: 1 });
  assert.match(sent.said, /Enter pressed once/); assert.match(sent.out, /Every round left the screen as it was/);
  const [name] = fs.readdirSync(root), kept = path.join(root, name);
  assert.ok(name.includes('-file-') && sent.out.includes(`rm -r '${kept}'`));
  assert.ok(fs.readdirSync(kept).some(file => /^round1-\d{3}-before-\d+ms\.png$/.test(file)) && fs.readdirSync(kept).some(file => file.includes('-sent-')));
  for (const [file, mode] of [[root, 0o700], [kept, 0o700], [path.join(kept, fs.readdirSync(kept)[0]), 0o600]]) assert.equal(fs.statSync(file).mode & 0o777, mode);
  assert.deepEqual(fs.readdirSync(run), ['left.json'], 'no test file stays, an old one neither');

  fs.rmSync(path.join(run, 'left.json'));
  const other = await go(['Z09', '--file', 'txt', '--target', 'uri']);
  assert.equal(other.code, 1); assert.match(other.said, /stopped: not_your_chat/); assert.deepEqual(left(), { ...TIDY, sent: 0 });

  fs.rmSync(path.join(run, 'left.json'));
  const cut = await go(['Z01'], line => { if (/your chat is open/.test(line)) process.kill(process.pid, 'SIGINT'); });
  assert.equal(cut.code, 1); assert.match(cut.out, /INTERRUPTED/); assert.match(cut.out, /file-probe\.mjs Z01 --clean/);
  for (let n = 0; n < 200 && !fs.existsSync(path.join(run, 'left.json')); n++) await new Promise(resolve => setTimeout(resolve, 100));
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(left(), { ...TIDY, sent: 0 });

  script('docker', 'echo "Error: No such container" >&2; exit 1\n');
  assert.match((await go(['Z01'])).out, /PROBE_NOT_STARTED/);
  assert.match((await go(['Z01', '--send'])).err, /SEND_NEEDS_ONE_FILE_AND_TARGET/);
});
