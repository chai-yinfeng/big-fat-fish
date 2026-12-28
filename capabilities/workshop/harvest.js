// Taking the finished piece out of a work directory. What ran there is not trusted: a name may be anything, a link may
// point anywhere. So nothing is followed: directories are walked with lstat, a file is opened with O_NOFOLLOW and judged
// on what was opened, and by then nothing of the piece runs any more. Only text files come out of a piece; what a chat's
// task hands over is taken by ../providers/task/deliver.js, through the same `bytesOf`.
import fs from 'node:fs';
import path from 'node:path';
import { WORKSHOP } from './limits.js';

/** Made on the way and not part of the piece. Hidden names (caches, `.git`) are left out the same way. */
const LEFT_OUT = new Set(['node_modules', '__pycache__']);
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;

/** The bytes of one file, or why it is not taken: `link`, `special` or `big`. */
export function bytesOf(file, maxBytes) {
  let fd;
  try { fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK); } catch (error) { return { why: ['ELOOP', 'EMLINK'].includes(error.code) ? 'link' : 'special' }; }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { why: 'special' };
    return stat.size > maxBytes ? { why: 'big' } : { bytes: fs.readFileSync(fd) };
  } finally { fs.closeSync(fd); }
}
/** The same as UTF-8 text; `not_text` for anything else. */
function textOf(file, limits) {
  const { bytes, why } = bytesOf(file, limits.productFileBytes);
  if (why) return { why };
  const text = decoded(bytes);
  return text === null ? { why: 'not_text' } : { text, bytes: bytes.length };
}
/** Bytes as UTF-8 text, or null when they are not text. */
export function decoded(bytes) {
  if (bytes.includes(0)) return null;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
}

/** -> `{ files: [{ path, text }], bytes, skipped: [{ path, why }], more, over }`: the text files of `workDir`, in name
 * order; what was not taken by name (at most `skippedNames`, `more` counts the rest); `over`: something was left out
 * because the piece reached `productFiles` or `productBytes` (`why` 'too_much'). */
export function harvest(workDir, limits = WORKSHOP) {
  const files = [], skipped = [];
  let bytes = 0, more = 0, over = false;
  const skip = (name, why) => { if (skipped.length < limits.skippedNames) skipped.push({ path: name.slice(0, 240), why }); else more++; };
  const walk = (dir, prefix) => {
    for (const name of fs.readdirSync(dir).sort()) {
      if (name.startsWith('.') || LEFT_OUT.has(name)) continue;
      const full = path.join(dir, name), rel = prefix + name, stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) skip(rel, 'link');
      else if (stat.isDirectory()) walk(full, rel + '/');
      else if (!stat.isFile()) skip(rel, 'special');
      else {
        const { text, bytes: size, why } = textOf(full, limits);
        if (why) skip(rel, why);
        else if (files.length >= limits.productFiles || bytes + size > limits.productBytes) { over = true; skip(rel, 'too_much'); }
        else { files.push({ path: rel, text }); bytes += size; }
      }
    }
  };
  open(workDir);
  walk(workDir, '');
  return { files, bytes, skipped, more, over };
}
/** Gives this process back its own rights on every directory of the tree (a piece may have taken them away). */
function open(dir) {
  fs.chmodSync(dir, 0o700);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) open(path.join(dir, entry.name));
}
/** Removes a work directory whatever is in it; links are removed, not followed. */
export function discard(dir) {
  try { open(dir); } catch {}
  fs.rmSync(dir, { recursive: true, force: true });
}
/** Is the work directory past its bounds? Counted while the piece runs, so what vanishes meanwhile is passed over. */
export async function outgrown(workDir, limits = WORKSHOP) {
  let bytes = 0, entries = 0;
  const pending = [workDir];
  while (pending.length) {
    const dir = pending.pop();
    let found; try { found = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
    entries += found.length;
    if (entries > limits.workEntries) return true;
    for (const entry of found) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) pending.push(full);
      // Blocks, not length: a sparse file takes no room.
      else try { bytes += (await fs.promises.lstat(full)).blocks * 512; } catch {}
    }
    if (bytes > limits.workBytes) return true;
  }
  return false;
}
