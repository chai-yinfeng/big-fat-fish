import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Workspace, WORKSPACE, segments, loadWorkspaceConfig, validWorkspaceConfig } from './workspace.js';

function fixture(t, options = {}, hooks = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-ws-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'workspace'), outside = path.join(dir, 'outside');
  fs.mkdirSync(outside, { mode: 0o700 });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'MOCK-SECRET');
  const ws = new Workspace({ root, ...options }, { hooks });
  return { dir, root, files: path.join(root, 'files'), outside, ws };
}
const refusal = code => error => error.code === 'WORKSPACE_REFUSED' && error.refusal === code;
const listing = dir => fs.readdirSync(dir).sort();

test('a path is relative plain segments: absolute, dots, hidden and control names, backslashes, NUL, odd characters, too deep or too long are refused', () => {
  assert.deepEqual(segments('笔记/星光 1.md'), ['笔记', '星光 1.md']);
  assert.deepEqual(segments('', { allowRoot: true }), []);
  for (const [value, code] of [['/etc/passwd', 'absolute'], ['a\\b', 'absolute'], ['../x', 'dots'], ['a/../b', 'dots'], ['./a', 'dots'], ['a/.', 'dots'],
    ['.hidden', 'hidden'], ['a/.state.json', 'hidden'], ['.wtmp-0011', 'hidden'], ['a//b', 'name'], ['a/', 'name'], ['-rf', 'name'], ['a b ', 'name'], ['a.', 'name'],
    ['a*b', 'name'], ['a:b', 'name'], ['a\nb', 'name'], ['a\0b', 'path'], ['x'.repeat(65), 'name'], ['a/'.repeat(WORKSPACE.maxDepth) + 'b', 'depth'],
    ['é', 'path'], ['x'.repeat(WORKSPACE.pathChars + 1), 'path'], ['', 'path'], [42, 'path']]) {
    assert.throws(() => segments(value), refusal(code), JSON.stringify(value));
  }
});

test('the operator configuration is its own file: regular, private, absolute root, and a size no larger than 1 GiB', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-wsc-'))); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'workspace.json');
  assert.equal(loadWorkspaceConfig(file), null);
  fs.writeFileSync(file, JSON.stringify({ root: path.join(dir, 'w') }), { mode: 0o600 });
  assert.deepEqual(loadWorkspaceConfig(file), { root: path.join(dir, 'w'), maxBytes: WORKSPACE.maxBytes });
  fs.chmodSync(file, 0o644);
  assert.throws(() => loadWorkspaceConfig(file), { code: 'WORKSPACE_CONFIG' });
  for (const bad of [{ root: 'w' }, { root: '/a/../b' }, { root: '/a', maxBytes: WORKSPACE.maxBytes + 1 }, { root: '/a', maxBytes: 10 }, { root: '/a', extra: 1 }]) assert.throws(() => validWorkspaceConfig(bad), { code: 'WORKSPACE_CONFIG' }, JSON.stringify(bad));
  assert.equal(validWorkspaceConfig({ root: '/a', maxBytes: 2 * 1024 ** 2 }).maxBytes, 2 * 1024 ** 2);
});

test('create, read in parts, append, replace, edit and list: her files only, newest first, with what the workspace holds', t => {
  const { ws, files } = fixture(t);
  assert.equal(ws.write('笔记/星光.md', '第一行\n').chars, 4);
  assert.throws(() => ws.write('笔记/星光.md', 'again'), refusal('exists'));
  assert.throws(() => ws.write('笔记/没有.md', 'x', 'replace'), refusal('not_found'));
  ws.write('笔记/星光.md', '第二行\n', 'append');
  assert.equal(ws.read('笔记/星光.md').text, '第一行\n第二行\n');
  ws.edit('笔记/星光.md', '第二行', '第二行改过');
  assert.equal(fs.readFileSync(path.join(files, '笔记/星光.md'), 'utf8'), '第一行\n第二行改过\n');
  assert.throws(() => ws.edit('笔记/星光.md', '没有这句', 'x'), refusal('no_match'));
  ws.write('重复.md', 'aa aa');
  assert.throws(() => ws.edit('重复.md', 'aa', 'b'), refusal('many_matches'));
  ws.write('笔记/星光.md', 'x'.repeat(WORKSPACE.writeChars), 'replace');
  ws.write('笔记/星光.md', 'y'.repeat(WORKSPACE.writeChars), 'append');
  const first = ws.read('笔记/星光.md');
  assert.equal(first.text.length, WORKSPACE.readChars); assert.equal(first.next, WORKSPACE.readChars); assert.equal(first.chars, 2 * WORKSPACE.writeChars);
  const rest = ws.read('笔记/星光.md', first.next);
  assert.equal(rest.next, undefined); assert.equal(first.text + rest.text, 'x'.repeat(WORKSPACE.writeChars) + 'y'.repeat(WORKSPACE.writeChars));
  assert.throws(() => ws.read('笔记/星光.md', 10 ** 9), refusal('from'));
  assert.throws(() => ws.write('a.md', 'z'.repeat(WORKSPACE.writeChars + 1)), refusal('text_too_long'));
  assert.throws(() => ws.write('a.md', 'x', 'delete'), refusal('mode'));
  assert.throws(() => ws.read('没有.md'), refusal('not_found'));
  assert.throws(() => ws.read('笔记'), refusal('is_dir'));
  assert.throws(() => ws.write('笔记', 'x', 'replace'), refusal('is_dir'));
  assert.throws(() => ws.write('重复.md/下面', 'x'), refusal('not_dir'));
  const root = ws.list();
  assert.deepEqual(root.entries.map(entry => [entry.path, entry.type]).sort(), [['笔记', 'dir'], ['重复.md', 'file']]);
  assert.deepEqual(ws.list('笔记').entries.map(entry => entry.path), ['笔记/星光.md']);
  assert.deepEqual(ws.files().map(entry => entry.path).sort(), ['笔记/星光.md', '重复.md']);
  assert.deepEqual(ws.usage(), { bytes: 2 * WORKSPACE.writeChars + 5, files: 2, dirs: 1, maxBytes: WORKSPACE.maxBytes });
  // Nothing but her files under files/, nothing left behind by a write.
  assert.deepEqual(listing(files), ['笔记', '重复.md']);
});

test('limits: a file over 1 MiB, a full workspace, too many files, too deep: each a refusal, nothing written', t => {
  const { ws, files } = fixture(t, { maxBytes: WORKSPACE.maxFileBytes + 10 });
  // The operator's own large file (not one of hers by name) still counts.
  fs.writeFileSync(path.join(files, '.operator-big'), Buffer.alloc(WORKSPACE.maxFileBytes));
  assert.throws(() => ws.write('a.md', 'x'.repeat(20)), refusal('full'));
  ws.write('a.md', 'x'.repeat(10));
  assert.throws(() => ws.write('a.md', 'y', 'append'), refusal('full'));
  fs.rmSync(path.join(files, '.operator-big'));
  fs.writeFileSync(path.join(files, 'big.md'), Buffer.alloc(WORKSPACE.maxFileBytes, 0x61));
  assert.throws(() => ws.write('big.md', 'y', 'append'), refusal('file_too_big'));
  fs.writeFileSync(path.join(files, 'big.md'), Buffer.alloc(WORKSPACE.maxFileBytes + 1, 0x61));
  assert.throws(() => ws.read('big.md'), refusal('file_too_big'));
  assert.throws(() => ws.write('a/b/c/d/e/f/g.md', 'x'), refusal('depth'));
});

test('too many files and directories are refused', t => {
  const { ws, files } = fixture(t);
  for (let n = 0; n < WORKSPACE.maxFiles; n++) fs.writeFileSync(path.join(files, `f${n}.md`), '');
  assert.throws(() => ws.write('one-more.md', 'x'), refusal('too_many_files'));
  // An existing file may still be rewritten.
  ws.write('f1.md', 'x', 'replace');
  for (let n = 0; n < WORKSPACE.maxFiles; n++) fs.rmSync(path.join(files, `f${n}.md`));
  for (let n = 0; n < WORKSPACE.maxDirs; n++) fs.mkdirSync(path.join(files, `d${n}`));
  assert.throws(() => ws.write('new-dir/a.md', 'x'), refusal('too_many_dirs'));
  ws.write('d1/a.md', 'x');
});

test('symbolic links are never followed: a linked directory, a linked file, a link to her own file; reading, writing and listing through them are refused and nothing outside changes', t => {
  const { ws, files, outside } = fixture(t);
  ws.write('mine.md', 'MINE');
  fs.symlinkSync(outside, path.join(files, 'door'));
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(files, 'secret.txt'));
  fs.symlinkSync(path.join(files, 'mine.md'), path.join(files, 'alias.md'));
  assert.throws(() => ws.read('door/secret.txt'), refusal('link'));
  assert.throws(() => ws.list('door'), refusal('link'));
  assert.throws(() => ws.write('door/new.md', 'x'), refusal('link'));
  assert.throws(() => ws.read('secret.txt'), refusal('link'));
  assert.throws(() => ws.write('secret.txt', 'overwritten', 'replace'), refusal('link'));
  assert.throws(() => ws.write('secret.txt', 'more', 'append'), refusal('link'));
  assert.throws(() => ws.edit('secret.txt', 'MOCK', 'x'), refusal('link'));
  assert.throws(() => ws.read('alias.md'), refusal('link'));
  assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'MOCK-SECRET');
  assert.deepEqual(listing(outside), ['secret.txt']);
  // A list skips links; files() never walks into one.
  assert.deepEqual(ws.list().entries.map(entry => entry.path), ['mine.md']);
  assert.equal(ws.list().skipped, 3);
  assert.deepEqual(ws.files().map(entry => entry.path), ['mine.md']);
  // The root of her files swapped for a link: nothing works.
  fs.renameSync(files, files + '.real'); fs.symlinkSync(outside, files);
  assert.throws(() => ws.list(), { code: 'WORKSPACE_UNAVAILABLE' });
  assert.throws(() => ws.write('x.md', 'x'), { code: 'WORKSPACE_UNAVAILABLE' });
  assert.deepEqual(listing(outside), ['secret.txt']);
});

test('race: a directory checked and then swapped for a link to outside before the file is opened; the write is refused and nothing is left anywhere', t => {
  let swap = null;
  const { ws, files, outside } = fixture(t, {}, { beforeOpen: ({ parent }) => swap?.(parent) });
  ws.write('box/first.md', 'x');
  swap = parent => { fs.renameSync(parent, parent + '-moved'); fs.symlinkSync(outside, parent); };
  assert.throws(() => ws.write('box/second.md', 'ESCAPED'), refusal('link'));
  assert.deepEqual(listing(outside), ['secret.txt']);
  assert.deepEqual(listing(path.join(files, 'box-moved')), ['first.md']);
  // The same between the open and the rename is caught by the check after the open: the hook swaps a new directory.
  fs.rmSync(path.join(files, 'box')); fs.renameSync(path.join(files, 'box-moved'), path.join(files, 'box'));
  swap = null;
  const inside = path.join(files, 'box', 'inner');
  fs.mkdirSync(inside);
  swap = parent => { if (parent === inside) { fs.renameSync(inside, inside + '-moved'); fs.symlinkSync(outside, inside); } };
  assert.throws(() => ws.write('box/inner/third.md', 'ESCAPED', 'create'), refusal('link'));
  assert.deepEqual(listing(outside), ['secret.txt']);
});

test('race: the directory swapped for a link after the open (the hook runs inside the open): the new file is taken back from outside', t => {
  const { ws, files, outside } = fixture(t);
  fs.mkdirSync(path.join(files, 'box'));
  // Swap right after the temporary file is created, by wrapping openSync once.
  const open = fs.openSync;
  t.after(() => { fs.openSync = open; });
  fs.openSync = (file, flags, mode) => {
    const fd = open(file, flags, mode);
    if (String(file).includes('.wtmp-') && String(file).includes(`${path.sep}box${path.sep}`)) {
      fs.openSync = open;
      // Move the real directory away (the open file goes with it) and put a link to outside in its place, then a file of
      // the same name outside: the check after the open must see the link.
      fs.renameSync(path.join(files, 'box'), path.join(files, 'box-moved'));
      fs.symlinkSync(outside, path.join(files, 'box'));
    }
    return fd;
  };
  assert.throws(() => ws.write('box/escape.md', 'ESCAPED'), refusal('link'));
  assert.deepEqual(listing(outside), ['secret.txt']);
  // The new file followed its directory and was taken back there only if it is still the very file (it is not reachable
  // through the link any more, so it stays as a hidden temporary file, counted but never shown).
  assert.ok(listing(path.join(files, 'box-moved')).every(name => name.startsWith('.wtmp-')));
});

test('a FIFO or another special file is refused, never opened for waiting; hidden files are not listed', t => {
  const { ws, files } = fixture(t);
  const made = spawnSync('mkfifo', [path.join(files, 'pipe')]);
  if (made.status !== 0) { t.skip('mkfifo unavailable'); return; }
  assert.throws(() => ws.read('pipe'), refusal('special'));
  assert.throws(() => ws.write('pipe', 'x', 'replace'), refusal('special'));
  fs.writeFileSync(path.join(files, '.hidden'), 'x');
  assert.deepEqual(ws.list(), { entries: [], more: 0, skipped: 2 });
});

test('a file that is not UTF-8 text is refused; outside content is marked for good and read back with the mark', t => {
  const { ws, files } = fixture(t);
  fs.writeFileSync(path.join(files, 'bin'), Buffer.from([0xff, 0xfe, 0x00]));
  assert.throws(() => ws.read('bin'), refusal('not_text'));
  ws.write('web.md', '摘自网页', 'create', { outside: true });
  assert.equal(ws.read('web.md').outside, true);
  ws.write('web.md', '我自己的话', 'replace');
  assert.equal(ws.read('web.md').outside, true);
  assert.equal(ws.isOutside('web.md'), true);
  assert.equal(ws.isOutside('bin'), false);
  // Deleted, the file takes its mark with it: a new file of that name is her own again.
  ws.remove('web.md');
  assert.equal(JSON.parse(fs.readFileSync(path.join(files, '..', 'state.json'), 'utf8')).outside['web.md'], undefined);
  ws.write('web.md', '新写的');
  assert.equal(ws.isOutside('web.md'), false);
});

test('ceiling: a state file over 1 MiB is read as empty and says so', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-ws-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hits = [], root = path.join(dir, 'workspace');
  const ws = new Workspace({ root }, { onCeiling: (name, numbers) => hits.push([name, numbers]) });
  ws.write('a.md', 'MOCK');
  assert.deepEqual(hits, []);
  fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify({ v: 1, outside: { 'a.md': true }, pad: 'x'.repeat(1024 ** 2) }));
  assert.equal(ws.isOutside('a.md'), false);
  assert.equal(hits[0][0], 'workspace.state');
  assert.equal(hits[0][1].max, 1024 ** 2);
});

test('clear: every file and folder of hers goes, links removed as links and never followed, the root stays, outside marks reset; usable again after', t => {
  const { ws, files, outside, root } = fixture(t);
  ws.write('笔记/星光/一.md', 'MOCK 一', 'create', { outside: true });
  ws.write('笔记/二.md', 'MOCK 二');
  ws.write('三.md', 'MOCK 三');
  fs.writeFileSync(path.join(files, '.hidden'), 'x');
  fs.symlinkSync(outside, path.join(files, 'door'));
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(files, '笔记', 'secret.txt'));
  assert.deepEqual(ws.clear(), { files: 6, dirs: 2 });
  assert.deepEqual(listing(files), []);
  assert.deepEqual(listing(outside), ['secret.txt']);
  assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'MOCK-SECRET');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8')), { v: 1, outside: {} });
  // Cleared again: nothing to remove. A new file of an old name is not outside content.
  assert.deepEqual(ws.clear(), { files: 0, dirs: 0 });
  ws.write('笔记/星光/一.md', 'MOCK 新');
  assert.equal(ws.isOutside('笔记/星光/一.md'), false);
  // The root of her files swapped for a link: refused, nothing outside touched.
  fs.renameSync(files, files + '.real'); fs.symlinkSync(outside, files);
  assert.throws(() => ws.clear(), { code: 'WORKSPACE_UNAVAILABLE' });
  assert.deepEqual(listing(outside), ['secret.txt']);
});
