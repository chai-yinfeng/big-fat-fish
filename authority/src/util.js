/** Shared pure helpers. No I/O, no dependencies. */

/** What a memory item's current text rests on, as a list of parts, each a list of observations any one of which
 * says it: `valueFrom` where consolidation maintained the item (consolidation.js: an update rests on its newer message,
 * a merge on every part of what it merged, a confirmation adds its message to every part), otherwise its evidence
 * alone. When every observation of one part is forgotten, the text has nothing left to stand on (forgetPreview). */
export const valueFrom=body=>Array.isArray(body?.valueFrom)?body.valueFrom.map(part=>Array.isArray(part)?part:[part]):body?.evidence?.observationId?[[body.evidence.observationId]]:[];

const STOPWORDS = new Set([
  "的", "地", "得", "了", "是", "在", "和", "与", "及", "就", "都", "而",
  "着", "吗", "呢", "啊", "吧", "呀", "哦", "嗯", "我", "你", "他", "她",
  "它", "我们", "你们", "他们", "这", "那", "有", "没有", "不", "一个",
  "一下", "什么", "怎么", "为什么", "可以", "还是", "就是",
]);

/**
 * Tokenize Chinese/Latin text for lexical retrieval.
 * - Latin words / numbers are kept.
 * - Each CJK run contributes unigrams (stopword-filtered) and bigrams.
 */
export function tokenize(text) {
  if (text === undefined || text === null) return [];
  const source = String(text).normalize("NFKC").toLowerCase();
  if (source.trim() === "") return [];
  const tokens = [];
  const latin = source.match(/[a-z0-9]+(?:[._-][a-z0-9]+)*/g) ?? [];
  for (const word of latin) tokens.push(word);
  const cjk = source.match(/[\u3400-\u9fff]+/g) ?? [];
  for (const run of cjk) {
    const chars = [...run];
    for (let i = 0; i < chars.length; i += 1) {
      if (chars.length === 1) tokens.push(chars[i]);
      if (i + 1 < chars.length) tokens.push(chars[i] + chars[i + 1]);
    }
  }
  return tokens.filter((token) => token.length > 0 && !STOPWORDS.has(token));
}

export function uniqueTokens(text) {
  return [...new Set(tokenize(text))];
}

export function isPeak(parts, windows) {
  if (!Array.isArray(windows)) return false;
  return windows.some(
    (window) =>
      Array.isArray(window.days) &&
      window.days.includes(parts.weekday) &&
      parts.hour >= window.start &&
      parts.hour < window.end,
  );
}
