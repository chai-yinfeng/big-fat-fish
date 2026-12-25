import { DECLINE_MARK } from './executor.js';

/** What may stand between the pieces of a note delimiter (whitespace, a line break, zero-width characters). Shared with
 * agent.js `neutralizeNoteMarkers`, so a delimiter is recognized the same way in what comes in and in what goes out. */
export const GAP = '[\\s\\u200b-\\u200f\\u2060\\ufeff]*';
// A note delimiter in her reply: its angle brackets half- or full-width, or already neutralized (‹ ›, as replayed
// history shows them), or missing; any two of its characters may be split by GAP.
const spread = word => [...word].join(GAP);
const MARKER = new RegExp(`(?:[<＜‹]+${GAP})?${spread('记忆中枢附注')}${GAP}(${spread('开始')}|${spread('结束')})(?:${GAP}[>＞›]+)?`, 'gu');
// A paragraph that starts like an event block ("[后台事件 · …]", either bracket): up to the next blank line or the end.
const EVENT = new RegExp(`(^|\\n)[ \\t\\u3000]*[\\[［]${GAP}后台事件[^]*?(?=\\n[ \\t\\u3000]*\\n|$)`, 'gu');
// Nothing but bracketed asides: （…） or (…), one or more.
const ASIDES = /^(?:\s*[（(][^（）()]*[）)])+\s*$/u;

// A bracketed aside in her words: （笑） or (歪头), one to ASIDE_MAX_CHARS characters inside, none of them a digit or an
// ASCII letter (so no URL, no "(3点)", no "(Yorushika)"). Code, URLs and square-bracket spans (a sticker marker
// [表情:…], a face [微笑], a delivery line) are held aside first and never touched.
export const ASIDE_MAX_CHARS = 12;
const ASIDE = new RegExp(`[（(]([^（）()\\n]{1,${ASIDE_MAX_CHARS}})[）)]`, 'gu');
const KEPT = /```[\s\S]*?(?:```|$)|`[^`\n]+`|https?:\/\/[^\s\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+|[\[［][^\[\]［］\n]*[\]］]/gu;

// A citation mark a model leaves behind ([citation:3], 【citation:1,2】), with the link after it if it has one and the
// spaces before it. No other square-bracket span is touched.
const CITATION = /[ \t\u3000]*[\[［【][ \t]*citations?[ \t]*[:：][^\[\]［］【】\n]{0,80}[\]］】](?:\([^()\s]*\))?/giu;

// Markdown a chat shows as it is. Code blocks and URLs are left alone (a URL's own trailing `*` is not part of it).
const FENCE = /```[\s\S]*?(?:```|$)/g, URL = /https?:\/\/[^\s\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+?(?=\**(?:[\s\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]|$))/giu;
const HOLD = /\ue000(\d+)\ue001/g;
/** Her text without bold markers (**x**, __x__), heading marks and list bullets at a line start, and the backticks of
 * inline code; null when there were none. */
function withoutMarkdown(text) {
  let changed = false;
  const plain = chunk => {
    const held = [];
    const hold = value => `\ue000${held.push(value) - 1}\ue001`;
    let out = chunk.replace(URL, hold).replace(/`([^`\n]+)`/g, (_, code) => { changed = true; return hold(code); });
    const next = out
      .replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, '$1').replace(/__(?=\S)([^\n]*?\S)__/g, '$1')
      .replace(/^([ \t]*)#{1,6}[ \t]+/gm, '$1').replace(/^([ \t]*)[-*][ \t]+(?=\S)/gm, '$1');
    if (next !== out) changed = true;
    return next.replace(HOLD, (_, i) => held[Number(i)]);
  };
  let out = '', from = 0;
  for (const match of text.matchAll(FENCE)) { out += plain(text.slice(from, match.index)) + match[0]; from = match.index + match[0].length; }
  out += plain(text.slice(from));
  return changed ? out : null;
}

/** Her text without bracketed asides (ASIDE), or null when there were none. A line left with nothing but white space
 * goes; spaces left behind are tidied. */
function withoutAsides(text) {
  const held = [];
  const masked = text.replace(KEPT, value => `\ue000${held.push(value) - 1}\ue001`);
  let changed = false;
  const lines = [];
  for (const line of masked.split('\n')) {
    const next = line.replace(ASIDE, (match, inside) => /[0-9０-９A-Za-z\ue000]/u.test(inside) ? match : '');
    if (next === line) { lines.push(line); continue; }
    changed = true;
    if (!next.trim()) continue;
    lines.push(next.replace(/[ \t\u3000]{2,}/g, ' ').replace(/[ \t\u3000]+(?=[，。！？、；：…,.!?~～])/g, '').trim());
  }
  return changed ? lines.join('\n').replace(HOLD, (_, i) => held[Number(i)]) : null;
}

/** Her text with every note block taken out: from an opening delimiter to the next closing one (or to the end), and,
 * for a closing delimiter with no opening one before it, everything before it. */
function withoutNotes(text) {
  let out = '', from = 0, open = false, found = false;
  for (const match of text.matchAll(MARKER)) {
    found = true;
    if (match[1].startsWith('开')) { if (!open) { out += text.slice(from, match.index); open = true; } }
    else { open = false; from = match.index + match[0].length; }
  }
  if (!found) return null;
  return open ? out : out + text.slice(from);
}

/**
 * Executor exit guard, the same for every channel: what of her reply may go out as her words.
 * - A memory-hub note (or any piece of one) and a paragraph imitating an event block are the executor's own input,
 *   never words for the chat: taken out.
 * - A model's citation marks ([citation:3]) are taken out.
 * - Markdown a chat would show as it is (bold, a heading or list mark at a line start, inline-code backticks): the
 *   marks taken out, the words kept; code blocks and URLs untouched.
 * - In a run she starts herself (`initiated`), a reply of bracketed asides only (（想了想还是没打扰）) is not speaking.
 * - Short bracketed asides beside her words ((笑), （歪头）) are taken out: they read as a machine's stage directions. A
 *   reply that would be left empty by that keeps them.
 * - A full stop (。) at the very end is taken out; ？ ！ and …… stay.
 * Nothing left to say is DECLINE_MARK: the channel sends nothing. `kinds` names what was done (empty: unchanged).
 */
export function guardOutput(text, { initiated = false } = {}) {
  const kinds = [];
  let out = text;
  const notes = withoutNotes(out);
  if (notes !== null) { out = notes; kinds.push('note'); }
  EVENT.lastIndex = 0;
  if (EVENT.test(out)) { EVENT.lastIndex = 0; out = out.replace(EVENT, '$1'); kinds.push('event'); }
  if (kinds.length) out = out.replace(/\n[ \t　]*(?:\n[ \t　]*)+/g, '\n\n').trim();
  const uncited = out.replace(CITATION, '');
  if (uncited !== out) { out = uncited; kinds.push('citation'); }
  // Before markdown: inline code still has its backticks, so an aside inside it is recognized as code.
  const asides = withoutAsides(out);
  if (asides !== null && asides.trim()) { out = asides; kinds.push('paren'); }
  const markdown = withoutMarkdown(out);
  if (markdown !== null) { out = markdown; kinds.push('markdown'); }
  if (initiated && ASIDES.test(out)) { out = ''; kinds.push('aside'); }
  if (kinds.length && !out.trim()) { out = DECLINE_MARK; kinds.push('silent'); }
  const stop = /。+\s*$/u.exec(out);
  if (stop && out.slice(0, stop.index).trim()) { out = out.slice(0, stop.index); kinds.push('period'); }
  return { text: kinds.length ? out : text, kinds };
}
