// The persona card inbox: a directory the developer copies a card bundle into (deploy/persona/README.md), which the
// operator console offers for import. Authority only reads it: one fixed file name, never followed through a link,
// never written, removed or moved. What the file holds is checked and previewed by the console exactly like a bundle
// the owner uploads (console/operator-client.js parseCardBundle / cardSyncPlan) and written through the same card
// operations; here it is only read, hashed and parsed as JSON.
//
// Which bundle was last imported (its sha256) is kept under the metadata key INBOX_KEY (no schema change), so the
// same file is not offered again.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const INBOX_FILE = 'persona-cards.json';
export const INBOX_MAX_BYTES = 1048576;
export const INBOX_KEY = 'personaInbox.imported';

const invalid = reason => ({ state: 'invalid', reason });

/** -> { state: 'none' } | { state: 'invalid', reason } | { state: 'ready', sha256, mtime, size, source }.
 * `reason`: symlink, not_file, too_large, unreadable or invalid_json. */
export function readInbox(dir) {
  const file = path.join(dir, INBOX_FILE);
  let stat;
  try { stat = fs.lstatSync(file); } catch (error) { return error.code === 'ENOENT' ? { state: 'none' } : invalid('unreadable'); }
  if (stat.isSymbolicLink()) return invalid('symlink');
  if (!stat.isFile()) return invalid('not_file');
  if (stat.size > INBOX_MAX_BYTES) return invalid('too_large');
  let fd;
  try {
    // No link is followed and a FIFO swapped in after lstat does not block; the opened file must still be the one
    // lstat saw, and is read to at most one byte past the limit.
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) return invalid('not_file');
    if (opened.size > INBOX_MAX_BYTES) return invalid('too_large');
    const buffer = Buffer.alloc(INBOX_MAX_BYTES + 1);
    let length = 0, read;
    while (length < buffer.length && (read = fs.readSync(fd, buffer, length, buffer.length - length, length)) > 0) length += read;
    if (length > INBOX_MAX_BYTES) return invalid('too_large');
    const bytes = buffer.subarray(0, length);
    let source;
    try { source = new TextDecoder('utf-8', { fatal: true }).decode(bytes); JSON.parse(source); } catch { return invalid('invalid_json'); }
    return { state: 'ready', sha256: createHash('sha256').update(bytes).digest('hex'), mtime: Math.floor(opened.mtimeMs), size: length, source };
  } catch (error) {
    return invalid(error.code === 'ELOOP' ? 'symlink' : 'unreadable');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
