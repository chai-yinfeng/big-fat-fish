import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const fail = code => Object.assign(new Error(code), { code });
const MAX_LOAD_BYTES = 16 * 1024 * 1024;
/** A session file past this size is rewritten with only its newest runs (KEEP_BYTES of whole lines), so it never
 * grows without end. The replay window (window.js: at most 3 × 16000 serialized characters, her work time's) lies far
 * inside what is kept, so what the model is sent does not change; Authority keeps the conversation itself. */
export const COMPACT_BYTES = 8 * 1024 * 1024;
export const KEEP_BYTES = 1024 * 1024;
/** Beside `<session>.jsonl` while it is rewritten; renamed over it when complete. One left by a crash is overwritten by
 * the next rewrite and removed with the session when it is forgotten. */
const COMPACTING = '.compacting';

/** Derived by the executor from trusted scope; callers never choose a session ID. */
export function conversationSessionId(streamId, memoryEpoch) {
  if (typeof streamId !== 'string' || !streamId || streamId.length > 256 || !Number.isSafeInteger(memoryEpoch) || memoryEpoch < 0) throw fail('INVALID_SCOPE');
  return 'conv-' + createHash('sha256').update(`${streamId}\0${memoryEpoch}`).digest('hex').slice(0, 32);
}
/** The sessions beside a conversation's (only her own conversation has them: agent.js, Authority's `clean` and `work`):
 * her work time's, and that of the scheduled times that are her own. Nothing a wake-up with cards was told is replayed in
 * either. Same epoch, so whatever retires the conversation's session retires these with it. */
const beside = (label, sessionId) => {
  if (!/^conv-[a-f0-9]{32}$/.test(sessionId)) throw fail('INVALID_SESSION');
  return 'conv-' + createHash('sha256').update(`${label}\0${sessionId}`).digest('hex').slice(0, 32);
};
export const workSessionId = sessionId => beside('clean-work', sessionId);
export const ownTimeSessionId = sessionId => beside('clean-own', sessionId);
/** Every session beside `sessionId` that a forget removes with it. The last one is the work time's of releases before
 * clean time, whose files may hold what came of somebody's chats: it is never read, only removed. Its line can go once
 * no such file can be left: when her own conversation's memory epoch in production is past the one it had when this
 * release was deployed (any forget moves it on, and removes the file). */
export const besideSessions = sessionId => [workSessionId(sessionId), ownTimeSessionId(sessionId), beside('work', sessionId)];

/** One private JSONL file per session. Each line is one completed run, so a
 * crash can only leave an incomplete trailing line, which is ignored and cut.
 * A line with `delivery` (and no messages) is what the channel reported about the delivery of the run right before
 * it: `load` hands it out as `delivery` on that run's last assistant message, and `last` says which run is the
 * latest, whether it has one, and the text of its reply (`text`, what that run returned). A release that does not know such lines reads them as runs without messages.
 * Past COMPACT_BYTES an append rewrites the file with its newest runs only (see `compact`). */
export class SessionStore {
  #dir; #compactBytes; #keepBytes; #log;
  constructor(dir, { compactBytes = COMPACT_BYTES, keepBytes = KEEP_BYTES, log = line => process.stderr.write(line + '\n') } = {}) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw fail('SESSION_STORE_CONFIG');
    if (!Number.isSafeInteger(keepBytes) || keepBytes < 1 || !Number.isSafeInteger(compactBytes) || compactBytes <= keepBytes) throw fail('SESSION_STORE_CONFIG');
    this.#compactBytes = compactBytes; this.#keepBytes = keepBytes; this.#log = log;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.mode & 0o077 || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) throw fail('SESSION_STORE_UNSAFE');
    this.#dir = dir;
  }
  file(sessionId) {
    if (!/^conv-[a-f0-9]{32}$/.test(sessionId)) throw fail('INVALID_SESSION');
    return path.join(this.#dir, sessionId + '.jsonl');
  }
  /** Returns the persisted transcript and the byte length of complete lines. */
  load(sessionId) {
    const file = this.file(sessionId);
    let fd;
    try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
    catch (error) { if (error.code === 'ENOENT') return { messages: [], validBytes: 0, last: null }; throw fail('SESSION_UNAVAILABLE'); }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw fail('SESSION_UNAVAILABLE');
      const start = Math.max(0, stat.size - MAX_LOAD_BYTES), buffer = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buffer, 0, buffer.length, start);
      let text = buffer.toString('utf8');
      const end = text.lastIndexOf('\n') + 1;
      const validBytes = start + Buffer.byteLength(text.slice(0, end));
      text = text.slice(0, end);
      // A bounded tail read starts mid-line: drop the fragment before the first newline.
      if (start > 0) text = text.slice(text.indexOf('\n') + 1);
      const messages = [];
      // The latest run, and whether a delivery record for it is stored.
      let last = null;
      for (const line of text.split('\n')) {
        if (!line) continue;
        let run;
        try { run = JSON.parse(line); } catch { throw fail('SESSION_CORRUPT'); }
        if (run?.v !== 1 || !Array.isArray(run.messages)) throw fail('SESSION_CORRUPT');
        if (run.delivery !== undefined) {
          // A delivery line belongs to the run right before it; anywhere else it is ignored.
          if (last && !last.delivered && last.reply && run.requestId === last.requestId) { last.reply.delivery = run.delivery; last.delivered = true; }
          continue;
        }
        messages.push(...run.messages);
        if (run.messages.length) last = { requestId: run.requestId, reply: run.messages.findLast(message => message?.role === 'assistant'), delivered: false };
      }
      const said = last?.reply && Array.isArray(last.reply.content) ? last.reply.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('') : '';
      return { messages, validBytes, last: last && { requestId: last.requestId, delivered: last.delivered, text: said } };
    } finally { fs.closeSync(fd); }
  }
  append(sessionId, validBytes, run) {
    const file = this.file(sessionId);
    const line = Buffer.from(JSON.stringify({ v: 1, ...run }) + '\n');
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, 0o600);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw fail('SESSION_UNAVAILABLE');
      if (stat.size > validBytes) fs.ftruncateSync(fd, validBytes);
      fs.fchmodSync(fd, 0o600);
      fs.writeSync(fd, line);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    this.#compact(file);
  }
  /** The newest whole runs, at most `keepBytes` of them (a delivery line goes with the run before it, so the kept part
   * starts at a run), written beside the file, synced, and renamed over it: a crash leaves either the old file or the
   * new one, never a part. Runs inside the same session's queue (agent.js `serialize`), so nothing appends meanwhile. */
  #compact(file) {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let text;
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw fail('SESSION_UNAVAILABLE');
      if (stat.size <= this.#compactBytes) return;
      const start = Math.max(0, stat.size - this.#keepBytes), buffer = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buffer, 0, buffer.length, start);
      text = buffer.toString('utf8');
    } finally { fs.closeSync(fd); }
    // The read starts mid-line (the file is larger than what is kept): drop the fragment before the first newline.
    text = text.slice(0, text.lastIndexOf('\n') + 1);
    text = text.slice(text.indexOf('\n') + 1);
    const lines = text.split('\n');
    let first = 0;
    while (first < lines.length - 1) { let run; try { run = JSON.parse(lines[first]); } catch { throw fail('SESSION_CORRUPT'); } if (run?.delivery === undefined) break; first++; }
    const kept = Buffer.from(lines.slice(first).join('\n'));
    if (!kept.length) return;
    const temporary = file + COMPACTING;
    try {
      const out = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o600);
      try {
        if (!fs.fstatSync(out).isFile()) throw fail('SESSION_UNAVAILABLE');
        fs.fchmodSync(out, 0o600);
        fs.writeSync(out, kept);
        fs.fsyncSync(out);
      } finally { fs.closeSync(out); }
      fs.renameSync(temporary, file);
    } catch (error) {
      // The run is stored already; the file stays as it was and the next append tries again.
      try { if (fs.lstatSync(temporary).isFile()) fs.unlinkSync(temporary); } catch {}
      this.#log(`conversation session not compacted: ${error.code ?? 'error'}`);
      return;
    }
    const dir = fs.openSync(this.#dir, fs.constants.O_RDONLY);
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  }
  /** Forgetting: the session's file goes (and a rewrite of it a crash left behind). False when there was none. */
  remove(sessionId) {
    const file = this.file(sessionId);
    let removed = false;
    for (const target of [file, file + COMPACTING]) {
      let stat;
      try { stat = fs.lstatSync(target); } catch (error) { if (error.code === 'ENOENT') continue; throw fail('SESSION_UNAVAILABLE'); }
      if (!stat.isFile()) throw fail('SESSION_UNAVAILABLE');
      fs.unlinkSync(target);
      if (target === file) removed = true;
    }
    return removed;
  }
}

/** The sessions a forget retires for one affected conversation: every memory epoch before its new one. A scoped
 * forget carries each stream's own new epoch; older plans use the job's. */
function retired(plan, entry) {
  if (typeof entry?.streamId !== 'string') throw fail('EXECUTION_PLAN_INVALID');
  const current = entry.memoryEpoch ?? plan.memoryEpoch;
  if (!Number.isSafeInteger(current) || current < 1 || current > plan.memoryEpoch) throw fail('EXECUTION_PLAN_INVALID');
  return Array.from({ length: current }, (_, epoch) => conversationSessionId(entry.streamId, epoch));
}
/** Every session a cleanup job retires (the running executor's `forget`, agent.js). */
export function retiredSessions(plan) {
  if (!plan || !Number.isSafeInteger(plan.memoryEpoch) || plan.memoryEpoch < 1 || !Array.isArray(plan.affectedStreams)) throw fail('EXECUTION_PLAN_INVALID');
  return plan.affectedStreams.flatMap(entry => retired(plan, entry));
}

/** The session roots an executor of a deployment may keep, under the data root: the first executor's (the one
 * operator/execution-storage.json names) and the WeChat executor's (ops/prepare-wechat.mjs). */
export const SESSIONS_ROOTS = Object.freeze(['conversation-data/sessions', 'conversation-wechat-data/sessions']);

/** Offline forgetting (deploy/authority/purge-execution.mjs, with this executor stopped and the world paused; the
 * running executor forgets through `retiredSessions` and `SessionStore.remove`): every earlier memory epoch of an
 * affected stream is a retired session, and its file goes, with the sessions beside it (`besideSessions`). `storage` is the deployment's operator/execution-storage.json,
 * `inside(root, file)` the caller's guard (absolute, under root, no symlink). `dryRun` only validates and counts; a
 * file already gone is not counted, so running the same plan again is harmless. -> { sessionsRemoved } */
export function forget(plan, { base, storage, inside, dryRun = false }) {
  if (!SESSIONS_ROOTS.includes(storage?.sessionsRoot)) throw fail('EXECUTION_STORAGE_UNVERIFIED');
  const root = inside(base, path.join(base, storage.sessionsRoot));
  if (!fs.statSync(root).isDirectory()) throw fail('EXECUTION_STORAGE_UNVERIFIED');
  const files = [];
  for (const entry of plan.affectedStreams) {
    if (typeof entry?.capabilityId !== 'string') throw fail('EXECUTION_PLAN_INVALID');
    // Each retired session and those beside it (there are some only beside her own conversation).
    // With each, a rewrite of it a crash left behind (SessionStore `compact`).
    for (const sessionId of retired(plan, entry).flatMap(id => [id, ...besideSessions(id)])) for (const name of [sessionId + '.jsonl', sessionId + '.jsonl' + COMPACTING]) {
      const file = inside(root, path.join(root, name));
      if (!fs.existsSync(file)) continue;
      if (!fs.lstatSync(file).isFile()) throw fail('EXECUTION_UNKNOWN_ARTIFACT');
      files.push(file);
    }
  }
  // Every target was checked above; recheck immediately before mutation.
  if (!dryRun) for (const file of files) { inside(root, file); fs.unlinkSync(file); }
  return { sessionsRemoved: files.filter(file => file.endsWith('.jsonl')).length };
}
