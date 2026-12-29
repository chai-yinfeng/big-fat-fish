const failure = code => Object.assign(new Error(code), { code });
/** Characters of a request that carries the persona (both messages): the gateway's bound for a memory completion
 * (model-gateway/server.mjs MEMORY_INPUT_CHARS). Authority's largest input with a full persona
 * (authority/src/consolidation.js CONSOLIDATION.personaChars) fits with nothing left out. */
export const REQUEST_CHARS = 24000;

/** The user message of a request that fits. `build(persona)` gives it from the lists in `material`, which are changed
 * in place. Past the bound the material gives way first, list by list in the order given (`rows`, at least `keep` of
 * them stay; from the front, or from the end with `last: true`), and only then the end of the persona; what still does
 * not fit is refused. `hits` receives the ceilings reached (ceilings.js). */
export function fitRequest(system, persona, material, build, hits) {
  const over = text => system.length + build(text).length - REQUEST_CHARS;
  let left = 0;
  for (const { rows, keep = 0, last = false } of material) while (rows.length > keep && over(persona) > 0) { if (last) rows.pop(); else rows.shift(); left++; }
  if (left) hits.push({ name: 'memory.material', numbers: { left } });
  const long = over(persona), kept = long > 0 ? persona.slice(0, Math.max(0, persona.length - long - 16)) : persona;
  if (kept.length < persona.length) hits.push({ name: 'memory.persona', numbers: { chars: persona.length, kept: kept.length } });
  if (over(kept) > 0) throw failure('MEMORY_INPUT_BUDGET');
  return build(kept);
}
