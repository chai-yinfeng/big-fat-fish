// Anomaly scan of what she wrote (the owner's "她写的东西" page, written.js): deterministic checks, no model. Each rule
// has a name, a group and a sentence of what it means; a hit names the rule and a short excerpt of what matched. The
// rules are written against the ID formats this codebase really makes, so a hit means something internal or broken
// reached her words:
// - person labels `p-` + 6 hex (context.js opaquePerson), group member labels `m-` + 6 hex (opaqueMember), conversation
//   labels `s-` + 6 hex (opaqueStream); person IDs `person:owner`, `person:self`, `person:qq:<uid>`;
// - WeChat remark codes `Z` + two digits (capabilities/wechat README: `^Z\d{2}$`, actor `wechat:user:Z01`);
// - memory, diary, wake-up and request IDs (crypto.randomUUID), a mood or note of an old release `<uuid>:<ms>`;
//   job IDs `job:<uuid>`, persona card IDs `card:<name>`, consolidation proposal IDs `cons:...`, channel conversation and
//   actor IDs (`qq:<self>:private:<uid>`, `qq:<self>:user:<uid>`, `wechat:private:Z01`, `qq:model`, `qq:self`);
// - the short refs a worker's input names rows by (`d1`, `f2`, `r1`, `s1`, `i3`; reflection.js, consolidation.js, diary.js);
// - test and staging markers `MOCK` and the replay placeholder `{run}` (deploy/staging/scenarios.mjs);
// - cut text: wake.js `clip` ends a cut text with one '…' at exactly its limit.
// A plain Chinese text must not hit (authority/test/anomalies.test.js holds a corpus of ordinary sentences to that).
// This file is constants and plain functions; it imports nothing.

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;
const INVISIBLE_RUN = /[­​-‏‪-‮⁠-⁤﻿]{2,}/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
// The bytes 0x80..0xBF of UTF-8 continuation as Windows-1252 / Latin-1 shows them.
const CONT = '\\u0080-\\u00BF\\u0152\\u0153\\u0160\\u0161\\u0178\\u017D\\u017E\\u0192\\u02C6\\u02DC\\u2013\\u2014\\u2018-\\u201E\\u2020-\\u2022\\u2026\\u2030\\u2039\\u203A\\u20AC\\u2122';
// UTF-8 read as Latin-1/1252 (a Chinese character becomes a lead letter and two continuation signs, "ä½ å¥½"), the
// markers "Ã"/"Â" before a continuation sign and "â€" (a curly quote), and the classic GBK/UTF-8 debris: "锟斤拷"
// (U+FFFD twice in GBK), "烫烫"/"屯屯" (uninitialised memory), and "銆"/"锛"/"鈥" (full-width punctuation in UTF-8 read
// as GBK; none of the three is in everyday use).
const MOJIBAKE = new RegExp(`锟斤拷|烫烫烫|屯屯屯|[銆锛鈥]|â€|[ÃÂ][${CONT}]|[äåæçèé][${CONT}]{2}`);
const TERMINAL = /[。！？!?.…~～」』”’"')）】》♪\p{Extended_Pictographic}️]$/u;

/** A rule: `name`, `group` ('garbled' | 'leak' | 'truncated'), `description`, and `find(text, limit)` returning what
 * matched (a string) or null. `limit`: the length the kind of text is cut to where it is written, when known. */
export const ANOMALY_RULES = Object.freeze([
  { name: 'broken_char', group: 'garbled', description: 'U+FFFD (a character that could not be decoded) or half of a surrogate pair',
    find: text => (/�/.exec(text) ?? LONE_SURROGATE.exec(text))?.[0] ?? null },
  { name: 'control_chars', group: 'garbled', description: 'A control character (other than tab and line breaks), or two or more invisible format characters in a row',
    find: text => (CONTROL.exec(text) ?? INVISIBLE_RUN.exec(text))?.[0] ?? null },
  { name: 'mojibake', group: 'garbled', description: 'Text decoded with the wrong encoding: "ä½ å¥½", "â€", "Ã©", "锟斤拷", "烫烫烫", "銆"',
    find: text => MOJIBAKE.exec(text)?.[0] ?? null },
  { name: 'person_tag', group: 'leak', description: 'An internal person or conversation label (p-/m-/s- and 6 hex digits) or a person ID (person:...)',
    find: text => /(?<![A-Za-z0-9])[psm]-[0-9a-f]{6}(?![0-9A-Za-z])|person:[A-Za-z0-9:._-]+/.exec(text)?.[0] ?? null },
  { name: 'remark_code', group: 'leak', description: 'A WeChat remark code (Z and two digits, as in Z01)',
    find: text => /(?<![A-Za-z0-9])Z\d{2}(?![0-9A-Za-z])/.exec(text)?.[0] ?? null },
  { name: 'uuid', group: 'leak', description: 'A UUID: the form of every memory, diary, wake-up and request ID',
    find: text => /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(text)?.[0] ?? null },
  { name: 'internal_id', group: 'leak', description: 'Another internal ID: a channel conversation or account ID (qq:…:private:…, wechat:user:…), job:, card:, cons:',
    find: text => /(?<![A-Za-z0-9])(?:(?:qq|wechat|mock|reader):[A-Za-z0-9:._-]*(?:private|group|user|model|self)|job:[0-9a-f-]{8,}|card:[A-Za-z0-9_-]+|cons:[A-Za-z0-9:_-]+)/.exec(text)?.[0] ?? null },
  { name: 'short_ref', group: 'leak', description: 'A short ref of a worker\'s input (d1, f2, r1, s1, i3) in brackets or after "ref"',
    // Lowercase, as the workers' refs are: "（D1）" or "(I1)" in prose is a label of its own, not one of these.
    find: text => /[（(\[【]\s*(?:[Rr]ef\s*[:：=]?\s*)?[dfirsx]\d{1,3}\s*[)）\]】]|[Rr]ef\s*[:：=]\s*[a-z]\d{1,3}(?![0-9])/.exec(text)?.[0] ?? null },
  { name: 'test_marker', group: 'leak', description: 'A test or staging marker (MOCK)',
    find: text => /MOCK/.exec(text)?.[0] ?? null },
  { name: 'template_placeholder', group: 'leak', description: 'An unfilled template placeholder: {run}, ${…}, {{…}}, %s',
    find: text => /\$\{[^}]{0,40}\}|\{\{[^}]{0,40}\}\}|\{[A-Za-z_][A-Za-z0-9_.]{0,30}\}|%[sd](?![A-Za-z])/.exec(text)?.[0] ?? null },
  { name: 'code_trace', group: 'leak', description: 'JSON or code: a "key": pair, [object Object], undefined, NaN, =>, ```, an escaped \\n or \\u…, an HTML or tool tag',
    find: text => /"[A-Za-z_][A-Za-z0-9_]*"\s*:|\[object Object\]|(?<![A-Za-z])(?:undefined|NaN)(?![A-Za-z])|=>|```|\\[nrt"]|\\u[0-9a-fA-F]{4}|<\/?(?:div|span|br|p|script|think|tool_call|tool|function|ref)\b[^>]{0,40}>|\bfunction\s*\(/.exec(text)?.[0] ?? null },
  { name: 'truncated_half_char', group: 'truncated', description: 'Ends in half a character (a lone surrogate or U+FFFD at the very end)',
    find: text => /(?:[\uD800-\uDBFF]|�)$/.exec(text)?.[0] ?? null },
  { name: 'truncated_ellipsis', group: 'truncated', description: 'Ends in a single "…" right after a word (how a text cut to its length ends; "……" is not counted)',
    find: text => /[^…。！？!?.，,、\s]…$/u.exec(text.trimEnd())?.[0] ?? null },
  { name: 'truncated_at_limit', group: 'truncated', description: 'Exactly as long as its kind is cut to, and ends without a closing mark',
    find: (text, limit) => {
      const trimmed = text.trimEnd();
      if (!Number.isSafeInteger(limit) || limit < 20 || !trimmed || TERMINAL.test(trimmed)) return null;
      const length = Math.max([...trimmed].length, trimmed.length);
      return length >= limit - 1 ? [...trimmed].slice(-6).join('') : null;
    } },
]);

/** Shown text of a hit: at most 24 characters, control and invisible characters written as U+XXXX. */
function shown(value) {
  return [...String(value)].slice(0, 24).map(char => /[\p{Cc}\p{Cf}\p{Cs}�]/u.test(char) ? `U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}` : char).join('');
}

/** Every rule a text hits: `[{rule, match}]` in rule order (one hit a rule). `truncation: false` leaves the
 * 'truncated' rules out, for a text that is cut on purpose (a machine excerpt of a page she read). */
export function scanText(text, { limit, truncation = true } = {}) {
  const value = typeof text === 'string' ? text : '';
  if (!value) return [];
  const hits = [];
  for (const rule of ANOMALY_RULES) {
    if (!truncation && rule.group === 'truncated') continue;
    const found = rule.find(value, limit);
    if (found !== null && found !== undefined) hits.push({ rule: rule.name, match: shown(found) });
  }
  return hits;
}

/** The rules as the operator's page lists them (no functions). */
export const anomalyRuleList = () => ANOMALY_RULES.map(({ name, group, description }) => ({ name, group, description }));
