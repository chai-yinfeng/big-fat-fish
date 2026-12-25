// What reading a file may take, and what is said when one cannot be read. Shared by the content service (the model's
// `readfile`) and the channels (capabilities/channels/perception.js `perceiveFile`). No behaviour, no dependency.
export const FILE = Object.freeze({
  /** The largest file taken in: the media store's own limit (as base64 it stays under the 12 MiB of `ingest`). */
  bytes: 8 * 1024 * 1024,
  /** Characters of text kept of one file; the rest is left out and the answer says `truncated`. */
  textChars: 1_000_000,
  /** What a zip (docx, xlsx, pptx) may unpack to, all parts read together. */
  unpackedBytes: 256 * 1024 * 1024,
  /** A PDF or a table still going after `softMs` stops with what it has (`truncated`); at `timeoutMs` the child is killed. */
  softMs: 20000, timeoutMs: 30000,
  /** The child's JavaScript heap, and its whole resident memory (its own watchdog kills it beyond that). */
  heapMiB: 512, residentBytes: 900 * 1024 * 1024,
  /** The start of a file a channel puts before her with the message. */
  excerptChars: 1500, nameChars: 80,
});
export const FILE_FORMATS = Object.freeze(['text', 'pdf', 'docx', 'xlsx', 'pptx']);
/** Why a file could not be read, by code. She is told the line, so she can say it truthfully. */
export const UNREADABLE = Object.freeze({
  legacy_format: '这是旧版 Office 格式（doc、xls、ppt），读不了；另存为 docx、xlsx、pptx 或 PDF 再发就能读。',
  encrypted: '这个文件有密码保护，打不开。',
  archive: '这是压缩包，读不了里面的东西。',
  no_text_layer: '这个 PDF 没有文字层（多半是扫描件或图片），读不出文字。',
  empty: '这个文件里没有文字（可能是空的，或者全是图片）。',
  unsupported: '这不是能读的文件类型。',
  damaged: '这个文件坏了或不完整，打不开。',
  too_large: '这个文件太大（超过 8 MB），没有收下。',
  over_limit: '这个文件展开后太大，没有读完就停了。',
  timeout: '读这个文件花的时间太长，没有读完就停了。',
  not_installed: '这里还没装读 PDF、Word、Excel、PowerPoint 的组件，读不了。',
  failed: '这次没能读出这个文件。',
});
/** The line for a code: why, and that she has not seen the content. */
export const unreadableNote = code => `${UNREADABLE[code] ?? UNREADABLE.failed}你没有看到它的内容，照实说，不要编造。`;
/** A file's own name as it may stand in a line: one line, none of the brackets it is shown in, bounded. */
export function fileName(value) {
  const name = typeof value === 'string' ? value.toWellFormed().replace(/[\p{Cc}\p{Cf}\u2028\u2029「」<>＜＞]+/gu, ' ').trim() : '';
  const chars = [...name];
  // The end is kept: it carries the extension.
  return chars.length > FILE.nameChars ? chars.slice(0, FILE.nameChars - 11).join('') + '…' + chars.slice(-10).join('') : name || '没有名字的文件';
}
