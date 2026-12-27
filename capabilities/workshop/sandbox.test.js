// The sandbox: the command line anywhere; what it really holds back only where bubblewrap is (Linux). To run just this
// there: node --test capabilities/workshop/sandbox.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createSandbox, sandboxCommand, sandboxReady, PORT } from './sandbox.js';
import { ENVIRONMENTS, environment, openEnvironment } from './environments.js';
import { createEgress } from './egress.js';

const { limits: SANDBOX } = ENVIRONMENTS.build;
const real = sandboxReady() ? {} : { skip: 'needs bubblewrap and prlimit (Linux)' };
const index = (args, ...run) => args.findIndex((_, at) => run.every((item, n) => args[at + n] === item));

test('the command line: always a network of its own, one writable place, the login and this process\'s environment nowhere; only the shell gets the way out', () => {
  const probes = { exists: file => file !== '/usr/lib64', realpath: file => file, node: '/n/node', workDir: '/data/work/x', limits: SANDBOX };
  const { command, args, env } = sandboxCommand({ ...probes, egressSocket: '/data/run/e.sock' }, ['/usr/bin/bash', '-c', 'ls']);
  assert.deepEqual([command, env], ['/usr/bin/bwrap', {}]);
  for (const flag of ['--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-net', '--disable-userns', '--die-with-parent', '--new-session', '--clearenv']) assert.ok(args.includes(flag), flag);
  const binds = args.flatMap((item, at) => item === '--bind' ? [args.slice(at + 1, at + 3)] : []), shown = args.flatMap((item, at) => item === '--ro-bind' ? [args[at + 2]] : []);
  assert.deepEqual(binds, [['/data/work/x', '/work']]);
  assert.deepEqual(shown, ['/usr', '/etc/ld.so.cache', '/etc/alternatives', '/opt/node/bin/node', '/opt/workshop/forward.mjs', '/run/egress.sock', '/etc/ssl', '/etc/ca-certificates']);
  assert.ok(index(args, '--tmpfs', '/run') < index(args, '/data/run/e.sock', '/run/egress.sock'));
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) assert.ok(index(args, '--setenv', key, `http://127.0.0.1:${PORT}`) > 0, key);
  assert.deepEqual(args.slice(args.indexOf('--') + 1), ['/usr/bin/prlimit', `--nproc=${SANDBOX.processes}`, `--data=${SANDBOX.dataBytes}`, `--fsize=${SANDBOX.fileBytes}`, '--core=0', '--', '/opt/node/bin/node', '/opt/workshop/forward.mjs', '/run/egress.sock', String(PORT), '/usr/bin/bash', '-c', 'ls']);
  const file = sandboxCommand(probes, ['/usr/bin/cat', '--', '/work/a']).args;
  assert.ok(file.includes('--unshare-net') && !file.includes('/run/egress.sock') && !file.includes('HTTP_PROXY'));
  assert.deepEqual([sandboxReady({ platform: 'darwin', exists: () => true }), sandboxReady({ platform: 'linux', exists: () => true }), sandboxReady({ platform: 'linux', exists: file => file !== '/usr/bin/bwrap' })], [false, true, false]);
});

test('the environments: their numbers, and which has a network; the way out is given exactly then, and one that must be offline cannot be another', () => {
  assert.deepEqual(Object.entries(ENVIRONMENTS).map(([name, { version, backend, network, limits }]) => [name, version, backend, network, limits]), [
    ['files', 1, 'bwrap', 'none', { processes: 64, dataBytes: 1024 ** 3, fileBytes: 256 * 1024 ** 2, tmpBytes: 256 * 1024 ** 2, outputBytes: 4 * 1024 ** 2, readBytes: 1024 ** 2 }],
    ['build', 1, 'bwrap', 'public', { processes: 256, dataBytes: 6 * 1024 ** 3, fileBytes: 512 * 1024 ** 2, tmpBytes: 1024 ** 3, outputBytes: 16 * 1024 ** 2, readBytes: 4 * 1024 ** 2 }]]);
  assert.throws(() => { ENVIRONMENTS.files.limits.processes = 1; });
  for (const name of ['none', 'toString']) assert.throws(() => environment(name), { code: 'ENVIRONMENT_UNKNOWN' });
  assert.equal(environment('files', { offline: true }), ENVIRONMENTS.files);
  for (const refused of [() => environment('build', { offline: true }), () => openEnvironment('build', { workDir: '/w', egressSocket: '/e.sock', offline: true }), () => openEnvironment('files', { workDir: '/w', egressSocket: '/e.sock' }), () => openEnvironment('build', { workDir: '/w' })]) assert.throws(refused, { code: 'ENVIRONMENT_NETWORK' });
});

async function setup(t, limits = SANDBOX) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-'))), workDir = path.join(root, 'work'), egressSocket = path.join(root, 'e.sock');
  fs.mkdirSync(workDir); fs.writeFileSync(path.join(root, 'secret.txt'), 'MOCK-SECRET');
  const target = http.createServer((_req, res) => res.end('MOCK-PAGE')); await new Promise(resolve => target.listen(0, '127.0.0.1', resolve));
  const { port } = target.address();
  const egress = createEgress({ socketPath: egressSocket, lookup: async name => { if (name !== 'ok.example') throw new Error('x'); return [{ address: '93.184.216.34' }]; }, dial: () => net.connect(port, '127.0.0.1') }); await egress.start();
  t.after(async () => { await egress.close(); target.closeAllConnections(); target.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const box = createSandbox({ workDir, egressSocket, limits });
  const run = async (line, signal) => { let out = ''; const code = await box.shell(line, { onData: chunk => { out += chunk; }, signal }); return { code, out }; };
  return { root, workDir, port, box, run };
}

test('inside: this host\'s files, processes, environment and network are not there; the work directory is', real, async t => {
  const f = await setup(t); process.env.MOCK_OUTER = 'MOCK-SECRET'; t.after(() => { delete process.env.MOCK_OUTER; });
  assert.deepEqual(await f.run('echo hi > a.txt && cat /work/a.txt; exit 3'), { code: 3, out: 'hi\n' });
  assert.equal(fs.readFileSync(path.join(f.workDir, 'a.txt'), 'utf8'), 'hi\n');
  const env = (await f.run('env')).out; assert.doesNotMatch(env, /MOCK_OUTER|MOCK-SECRET/); assert.match(env, /^HOME=\/work$/m);
  assert.notEqual((await f.run(`cat ${f.root}/secret.txt`)).code, 0);
  for (const gone of [os.homedir(), '/etc/passwd', '/root', '/var', '/sys']) assert.notEqual((await f.run(`test -e ${gone}`)).code, 0, gone);
  assert.notEqual((await f.run('touch /usr/x')).code, 0); assert.notEqual((await f.run('unshare -U true')).code, 0);
  assert.ok(Number((await f.run('ls -d /proc/[0-9]* | wc -l')).out) < 12);
  // This host's loopback is not the sandbox's, and there is no other interface.
  assert.notEqual((await f.run(`exec 3<>/dev/tcp/127.0.0.1/${f.port}`)).code, 0);
  assert.equal((await f.run('tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d " \\n"')).out, 'lo');
});

test('the way out: through the proxy to what it lets through, and to nothing else', real, async t => {
  const f = await setup(t), get = url => f.run(`node -e "require('http').get('${url}',r=>{process.stdout.write(r.statusCode+' ');r.pipe(process.stdout)})"`);
  // Nothing about the proxy is said to node: the environment is enough.
  assert.equal((await get('http://ok.example/')).out, '200 MOCK-PAGE');
  assert.match((await get(`http://127.0.0.1:${f.port}/`)).out, /^403/); assert.match((await get('http://169.254.169.254/')).out, /^403/);
  await t.test('python too', fs.existsSync('/usr/bin/python3') ? {} : { skip: 'needs python3' }, async () => {
    const python = url => f.run(`python3 -c "import urllib.request as u;print(u.urlopen('${url}').read().decode())"`);
    assert.deepEqual(await python('http://ok.example/'), { code: 0, out: 'MOCK-PAGE\n' });
    const refused = await python(`http://127.0.0.1:${f.port}/`); assert.notEqual(refused.code, 0); assert.match(refused.out, /HTTP Error 403/);
  });
});

test('the file tools are inside too: a link in the work directory leads to nothing of this host', real, async t => {
  const f = await setup(t);
  fs.symlinkSync(path.join(f.root, 'secret.txt'), path.join(f.workDir, 'link')); fs.symlinkSync(f.root, path.join(f.workDir, 'up'));
  await f.box.write('/work/ok.txt', '好\n'); assert.equal(await f.box.read('/work/ok.txt'), '好\n');
  await f.box.mkdir('/work/a/b'); assert.ok(fs.statSync(path.join(f.workDir, 'a/b')).isDirectory());
  for (const file of ['/work/link', '/work/up/secret.txt', '/work/../secret.txt', path.join(f.root, 'secret.txt'), '/etc/passwd']) await assert.rejects(f.box.read(file), { code: 'ENOENT' }, file);
  for (const file of ['/work/link', '/work/up/new.txt']) await assert.rejects(f.box.write(file, 'x'), { code: 'ENOENT' }, file);
  assert.deepEqual([fs.readFileSync(path.join(f.root, 'secret.txt'), 'utf8'), fs.existsSync(path.join(f.root, 'new.txt'))], ['MOCK-SECRET', false]);
});

test('bounds: processes, memory of one process, size of one file, what is printed; a stopped command leaves nothing running', real, async t => {
  const f = await setup(t, { ...SANDBOX, processes: 40, fileBytes: 1024 ** 2, outputBytes: 100000 });
  // Under these bounds a command does run; without this, everything below could pass because nothing started.
  assert.deepEqual(await f.run('echo hi'), { code: 0, out: 'hi\n' });
  // (Kernels before 5.14 count processes per account, over all sandboxes; there this starts fewer still.)
  // Counted by the shell itself (a glob), after every start: at the bound nothing can be forked, not even an `ls`, and
  // bash gives up, so the loop has a shell of its own. Threads count too, so fewer than 40 processes fit.
  const counted = (await f.run('(for i in {1..60}; do sleep 3 & seen=(/proc/[0-9]*); echo ${#seen[@]}; done) 2>/dev/null; echo end')).out;
  const most = Math.max(...(counted.match(/^\d+$/gm) ?? []).map(Number));
  assert.match(counted, /^end$/m); assert.ok(most > 10 && most <= 45, `most=${most}`);
  await t.test('memory of one process', fs.existsSync('/usr/bin/python3') ? {} : { skip: 'needs python3' }, async () => {
    // Refused when it is asked for, so the host's memory is never taken.
    const take = bytes => f.run(`python3 -c "
try:
    bytearray(${bytes}); print('got it')
except MemoryError:
    print('refused')"`);
    assert.deepEqual(await take(16 * 1024 ** 2), { code: 0, out: 'got it\n' });
    assert.deepEqual(await take(SANDBOX.dataBytes + 1024 ** 3), { code: 0, out: 'refused\n' });
  });
  await f.run('head -c 5000000 /dev/zero > big');
  const { size } = fs.statSync(path.join(f.workDir, 'big')); assert.ok(size > 0.9 * 1024 ** 2 && size <= 1024 ** 2, `size=${size}`);
  await assert.rejects(f.run('yes'), { code: 'too_much_output' });
  const mark = `4${process.pid}`, stop = AbortSignal.timeout(500);
  await assert.rejects(f.run(`sleep ${mark}`, stop));
  await new Promise(resolve => setTimeout(resolve, 300));
  const left = fs.readdirSync('/proc').filter(name => /^\d+$/.test(name)).some(pid => { try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8') === `sleep\0${mark}\0`; } catch { return false; } });
  assert.equal(left, false);
});
