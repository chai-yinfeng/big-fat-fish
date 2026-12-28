import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Authority } from '../../authority/src/engine.js';
import { createAuthorityServer } from '../../authority/src/server.js';
import { createContentControlClient } from '../../authority/src/content-control.js';
import { ArtifactStore } from './artifacts.js';
import { MediaService, WEB_PAGE } from './service.js';
import { createContentServer } from './server.mjs';
import { ContentClient } from './client.js';
import { perceiveFile } from '../channels/perception.js';
import { createFileReader, fileModules, hostSandbox, readerCommand } from '../providers/file/reader.js';
import { FILE, UNREADABLE, fileName } from '../providers/file/notes.js';

// Every file here is made by this test. PDF, docx, xlsx and pptx need the libraries of the private runtime; a checkout
// gets them with `npm ci --ignore-scripts --omit=optional` in deploy/authority/file-reader (ignored by Git). Without
// them those tests are skipped and the rest still run.
const modules = fileURLToPath(new URL('../../deploy/authority/file-reader/node_modules', import.meta.url));
const needs = fs.existsSync(path.join(modules, 'pdfjs-dist')) ? {} : { skip: 'the parsing libraries are not installed (deploy/authority/file-reader)' };
const NONE = '/nonexistent/companion-test/file-reader/node_modules';

function zip(files, { encrypted = false, declared } = {}) {
  const parts = [], directory = []; let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content), packed = zlib.deflateRawSync(data), title = Buffer.from(name), size = declared ?? data.length;
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); common.writeUInt16LE(encrypted ? 1 : 0, 2); common.writeUInt16LE(8, 4); common.writeUInt32LE(zlib.crc32(data), 10); common.writeUInt32LE(packed.length, 14); common.writeUInt32LE(size, 18); common.writeUInt16LE(title.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), common, title, packed]);
    const tail = Buffer.alloc(14); tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.concat([Buffer.from('PK\x01\x02\x14\x00', 'latin1'), common, tail, title]));
    parts.push(local); offset += local.length;
  }
  const central = Buffer.concat(directory), end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1'); end.writeUInt16LE(directory.length, 8); end.writeUInt16LE(directory.length, 10); end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, central, end]);
}
const TYPES = { '[Content_Types].xml': '<Types/>' }, NS = 'xmlns:w="w" xmlns:a="a" xmlns:p="p" xmlns:r="r" xmlns:mc="mc"';
const rels = list => `<Relationships>${list.map(([id, type, target]) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`).join('')}</Relationships>`;
const docxOf = (body, options) => zip({ ...TYPES, 'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?><w:document ${NS}><w:body>${body}</w:body></w:document>` }, options);
const para = text => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
const xlsxOf = (sheet, extra = {}) => zip({ ...TYPES,
  'xl/workbook.xml': `<workbook ${NS}><sheets><sheet name="账单" sheetId="1" r:id="rId1"/><sheet name="草稿" sheetId="2" state="hidden" r:id="rId2"/></sheets></workbook>`,
  'xl/_rels/workbook.xml.rels': rels([['rId1', 'worksheet', 'worksheets/sheet1.xml'], ['rId2', 'worksheet', '/xl/worksheets/sheet2.xml'], ['rId3', 'sharedStrings', 'sharedStrings.xml'], ['rId4', 'styles', 'styles.xml']]),
  'xl/sharedStrings.xml': '<sst><si><t>日期</t></si><si><r><t>项</t></r><r><t>目</t></r><rPh><t>MOCK-PHONETIC</t></rPh></si></sst>',
  'xl/styles.xml': '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy&quot;年&quot;m&quot;月&quot;"/><numFmt numFmtId="165" formatCode="[Red]0.00&quot;day&quot;"/></numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="22"/></cellXfs></styleSheet>',
  'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${sheet}</sheetData></worksheet>`,
  'xl/worksheets/sheet2.xml': '<worksheet><sheetData><row><c t="inlineStr"><is><t>MOCK 隐藏表</t></is></c></row></sheetData></worksheet>', ...extra });
/** A small PDF, one string a page ('' for a page without text). */
function pdfOf(pages, { trailer = '', font = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', show = text => `(${text})` } = {}) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, n) => `${4 + n * 2} 0 R`).join(' ')}] >>`, font];
  for (const [n, text] of pages.entries()) {
    const stream = text ? `BT /F1 12 Tf 20 100 Td ${show(text)} Tj ET` : '0 0 10 10 re f';
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + n * 2} 0 R >>`, `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  let body = '%PDF-1.4\n'; const at = [];
  objects.forEach((object, n) => { at.push(body.length); body += `${n + 1} 0 obj\n${object}\nendobj\n`; });
  const start = body.length;
  return Buffer.from(`${body}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map(n => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailer} >>\nstartxref\n${start}\n%%EOF\n`, 'latin1');
}

const scopeOf = (streamId = 'private', personId = 'person:owner') => ({ entityId: 'entity:mock', streamId, personId, audience: 'private', memoryEpoch: 1 });
function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-file-')); t.after(() => fs.rmSync(root, { recursive: true }));
  const f = { root, now: 1_000_000, logs: [], usage: [], opened: 0, work: path.join(root, 'media/file-work') };
  f.store = new ArtifactStore({ root: path.join(root, 'media'), clock: () => f.now });
  f.reader = createFileReader({ modules, workRoot: f.work, log: line => f.logs.push(line), record: row => { f.usage.push(row); }, ...options, limits: { ...FILE, ...options.limits } });
  f.service = new MediaService({ store: f.store, workRoot: path.join(root, 'work'), speech: {}, readFile: (...args) => { f.opened++; return f.reader.read(...args); } });
  f.ingest = (data, name = 'MOCK.txt', { sourceEventId = 'MOCK-sent', scope = scopeOf() } = {}) => f.service.call(scope, { action: 'ingest', kind: 'file', name, sourceEventId, data: data.toString('base64') });
  f.page = (ref, page, scope = scopeOf()) => f.service.call(scope, { action: 'fileRead', ref, ...(page === undefined ? {} : { page }) });
  f.readText = data => f.reader.read(data);
  return f;
}

test('plain text: UTF-8, a BOM, UTF-16 and GB18030, csv and code; read without any library', async t => {
  const f = fixture(t, { modules: NONE }), gb = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xa3, 0xac, 0x0a, 0xca, 0xc0, 0xbd, 0xe7]);
  for (const [data, text] of [
    [Buffer.from('你好\r\n世界'), '你好\n世界'], [Buffer.from('\ufeff你好'), '你好'], [Buffer.from('\ufeff你好', 'utf16le'), '你好'], [gb, '你好，\n世界'],
    [Buffer.from('名字,数量\n茶,2\n'), '名字,数量\n茶,2'], [Buffer.from('{"a": [1, 2]}'), '{"a": [1, 2]}'], [Buffer.from('if (x) {\n\treturn;\n}'), 'if (x) {\n\treturn;\n}'],
  ]) assert.deepEqual(await f.readText(data), { code: 'ok', format: 'text', text, truncated: false });
  assert.deepEqual(await f.readText(Buffer.from(' \n\t\n')), { code: 'empty' });
  // Not text, whatever it is called.
  for (const data of [Buffer.from([1, 2, 3, 4, 0, 0, 9]), Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13]), Buffer.from('{\\rtf1 MOCK}')]) assert.equal((await f.readText(data)).code, 'unsupported');
  // The other formats say that nothing is installed to read them; the service itself needs none of it.
  for (const data of [pdfOf(['MOCK']), docxOf(para('MOCK'))]) assert.equal((await f.readText(data)).code, 'not_installed');
  assert.deepEqual(fs.readdirSync(f.work), [], 'nothing is left of a file that was read');
});

test('old formats, encrypted files and archives have a code each, by content', async t => {
  const f = fixture(t, { modules: NONE }), ole = name => Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(504), Buffer.from(name, 'utf16le'), Buffer.alloc(64)]);
  for (const [data, code] of [
    [ole('WordDocument'), 'legacy_format'], [ole('Workbook'), 'legacy_format'], [ole('PowerPoint Document'), 'legacy_format'], [ole('EncryptedPackage'), 'encrypted'], [ole('MOCK'), 'unsupported'],
    [zlib.gzipSync('MOCK'), 'archive'], [Buffer.from('Rar!\x1a\x07\x01\x00', 'latin1'), 'archive'], [Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0, 4]), 'archive'],
  ]) assert.deepEqual(await f.readText(data), { code });
});

test('docx: paragraphs, breaks, tables and footnotes; the fallback of a text box is not read twice', needs, async t => {
  const f = fixture(t), cell = text => `<w:tc>${para(text)}</w:tc>`;
  const data = zip({ ...TYPES, 'word/document.xml': `<w:document ${NS}><w:body><w:p><w:pPr><w:tabs><w:tab/></w:tabs></w:pPr><w:r><w:t>第一段 &amp; 甲</w:t><w:tab/><w:t>乙</w:t><w:br/><w:t>丙</w:t></w:r></w:p><w:p><w:r><mc:AlternateContent><mc:Choice>${para('文本框')}</mc:Choice><mc:Fallback>${para('文本框')}</mc:Fallback></mc:AlternateContent><w:delText>MOCK-DELETED</w:delText></w:r></w:p><w:tbl><w:tr>${cell('名字')}${cell('数量')}</w:tr><w:tr>${cell('茶')}${cell('2')}</w:tr></w:tbl></w:body></w:document>`,
    'word/footnotes.xml': `<w:footnotes ${NS}><w:footnote>${para('MOCK 注')}</w:footnote></w:footnotes>` });
  const result = await f.readText(data);
  assert.deepEqual([result.code, result.format, result.truncated], ['ok', 'docx', false]);
  assert.equal(result.text, '第一段 & 甲\t乙\n丙\n文本框\n\n名字 \t数量\n茶 \t2\n\n—— 脚注 ——\nMOCK 注');
});

test('xlsx: sheets by name, shared and inline strings, dates as dates, the place of a cell kept', needs, async t => {
  const f = fixture(t);
  const result = await f.readText(xlsxOf('<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="D1" t="str"><f>MOCK()</f><v>合计</v></c></row><row r="2"><c r="A2" s="1"><v>46381</v></c><c r="B2" s="2"><v>46381</v></c><c r="C2" s="3"><v>0.30000000000000004</v></c><c r="D2" s="4"><v>46381.5</v></c><c r="E2" t="b"><v>1</v></c></row><row r="3"><c r="C3"/></row>'));
  assert.deepEqual([result.code, result.format], ['ok', 'xlsx']);
  assert.equal(result.text, '—— 工作表 1：账单 ——\n日期\t项目\t\t合计\n2026-12-25\t2026-12-25\t0.3\t2026-12-25 12:00\tTRUE\n\n—— 工作表 2：草稿（隐藏） ——\nMOCK 隐藏表');
});

test('pptx: slides in the order of the presentation, with their notes', needs, async t => {
  const f = fixture(t), slide = text => `<p:sld ${NS}><a:p><a:r><a:t>${text}</a:t></a:r><a:br/><a:r><a:t>第二行</a:t></a:r></a:p></p:sld>`;
  const result = await f.readText(zip({ ...TYPES, 'ppt/presentation.xml': `<p:presentation ${NS}><p:sldIdLst><p:sldId id="1" r:id="b"/><p:sldId id="2" r:id="a"/></p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': rels([['a', 'slide', 'slides/slide1.xml'], ['b', 'slide', 'slides/slide2.xml']]), 'ppt/slides/slide1.xml': slide('后'), 'ppt/slides/slide2.xml': slide('先'),
    'ppt/slides/_rels/slide2.xml.rels': rels([['n', 'notesSlide', '../notesSlides/notesSlide1.xml']]), 'ppt/notesSlides/notesSlide1.xml': `<p:notes ${NS}><a:p><a:r><a:t>MOCK 备注</a:t></a:r></a:p><a:p><a:fld type="slidenum"><a:t>1</a:t></a:fld></a:p></p:notes>` }));
  assert.deepEqual([result.code, result.format], ['ok', 'pptx']);
  assert.equal(result.text, '—— 第 1 张幻灯片 ——\n先\n第二行\n（备注）\nMOCK 备注\n\n—— 第 2 张幻灯片 ——\n后\n第二行');
});

test('pdf: text by page, a page without text said so; a scan, a locked and a broken one have a code', needs, async t => {
  const f = fixture(t), result = await f.readText(pdfOf(['MOCK one', '', 'MOCK three']));
  assert.deepEqual([result.code, result.format], ['ok', 'pdf']);
  assert.equal(result.text, '—— 第 1 页 ——\nMOCK one\n—— 第 2 页 ——\n（这一页没有文字，可能是图片）\n\n—— 第 3 页 ——\nMOCK three');
  // Chinese in a font that is not embedded and has no Unicode table of its own: read by the library's character maps.
  const song = '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /GBK-EUC-H /DescendantFonts [<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> /FontDescriptor << /Type /FontDescriptor /FontName /STSong-Light /Flags 4 >> >>] >>';
  assert.equal((await f.readText(pdfOf(['c4e3bac3'], { font: song, show: text => `<${text}>` }))).text, '—— 第 1 页 ——\n你好');
  assert.deepEqual(await f.readText(pdfOf(['', ''])), { code: 'no_text_layer' });
  const key = '<' + '00'.repeat(32) + '>';
  assert.deepEqual(await f.readText(pdfOf(['MOCK'], { trailer: `/ID [${key} ${key}] /Encrypt << /Filter /Standard /V 1 /R 2 /P -4 /O ${key} /U ${key} >>` })), { code: 'encrypted' });
  assert.deepEqual(await f.readText(Buffer.from('%PDF-1.4\nMOCK nothing here')), { code: 'damaged' });
});

test('zip containers that are not what they say, are locked, broken or empty', needs, async t => {
  const f = fixture(t), whole = docxOf(para('MOCK 一段话'));
  for (const [data, code] of [
    [zip({ 'a.txt': 'MOCK' }), 'archive'], [zip({ ...TYPES, 'xl/workbook.bin': 'MOCK' }), 'unsupported'], [zip({ mimetype: 'application/vnd.oasis.opendocument.text' }), 'unsupported'],
    [docxOf(para('MOCK'), { encrypted: true }), 'encrypted'], [whole.subarray(0, whole.length - 40), 'damaged'], [zip({ ...TYPES, 'word/document.xml': '<w:document><w:p>' }), 'damaged'], [docxOf('<w:p/>'), 'empty'],
  ]) assert.deepEqual(await f.readText(data), { code });
  // The name plays no part: a docx called .txt is read as a docx, text called .pdf as text.
  assert.equal((await f.page((await f.ingest(whole, '假的.txt')).id)).format, 'docx');
  assert.equal((await f.page((await f.ingest(Buffer.from('只是文字'), '假的.pdf')).id)).format, 'text');
});

test('bounds: a zip bomb, one that lies about its size, a huge table, memory and time; the service goes on', needs, async t => {
  const f = fixture(t, { limits: { unpackedBytes: 4 * 1024 * 1024 } });
  assert.deepEqual(await f.readText(docxOf(' '.repeat(64 * 1024 * 1024))), { code: 'over_limit' });
  assert.deepEqual(await f.readText(docxOf(' '.repeat(1024 * 1024), { declared: 100 })), { code: 'damaged' });
  // More rows than are kept: the start is, and it says so.
  const rows = Array.from({ length: 20000 }, (_, n) => `<row><c><v>${n}</v></c></row>`).join(''), small = fixture(t, { limits: { textChars: 2000 } });
  const table = await small.readText(xlsxOf(rows));
  assert.deepEqual([table.code, table.truncated, table.text.length <= 2000, table.text.startsWith('—— 工作表 1：账单 ——\n0\n1\n')], ['ok', true, true, true]);
  // Memory: the heap limit, and the watchdog on everything else.
  const shared = `<sst>${'<si><t>MOCK</t></si>'.repeat(1_500_000)}</sst>`;
  assert.deepEqual(await fixture(t, { limits: { heapMiB: 24 } }).readText(xlsxOf('', { 'xl/sharedStrings.xml': shared })), { code: 'over_limit' });
  assert.deepEqual(await fixture(t, { limits: { residentBytes: 1024 * 1024 } }).readText(xlsxOf('', { 'xl/sharedStrings.xml': shared })), { code: 'over_limit' });
  // Time: the child is killed; one that stops by itself before that keeps what it has.
  const slow = fixture(t, { limits: { timeoutMs: 60 } });
  assert.deepEqual(await slow.readText(pdfOf(['MOCK'])), { code: 'timeout' });
  assert.deepEqual(await fixture(t, { limits: { softMs: -1 } }).readText(pdfOf(['MOCK'])), { code: 'timeout' });
  // A request that is given up ends its child and is no answer; the next file is read.
  await assert.rejects(f.reader.read(Buffer.from('MOCK'), { signal: AbortSignal.abort(Object.assign(new Error('gone'), { code: 'MOCK_GONE' })) }), { code: 'MOCK_GONE' });
  assert.equal((await f.readText(Buffer.from('MOCK'))).code, 'ok');
  for (const each of [f, slow]) assert.deepEqual(fs.readdirSync(each.work), []);
});

test('fileRead: pages like a web page, read once; another conversation, an expired or a forgotten file gives nothing', async t => {
  const f = fixture(t, { modules: NONE }), lines = Array.from({ length: 600 }, (_, n) => `MOCK-LINE-${String(n).padStart(3, '0')} ` + 'x'.repeat(44)).join('\n');
  const artifact = await f.ingest(Buffer.from(lines), '记录「一」\n.txt');
  assert.deepEqual([artifact.kind, artifact.name, artifact.derived, artifact.bytes], ['file', '记录 一 .txt', false, lines.length]);
  const first = await f.page(artifact.id), rest = [await f.page(artifact.id, 2), await f.page(artifact.id, 3)];
  assert.deepEqual({ ...first, text: undefined }, { ref: artifact.id, name: '记录 一 .txt', external: true, derived: true, isNewEvidence: false, isVerbatimUserText: false, format: 'text', page: 1, pages: 3, text: undefined, truncated: false });
  assert.equal([first, ...rest].map(page => page.text).join(''), lines);
  assert.ok([first, ...rest].every(page => JSON.stringify(page.text).length - 2 <= WEB_PAGE.chars));
  const beyond = await f.page(artifact.id, 4);
  assert.deepEqual([beyond.page, beyond.pages, beyond.text, beyond.noSuchPage], [4, 3, '', true]);
  assert.equal(f.opened, 1, 'read once, then from the kept text');
  for (const page of [0, -1, 1.5, 1000, '2']) await assert.rejects(f.page(artifact.id, page), { code: 'MEDIA_INPUT_INVALID' });
  // Counted once, in numbers; the log line has neither the name nor the content.
  assert.deepEqual(f.usage.map(row => [row.capability, row.outcome, row.units]), [['file', 'ok', { chars: lines.length }]]);
  assert.equal(f.logs.length, 1); assert.match(f.logs[0], /^file read: ok text bytes=\d+ chars=\d+ ms=\d+ sandbox=(?:none|bwrap)$/);
  // Another conversation reaches neither the file nor its text.
  for (const scope of [scopeOf('other'), scopeOf('private', 'person:other')]) await assert.rejects(f.page(artifact.id, 1, scope), { code: 'MEDIA_FORBIDDEN' });
  // Forgetting the message takes the file and the text read from it.
  const kept = f.store.records().map(meta => [meta.kind, meta.sourceEventId, meta.expiresAt]);
  assert.deepEqual(kept.sort(), [['file', 'MOCK-sent', artifact.expiresAt], ['file-text', 'MOCK-sent', artifact.expiresAt]]);
  assert.deepEqual(f.store.forget({ entityId: 'entity:mock', sourceEvents: [{ streamId: 'private', eventId: 'MOCK-sent' }] }), { mediaPurged: true, removed: 2 });
  await assert.rejects(f.page(artifact.id), { code: 'MEDIA_UNAVAILABLE' });
  // Expired: gone with its text, and its name with it.
  const later = await f.ingest(Buffer.from('MOCK 两天'), 'MOCK-NAME.txt'); await f.page(later.id);
  f.now += f.store.ttlMs;
  await assert.rejects(f.page(later.id), { code: 'MEDIA_UNAVAILABLE' });
  assert.deepEqual(f.store.expire(), { removed: 2 });
  assert.doesNotMatch(JSON.stringify(f.store.records()), /MOCK-NAME/);
});

test('ingest: a file needs its name and stays within the limit; only a file is read as one; an unreadable one is answered, not thrown', async t => {
  const f = fixture(t, { modules: NONE }), scope = scopeOf(), base = { action: 'ingest', kind: 'file', sourceEventId: 'MOCK-sent', data: 'AAAA' };
  await assert.rejects(f.service.call(scope, base), { code: 'MEDIA_INPUT_INVALID' });
  await assert.rejects(f.service.call(scope, { ...base, kind: 'image', name: 'MOCK.png' }), { code: 'MEDIA_INPUT_INVALID' });
  await assert.rejects(f.service.call(scope, { ...base, name: 'MOCK', data: 'A'.repeat(12 * 1024 * 1024) }), { code: 'MEDIA_FILE_TOO_LARGE' });
  await f.ingest(Buffer.alloc(FILE.bytes, 0x61), 'MOCK-largest.txt');
  const image = await f.service.call(scope, { ...base, kind: 'image', data: Buffer.from('GIF89a MOCK').toString('base64') });
  await assert.rejects(f.page(image.id), { code: 'MEDIA_KIND_REQUIRED' });
  const locked = await f.page((await f.ingest(pdfOf(['MOCK']), 'MOCK.pdf')).id);
  assert.deepEqual([locked.unreadable, locked.text, locked.pages, locked.isNewEvidence], ['not_installed', undefined, undefined, false]);
  assert.match(locked.note, /没装.*没有看到它的内容.*不要编造/);
  assert.deepEqual(f.store.list(scope, 'file-text'), [], 'why it failed is not kept: it is tried again once it can be');
  assert.deepEqual(f.usage.map(row => [row.outcome, row.units]), [['failed', undefined]]);
  assert.deepEqual([fileName('a/b\u202e.txt'), fileName(''), fileName('长'.repeat(200) + '.docx')], ['a/b .txt', '没有名字的文件', '长'.repeat(69) + '…' + '长'.repeat(5) + '.docx']);
  assert.ok(Object.values(UNREADABLE).every(line => line.endsWith('。')));
});

test('the child: in bubblewrap without network, only its own runtime read-only; what a killed process left is removed', t => {
  assert.deepEqual([hostSandbox({ platform: 'linux', exists: () => true }), hostSandbox({ platform: 'linux', exists: () => false }), hostSandbox({ platform: 'darwin', exists: () => true })], [{ kind: 'bwrap', bwrap: '/usr/bin/bwrap' }, { kind: 'none' }, { kind: 'none' }]);
  const command = readerCommand({ sandbox: { kind: 'bwrap', bwrap: '/usr/bin/bwrap' }, workDir: '/mock/work', modules: '/mock/modules', limits: FILE, node: '/mock/node', exists: () => true }), args = command.args.join(' ');
  assert.equal(command.command, '/usr/bin/bwrap'); assert.deepEqual(command.env, {});
  assert.ok(args.includes('--unshare-net') && args.includes('--clearenv') && args.includes('--bind /mock/work /work --chdir /work') && args.includes('--ro-bind /mock/node /mock/node') && args.includes('--ro-bind /mock/modules /mock/modules'));
  assert.equal(command.args.filter(arg => arg === '--bind').length, 1);
  assert.doesNotMatch(args, /resolv\.conf/);
  assert.deepEqual(command.args.slice(command.args.indexOf('--') + 1, command.args.indexOf('--') + 3), ['/mock/node', `--max-old-space-size=${FILE.heapMiB}`]);
  // Libraries that are not installed are not bound (bubblewrap would refuse to start).
  assert.ok(!readerCommand({ sandbox: { kind: 'bwrap', bwrap: '/usr/bin/bwrap' }, workDir: '/mock/work', modules: '/mock/modules', limits: FILE, node: '/mock/node', exists: file => file !== '/mock/modules' }).args.join(' ').includes('--ro-bind /mock/modules'));
  assert.equal(fileModules('/mock/speech-node/node_modules/sharp'), '/mock/speech-node/file-reader/node_modules');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-file-left-')); t.after(() => fs.rmSync(root, { recursive: true }));
  fs.mkdirSync(path.join(root, 'file-MOCK')); fs.writeFileSync(path.join(root, 'file-MOCK/input'), 'MOCK');
  createFileReader({ modules: NONE, workRoot: root });
  assert.deepEqual(fs.readdirSync(root), []);
});

test('through Authority, as a channel calls it: a file is filed under its message and its start comes back as a derived line', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-file-flow-'));
  const core = new Authority({ file: path.join(root, 'core.sqlite') });
  const capabilityToken = 'synthetic-capability-credential-for-file', controlToken = 'synthetic-content-control-credential';
  const tokenFile = path.join(root, 'cap.token'), controlFile = path.join(root, 'control.token');
  fs.writeFileSync(tokenFile, capabilityToken, { mode: 0o600 }); fs.writeFileSync(controlFile, controlToken, { mode: 0o600 });
  core.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  core.bindActor({ capabilityId: 'qq', externalActorId: 'owner', personId: 'person:owner' });
  core.bindStream({ capabilityId: 'qq', streamId: 'private', personId: 'person:owner', audience: 'private' });
  core.observe('qq', { streamId: 'private', eventId: 'sent', actorId: 'owner', role: 'user', text: '[文件]', at: 1 });
  const store = new ArtifactStore({ root: path.join(root, 'media') }), reader = createFileReader({ modules: NONE, workRoot: path.join(root, 'file-work'), log: () => {} });
  const controlSocket = path.join(root, 'content.sock'), socketPath = path.join(root, 'core.sock');
  const content = createContentServer({ socketPath: controlSocket, tokenFile: controlFile, service: new MediaService({ store, workRoot: path.join(root, 'work'), speech: {}, readFile: reader.read }), worldStatus: async () => core.worldStatus() });
  const authority = createAuthorityServer({ authority: core, socketPath, credentials: [{ role: 'capability', capabilityId: 'qq', hash: createHash('sha256').update(capabilityToken).digest('hex') }], contentControl: createContentControlClient({ socketPath: controlSocket, tokenFile: controlFile }) });
  t.after(async () => { await content.close(); await authority.close(); core.close(); fs.rmSync(root, { recursive: true }); });
  await content.start(); await authority.start();
  const client = new ContentClient({ socketPath, tokenFile }), call = (action, fields) => client.call({ action, ...fields, streamId: 'private', memoryEpoch: 0 });
  // A full page of Chinese text in the largest file that is taken in.
  const { refs, descriptions } = await perceiveFile(call, 'sent', { data: Buffer.from('字'.repeat(FILE.bytes / 3 | 0)), name: '长文.txt' });
  assert.equal(refs[0].kind, 'file');
  assert.match(descriptions[0], /^文件「长文\.txt」 media:\S+ 的内容（机器从文件里取出的文字，不是对方说的话；共 67 页，文件更长，再往后的没有取出；下面只是开头，要看其余的用 companion_content 的 readfile，按 ref 和 page 读）：\n字{1500}$/);
  const last = await call('fileRead', { ref: refs[0].id, page: 67 });
  assert.equal((await call('fileRead', { ref: refs[0].id, page: 2 })).text.length, 15000);
  assert.deepEqual([last.page, last.pages, last.truncated, last.text.length], [67, 67, true, 10000]);
  assert.deepEqual(store.records().map(meta => meta.sourceEventId), ['sent', 'sent']);
  // A message the conversation may not use as a source: nothing is taken in, and the turn is told so.
  const stranger = await perceiveFile(call, 'MOCK-nobody', { data: Buffer.from('MOCK'), name: 'a.txt' });
  assert.deepEqual([stranger.refs, stranger.descriptions[0].startsWith('文件「a.txt」：这次没能读出这个文件。')], [[], true]);
});
