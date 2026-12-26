// Her own items ("自有条目", dreaming plan B): what she keeps for herself, about herself and about nobody. A curiosity
// (`wonder`), something she wants to do on her own (`want`), her view of something she read or watched (`view`), and
// the long-lived document of how she sees herself (`selfdoc`, one current version a persona card).
// Stored like any memory (no schema change): a memory_items row, collection 'notes', owned by the reserved person
// `person:self` (who is nobody) and private. The body: `{ id, kind, text, cardId, sourceType, taint, derivedFrom:
// { diaries: [], memories: [], initiative: [] }, at, refreshedAt, refreshCount, lastUsedAt?, faded?, state, taskId,
// via: 'reflection', origin?, share? }`; a `selfdoc` also carries `previousId` (the version it replaced).
// `origin` is where the material came from, as Authority recorded it when it handed the material out (reflection.js),
// never what a model said: 'own' (nobody's: what she read or watched herself, and what came of that), the person ID of
// the one person whose chats it came from, or absent (mixed or unknown: every item of a release before this field).
// `share: true` (a `wonder` from one person's chats only): it may also come to her mind in the private chat of someone
// that person has a relation with. Items of different origins are never given to the reflection together.
// Nothing lapses and nothing is counted: an item fades. One not refreshed for long ranks behind the others, one the
// reflection dropped (`faded`) leaves what she has on her mind (her briefing, the reflection's input) until it is
// written again; both stay and her memory tools still find them. (An `expiresAt` an earlier release wrote is ignored.)
// `derivedFrom` holds internal IDs only (diaries, memory items, her moods and notes): it is what a forget follows
// (memory.js `forgetPreview`) and is never given to a model; nor is `origin`.
// Who reads them (memory.js `visibility()`): in a person's private conversation the current card's `view`s and `wonder`s
// may be associated like any memory when their origin is 'own', that person, or (`share`) somebody that person has a
// relation with; never one without an origin, never a `want`, and not by the memory tools there; no group, no learning
// capability. In her own conversation a `view` is retrieved like her other notes; `wonder` and `want` only by her
// memory tools (her briefing shows the freshest), `selfdoc` by nothing. None can be made public. Apart from retrieval,
// engine.js `context()` gives a person's private conversation the current card's `selfdoc` for the system text
// (`selfDoc`, context.js `renderSelfDoc`), when its origin is 'own'.
// This file is constants and plain functions; it imports nothing, so memory.js may read it.

export const SELF_ITEM_KINDS = Object.freeze(['wonder', 'want', 'view', 'selfdoc']);
/** The same list for an SQL `IN (...)`. */
export const SELF_ITEM_KINDS_SQL = SELF_ITEM_KINDS.map(kind => `'${kind}'`).join(',');
/** Those that are single thoughts of hers (all but the self document). */
export const THOUGHT_KINDS = Object.freeze(['wonder', 'want', 'view']);
export const THOUGHT_KINDS_SQL = THOUGHT_KINDS.map(kind => `'${kind}'`).join(',');
/** Her own records (self-records.js): her moods and essays, and what she read or watched on her own. Rows of the same
 * collection and the same reserved person, read back under the persona card they were written under; found by her
 * memory tools in her own conversation only (memory.js `visibility()`). */
export const SELF_RECORD_KINDS = Object.freeze(['mood', 'essay', 'activity']);
export const SELF_RECORD_KINDS_SQL = SELF_RECORD_KINDS.map(kind => `'${kind}'`).join(',');
/** The `origin` of an item made from nobody's material (the other values are person IDs, or none). */
export const OWN_ORIGIN = 'own';
export const SELF_ITEMS = Object.freeze({
  /** Per kind: the length of its text (characters, `[...text].length`). */
  wonder: Object.freeze({ chars: 60 }),
  want: Object.freeze({ chars: 60 }),
  view: Object.freeze({ chars: 120 }),
  /** Replaced versions of the self document are kept (status 'superseded'), this many a card. */
  selfdoc: Object.freeze({ chars: 400, versions: 20 }),
  /** Stored importance. */
  importance: 0.5,
});
/** Her briefing when she wakes (wake.js): her newest notes, what she has been thinking about (`wonder` and open
 * `want`, the freshest while they fit), and her self document. Characters of each block (and how many notes); together
 * with the document they stay under 2200 characters. */
export const BRIEFING = Object.freeze({ essays: 2, essayChars: 600, itemChars: 600 });
/** How an item is described to her. (`diary`: items of earlier releases, whose reflection read her diaries.) */
export const SELF_KIND_WORDS = Object.freeze({ wonder: '好奇', want: '想做的事', view: '看法' });
export const SELF_SOURCE_WORDS = Object.freeze({ chat: '来自聊天', diary: '来自日记', video: '来自看过的视频', web: '来自读过的网页', workshop: '来自交给工坊做的东西', self: '来自你自己' });
/** The nightly reflection (reflection.js) that writes them. */
export const REFLECTION = Object.freeze({
  /** Its input, of the persona card now current. Her own part: machine notes of what she read or watched in the last
   * `seenDays` and the newest learning notes. One person's part: that person's private digests of the last `recentDays`
   * (`digestChars`, serialized). Both: her items of that origin, freshest first while they fit `itemChars`, the persona.
   * Counts, and characters of each kind together. The whole request (the worker's instruction included) must fit the
   * memory worker's bound of 16000 characters (capabilities/memory/reflection.js; the gateway's bound for a memory
   * completion is the same) with every list full; the persona gives way first, then her stalest items (the worker), and
   * with every list full nothing is cut at all (capabilities/memory/reflection.test.js holds the two together). */
  recentDays: 7, digestChars: 6000, seenDays: 14, seen: 6, seenChars: 900, learning: 3, itemChars: 900, personaChars: 1000,
  /** One answer: new items (and of one kind), refreshed ones, dropped ones. */
  add: 4, addPerKind: 2, refresh: 8, drop: 10,
  /** The self document may change by this many characters (edit distance) a night. */
  docDelta: 160,
  /** What people wrote in this many days (at most this many lines) may not be repeated in a search query of hers. */
  wordsDays: 14, wordsRows: 2000,
  /** Unusable model answers for one part of a night before that part is given up. */
  maxInvalid: 3,
});
/** What an item is: 'done' (a settled `want`), 'faded' (the reflection dropped it), else 'open' (a `want`) or 'active'.
 * A replaced version of a `selfdoc` is told by the row's status. */
export function selfItemState(entry) {
  if (entry?.kind === 'want' && entry.state === 'done') return 'done';
  return entry?.faded === true ? 'faded' : entry?.kind === 'want' ? 'open' : 'active';
}
/** When an item was last on her mind: written, refreshed, or what an activity of hers was about. */
export const freshAt = entry => Math.max(entry?.at ?? 0, entry?.refreshedAt ?? 0, entry?.lastUsedAt ?? 0);
