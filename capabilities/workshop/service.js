// The workshop: she hands in one thing to make (its name, what she wrote about it, files of her own workspace), an
// executor makes it in the background, and the text files that came of it wait here until her next work time collects
// them. It knows an executor only as `run({ task, workDir, signal }) -> { status, note, usage }` (README.md); how one
// works, and with what model, is none of its business. It has no credential of the companion and calls nobody.
// On disk, under the configured root (this service's own, 0700):
//   jobs.json            every piece: its ID and name, state, times, counts and codes; never what she asked for.
//   products/<id>.json   a finished piece: the note and the files, until it is collected.
//   work/<id>/           the directory a piece is made in; gone when it ends. What a killed process left goes at the start.
// The log has codes and numbers only.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { beijingDay } from '../../authority/src/wake.js';
import { segments } from '../conversation/workspace.js';
import { WORKSHOP, FAILURES } from './limits.js';
import { discard, harvest, outgrown } from './harvest.js';

export const failure = code => Object.assign(new Error(code), { code });
const DAY = 86400000, ID = /^[A-Za-z0-9-]{8,64}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
/** What a caller sees of a piece. */
const shown = ({ id, name, state, code, at, endedAt, taken, files, bytes, busyMs, usage }) => ({ id, name, state, at, ...(code ? { code } : {}), ...(endedAt ? { endedAt } : {}), ...(taken ? { taken } : {}), ...(files !== undefined ? { files, bytes } : {}), ...(busyMs !== undefined ? { busyMs } : {}), ...(usage ? { usage } : {}) });

export function createWorkshop({ root, executor, limits = WORKSHOP, clock = Date.now, log = line => process.stderr.write(line + '\n') }) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  root = fs.realpathSync(root);
  const file = path.join(root, 'jobs.json'), products = path.join(root, 'products'), works = path.join(root, 'work');
  for (const dir of [products, works]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const productOf = id => path.join(products, id + '.json');
  const put = (target, value) => {
    const temp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, target);
  };
  let state = { v: 1, day: { day: '', count: 0 }, jobs: [] };
  if (fs.existsSync(file)) {
    state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (state?.v !== 1 || !Array.isArray(state.jobs) || !object(state.day)) throw failure('WORKSHOP_STATE');
  }
  const save = () => put(file, state);
  /** Pieces that ended over `keepDays` ago, and products that belong to no piece still waiting. */
  function sweep() {
    const now = clock();
    state.jobs = state.jobs.filter(job => job.state === 'running' || now - job.endedAt < limits.keepDays * DAY);
    const waiting = new Set(state.jobs.filter(job => job.state === 'done' && !job.taken).map(job => job.id + '.json'));
    for (const name of fs.readdirSync(products)) if (!waiting.has(name)) fs.rmSync(path.join(products, name), { force: true });
    save();
  }
  // What was being made when the last process ended was not made; it is never started again by itself.
  for (const job of state.jobs) if (job.state === 'running') Object.assign(job, { state: 'failed', code: 'interrupted', endedAt: clock() });
  for (const name of fs.readdirSync(works)) discard(path.join(works, name));
  sweep();

  /** The piece being made: `{ job, controller, ended }`. */
  let current = null;
  async function make(job, task, controller) {
    const workDir = path.join(works, job.id), from = clock();
    const stop = code => controller.abort(failure(code));
    const deadline = setTimeout(() => stop('timeout'), limits.runMs);
    let looking = false;
    const watch = setInterval(async () => { if (looking) return; looking = true; try { if (await outgrown(workDir, limits)) stop('too_big'); } finally { looking = false; } }, limits.watchMs);
    let result, product = null;
    try { result = await executor.run({ task, workDir, signal: controller.signal }); } catch { result = { status: 'failed' }; }
    clearTimeout(deadline); clearInterval(watch);
    // Whatever the executor says of a piece that was stopped, why it was stopped is the reason.
    let code = controller.signal.aborted ? controller.signal.reason.code : result?.status === 'done' ? null : FAILURES.includes(result?.status) ? result.status : 'failed';
    if (!code) {
      try {
        product = harvest(workDir, limits);
        put(productOf(job.id), { note: String(result.note ?? '').slice(0, limits.noteChars), files: product.files, skipped: product.skipped, more: product.more, over: product.over });
      } catch { code = 'failed'; product = null; }
    }
    discard(workDir);
    const usage = { inputTokens: count(result?.usage?.inputTokens), outputTokens: count(result?.usage?.outputTokens) };
    Object.assign(job, { state: code ? 'failed' : 'done', ...(code ? { code } : { files: product.files.length, bytes: product.bytes }), endedAt: clock(), busyMs: Math.max(0, clock() - from), usage });
    save();
    log(`workshop: ${code ?? 'done'} ms=${job.busyMs} files=${job.files ?? 0} bytes=${job.bytes ?? 0} skipped=${product ? product.skipped.length + product.more : 0} in=${usage.inputTokens} out=${usage.outputTokens}`);
  }
  /** What is handed in, checked: the shape is the caller's fault and throws; a size is told as a refusal. */
  function submit({ id, name, task, files = [] }) {
    if (typeof id !== 'string' || !ID.test(id) || typeof name !== 'string' || !name || [...name].length > limits.nameChars || typeof task !== 'string' || !task.trim() || !Array.isArray(files)
      || files.some(item => !object(item) || Object.keys(item).sort().join() !== 'path,text' || typeof item.text !== 'string')) throw failure('WORKSHOP_REQUEST');
    try { if (segments(name).length !== 1) throw failure('WORKSHOP_REQUEST'); for (const item of files) segments(item.path); } catch { throw failure('WORKSHOP_REQUEST'); }
    if (new Set(files.map(item => item.path)).size !== files.length) throw failure('WORKSHOP_REQUEST');
    // The same piece asked for again (its answer was lost): the same answer.
    const known = state.jobs.find(job => job.id === id);
    if (known) return { job: shown(known) };
    const today = beijingDay(clock()), done = state.day.day === today ? state.day.count : 0;
    const refused = [...task].length > limits.taskChars ? 'task_too_long' : files.length > limits.inputFiles ? 'too_many_files'
      : files.reduce((total, item) => total + Buffer.byteLength(item.text), 0) > limits.inputBytes ? 'files_too_big' : current ? 'busy' : done >= limits.perDay ? 'daily_limit' : null;
    if (refused) { log(`workshop refused: ${refused}`); return { refused }; }
    const workDir = path.join(works, id);
    fs.mkdirSync(workDir, { mode: 0o700 });
    try {
      for (const item of files) {
        const target = path.join(workDir, ...segments(item.path));
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        fs.writeFileSync(target, item.text, { mode: 0o600, flag: 'wx' });
      }
    } catch { discard(workDir); throw failure('WORKSHOP_REQUEST'); }
    const job = { id, name, state: 'running', at: clock() }, controller = new AbortController();
    state.day = { day: today, count: done + 1 }; state.jobs.push(job);
    save();
    current = { job, controller };
    current.ended = make(job, task, controller).catch(() => log('workshop: state not written')).finally(() => { current = null; });
    return { job: shown(job) };
  }
  const found = id => { const job = state.jobs.find(item => item.id === id); if (!job) throw failure('WORKSHOP_UNKNOWN'); return job; };
  const actions = {
    submit,
    list: () => ({ jobs: state.jobs.map(shown) }),
    /** A finished piece with its files; `taken: true` says it has been put away (or, for one that was not made, that she
     * was told), and what was kept of it goes. Until then it can be collected again. */
    collect({ id, taken }) {
      const job = found(id);
      if (taken !== undefined && taken !== true || job.state === 'running' || job.taken && !taken) throw failure('WORKSHOP_REQUEST');
      if (!taken) return { job: shown(job), ...(job.state === 'done' ? { product: JSON.parse(fs.readFileSync(productOf(id), 'utf8')) } : {}) };
      job.taken = true; save();
      fs.rmSync(productOf(id), { force: true });
      return { job: shown(job) };
    },
    async cancel({ id }) {
      const job = found(id);
      if (current?.job === job) { current.controller.abort(failure('cancelled')); await current.ended; }
      return { job: shown(job) };
    },
    health: () => ({ running: current !== null, today: state.day.day === beijingDay(clock()) ? state.day.count : 0, perDay: limits.perDay }),
  };
  const fields = { submit: ['id', 'name', 'task', 'files'], list: [], collect: ['id', 'taken'], cancel: ['id'], health: [] };
  return {
    sweep,
    async call(input) {
      if (!object(input) || !Object.hasOwn(actions, input.action) || Object.keys(input).some(key => key !== 'action' && !fields[input.action].includes(key))) throw failure('WORKSHOP_REQUEST');
      const { action, ...rest } = input;
      return actions[action](rest);
    },
    /** The service stops: the piece being made is not (`interrupted`). */
    async close() { if (current) { current.controller.abort(failure('interrupted')); await current.ended; } },
  };
}
