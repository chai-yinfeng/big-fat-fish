// The files a finished task hands over for the person: what its agent left in one folder of the work directory, taken by
// this program and by nothing the agent says. What ran there is not trusted (../../workshop/harvest.js): no link is
// followed, a name may be anything, and what a file is called is not what it is.
import fs from 'node:fs';
import path from 'node:path';
import { bytesOf, decoded } from '../../workshop/harvest.js';
import { fileName } from '../file/notes.js';
import { TASK } from './limits.js';

/** The folder in the work directory; only what lies directly in it is looked at. */
export const DELIVER = 'deliver';
const OOXML = 'application/vnd.openxmlformats-officedocument.';
const isText = data => decoded(data) !== null, isZip = data => data.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 3, 4])), isPdf = data => data.subarray(0, 5).toString('latin1') === '%PDF-';
/** What is taken: extension -> its type and whether the bytes can be that. */
export const TYPES = {
  __proto__: null,
  txt: ['text/plain', isText], md: ['text/markdown', isText], csv: ['text/csv', isText], pdf: ['application/pdf', isPdf],
  docx: [OOXML + 'wordprocessingml.document', isZip], xlsx: [OOXML + 'spreadsheetml.sheet', isZip], pptx: [OOXML + 'presentationml.presentation', isZip],
};
/** Why a file was not taken, as she is told. */
export const NOT_TAKEN = Object.freeze({ link: '是链接', special: '不是普通文件', folder: '是文件夹', big: '超过 8 MB', empty: '是空的', type: '不是能交的类型', content: '内容和类型对不上', too_many: `超过 ${TASK.files} 个` });

/** A name as the person gets it: one line, no path, nothing a file system or a line of text trips over, short (the
 * channel takes 80 characters and 200 bytes), its extension kept. */
export function deliveredName(raw, taken = []) {
  const dot = raw.lastIndexOf('.'), extension = raw.slice(dot).toLowerCase(), clean = fileName(raw.slice(0, dot)).replace(/[\\/:*?"|[\]［］\ufffd]+/g, '_').replace(/\s+/g, ' ').replace(/^[.\s]+|\s+$/g, '');
  let stem = '';
  for (const char of clean === '没有名字的文件' ? '' : [...clean].slice(0, 50)) if (Buffer.byteLength(stem + char) <= 180) stem += char;
  stem ||= '文件';
  let name = stem + extension;
  for (let n = 2; taken.some(other => other.toLowerCase() === name.toLowerCase()); n++) name = `${stem}-${n}${extension}`;
  return name;
}
/** -> `{ files: [{ name, mime, data }], skipped: [{ name, why }], more }`, in name order; hidden names are left out.
 * `more`: how many not taken are not named. Call it when nothing of the task runs any more. */
export function delivered(workDir, limits = TASK) {
  const files = [], skipped = [], dir = path.join(workDir, DELIVER);
  let more = 0;
  const skip = (name, why) => { if (skipped.length < limits.skippedNames) skipped.push({ name: fileName(name).replace(/[[\]［］]+/g, '_'), why }); else more++; };
  let stat; try { stat = fs.lstatSync(dir); } catch { return { files, skipped, more }; }
  if (!stat.isDirectory()) { skip(DELIVER, stat.isSymbolicLink() ? 'link' : 'special'); return { files, skipped, more }; }
  fs.chmodSync(dir, 0o700);
  for (const raw of fs.readdirSync(dir).sort()) {
    if (raw.startsWith('.')) continue;
    const file = path.join(dir, raw), [mime, is] = TYPES[/\.([A-Za-z]+)$/.exec(raw)?.[1].toLowerCase()] ?? [];
    let found; try { found = fs.lstatSync(file); } catch { skip(raw, 'special'); continue; }
    if (found.isDirectory()) { skip(raw, 'folder'); continue; }
    if (found.isSymbolicLink()) { skip(raw, 'link'); continue; }
    if (!mime) { skip(raw, 'type'); continue; }
    if (files.length >= limits.files) { skip(raw, 'too_many'); continue; }
    const { bytes, why } = bytesOf(file, limits.fileBytes);
    if (why ?? (!bytes.length ? 'empty' : is(bytes) ? null : 'content')) { skip(raw, why ?? (bytes.length ? 'content' : 'empty')); continue; }
    files.push({ name: deliveredName(raw, files.map(item => item.name)), mime, data: bytes });
  }
  return { files, skipped, more };
}
export const sizeOf = bytes => bytes < 1024 ** 2 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
