// Her own items ("自有条目", dreaming plan B): what she keeps for herself, about herself and about nobody. A curiosity
// (`wonder`), something she wants to do on her own (`want`), her view of something she read or watched (`view`), and
// the long-lived document of how she sees herself (`selfdoc`, one current version a persona card).
// Stored like any memory (no schema change): a memory_items row, collection 'notes', owned by the reserved person
// `person:self` (who is nobody) and private. The body: `{ id, kind, text, cardId, sourceType, taint, derivedFrom:
// { diaries: [], memories: [], initiative: [] }, at, refreshedAt, refreshCount, lastUsedAt?, faded?, state, taskId,
// via: 'reflection' }`; a `selfdoc` also carries `previousId` (the version it replaced).
// Nothing lapses and nothing is counted: an item fades. One not refreshed for long ranks behind the others, one the
// reflection dropped (`faded`) leaves what she has on her mind (her briefing, the reflection's input) until it is
// written again; both stay and her memory tools still find them. (An `expiresAt` an earlier release wrote is ignored.)
// `derivedFrom` holds internal IDs only (diaries, memory items, her moods and notes): it is what a forget follows
// (memory.js `forgetPreview`) and is never given to a model. Nothing in a body says who said what.
// Who reads them (memory.js `visibility()`): no person's private conversation, no group, no recall. In her own
// conversation a `view` is retrieved like her other notes; `wonder` and `want` only by her memory tools (her briefing
// shows the freshest), `selfdoc` by nothing. None can be made public. Apart from retrieval,
// engine.js `context()` gives a person's private conversation the current card's `selfdoc` for the system text
// (`selfDoc`, context.js `renderSelfDoc`) and, while that conversation is lively, live `view`s and `wonder`s for the
// run's note (`zest`, zest.js); never a group, her own conversation or a learning capability.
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
/** Where an item's material came from; `video` and `web` are machine notes of outside content. */
export const SELF_SOURCE_TYPES = Object.freeze(['chat', 'diary', 'video', 'web', 'self']);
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
/** How an item is described to her. */
export const SELF_KIND_WORDS = Object.freeze({ wonder: '好奇', want: '想做的事', view: '看法' });
export const SELF_SOURCE_WORDS = Object.freeze({ chat: '来自聊天', diary: '来自日记', video: '来自看过的视频', web: '来自读过的网页', self: '来自你自己' });
/** The nightly reflection (reflection.js) that writes them. */
export const REFLECTION = Object.freeze({
  /** Its input, of the persona card now current: her newest private diaries, the topics of chats her private diaries
   * of the last `topicDays` named (diary.js `topics`), her moods and notes of the last `recentDays`, machine notes of
   * what she read or watched in the last `seenDays` (and the newest learning notes), her items, freshest first while
   * they fit `itemChars`, the persona.
   * Counts, and characters of each kind together. The whole request (the worker's instruction included) must fit the
   * memory worker's bound of 16000 characters (capabilities/memory/reflection.js; the gateway's bound for a memory
   * completion is the same) with every list full; the persona gives way first, then her stalest items (the worker), and
   * with every list full nothing is cut at all (capabilities/memory/reflection.test.js holds the two together). `diaryChars` 1200 holds three diaries of
   * the usual length (about 300, at most 500 characters). */
  diaries: 3, diaryChars: 1200, topicDays: 7, topics: 8, topicChars: 120, recentDays: 7, moods: 10, moodChars: 400, essays: 5, essayChars: 600,
  seenDays: 14, seen: 6, seenChars: 900, learning: 3, itemChars: 900, personaChars: 1000,
  /** One night's answer: new items (and of one kind), refreshed ones, dropped ones. */
  add: 4, addPerKind: 2, refresh: 8, drop: 10,
  /** The self document may change by this many characters (edit distance) a night. */
  docDelta: 160,
  /** What people wrote in this many days (at most this many lines) may not be repeated in an item. */
  wordsDays: 14, wordsRows: 2000,
  /** Unusable model answers for a night before that night is given up. */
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
