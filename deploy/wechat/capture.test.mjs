import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OUTPUT_ROOT, capture, frameOf, main, parseArguments, remoteCommand, summary } from './capture.mjs';
import { CONTAINER } from './prepare.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), TEST = path.join(here, 'test_capture.py');
const PYTHON = process.env.PYTHON || 'python3';
const SKIP = spawnSync(PYTHON, ['-I', '-c', 'import numpy'], { stdio: 'ignore' }).status === 0 ? false : `SKIP: ${PYTHON} has no numpy (set PYTHON)`;
const temp = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-capture-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };

test('the command only reads: one docker exec of the container\'s Python, no shell, no file, no other verb', () => {
  const command = remoteCommand({ code: 'Z01', seconds: 90 });
  assert.match(command, new RegExp(`^sudo -p '[^']*' docker exec -i ${CONTAINER} /opt/wxscreen-venv/bin/python -I -B -c 'import base64;exec\\(compile\\(base64\\.b64decode\\("[A-Za-z0-9+/=]+"\\),"capture","exec"\\)\\)' Z01 90$`));
  assert.ok(command.length < 100000, 'fits one argument');
  const program = fs.readFileSync(path.join(here, 'capture.py'), 'utf8');
  assert.ok(!/\bopen\(|subprocess|os\.(kill|remove|unlink|rename|replace|system|makedirs)|\.(click|key|scroll|set_clipboard|move_resize)\b|save_thumbnail|urllib|http/.test(program));
  for (const bad of [[], ['Z1'], ['Z01; id'], ['Z01', '5'], ['Z01', '901'], ['Z01', '90', 'x']]) assert.throws(() => parseArguments(bad), /USAGE/);
  assert.deepEqual(parseArguments(['Z01']), { code: 'Z01', seconds: 600 });
  assert.equal(parseArguments(['Z01', '900']).seconds, 900);
});

test('the output directory is ignored by Git; a picture of any other size is refused', () => {
  assert.equal(spawnSync('git', ['check-ignore', '-q', path.join(OUTPUT_ROOT, 'x/frame-001.png')], { cwd: here }).status, 0);
  assert.equal(frameOf({ png: 'AAAA', sha256: 'x' }), null); assert.equal(frameOf({}), null);
});

test('capture.py on synthetic screens: the owner\'s chat area and nothing else leaves', { skip: SKIP }, () => {
  const run = spawnSync(PYTHON, ['-I', '-B', TEST], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr.slice(-4000));
});

// `docker exec -i`: the container's process is not the client's child in its fate. A client that ends closes its standard
// input and nothing more; its output is still taken, and thrown away. Its process ID is left in container.pid.
const DOCKER = `import os, signal, subprocess, sys
def ends(echo, code):
    def end(*_):
        os.write(1, echo); os._exit(code)
    return end
# A Ctrl-C in the remote terminal is echoed there; a connection that is lost says nothing. ssh may end 255 for both.
signal.signal(signal.SIGINT, ends(b'^C', 255)); signal.signal(signal.SIGUSR1, ends(b'', 255)); signal.signal(signal.SIGUSR2, ends(b'', 137))
here = os.path.dirname(os.path.abspath(__file__))
if sys.argv[1] == 'daemon':
    p = subprocess.Popen(sys.argv[2:], stdin=0, stdout=subprocess.PIPE)
    open(os.path.join(here, 'container.pid'), 'w').write(str(p.pid))
    for line in p.stdout:
        try: os.write(1, line)
        except OSError: pass
    sys.exit(p.wait())
open(os.path.join(here, 'client.pid'), 'w').write(str(os.getpid()))
print('noise 合成', flush=True)
daemon = subprocess.Popen([sys.executable, '-I', os.path.abspath(__file__), 'daemon'] + sys.argv[1:], stdin=subprocess.PIPE, stdout=subprocess.PIPE, start_new_session=True)
for line in daemon.stdout:
    sys.stdout.buffer.write(line); sys.stdout.buffer.flush()
sys.exit(daemon.wait())
`;
function standIns(t) {
  const dir = temp(t), script = (name, body) => fs.writeFileSync(path.join(dir, name), '#!/bin/sh\n' + body, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'docker.py'), DOCKER);
  script('ssh', '[ "$1" = -t ] && [ "$2" = mock-host ] || exit 255\nexec sh -c "$3"\n');
  script('sudo', '[ "$1" = -p ] || exit 1\nprintf "%s" "$2"; echo; shift 2; exec "$@"\n');
  script('docker', `[ "$1 $2 $3" = "exec -i ${CONTAINER}" ] || exit 1\nshift 4\nexec "${PYTHON}" -I "${dir}/docker.py" "${PYTHON}" -I -B "${TEST}" --container "$@"\n`);
  const before = process.env.PATH; process.env.PATH = dir + ':' + before; t.after(() => { process.env.PATH = before; });
  return { dir, script };
}

test('end to end with stand-ins for ssh, sudo and the container: private files, counts, how to delete', { skip: SKIP }, async t => {
  const { dir, script } = standIns(t), root = path.join(dir, 'out'), said = [];
  // Real time: long enough for a loaded machine to see the title stand still.
  const result = await capture({ code: 'Z01', seconds: 12 }, { host: 'mock-host', root, say: line => said.push(line) });
  assert.equal(result.saved, 1); assert.equal(result.refused, 0); assert.equal(result.early, false);
  assert.equal(said.filter(line => /^1 kept at \d\d:\d\d:\d\d$/.test(line)).length, 1);
  for (const each of [root, result.directory]) assert.equal(fs.statSync(each).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(result.directory), ['frame-001.png']);
  assert.equal(fs.statSync(path.join(result.directory, 'frame-001.png')).mode & 0o777, 0o600);
  assert.ok(said.some(line => line.startsWith('Send now')) && !said.join('').includes('noise'));
  const text = summary(result);
  assert.match(text, /Kept 1 screenshots/); assert.match(text, /Dropped \d+ looks/); assert.ok(text.includes(`rm -r '${result.directory}'`));
  // Another person's code: nothing is kept, and no directory is made.
  const none = await capture({ code: 'Z02', seconds: 4 }, { host: 'mock-host', root: path.join(dir, 'none'), say() {} });
  assert.deepEqual([none.saved, none.directory, fs.existsSync(path.join(dir, 'none'))], [0, null, false]);
  script('docker', 'echo "Error: No such container" >&2; exit 1\n');
  await assert.rejects(capture({ code: 'Z01', seconds: 4 }, { host: 'mock-host', root, say() {} }), /CAPTURE_NOT_STARTED/);
  await assert.rejects(capture({ code: 'Z01', seconds: 4 }, { host: 'elsewhere', root, say() {} }), /SSH_FAILED/);
});

test('Ctrl-C at any moment, as a key to the remote client or as a signal here: the frames stay, the counts and the deletion are still printed, the container\'s process ends', { skip: SKIP }, async t => {
  const { dir } = standIns(t), pid = name => Number(fs.readFileSync(path.join(dir, name), 'utf8'));
  const alive = id => { try { process.kill(id, 0); return true; } catch { return false; } };
  for (const [name, stop] of [['key', () => process.kill(pid('client.pid'), 'SIGINT')], ['signal', () => process.kill(process.pid, 'SIGINT')]]) {
    const started = Date.now();
    const result = await capture({ code: 'Z01', seconds: 900 }, { host: 'mock-host', root: path.join(dir, name), say: line => { if (line.startsWith('1 kept')) setTimeout(stop, 1500); } });
    assert.ok(Date.now() - started < 60000, name);
    assert.deepEqual([result.saved, result.early, result.error, fs.readdirSync(result.directory)], [1, true, null, ['frame-001.png']], name);
    assert.ok(result.dropped.changing > 0, name);
    const text = summary(result);
    assert.match(text, /Kept 1 screenshots/); assert.match(text, /Ended early; /); assert.match(text, /Dropped \d+ looks/); assert.ok(text.includes(`rm -r '${result.directory}'`));
    for (let n = 0; n < 100 && alive(pid('container.pid')); n++) await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(alive(pid('container.pid')), false, name);
  }
});

test('a failure on the way: with a screenshot kept, how many, where, the deletion and the error are printed and the exit code is 1; with none, only the error', { skip: SKIP }, async t => {
  const { dir } = standIns(t), client = signal => () => process.kill(Number(fs.readFileSync(path.join(dir, 'client.pid'), 'utf8')), signal);
  const run = async (name, { on = 'none', act, env = {} }) => {
    const root = path.join(dir, name); let out = '', err = '', acted = false;
    Object.assign(process.env, env);
    try {
      const code = await main(['Z01', '900'], { tty: true, host: 'mock-host', root, out: text => { out += text; }, err: text => { err += text; },
        say: line => { if (!acted && line.startsWith(on)) { acted = true; act(root); } } });
      return { root, code, out, err };
    } finally { for (const key of Object.keys(env)) delete process.env[key]; }
  };
  const only = root => { const [name, ...rest] = fs.readdirSync(root); assert.deepEqual(rest, []); return path.join(fs.realpathSync(root), name); };
  for (const [name, error, how] of [
    ['container', 'CAPTURE_FAILED_IN_CONTAINER', { env: { CAPTURE_TEST_FAILS_AFTER: '8' } }],
    ['connection', 'SSH_FAILED', { on: '1 kept', act: client('SIGUSR1') }],
    ['killed', 'CAPTURE_CUT_SHORT', { on: '1 kept', act: client('SIGUSR2') }],
    ['write', 'WRITE_FAILED', { on: '1 kept', act: root => fs.chmodSync(only(root), 0o500), env: { CAPTURE_TEST_GROWS: '1' } }],
  ]) {
    const { root, code, out, err } = await run(name, how), directory = only(root);
    fs.chmodSync(directory, 0o700);
    assert.deepEqual([code, err, fs.readdirSync(directory)], [1, '', ['frame-001.png']], name);
    assert.ok(out.includes(`Kept 1 screenshots in ${directory}.`) && out.includes(`Ended early because of an error (${error});`) && out.includes(`rm -r '${directory}'`), name + out);
  }
  fs.writeFileSync(path.join(dir, 'write-0'), '');            // a file where the directory should be
  for (const [name, error, how] of [
    ['container-0', 'CAPTURE_FAILED_IN_CONTAINER', { env: { CAPTURE_TEST_FAILS_AFTER: '0' } }],
    ['connection-0', 'SSH_FAILED', { on: 'Send now', act: client('SIGUSR1') }],
    ['write-0', 'WRITE_FAILED', {}],
  ]) {
    const { root, code, out, err } = await run(name, how);
    assert.deepEqual([code, out], [1, ''], name);
    assert.ok(err.startsWith(`WeChat capture stopped (${error}).`), name + err);
    if (name !== 'write-0') assert.equal(fs.existsSync(root), false, name);
  }
});
