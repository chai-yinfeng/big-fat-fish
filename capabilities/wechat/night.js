// What the person's messages of her night say beyond their observation (a card's or file's line, a quote, what was seen
// in a picture or sticker), kept by the bridge until her morning turn has them. Authority keeps the observations (a
// fixed line, a voice's line with its transcript, or the person's typed words); this content is derived, never observed,
// no evidence.
// A file of the bridge's own beside its state (0600, written whole), by the message's request id:
//   { streamId, at, line, lookup? , refs? }   a card, file, picture or sticker: its whole line, as by day (a file's with
//                                             the start of its text)
//   { streamId, at, quote?, low? }            a text with a quote (the line before it) or read with low confidence (the
//                                             mark after it); the words are the observation's
// Never a typed text, never a picture's or file's bytes. Nothing here starts a turn: a restart only reads it back.
import fs from 'node:fs';
import path from 'node:path';
import { FACTS, wordsOfVoice } from './source.js';

/** The longest an entry stays when no morning turn came for it: a night (at most 13 hours) and the 12 hours its
 * morning request may wait (authority/src/wake.js SLEEP, MORNING), with room to spare. */
export const NIGHT_KEEP_MS = 36 * 3600000;
/** How long a turn that has the night waits for pictures of it still being looked at. */
export const NIGHT_LOOK_WAIT_MS = 120000;
/** dispatch.json -> dispatch.night.json. */
export const nightFileOf = stateFile => stateFile.replace(/\.json$/, '') + '.night.json';
/** Before the content of messages the morning turn does not show one by one. */
export const EARLIER_HEAD = '[更早那些消息里附带的内容（卡片、图片、引用），按先后：]';

export class NightContent {
  constructor({ file, clock, log }) {
    Object.assign(this, { file, clock, log, entries: {}, unsaved: false });
    // Pictures being looked at, by request id: { streamId, done }. Taken out (remove): the look's result is not kept.
    this.looking = new Map();
    if (fs.existsSync(file)) {
      try { const value = JSON.parse(fs.readFileSync(file, 'utf8')); if (value && typeof value === 'object' && !Array.isArray(value)) this.entries = value; else this.unsaved = true; }
      catch { this.unsaved = true; }
    }
    this.prune();
  }
  save() {
    this.unsaved = true;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = this.file + '.tmp'; fs.writeFileSync(temporary, JSON.stringify(this.entries) + '\n', { mode: 0o600 }); fs.renameSync(temporary, this.file);
    this.unsaved = false;
  }
  /** A write that fails stops nothing (the next one writes everything): the log says so. */
  trySave() { try { this.save(); } catch { this.log('wechat night content: not written'); } }
  keep(requestId, streamId, content) { this.entries[requestId] = { streamId, at: this.clock(), ...content }; this.trySave(); }
  /** `see()` -> the content or null, after the looks of the same conversation before it; kept unless the message was
   * taken out meanwhile (forgotten, or its morning is over). Nobody waits for it but `looks`. */
  look(requestId, streamId, see) {
    const before = this.looks(streamId).at(-1), look = { streamId }, wanted = () => this.looking.get(requestId) === look;
    this.looking.set(requestId, look);
    look.done = (async () => {
      await before;
      const content = wanted() ? await see() : null;
      if (content && wanted()) this.keep(requestId, streamId, content);
    })().catch(() => {}).finally(() => { if (wanted()) this.looking.delete(requestId); });
  }
  /** The looks under way in a conversation, in order (promises that never reject). */
  looks(streamId) { return [...this.looking.values()].filter(look => look.streamId === streamId).map(look => look.done); }
  /** Takes messages out, a look under way included. Throws when the file cannot be written (a forget is then not
   * confirmed, and asked again). -> how many were kept here. */
  remove(requestIds) {
    let removed = 0;
    for (const id of requestIds) { this.looking.delete(id); if (Object.hasOwn(this.entries, id)) { delete this.entries[id]; removed++; } }
    if (removed || this.unsaved) this.save();
    return removed;
  }
  /** Entries older than NIGHT_KEEP_MS go. */
  prune() {
    const since = this.clock() - NIGHT_KEEP_MS, old = Object.keys(this.entries).filter(id => !(this.entries[id]?.at > since));
    for (const id of old) delete this.entries[id];
    if (old.length || this.unsaved) this.trySave();
  }
}

/** Where each message stands in a morning's text, as Authority says it (authority/PROTOCOL.md "Her night", `night`), or
 * null when it is not there or does not fit the text. */
export function nightOf(morning, night) {
  const { shown, earlier } = night ?? {};
  if (!morning || !Array.isArray(shown) || shown.length !== morning.evidence.length || !Array.isArray(earlier) || earlier.some(id => typeof id !== 'string' || !id)) return null;
  let end = 0;
  for (const row of shown) {
    if (!Number.isSafeInteger(row?.at) || !Number.isSafeInteger(row.length) || row.at < end || row.length < 0 || row.at + row.length > morning.text.length || typeof row.typed !== 'boolean') return null;
    end = row.at + row.length;
  }
  return { shown: shown.map(({ at, length, typed }, index) => ({ at, length, typed, eventId: morning.evidence[index].eventId })), earlier };
}

/** The morning's text with what is kept of its messages (`entryOf(eventId)`): each shown message reads as it would by
 * day, in its place; the content of the earlier ones (which Authority only counts or sums up) stands before the first
 * shown one, in order. At most `room` characters are added: the newest content that fits, the rest is `left` (a count;
 * those messages keep their observation's line). When nobody typed anything in the shown ones, memory is looked up by
 * what was said and seen, as by day (else by Authority's `queryText`). -> { morning, refs, left } */
export function withNight(morning, night, entryOf, room) {
  const first = night.shown[0].at, found = [];
  // (An earlier text that is only marked as maybe misread has nothing to add: its words are not shown.)
  for (const eventId of night.earlier) { const entry = entryOf(eventId); const said = entry?.line ?? entry?.quote; if (said) found.push({ entry, at: first, length: 0, earlier: true, text: said + '\n' }); }
  for (const { at, length, eventId } of night.shown) {
    const entry = entryOf(eventId);
    if (entry) found.push({ entry, at, length, text: entry.line ?? `${entry.quote ? entry.quote + '\n' : ''}${morning.text.slice(at, at + length)}${entry.low ? '\n' + FACTS.lowConfidence : ''}` });
  }
  let from = found.length, headed = false, left = room;
  while (from > 0) {
    const next = found[from - 1], head = next.earlier && !headed ? EARLIER_HEAD.length + 1 : 0, cost = next.text.length - next.length + head;
    if (cost > left) break;
    left -= cost; headed ||= next.earlier === true; from--;
  }
  const taken = found.slice(from);
  let { text } = morning;
  for (const { at, length, text: said } of [...taken].reverse()) text = text.slice(0, at) + said + text.slice(at + length);
  if (headed) text = text.slice(0, first) + EARLIER_HEAD + '\n' + text.slice(first);
  const { queryText: given, ...rest } = morning;
  const queryText = night.shown.some(row => row.typed) ? given : night.shown.map(({ at, length, eventId }) => { const entry = entryOf(eventId); return entry ? entry.lookup ?? (entry.refs ? entry.line : '') : wordsOfVoice(morning.text.slice(at, at + length)); }).filter(Boolean).join('\n').slice(-512);
  return { morning: { ...rest, text, ...(queryText?.trim() ? { queryText } : {}) }, refs: taken.flatMap(({ entry }) => entry.refs ?? []), left: from };
}
