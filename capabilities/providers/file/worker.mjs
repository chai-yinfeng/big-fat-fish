// Reads one untrusted file and prints its text as JSON. Always a child of its own (./reader.js): in bubblewrap where
// there is one, without network, killed on time. It imports nothing of this product: the parsing libraries come from the
// private runtime (docs/OPERATIONS.md), given by directory. Without them plain text is still read.
//   node worker.mjs <input file> <node_modules directory> <limits as JSON>
//   -> { code: 'ok', format, text, truncated } | { code: <a key of UNREADABLE> }
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

const [input, modules, limitsText] = process.argv.slice(2), limits = JSON.parse(limitsText);
const deadline = Date.now() + limits.softMs, require = createRequire(path.join(modules, 'index.js'));
const refuse = code => Object.assign(new Error(code), { refusal: code });
const STOP = Symbol('enough');
/** A library that is not there: 'not_installed'. One that is there but does not load is a failure. */
const absent = error => ['MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND'].includes(error?.code) ? refuse('not_installed') : error;
const library = name => { try { return require(name); } catch (error) { throw absent(error); } };

/** The text so far. `mark`: a line of ours (which page, which sheet), not counted as text of the file. */
const out = {
  parts: [], size: 0, found: false, truncated: false,
  push(text) {
    if (this.size + text.length > limits.textChars) { this.parts.push(text.slice(0, limits.textChars - this.size)); this.size = limits.textChars; this.stop(); }
    this.parts.push(text); this.size += text.length;
  },
  add(text) { if (!this.found && /\S/.test(text)) this.found = true; this.push(text); },
  mark(text) { this.push(`\n—— ${text} ——\n`); },
  stop() { this.truncated = true; throw STOP; },
  late() { if (Date.now() > deadline) this.stop(); },
};

// ---- What it is, by its content (never by its name). ----
const startsWith = (data, bytes, at = 0) => data.subarray(at, at + bytes.length).equals(Buffer.from(bytes));
const utf16 = text => Buffer.from(text, 'utf16le');
function kindOf(data) {
  if (data.subarray(0, 1024).includes('%PDF-')) return 'pdf';
  if (startsWith(data, [0x50, 0x4b, 3, 4]) || startsWith(data, [0x50, 0x4b, 5, 6])) return 'zip';
  // An OLE container: an encrypted docx/xlsx/pptx, or one of the old formats (by the names of its streams).
  if (startsWith(data, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) throw refuse(data.includes(utf16('EncryptedPackage')) ? 'encrypted' : ['WordDocument', 'Workbook', 'Book', 'PowerPoint Document'].some(name => data.includes(utf16(name))) ? 'legacy_format' : 'unsupported');
  if ([[0x1f, 0x8b], [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], [0x52, 0x61, 0x72, 0x21, 0x1a, 7], [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0], [0x28, 0xb5, 0x2f, 0xfd], [0x42, 0x5a, 0x68]].some(magic => startsWith(data, magic)) || data.subarray(257, 262).toString('latin1') === 'ustar') throw refuse('archive');
  if (startsWith(data, Buffer.from('{\\rtf'))) throw refuse('unsupported');
  return 'text';
}
/** UTF-8 (with or without BOM), UTF-16 with BOM, else GB18030; anything that is not text in one of them is refused. */
function plainText(data) {
  const wide = startsWith(data, [0xff, 0xfe]) ? 'utf-16le' : startsWith(data, [0xfe, 0xff]) ? 'utf-16be' : null;
  let text = null;
  for (const encoding of wide ? [wide] : ['utf-8', 'gb18030']) { try { text = new TextDecoder(encoding, { fatal: true }).decode(data); break; } catch {} }
  if (text === null || text.includes('\0')) throw refuse('unsupported');
  // Control characters (a binary file) or private-use ones (bytes that are not GB18030 at all): not text.
  const odd = text.match(/[\u0001-\u0008\u000e-\u001a\u001c-\u001f\ue000-\uf8ff]/g)?.length ?? 0;
  if (odd > text.length / 200) throw refuse('unsupported');
  return text;
}

// ---- PDF (pdfjs-dist). ----
async function pdf(data) {
  let pdfjs;
  try { pdfjs = await import(pathToFileURL(path.join(modules, 'pdfjs-dist/legacy/build/pdf.mjs')).href); } catch (error) { throw absent(error); }
  const assets = path.join(modules, 'pdfjs-dist');
  let document;
  // The character maps are what Chinese text without its own Unicode table is read by.
  try { document = await pdfjs.getDocument({ data: new Uint8Array(data), cMapUrl: assets + '/cmaps/', cMapPacked: true, standardFontDataUrl: assets + '/standard_fonts/', disableFontFace: true, useSystemFonts: false, verbosity: 0 }).promise; }
  catch (error) { throw refuse(error?.name === 'PasswordException' ? 'encrypted' : 'damaged'); }
  for (let number = 1; number <= document.numPages; number++) {
    out.late();
    let items = null;
    try { const page = await document.getPage(number); items = (await page.getTextContent()).items; page.cleanup(); } catch {}
    out.mark(`第 ${number} 页`);
    if (!items) { out.push('（这一页没能读出来）\n'); continue; }
    if (!items.some(item => /\S/.test(item.str ?? ''))) { out.push('（这一页没有文字，可能是图片）\n'); continue; }
    // Some PDFs map common characters to their look-alike radicals (⼀ for 一): written as the ordinary ones.
    for (const item of items) out.add((item.str ?? '').replace(/[\u2f00-\u2fdf]/g, radical => radical.normalize('NFKC')) + (item.hasEOL ? '\n' : ''));
  }
  if (!out.found) throw refuse('no_text_layer');
}

// ---- docx, xlsx, pptx: a zip (yauzl) of XML parts, streamed through a SAX parser (sax). ----
async function openZip(data) {
  const yauzl = library('yauzl'), entries = new Map();
  let zip;
  try {
    zip = await yauzl.fromBufferPromise(data, { lazyEntries: true });
    if (zip.entryCount > 20000) throw refuse('over_limit');
    for await (const entry of zip.eachEntry()) entries.set(entry.fileName, entry);
  } catch (error) { throw error.refusal ? error : refuse('damaged'); }
  return { zip, entries, left: limits.unpackedBytes };
}
const localName = name => name.slice(name.indexOf(':') + 1);
/** Streams one part: `open(name, attributes)`, `text(text)`, `close(name)`, names without their prefix. No such part: nothing. */
async function walk(office, part, { open = () => {}, text = () => {}, close = () => {} }) {
  const entry = office.entries.get(part);
  if (!entry) return;
  if (entry.isEncrypted()) throw refuse('encrypted');
  const parser = library('sax').parser(true), decoder = new StringDecoder('utf8');
  parser.onerror = () => { throw refuse('damaged'); };
  parser.onopentag = node => open(localName(node.name), node.attributes);
  parser.ontext = parser.oncdata = text;
  parser.onclosetag = name => close(localName(name));
  try {
    for await (const chunk of await office.zip.openReadStreamPromise(entry)) {
      if ((office.left -= chunk.length) < 0) throw refuse('over_limit');
      out.late();
      parser.write(decoder.write(chunk));
    }
    parser.write(decoder.end()).close();
  } catch (error) { throw error === STOP || error?.refusal ? error : refuse('damaged'); }
}
/** The parts a part points at: relationship id -> { type, part }. */
async function relations(office, part) {
  const found = new Map(), base = path.posix.dirname(part);
  await walk(office, `${base}/_rels/${path.posix.basename(part)}.rels`, { open(name, at) {
    if (name === 'Relationship' && at.Target && at.TargetMode !== 'External') found.set(at.Id, { type: localName(String(at.Type).split('/').at(-1)), part: at.Target.startsWith('/') ? at.Target.slice(1) : path.posix.join(base, at.Target) });
  } });
  return found;
}
/** Running text of a Word or PowerPoint part: paragraphs as lines, a table row as a line with its cells apart by tabs. */
async function flow(office, part) {
  let run = 0, words = 0, cells = 0, skipped = 0;
  const skips = (name, at) => name === 'Fallback' || name === 'fld' && String(at?.type).startsWith('slidenum'), fields = [];
  await walk(office, part, {
    open(name, at) {
      if (name === 'fld') { fields.push(skips(name, at)); if (fields.at(-1)) skipped++; } else if (skips(name)) skipped++;
      if (name === 'r') run++; else if (name === 't') words++; else if (name === 'tc') cells++;
      if (skipped) return;
      if (name === 'br' || name === 'cr') out.add(cells ? ' ' : '\n'); else if (name === 'tab' && run) out.add('\t'); else if (name === 'noBreakHyphen') out.add('-');
    },
    text(text) { if (words && !skipped) out.add(text); },
    close(name) {
      if (name === 'fld') { if (fields.pop()) skipped--; } else if (skips(name)) skipped--;
      if (name === 'r') run--; else if (name === 't') words--; else if (name === 'tc') cells--;
      if (skipped) return;
      if (name === 'p') out.add(cells ? ' ' : '\n'); else if (name === 'tc') out.add('\t'); else if (name === 'tr') out.add('\n');
    },
  });
}
async function docx(office) {
  await flow(office, 'word/document.xml');
  if (office.entries.has('word/footnotes.xml')) { out.mark('脚注'); await flow(office, 'word/footnotes.xml'); }
}
async function pptx(office) {
  const root = 'ppt/presentation.xml', related = await relations(office, root), slides = [];
  await walk(office, root, { open(name, at) { if (name === 'sldId') slides.push(related.get(at['r:id'])?.part); } });
  for (const [index, slide] of slides.entries()) {
    out.mark(`第 ${index + 1} 张幻灯片`);
    if (!slide) continue;
    await flow(office, slide);
    const notes = [...(await relations(office, slide)).values()].find(item => item.type === 'notesSlide');
    if (notes) { out.push('（备注）\n'); await flow(office, notes.part); }
  }
}
const DATE_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
/** A number format that shows a date or a time of day (quoted text, escapes and [..] parts aside). */
const dateFormat = code => !/\[(?:h+|m+|s+)\]/i.test(code) && /[ymdhs]/i.test(code.replace(/"[^"]*"|\\.|\[[^\]]*\]|General/gi, ''));
function dated(serial, from1904) {
  const at = new Date(Math.round((serial + (from1904 ? 1462 : 0) - 25569) * 86400) * 1000);
  if (Number.isNaN(at.getTime())) return String(serial);
  const [day, time] = at.toISOString().split('T'), clock = time.slice(0, time.slice(6, 8) === '00' ? 5 : 8);
  return serial < 1 ? clock : Number.isInteger(serial) ? day : `${day} ${clock}`;
}
async function xlsx(office) {
  const root = 'xl/workbook.xml', related = await relations(office, root), sheets = [], strings = [], formats = new Map(), dates = [];
  let from1904 = false, item = null, reading = false, phonetic = 0, styled = false;
  await walk(office, root, { open(name, at) { if (name === 'sheet') sheets.push({ name: at.name, hidden: Boolean(at.state) && at.state !== 'visible', part: related.get(at['r:id'])?.part }); else if (name === 'workbookPr') from1904 = ['1', 'true'].includes(at.date1904); } });
  const partOf = type => [...related.values()].find(entry => entry.type === type)?.part;
  await walk(office, partOf('styles'), {
    open(name, at) { if (name === 'numFmt') formats.set(at.numFmtId, dateFormat(String(at.formatCode))); else if (name === 'cellXfs') styled = true; else if (name === 'xf' && styled) dates.push(formats.get(at.numFmtId) ?? DATE_IDS.has(Number(at.numFmtId))); },
    close(name) { if (name === 'cellXfs') styled = false; },
  });
  await walk(office, partOf('sharedStrings'), {
    open(name) { if (name === 'si') item = ''; else if (name === 't') reading = true; else if (name === 'rPh') phonetic++; },
    text(text) { if (reading && !phonetic) item += text; },
    close(name) { if (name === 'si') strings.push(item); else if (name === 't') reading = false; else if (name === 'rPh') phonetic--; },
  });
  for (const [index, sheet] of sheets.entries()) {
    out.mark(`工作表 ${index + 1}：${sheet.name}${sheet.hidden ? '（隐藏）' : ''}`);
    let row = [], cell = null, value = false;
    await walk(office, sheet.part, {
      open(name, at) { if (name === 'row') row = []; else if (name === 'c') cell = { at: at.r, type: at.t, date: dates[Number(at.s ?? 0)] === true, text: '' }; else if (cell && (name === 'v' || name === 't')) value = true; else if (name === 'rPh') phonetic++; },
      text(text) { if (value && !phonetic) cell.text += text; },
      close(name) {
        if (name === 'v' || name === 't') value = false; else if (name === 'rPh') phonetic--;
        else if (name === 'c' && cell) {
          let text = cell.text;
          if (cell.type === 's') text = strings[Number(text)] ?? ''; else if (cell.type === 'b') text = text === '1' ? 'TRUE' : 'FALSE';
          else if ((cell.type === undefined || cell.type === 'n') && text !== '' && Number.isFinite(Number(text))) text = cell.date ? dated(Number(text), from1904) : String(Number(Number(text).toPrecision(15)));
          // An empty cell keeps its place in the row (a far-away one within reason).
          const column = [...(/^[A-Z]{1,3}/.exec(cell.at ?? '')?.[0] ?? '')].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0);
          if (text !== '') { while (row.length < Math.min(column - 1, 60)) row.push(''); row.push(text.replace(/\s+/g, ' ')); }
          cell = null;
        } else if (name === 'row' && row.length) out.add(row.join('\t') + '\n');
      },
    });
  }
}
async function office(data) {
  const opened = await openZip(data), has = name => opened.entries.has(name);
  const format = has('word/document.xml') ? 'docx' : has('xl/workbook.xml') ? 'xlsx' : has('ppt/presentation.xml') ? 'pptx' : null;
  if (!format) throw refuse(has('[Content_Types].xml') || has('mimetype') ? 'unsupported' : 'archive');
  return { format, read: () => ({ docx, xlsx, pptx })[format](opened) };
}

async function main() {
  const data = fs.readFileSync(input), kind = kindOf(data);
  let format = kind, read = kind === 'pdf' ? () => pdf(data) : () => out.add(plainText(data));
  if (kind === 'zip') ({ format, read } = await office(data));
  try { await read(); } catch (error) { if (error !== STOP) throw error; }
  if (!out.found) throw refuse(out.truncated ? 'timeout' : 'empty');
  return { code: 'ok', format, text: out.parts.join(''), truncated: out.truncated };
}
// What a library prints is not part of the answer.
for (const method of ['log', 'info', 'warn', 'error', 'debug']) console[method] = () => {};
// The heap limit does not count what a library unpacks into buffers, and a busy parser never yields: a thread of its own
// watches the whole process.
const watch = new Worker("const { workerData } = require('node:worker_threads'); setInterval(() => { if (process.memoryUsage.rss() > workerData) { require('node:fs').writeSync(2, 'FILE_MEMORY'); process.kill(process.pid, 'SIGKILL'); } }, 50);", { eval: true, workerData: limits.residentBytes });
await new Promise(resolve => watch.once('online', resolve));
let answer;
try { answer = await main(); } catch (error) { answer = { code: error?.refusal ?? 'failed' }; }
process.stdout.write(JSON.stringify(answer), () => process.exit(0));
