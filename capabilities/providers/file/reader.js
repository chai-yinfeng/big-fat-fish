// Reading the text of a file somebody sent. The file is untrusted, so it is opened only by a child of its own
// (./worker.mjs), started like the video provider's children (../video/source.js childCommand): in bubblewrap where the
// host has it (no network, the runtime read-only, a temporary work directory as the only writable place), otherwise an
// ordinary process with the same environment (a development machine). Time, memory, unpacked size and output are
// bounded (./notes.js FILE). One file at a time.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { childCommand, runChild } from '../video/source.js';
import { FILE, FILE_FORMATS, UNREADABLE } from './notes.js';

const WORKER = fileURLToPath(new URL('./worker.mjs', import.meta.url)), WORK_PREFIX = 'file-', BWRAP = '/usr/bin/bwrap';
/** Bubblewrap when this host has it. One that is there but does not work fails the read: it is never left out silently. */
export const hostSandbox = ({ platform = process.platform, exists = fs.existsSync } = {}) => platform === 'linux' && exists(BWRAP) ? { kind: 'bwrap', bwrap: BWRAP } : { kind: 'none' };
/** Where the parsing libraries are installed (docs/OPERATIONS.md): beside the media runtime's own node_modules. */
export const fileModules = sharpModule => path.join(path.dirname(path.dirname(sharpModule)), 'file-reader/node_modules');

/** The child for one file, already copied to `<workDir>/input`. */
export function readerCommand({ sandbox, workDir, modules, limits, node = process.execPath, exists = fs.existsSync }) {
  const readOnly = [node, WORKER, ...(exists(modules) ? [modules] : [])];
  return childCommand({ sandbox: { ...sandbox, readOnly } }, { workDir, network: false }, [node, `--max-old-space-size=${limits.heapMiB}`, WORKER, 'input', modules, JSON.stringify(limits)]);
}
/** The child's text, made plain: no control characters, no trailing blanks, at most one blank line in a row. */
const cleaned = text => text.toWellFormed().replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\ufeff]+/g, '').split('\n').map(line => line.trimEnd()).join('\n').replace(/\n{3,}/g, '\n\n').trim();

/**
 * `read(data, { signal }) -> { code: 'ok', format, text, truncated } | { code }` (a key of UNREADABLE). `modules`: the
 * libraries' node_modules (absent: plain text only); `workRoot`: where a file is put while it is read, a directory of
 * this reader's own (what a killed process left there is removed here); `record`: the usage ledger's (best effort).
 */
export function createFileReader({ modules, workRoot, record = () => {}, sandbox = hostSandbox(), limits = FILE, clock = Date.now, log = line => process.stderr.write(line + '\n') }) {
  fs.mkdirSync(workRoot, { recursive: true, mode: 0o700 });
  workRoot = fs.realpathSync(workRoot);
  for (const name of fs.readdirSync(workRoot)) if (name.startsWith(WORK_PREFIX)) fs.rmSync(path.join(workRoot, name), { recursive: true, force: true });
  async function parse(data, signal) {
    const workDir = fs.mkdtempSync(path.join(workRoot, WORK_PREFIX)), timeout = AbortSignal.timeout(limits.timeoutMs);
    try {
      fs.writeFileSync(path.join(workDir, 'input'), data, { mode: 0o600, flag: 'wx' });
      const done = await runChild(readerCommand({ sandbox, workDir, modules: real(modules), limits }), { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, stdoutBytes: limits.textChars * 7 });
      if (done.code !== 0) return { code: /heap out of memory|FILE_MEMORY/.test(done.stderr) ? 'over_limit' : 'failed' };
      const answer = JSON.parse(done.stdout);
      if (answer?.code !== 'ok') return { code: Object.hasOwn(UNREADABLE, answer?.code) ? answer.code : 'failed' };
      if (!FILE_FORMATS.includes(answer.format) || typeof answer.text !== 'string') return { code: 'failed' };
      const text = cleaned(answer.text.slice(0, limits.textChars));
      return text ? { code: 'ok', format: answer.format, text, truncated: answer.truncated === true } : { code: 'empty' };
    } catch (error) {
      if (signal?.aborted) throw error;
      return { code: timeout.aborted ? 'timeout' : error?.code === 'too_much_output' ? 'over_limit' : 'failed' };
    } finally { fs.rmSync(workDir, { recursive: true, force: true }); }
  }
  const real = directory => { try { return fs.realpathSync(directory); } catch { return directory; } };
  let last = Promise.resolve();
  return {
    read(data, { signal } = {}) {
      const run = last.then(async () => {
        signal?.throwIfAborted();
        const from = clock(), result = await parse(data, signal), busyMs = Math.max(0, Math.round(clock() - from));
        // Numbers and codes only: never the name or anything of the content.
        log(`file read: ${result.code}${result.format ? ` ${result.format}` : ''} bytes=${data.length} chars=${result.text?.length ?? 0} ms=${busyMs} sandbox=${sandbox.kind}`);
        // Found to be unreadable is a run that did its work; one cut off or broken is a failed one.
        const failed = ['over_limit', 'timeout', 'not_installed', 'failed'].includes(result.code);
        try { Promise.resolve(record({ capability: 'file', outcome: failed ? 'failed' : 'ok', busyMs, ...(result.text ? { units: { chars: result.text.length } } : {}) })).catch(() => {}); } catch {}
        return result;
      });
      last = run.catch(() => {});
      return run;
    },
  };
}
