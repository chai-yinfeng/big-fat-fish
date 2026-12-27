#!/usr/bin/env node
// Development only: tries work handed over in a chat (capabilities/providers/task) with the real model and the real
// bubblewrap, on invented files with known answers (scripts/task-trial-data.py). Costs money.
//   node scripts/task-trial.mjs --key-file <file> --data <dir> --state <dir> --host <ssh alias> --remote <checkout there>
//        --node <node there> [--only a-scan,b-sheets] [--label <name>] [--total 5]
// Here (the Mac): the real model gateway with its spend meter, and the checks. The key is read from its file when a call
// is sent and is nowhere else: the gateway's settings hold a placeholder. There (Linux): the real store, job queue,
// provider and agent over the gateway's inference socket, forwarded by ssh (never the control socket). The checkout
// there is this one, with the packages of deploy/authority/task-tools/requirements.lock in <remote>/task-tools.
// The spend books stay in <state> between runs: ¥`total` a Beijing day by the gateway, and over all days by this script.
// Results: <state>/out/<label>/<case>.json (with every model call) and summary.json. Not simulated: the unit's memory
// and CPU limits, Authority, the chat model that words the task and tells the result.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HOST_SCOPE = { entityId: 'mock-entity', streamId: 'mock:private:1', personId: 'person:mock', audience: 'private', memoryEpoch: 0 };
const flat = text => text.normalize('NFKC').replace(/(?<=\d),(?=\d{3})/g, '').replace(/[ \t*`~]/g, '');
/** Each check of a case against the result: `{ name, ok }`. */
export function check(checks, text) {
  const whole = flat(text), lines = whole.split('\n');
  return checks.map(({ name, all, text: anywhere, absent = false }) => {
    const patterns = all.map(pattern => new RegExp(pattern)), hit = part => patterns.every(pattern => pattern.test(part));
    // Nothing wrong in an empty result is not a point.
    return { name, ok: whole.trim() !== '' && (anywhere ? hit(whole) : lines.some(hit)) !== absent };
  });
}

/** On the Linux host: one case through the provider; prints one JSON line. */
async function host([dataDir, runDir, id]) {
  const { ArtifactStore } = await import('../capabilities/media/artifacts.js'), { capabilityGateway } = await import('../capabilities/media/client.js');
  const { createJobs } = await import('../capabilities/media/jobs.js'), { imageMime, webPages } = await import('../capabilities/media/service.js');
  const { createTaskProvider } = await import('../capabilities/providers/task/provider.js');
  const item = JSON.parse(fs.readFileSync(path.join(dataDir, 'cases.json'), 'utf8')).find(entry => entry.id === id), log = [];
  const gateway = { socketPath: path.join(runDir, 'infer.sock'), tokenFile: path.join(runDir, 'infer.token') };
  const store = new ArtifactStore({ root: fs.mkdtempSync(path.join(runDir, id + '-')) });
  let jobs;
  const provider = createTaskProvider({ store, gateway, look: capabilityGateway(gateway).lookForTask, jobs: () => jobs, workRoot: path.join(store.root, 'task-work'), tools: fileURLToPath(new URL('../task-tools', import.meta.url)), pagesOf: webPages, imageMime, log: line => log.push(line) });
  jobs = createJobs({ file: path.join(store.root, 'jobs.json'), runners: { task: provider.runner }, worldStatus: async () => ({ paused: false, revision: 1 }), usage: { reserve: async () => {}, record: async () => {} } });
  const parts = [], finish = async status => {
    while (status.status === 'processing') { await new Promise(resolve => setTimeout(resolve, 1000)); status = await provider.call(HOST_SCOPE, { activity: 'status' }); }
    const pages = []; let page = {};
    do { page = await provider.call(HOST_SCOPE, { activity: 'page', input: { result_page: pages.length + 1 } }); if (page.status === 'done') pages.push(page.text); } while (pages.length < (page.pages ?? 0));
    const [job] = jobs.control({ action: 'list' }).jobs;
    parts.push({ status: status.status, code: status.code ?? null, question: status.question ?? null, complete: page.complete ?? null, hurried: page.hurried ?? false, told: job?.result ?? null, result: pages.join('\n'), log: log.at(-1), left: fs.readdirSync(path.join(store.root, 'task-work')).length });
    return status;
  };
  const put = (name, sourceEventId) => store.put({ scope: HOST_SCOPE, sourceEventId, kind: 'file', mime: 'application/octet-stream', name: path.basename(name), data: fs.readFileSync(path.join(dataDir, id, name)) }).id;
  const ended = await finish(await provider.call(HOST_SCOPE, { activity: 'start', input: { task: item.task, refs: item.files.map(name => put(name, 'mock-file')).join(' ') }, sourceEventId: 'mock-ask' }));
  if (item.follow && ended.status === 'waiting_for_answer') await finish(await provider.call(HOST_SCOPE, { activity: 'continue', input: { answer: item.follow.answer, refs: item.follow.files.map(name => put('more/' + name, 'mock-more')).join(' ') }, sourceEventId: 'mock-answer' }));
  await jobs.close(); console.log(JSON.stringify(parts));
}

const command = (program, args, input) => new Promise((resolve, reject) => {
  const child = spawn(program, args, { stdio: ['pipe', 'pipe', 'inherit'] }); let out = '';
  child.stdout.on('data', chunk => { out += chunk; }); child.on('error', reject); child.on('close', code => code === 0 ? resolve(out) : reject(new Error(`${program} ended with ${code}`)));
  child.stdin.end(input);
});
async function main(options) {
  const { createModelGateway } = await import('../model-gateway/server.mjs'), { readKey } = await import('./prompt-cache-bench.mjs');
  const keyFile = path.resolve(options['key-file']), data = path.resolve(options.data), state = path.resolve(options.state), total = Number(options.total ?? 5), label = options.label ?? 'run', out = path.join(state, 'out', label);
  readKey(keyFile);
  if (!(total > 0 && total <= 5) || fs.existsSync(out)) throw new Error('--total is at most 5, and a label is used once');
  process.umask(0o077); fs.mkdirSync(out, { recursive: true });
  const at = name => path.join(state, name), token = randomBytes(32).toString('hex'), operator = randomBytes(32).toString('hex'), hash = value => createHash('sha256').update(value).digest('hex');
  fs.writeFileSync(at('settings.json'), JSON.stringify({ model: 'deepseek-flash', apiKey: 'PLACEHOLDER-the-key-stays-in-its-file' }));
  fs.writeFileSync(at('spend-settings.json'), JSON.stringify({ dailyCapYuan: total }));
  for (const name of ['i.sock', 'c.sock']) fs.rmSync(at(name), { force: true });
  const spend = () => new Promise((resolve, reject) => http.get({ socketPath: at('c.sock'), path: '/spend', headers: { authorization: 'Bearer ' + operator } }, res => { let text = ''; res.on('data', chunk => { text += chunk; }); res.on('end', () => { try { resolve(JSON.parse(text).value); } catch (error) { reject(error); } }); }).on('error', reject));
  // All days together: the most each day's books have shown.
  const days = fs.existsSync(at('total.json')) ? JSON.parse(fs.readFileSync(at('total.json'), 'utf8')) : {};
  const spentInAll = async () => { const now = await spend(); days[now.day] = Math.max(days[now.day] ?? 0, now.spentYuan); fs.writeFileSync(at('total.json'), JSON.stringify(days)); return Object.values(days).reduce((sum, value) => sum + value, now.reservedYuan); };
  let calls = [];
  const gateway = createModelGateway({ settingsFile: at('settings.json'), inferenceSocket: at('i.sock'), controlSocket: at('c.sock'), inferenceTokenHash: hash(token), operatorTokenHash: hash(operator), worldStatus: async () => ({ paused: false, revision: 1 }),
    fetchImpl: async (url, init) => {
      // The call about to be sent is reserved already, so it is counted here.
      if (await spentInAll() > total) { console.log('the total is used up: call refused'); return new Response('{}', { status: 402 }); }
      const body = JSON.parse(init.body), from = Date.now(), response = await fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${readKey(keyFile)}` } });
      const call = { status: response.status, vision: !body.stream }; calls.push(call);
      if (body.stream) call.messages = body.messages;
      else { call.question = body.messages[0].content[0].text; call.answer = await response.clone().json().catch(() => null); call.ms = Date.now() - from; }
      return response;
    } });
  await gateway.start();
  const remote = options.remote, run = `${remote}/trial/${label}`, ssh = (line, input) => command('ssh', ['-o', 'ServerAliveInterval=20', options.host, line], input), summary = [];
  let tunnel;
  try {
    await ssh(`umask 077; mkdir -p ${remote}/trial && mkdir ${run} && cat > ${run}/infer.token`, token);
    const there = (await ssh(`cd ${run} && pwd`)).trim();
    tunnel = spawn('ssh', ['-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=20', '-R', `${there}/infer.sock:${at('i.sock')}`, options.host], { stdio: ['ignore', 'inherit', 'inherit'] });
    console.log(`gateway pid=${process.pid} ssh pid=${tunnel.pid}`);
    console.log((await ssh(`for i in 1 2 3 4 5 6 7 8 9 10; do [ -S ${there}/infer.sock ] && break; sleep 1; done; stat -c '%a %F' ${there}/infer.sock`)).trim());
    for (const item of JSON.parse(fs.readFileSync(path.join(data, 'cases.json'), 'utf8')).filter(entry => !options.only || options.only.split(',').includes(entry.id))) {
      calls = []; const before = await spend();
      const parts = JSON.parse(await ssh(`cd ${remote} && ${options.node} scripts/task-trial.mjs host ${there}/../data ${there} ${item.id}`));
      const after = await spend(), cost = key => Number((after.byTier[key] - before.byTier[key]).toFixed(6));
      // The money is that of the whole case, an answer included.
      for (const [n, done] of parts.entries()) {
        const asked = item.asks && n === 0 ? done.question !== null && new RegExp(item.asks).test(done.question.replaceAll(' ', '')) : done.question === null;
        const checks = [{ name: item.asks && n === 0 ? '停下来问，问的是缺的那处' : '没有乱问', ok: asked }, ...check(n === 0 ? item.checks : item.follow.checks, `${done.result}\n${done.told ?? ''}`)], id = n === 0 ? item.id : item.id + '-answered';
        const row = { id, status: done.status, question: done.question, code: done.code, complete: done.complete, hurried: done.hurried, right: checks.filter(entry => entry.ok).length, of: checks.length, wrong: checks.filter(entry => !entry.ok).map(entry => entry.name), log: done.log, taskYuan: cost('task'), visionYuan: cost('vision'), left: done.left, totalYuan: Number((await spentInAll()).toFixed(4)) };
        fs.writeFileSync(path.join(out, id + '.json'), JSON.stringify({ row, ...done, checks, calls }, null, 1)); fs.writeFileSync(path.join(out, id + '.md'), done.result);
        summary.push(row); console.log(JSON.stringify(row));
      }
    }
  } finally {
    fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 1));
    tunnel?.kill(); await gateway.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args[0] === 'host') await host(args.slice(1));
  else {
    const options = Object.fromEntries(Array.from({ length: args.length / 2 }, (_, n) => [args[2 * n].replace(/^--/, ''), args[2 * n + 1]]));
    if (!['key-file', 'data', 'state', 'host', 'remote', 'node'].every(name => options[name])) throw new Error('See the notes at the top of this file');
    await main(options);
  }
}
