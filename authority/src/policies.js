import { closed, enumeration, fail, jsonValue, text } from './identity.js';
import { validatePersonaPatch } from './persona.js';
import { INTENT, TIMED, atDay, atText, intentExpiresAt, parseAt, validDueDate } from './intents.js';

export const POLICIES = ['conversation.v1', 'learning.v1'];
export const APPRAISAL_KINDS = ['gratitude', 'support', 'repair', 'boundary'];
export const TYPES = ['fact.report', 'experience.remember', 'appraisal.record', 'learning.note', 'self.note', 'intent.note', 'persona.change'];
export function validatePayload(type, payload) {
  enumeration(type, TYPES);
  switch (type) {
    case 'fact.report':
      // `aliases`: optional retrieval words (consolidation.js ALIASES; engine.js submit checks their bounds and drops a
      // word that holds a note delimiter).
      closed(payload, ['key', 'value', 'quote', 'aliases'], ['key', 'value', 'quote']); text(payload.key, 128); text(payload.value, 1000); break;
    case 'experience.remember':
      closed(payload, ['summary', 'quote']); text(payload.summary, 2000); break;
    case 'appraisal.record':
      closed(payload, ['kind', 'quote']); enumeration(payload.kind, APPRAISAL_KINDS); break;
    case 'learning.note':
      closed(payload, ['text', 'quote']); text(payload.text, 2000); break;
    case 'self.note':
      closed(payload, ['text', 'quote', 'kind']); text(payload.text, 2000); enumeration(payload.kind, ['outer', 'inner']); break;
    case 'intent.note':
      closed(payload, ['text', 'quote', 'due', 'at', 'repeat', 'night', 'quiet'], ['text', 'quote']); text(payload.text, INTENT.chars);
      if (Object.hasOwn(payload, 'due') && !validDueDate(payload.due)) fail('VALIDATION_ERROR', 'due must be a Beijing date YYYY-MM-DD');
      // A timed intent (intents.js TIMED): `at` a Beijing time to the minute; `repeat` and `night` only with it; a `due`
      // given with it must be its day (the day is otherwise taken from it). `quiet`: to be done, and spoken of only when needed.
      if (Object.hasOwn(payload, 'at') && !Number.isFinite(parseAt(payload.at))) fail('VALIDATION_ERROR', 'at must be a Beijing time YYYY-MM-DDTHH:MM+08:00');
      if (!Object.hasOwn(payload, 'at') && (Object.hasOwn(payload, 'repeat') || Object.hasOwn(payload, 'night'))) fail('VALIDATION_ERROR', 'repeat and night come with at');
      if (Object.hasOwn(payload, 'quiet') && (typeof payload.quiet !== 'boolean' || !Object.hasOwn(payload, 'at'))) fail('VALIDATION_ERROR', 'quiet is a boolean and comes with at');
      if (Object.hasOwn(payload, 'repeat')) enumeration(payload.repeat, TIMED.repeats);
      if (Object.hasOwn(payload, 'night')) enumeration(payload.night, TIMED.nights);
      if (Object.hasOwn(payload, 'at') && Object.hasOwn(payload, 'due') && payload.due !== atDay(parseAt(payload.at))) fail('VALIDATION_ERROR', 'due must be the day of at');
      break;
    case 'persona.change':
      closed(payload, ['patch', 'reason'], []);
      if (Object.hasOwn(payload, 'patch')) { jsonValue(payload.patch); validatePersonaPatch(payload.patch); }
      if (Object.hasOwn(payload, 'reason')) text(payload.reason, 1000);
      return;
  }
  text(payload.quote, 2000);
}
const URLS = /(?:https?:\/\/|(?<![a-z0-9.-])(?:[a-z0-9-]+\.)+[a-z]{2,}\/)[\x21\x23-\x3b\x3d\x3f-\x5b\x5d-\x7e]*/giu;
const ID_NUMBER = /^[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dX]$/;
const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const isIdNumber = run => ID_NUMBER.test(run) && '10X98765432'[ID_WEIGHTS.reduce((sum, weight, index) => sum + weight * run[index], 0) % 11] === run[17];
const isCardNumber = run => /^\d{13,19}$/.test(run) && [...run].reverse().reduce((sum, digit, index) => sum + (index % 2 ? digit * 2 - (digit > 4 ? 9 : 0) : +digit), 0) % 10 === 0;
// The lengths of the groups such a number is written in: whole, in fours, a card's 4-6-5 and 6-13, an ID's 6-8-4.
const GROUPS = /^(?:\d{2}|4(?: 4){2,3}(?: [1-3])?|4 6 5|6 13|6 8 4)$/;
/** Does `value` hold what really is an ID or card number: an 18-digit mainland ID number whose date and check digit are
 * right, or 13 to 19 digits that pass the Luhn check, in one run or in groups parted by a space or hyphen? Any other long
 * number (a phone, an order, an article's id, a date) is none, and the digits of a web address are not looked at. */
export function idOrCardNumber(value) {
  const text = String(value).replace(URLS, ' ').normalize('NFKC');
  for (const [found, digits] of text.matchAll(/(\d+(?:[ -]\d+)*)[xX]?/gu)) for (const written of new Set([digits, found.toUpperCase()])) {
    const groups = written.split(/[ -]/);
    for (let from = 0; from < groups.length; from++) for (let to = from + 1; to <= Math.min(groups.length, from + 5); to++) {
      const taken = groups.slice(from, to), run = taken.join('');
      if (GROUPS.test(taken.map(group => group.length).join(' ')) && (isIdNumber(run) || isCardNumber(run))) return true;
    }
  }
  return false;
}
// Contact numbers in a group digest (`withoutContacts`). A mainland mobile number, whole or in groups; one with its
// country code; a landline with its area code; and what directly follows a word that says it is one (NAMED): 5 to 12
// digits, or after 微信号 an id with letters. Not after such a word: a price, a count, or (of a phone) a date.
const MOBILE = String.raw`(?:1[3-9]\d{9}|1[3-9]\d[ -]\d{4}[ -]?\d{4}|1[3-9]\d{5}[ -]\d{4}|1[3-9]\d{2}[ -]\d{4}[ -]\d{3}|1[3-9]\d[ -]\d{3}[ -]\d{5})(?!\d)`;
const COUNTRY = String.raw`(?<!\d)(?:\(?(?:\+|00)?86\)?[ -]?)`;
const LANDLINE = String.raw`(?<!\d|\d-)(?:\(0(?:10|2\d|[3-9]\d{2})\) ?|0(?:10|2\d|[3-9]\d{2})[ -]?|(?:\+|00)86[ -]?(?:10|2\d|[3-9]\d{2})[ -]?)[2-8]\d{2,3}[ -]?\d{4}(?!\d)(?:-\d{1,5}(?!\d))?`;
const JOIN = String.raw`(?:号码|[号码是为: ("“'「]){0,5}`;
const DIGITS = String.raw`(?<!\d)(?:\d{5,12}|\d{3,4}(?:[ -]\d{3,4}){1,3})(?!\d|\.\d| ?(?:元|块|万|亿|美元|美金|人民币)|[个台部条次件年月天步])`;
const WECHAT_ID = String.raw`(?<=微信号${JOIN})(?<![a-z0-9_-])(?=[0-9_-]*[a-z])[a-z0-9_][a-z0-9_-]{5,}`;
const DAY = String.raw`(?!(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?!\d))`;
const NAMED = String.raw`(?<=(?:QQ ?群?|扣扣群?|Q ?[号群]|群号|微信)${JOIN})${DIGITS}|(?<=(?:手机|电话|座机|联系方式)${JOIN})${DAY}${DIGITS}`;
const COUNTRY_MOBILE = new RegExp(COUNTRY + MOBILE, 'gu');
const CONTACTS = new RegExp(`${COUNTRY}${MOBILE}|(?<!\\d)${MOBILE}|${LANDLINE}|${WECHAT_ID}|${NAMED}`, 'giu');
/** A group digest's text with the contact numbers in it left out: `{ text, count }`, never longer than it was. Web
 * addresses and member labels (`m-xxxxxx`, digits or not, whatever card stands before them) are not looked at. A text with a real ID
 * or card number is given back as it is, for the check that refuses it. */
export function withoutContacts(text) {
  const blank = found => '\0'.repeat(found.length);
  // One character for one, so that places in `plain` are places in `text`.
  const plain = text.replace(URLS, blank).replace(/m-[0-9a-f]{6}(?![0-9a-z])/gu, blank)
    .replace(/[０-９Ａ-Ｚａ-ｚ＋－：（）]/gu, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0)).replace(/[‐‑–—]/gu, '-').replace(/[\u00a0\u3000]/gu, ' ');
  // (A mobile number with its country code has the length of a card number.)
  if (idOrCardNumber(plain.replace(COUNTRY_MOBILE, blank))) return { text, count: 0 };
  let out = '', from = 0, count = 0;
  for (const { 0: found, index } of plain.matchAll(CONTACTS)) { out += text.slice(from, index) + '（号码略）'; from = index + found.length; count++; }
  return { text: out + text.slice(from), count };
}
// What a person tells her stays theirs: health, money or feelings, and a number they gave, are kept like anything else, and
// who may read them is decided by where they came from (memory.js `visibility()`), never by words. The two guards here are
// lexicons and patterns, not classifiers, and stand only where a text leaves the one person's private range: a group's
// digest, material made public, a relation shown to the other side, a wonder shared with somebody related, a search she
// makes on her own, what she hands to the workshop.
// SECRET: real secrets and numbers, not the words that name them: an ID or card number (`idOrCardNumber`), the shapes of
// keys, and a password, passcode, key or code followed by its value. SENSITIVE: the words as well.
const SECRET_SHAPES = /-----BEGIN|\bsk-[a-z0-9]{6,}|bearer\s+[a-z0-9._~+\/-]{8,}|\b\d{3}-\d{2}-\d{4}\b|(?:password|passphrase|passcode|api[ _-]?key|secret[ _-]?key|access[ _-]?token|private[ _-]?key|密码|口令|密钥|验证码|支付码)\s*(?:是|为|[:：=])\s*\S/iu;
export const SECRET = Object.freeze({ test: value => SECRET_SHAPES.test(value) || idOrCardNumber(value) });
// Whatever is kept and later shown to the model (a memory, a digest, a portrait, a note of hers, a title from outside)
// holds no delimiter of a memory-hub note, so nothing kept can pass for one. This holds everywhere, private or not.
export const NOTE_DELIMITER = /[<＜]{3,}|[>＞]{3,}|记忆中枢附注/u;
export const SENSITIVE = /password|passphrase|api[ _-]?key|secret[ _-]?key|access[ _-]?token|bearer\s+|private[ _-]?key|-----BEGIN|\bsk-[a-z0-9]|\b\d{3}-\d{2}-\d{4}\b|密码|口令|密钥|身份证|银行卡|信用卡|诊断|病历|抑郁|自杀|自残|depression|diagnos|suicid|self[ -]?harm|sexual|sex life|性取向|性生活|宗教信仰|political affiliation|政治立场/iu;
/** The strictest of the two together: what is made public, shared with somebody related, or handed to the workshop. */
export const PRIVATE_TEXT = Object.freeze({ test: value => SENSITIVE.test(value) || SECRET.test(value) });
// Punctuation, symbols and spacing do not make a quote a different sentence (full-width or half-width, a dropped comma).
const loose = value => value.normalize('NFKC').replace(/[\p{P}\p{S}\s]/gu, '');
/** Whether `quote` is in `text` as written, punctuation and spacing aside. Provenance is the observation either way. */
export function quoteIsVerbatim(text, quote) {
  if (text.includes(quote)) return true;
  const wanted = loose(quote);
  return wanted.length > 0 && loose(text).includes(wanted);
}
// A text read off a screen (origin screen-ocr, e.g. WeChat) counts as the person's own words only at or above this OCR
// confidence; below it, or with none, it is derived content and no memory evidence. Clean reads measured on 2026-12-03
// were all at 0.987 or above; the driver reports a message's confidence as the minimum over its lines. Keep it equal to
// the WeChat bridge's LOW_CONFIDENCE (capabilities/wechat/source.js), below which her input marks a text "may be misread".
export const SCREEN_OCR_MIN_CONFIDENCE = 0.9;
const LEARNING_PERSONAL = /user\s+(?:prefers?|likes?|wants?|needs?)|用户(?:偏好|喜欢|需要)|主人(?:偏好|喜欢)|永远(?:陪|爱)|只有我懂|承诺|promise|intimacy|relationship\s+(?:score|level)/iu;
export function review({ policy, proposal, observation, identity, state }) {
  const { type, payload } = proposal;
  const rejected = reason => ({ status: 'rejected', reason, effects: [] });
  if (!POLICIES.includes(policy)) return rejected('unknown_policy');
  if (type === 'persona.change') return rejected('admin_persona_revision_required');
  if (!identity.stream || identity.stream.audience !== 'private') return rejected('private_binding_required');
  // (`state.timed`: the reviewer asks about the words that settle or move a timed intent.)
  const timed = type === 'intent.note' && payload.at !== undefined || state?.timed === true;
  if (policy === 'learning.v1') {
    // What the learning capability keeps is read by nobody it came from, so it is held to the whole lexicon.
    if (SENSITIVE.test(JSON.stringify(payload))) return rejected('sensitive_retention_denied');
    if (typeof observation.text === 'string' && SENSITIVE.test(observation.text)) return rejected('sensitive_source');
  } else if (NOTE_DELIMITER.test(JSON.stringify(payload))) return rejected('unsafe_text');
  const personId = identity.stream.personId;
  // The quote is how she noted the source, not a gate: one that is not in the cited observation is kept and
  // marked, so a cleanup can trace a mistaken memory back to what was really said. Absent means verbatim.
  // A card or a file of theirs says only for which message a timed intent is: none of it is their words, so no quote is kept.
  const attached = observation.origin === 'attachment' && observation.transcript !== true;
  const evidence = attached && timed ? { observationId: observation.id, role: observation.role, actorId: observation.actorId, streamId: observation.streamId, at: observation.at, attachment: true } : { observationId: observation.id, quote: payload.quote, role: observation.role, actorId: observation.actorId, streamId: observation.streamId, at: observation.at, ...(quoteIsVerbatim(observation.text, payload.quote) ? {} : { quoteVerbatim: false }), ...(observation.transcript === true ? { transcript: true } : {}) };
  const base = { personId, visibility: 'private', policy, evidence };
  if (policy === 'learning.v1') {
    if (type !== 'learning.note') return rejected('learning_policy_kind_denied');
    if (observation.role !== 'external') return rejected('external_learning_source_required');
    if (LEARNING_PERSONAL.test(payload.text)) return rejected('learning_personal_claim_denied');
    // The external author is evidence provenance, never an alias of the human.
    // Reading changes the companion's private knowledge, not a person's facts.
    return { status: 'accepted', effects: [{ owner: 'self', visibility: 'private', policy, evidence, collection: 'notes', kind: 'learning', text: payload.text }] };
  }
  if (type === 'learning.note') return rejected('conversation_policy_kind_denied');
  // Of what comes with an attachment only a voice's own transcript (`transcript`, see engine.js `observe`) is a source,
  // marked as one: what rests on it is shown as maybe misheard (store.js `heard`), never as the person's verbatim words.
  // Any other (a link card, a file, a picture) may only be what a timed intent is set, moved or settled for.
  if (attached && !timed) return rejected('authored_text_required');
  if (observation.origin === 'screen-ocr' && !(typeof observation.confidence === 'number' && observation.confidence >= SCREEN_OCR_MIN_CONFIDENCE)) return rejected('ocr_confidence_low');
  // Assistant authorship comes from trusted transport metadata, not a human
  // actor mapping. Only its person-bound private conversation gets that note.
  if (!(type === 'self.note' && observation.role === 'assistant') && !identity.confirmed) return rejected('unconfirmed_identity');
  if (type !== 'self.note' && observation.role !== 'user') return rejected('real_user_required');
  if (type === 'self.note' && !['user', 'assistant'].includes(observation.role)) return rejected('conversation_role_required');
  switch (type) {
    case 'fact.report':
      // This records what the confirmed actor reported, as she understood it (a relative
      // date resolved, a wording normalised). It never verifies that claim, or accepts a
      // text identity claim as an actor alias registration.
      // `aliases`: in a fact consolidation extracted, or one the conversation's `remember` gave them (consolidation.js
      // ALIASES); tokens of the fact, not its body.
      return { status: 'accepted', effects: [{ ...base, collection: 'facts', key: payload.key, value: payload.value, attribution: 'reported', ...(Array.isArray(payload.aliases) && payload.aliases.length ? { aliases: payload.aliases } : {}) }] };
    case 'experience.remember':
      return { status: 'accepted', effects: [{ ...base, collection: 'experiences', summary: payload.summary }] };
    case 'self.note':
      return { status: 'accepted', effects: [{ ...base, collection: 'notes', text: payload.text, kind: payload.kind }] };
    case 'intent.note': {
      // Her own to-do about this person (intents.js): their words in their private chat are the source, and it is
      // theirs alone. `state.now` and `state.openIntents` (this person's unsettled ones) come from the reviewer.
      // A timed one (intents.js TIMED): its time must be to come; one in her night (`state.atInNight`, from the reviewer)
      // needs her choice of `night`; it has a fault guard of its own (`state.openTimed`) instead of the five.
      if (timed) {
        const at = parseAt(payload.at), repeat = payload.repeat ?? 'once', dueDate = atDay(at);
        if (!(at > state.now)) return rejected('timed_at_passed');
        if (state.atInNight && payload.night === undefined) return rejected('timed_at_night');
        if ((state.openTimed ?? 0) >= TIMED.perPerson) return rejected('timed_limit_reached');
        const expiresAt = repeat === 'once' ? intentExpiresAt(dueDate, state.now) : TIMED.foreverAt;
        return { status: 'accepted', effects: [{ ...base, collection: 'notes', kind: 'intent', text: payload.text, dueDate, state: 'open', expiresAt, timedAt: atText(at), repeat, ...(payload.night ? { night: payload.night } : {}), ...(payload.quiet ? { quiet: true } : {}), nextAt: at }] };
      }
      const dueDate = payload.due ?? null, expiresAt = intentExpiresAt(dueDate, state.now);
      if (expiresAt <= state.now) return rejected('intent_due_passed');
      if (state.openIntents >= INTENT.openPerPerson) return rejected('intent_limit_reached');
      return { status: 'accepted', effects: [{ ...base, collection: 'notes', kind: 'intent', text: payload.text, dueDate, state: 'open', expiresAt }] };
    }
    case 'appraisal.record': {
      // Only a boundary is kept (initiations.js reads it before she reaches out); gratitude, support and repair were
      // written and never read, and are no longer written.
      if (payload.kind !== 'boundary') return rejected('appraisal_kind_retired');
      if (state.alreadyAppraised || state.appraisals?.some(entry => entry.evidence.observationId === observation.id)) return rejected('observation_already_appraised');
      // Enum indicates proposed interpretation, not objectively proven sentiment.
      // No intimacy jumps, punishment, or client-selected numerical deltas.
      return { status: 'accepted', effects: [{ ...base, collection: 'appraisals', kind: payload.kind, delta: 0 }] };
    }
    default: return rejected('unknown_kind');
  }
}
