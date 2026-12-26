// Her own workspace (notes/plans/step5 workspace, first version): one directory of hers on the data root, outside
// Authority's data, where in a work turn (agent.js, Authority's `work`) she may list, read, create, edit and delete text files
// and nothing else: no command runs, no code is executed, nothing leaves it. The executor does every file operation
// itself, in this process, and only through this module.
// Layout under the configured root: `files/` is hers (every path she gives is relative to it), `state.json` is this
// module's own record of which files took in outside content (a web page). Neither name is reachable from a path of
// hers: a path names something under `files/` only, and no part of it may begin with a dot.
// A path is checked as given (relative, plain segments, a bounded character set and length, no `.`/`..`, no hidden
// name, bounded depth) and then against the disk: every existing part is a real directory (a symbolic link is never
// followed, wherever it is), the last part is a regular file (or, for a list, a directory) and never a device, FIFO or
// socket, and the real path of what was opened is the one asked for, under the real root. A write goes to a new file
// beside its target (created exclusively, never through a link) and is renamed over it; the real path of the parent is
// checked after the file is opened and again after the rename, so a directory swapped for a link meanwhile is caught
// and what was written through it is taken back. Every refusal is a code the tool tells her; nothing here throws past
// the tool for a refused path.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/** The bounds. `maxBytes` is the most the whole workspace may hold (the operator may set less, never more); a file,
 * the number of files and directories, a path's depth and length, one name, what one call writes and what one read
 * returns are bounded too. A write or read is sized for the executor's window of one run (agent.js). */
export const WORKSPACE = Object.freeze({
  maxBytes: 1024 ** 3, maxFileBytes: 1024 ** 2, maxFiles: 2000, maxDirs: 200, maxDepth: 6,
  nameChars: 64, nameBytes: 255, pathChars: 240, writeChars: 3000, readChars: 3000, listEntries: 200,
});
const FILES = 'files', STATE = 'state.json', TEMP = '.wtmp-';
const fail = code => Object.assign(new Error(code), { code });
/** A refusal she is told about: `code` is one of REFUSALS' keys. */
export const refused = code => Object.assign(new Error('WORKSPACE_REFUSED'), { code: 'WORKSPACE_REFUSED', refusal: code });
// A name: letters (any script), digits, and a few separators inside; it begins with a letter or digit (so never with a
// dot or a dash) and does not end with a space or a dot.
const NAME = /^[\p{L}\p{N}](?:[\p{L}\p{N}_\-. ()（）·]*[\p{L}\p{N}_\-()（）·])?$/u;

/** A path of hers as segments, or a refusal: relative, '/'-separated, NFC, each segment a NAME, within the bounds.
 * `''` (or nothing) is the workspace itself, for a list. */
export function segments(value, { allowRoot = false } = {}) {
  if (value === undefined || value === '') { if (allowRoot) return []; throw refused('path'); }
  if (typeof value !== 'string' || [...value].length > WORKSPACE.pathChars || value.includes('\0') || value !== value.normalize('NFC')) throw refused('path');
  if (value.startsWith('/') || value.includes('\\')) throw refused('absolute');
  const parts = value.split('/');
  if (parts.some(part => part === '..' || part === '.')) throw refused('dots');
  if (parts.some(part => part.startsWith('.'))) throw refused('hidden');
  if (parts.length > WORKSPACE.maxDepth) throw refused('depth');
  if (parts.some(part => !part || [...part].length > WORKSPACE.nameChars || Buffer.byteLength(part) > WORKSPACE.nameBytes || !NAME.test(part))) throw refused('name');
  return parts;
}

/** The workspace's operator configuration (operator/workspace.json beside the executor's own file): `{ root, maxBytes? }`.
 * A file of its own, so a release before this one never reads it. Regular, not a link, the executor's own, not readable
 * by others. Null when there is none (the work turn then has no workspace). */
export function loadWorkspaceConfig(file) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
  catch (error) { if (error.code === 'ENOENT') return null; throw fail('WORKSPACE_CONFIG'); }
  let config;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096 || stat.mode & 0o077 || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) throw fail('WORKSPACE_CONFIG');
    config = JSON.parse(fs.readFileSync(fd, 'utf8'));
  } catch (error) { throw error.code === 'WORKSPACE_CONFIG' ? error : fail('WORKSPACE_CONFIG'); } finally { fs.closeSync(fd); }
  return validWorkspaceConfig(config);
}
export function validWorkspaceConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config) || Object.keys(config).some(key => !['root', 'maxBytes'].includes(key))) throw fail('WORKSPACE_CONFIG');
  if (typeof config.root !== 'string' || !path.isAbsolute(config.root) || config.root.includes('\0') || path.resolve(config.root) !== config.root) throw fail('WORKSPACE_CONFIG');
  if (config.maxBytes !== undefined && !(Number.isSafeInteger(config.maxBytes) && config.maxBytes >= WORKSPACE.maxFileBytes && config.maxBytes <= WORKSPACE.maxBytes)) throw fail('WORKSPACE_CONFIG');
  return { root: config.root, maxBytes: config.maxBytes ?? WORKSPACE.maxBytes };
}

const directory = stat => stat.isDirectory() && !stat.isSymbolicLink();
/** Her workspace on disk. `hooks.beforeOpen` (tests only) runs between the checks of a write and the opening of its file.
 * `onCeiling(name, numbers)`: a fixed ceiling was reached (authority/src/ceilings.js). */
export class Workspace {
  #root; #files; #maxBytes; #hooks; #onCeiling;
  constructor({ root, maxBytes = WORKSPACE.maxBytes }, { hooks = {}, onCeiling = () => {} } = {}) {
    ({ root, maxBytes } = validWorkspaceConfig({ root, maxBytes }));
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(root);
    if (!directory(stat) || stat.mode & 0o077 || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) throw fail('WORKSPACE_UNSAFE');
    this.#root = fs.realpathSync(root);
    const files = path.join(this.#root, FILES);
    try { fs.mkdirSync(files, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw fail('WORKSPACE_UNSAFE'); }
    this.#files = files; this.#maxBytes = maxBytes; this.#hooks = hooks; this.#onCeiling = onCeiling;
    this.#checkRoot();
  }
  get maxBytes() { return this.#maxBytes; }
  /** The root of her files must still be a real directory of its own name. */
  #checkRoot() {
    let stat;
    try { stat = fs.lstatSync(this.#files); } catch { throw fail('WORKSPACE_UNAVAILABLE'); }
    if (!directory(stat) || fs.realpathSync(this.#files) !== this.#files) throw fail('WORKSPACE_UNAVAILABLE');
  }
  /** The real path of `parts` must be exactly its lexical path under the root (no link anywhere on the way). */
  #exact(parts) {
    const expected = path.join(this.#files, ...parts);
    let real;
    try { real = fs.realpathSync(expected); } catch { throw refused('changed'); }
    if (real !== expected) throw refused('link');
    return expected;
  }
  /** Walks `parts` (the directories leading to a target) on disk: each existing one must be a real directory. With
   * `create`, missing ones are made one at a time and checked again. -> the parent's path. */
  #walk(parts, { create = false } = {}) {
    let current = this.#files;
    for (const part of parts) {
      const next = path.join(current, part);
      let stat;
      try { stat = fs.lstatSync(next); }
      catch (error) {
        if (error.code !== 'ENOENT') throw refused('changed');
        if (!create) throw refused('not_found');
        try { fs.mkdirSync(next, { mode: 0o700 }); } catch (made) { if (made.code !== 'EEXIST') throw refused('changed'); }
        stat = fs.lstatSync(next);
      }
      if (stat.isSymbolicLink()) throw refused('link');
      if (!stat.isDirectory()) throw refused(stat.isFile() ? 'not_dir' : 'special');
      current = next;
    }
    return current;
  }
  /** What the workspace holds now: bytes and number of regular files (hidden ones, a write in progress, count too) and
   * directories. Links and anything else are not followed or counted. */
  usage() {
    this.#checkRoot();
    let bytes = 0, files = 0, dirs = 0;
    const pending = [this.#files];
    while (pending.length) {
      const dir = pending.pop();
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { dirs++; if (dirs <= WORKSPACE.maxDirs * 2) pending.push(full); }
        else if (entry.isFile()) { files++; try { bytes += fs.lstatSync(full).size; } catch {} }
      }
    }
    return { bytes, files, dirs, maxBytes: this.#maxBytes };
  }
  /** `{ path?: '' }` -> the entries of one directory (files with size and time, directories), newest first, at most
   * `listEntries`; hidden names, links and anything that is not a file or directory are counted as `skipped` only. */
  list(value) {
    const parts = segments(value, { allowRoot: true });
    this.#checkRoot();
    const dir = parts.length ? path.join(this.#walk(parts.slice(0, -1)), parts.at(-1)) : this.#files;
    if (parts.length) {
      let stat;
      try { stat = fs.lstatSync(dir); } catch { throw refused('not_found'); }
      if (stat.isSymbolicLink()) throw refused('link');
      if (!stat.isDirectory()) throw refused(stat.isFile() ? 'not_dir' : 'special');
    }
    this.#exact(parts);
    const outside = this.#state().outside, entries = [];
    let skipped = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = [...parts, entry.name].join('/');
      if (entry.name.startsWith('.') || !NAME.test(entry.name) || !(entry.isFile() || entry.isDirectory())) { skipped++; continue; }
      let stat; try { stat = fs.lstatSync(path.join(dir, entry.name)); } catch { skipped++; continue; }
      entries.push(entry.isDirectory() ? { path: rel, type: 'dir', at: Math.round(stat.mtimeMs) } : { path: rel, type: 'file', bytes: stat.size, at: Math.round(stat.mtimeMs), ...(outside[rel] ? { outside: true } : {}) });
    }
    entries.sort((a, b) => b.at - a.at || (a.path < b.path ? -1 : 1));
    return { entries: entries.slice(0, WORKSPACE.listEntries), more: Math.max(0, entries.length - WORKSPACE.listEntries), skipped };
  }
  /** Every file of hers (path, bytes, time, outside), newest first, at most `limit`: what the operator's page shows. */
  files(limit = WORKSPACE.listEntries) {
    this.#checkRoot();
    const outside = this.#state().outside, found = [], pending = [[this.#files, []]];
    while (pending.length && found.length < WORKSPACE.maxFiles) {
      const [dir, parts] = pending.pop();
      let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (entry.name.startsWith('.') || !NAME.test(entry.name)) continue;
        if (entry.isDirectory() && parts.length + 1 < WORKSPACE.maxDepth) pending.push([path.join(dir, entry.name), [...parts, entry.name]]);
        else if (entry.isFile()) {
          let stat; try { stat = fs.lstatSync(path.join(dir, entry.name)); } catch { continue; }
          const rel = [...parts, entry.name].join('/');
          found.push({ path: rel, bytes: stat.size, at: Math.round(stat.mtimeMs), ...(outside[rel] ? { outside: true } : {}) });
        }
      }
    }
    return found.sort((a, b) => b.at - a.at || (a.path < b.path ? -1 : 1)).slice(0, limit);
  }
  /** The whole text of one file (UTF-8), checked: a regular file, not through a link, its real path the one asked for. */
  #readWhole(parts) {
    const parent = this.#walk(parts.slice(0, -1)), file = path.join(parent, parts.at(-1));
    let fd;
    // O_NONBLOCK: a FIFO is opened without waiting for a writer, and refused below.
    try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (fs.constants.O_NONBLOCK ?? 0)); }
    catch (error) { throw refused(error.code === 'ENOENT' ? 'not_found' : error.code === 'ELOOP' || error.code === 'EMLINK' ? 'link' : error.code === 'EISDIR' ? 'is_dir' : 'changed'); }
    try {
      const stat = fs.fstatSync(fd);
      if (stat.isDirectory()) throw refused('is_dir');
      if (!stat.isFile()) throw refused('special');
      if (stat.size > WORKSPACE.maxFileBytes) throw refused('file_too_big');
      const real = this.#exact(parts), now = fs.lstatSync(real);
      if (now.ino !== stat.ino || now.dev !== stat.dev) throw refused('changed');
      const buffer = Buffer.alloc(stat.size);
      let read = 0;
      while (read < buffer.length) { const n = fs.readSync(fd, buffer, read, buffer.length - read, read); if (!n) break; read += n; }
      try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, read)); } catch { throw refused('not_text'); }
    } finally { fs.closeSync(fd); }
  }
  /** `{ path, from? }` -> up to `readChars` characters of a file from character `from` (default 0), with the file's
   * length and where the next part starts (`next`, absent at the end). `outside`: the file took in outside content. */
  read(value, from = 0) {
    const parts = segments(value);
    if (!Number.isSafeInteger(from) || from < 0) throw refused('from');
    this.#checkRoot();
    const chars = [...this.#readWhole(parts)];
    if (from > chars.length) throw refused('from');
    const text = chars.slice(from, from + WORKSPACE.readChars).join(''), next = from + WORKSPACE.readChars < chars.length ? from + WORKSPACE.readChars : undefined;
    return { path: parts.join('/'), chars: chars.length, from, text, ...(next !== undefined ? { next } : {}), ...(this.#state().outside[parts.join('/')] ? { outside: true } : {}) };
  }
  /** `{ path, text, mode }`: `create` a new file (refused if one is there), `replace` a file's whole text, or `append`
   * to it (a missing file is created). `outside` marks the file as holding outside content, for good. -> what it holds now. */
  write(value, text, mode = 'create', { outside = false } = {}) {
    const parts = segments(value);
    if (!['create', 'replace', 'append'].includes(mode)) throw refused('mode');
    if (typeof text !== 'string' || text.includes('\0')) throw refused('text');
    if ([...text].length > WORKSPACE.writeChars) throw refused('text_too_long');
    this.#checkRoot();
    // Is there a file now? (A missing parent directory means no.)
    let old = null;
    try { old = this.#readWhole(parts); } catch (error) { if (error.refusal !== 'not_found') throw error; }
    if (mode === 'create' && old !== null) throw refused('exists');
    if (mode === 'replace' && old === null) throw refused('not_found');
    return this.#put(parts, mode === 'append' && old !== null ? old + text : text, old, { outside });
  }
  /** Is there anything at this path (a file, a folder, or something that is neither)? */
  has(value) {
    const parts = segments(value);
    this.#checkRoot();
    try { fs.lstatSync(path.join(this.#walk(parts.slice(0, -1)), parts.at(-1))); return true; }
    catch (error) { if (error.code === 'ENOENT' || error.refusal === 'not_found') return false; throw error; }
  }
  /** The whole text of one file, for handing it to the workshop (workshop.js); `read` is what she reads by. */
  whole(value) { const parts = segments(value); this.#checkRoot(); return this.#readWhole(parts); }
  /** One file the workshop made: a new file only, with every check and limit of a write but the length of one call, and
   * marked as holding outside content. */
  takeIn(value, text) {
    const parts = segments(value);
    if (typeof text !== 'string' || text.includes('\0')) throw refused('text');
    if (this.has(value)) throw refused('exists');
    return this.#put(parts, text, null, { outside: true });
  }
  /** `{ path, old, new }`: the one place `old` occurs in the file becomes `new` (refused when it occurs no time or more than once). */
  edit(value, before, after, { outside = false } = {}) {
    const parts = segments(value);
    if (typeof before !== 'string' || !before || typeof after !== 'string' || before.includes('\0') || after.includes('\0')) throw refused('text');
    if ([...before].length + [...after].length > WORKSPACE.writeChars) throw refused('text_too_long');
    this.#checkRoot();
    const old = this.#readWhole(parts), at = old.indexOf(before);
    if (at < 0) throw refused('no_match');
    if (old.indexOf(before, at + 1) >= 0) throw refused('many_matches');
    return this.#put(parts, old.slice(0, at) + after + old.slice(at + before.length), old, { outside });
  }
  /** Writes `text` as the whole file `parts`: the limits, then a new file beside it renamed over it, checked before and after. */
  #put(parts, text, old, { outside }) {
    const bytes = Buffer.byteLength(text);
    if (bytes > WORKSPACE.maxFileBytes) throw refused('file_too_big');
    const usage = this.usage();
    if (old === null && usage.files >= WORKSPACE.maxFiles) throw refused('too_many_files');
    const missing = this.#missingDirs(parts.slice(0, -1));
    if (missing && usage.dirs + missing > WORKSPACE.maxDirs) throw refused('too_many_dirs');
    if (usage.bytes - (old === null ? 0 : Buffer.byteLength(old)) + bytes > this.#maxBytes) throw refused('full');
    const parent = this.#walk(parts.slice(0, -1), { create: true }), expectedParent = this.#exact(parts.slice(0, -1));
    if (parent !== expectedParent) throw refused('link');
    const target = path.join(parent, parts.at(-1));
    this.#hooks.beforeOpen?.({ parent, target });
    const temp = path.join(parent, TEMP + randomBytes(8).toString('hex'));
    let fd;
    try { fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600); }
    catch { throw refused('changed'); }
    const created = fs.fstatSync(fd);
    /** Takes back the new file wherever it ended up, only when it is still the very file this write created. */
    const takeBack = file => { try { const now = fs.lstatSync(file); if (now.ino === created.ino && now.dev === created.dev) fs.unlinkSync(file); } catch {} };
    try {
      // After the open: the directory it went into must still be the one asked for (a link swapped in meanwhile would
      // have put the new file elsewhere).
      try { if (fs.realpathSync(parent) !== expectedParent) throw refused('link'); } catch (error) { throw error.refusal ? error : refused('changed'); }
      fs.writeSync(fd, text);
      fs.fsyncSync(fd);
    } catch (error) { fs.closeSync(fd); takeBack(temp); throw error.refusal ? error : refused('changed'); }
    fs.closeSync(fd);
    try {
      if (fs.realpathSync(parent) !== expectedParent) throw refused('link');
      let there = null;
      try { there = fs.lstatSync(target); } catch (error) { if (error.code !== 'ENOENT') throw refused('changed'); }
      if (there && (there.isSymbolicLink() || !there.isFile())) throw refused(there.isSymbolicLink() ? 'link' : there.isDirectory() ? 'is_dir' : 'special');
      fs.renameSync(temp, target);
    } catch (error) { takeBack(temp); throw error.refusal ? error : refused('changed'); }
    // After the rename: the file must be where it was asked to be, and be the one written.
    let placed;
    try { placed = this.#exact(parts); } catch (error) { takeBack(temp); takeBack(target); throw error; }
    const now = fs.lstatSync(placed);
    if (now.ino !== created.ino || now.dev !== created.dev) { takeBack(target); throw refused('changed'); }
    const rel = parts.join('/');
    if (outside) this.#markOutside(rel);
    return { path: rel, chars: [...text].length, bytes, ...(outside || this.#state().outside[rel] ? { outside: true } : {}), usage: { bytes: usage.bytes - (old === null ? 0 : Buffer.byteLength(old)) + bytes, maxBytes: this.#maxBytes } };
  }
  /** `{ path }`: deletes one regular file (never a directory, nothing recursive, never through a link): the same path
   * checks as a read, and the real path of its directory checked again just before it goes. -> what the workspace
   * holds now. A file marked as holding outside content loses its mark with it. */
  remove(value) {
    const parts = segments(value);
    this.#checkRoot();
    const parent = this.#walk(parts.slice(0, -1)), file = path.join(parent, parts.at(-1));
    let stat;
    try { stat = fs.lstatSync(file); } catch (error) { throw refused(error.code === 'ENOENT' ? 'not_found' : 'changed'); }
    if (stat.isSymbolicLink()) throw refused('link');
    if (stat.isDirectory()) throw refused('is_dir');
    if (!stat.isFile()) throw refused('special');
    if (this.#exact(parts.slice(0, -1)) !== parent) throw refused('link');
    try { fs.unlinkSync(file); } catch (error) { throw refused(error.code === 'ENOENT' ? 'not_found' : 'changed'); }
    this.#unmarkOutside(parts.join('/'));
    const usage = this.usage();
    return { path: parts.join('/'), deleted: true, usage: { bytes: usage.bytes, maxBytes: this.#maxBytes } };
  }
  /** The operator's clear (Authority `workspaceClear`, run by the executor before the run that carries it): everything
   * under her files' root goes, the root itself stays; a link is removed as a link and never followed; the record of
   * outside content starts empty. -> `{ files, dirs }` removed (`files`: everything that is not a directory). A failure
   * part way throws WORKSPACE_CLEAR_FAILED with what was removed until then. */
  clear() {
    this.#checkRoot();
    let files = 0, dirs = 0;
    const empty = dir => {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name), stat = fs.lstatSync(full);
        if (stat.isDirectory()) { empty(full); fs.rmdirSync(full); dirs++; }
        else { fs.unlinkSync(full); files++; }
      }
    };
    try { empty(this.#files); this.#saveOutside({}); }
    catch { throw Object.assign(fail('WORKSPACE_CLEAR_FAILED'), { files, dirs }); }
    return { files, dirs };
  }
  /** How many of the directories leading to a target are not there yet. */
  #missingDirs(parts) {
    let current = this.#files;
    for (const [index, part] of parts.entries()) {
      current = path.join(current, part);
      if (!fs.existsSync(current)) return parts.length - index;
    }
    return 0;
  }
  /** Is this file marked as holding outside content? */
  isOutside(value) { try { return this.#state().outside[segments(value).join('/')] === true; } catch { return false; } }
  #state() {
    const file = path.join(this.#root, STATE);
    try {
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const stat = fs.fstatSync(fd);
        // Over 1 MiB it is read as empty (no file marked as outside content): the ceiling record says so.
        if (stat.isFile() && stat.size > 1024 ** 2) try { this.#onCeiling('workspace.state', { bytes: stat.size, max: 1024 ** 2 }); } catch {}
        if (!stat.isFile() || stat.size > 1024 ** 2) return { v: 1, outside: {} };
        const value = JSON.parse(fs.readFileSync(fd, 'utf8')); return value?.v === 1 && value.outside && typeof value.outside === 'object' ? value : { v: 1, outside: {} };
      }
      finally { fs.closeSync(fd); }
    } catch { return { v: 1, outside: {} }; }
  }
  #markOutside(rel) {
    const state = this.#state();
    if (state.outside[rel]) return;
    state.outside[rel] = true;
    this.#saveOutside(state.outside);
  }
  #unmarkOutside(rel) {
    const state = this.#state();
    if (!state.outside[rel]) return;
    delete state.outside[rel];
    this.#saveOutside(state.outside);
  }
  #saveOutside(outside) {
    // Only paths that are still files are kept, so the record stays bounded by the files themselves.
    const kept = Object.fromEntries(Object.keys(outside).filter(key => { try { return fs.lstatSync(path.join(this.#files, ...key.split('/'))).isFile(); } catch { return false; } }).slice(-WORKSPACE.maxFiles).map(key => [key, true]));
    const file = path.join(this.#root, STATE), temp = path.join(this.#root, TEMP + randomBytes(8).toString('hex'));
    const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try { fs.writeSync(fd, JSON.stringify({ v: 1, outside: kept })); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  }
}
