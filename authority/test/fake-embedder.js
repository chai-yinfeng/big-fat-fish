// A deterministic stand-in for the local embedding model (capabilities/media/embed.js), for tests and the hermetic runs
// of scripts/recall-bench.mjs: no model, no process, no network. A text is a unit vector of (a) the concept groups
// below it names any word of, weighed heavily, so two texts that share a concept and no word are close, as a real model
// would make them, and (b) its CJK characters hashed into the remaining dimensions, weighed lightly.
import { EMBED_MODEL } from '../../capabilities/media/embed.js';

export const FAKE_DIM = 64;
export const CONCEPTS = Object.freeze([
  ['猫', '喵星人', '猫咪', '主子'],
  ['灯塔', '海边', '海岸'],
  ['火锅', '麻辣', '涮'],
  ['机场', '航班', '飞机', '登机'],
  ['考试', '复习', '期末'],
  ['生病', '感冒', '发烧', '医院'],
]);
export function fakeVector(text) {
  const v = new Array(FAKE_DIM).fill(0), source = String(text);
  CONCEPTS.forEach((words, index) => { if (words.some(word => source.includes(word))) v[index] += 3; });
  for (const char of source) if (/[\u3400-\u9fff]/u.test(char)) v[CONCEPTS.length + (char.codePointAt(0) % (FAKE_DIM - CONCEPTS.length - 1))] += 0.3;
  const norm = Math.hypot(...v);
  if (!norm) { v[FAKE_DIM - 1] = 1; return v; }
  return v.map(value => value / norm);
}
/** As the content service's `/embed` answers (authority/src/content-control.js createContentEmbedClient). */
export function fakeEmbed(texts) {
  return { model: EMBED_MODEL.id, dim: FAKE_DIM, vectors: texts.map(fakeVector) };
}
