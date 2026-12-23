// Semantic recall (memory step 5): a second retrieval channel beside the token match, merged with it by reciprocal rank
// fusion. Vectors are derived content: one row a memory item in `memory_vectors` (migration 4), gone with the item
// (foreign key, ON DELETE CASCADE), made by the local embedding model of the content service (capabilities/media/
// embed.js, `/embed`), never anywhere off the host. Authority stays the only writer and does no model work: it stores
// what comes back, and ranks by a dot product in memory. Which rows a channel may rank is decided by the same
// visibility() filter as the token match (memory.js candidates), so neither channel ever sees an invisible row.
// The operator's switch (`memory.settings.semanticRecall`, off unless turned on): off, nothing is embedded, nothing is
// asked of the content service, and retrieval is byte for byte the token match alone. The switch goes in the second
// release that carries it: by then it is either always on, or this file, the vectors' code and embed.js go.

/** The bounds, all in one place. No word list and no heuristic on what a message says.
 * `rrfK`: the constant of reciprocal rank fusion (score = sum over channels of 1 / (rrfK + rank)), the usual 60.
 * `semanticLimit`: how many of the nearest items the semantic channel ranks (the token channel ranks as before).
 * `minSimilarity`: an item less similar than this to the query is not a semantic candidate. Measured on the Mac with
 *   bge-small-zh-v1.5 over the recall bench (2026-12-18): the expected items of its cases sit at 0.43 / 0.49 / 0.57
 *   (p10 / p25 / p50) from their message, while small talk ("好吧", "早上好") still finds items at 0.5 to 0.6, so no
 *   floor separates the two; 0.5 keeps the weakest matches out (recall@6 0.90 at no noise; 0.45 gives 0.93).
 * `queryTimeoutMs`: what one context() or recall may wait for the query's vector; past it, the token match alone.
 * `textChars`: how much of an item, or of a query, is embedded (the model reads at most 512 tokens).
 * `batch`: items embedded in one call of the background pass; `busyMs`/`idleMs`: the pause after a call that found
 *   work, and after one that found none or failed; `writeTimeoutMs`: what one background call may take. */
export const SEMANTIC = Object.freeze({
  rrfK: 60,
  semanticLimit: 24,
  minSimilarity: 0.5,
  queryTimeoutMs: 250,
  textChars: 480,
  batch: 16,
  busyMs: 1000,
  idleMs: 30000,
  writeTimeoutMs: 10000,
});
/** The collections retrieval reads (memory.js candidates); only these are embedded. */
export const EMBEDDED_COLLECTIONS_SQL = "('facts','notes','experiences')";

/** A vector as it is stored: little-endian float32. */
export function encodeVector(values) {
  const array = Float32Array.from(values), buffer = Buffer.alloc(array.length * 4);
  array.forEach((value, index) => buffer.writeFloatLE(value, index * 4));
  return buffer;
}
export function decodeVector(blob) {
  const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), out = new Float32Array(bytes.byteLength / 4);
  for (let i = 0; i < out.length; i++) out[i] = view.getFloat32(i * 4, true);
  return out;
}
/** Unit vectors (the model normalizes): cosine similarity is the dot product. */
export function dot(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}
/** A query vector as the server hands it to context() or a recall: `{ model, vector: Float32Array }`, unit length. */
export function queryVector(value) {
  if (!value || typeof value.model !== 'string' || !(value.vector instanceof Float32Array) || !value.vector.length) return undefined;
  return value;
}
/** Reciprocal rank fusion of ranked lists of IDs (best first): every ID with its fused score, best first; a tie keeps
 * the order of the first list it appears in, then of the next. */
export function fuse(lists, k = SEMANTIC.rrfK) {
  const score = new Map(), order = new Map();
  lists.forEach((list, channel) => list.forEach((id, rank) => {
    score.set(id, (score.get(id) ?? 0) + 1 / (k + rank + 1));
    if (!order.has(id)) order.set(id, channel * 1e6 + rank);
  }));
  return [...score.keys()].sort((a, b) => score.get(b) - score.get(a) || order.get(a) - order.get(b));
}
/** The text of an item that is embedded: what retrieval matches by, cut to SEMANTIC.textChars. */
export function embedText(content) {
  return String(content).replace(/\s+/g, ' ').trim().slice(0, SEMANTIC.textChars);
}
