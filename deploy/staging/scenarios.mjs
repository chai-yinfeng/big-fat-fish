#!/usr/bin/env node
// Staging-only scenario replay: "who said what -> who received which reply", driven through
// the fake OneBot (fake-onebot.mjs), the scripted model (fake-model.mjs) and the real operator
// API of the staged release. No real QQ account, no provider key.
//   node scenarios.mjs --operator-port 13082 --operator-token-file <file> --onebot-control <socket>
//        --model-script <file> --model-log <file> --scenarios <scenarios.json> [--only S1,S3] [--segment N]
//        (--segment: only the scenarios of that segment, see scenarioSegments; the caller resets the world before each)
//        [--inference-socket <socket> --inference-token-file <file>]   (the staged gateway, for `gatewayCall` and `providerJob`)
//        [--mock-control <socket>]   (the second, non-QQ channel: fake-channel.mjs, for the `mock*` steps)
//        [--wechat-control <socket>]   (WeChat: the release's bridge and its own executor, the screen driver being
//        capabilities/wechat/test/fake-driver.mjs, for the `wechat*` steps; without it those scenarios are skipped)
// A scenario is { id, title, model: [rules for fake-model.mjs], steps: [...], finally: [...] };
// each step is an object with exactly one key naming an entry of STEPS below. `{run}` anywhere in a
// scenario becomes a token that is new on every replay, so a replay never mistakes the memory an
// earlier replay left behind for its own.
import fs from 'node:fs';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mockPicture } from './fake-onebot.mjs';

export const MOCK_MODEL_KEY = 'MOCK-KEY-staging-not-a-real-key';
// The key of the staging-only mock provider (fake-provider.mjs); its upstream accepts any key starting with MOCK-.
export const MOCK_PROVIDER_KEY = 'MOCK-PROVIDER-KEY-staging-not-a-real-key';
const MOCK_NAME = /^MOCK-[A-Z0-9-]{1,24}$/, MOCK_QQ = /^9999\d{8}$/;
const list = value => Array.isArray(value) ? value : [value];
const fail = message => { throw new Error(message); };

/** Scenario data with every simulated person visibly fake (MOCK- names, 9999-prefixed 12-digit QQ numbers). */
export function validateScenarios(data) {
  const people = { ...data?.people, ...(data?.bot ? { [data.bot.name]: data.bot } : {}) };
  if (!data?.bot || !Array.isArray(data.scenarios) || !data.scenarios.length) fail('scenario file needs bot, people and scenarios');
  for (const [name, person] of Object.entries(people)) if (!MOCK_NAME.test(name) || !MOCK_QQ.test(person?.qq ?? '')) fail(`not visibly fake: ${name} ${person?.qq} (use MOCK-<NAME> and a 12-digit QQ number starting with 9999)`);
  if (new Set(Object.values(people).map(person => person.qq)).size !== Object.keys(people).length) fail('duplicate QQ number');
  if (Object.values(data.people).filter(person => person.owner).length !== 1) fail('exactly one person must be the owner');
  // `wechat`: a known person's WeChat account, a remark code (capabilities/channels/wechat/manifest.js `account`), one per person.
  const codes = Object.entries(data.wechat ?? {});
  if (codes.some(([name, code]) => !data.people[name] || !/^Z\d{2}$/.test(code ?? '')) || new Set(codes.map(([, code]) => code)).size !== codes.length) fail('wechat: a known person each, a remark code of Z and two digits, one per person');
  // Groups are as visibly fake as people: MOCK- names, 12-digit numbers starting with 9999, members from `people`.
  const groups = data.groups ?? {};
  for (const [name, group] of Object.entries(groups)) if (!MOCK_NAME.test(name) || !MOCK_QQ.test(group?.id ?? '') || !Array.isArray(group.members) || group.members.some(member => !data.people[member])) fail(`not a visibly fake group of known people: ${name}`);
  if (new Set([...Object.values(groups).map(group => group.id), ...Object.values(people).map(person => person.qq)]).size !== Object.keys(groups).length + Object.keys(people).length) fail('duplicate group number');
  const ids = new Set();
  for (const scenario of data.scenarios) {
    if (!/^[A-Z][A-Z0-9-]{0,15}$/.test(scenario?.id ?? '') || ids.has(scenario.id) || typeof scenario.title !== 'string' || !Array.isArray(scenario.steps) || !scenario.steps.length) fail('invalid scenario ' + scenario?.id);
    if (scenario.segment !== undefined && !(Number.isInteger(scenario.segment) && scenario.segment >= 1 && scenario.segment <= 9)) fail(`${scenario.id}: segment is a whole number from 1 to 9`);
    ids.add(scenario.id);
    for (const step of [...scenario.steps, ...(scenario.finally ?? [])]) {
      const keys = Object.keys(step ?? {});
      if (keys.length !== 1 || !Object.hasOwn(STEPS, keys[0])) fail(`${scenario.id}: unknown step ${JSON.stringify(step)}`);
      const args = step[keys[0]];
      for (const name of [args.from, args.person, ...list(args.observedFrom ?? []), ...list(args.to ?? []).filter(to => to !== '*')].filter(value => value !== undefined)) if (!data.people[name]) fail(`${scenario.id}: unknown person ${name}`);
      if (args.group !== undefined && args.group !== '*' && !groups[args.group]) fail(`${scenario.id}: unknown group ${args.group}`);
    }
  }
  return data;
}

/** The replay in segments: the IDs of each segment (`segment`, 1 when not given), in file order, the segments in
 * ascending order, only those with a scenario in `only` (every ID of which must be known). Before each segment the
 * staging agent resets the world as it does before a replay (deploy/staging/staging-agent.py `scenarios`): one replay
 * uses up the day's maintenance batches, and a later segment starts with them unused. */
export function scenarioSegments(data, only = null) {
  const known = new Set(data.scenarios.map(scenario => scenario.id));
  if (only && (!only.length || only.some(id => !known.has(id)))) fail('unknown scenario in --only');
  const selected = data.scenarios.filter(scenario => !only || only.includes(scenario.id)), numbers = [...new Set(selected.map(scenario => scenario.segment ?? 1))].sort((a, b) => a - b);
  return numbers.map(number => selected.filter(scenario => (scenario.segment ?? 1) === number).map(scenario => scenario.id));
}

/** Is `earlier` (message hashes of one request) a prefix of `later`? */
const extends_ = (later, earlier) => earlier.length <= later.length && earlier.every((hash, index) => later[index] === hash);
/** Did the history only lose its oldest messages between two requests (system message apart)? */
const trimmed = (later, earlier) => { for (let k = 1; k < earlier.length - 1; k++) if (extends_(later.slice(1), earlier.slice(1 + k))) return true; return false; };
/** The logged model requests of this scenario whose typed text contains `userText`, with the fields the prefix steps need. */
function requestsOf(run, ctx, userText) {
  const requests = run.modelLog(ctx).filter(entry => entry.stream && entry.userText.includes(userText));
  if (!requests.length) fail(`the model never received ${JSON.stringify(userText)}`);
  if (!requests.every(entry => Array.isArray(entry.hashes) && entry.hashes.length > 1 && Array.isArray(entry.notes) && Number.isInteger(entry.turns) && typeof entry.system === 'string')) fail('the model request log lacks hashes/notes/turns/system');
  return requests;
}

// A 1x1 PNG: what the content service would send the gateway after shrinking a real picture.
const MOCK_IMAGE = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
/** Today's usage rows by capability (operator GET /usage). */
const usageRows = async run => Object.fromEntries((await run.operator('GET', '/usage')).rows.map(row => [row.id, row]));
/** One hour of the Beijing day (`{ from, to }`, `HH:MM`) starting on the hour 6 hours after `now` (22:00 when that
 * hour would run past midnight): the window of her one wake-up a day while a replay runs. */
export const awayWindow = now => {
  const hour = Math.floor((now + (8 + 6) * 3600000) / 3600000) % 24, from = Math.min(hour, 22), clock = h => `${String(h).padStart(2, '0')}:00`;
  return { from: clock(from), to: clock(from + 1) };
};
/** The two centres of her night (`{ sleepAt, wakeAt }`, `HH:MM` Beijing) for a replay. `away`: a 2-hour night beginning
 * on the hour 9 hours after `now` (her one wake-up, awayWindow, is 6 hours away), so that she sleeps through no replay
 * (moved by up to half an hour either way, it still begins hours from now). Otherwise a night she is in now: it began
 * an hour ago and ends in three, so that its random moves keep `now` inside it. */
export const nightWindow = (now, away) => {
  const minute = Math.floor((now + 8 * 3600000) / 60000) % 1440;
  const clock = value => { const m = (value % 1440 + 1440) % 1440; return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };
  const from = away ? Math.floor(minute / 60) * 60 + 9 * 60 : minute - 60;
  return { sleepAt: clock(from), wakeAt: clock(from + (away ? 120 : 240)) };
};
/** A time (ms) as a timed task's `at` (`at`: YYYY-MM-DDTHH:MM+08:00) or its Beijing day (`day`). */
export const timedPlaceholder = (form, at) => { const text = new Date(at + 8 * 3600000).toISOString(); return form === 'at' ? text.slice(0, 16) + '+08:00' : text.slice(0, 10); };
const includes = (text, { contains, absent }) => (contains === undefined || text.includes(contains)) && (absent === undefined || !text.includes(absent));

/** Step implementations. `run` is the Runner; `ctx` is per-scenario state. */
async function provenance(run, item, person, { source, verbatim = true }) {
  const { sources } = await run.operator('GET', '/memory/sources?id=' + encodeURIComponent(item.id));
  if (item.personId !== run.personId(person) || item.visibility !== 'private' || sources.length !== 1 || sources[0].role !== 'user' || sources[0].id !== item.evidence?.observationId) fail(`the memory of ${person} is not a private item traced to one observation of that person's own words`);
  if (source !== undefined && !sources[0].text.includes(source)) fail(`the memory of ${person} is not traced to the observation containing ${JSON.stringify(source)}`);
  const quoted = typeof item.evidence.quote === 'string' && sources[0].text.includes(item.evidence.quote);
  if (verbatim ? !quoted || item.evidence.quoteVerbatim !== undefined : quoted || item.evidence.quoteVerbatim !== false) fail(`the quote of the memory of ${person} is ${verbatim ? 'not verbatim in its observation, or is marked as not verbatim' : 'not marked as not verbatim'}`);
}

/** The second channel's names for a person: the account is the person's MOCK- name (fake-channel.mjs). */
const mockActor = name => `mock:user:${name}`, mockStream = name => `mock:private:${name}`;
const mock = (run, method, route, body) => typeof run.mock === 'function' ? run.mock(method, route, body) : fail('this replay has no second channel (--mock-control)');
/** WeChat: a person's conversation there is that of their remark code; the screen driver's control socket. */
const wechatStream = code => `wechat:private:${code}`;
const wechat = (run, method, route, body) => typeof run.wechat === 'function' ? run.wechat(method, route, body) : fail('this replay has no WeChat (--wechat-control)');
/** Does a scenario need WeChat (any `wechat*` step)? */
export const usesWeChat = scenario => [...scenario.steps, ...(scenario.finally ?? [])].some(step => Object.keys(step ?? {})[0]?.startsWith('wechat'));

/** The active memory item of `person` (any page of the operator listing) that mentions `contains`, or undefined. */
async function memoryOf(run, person, contains) {
  const label = await run.personLabel(person);
  return (await run.memoryPages(`person=${label}&`)).flatMap(page => page.items).find(item => item.status === 'active' && [item.key, item.value, item.summary, item.text].filter(Boolean).join(' ').includes(contains));
}
/** Pause, forget `ids` as previewed, wait until every service confirmed the cleanup, resume. */
async function forgetIds(run, entityId, ids, preview) {
  await run.setPaused(true);
  await run.operator('POST', '/memory/forget', { entityId, ids, expectedMemoryEpoch: preview.memoryEpoch });
  await run.poll(async () => !(await run.operator('GET', '/memory/cleanup/status')).jobs.some(job => job.status === 'pending'), 90000, 'the services did not all confirm the cleanup');
  await STEPS.resume(run);
}
export const STEPS = {
  /** Group chat (the fake OneBot's groups, set from the scenario file's `groups` when the replay starts).
   * `groupEnable` / `groupDisable`: the owner's switch on the console (operator POST /groups/enable, /groups/disable).
   * After enabling, the step waits until the bridge has reported the group's roster (Authority has member rows).
   * `expect: "refused"`: enabling must be refused (409) and the group stay as it was. */
  async groupEnable(run, _ctx, { group, expect = 'ok' }) {
    const body = { capabilityId: 'qq', groupId: run.groupId(group) }, state = async () => (await run.operator('GET', '/groups')).groups.find(row => row.groupId === body.groupId)?.state ?? 'none';
    if (expect === 'refused') {
      const before = await state();
      let refused = false;
      try { await run.operator('POST', '/groups/enable', body); } catch (error) { if (!/ -> 409 /.test(error.message + ' ')) throw error; refused = true; }
      if (!refused || await state() !== before) fail(`enabling ${group} was not refused`);
      return;
    }
    await run.operator('POST', '/groups/enable', body);
    await run.poll(async () => { const row = (await run.operator('GET', '/groups')).groups.find(item => item.groupId === body.groupId); return row?.state === 'enabled' && row.members > 0; }, 30000, `the bridge never reported who is in ${group}`);
  },
  async groupDisable(run, _ctx, { group }) {
    const value = await run.operator('POST', '/groups/disable', { capabilityId: 'qq', groupId: run.groupId(group) });
    if (value.groups.find(row => row.groupId === run.groupId(group))?.state !== 'disabled') fail(`${group} is not disabled`);
  },
  /** The other names she answers to in a group (operator POST /groups/settings). */
  async groupNames(run, _ctx, { names }) { await run.operator('POST', '/groups/settings', { callNames: names }); },
  /** Somebody joins or leaves a group on the platform (the fake OneBot's roster and its notice); `sync: true` only
   * has the bridge read the roster again. The step waits `settleMs` for the bridge to report it. */
  async groupMembers(run, _ctx, { group, join, leave, sync, settleMs = 2500 }) {
    if ([join, leave, sync].filter(value => value !== undefined).length !== 1) fail('groupMembers takes one of join, leave, sync');
    // (Leaving with an account that is not in the group changes nothing there and still makes the bridge look again.)
    await run.onebot('POST', '/group-members', { group_id: run.groupId(group), ...(join ? { join: { user_id: run.qq(join), card: join } } : { leave: leave ? run.qq(leave) : '999900000098' }) });
    await run.sleep(settleMs);
  },
  /** A message in a group. `at`: whom it mentions ("self", "all", or names); `quote: "her"`: it quotes her latest
   * message in that group; `image`: one made-up picture; `anonymous`: sent anonymously. */
  async groupSay(run, ctx, { group, from, text, at = [], quote, image, anonymous }) {
    if (quote !== undefined && quote !== 'her') fail(`groupSay: unknown quote ${JSON.stringify(quote)}`);
    const quoted = quote === 'her' ? (await run.groupSent()).filter(item => item.group_id === run.groupId(group)).at(-1)?.message_id ?? fail(`groupSay: she said nothing in ${group} to quote`) : undefined;
    const said = await run.onebot('POST', '/group-message', { group_id: run.groupId(group), user_id: run.qq(from), ...(text === undefined ? {} : { text }), at: list(at).map(target => ['self', 'all'].includes(target) ? target : run.qq(target)), ...(quoted === undefined ? {} : { reply_to: quoted }), ...(image ? { image } : {}), ...(anonymous ? { anonymous: true } : {}) });
    (ctx.groupSaid ??= new Map()).set(group, said?.message_id);
  },
  /** The next not-yet-matched message she sent to `group` must arrive and contain `contains`. `quotes: true`: it must
   * quote the latest `groupSay` of this scenario in that group; `quotes: false`: it must quote nothing. `types`: its
   * segment types, in order. Nothing may have gone to anybody's private chat in its place. */
  async expectGroupReply(run, ctx, { group, contains, absent, quotes, types, timeoutMs = 60000 }) {
    const message = await run.poll(async () => (await run.groupSent()).find(item => item.group_id === run.groupId(group) && !ctx.matched.has('g:' + item.message_id)), timeoutMs, `no message delivered to ${group}`);
    ctx.matched.add('g:' + message.message_id);
    if (!includes(message.text, { contains, absent })) fail(`${group} received ${JSON.stringify(message.text.slice(0, 80))}, expected it to ${contains !== undefined ? 'contain ' + JSON.stringify(contains) : 'lack ' + JSON.stringify(absent)}`);
    if (quotes === true && message.reply !== String(ctx.groupSaid?.get(group))) fail(`her message to ${group} quotes ${message.reply}, expected the message that called her`);
    if (quotes === false && message.reply !== null) fail(`her message to ${group} quotes a message`);
    if (types !== undefined && JSON.stringify(message.types) !== JSON.stringify(types)) fail(`her message to ${group} has the segments ${JSON.stringify(message.types)}, expected ${JSON.stringify(types)}`);
  },
  /** After `afterMs`, nothing unmatched may have been sent to `group` (a name or "*": any group). */
  async expectGroupSilence(run, ctx, { group = '*', afterMs = 4000 }) {
    await run.sleep(afterMs);
    const extra = (await run.groupSent()).filter(item => !ctx.matched.has('g:' + item.message_id) && (group === '*' || item.group_id === run.groupId(group)));
    if (extra.length) fail(`expected silence in ${group}, but a group received ${JSON.stringify(extra[0].text.slice(0, 80))}`);
  },
  /** Group sends that got no receipt during this scenario: exactly `count`, all to `group`. */
  async expectGroupLostSends(run, _ctx, { group, count, timeoutMs = 60000 }) {
    let lost = [];
    const exact = () => lost.length === count && lost.every(item => item.group_id === run.groupId(group));
    try { await run.poll(async () => { lost = (await run.onebot('GET', '/groups')).groupLost; return exact(); }, timeoutMs, 'timeout'); } catch (error) { if (error.message !== 'timeout') throw error; fail(`${lost.length} group send(s) went without a receipt, expected ${count} to ${group}`); }
  },
  /** The group's conversation in Authority (operator GET /conversations). `bound: false`: there is none.
   * `noteGroupMessages` remembers how many lines it holds; `expectGroupMessages` waits until exactly `added` more are
   * there (and, after `holdMs`, still exactly that many). */
  async expectGroupConversation(run, _ctx, { group, bound, enabled }) {
    const row = (await run.operator('GET', '/conversations')).find(item => item.streamId === run.groupStream(group));
    if (Boolean(row) !== bound) fail(`${group}: conversation bound=${Boolean(row)}, expected ${bound}`);
    if (row && (row.group !== true || row.audience !== 'shared' || row.owner !== false)) fail(`${group} is not listed as a group conversation that is nobody's`);
    if (row && enabled !== undefined && row.enabled !== enabled) fail(`${group}: enabled=${row.enabled}, expected ${enabled}`);
  },
  async noteGroupMessages(run, ctx, { group }) { (ctx.groupMessages ??= new Map()).set(group, await run.groupMessageCount(group)); },
  async expectGroupMessages(run, ctx, { group, added, holdMs = 1500, timeoutMs = 15000 }) {
    const base = ctx.groupMessages?.get(group) ?? fail('expectGroupMessages needs a noteGroupMessages before it');
    await run.poll(async () => await run.groupMessageCount(group) >= base + added, timeoutMs, `${group} gained ${await run.groupMessageCount(group) - base} recorded line(s), expected ${added}`);
    await run.sleep(holdMs);
    const actual = await run.groupMessageCount(group) - base;
    if (actual !== added) fail(`${group} gained ${actual} recorded line(s), expected ${added}`);
  },
  /** The tools the model was offered for the run whose typed text contains `userText`: exactly `names` (in any order). */
  async expectTools(run, ctx, { userText, names }) {
    const requests = run.modelLog(ctx).filter(entry => entry.stream && entry.userText.includes(userText));
    if (!requests.length) fail(`the model never received ${JSON.stringify(userText)}`);
    const wanted = JSON.stringify([...names].sort());
    for (const entry of requests) if (JSON.stringify([...(entry.tools ?? [])].sort()) !== wanted) fail(`the request for ${JSON.stringify(userText)} offers the tools ${JSON.stringify(entry.tools ?? [])}, expected ${wanted}`);
  },
  /** `times` turns in a group, each long enough to push earlier turns out of her window: before each call, lines of
   * `padFrom` (not calling her) adding up to `pad` characters, then `from` mentions her with `text` (`{n}` = the turn
   * number) and her reply is awaited. */
  async groupConverse(run, ctx, { group, from, padFrom = from, text, times, reply, pad = 3600 }) {
    for (let n = 1; n <= times; n++) {
      for (let left = pad, part = 1; left > 0; left -= 400, part++) await STEPS.groupSay(run, ctx, { group, from: padFrom, text: `MOCK-PAD ${n}-${part} ` + '。'.repeat(Math.min(400, left)) });
      await STEPS.groupSay(run, ctx, { group, from, at: ['self'], text: text.replaceAll('{n}', String(n)) + '。'.repeat(1500) });
      await STEPS.expectGroupReply(run, ctx, { group, contains: reply });
    }
  },
  /** A group digest (operator GET /memory: a machine digest bound to the group, not to a person, without a feeling)
   * whose summary contains `contains`; waits for the memory worker to write it. `covers`: one of the lines it was
   * made from must contain this text. `expectNoGroupDigest`: none of that group contains the text. */
  async expectGroupDigest(run, _ctx, { group, contains, covers, timeoutMs = 120000 }) {
    const digest = await run.poll(async () => (await run.groupDigests(group)).find(item => item.summary.includes(contains)), timeoutMs, `Authority has no digest of ${group} containing ${JSON.stringify(contains)}`);
    if (digest.source?.machine !== 'digest' || digest.visibility !== 'private' || digest.evidence !== undefined || digest.feeling !== undefined || digest.personIsOwner || digest.personId !== 'group:' + run.groupStream(group)) fail(`the digest of ${group} is not a private machine digest of the group itself, without a feeling`);
    if (covers === undefined) return;
    const { sources } = await run.operator('GET', '/memory/sources?id=' + encodeURIComponent(digest.id));
    if (!sources.some(source => source.text.includes(covers))) fail(`the digest of ${group} is not made from a line containing ${JSON.stringify(covers)}`);
  },
  async expectNoGroupDigest(run, _ctx, { group, contains }) {
    if ((await run.groupDigests(group)).some(item => item.summary.includes(contains))) fail(`Authority still has a digest of ${group} containing ${JSON.stringify(contains)}`);
  },
  /** Forget one line said in a group the way the console does, up to the forget itself: the group digest containing
   * `contains` leads to the line containing `source`; the preview must take the digest along and retire the group's
   * conversation and the private conversation of each of `members` (people in the group), and of none of `others`.
   * Pause, forget. `expectCleanup` follows, `resume` ends it. */
  async forgetGroupLine(run, ctx, { group, contains, source, members = [], others = [] }) {
    let digest, observation;
    for (const item of (await run.groupDigests(group)).filter(entry => entry.summary.includes(contains))) {
      const found = (await run.operator('GET', '/memory/sources?id=' + encodeURIComponent(item.id))).sources.find(row => row.text.includes(source));
      if (found) { digest = item; observation = found; break; }
    }
    if (!digest) fail(`no digest of ${group} containing ${JSON.stringify(contains)} is made from a line containing ${JSON.stringify(source)}`);
    const preview = await run.operator('POST', '/memory/forget-preview', { entityId: digest.entityId, ids: [observation.id] });
    if (!preview.digestIds?.includes(digest.id) || preview.epochScope !== 'streams') fail('the forget preview does not take the group digest along, or retires every conversation');
    const affected = preview.affectedStreams.map(row => row.streamId), privateOf = name => `qq:${run.data.bot.qq}:private:${run.qq(name)}`;
    if (!affected.includes(run.groupStream(group))) fail('the forget preview does not retire the group conversation');
    for (const name of list(members)) if (!affected.includes(privateOf(name))) fail(`the forget preview does not retire the private conversation of ${name}, who is in the group`);
    for (const name of list(others)) if (affected.includes(privateOf(name))) fail(`the forget preview retires the private conversation of ${name}, who is not in the group`);
    await run.setPaused(true);
    const at = Date.now();
    const job = await run.operator('POST', '/memory/forget', { entityId: digest.entityId, ids: [observation.id], expectedMemoryEpoch: preview.memoryEpoch });
    ctx.cleanup = { id: job.id, at };
  },
  /** Nobody was admitted and nothing was remembered about anybody because of a group: the number of people Authority
   * knows is as `notePeople` found it, and no fact, intent or note mentions `absent`. */
  async notePeople(run, ctx) { ctx.people = (await run.operator('GET', '/people')).admitted; },
  async expectPeopleUnchanged(run, ctx, { absent }) {
    if (ctx.people === undefined) fail('expectPeopleUnchanged needs a notePeople before it');
    const now = (await run.operator('GET', '/people')).admitted;
    if (now !== ctx.people) fail(`Authority knows ${now} people, it knew ${ctx.people}`);
    const found = (await run.memoryPages('')).flatMap(page => page.items).find(item => item.kind !== 'digest' && [item.key, item.value, item.summary, item.text].filter(Boolean).join(' ').includes(absent));
    if (found) fail(`Authority remembers ${JSON.stringify(absent)} outside a digest`);
  },
  /** The second channel (MOCK, not QQ; deploy/staging/fake-channel.mjs). `mockFriends`: who is a friend of the bot
   * there (only a friend is admitted and answered). `mockSay`: a private message from a person's account there. */
  async mockFriends(run, _ctx, { people }) {
    for (const name of people) if (!run.data.people[name]) fail(`mockFriends: unknown person ${name}`);
    await mock(run, 'POST', '/friends', { friends: people });
  },
  async mockSay(run, ctx, { from, text }) {
    ctx.observed.set('mock:' + from, await run.messageCount(from, 'mock'));
    await mock(run, 'POST', '/message', { account: from, text });
  },
  /** The next not-yet-matched message delivered to `to` on the second channel must arrive and contain `contains`. */
  async mockExpectReply(run, ctx, { to, contains, timeoutMs = 60000 }) {
    const message = await run.poll(async () => (await mock(run, 'GET', '/state')).sent.find(item => item.account === to && !ctx.matched.has('mock:' + item.message_id)), timeoutMs, `no message delivered to ${to} on the second channel`);
    ctx.matched.add('mock:' + message.message_id);
    if (contains !== undefined && !message.text.includes(contains)) fail(`${to} received ${JSON.stringify(message.text.slice(0, 80))} on the second channel, expected it to contain ${JSON.stringify(contains)}`);
  },
  /** Nothing unmatched may have been delivered on the second channel to `to` (a name, a list or "*"). `observedFrom`:
   * first wait until Authority has recorded the last message each of these people said there, then `afterMs`. */
  async mockExpectSilence(run, ctx, { to, observedFrom = [], afterMs = 3000 }) {
    for (const name of list(observedFrom)) await run.poll(async () => await run.messageCount(name, 'mock') > (ctx.observed.get('mock:' + name) ?? -1), 30000, `the message from ${name} never reached Authority`);
    await run.sleep(afterMs);
    const extra = (await mock(run, 'GET', '/state')).sent.filter(item => !ctx.matched.has('mock:' + item.message_id) && (to === '*' || list(to).includes(item.account)));
    if (extra.length) fail(`expected silence on the second channel, but ${extra[0].account} received ${JSON.stringify(extra[0].text.slice(0, 80))}`);
  },
  /** Messages delivered to `to` on the second channel during this scenario (optionally those containing `contains`): exactly `count`. */
  async mockExpectSentCount(run, _ctx, { to, contains, count }) {
    const actual = (await mock(run, 'GET', '/state')).sent.filter(item => item.account === to && includes(item.text, { contains })).length;
    if (actual !== count) fail(`${to} received ${actual} message(s) on the second channel, expected ${count}`);
  },
  /** The second channel leaves the next `count` sends without a receipt; `mockExpectLostSends` waits until exactly
   * `count` sends towards `to` went that way during this scenario (and none to anyone else). */
  async mockLoseReceipts(run, _ctx, { count }) { await mock(run, 'POST', '/lose-receipts', { count }); },
  async mockExpectLostSends(run, _ctx, { to, count, timeoutMs = 60000 }) {
    let lost = [];
    const exact = () => lost.filter(item => item.account === to).length === count && lost.every(item => item.account === to);
    try { await run.poll(async () => { lost = (await mock(run, 'GET', '/state')).lost; return exact(); }, timeoutMs, 'timeout'); } catch (error) { if (error.message !== 'timeout') throw error; fail(`${lost.filter(item => item.account === to).length} send(s) to ${to} on the second channel went without a receipt (and ${lost.filter(item => item.account !== to).length} to others), expected ${count} (and 0)`); }
  },
  /** The operator says `from`'s account on the second channel is the person `person` (POST /people/attach, the route
   * the console uses; never a move). Afterwards that account and its private conversation are that person's. */
  async mockAttach(run, _ctx, { from, person }) {
    const personId = run.personId(person);
    const value = await run.operator('POST', '/people/attach', { capabilityId: 'mock', actorId: mockActor(from), streamId: mockStream(from), personId });
    if (value.personId !== personId || value.movedFrom !== null) fail(`attaching ${from} to ${person} answered ${JSON.stringify(value)}`);
    const listed = (await run.operator('GET', '/people')).people.filter(item => item.actors.some(actor => actor.capabilityId === 'mock' && actor.externalActorId === mockActor(from)));
    if (listed.length !== 1 || listed[0].personId !== personId) fail(`the account of ${from} on the second channel belongs to ${listed.length} people, expected exactly ${person}`);
  },
  /** Admission on the second channel = an actor binding and a private conversation there (operator /people,
   * /conversations). `as`: the person both must belong to (default: a person of that channel's own). */
  async mockExpectAdmitted(run, _ctx, { person, admitted, as = person }) {
    const people = (await run.operator('GET', '/people')).people, conversations = await run.operator('GET', '/conversations');
    const actor = people.find(item => item.actors.some(binding => binding.capabilityId === 'mock' && binding.externalActorId === mockActor(person)));
    const stream = conversations.find(item => item.capabilityId === 'mock' && item.streamId === mockStream(person));
    if (Boolean(actor) !== admitted || Boolean(stream) !== admitted) fail(`${person} on the second channel: actor bound=${Boolean(actor)}, conversation bound=${Boolean(stream)}, expected ${admitted}`);
    if (admitted && (actor.personId !== run.personId(as) || stream.personId !== run.personId(as))) fail(`${person} on the second channel is not the person ${as}`);
  },
  /** WeChat: the release's real bridge (capabilities/wechat) and its own conversation executor; the screen driver is
   * fake-driver.mjs. A person's account there is their remark code (the scenario file's `wechat`). `wechatBind`: the
   * owner's code through the operator (POST /wechat, the console's card): refused while the world runs, taken while it
   * is paused; then the world runs again and the bridge says it is configured and logged in. */
  async wechatBind(run, _ctx, { person }) {
    const ownerAccount = run.wechatCode(person);
    await run.setPaused(false);
    let refused = false;
    try { await run.operator('POST', '/wechat', { ownerAccount }); } catch (error) { if (!/ -> 409 /.test(error.message + ' ')) throw error; refused = true; }
    if (!refused) fail('POST /wechat was taken while the world ran');
    await run.setPaused(true);
    if ((await run.operator('POST', '/wechat', { ownerAccount })).configured !== true) fail('the WeChat bridge did not take the owner\'s remark code');
    await run.setPaused(false);
    await run.poll(async () => { const status = await run.operator('GET', '/wechat'); return status.configured && status.loggedIn && !status.paused; }, 15000, 'the WeChat bridge is not configured, logged in and running');
  },
  /** A text the driver read off the screen in `from`'s conversation (OCR confidence 0.95 unless given). `quote`:
   * { text, confidence } the quote block the driver read under it (DRIVER-API.md `quote`). */
  async wechatSay(run, ctx, { from, text, confidence = 0.95, quote }) {
    ctx.observed.set('wechat:' + from, await run.messageCount(from, 'wechat'));
    await wechat(run, 'POST', '/inject', { event: { account: run.wechatCode(from), kind: 'text', text, ocrConfidence: confidence, ...(quote ? { quote: { text: quote.text, ocrConfidence: quote.confidence ?? 0.95 } } : {}) } });
  },
  /** A picture or sticker (`kind` "image" or "sticker") in `from`'s conversation whose thumbnail the driver holds: a
   * made-up 1x1 PNG from `seed` (fake-onebot.mjs mockPicture; the same seed, the same bytes and mediaId). */
  async wechatSend(run, ctx, { from, kind, seed }) {
    if (!['image', 'sticker'].includes(kind) || typeof seed !== 'string' || !seed) fail(`wechatSend: kind image or sticker and a seed, not ${JSON.stringify({ kind, seed })}`);
    ctx.observed.set('wechat:' + from, await run.messageCount(from, 'wechat'));
    const mediaId = createHash('sha256').update('wechat-media\0' + seed).digest('hex').slice(0, 32);
    await wechat(run, 'POST', '/media', { mediaId, png: mockPicture(seed).toString('base64') });
    await wechat(run, 'POST', '/inject', { event: { account: run.wechatCode(from), kind, mediaId } });
  },
  /** The next not-yet-matched message the driver typed to `to` must come and contain `contains`. */
  async wechatExpectReply(run, ctx, { to, contains, timeoutMs = 60000 }) {
    const code = run.wechatCode(to);
    const message = await run.poll(async () => (await wechat(run, 'GET', '/sent')).sent.find(item => item.account === code && !ctx.matched.has('wechat:' + item.sendId)), timeoutMs, `nothing was typed to ${to} on WeChat`);
    ctx.matched.add('wechat:' + message.sendId);
    if (contains !== undefined && !message.text.includes(contains)) fail(`${to} got ${JSON.stringify(message.text.slice(0, 80))} on WeChat, expected it to contain ${JSON.stringify(contains)}`);
  },
  /** After `afterMs`, nothing unmatched was typed on WeChat to `to` (a name, a list or "*"). */
  async wechatExpectSilence(run, ctx, { to, afterMs = 3000 }) {
    await run.sleep(afterMs);
    const codes = to === '*' ? null : list(to).map(name => run.wechatCode(name));
    const extra = (await wechat(run, 'GET', '/sent')).sent.filter(item => !ctx.matched.has('wechat:' + item.sendId) && (!codes || codes.includes(item.account)));
    if (extra.length) fail(`expected silence on WeChat, but ${extra[0].account} got ${JSON.stringify(extra[0].text.slice(0, 80))}`);
  },
  /** What the driver answers the next new sends: sent, failed or unknown (it never types a sendId twice). */
  async wechatSendResult(run, _ctx, { status }) { await wechat(run, 'POST', '/send-result', { status }); },
  /** The next send that asks the driver to look first finds `text` from `from` (read then) and types nothing
   * (`newer_messages`), as when the person writes again just before her reply goes out. */
  async wechatNewerOnce(run, ctx, { from, text, confidence = 0.95 }) {
    await wechat(run, 'POST', '/newer-once', { event: { account: run.wechatCode(from), kind: 'text', text, ocrConfidence: confidence } });
  },
  /** The sends asked of the driver towards `to` (those containing `contains`) during this scenario: waits until there
   * are `count`, then (after `afterMs`) there must be exactly `count`, every one typed with `status` when given. A send
   * whose answer was not `sent` asked again would be one more. */
  async wechatExpectSends(run, _ctx, { to, contains, count, status, afterMs = 0, timeoutMs = 60000 }) {
    const code = run.wechatCode(to), mine = async () => { const value = await wechat(run, 'GET', '/sent'); return { calls: value.calls.filter(item => item.account === code && includes(item.text, { contains })), typed: value.sent.filter(item => item.account === code && includes(item.text, { contains })) }; };
    let seen;
    try { await run.poll(async () => (seen = await mine()).calls.length >= count, timeoutMs, 'timeout'); } catch (error) { if (error.message !== 'timeout') throw error; }
    await run.sleep(afterMs);
    seen = await mine();
    if (seen.calls.length !== count) fail(`${seen.calls.length} send(s) to ${to} on WeChat were asked of the driver, expected ${count}`);
    if (status !== undefined && seen.typed.some(item => item.status !== status)) fail(`a send to ${to} on WeChat ended ${seen.typed.find(item => item.status !== status).status}, expected ${status}`);
  },
  /** One person's turns ran one after the other: the model was asked once for each of `userTexts` (any channel), and
   * each later request was asked only after the earlier one's answer came (its `delayMs`). */
  async expectSerialTurns(run, ctx, { userTexts }) {
    const asked = userTexts.map(text => { const found = run.modelLog(ctx).filter(entry => entry.stream && !entry.afterTool && entry.userText.includes(text)); if (found.length !== 1) fail(`the model was asked ${found.length} time(s) for ${JSON.stringify(text)}, expected 1`); return found[0]; }).sort((a, b) => a.at - b.at);
    for (let i = 1; i < asked.length; i++) if (asked[i].at < asked[i - 1].at + (asked[i - 1].delayMs ?? 0)) fail(`the turns for ${JSON.stringify(asked[i - 1].userText.slice(0, 40))} and ${JSON.stringify(asked[i].userText.slice(0, 40))} overlapped`);
  },
  /** A channel as the operator's overview lists it (GET /world `channels`): it must be there, with these values. */
  async expectChannel(run, _ctx, { id, ...expected }) {
    const listed = (await run.operator('GET', '/world')).channels.find(item => item.id === id) ?? fail(`the overview lists no channel ${id}`);
    for (const [key, value] of Object.entries(expected)) if (JSON.stringify(listed[key]) !== JSON.stringify(value)) fail(`channel ${id}: ${key} is ${JSON.stringify(listed[key])}, expected ${JSON.stringify(value)}`);
  },
  /** A private message arrives from a person (subType: OneBot sub_type, default "friend"; faces: QQ face numbers,
   * each a face segment after the text; image: { seed, as: "picture" | "sticker" | "mall", name } one made-up picture after
   * those, the same bytes for the same seed, as fake-onebot.mjs describes; quote: the message quotes "her" latest message
   * delivered to this person, or their "own" previous message said in this scenario). */
  async say(run, ctx, { from, text, subType, faces, image, quote }) {
    if (quote !== undefined && !['her', 'own'].includes(quote)) fail(`say: unknown quote ${JSON.stringify(quote)}`);
    const quoted = quote === 'her' ? (await run.sent()).filter(item => item.user_id === run.qq(from)).at(-1)?.message_id ?? fail(`say: nothing was delivered to ${from} to quote`)
      : quote === 'own' ? ctx.said?.get(from) ?? fail(`say: ${from} said nothing earlier in this scenario to quote`) : undefined;
    ctx.observed.set(from, await run.messageCount(from));
    const said = await run.onebot('POST', '/message', { user_id: run.qq(from), nickname: from, text, ...(subType ? { sub_type: subType } : {}), ...(faces ? { faces } : {}), ...(image ? { image } : {}), ...(quoted !== undefined ? { reply_to: quoted } : {}) });
    (ctx.said ??= new Map()).set(from, said?.message_id);
  },
  /** A person pokes her (QQ 戳一戳) in their private conversation: no words, a notice. */
  async pokeHer(run, _ctx, { from }) {
    await run.onebot('POST', '/poke', { user_id: run.qq(from) });
  },
  /** The next not-yet-matched message delivered to `to` must arrive and contain `contains` (in its text segments).
   * `faces`: that same message must carry exactly these QQ face numbers as face segments, in this order.
   * `image`: it must be exactly one picture and nothing else, "sticker" (sent with NapCat's `sub_type: 1`) or "picture". */
  async expectReply(run, ctx, { to, contains, faces, image, timeoutMs = 60000 }) {
    const message = await run.poll(async () => (await run.sent()).find(item => item.user_id === run.qq(to) && !ctx.matched.has(item.message_id)), timeoutMs, `no message delivered to ${to}`);
    ctx.matched.add(message.message_id);
    if (contains !== undefined && !message.text.includes(contains)) fail(`${to} received ${JSON.stringify(message.text.slice(0, 80))}, expected it to contain ${JSON.stringify(contains)}`);
    if (faces !== undefined && JSON.stringify(message.faces ?? []) !== JSON.stringify(faces)) fail(`${to} received a message with faces ${JSON.stringify(message.faces ?? [])}, expected ${JSON.stringify(faces)}`);
    if (image !== undefined) {
      if (!['sticker', 'picture'].includes(image)) fail(`expectReply: unknown image ${JSON.stringify(image)}`);
      const got = JSON.stringify(message.types ?? []) === '["image"]' && message.images?.length === 1 ? (message.images[0].subType === 1 ? 'sticker' : 'picture') : `${JSON.stringify(message.types ?? [])}`;
      if (got !== image) fail(`${to} received ${got}, expected one ${image} on its own`);
    }
  },
  /** Nothing unmatched may have been delivered to `to` (a name, a list or "*"). `observedFrom`: first wait
   * until Authority has recorded the last message said by each of these people, then `afterMs`. */
  async expectSilence(run, ctx, { to, observedFrom = [], afterMs = 3000 }) {
    for (const name of list(observedFrom)) await run.poll(async () => await run.messageCount(name) > (ctx.observed.get(name) ?? -1), 30000, `the message from ${name} never reached Authority`);
    await run.sleep(afterMs);
    const targets = to === '*' ? null : list(to).map(name => run.qq(name));
    const extra = (await run.sent()).filter(item => !ctx.matched.has(item.message_id) && (!targets || targets.includes(item.user_id)));
    if (extra.length) fail(`expected silence, but ${run.nameOf(extra[0].user_id)} received ${JSON.stringify(extra[0].text.slice(0, 80))}`);
  },
  /** Total messages delivered to `to` during this scenario (optionally only those containing `contains`). */
  async expectSentCount(run, _ctx, { to, contains, count }) {
    const actual = (await run.sent()).filter(item => item.user_id === run.qq(to) && includes(item.text, { contains })).length;
    if (actual !== count) fail(`${to} received ${actual} message(s), expected ${count}`);
  },
  /** Authority's canonical memory (operator GET /memory): `contains` waits for an active item of that
   * person; `absent` requires that none of that person's items mentions the text. */
  async expectMemory(run, _ctx, { person, contains, absent, timeoutMs = 20000 }) {
    const items = async () => (await run.operator('GET', '/memory?limit=100')).items.filter(item => item.personId === run.personId(person) && item.status === 'active').map(item => [item.key, item.value, item.summary, item.text].filter(Boolean).join(' '));
    if (contains !== undefined) await run.poll(async () => (await items()).some(text => text.includes(contains)), timeoutMs, `Authority has no memory of ${person} containing ${JSON.stringify(contains)}`);
    if (absent !== undefined && (await items()).some(text => text.includes(absent))) fail(`Authority memory of ${person} contains ${JSON.stringify(absent)}`);
  },
  /** Her intents in the operator listing (kind 'intent'): `contains` waits for one of that person's whose text has it,
   * with the `state` and `due` day given; `absent` requires that no intent of anybody has the text. */
  async expectIntent(run, _ctx, { person, contains, state = 'open', due, absent, timeoutMs = 20000 }) {
    const intents = async () => (await run.operator('GET', '/memory?limit=100')).items.filter(item => item.kind === 'intent');
    if (contains !== undefined) {
      const found = await run.poll(async () => (await intents()).find(item => item.text.includes(contains)) ?? null, timeoutMs, `Authority has no intent containing ${JSON.stringify(contains)}`);
      if (found.personId !== run.personId(person)) fail(`the intent containing ${JSON.stringify(contains)} is not ${person}'s`);
      if (found.visibility !== 'private' || found.state !== state || found.dueDate !== (due ?? null)) fail(`the intent containing ${JSON.stringify(contains)} is ${found.visibility}, ${found.state}, due ${found.dueDate}; expected private, ${state}, due ${due ?? null}`);
    }
    if (absent !== undefined && (await intents()).some(item => item.text.includes(absent))) fail(`Authority has an intent containing ${JSON.stringify(absent)}`);
  },
  /** The owner deletes one intent of `person` from the memory page (operator POST /memory/intent/delete). */
  async deleteIntent(run, _ctx, { person, contains }) {
    const listing = await run.operator('GET', '/memory?limit=100');
    const found = listing.items.find(item => item.kind === 'intent' && item.personId === run.personId(person) && item.text.includes(contains));
    if (!found) fail(`${person} has no intent containing ${JSON.stringify(contains)}`);
    await run.operator('POST', '/memory/intent/delete', { entityId: listing.entityId, id: found.id });
  },
  /** The whole request body the model was sent for the run whose typed user text contains `userText`:
   * system prompt, memory-hub note, the typed text, earlier dialogue and tool results.
   * `in: "context"` narrows it to the memory-hub note, i.e. what Authority retrieved for this run;
   * `in: "system"` to the system message (base prompt, persona and the person's standing profile). */
  async expectPrompt(run, ctx, { userText, contains, absent, in: part = 'request' }) {
    if (!['request', 'context', 'system'].includes(part)) fail(`expectPrompt: unknown part ${JSON.stringify(part)}`);
    const requests = run.modelLog(ctx).filter(entry => entry.stream && entry.userText.includes(userText));
    if (!requests.length) fail(`the model never received ${JSON.stringify(userText)}`);
    // A log entry without these fields would turn `absent` into an empty check: refuse it.
    if (!requests.every(entry => [entry.system, entry.context, entry.rest].every(value => typeof value === 'string'))) fail('the model request log lacks system/context/rest');
    const sent = entry => part === 'context' ? entry.context : part === 'system' ? entry.system : [entry.system, entry.context, entry.userText, entry.rest].join('\n');
    if (!requests.every(entry => includes(sent(entry), { contains, absent }))) fail(`the model ${part} for ${JSON.stringify(userText)} ${contains !== undefined ? 'lacks ' + JSON.stringify(contains) : 'contains ' + JSON.stringify(absent)}`);
  },
  /** Pictures the model was asked to look at during this scenario (non-streamed requests that are no consolidation,
   * search or provider call) whose question contains `contains`: exactly `count`. */
  async expectVisionRequests(run, ctx, { contains, count }) {
    const actual = run.modelLog(ctx).filter(entry => entry.stream === false && !entry.consolidation && !entry.search && !entry.provider && typeof entry.userText === 'string' && entry.userText.includes(contains)).length;
    if (actual !== count) fail(`the model was asked to look at ${actual} picture(s) with ${JSON.stringify(contains)}, expected ${count}`);
  },
  /** The video capability's cookies as the console shows them (operator GET /runtime): their `state`, whether there is
   * a last success (`lastSuccess`: true/false) and `suspectedExpired`; never anything of the cookies themselves. */
  async expectVideoCookie(run, _ctx, { state, lastSuccess, suspectedExpired }) {
    const runtime = await run.operator('GET', '/runtime'), cookie = runtime?.video?.cookie;
    if (!cookie) fail('the runtime status says nothing about the video capability');
    if (/Netscape|MOCK-STAGING-COOKIE/.test(JSON.stringify(runtime))) fail('the runtime status carries the cookies themselves');
    const seen = { state: cookie.state, lastSuccess: cookie.lastSuccessAt !== null, suspectedExpired: cookie.suspectedExpired };
    const wanted = { state, lastSuccess: lastSuccess ?? seen.lastSuccess, suspectedExpired: suspectedExpired ?? seen.suspectedExpired };
    if (JSON.stringify(seen) !== JSON.stringify(wanted)) fail(`the video cookies are ${JSON.stringify(seen)}, expected ${JSON.stringify(wanted)}`);
  },
  async expectNoModelCall(run, ctx, { userText }) {
    if (run.modelLog(ctx).some(entry => entry.userText.includes(userText))) fail(`the model received ${JSON.stringify(userText)}`);
  },
  /** `times` turns with one person, one at a time: `text` is said (`{n}` = the turn number) and the reply
   * awaited (without `reply` nothing is awaited: the day's cap stops replies). `pad`: that many filler characters
   * are appended, to make runs of a known size. */
  async converse(run, ctx, { from, text, times, reply, pad = 0 }) {
    for (let n = 1; n <= times; n++) {
      await STEPS.say(run, ctx, { from, text: text.replaceAll('{n}', String(n)) + '。'.repeat(pad) });
      if (reply !== undefined) await STEPS.expectReply(run, ctx, { to: from, contains: reply });
    }
  },
  /** Injection trace (operator GET /memory/trace) against what the model was really sent, for the run whose
   * typed text contains `userText`: the newest trace of `person` recorded before that model request. The
   * memory-hub note must carry exactly one memory line per traced ID, and the content of every traced ID
   * (read back from operator GET /memory). `contains` / `absent`: about the content of the traced items. */
  async expectTrace(run, ctx, { person, userText, contains, absent }) {
    const entry = run.modelLog(ctx).find(item => item.stream && !item.afterTool && item.userText.includes(userText));
    if (!entry) fail(`the model never received ${JSON.stringify(userText)}`);
    if (typeof entry.context !== 'string' || !Number.isFinite(entry.at)) fail('the model request log lacks context/at');
    const label = await run.personLabel(person), response = await run.operator('GET', `/memory/trace?person=${label}&limit=400`);
    const leaked = [run.data.bot, ...Object.values(run.data.people)].find(account => JSON.stringify(response).includes(account.qq));
    if (leaked) fail(`the trace contains the account number ${leaked.qq}`);
    const trace = response.traces.find(item => item.at <= entry.at);
    if (!trace) fail(`no injection trace of ${person} before the model request for ${JSON.stringify(userText)}`);
    const count = text => (text.match(/^\{"content":.*$/gm) ?? []).length;
    const ids = trace.sections.flatMap(section => section.ids), lines = count(entry.context);
    if (ids.length !== lines) fail(`the trace lists ${ids.length} injected item(s), the model context carries ${lines} memory line(s)`);
    // The standing profile is traced apart: its items are in the system message, not in the note.
    const profile = trace.profile ?? [];
    if (trace.profile !== undefined) {
      if (typeof entry.system !== 'string') fail('the model request log lacks system');
      if (profile.length !== count(entry.system)) fail(`the trace lists ${profile.length} profile item(s), the system message carries ${count(entry.system)} line(s)`);
    }
    const known = new Map((await run.memoryPages('')).flatMap(page => page.items).map(item => [item.id, item]));
    const texts = [...ids.map(id => [id, entry.context, 'context']), ...profile.map(id => [id, entry.system, 'system message'])].map(([id, sent, where]) => {
      const item = known.get(id);
      if (!item) fail(`traced item ${id} is not in Authority's memory listing`);
      const content = item.attribution === 'reported' ? `${item.key}: ${item.value}` : item.summary ?? item.text;
      // Memory lines are JSON: compare the content as it is written inside one.
      if (!sent.includes(JSON.stringify(content).slice(1, -1))) fail(`the model ${where} lacks the traced item ${JSON.stringify(content.slice(0, 80))}`);
      return content;
    });
    if (contains !== undefined && !texts.some(text => text.includes(contains))) fail(`no traced item of ${person} contains ${JSON.stringify(contains)}`);
    if (absent !== undefined && texts.some(text => text.includes(absent))) fail(`a traced item of ${person} contains ${JSON.stringify(absent)}`);
  },
  /** Owner filter and paging of operator GET /memory (what the console memory page reads): `person`'s items,
   * `pageSize` a page, until at least `atLeast` exist. The first page must be full and not the last, no item
   * may repeat, every item must be that person's, and the filtered pages must be exactly that person's part
   * of the unfiltered listing, which must also hold someone else's items. */
  async expectMemoryPages(run, _ctx, { person, atLeast, pageSize = 50, timeoutMs = 60000 }) {
    const label = await run.personLabel(person), count = pages => pages.reduce((sum, page) => sum + page.items.length, 0);
    const pages = await run.poll(async () => { const read = await run.memoryPages(`person=${label}&`, pageSize); return count(read) >= atLeast ? read : null; }, timeoutMs, `Authority has fewer than ${atLeast} memory items of ${person}`);
    const items = pages.flatMap(page => page.items), ids = new Set(items.map(item => item.id));
    if (pages.length < 2 || pages[0].items.length !== pageSize) fail(`expected a full first page of ${pageSize} and a later page, got ${pages.map(page => page.items.length).join('+')}`);
    if (ids.size !== items.length) fail('an item was listed on two pages');
    const foreign = items.find(item => item.personId !== run.personId(person) || item.personLabel !== label);
    if (foreign) fail(`the listing filtered to ${person} returned an item of ${foreign.personLabel}`);
    const everything = (await run.memoryPages('')).flatMap(page => page.items), own = everything.filter(item => item.personId === run.personId(person));
    if (own.length === everything.length) fail('nobody else has memory: the filter was not exercised');
    if (own.length !== items.length || own.some(item => !ids.has(item.id))) fail(`the filtered pages hold ${items.length} item(s), the unfiltered listing has ${own.length} of ${person}`);
  },
  /** Stable prefix, over the requests whose typed text contains `userText` (at least `minRequests`, in order):
   * the system message carries no revision counter and no clock time; a tool continuation is its run's
   * first request plus new messages; and the first request of the next run is the previous request plus
   * new messages. A batch trim legitimately breaks that once in a while: at most `trims` of the run-to-run
   * steps may instead have only lost the oldest messages. */
  async expectStablePrefix(run, ctx, { userText, minRequests = 4, trims = 1 }) {
    const requests = requestsOf(run, ctx, userText);
    if (requests.length < minRequests) fail(`only ${requests.length} model request(s) for ${JSON.stringify(userText)}, expected at least ${minRequests}`);
    const volatile = requests.find(entry => /revision=|\d{4}-\d\d-\d\dT\d\d:\d\d/.test(entry.system));
    if (volatile) fail(`the system message for ${JSON.stringify(volatile.userText.slice(0, 40))} carries a revision or a clock time`);
    let continuations = 0, cuts = 0;
    for (let i = 1; i < requests.length; i++) {
      const earlier = requests[i - 1], later = requests[i], what = `request ${i + 1} (${JSON.stringify(later.userText.slice(0, 40))})`;
      if (extends_(later.hashes, earlier.hashes) && later.hashes.length > earlier.hashes.length) { if (later.afterTool) continuations++; continue; }
      if (later.afterTool) fail(`${what} is a tool continuation but does not start with the request before it`);
      if (!trimmed(later.hashes, earlier.hashes)) fail(`${what} does not start with the request before it`);
      if (++cuts > trims) fail(`${what}: the history start moved ${cuts} times in ${requests.length} requests`);
    }
    if (!continuations) fail('no tool continuation was replayed: the prefix inside a run was not exercised');
  },
  /** Batch trim, over the first request of each run whose typed text contains `userText`: the start of the
   * replayed history moves only `minMoves`..`maxMoves` times, every move drops at least two runs at once
   * and is at least `minGap` runs after the previous one; between moves every request starts with the one before. */
  async expectBatchTrim(run, ctx, { userText, minMoves, maxMoves, minGap = 3 }) {
    const requests = requestsOf(run, ctx, userText).filter(entry => !entry.afterTool), moves = [];
    for (let i = 1; i < requests.length; i++) {
      const earlier = requests[i - 1], later = requests[i];
      if (later.hashes[1] === earlier.hashes[1]) {
        if (!extends_(later.hashes, earlier.hashes)) fail(`run ${i + 1} kept its history start but does not start with the request before it`);
        continue;
      }
      if (!trimmed(later.hashes, earlier.hashes)) fail(`run ${i + 1}: the history changed otherwise than by losing its oldest runs`);
      if (later.turns > earlier.turns - 1) fail(`run ${i + 1} dropped ${earlier.turns + 1 - later.turns} run(s): not a batch`);
      if (moves.length && i - moves.at(-1) < minGap) fail(`the history start moved at runs ${moves.at(-1) + 1} and ${i + 1}: less than ${minGap} runs apart`);
      moves.push(i);
    }
    if (moves.length < minMoves || moves.length > maxMoves) fail(`the history start moved ${moves.length} time(s) in ${requests.length} runs, expected ${minMoves}..${maxMoves}`);
  },
  /** Earlier turns replayed with the run whose typed text contains `userText` (user messages before it). */
  async expectHistory(run, ctx, { userText, minEarlier = 0, maxEarlier = Infinity }) {
    for (const entry of requestsOf(run, ctx, userText)) if (entry.turns - 1 < minEarlier || entry.turns - 1 > maxEarlier) fail(`${entry.turns - 1} earlier turn(s) were replayed with ${JSON.stringify(userText)}, expected ${minEarlier}..${maxEarlier}`);
  },
  /** In every request for the run whose typed text contains `userText`, exactly one memory-hub note of the
   * whole replayed window (the newest one included) carries `contains`. */
  async expectInjectedOnce(run, ctx, { userText, contains }) {
    for (const entry of requestsOf(run, ctx, userText)) {
      const carrying = entry.notes.filter(note => note.includes(contains)).length;
      if (carrying !== 1) fail(`${carrying} memory-hub note(s) in the request for ${JSON.stringify(userText)} carry ${JSON.stringify(contains)}, expected exactly 1`);
    }
  },
  /** Of the runs during this scenario whose typed text contains `userText`, exactly one was given a memory-hub note
   * (its own, the newest) that carries `contains`, whatever the replayed window still holds of it. */
  async expectNotedOnce(run, ctx, { userText, contains }) {
    const runs = requestsOf(run, ctx, userText).filter(entry => !entry.afterTool);
    if (!runs.every(entry => typeof entry.context === 'string')) fail('the model request log lacks context');
    const carrying = runs.filter(entry => entry.context.includes(contains)).length;
    if (carrying !== 1) fail(`${carrying} run(s) with ${JSON.stringify(userText)} were given a memory-hub note carrying ${JSON.stringify(contains)}, expected exactly 1`);
  },
  /** Pin the active memory item of `person` that mentions `contains` (operator POST /memory/retention). */
  async pinMemory(run, _ctx, { person, contains, timeoutMs = 20000 }) {
    const mentions = item => item.personId === run.personId(person) && item.status === 'active' && [item.key, item.value, item.summary, item.text].filter(Boolean).join(' ').includes(contains);
    const item = await run.poll(async () => (await run.operator('GET', '/memory?limit=100')).items.find(mentions), timeoutMs, `Authority has no memory of ${person} containing ${JSON.stringify(contains)}`);
    await run.operator('POST', '/memory/retention', { entityId: item.entityId, id: item.id, pinned: true });
  },
  /** Edit the persona through the operator route the console uses; `restorePersona` puts the old values back. */
  async setPersona(run, ctx, { patch }) {
    const { persona } = await run.operator('GET', '/world');
    ctx.persona ??= Object.fromEntries(Object.keys(patch).map(key => [key, persona.value[key]]));
    await run.operator('POST', '/persona', { patch, expectedRevision: persona.revision });
  },
  async restorePersona(run, ctx) {
    if (!ctx.persona) return;
    const { persona } = await run.operator('GET', '/world');
    await run.operator('POST', '/persona', { patch: ctx.persona, expectedRevision: persona.revision });
    ctx.persona = undefined;
  },
  /** Admission = an actor binding and a private conversation in Authority (operator /people, /conversations). */
  async expectAdmitted(run, _ctx, { person, admitted }) {
    const people = (await run.operator('GET', '/people')).people, conversations = await run.operator('GET', '/conversations');
    const actor = people.some(item => item.actors.some(binding => binding.externalActorId.endsWith(':user:' + run.qq(person))));
    const stream = conversations.some(item => item.streamId.endsWith(':private:' + run.qq(person)));
    if (actor !== admitted || stream !== admitted) fail(`${person}: actor bound=${actor}, conversation bound=${stream}, expected ${admitted}`);
  },
  /** A machine digest of `person` (operator GET /memory: kind "digest", marked as machine-written, private, no
   * evidence) whose summary contains `contains`; waits for the memory worker to write it. `covers`: one of the
   * observations it was derived from (operator GET /memory/sources) must contain this text. */
  async expectDigest(run, _ctx, { person, contains, covers, timeoutMs = 90000 }) {
    const digest = await run.poll(async () => (await run.digests(person)).find(item => item.summary.includes(contains)), timeoutMs, `Authority has no digest of ${person} containing ${JSON.stringify(contains)}`);
    if (digest.personId !== run.personId(person) || digest.source?.machine !== 'digest' || digest.visibility !== 'private' || digest.evidence !== undefined) fail(`the digest of ${person} is not a private machine digest without evidence`);
    if (covers === undefined) return;
    const { sources } = await run.operator('GET', '/memory/sources?id=' + encodeURIComponent(digest.id));
    if (sources.length !== digest.derivedFrom.length || !sources.some(source => source.text.includes(covers))) fail(`the digest of ${person} is not derived from an observation containing ${JSON.stringify(covers)}`);
  },
  async expectNoDigest(run, _ctx, { person, contains }) {
    if ((await run.digests(person)).some(item => item.summary.includes(contains))) fail(`Authority still has a digest of ${person} containing ${JSON.stringify(contains)}`);
  },
  /** A fact of `person` that consolidation extracted (marked "extracted") whose value contains `contains`, with
   * the provenance of `expectProvenance` (`source`, `verbatim`). */
  async expectExtracted(run, _ctx, { person, contains, source, verbatim, timeoutMs = 30000 }) {
    const label = await run.personLabel(person);
    const fact = await run.poll(async () => (await run.memoryPages(`person=${label}&`)).flatMap(page => page.items).find(item => item.type === 'facts' && item.status === 'active' && item.source?.machine === 'extracted' && String(item.value).includes(contains)), timeoutMs, `Authority has no extracted fact of ${person} containing ${JSON.stringify(contains)}`);
    await provenance(run, fact, person, { source, verbatim });
  },
  /** The active memory item of `person` that mentions `contains` is private, that person's, and traced to exactly
   * one observation of that person's own words (operator GET /memory/sources); `source`: text that observation
   * must contain. Its quote is in that observation and the item is unmarked, or with `verbatim: false` the quote
   * is not in it and the item carries the non-verbatim mark. */
  async expectProvenance(run, _ctx, { person, contains, source, verbatim, timeoutMs = 20000 }) {
    const mentions = item => item.personId === run.personId(person) && item.status === 'active' && [item.key, item.value, item.summary, item.text].filter(Boolean).join(' ').includes(contains);
    const item = await run.poll(async () => (await run.operator('GET', '/memory?limit=100')).items.find(mentions), timeoutMs, `Authority has no memory of ${person} containing ${JSON.stringify(contains)}`);
    await provenance(run, item, person, { source, verbatim });
  },
  /** The consolidation requests the model was sent during this scenario (the fake model logs their whole input).
   * `contains` selects them: at least one, or exactly `count`; none of the selected may contain `absent`.
   * `afterMs`: wait first, to give an unwanted request the time to happen. */
  async expectConsolidationInput(run, ctx, { contains, absent, count, afterMs = 0 }) {
    await run.sleep(afterMs);
    const requests = run.modelLog(ctx).filter(entry => entry.consolidation === true);
    if (!requests.every(entry => typeof entry.maintenance === 'string' && entry.stream === false)) fail('the model request log lacks the consolidation input');
    const selected = requests.filter(entry => entry.maintenance.includes(contains));
    if (count === undefined ? !selected.length : selected.length !== count) fail(`${selected.length} consolidation request(s) contain ${JSON.stringify(contains)}, expected ${count ?? 'at least 1'}`);
    if (absent !== undefined && selected.some(entry => entry.maintenance.includes(absent))) fail(`a consolidation request containing ${JSON.stringify(contains)} also contains ${JSON.stringify(absent)}`);
  },
  /** The owner puts `person` on the open diary's list or takes them off it (operator POST /diary/open/listed, the
   * route the console uses). The person must already be known to Authority. */
  async openDiaryList(run, _ctx, { person, listed }) {
    const value = await run.operator('POST', '/diary/open/listed', { personId: run.personId(person), listed });
    if (value.people.find(row => row.personId === run.personId(person))?.listed !== listed) fail(`${person} is ${listed ? 'not on' : 'still on'} the open diary list`);
  },
  /** Exactly one open diary (operator GET /memory) whose text contains `contains`: written for `person` and nobody
   * else, of a Beijing day, carrying the persona card it was written under. */
  async expectOpenDiary(run, _ctx, { person, contains, timeoutMs = 90000 }) {
    const found = await run.poll(async () => { const diaries = (await run.diaries()).filter(diary => diary.text.includes(contains)); return diaries.length ? diaries : null; }, timeoutMs, `Authority has no diary containing ${JSON.stringify(contains)}`);
    if (found.length !== 1 || found[0].kind !== 'open') fail(`the diaries containing ${JSON.stringify(contains)} are ${JSON.stringify(found.map(diary => diary.kind))}, expected one open diary`);
    if (found[0].personLabel !== await run.personLabel(person)) fail(`the open diary is not ${person}'s`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(found[0].day)) fail('the open diary is not of a Beijing day');
    if (typeof found[0].cardId !== 'string' || !found[0].cardId) fail('the open diary does not carry its persona card');
    if (JSON.stringify(found[0]).includes(run.qq(person))) fail('the listing of the open diary carries an account number');
  },
  /** The open diary requests the model was sent during this scenario (the fake model logs their whole input).
   * `contains` selects them: at least one, or exactly `count`. Each selected one must contain no `absent` (a text or
   * a list), hold a day, the persona and digests only (no notes, no earlier diary, no person label), and carry no
   * account number. Neither old automatic diary task (private diary, public draft) may have been requested at all.
   * `afterMs`: wait first, to give an unwanted request the time to happen. */
  async expectOpenDiaryInput(run, ctx, { contains, absent, count, afterMs = 0 }) {
    await run.sleep(afterMs);
    const log = run.modelLog(ctx);
    if (log.some(entry => entry.stream === false && typeof entry.system === 'string' && entry.system.startsWith('你为一个独立实体维护日记'))) fail('an old automatic diary task (private diary or public draft) was requested');
    const requests = log.filter(entry => entry.openDiary === true);
    if (!requests.every(entry => typeof entry.maintenance === 'string' && entry.stream === false)) fail('the model request log lacks the open diary input');
    const selected = requests.filter(entry => entry.maintenance.includes(contains));
    if (count === undefined ? !selected.length : selected.length !== count) fail(`${selected.length} open diary request(s) contain ${JSON.stringify(contains)}, expected ${count ?? 'at least 1'}`);
    for (const entry of selected) {
      for (const text of list(absent ?? [])) if (entry.maintenance.includes(text)) fail(`an open diary request containing ${JSON.stringify(contains)} also contains ${JSON.stringify(text)}`);
      const leaked = Object.values(run.data.people).find(person => entry.maintenance.includes(person.qq));
      if (leaked) fail(`an open diary request contains the account number ${leaked.qq}`);
      const input = JSON.parse(entry.maintenance);
      if (Object.keys(input).sort().join() !== 'day,digests,persona') fail(`an open diary request holds ${Object.keys(input).join()}, expected day, persona and digests only`);
      if (!input.digests.length || input.digests.some(row => row.person !== undefined) || /\bp-[0-9a-f]{6}\b/.test(entry.maintenance)) fail('an open diary request names a person');
      if (!entry.system.startsWith('这是你写给这个人看的日记。')) fail('an open diary request does not say what the diary is for');
    }
  },
  /** `from` sends exactly "日记口令" in their private chat. `listed: true`: the next message delivered to them holds
   * a passcode (remembered for `readDiary`); `listed: false`: it says no diary is written for them, and holds none.
   * Either way the bridge answered by itself: Authority recorded neither the request nor the answer, and no model
   * request of this scenario contains the phrase or the passcode. */
  async askDiaryCode(run, ctx, { from, listed, timeoutMs = 30000 }) {
    await STEPS.noteMessages(run, ctx, { person: from });
    const requests = run.modelLog(ctx).filter(entry => entry.stream).length;
    await run.onebot('POST', '/message', { user_id: run.qq(from), nickname: from, text: '日记口令' });
    const message = await run.poll(async () => (await run.sent()).find(item => item.user_id === run.qq(from) && !ctx.matched.has(item.message_id)), timeoutMs, `no message delivered to ${from}`);
    ctx.matched.add(message.message_id);
    const code = /^你的日记口令是：([a-z0-9]{8})\n/.exec(message.text)?.[1];
    if (listed ? !code : message.text !== '还没有给你写日记。') fail(`${from} received ${JSON.stringify(message.text.replace(/[a-z0-9]{8}/, '********').slice(0, 80))}, expected ${listed ? 'a passcode' : 'to be told there is no diary'}`);
    if (listed) (ctx.diaryCodes ??= new Map()).set(from, code);
    await run.sleep(1500);
    await STEPS.expectMessages(run, ctx, { person: from, added: 0, timeoutMs: 1000 });
    // The memory worker may be asking the model for something of its own meanwhile; no chat run may have started.
    const log = run.modelLog(ctx);
    if (log.filter(entry => entry.stream).length !== requests) fail(`${log.filter(entry => entry.stream).length - requests} chat request(s) were made while ${from} asked for the passcode`);
    if (log.some(entry => JSON.stringify(entry).includes('日记口令') || code && JSON.stringify(entry).includes(code))) fail('a model request contains the passcode phrase or the passcode');
  },
  /** The room page's notebook (its server's POST /diary), with the passcode `as` was given by `askDiaryCode`
   * (`stale: true`: a passcode that person was given earlier and has since replaced). `contains`: the diaries it
   * opens include one with that text, and none holds any `absent` (a text or a list). Without `contains` the
   * passcode must open nothing: the same empty 404 as a made-up one. */
  async readDiary(run, ctx, { as, contains, absent, stale = false }) {
    if (typeof run.room !== 'function') fail('this replay has no room page (--room-port)');
    const code = (stale ? ctx.staleDiaryCodes : ctx.diaryCodes)?.get(as) ?? fail(`readDiary: ${as} was given no ${stale ? 'earlier ' : ''}passcode in this scenario`);
    const answer = await run.room(code);
    if (contains === undefined) {
      // Asked once a scenario: the page's server limits the attempts of one client.
      const unknown = ctx.unknownDiaryCode ??= await run.room('zzzzzzzz');
      if (unknown.status !== 404 || unknown.text !== '{}') fail(`a made-up passcode was answered ${unknown.status} ${unknown.text.slice(0, 40)}`);
      if (answer.status !== unknown.status || answer.text !== unknown.text) fail(`the passcode of ${as} was answered ${answer.status}, expected the same answer as a made-up one`);
      return;
    }
    if (answer.status !== 200) fail(`the passcode of ${as} was answered ${answer.status}`);
    const diaries = JSON.parse(answer.text).diaries;
    if (!diaries.some(diary => diary.text.includes(contains))) fail(`the notebook of ${as} has no diary containing ${JSON.stringify(contains)}`);
    if (!diaries.every(diary => Object.keys(diary).sort().join() === 'day,text')) fail('a notebook page holds more than a day and a text');
    for (const text of list(absent ?? [])) if (answer.text.includes(text)) fail(`the notebook of ${as} contains ${JSON.stringify(text)}`);
  },
  /** `from` asks for the passcode again: the one they had becomes their stale one (see `readDiary`). */
  async renewDiaryCode(run, ctx, { from }) {
    const old = ctx.diaryCodes?.get(from) ?? fail(`renewDiaryCode: ${from} has no passcode yet`);
    await STEPS.askDiaryCode(run, ctx, { from, listed: true });
    if (ctx.diaryCodes.get(from) === old) fail('asking again did not make a new passcode');
    (ctx.staleDiaryCodes ??= new Map()).set(from, old);
  },
  /** The room's public state (its server's GET /state) holds the contract's keys only, and none of `absent`. */
  async expectRoomState(run, ctx, { absent = [] }) {
    if (typeof run.roomState !== 'function') fail('this replay has no room page (--room-port)');
    const answer = await run.roomState();
    if (answer.status !== 200) fail(`the room state was answered ${answer.status}`);
    if (Object.keys(JSON.parse(answer.text)).sort().join() !== 'activity,at,clock,lamp,pose,since,source,version,weather') fail('the room state holds more than its contract');
    for (const text of [...list(absent), ...(ctx.diaryCodes?.values() ?? [])]) if (answer.text.includes(text)) fail(`the room state contains ${JSON.stringify(text.length === 8 ? 'a passcode' : text)}`);
  },
  /** Staging only (operator POST /memory/diary/trigger, which exists only with `operator.allowDiaryTrigger`): the
   * diary of the running Beijing day is written now, as production writes it for a day that has ended. */
  async triggerDiary(run) { await run.operator('POST', '/memory/diary/trigger', {}); },
  /** No `triggerDiary` is still open (operator GET /memory/consolidation, `diary.liveDay`): the worker has asked
   * with the world running and found nothing left to write. A trigger stays open over a tick that wrote a diary or
   * met a paused world (a `forget`), so one of an earlier scenario may still be; while it is, putting someone on the
   * open diary's list has their diary of the day written at once, from the digests they already had. */
  async expectDiaryTriggerUsed(run, _ctx, { timeoutMs = 60000 } = {}) {
    await run.poll(async () => (await run.operator('GET', '/memory/consolidation')).diary.liveDay === null, timeoutMs, 'a diary trigger is still open');
  },
  /** Staging only (operator POST /memory/reflection/trigger, under the same switch as the diary trigger): the
   * running Beijing day is reflected on now. When the last reflection was committed is noted for `expectReflection`. */
  async triggerReflection(run, ctx) {
    ctx.reflectionAt = (await run.operator('GET', '/memory/consolidation')).reflection.lastAt;
    await run.operator('POST', '/memory/reflection/trigger', {});
  },
  /** The reflection asked for by `triggerReflection` was committed (operator GET /memory/consolidation): its counts
   * (`added`, `refreshed`, `dropped`), what became of the self document (`doc`: 'written', a refusal code or null)
   * and the refusals by code (`rejected`, the whole object) are as given; what is not given is not checked. */
  async expectReflection(run, ctx, { added, refreshed, dropped, doc, rejected, timeoutMs = 90000 }) {
    if (!Object.hasOwn(ctx, 'reflectionAt')) fail('expectReflection: no triggerReflection before it in this scenario');
    const state = await run.poll(async () => { const { reflection } = await run.operator('GET', '/memory/consolidation'); return reflection.liveDay === null && reflection.lastAt !== ctx.reflectionAt && reflection.last ? reflection : null; }, timeoutMs, 'no reflection was committed after the trigger');
    delete ctx.reflectionAt;
    for (const [key, wanted] of Object.entries({ added, refreshed, dropped, doc })) if (wanted !== undefined && state.last[key] !== wanted) fail(`the reflection's ${key} is ${JSON.stringify(state.last[key])}, expected ${JSON.stringify(wanted)}`);
    const sorted = value => JSON.stringify(Object.entries(value ?? {}).sort());
    if (rejected !== undefined && sorted(state.last.rejected) !== sorted(rejected)) fail(`the reflection refused ${JSON.stringify(state.last.rejected)}, expected ${JSON.stringify(rejected)}`);
  },
  /** Her own items (operator GET /memory, the ones owned by nobody but her) whose text contains `contains`: exactly
   * `count` (default 1), each of `kind` when given, private, marked as hers and as written by the reflection, with the
   * persona card it was written under; the listing of none carries an account number or a person label in its text.
   * `state`: what each is now ('active', 'open', 'done' or 'expired'). `source`: where each came from ('chat', …). */
  async expectSelfItem(run, _ctx, { contains, kind, state, source, count = 1 }) {
    const found = (await run.operator('GET', '/memory?limit=100')).items.filter(item => item.personIsSelf === true && typeof item.text === 'string' && item.text.includes(contains));
    if (found.length !== count) fail(`${found.length} of her own items contain ${JSON.stringify(contains)}, expected ${count}`);
    for (const item of found) {
      if (kind !== undefined && item.kind !== kind) fail(`her own item containing ${JSON.stringify(contains)} is a ${item.kind}, expected a ${kind}`);
      if (state !== undefined && item.state !== state) fail(`her own item containing ${JSON.stringify(contains)} is ${item.state}, expected ${state}`);
      if (source !== undefined && item.sourceType !== source) fail(`her own item containing ${JSON.stringify(contains)} is from ${item.sourceType}, expected ${source}`);
      if (item.visibility !== 'private' || item.personIsOwner || item.source?.machine !== 'reflection' || typeof item.cardId !== 'string' || !item.cardId) fail(`her own item containing ${JSON.stringify(contains)} is not a private item of hers written by the reflection under a persona card`);
      if (/\b[pm]-[0-9a-f]{6}\b/.test(item.text) || Object.values(run.data.people).some(person => JSON.stringify(item).includes(person.qq))) fail(`her own item containing ${JSON.stringify(contains)} names somebody`);
    }
  },
  /** The reflection requests the model was sent during this scenario (the fake model logs their whole input):
   * at least one (or exactly `count`) contains `contains`; each of those contains none of `absent`, no account
   * number, no person or member label, and says what the reflection is for. `afterMs`: looked at only after that
   * long (a request that should not come). */
  async expectReflectionInput(run, ctx, { contains, absent, count, afterMs = 0 }) {
    await run.sleep(afterMs);
    const requests = run.modelLog(ctx).filter(entry => entry.reflection === true);
    if (!requests.every(entry => typeof entry.maintenance === 'string' && entry.stream === false)) fail('the model request log lacks the reflection input');
    const selected = requests.filter(entry => entry.maintenance.includes(contains));
    if (count === undefined ? !selected.length : selected.length !== count) fail(`${selected.length} reflection request(s) contain ${JSON.stringify(contains)}, expected ${count ?? 'at least 1'}`);
    for (const entry of selected) {
      for (const text of list(absent ?? [])) if (entry.maintenance.includes(text)) fail(`a reflection request containing ${JSON.stringify(contains)} also contains ${JSON.stringify(text)}`);
      const leaked = Object.values(run.data.people).find(person => entry.maintenance.includes(person.qq));
      if (leaked) fail(`a reflection request contains the account number ${leaked.qq}`);
      if (/\b[pm]-[0-9a-f]{6}\b/.test(entry.maintenance)) fail('a reflection request names a person by label');
      if (!entry.system.startsWith('这是你自己的整理时间。')) fail('a reflection request does not say what the reflection is for');
    }
  },
  /** No reflection is due or under way any more (operator GET /memory/consolidation): the running Beijing day is
   * reflected on now (as `triggerReflection` does), and this waits until that is done, whatever the model was asked or
   * not. A night that ended and was never gone over (her reflection's marker is gone after the staging reset) would
   * otherwise be taken up by the memory worker at any moment, in the middle of what a scenario writes. */
  async settleReflection(run, _ctx, { timeoutMs = 90000 } = {}) {
    await run.operator('POST', '/memory/reflection/trigger', {});
    await run.poll(async () => { const { day, reflection } = await run.operator('GET', '/memory/consolidation'); return reflection.liveDay === null && reflection.lastDay === day; }, timeoutMs, 'her reflection did not settle on the running day');
  },
  /** Staging only (operator POST /memory/portrait/trigger, under the same switch as the diary trigger): the portraits
   * of the running Beijing day are written now, for everyone with something new since their last one. */
  async triggerPortrait(run) { await run.operator('POST', '/memory/portrait/trigger', {}); },
  /** The portrait of `person` (operator GET /people/portrait, by label) once the running day is done for them and no
   * triggered day is open (GET /memory/consolidation): the current version contains `contains` with every sentence
   * shown, or there is none (`none: true`); no version, current or replaced, contains `absent`; the last night wrote
   * `written` when given. The view carries no account number and no person label but the one asked for. */
  async expectPortrait(run, _ctx, { person, contains, absent, written, none, timeoutMs = 240000 }) {
    const label = await run.personLabel(person);
    const view = await run.poll(async () => {
      const { day, portrait } = await run.operator('GET', '/memory/consolidation');
      if (portrait.liveDay !== null) return null;
      const value = await run.operator('GET', '/people/portrait?person=' + encodeURIComponent(label));
      return value.state.lastDay === day ? value : null;
    }, timeoutMs, `the portrait of ${person} was not done for the running day`);
    if (none === true && view.current !== null) fail(`${person} has a current portrait: ${JSON.stringify(view.current.text.slice(0, 60))}`);
    if (contains !== undefined && !(view.current?.text.includes(contains) && view.current.sentences.every(sentence => sentence.shown))) fail(`the current portrait of ${person} lacks ${JSON.stringify(contains)} or hides a sentence`);
    for (const text of list(absent ?? [])) if ([view.current, ...view.versions].some(version => version?.text.includes(text))) fail(`a portrait of ${person} still contains ${JSON.stringify(text)}`);
    if (written !== undefined && view.state.last?.written !== written) fail(`the last portrait night of ${person} was ${JSON.stringify(view.state.last?.written)}, expected ${JSON.stringify(written)}`);
    const shown = JSON.stringify({ current: view.current, versions: view.versions });
    const leaked = Object.values(run.data.people).find(other => shown.includes(other.qq));
    if (leaked || /\b[pm]-[0-9a-f]{6}\b/.test(shown)) fail(`the portrait of ${person} names somebody`);
  },
  /** The portrait requests the model was sent during this scenario (the fake model logs their whole input): at least
   * one (or exactly `count`) contains `contains`; each of those contains none of `absent`, no account number, no
   * person or member label, and says what it is for. */
  async expectPortraitInput(run, ctx, { contains, absent, count }) {
    const requests = run.modelLog(ctx).filter(entry => entry.portrait === true);
    if (!requests.every(entry => typeof entry.maintenance === 'string' && entry.stream === false)) fail('the model request log lacks the portrait input');
    const selected = requests.filter(entry => entry.maintenance.includes(contains));
    if (count === undefined ? !selected.length : selected.length !== count) fail(`${selected.length} portrait request(s) contain ${JSON.stringify(contains)}, expected ${count ?? 'at least 1'}`);
    for (const entry of selected) {
      for (const text of list(absent ?? [])) if (entry.maintenance.includes(text)) fail(`a portrait request containing ${JSON.stringify(contains)} also contains ${JSON.stringify(text)}`);
      const leaked = Object.values(run.data.people).find(person => entry.maintenance.includes(person.qq));
      if (leaked) fail(`a portrait request contains the account number ${leaked.qq}`);
      if (/\b[pm]-[0-9a-f]{6}\b/.test(entry.maintenance)) fail('a portrait request names a person by label');
      if (!entry.system.startsWith('这是记忆中枢的夜间整理')) fail('a portrait request does not say what it is for');
    }
  },
  /** None of her moods and notes on the operator's page (GET /initiative) contains `contains`. */
  async expectNoSelfRecord(run, _ctx, { contains }) {
    const page = await run.operator('GET', '/initiative'), found = [...page.moods, ...page.notes].find(item => item.text.includes(contains));
    if (found) fail(`her page still shows ${JSON.stringify(found.text.slice(0, 60))}`);
  },
  /** Her moods and notes on the operator's page (GET /initiative, its first page): those containing `contains`, at
   * least one or exactly `count`, all kept. `older`: the page before the newest of them (GET /initiative?before=<its
   * time>) holds a record containing `older` and not that newest one (she reads them a page at a time, none dropped). */
  async expectSelfRecords(run, _ctx, { contains, count, older }) {
    const page = await run.operator('GET', '/initiative'), found = [...page.moods, ...page.notes].filter(item => item.text.includes(contains));
    if (count === undefined ? !found.length : found.length !== count) fail(`her page shows ${found.length} mood(s) and note(s) containing ${JSON.stringify(contains)}, expected ${count ?? 'at least 1'}`);
    if (older === undefined) return;
    const newest = found.reduce((a, b) => b.at > a.at ? b : a), before = await run.operator('GET', '/initiative?before=' + newest.at), rows = [...before.moods, ...before.notes];
    if (rows.some(item => item.id === newest.id) || rows.some(item => item.at >= newest.at)) fail('the page before her newest record still holds it, or a later one');
    if (!rows.some(item => item.text.includes(older))) fail(`the page before her newest record holds nothing containing ${JSON.stringify(older)}`);
  },
  /** Forget one of her own moods or notes the way the console does it (her page lists it, the forget preview takes its
   * id): the preview must list `diaries` diaries written from it and `self` of her own as `forget` checks it (`items`,
   * `moods`, `notes`); then the forget, the services' cleanup, and only her own conversation is retired. */
  async forgetSelfRecord(run, _ctx, { contains, diaries, self = {} }) {
    const page = await run.operator('GET', '/initiative'), record = [...page.moods, ...page.notes].find(item => item.text.includes(contains));
    if (!record?.id) fail(`her page has no mood or note containing ${JSON.stringify(contains)}`);
    const { entityId } = await run.operator('GET', '/memory');
    const preview = await run.operator('POST', '/memory/forget-preview', { entityId, ids: [record.id] });
    if (diaries !== undefined && preview.diaryIds?.length !== diaries) fail(`the forget preview lists ${preview.diaryIds?.length} diaries, expected ${diaries}`);
    const counted = { items: preview.selfItemIds?.length, moods: preview.initiative?.moodIds?.length, notes: preview.initiative?.noteIds?.length };
    for (const [key, wanted] of Object.entries(self)) if (counted[key] !== wanted) fail(`the forget preview lists ${counted[key]} of her own ${key}, expected ${wanted}`);
    if (!preview.affectedStreams?.length || !preview.affectedStreams.every(stream => stream.streamId.endsWith(':self'))) fail('the forget of her own record does not retire her own conversation alone');
    const epochs = async () => new Map((await run.operator('GET', '/conversations')).map(row => [row.streamId, row.memoryEpoch]));
    const before = await epochs();
    await run.setPaused(true);
    await run.operator('POST', '/memory/forget', { entityId, ids: [record.id], expectedMemoryEpoch: preview.memoryEpoch });
    await run.poll(async () => !(await run.operator('GET', '/memory/cleanup/status')).jobs.some(job => job.status === 'pending'), 90000, 'the services did not all confirm the cleanup');
    await STEPS.resume(run);
    for (const [streamId, epoch] of await epochs()) if (epoch !== before.get(streamId) + (streamId.endsWith(':self') ? 1 : 0)) fail(`memory epoch of ${streamId.endsWith(':self') ? 'her own conversation' : run.nameOf(streamId.split(':').at(-1))} went from ${before.get(streamId)} to ${epoch}`);
  },
  /** The reflection asked for by `triggerReflection` is held back by the daily spend cap (operator GET
   * /memory/consolidation): the gateway refused the call, the batch was given back (`paused: 'spend'`) and the day is
   * still to be reflected on. */
  async expectReflectionDeferred(run, _ctx, { timeoutMs = 60000 } = {}) {
    await run.poll(async () => { const status = await run.operator('GET', '/memory/consolidation'); return status.paused === 'spend' && status.reflection.liveDay !== null; }, timeoutMs, 'the reflection was not held back by the spend tier');
  },
  /** Today's maintenance batches as the status card counts them (operator GET /memory/consolidation `calls`): noted,
   * then `added` more and no further one for `holdMs`. */
  async noteBatches(run, ctx) { ctx.batches = (await run.operator('GET', '/memory/consolidation')).calls; },
  async expectBatches(run, ctx, { added, holdMs = 3000, timeoutMs = 60000 }) {
    if (!Number.isInteger(ctx.batches)) fail('expectBatches: no noteBatches before it in this scenario');
    const calls = async () => (await run.operator('GET', '/memory/consolidation')).calls;
    await run.poll(async () => await calls() === ctx.batches + added, timeoutMs, `today's batches did not go from ${ctx.batches} to ${ctx.batches + added}`);
    await run.sleep(holdMs);
    const now = await calls();
    if (now !== ctx.batches + added) fail(`today's batches went on to ${now}, expected ${ctx.batches + added}`);
  },
  /** The owner locks or unlocks the self document of the persona card now current (POST /self/doc/lock). */
  async selfDocLock(run, _ctx, { locked }) {
    const card = (await run.operator('GET', '/self/reflection')).cards.find(item => item.current);
    const set = await run.operator('POST', '/self/doc/lock', { cardId: card.cardId, locked });
    if (set.locked !== locked) fail(`the self document's lock is ${set.locked}, expected ${locked}`);
  },
  /** The owner empties that card's self document (POST /self/doc/clear): not a forget, the world keeps running. */
  async selfDocClear(run) {
    const card = (await run.operator('GET', '/self/reflection')).cards.find(item => item.current);
    await run.operator('POST', '/self/doc/clear', { cardId: card.cardId });
    if ((await run.operator('GET', '/world')).world.paused) fail('clearing the self document paused the world');
  },
  /** That card's self document: its current version contains `contains`, or there is none (`none`); `versions`: how
   * many replaced versions are listed; `locked`: the owner's lock. The page names nobody. */
  async expectSelfDoc(run, _ctx, { contains, none = false, versions, locked }) {
    const page = await run.operator('GET', '/self/reflection'), card = page.cards.find(item => item.current);
    if (none ? card.doc !== null : !card.doc?.text.includes(contains)) fail(`the self document is ${JSON.stringify(card.doc?.text ?? null)}, expected ${none ? 'none' : 'one containing ' + JSON.stringify(contains)}`);
    if (versions !== undefined && card.versions.length !== versions) fail(`the self document has ${card.versions.length} earlier version(s), expected ${versions}`);
    if (locked !== undefined && card.locked !== locked) fail(`the self document's lock is ${card.locked}, expected ${locked}`);
    const text = JSON.stringify(page);
    if (/derivedFrom|\b[pm]-[0-9a-f]{6}\b/.test(text) || Object.values(run.data.people).some(person => text.includes(person.qq))) fail('her page names somebody or shows what an item was made from');
  },
  /** What she read on her own, as the owner's page lists it (operator GET /self/reflection `activities`): exactly
   * `count` (default 1) of `host` (null: a video she watched) in state `status`, each with a kept title containing `title` when given. The list
   * holds no link. */
  async expectActivity(run, _ctx, { host, status = 'done', title, count = 1 }) {
    const rows = (await run.operator('GET', '/self/reflection')).activities;
    if (!Array.isArray(rows)) fail('her page lists no activities');
    if (/https?:/.test(JSON.stringify(rows))) fail('the list of what she read holds a link');
    const found = rows.filter(row => row.host === host && row.status === status && (title === undefined || row.title.includes(title)));
    if (found.length !== count) fail(`${found.length} read(s) of ${host} are ${status}${title === undefined ? '' : ' with a title containing ' + JSON.stringify(title)}, expected ${count}`);
  },
  /** Exactly one diary (operator GET /memory, the current format) whose text contains `contains`: a private one,
   * of a Beijing day, carrying the persona card it was written under. No open diary is written. `topics`: the topics
   * of chats it keeps, exactly (`[]`: none, and no field). */
  async expectDiary(run, _ctx, { contains, topics, timeoutMs = 90000 }) {
    const found = await run.poll(async () => { const diaries = (await run.diaries()).filter(diary => diary.text.includes(contains)); return diaries.length ? diaries : null; }, timeoutMs, `Authority has no diary containing ${JSON.stringify(contains)}`);
    if (found.length !== 1 || found[0].kind !== 'private') fail(`the diaries containing ${JSON.stringify(contains)} are ${JSON.stringify(found.map(diary => diary.kind))}, expected one private diary`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(found[0].day)) fail('the diary is not of a Beijing day');
    if (typeof found[0].cardId !== 'string' || !found[0].cardId) fail('the diary does not carry its persona card');
    if (topics !== undefined && JSON.stringify(found[0].topics ?? []) !== JSON.stringify(topics)) fail(`the diary keeps the topics ${JSON.stringify(found[0].topics ?? [])}, expected ${JSON.stringify(topics)}`);
  },
  async expectNoDiary(run, _ctx, { contains }) {
    if ((await run.diaries()).some(diary => diary.text.includes(contains))) fail(`Authority has a diary containing ${JSON.stringify(contains)}`);
  },
  /** The diary requests the model was sent during this scenario (the fake model logs their whole input). `contains`
   * selects them: at least one, or exactly `count`; each selected one must contain `also` and none `absent`, name
   * people only by opaque labels and carry no account number. Neither old automatic diary task (private diary, public
   * draft) may have been requested at all. `afterMs`: wait first, to give an unwanted request the time to happen. */
  async expectDiaryInput(run, ctx, { contains, also, absent, count, afterMs = 0 }) {
    await run.sleep(afterMs);
    const log = run.modelLog(ctx);
    if (log.some(entry => entry.stream === false && typeof entry.system === 'string' && entry.system.startsWith('你为一个独立实体维护日记') && entry.system.includes('私密日记'))) fail('the old automatic private diary was requested');
    if (log.some(entry => entry.stream === false && typeof entry.system === 'string' && entry.system.startsWith('你为一个独立实体维护日记'))) fail('the old public diary draft was requested');
    const requests = log.filter(entry => entry.diary === true);
    if (!requests.every(entry => typeof entry.maintenance === 'string' && entry.stream === false)) fail('the model request log lacks the diary input');
    const selected = requests.filter(entry => entry.maintenance.includes(contains));
    if (count === undefined ? !selected.length : selected.length !== count) fail(`${selected.length} diary request(s) contain ${JSON.stringify(contains)}, expected ${count ?? 'at least 1'}`);
    for (const entry of selected) {
      if (also !== undefined && !entry.maintenance.includes(also)) fail(`a diary request containing ${JSON.stringify(contains)} lacks ${JSON.stringify(also)}`);
      if (absent !== undefined && entry.maintenance.includes(absent)) fail(`a diary request containing ${JSON.stringify(contains)} also contains ${JSON.stringify(absent)}`);
      const leaked = Object.values(run.data.people).find(person => entry.maintenance.includes(person.qq));
      if (leaked) fail(`a diary request contains the account number ${leaked.qq}`);
      const digests = JSON.parse(entry.maintenance).digests;
      if (!digests.length || !digests.every(row => /^p-[0-9a-f]{6}$/.test(row.person))) fail('a diary request does not name people by opaque labels only');
    }
  },
  /** No chat request of this scenario contains `text` anywhere (system message, memory-hub notes, typed text,
   * earlier dialogue, tool results). At least `minRequests` chat requests must have been made. */
  async expectNoChatContains(run, ctx, { text, minRequests = 1 }) {
    const requests = run.modelLog(ctx).filter(entry => entry.stream);
    if (requests.length < minRequests) fail(`only ${requests.length} chat request(s) were made, expected at least ${minRequests}`);
    if (!requests.every(entry => [entry.system, entry.context, entry.userText, entry.rest].every(value => typeof value === 'string'))) fail('the model request log lacks system/context/rest');
    const leaked = requests.find(entry => [entry.system, entry.context, entry.userText, entry.rest].join('\n').includes(text));
    if (leaked) fail(`the chat request for ${JSON.stringify(leaked.userText.slice(0, 40))} contains ${JSON.stringify(text)}`);
  },
  /** Consolidation status (operator GET /memory/consolidation) of `person`'s conversation: waits until every given
   * condition holds (`calls` and `digests` exactly, `callsMin` batches at least, `waiting` exactly or `waitingMin` at
   * least observations out of the window and not yet consolidated, `paused` the reason nothing is handed out); with
   * `steadyMs` they must still hold after that time. */
  async expectConsolidation(run, _ctx, { person, calls, callsMin, digests, waiting, waitingMin, paused, steadyMs = 0, timeoutMs = 90000 }) {
    const label = await run.personLabel(person);
    const read = async () => {
      const status = await run.operator('GET', '/memory/consolidation'), row = status.streams.find(item => item.person === label);
      const leaked = [run.data.bot, ...Object.values(run.data.people)].find(account => JSON.stringify(status).includes(account.qq));
      if (leaked) fail(`the consolidation status contains the account number ${leaked.qq}`);
      return { calls: row?.calls, digests: row?.digests, waiting: row?.waiting, paused: status.paused };
    };
    const holds = seen => (calls === undefined || seen.calls === calls) && (callsMin === undefined || seen.calls >= callsMin) && (digests === undefined || seen.digests === digests)
      && (waiting === undefined || seen.waiting === waiting) && (waitingMin === undefined || seen.waiting >= waitingMin) && (paused === undefined || seen.paused === paused);
    let seen;
    const wanted = JSON.stringify({ calls, callsMin, digests, waiting, waitingMin, paused });
    try { await run.poll(async () => holds(seen = await read()), timeoutMs, 'timeout'); } catch (error) { if (error.message !== 'timeout') throw error; fail(`consolidation of ${person} is ${JSON.stringify(seen)}, expected ${wanted}`); }
    if (!steadyMs) return;
    await run.sleep(steadyMs);
    if (holds(seen = await read())) return;
    // A batch is counted when handed out and uncounted when the daily spend cap refuses it: look once more.
    await run.sleep(1000);
    if (!holds(seen = await read())) fail(`consolidation of ${person} became ${JSON.stringify(seen)}, expected it to stay ${wanted}`);
  },
  /** `noteExtracted` remembers how many extracted facts review() has refused so far, by reason;
   * `expectRejected` then requires exactly these new refusals since (`reasons`: { reason: count }). */
  async noteExtracted(run, ctx) { ctx.rejected = (await run.operator('GET', '/memory/consolidation')).extracted.rejected; },
  async expectRejected(run, ctx, { reasons, timeoutMs = 30000 }) {
    let seen;
    const since = async () => { const now = (await run.operator('GET', '/memory/consolidation')).extracted.rejected; return Object.fromEntries(Object.keys(now).map(reason => [reason, now[reason] - (ctx.rejected?.[reason] ?? 0)]).filter(([, n]) => n)); };
    const same = value => JSON.stringify(Object.entries(value).sort()) === JSON.stringify(Object.entries(reasons).sort());
    try { await run.poll(async () => same(seen = await since()), timeoutMs, 'timeout'); } catch (error) { if (error.message !== 'timeout') throw error; fail(`extracted facts were refused as ${JSON.stringify(seen)}, expected ${JSON.stringify(reasons)}`); }
  },
  /** Forget the observation of `person` containing `source`, the way the console does: preview, pause, forget,
   * resume. The preview must list the digest derived from it; afterwards only that person's conversation has a
   * new memory epoch. The cleanup job is closed by the running services themselves (each forgets its own files and
   * confirms to Authority); the runner only waits for that, as the owner would before resuming.
   * `self`: what of her own the preview must list as going along, as counts: `{ items, docs, moods, notes,
   * activities }`, `docCleared` (her current self document is among them), and always her own conversation among the
   * ones retired. */
  async forget(run, _ctx, { person, source, diaries, self }) {
    let observation, digest;
    for (const item of await run.digests(person)) {
      const found = (await run.operator('GET', '/memory/sources?id=' + encodeURIComponent(item.id))).sources.find(row => row.text.includes(source));
      if (found) { observation = found; digest = item; break; }
    }
    if (!observation) fail(`no digest of ${person} is derived from an observation containing ${JSON.stringify(source)}`);
    const preview = await run.operator('POST', '/memory/forget-preview', { entityId: digest.entityId, ids: [observation.id] });
    if (!preview.digestIds?.includes(digest.id) || !preview.sourceObservationIds.includes(observation.id)) fail('the forget preview does not list the digest derived from the observation');
    // `diaries`: how many diaries the preview must list as removed along (each also holding other content).
    if (diaries !== undefined && (preview.diaryIds?.length !== diaries || preview.mixedDiaryIds?.length !== diaries)) fail(`the forget preview lists ${preview.diaryIds?.length} diaries (${preview.mixedDiaryIds?.length} with other content), expected ${diaries}`);
    if (self !== undefined) {
      const counted = { items: preview.selfItemIds?.length, docs: preview.selfDocIds?.length, moods: preview.initiative?.moodIds?.length, notes: preview.initiative?.noteIds?.length, activities: preview.initiative?.activityIds?.length ?? 0 };
      for (const [key, wanted] of Object.entries(self)) if (key !== 'docCleared' && counted[key] !== wanted) fail(`the forget preview lists ${counted[key]} of her own ${key}, expected ${wanted}`);
      if (self.docCleared !== undefined && preview.selfDocCleared !== self.docCleared) fail(`the forget preview says her self document is ${preview.selfDocCleared ? '' : 'not '}cleared, expected ${self.docCleared}`);
      // Her own conversation, once she has one (a world where she never woke has none), is retired with her items.
      const hasSelf = (await run.operator('GET', '/conversations')).some(row => row.streamId.endsWith(':self'));
      if (hasSelf && !preview.affectedStreams.some(stream => stream.streamId.endsWith(':self'))) fail('the forget does not retire her own conversation');
    }
    const epochs = async () => new Map((await run.operator('GET', '/conversations')).map(row => [row.streamId, row.memoryEpoch]));
    const before = await epochs();
    await run.setPaused(true);
    await run.operator('POST', '/memory/forget', { entityId: digest.entityId, ids: [observation.id], expectedMemoryEpoch: preview.memoryEpoch });
    await run.poll(async () => !(await run.operator('GET', '/memory/cleanup/status')).jobs.some(job => job.status === 'pending'), 90000, 'the services did not all confirm the cleanup');
    await STEPS.resume(run);
    const own = `qq:${run.data.bot.qq}:private:${run.qq(person)}`;
    for (const [streamId, epoch] of await epochs()) if (epoch !== before.get(streamId) + (streamId === own ? 1 : 0)) fail(`memory epoch of ${run.nameOf(streamId.split(':').at(-1))} went from ${before.get(streamId)} to ${epoch}`);
  },
  /** Whether consolidation maintains items by id and revises the portrait (operator POST /memory/settings, the
   * switch kept for one release); PT1 turns it off for the nightly portrait and back on in its `finally`. */
  async memorySettings(run, _ctx, { maintainById }) { await run.operator('POST', '/memory/settings', { maintainById }); },
  /** The active memory item of `person` that mentions `contains` has exactly `count` source messages, each of that
   * person (operator GET /memory/sources), waiting for it. */
  async expectSources(run, _ctx, { person, contains, count, timeoutMs = 30000 }) {
    let seen;
    await run.poll(async () => {
      const item = await memoryOf(run, person, contains);
      seen = item ? (await run.operator('GET', '/memory/sources?id=' + encodeURIComponent(item.id))).sources : [];
      return seen.length === count && seen.every(row => row.role === 'user');
    }, timeoutMs, `the memory of ${person} containing ${JSON.stringify(contains)} does not have ${count} sources of their own (has ${seen?.length})`);
  },
  /** Forget one source message of a memory the way the console does (preview, pause, forget, the services' cleanup,
   * resume): the message of the active item of `person` that mentions `contains` whose text has `source`. The preview
   * must say the item `keeps` (listed with a source fewer) or `removes` it; `restores`: how many earlier versions it
   * says come back. */
  async forgetSource(run, _ctx, { person, contains, source, keeps, removes, restores = 0 }) {
    if (Boolean(keeps) === Boolean(removes)) fail('forgetSource takes either keeps or removes');
    const item = await memoryOf(run, person, contains) ?? fail(`no memory of ${person} contains ${JSON.stringify(contains)}`);
    const observation = (await run.operator('GET', '/memory/sources?id=' + encodeURIComponent(item.id))).sources.find(row => row.text.includes(source)) ?? fail(`the memory of ${person} has no source containing ${JSON.stringify(source)}`);
    const preview = await run.operator('POST', '/memory/forget-preview', { entityId: item.entityId, ids: [observation.id] });
    if (removes && !preview.memoryIds.includes(item.id)) fail('the forget preview does not remove the memory');
    if (keeps && (preview.memoryIds.includes(item.id) || !preview.fewerSources?.some(row => row.id === item.id && row.dropped === 1))) fail('the forget preview does not keep the memory with a source fewer');
    if ((preview.restored?.length ?? 0) !== restores) fail(`the forget preview brings back ${preview.restored?.length} earlier versions, expected ${restores}`);
    await forgetIds(run, item.entityId, [observation.id], preview);
  },
  /** Forget the active item of `person` that mentions `contains` itself, the way the console does: whatever its
   * number of sources, the preview removes it and forgets every one of them (`sources`: how many). */
  async forgetItem(run, _ctx, { person, contains, sources }) {
    const item = await memoryOf(run, person, contains) ?? fail(`no memory of ${person} contains ${JSON.stringify(contains)}`);
    const preview = await run.operator('POST', '/memory/forget-preview', { entityId: item.entityId, ids: [item.id] });
    if (!preview.memoryIds.includes(item.id) || preview.fewerSources?.length) fail('the forget preview does not remove the memory alone');
    if (sources !== undefined && preview.sourceObservationIds.length !== sources) fail(`the forget preview forgets ${preview.sourceObservationIds.length} messages, expected ${sources}`);
    await forgetIds(run, item.entityId, [item.id], preview);
  },
  /** Forget one message the way the console does, up to the forget itself: the memory of `person` containing
   * `contains` leads to the observation it was made from (which must contain `source`); preview, pause, forget. The
   * world stays paused and the cleanup job pending: `expectCleanup` follows it, `resume` ends it. */
  async forgetMessage(run, ctx, { person, contains, source }) {
    const label = await run.personLabel(person);
    const item = (await run.memoryPages(`person=${label}&`)).flatMap(page => page.items).find(entry => entry.status === 'active' && JSON.stringify(entry).includes(contains));
    if (!item) fail(`no memory of ${person} contains ${JSON.stringify(contains)}`);
    const observation = (await run.operator('GET', '/memory/sources?id=' + encodeURIComponent(item.id))).sources.find(row => row.text.includes(source));
    if (!observation) fail(`the memory of ${person} is not made from an observation containing ${JSON.stringify(source)}`);
    const preview = await run.operator('POST', '/memory/forget-preview', { entityId: item.entityId, ids: [observation.id] });
    if (!preview.memoryIds.includes(item.id)) fail('the forget preview does not list the memory made from the message');
    await run.setPaused(true);
    const at = Date.now();
    const job = await run.operator('POST', '/memory/forget', { entityId: item.entityId, ids: [observation.id], expectedMemoryEpoch: preview.memoryEpoch });
    ctx.cleanup = { id: job.id, at };
  },
  /** The confirmation table of the cleanup job `forgetMessage` left (operator GET /memory/cleanup/status).
   * `waiting`: exactly these parties have not confirmed, it stays so for `holdMs`, and the world refuses to resume.
   * `complete`: every party has confirmed and the job is closed by them. `reports`: { party: { count: least } },
   * what each must at least have reported gone. A confirmation must come from a process that was already running
   * when the message was forgotten (nothing was restarted to forget), except the parties listed in `restarted`,
   * which must have started after it. */
  async expectCleanup(run, ctx, { waiting, complete, reports = {}, restarted = [], holdMs = 3000, timeoutMs = 90000 }) {
    if (!ctx.cleanup) fail('expectCleanup needs a forgetMessage before it');
    if ((waiting === undefined) === (complete === undefined)) fail('expectCleanup takes either waiting or complete');
    const job = async () => (await run.operator('GET', '/memory/cleanup/status')).jobs.find(row => row.id === ctx.cleanup.id) ?? fail('the cleanup job is not listed');
    const unconfirmed = row => row.parties.filter(party => !party.confirmed).map(party => party.party).sort();
    let seen;
    if (waiting !== undefined) {
      const wanted = JSON.stringify([...waiting].sort()), holds = () => seen.status === 'pending' && JSON.stringify(unconfirmed(seen)) === wanted;
      try { await run.poll(async () => { seen = await job(); return holds(); }, timeoutMs, 'timeout'); }
      catch (error) { if (error.message !== 'timeout') throw error; fail(`the cleanup waits for ${JSON.stringify(unconfirmed(seen))} (${seen.status}), expected ${wanted}`); }
      await run.sleep(holdMs);
      seen = await job();
      if (!holds()) fail(`the cleanup did not stay waiting for ${wanted}: now ${JSON.stringify(unconfirmed(seen))} (${seen.status})`);
      const world = (await run.operator('GET', '/world')).world;
      let resumed = true;
      try { await run.operator('POST', '/world/pause', { paused: false, expectedRevision: world.revision }); } catch { resumed = false; }
      if (resumed || !(await run.operator('GET', '/world')).world.paused) fail('the world resumed while a party had not confirmed the cleanup');
    } else {
      try { await run.poll(async () => { seen = await job(); return seen.status === 'complete'; }, timeoutMs, 'timeout'); }
      catch (error) { if (error.message !== 'timeout') throw error; fail(`the cleanup still waits for ${JSON.stringify(unconfirmed(seen))}`); }
      if (seen.completedBy !== 'parties' || unconfirmed(seen).length) fail(`the cleanup was closed by ${seen.completedBy} with ${JSON.stringify(unconfirmed(seen))} unconfirmed`);
      if (!(await run.operator('GET', '/world')).world.paused) fail('closing the cleanup resumed the world');
    }
    const confirmed = Object.fromEntries(seen.parties.filter(party => party.confirmed).map(party => [party.party, party.report ?? {}]));
    for (const [party, counts] of Object.entries(reports)) {
      if (!confirmed[party]) fail(`${party} has not confirmed the cleanup`);
      for (const [name, least] of Object.entries(counts)) if (!(confirmed[party][name] >= least)) fail(`${party} reported ${name}=${confirmed[party][name]}, expected at least ${least}`);
    }
    for (const [party, report] of Object.entries(confirmed)) {
      if (!Number.isSafeInteger(report.startedAt)) fail(`${party} did not say which process confirmed`);
      if (restarted.includes(party) ? report.startedAt < ctx.cleanup.at : report.startedAt >= ctx.cleanup.at) fail(`${party} confirmed from a process started ${restarted.includes(party) ? 'before' : 'after'} the forget`);
    }
  },
  /** The second channel's conversation executor is stopped or started again (fake-channel.mjs POST /executor). */
  async mockExecutor(run, _ctx, { running }) { await mock(run, 'POST', '/executor', { running }); },
  /** Her sticker library as the console lists it (operator GET /stickers): exactly one sticker whose description
   * contains `contains` must be there, at `level` (owner, public, pending) and sent by `senders` different people
   * (a number: the list says no more); with `absent: true` there must be none. */
  async expectSticker(run, _ctx, { contains, level, senders, absent = false, timeoutMs = 15000 }) {
    const found = async () => (await run.operator('GET', '/stickers')).stickers.filter(item => (item.description ?? '').includes(contains));
    if (absent) { const items = await found(); if (items.length) fail(`the library has ${items.length} sticker(s) described as ${JSON.stringify(contains)}, expected none`); return; }
    let seen = [];
    const right = () => seen.length === 1 && (level === undefined || seen[0].level === level) && (senders === undefined || seen[0].senders === senders);
    try { await run.poll(async () => { seen = await found(); return right(); }, timeoutMs, 'timeout'); }
    catch (error) { if (error.message !== 'timeout') throw error; fail(`the library has ${seen.length} sticker(s) described as ${JSON.stringify(contains)}${seen.length ? ` (${seen[0].level}, ${seen[0].senders} sender(s))` : ''}, expected one${level === undefined ? '' : ' at level ' + level}${senders === undefined ? '' : ` sent by ${senders}`}`); }
  },
  /** The owner's word on the console for the stickers whose description contains `contains`: `approve` (exactly
   * one, operator POST /stickers/approve), `reject` or `disable` (every one of them; as a `finally` they keep a
   * later replay on the same data root from matching this one's stickers). A sticker of the owner's level cannot be
   * refused: it is turned off instead. */
  async stickerDecide(run, _ctx, { contains, action }) {
    if (!['approve', 'reject', 'disable'].includes(action)) fail(`stickerDecide: unknown action ${JSON.stringify(action)}`);
    const items = (await run.operator('GET', '/stickers')).stickers.filter(item => (item.description ?? '').includes(contains));
    if (action === 'approve' && items.length !== 1) fail(`the library has ${items.length} sticker(s) described as ${JSON.stringify(contains)}, expected one to approve`);
    for (const item of items) {
      if (action === 'approve') await run.operator('POST', '/stickers/approve', { hash: item.hash });
      else if (action === 'reject' && item.level !== 'owner') await run.operator('POST', '/stickers/reject', { hash: item.hash });
      else await run.operator('POST', '/stickers/update', { hash: item.hash, status: 'disabled' });
    }
  },
  /** The world runs and the QQ bridge has noticed (also as a `finally` after `forget`). */
  async resume(run) {
    await run.setPaused(false);
    await run.poll(async () => !(await run.operator('GET', '/qq')).paused, 15000, 'the QQ bridge stayed paused');
  },
  /** The world is paused (`resume` runs it again). */
  async pause(run) { await run.setPaused(true); },
  /** Her private wake-up through the operator route (POST /initiative/settings `wake`): the switch. Turned on, the
   * runner sets one wake-up a day in an hour that starts 6 hours from now (Beijing), so no scheduled wake-up falls
   * inside a replay: a scenario wakes her only with `wakeNow`. A count or window a scenario gives would be reached at
   * some hour of the day, so none is accepted. */
  async wake(run, _ctx, { enabled, ...rest }) {
    if (Object.keys(rest).length) fail(`wake: only "enabled" is given; the runner sets the count and the window (${Object.keys(rest).join(', ')})`);
    const set = (await run.operator('POST', '/initiative/settings', { wake: { enabled, ...(enabled ? { count: 1, ...awayWindow(Date.now()) } : {}) } })).wake;
    if (set?.enabled !== enabled) fail(`the wake-up switch is ${set?.enabled}, expected ${enabled}`);
  },
  /** Her night through the same route (`wake` `sleepAt`/`wakeAt`): `at: "now"` makes one she is in now (she falls asleep
   * once no private chat moved for `recentMinutes` and no turn is under way), `at: "away"` puts it hours away again
   * (the runner does that before every replay). */
  async night(run, _ctx, { at }) {
    if (!['now', 'away'].includes(at)) fail(`night: at is "now" or "away", not ${JSON.stringify(at)}`);
    const want = nightWindow(Date.now(), at === 'away'), set = (await run.operator('POST', '/initiative/settings', { wake: want })).sleep;
    if (set?.sleepAt !== want.sleepAt || set?.wakeAt !== want.wakeAt) fail(`her night is ${JSON.stringify(set)}, expected ${JSON.stringify(want)}`);
  },
  /** Her night as the operator's page shows it (GET /initiative `sleep`), once a bridge has settled it: `asleep`, and
   * whether falling asleep was put off for a chat or a turn (`postponed`). The page never holds an account number. */
  async expectSleep(run, _ctx, { asleep, postponed, timeoutMs = 90000 }) {
    let seen = null;
    try {
      await run.poll(async () => {
        const page = await run.operator('GET', '/initiative'), leaked = [run.data.bot, ...Object.values(run.data.people)].find(account => JSON.stringify(page.sleep).includes(account.qq));
        if (leaked) fail(`her night on the page contains the account number ${leaked.qq}`);
        seen = page.sleep;
        return seen?.night && seen.asleep === asleep && (postponed === undefined || seen.night.postponed === postponed);
      }, timeoutMs, 'timeout');
    } catch (error) { if (error.message !== 'timeout') throw error; fail(`her night is ${JSON.stringify(seen)}, expected asleep ${asleep}${postponed === undefined ? '' : ', postponed ' + postponed}`); }
  },
  /** The operator's "wake her now" (POST /initiative/sleep/wake): this night ends. When given, `woke`: whether she was
   * asleep; `morning`: how many morning turns it left (one per private conversation somebody wrote in while she slept). */
  async wakeHer(run, _ctx, { woke, morning }) {
    const value = await run.operator('POST', '/initiative/sleep/wake', {});
    if (woke !== undefined && value.woke !== woke || morning !== undefined && value.morning !== morning) fail(`waking her answered ${JSON.stringify(value)}, expected woke ${woke}${morning === undefined ? '' : ', morning ' + morning}`);
  },
  /** Reaching out through the same route (`reach`): the switch, one person's switch by name (`people`: { "MOCK-T":
   * true }, sent as that person's opaque label), how recent a chat keeps a person out (`recentMinutes`; 0 so that
   * somebody who just spoke in the scenario still gets a card) and the one high fuse (`fuses`: { "per_day": n }; the
   * three other fuses of an earlier release are not settings any more). `others`: every other person's switch (each starts
   * on; `false` keeps the wake-up to the people named). */
  async reach(run, _ctx, { enabled, people, others, recentMinutes, fuses }) {
    if (fuses !== undefined && (typeof fuses !== 'object' || fuses === null || Object.keys(fuses).some(key => key !== 'per_day'))) fail(`reach: the only fuse is per_day (${JSON.stringify(fuses)})`);
    if (others !== undefined && typeof others !== 'boolean') fail('reach: others is true or false');
    let labelled = people === undefined ? undefined : Object.fromEntries(await Promise.all(Object.entries(people).map(async ([name, on]) => [await run.personLabel(name), on])));
    // `others`: the switch of everybody else the page lists (each person's switch starts on).
    if (others !== undefined) labelled = { ...Object.fromEntries((await run.operator('GET', '/initiative')).reach.people.map(item => [item.person, others])), ...labelled };
    const set = (await run.operator('POST', '/initiative/settings', { reach: { ...(enabled === undefined ? {} : { enabled }), ...(labelled ? { people: labelled } : {}), ...(recentMinutes === undefined ? {} : { recentMinutes }), ...(fuses ? { fuses } : {}) } })).reach;
    if (enabled !== undefined && set?.enabled !== enabled) fail(`the reach-out switch is ${set?.enabled}, expected ${enabled}`);
    for (const [label, on] of Object.entries(labelled ?? {})) if (set.people.find(item => item.person === label)?.enabled !== on) fail(`the switch of ${label} was not set to ${on}`);
  },
  /** The operator's "wake now" (POST /initiative/wake with an empty body: it names nothing). `expect`: what must stand
   * in its way as things are ("off", "paused", "fuse", ...), or nothing (default). The wake-ups already
   * logged are remembered, so `expectWake` finds the one this step asked for. */
  async wakeNow(run, ctx, { expect = null } = {}) {
    ctx.wakes = new Set((await run.operator('GET', '/initiative')).log.filter(entry => entry.type === 'wake').map(entry => entry.id));
    const value = await run.operator('POST', '/initiative/wake', {});
    if ((value.blocked ?? null) !== expect) fail(`the wake-up is held back by ${value.blocked ?? 'nothing'}, expected ${expect ?? 'nothing'}`);
  },
  /** The wake-up `wakeNow` asked for, as the operator's page shows it (GET /initiative): waits until it is logged and
   * nothing is out, then checks how it ended (`outcome`), what she did (`did`: fields of the log entry's own), how
   * many `cards` she was given, a `mood` she wrote in it, and `reach`: the people she named, in order, each
   * `{ person (a name; null: no card's label), check, outcome?, reason?, reasonAbsent? }`. With an `outcome` the step
   * waits until the request to that person has ended that way; `reason` must be in her reason as Authority kept it,
   * `reasonAbsent` (a text or a list) must not. `fuse`: the entry records that this high fuse was hit.
   * The page never holds an account number, nor any of `pageAbsent`. With `watched: true` it is instead the short
   * wake-up that followed a video she chose in that one. */
  async expectWake(run, ctx, { outcome = 'done', did = {}, cards, mood, reach, fuse, watched = false, pageAbsent = [], timeoutMs = 90000 }) {
    if (!ctx.wakes) fail('expectWake: no wakeNow in this scenario');
    const fresh = value => value.log.find(entry => entry.type === 'wake' && (entry.reason === 'watched') === watched && !ctx.wakes.has(entry.id));
    const wanted = reach ?? [], settled = entry => wanted.every((item, index) => item.outcome === undefined || entry.reach?.[index]?.check !== 'accepted' || entry.reach[index].outcome === item.outcome);
    const page = await run.poll(async () => { const value = await run.operator('GET', '/initiative'); const entry = fresh(value); return entry && !value.out && settled(entry) ? value : null; }, timeoutMs, 'she never woke, or a request from her wake-up did not end as expected');
    const text = JSON.stringify(page), leaked = [run.data.bot, ...Object.values(run.data.people)].find(account => text.includes(account.qq));
    if (leaked) fail(`the wake-up page contains the account number ${leaked.qq}`);
    const shown = list(pageAbsent).find(value => text.includes(value));
    if (shown) fail(`the wake-up page contains ${JSON.stringify(shown)}`);
    const entry = fresh(page);
    if (entry.outcome !== outcome) fail(`the wake-up ended as ${entry.outcome}, expected ${outcome}`);
    for (const [key, value] of Object.entries(did)) if (entry.did?.[key] !== value) fail(`the wake-up log says ${key}: ${JSON.stringify(entry.did?.[key])}, expected ${JSON.stringify(value)}`);
    if (cards !== undefined && entry.counts?.cards !== cards) fail(`she was given ${entry.counts?.cards} card(s), expected ${cards}`);
    if (mood !== undefined && !page.moods.some(item => item.text === mood && item.wakeId === entry.id)) fail(`the page does not show the mood ${JSON.stringify(mood)} under this wake-up`);
    if (fuse !== undefined && !entry.fuses?.includes('fuse:' + fuse)) fail(`the wake-up log records the fuses ${JSON.stringify(entry.fuses)}, expected fuse:${fuse}`);
    if (reach !== undefined) {
      if (!Array.isArray(entry.reach) || entry.reach.length !== reach.length) fail(`the wake-up log names ${entry.reach?.length} person(s), expected ${reach.length}`);
      for (const [index, item] of reach.entries()) {
        const logged = entry.reach[index], label = item.person === null ? null : await run.personLabel(item.person);
        if (logged.person !== null && !/^p-[0-9a-f]{6}$/.test(logged.person)) fail('the wake-up log names a person by something other than an opaque label');
        if (item.person !== undefined && logged.person !== label) fail(`reach ${index + 1} names ${logged.person}, expected ${item.person} (${label})`);
        if (logged.check !== item.check) fail(`reach ${index + 1} was ${logged.check}, expected ${item.check}`);
        if (logged.check !== 'accepted' && (logged.reason !== undefined || logged.initiationId !== undefined)) fail(`reach ${index + 1} was refused, yet its reason or a request was kept`);
        if (item.outcome !== undefined && logged.outcome !== item.outcome) fail(`the request of reach ${index + 1} ended as ${logged.outcome}, expected ${item.outcome}`);
        if (item.reason !== undefined && !logged.reason?.includes(item.reason)) fail(`the reason of reach ${index + 1} is ${JSON.stringify(logged.reason)}, expected it to contain ${JSON.stringify(item.reason)}`);
        const kept = list(item.reasonAbsent ?? []).find(value => logged.reason?.includes(value));
        if (kept) fail(`the reason of reach ${index + 1} still contains ${JSON.stringify(kept)}`);
      }
    }
  },
  /** Her work time that the wake-up `wakeNow` asked for (she asked with companion_self `work`), as the operator's page
   * shows it (GET /initiative): waits until its log entry (`type: 'work'`, `wakeId` that wake-up's) is there and nothing
   * is out, then checks how it ended (`outcome`), how many times the executor reported a write (`wrote`), and that her
   * workspace as reported lists each of `files` (paths). The page never holds an account number, nor any of
   * `pageAbsent` (what she wrote into a file: the page has sizes, names and times only). */
  async expectWork(run, ctx, { outcome = 'done', wrote, files = [], pageAbsent = [], timeoutMs = 120000 }) {
    if (!ctx.wakes) fail('expectWork: no wakeNow in this scenario');
    const asked = value => value.log.find(entry => entry.type === 'wake' && !ctx.wakes.has(entry.id));
    const work = value => value.log.find(entry => entry.type === 'work' && entry.wakeId === asked(value)?.id);
    const page = await run.poll(async () => { const value = await run.operator('GET', '/initiative'); return work(value) && !value.out ? value : null; }, timeoutMs, 'her work time was never handed out, or did not end');
    const text = JSON.stringify(page), leaked = [run.data.bot, ...Object.values(run.data.people)].find(account => text.includes(account.qq));
    if (leaked) fail(`the initiative page contains the account number ${leaked.qq}`);
    const shown = list(pageAbsent).find(value => text.includes(value));
    if (shown) fail(`the initiative page contains ${JSON.stringify(shown)}`);
    const entry = work(page);
    if (entry.outcome !== outcome) fail(`her work time ended as ${entry.outcome}, expected ${outcome}`);
    if (wrote !== undefined && entry.did?.wrote !== wrote) fail(`the work log says wrote: ${JSON.stringify(entry.did?.wrote)}, expected ${wrote}`);
    if (Array.isArray(entry.reach) && entry.reach.length) fail('her work time names somebody');
    for (const file of list(files)) if (!page.workspace?.list?.some(item => item.path === file)) fail(`her workspace as reported does not list ${JSON.stringify(file)}`);
  },
  /** The model requests of her work time in this scenario (the typed text starts with the work-time marker): each
   * offers the tool companion_workspace (and `recall` when the operator's `unifiedRecall` is on) and holds nothing that identifies a person (no account number, person ID
   * or conversation ID, no label of `noCards`) and none of the `absent` texts (what people said). Some answer to a tool
   * result holds `read` (what a file of hers gave back). Every other chat request of the scenario offers no
   * companion_workspace and holds none of the `onlyHere` texts (what she wrote into her files). */
  async expectWorkRequest(run, ctx, { absent = [], noCards = [], read, onlyHere = [] }) {
    const log = run.modelLog(ctx).filter(entry => entry.stream), OPEN = '[工作区时间 · 这不是任何人发来的话]';
    const whole = entry => [entry.system, entry.context, entry.userText, entry.rest].join('\n'), works = log.filter(entry => entry.userText.startsWith(OPEN));
    if (!works.length) fail('the model received no work-time request');
    const labels = []; for (const name of list(noCards)) labels.push(await run.personLabel(name));
    for (const entry of works) {
      if (!['companion_workspace', 'companion_workspace,recall'].includes(entry.tools.join(','))) fail(`a work-time request offers the tools ${JSON.stringify(entry.tools)}`);
      const text = whole(entry), account = [run.data.bot, ...Object.values(run.data.people)].find(item => text.includes(item.qq));
      if (account) fail(`a work-time request contains the account number ${account.qq}`);
      const found = /private:|person:/.exec(text) ?? [...list(absent), ...labels].find(value => text.includes(value));
      if (found) fail(`a work-time request contains ${JSON.stringify(typeof found === 'string' ? found : found[0])}`);
    }
    if (read !== undefined && !works.some(entry => entry.afterTool && entry.toolResult?.includes(read))) fail(`no tool result of her work time holds ${JSON.stringify(read)}`);
    for (const entry of log.filter(item => !item.userText.startsWith(OPEN))) {
      if (entry.tools.includes('companion_workspace')) fail(`the request for ${JSON.stringify(entry.userText.slice(0, 40))} offers companion_workspace`);
      const found = list(onlyHere).find(value => whole(entry).includes(value) || entry.toolResult?.includes(value));
      if (found) fail(`the request for ${JSON.stringify(entry.userText.slice(0, 40))} contains ${JSON.stringify(found)}, which belongs to her work time`);
    }
  },
  /** Whether a high fuse stands for today on the operator's page (GET /initiative `fuse`): `name`, or `none: true`. */
  async expectFuse(run, _ctx, { name, none }) {
    const fuse = (await run.operator('GET', '/initiative')).fuse;
    if (none ? fuse !== null : fuse?.name !== name) fail(`the fuse on the page is ${JSON.stringify(fuse)}, expected ${none ? 'none' : name}`);
  },
  /** The model requests of her wake-up in this scenario (the typed text starts with the wake-up marker): each offers
   * the tool companion_self (and `recall` when the operator's `unifiedRecall` is on) and holds nothing that identifies a person outside Authority (no account number, no
   * person ID, no conversation ID) and none of the `absent` texts (what people said; anything of somebody who has no
   * card). The newest one's briefing has a card for each of `cards` (names; their opaque labels) and none for
   * `noCards`. Every other chat request of the scenario offers no such tool and holds none of the `onlyHere` texts
   * (what she wrote down in the wake-up, what only a card told her). */
  async expectWakeRequest(run, ctx, { absent = [], onlyHere = [], cards = [], noCards = [] }) {
    const log = run.modelLog(ctx).filter(entry => entry.stream), OPEN = '[私下时间 · 这不是任何人发来的话]';
    if (!log.every(entry => [entry.system, entry.context, entry.rest].every(value => typeof value === 'string') && Array.isArray(entry.tools))) fail('the model request log lacks system/context/rest/tools');
    const whole = entry => [entry.system, entry.context, entry.userText, entry.rest].join('\n'), wakes = log.filter(entry => entry.userText.startsWith(OPEN));
    if (!wakes.length) fail('the model received no wake-up request');
    for (const entry of wakes) {
      if (!['companion_self', 'companion_self,recall'].includes(entry.tools.join(','))) fail(`a wake-up request offers the tools ${JSON.stringify(entry.tools)}`);
      const text = whole(entry), account = [run.data.bot, ...Object.values(run.data.people)].find(item => text.includes(item.qq));
      if (account) fail(`a wake-up request contains the account number ${account.qq}`);
      const found = /private:|person:/.exec(text) ?? list(absent).find(value => text.includes(value));
      if (found) fail(`a wake-up request contains ${JSON.stringify(typeof found === 'string' ? found : found[0])}`);
    }
    const briefing = wakes.at(-1).userText;
    for (const name of list(cards)) if (!briefing.includes(`[${await run.personLabel(name)}]`)) fail(`the briefing has no card for ${name}`);
    for (const name of list(noCards)) if (briefing.includes(await run.personLabel(name))) fail(`the briefing has a card for ${name}, who may not be reached out to`);
    for (const entry of log.filter(item => !item.userText.startsWith(OPEN))) {
      if (entry.tools.includes('companion_self')) fail(`the request for ${JSON.stringify(entry.userText.slice(0, 40))} offers companion_self`);
      const found = list(onlyHere).find(value => whole(entry).includes(value));
      if (found) fail(`the request for ${JSON.stringify(entry.userText.slice(0, 40))} contains ${JSON.stringify(found)}, which belongs to her wake-up`);
    }
  },
  /** The operator's "try it on me" (POST /initiative/poke with an empty body: the route takes no target). `expect`:
   * "waiting" (registered for the bridge to fetch) or the outcome it must be closed with at once. The request is
   * remembered for `expectInitiation`. */
  async poke(run, ctx, { expect = 'waiting' } = {}) {
    const value = await run.operator('POST', '/initiative/poke', {});
    if (value.already) fail('an earlier initiation is still open');
    if (value.owner !== true) fail('the poke is not about the owner');
    const got = value.status === 'closed' ? value.outcome : value.status;
    if (got !== expect) fail(`the poke is ${got}, expected ${expect}`);
    ctx.initiation = value.id;
  },
  /** How the poked request ended (operator GET /initiative/log): waits until it is closed, then its outcome must be
   * `outcome`. The list never holds an account number. */
  async expectInitiation(run, ctx, { outcome, timeoutMs = 60000 }) {
    if (!ctx.initiation) fail('expectInitiation: no poke in this scenario');
    const ended = await run.poll(async () => {
      const log = await run.operator('GET', '/initiative/log');
      const leaked = [run.data.bot, ...Object.values(run.data.people)].find(account => JSON.stringify(log).includes(account.qq));
      if (leaked) fail(`the initiation list contains the account number ${leaked.qq}`);
      const item = log.items.find(entry => entry.id === ctx.initiation);
      return item?.status === 'closed' ? item : null;
    }, timeoutMs, 'the initiation never ended');
    if (ended.outcome !== outcome) fail(`the initiation ended as ${ended.outcome}, expected ${outcome}`);
  },
  /** The newest job of `capability` on the operator's list (GET /jobs): one she registered herself
   * (companion_activity), which the runner has no id of. Waits until its state is `status` and telling the person
   * stands as `notice` ("none", "pending", "carry", "issued", or how it was closed: "sent", "carried", ...). A finished
   * job shows its result, a refused one its reason (`code`). The list never holds an account number. The job must be
   * the owner's; with `owner: false` it must be somebody else's (a friend shared a video). */
  async expectJob(run, ctx, { capability, status, notice, code, owner = true, timeoutMs = 60000 }) {
    if (capability === undefined) fail('expectJob: no capability named');
    let seen = null;
    const told = entry => entry.notice.state === 'closed' ? entry.notice.outcome : entry.notice.state;
    try {
      await run.poll(async () => {
        const listing = await run.operator('GET', '/jobs');
        const leaked = [run.data.bot, ...Object.values(run.data.people)].find(account => JSON.stringify(listing).includes(account.qq));
        if (leaked) fail(`the job list contains the account number ${leaked.qq}`);
        seen = listing.jobs.find(entry => entry.capability === capability) ?? null;
        return seen && seen.status === status && (notice === undefined || told(seen) === notice);
      }, timeoutMs, 'timeout');
    } catch (error) { if (error.message !== 'timeout') throw error; fail(`the job is ${seen ? `${seen.status}, telling ${told(seen)}` : 'not listed'}, expected ${status}${notice === undefined ? '' : ', telling ' + notice}`); }
    if (seen.owner !== owner) fail(owner ? 'the job is not the owner\'s' : 'the job is the owner\'s');
    if (code !== undefined && seen.failureCode !== code) fail(`the job's reason is ${seen.failureCode}, expected ${code}`);
    if (status === 'done' && !['dropped'].includes(String(told(seen)).split(':')[0]) && !(typeof seen.result === 'string' && seen.result)) fail('the finished job shows no result');
  },
  /** `noteCompletions` remembers the completion requests on the operator's list (GET /initiative/log);
   * `expectCompletions` then requires exactly these new ones since, oldest first, each closed with the given outcome:
   * how often she was asked to tell a finished job, and how each telling ended. One that is not about the owner's
   * job reads `not-the-owner:<outcome>` (a friend's video). */
  async noteCompletions(run, ctx) { ctx.completions = new Set((await run.operator('GET', '/initiative/log')).items.filter(item => item.kind === 'completion').map(item => item.id)); },
  async expectCompletions(run, ctx, { outcomes, timeoutMs = 60000 }) {
    if (!ctx.completions) fail('expectCompletions: no noted completions');
    let seen;
    const since = async () => (await run.operator('GET', '/initiative/log')).items.filter(item => item.kind === 'completion' && !ctx.completions.has(item.id)).reverse().map(item => (item.owner !== true ? 'not-the-owner:' : '') + (item.status === 'closed' ? item.outcome : item.status));
    try { await run.poll(async () => JSON.stringify(seen = await since()) === JSON.stringify(outcomes), timeoutMs, 'timeout'); } catch (error) { if (error.message !== 'timeout') throw error; fail(`the completions since are ${JSON.stringify(seen)}, expected ${JSON.stringify(outcomes)}`); }
  },
  /** The fake OneBot leaves the next `count` sends without a receipt, as when the platform's answer is lost. */
  async loseReceipts(run, _ctx, { count }) { await run.onebot('POST', '/lose-receipts', { count }); },
  /** Sends towards `to` that got no receipt during this scenario (never counted as delivered): exactly `count`. */
  async expectLostSends(run, _ctx, { to, count }) {
    const lost = (await run.onebot('GET', '/state')).lost;
    if (!Array.isArray(lost)) fail('this fake OneBot does not record lost sends');
    const actual = lost.filter(item => item.user_id === run.qq(to)).length, others = lost.filter(item => item.user_id !== run.qq(to));
    if (actual !== count || others.length) fail(`${actual} send(s) to ${to} went without a receipt (and ${others.length} to others), expected ${count} (and 0)`);
  },
  /** Runs the model was asked for during this scenario whose typed text or event block contains `userText`
   * (first requests only, tool continuations apart): exactly `count`. */
  async expectModelCalls(run, ctx, { userText, count }) {
    const actual = run.modelLog(ctx).filter(entry => entry.stream && !entry.afterTool && entry.userText.includes(userText)).length;
    if (actual !== count) fail(`the model was asked ${actual} time(s) for ${JSON.stringify(userText)}, expected ${count}`);
  },
  /** `noteMessages` remembers how many lines Authority holds of `person`'s private conversation (operator
   * GET /conversations; `channel`: "qq" (default) or "mock"); `expectMessages` then requires exactly `added` more:
   * what was really said and delivered. */
  async noteMessages(run, ctx, { person, channel = 'qq' }) {
    // A reply is recorded a moment after it is delivered: note the count once it has stopped moving.
    let count = await run.messageCount(person, channel);
    for (let i = 0; i < 20; i++) { await run.sleep(400); const again = await run.messageCount(person, channel); if (again === count) break; count = again; }
    (ctx.messages ??= new Map()).set(`${channel}:${person}`, count);
  },
  async expectMessages(run, ctx, { person, added, channel = 'qq', timeoutMs = 15000 }) {
    const before = ctx.messages?.get(`${channel}:${person}`) ?? fail(`expectMessages: no noted count for ${person}`);
    let seen;
    try { await run.poll(async () => (seen = await run.messageCount(person, channel) - before) === added, timeoutMs, 'timeout'); } catch (error) { if (error.message !== 'timeout') throw error; fail(`Authority holds ${seen} more line(s) of ${person}, expected ${added}`); }
  },
  /** A run she started herself keeps the request prefix. The chain is: the last request whose typed text contains
   * `before`, every request of the initiated run (an event block marked as not the person's words stands where a
   * message would be, after a note saying nobody wrote), the first request whose typed text contains `after`. Each
   * is the one before it plus new messages, with the same system message; at most `trims` steps may instead have
   * only lost the oldest messages (a batch trim). No ordinary request carries the note line of an initiated run. */
  async expectInitiatedPrefix(run, ctx, { before, after, trims = 1 }) {
    const log = run.modelLog(ctx).filter(entry => entry.stream), EVENT = '[后台事件 · 这不是对方发来的话]', NOTE = '这一条不是对方发来的消息';
    if (!log.every(entry => Array.isArray(entry.hashes) && entry.hashes.length > 1 && typeof entry.system === 'string' && typeof entry.context === 'string')) fail('the model request log lacks hashes/system/context');
    const earlier = log.findLast(entry => entry.userText.includes(before)), later = log.find(entry => entry.userText.includes(after)), initiated = log.filter(entry => entry.userText.startsWith(EVENT));
    if (!earlier || !later || !initiated.length) fail(`the model log lacks ${!earlier ? JSON.stringify(before) : !later ? JSON.stringify(after) : 'an initiated run'}`);
    if (!initiated.every(entry => entry.context.includes(NOTE))) fail('an initiated run was sent without the note saying nobody wrote');
    const ordinary = log.find(entry => !entry.userText.startsWith(EVENT) && entry.context.includes(NOTE));
    if (ordinary) fail(`the ordinary request for ${JSON.stringify(ordinary.userText.slice(0, 40))} carries the note of an initiated run`);
    const chain = [earlier, ...initiated, later];
    let cuts = 0;
    for (let i = 1; i < chain.length; i++) {
      const what = `request ${i + 1} of the chain (${JSON.stringify(chain[i].userText.slice(0, 40))})`;
      if (chain[i].system !== chain[0].system) fail(`${what} has another system message`);
      if (extends_(chain[i].hashes, chain[i - 1].hashes) && chain[i].hashes.length > chain[i - 1].hashes.length) continue;
      if (!trimmed(chain[i].hashes, chain[i - 1].hashes)) fail(`${what} does not start with the request before it`);
      if (++cuts > trims) fail(`${what}: the history start moved ${cuts} times in ${chain.length} requests`);
    }
  },
  /** How many lines of the person make a private chat lively (operator POST /conversation/settings `zestMessages`);
   * the answer must carry the value set. */
  async zestMessages(run, _ctx, { value }) {
    const set = await run.operator('POST', '/conversation/settings', { zestMessages: value });
    if (set?.zestMessages !== value) fail(`the lively-chat threshold is ${JSON.stringify(set?.zestMessages)}, expected ${value}`);
  },
  /** The unified memory tools (operator POST /conversation/settings `unifiedRecall`): `recall` and `remember` in a
   * chat in place of companion_scope, `recall` in her wake-ups and work time as well; the answer must carry the switch. */
  async unifiedRecall(run, _ctx, { enabled }) {
    const set = await run.operator('POST', '/conversation/settings', { unifiedRecall: enabled });
    if (set?.unifiedRecall !== enabled) fail(`the unified memory tools switch is ${JSON.stringify(set?.unifiedRecall)}, expected ${enabled}`);
  },
  /** Her own next line while a private chat is lively (operator POST /initiative/settings `followup`); the answer must
   * carry the switch as set. The requests of that kind already on the list are remembered, so `expectFollowups` looks
   * at this scenario's only. */
  async followup(run, ctx, { enabled }) {
    const set = await run.operator('POST', '/initiative/settings', { followup: { enabled } });
    if (set?.followup?.enabled !== enabled) fail(`the lively-chat follow-up switch is ${JSON.stringify(set?.followup?.enabled)}, expected ${enabled}`);
    ctx.followups ??= new Set((await run.operator('GET', '/initiative/log')).items.filter(item => item.source === 'zest').map(item => item.id));
  },
  /** The requests for her next line in a lively chat made since `followup` (operator GET /initiative/log), oldest first:
   * waits until there are as many as `outcomes` and all are closed, then each must have ended as listed. The list
   * never holds an account number. */
  async expectFollowups(run, ctx, { outcomes, timeoutMs = 150000 }) {
    if (!ctx.followups) fail('expectFollowups: no followup step in this scenario');
    const ended = await run.poll(async () => {
      const log = await run.operator('GET', '/initiative/log');
      const leaked = [run.data.bot, ...Object.values(run.data.people)].find(account => JSON.stringify(log).includes(account.qq));
      if (leaked) fail(`the initiation list contains the account number ${leaked.qq}`);
      const items = log.items.filter(item => item.source === 'zest' && !ctx.followups.has(item.id)).reverse();
      return items.length >= outcomes.length && items.every(item => item.status === 'closed') ? items : null;
    }, timeoutMs, `the follow-ups never came to ${outcomes.length}, all ended`);
    if (JSON.stringify(ended.map(item => item.outcome)) !== JSON.stringify(outcomes)) fail(`the follow-ups ended as ${JSON.stringify(ended.map(item => item.outcome))}, expected ${JSON.stringify(outcomes)}`);
  },
  /** The daily cap through the real operator route (POST /spend/settings): a number, or "spent" (what is spent so
   * far today, down to the fen and at least ¥0.01, so that the next paid call is refused); with `headroomYuan`,
   * "spent" is that much more, up to the fen (the next calls run until one costs more than that). */
  async spendSettings(run, _ctx, { dailyCapYuan, headroomYuan = 0 }) {
    const spent = dailyCapYuan === 'spent' ? (await run.operator('GET', '/spend')).spentYuan : 0;
    const cap = dailyCapYuan !== 'spent' ? dailyCapYuan : Math.max(0.01, headroomYuan ? Math.ceil((spent + headroomYuan) * 100) / 100 : Math.floor(spent * 100) / 100);
    await run.operator('POST', '/spend/settings', { dailyCapYuan: cap });
  },
  async expectSpend(run, _ctx, { tier, timeoutMs = 10000 }) {
    await run.poll(async () => (await run.operator('GET', '/spend')).tier === tier, timeoutMs, `spend tier never became ${tier}`);
  },
  /** One paid call at the gateway's own exit, the way the content service makes it (staging has no image runtime,
   * so a picture cannot come in through QQ): `kind` "vision" (a 1x1 picture with `text` as the question), "sticker" (the
   * same, marked as a first look at a sticker) or "search" (`text` as the query). `expect`: "ok", or the gateway's refusal code. */
  async gatewayCall(run, _ctx, { kind, text, expect = 'ok' }) {
    if (typeof run.gateway !== 'function') fail('gatewayCall needs --inference-socket and --inference-token-file');
    const [route, body] = ['vision', 'sticker'].includes(kind) ? ['/v1/vision/describe', { imageBase64: MOCK_IMAGE, mime: 'image/png', question: text, ...(kind === 'sticker' ? { purpose: 'sticker' } : {}) }] : kind === 'search' ? ['/v1/web/search', { query: text }] : fail(`gatewayCall: unknown kind ${JSON.stringify(kind)}`);
    const outcome = await run.gateway(route, body);
    if (outcome !== expect) fail(`the gateway answered ${outcome} to a ${kind} call, expected ${expect}`);
  },
  /** A provider's key through the real operator routes (POST /providers/key, /providers/clear): `action` "set"
   * stores the visibly fake key, "clear" removes it. The listing (GET /providers) must then say so. */
  async providerKey(run, _ctx, { provider, action }) {
    if (!['set', 'clear'].includes(action)) fail(`providerKey: unknown action ${JSON.stringify(action)}`);
    await run.operator('POST', action === 'set' ? '/providers/key' : '/providers/clear', { provider, ...(action === 'set' ? { apiKey: MOCK_PROVIDER_KEY } : {}) });
    const listed = (await run.operator('GET', '/providers')).providers;
    if (listed.find(item => item.id === provider)?.configured !== (action === 'set')) fail(`provider ${provider} is not listed as ${action === 'set' ? 'configured' : 'not configured'}`);
    if (JSON.stringify(listed).includes(MOCK_PROVIDER_KEY.slice(0, 12))) fail('the provider listing contains the key');
  },
  /** One operation of a provider adapter through the gateway's three actions, the way the content service will
   * call them: submit, ask until the job has ended (at most `maxPolls` times), fetch its first file (which must be
   * a PNG). `expect`: "done", "failed", or the code the submit is refused with. */
  async providerJob(run, _ctx, { operation, prompt, expect = 'done', maxPolls = 5 }) {
    if (typeof run.gatewayAnswer !== 'function') fail('providerJob needs --inference-socket and --inference-token-file');
    const submitted = await run.gatewayAnswer('/v1/provider/submit', { operation, input: { prompt } });
    if (submitted.code) { if (submitted.code !== expect) fail(`the gateway refused ${operation} with ${submitted.code}, expected ${expect}`); return; }
    let job = submitted.value, polls = 0;
    for (; job.state === 'pending' && polls < maxPolls; polls++) {
      const asked = await run.gatewayAnswer('/v1/provider/status', { job: job.job });
      if (asked.code) fail(`asking about the ${operation} job was refused with ${asked.code}`);
      job = asked.value;
    }
    if (job.state !== expect) fail(`the ${operation} job is ${job.state} after ${polls} polls, expected ${expect}`);
    if (expect !== 'done') return;
    const file = await run.gatewayAnswer('/v1/provider/fetch', { job: job.job, output: 0 });
    if (file.code || file.type !== 'image/png' || file.bytes.subarray(1, 4).toString('latin1') !== 'PNG') fail(`fetching the ${operation} result gave ${file.code ?? file.type}, expected a PNG`);
  },
  /** `noteUsage` remembers today's usage rows (operator GET /usage); `expectUsage` then requires exactly these changes
   * of one capability's row since: `used`, `calls`, `ok`, `failed` (default 0 each) and `denied` ({ reason: count },
   * default none). The ledger is written after the call it counts, so this waits for it. */
  async noteUsage(run, ctx) { ctx.usage = await usageRows(run); },
  async expectUsage(run, ctx, { capability, used = 0, calls = 0, ok = 0, failed = 0, denied = {}, timeoutMs = 15000 }) {
    const before = ctx.usage?.[capability] ?? fail(`expectUsage: no noted usage row for ${capability}`), wanted = JSON.stringify({ used, calls, ok, failed, denied: Object.entries(denied).sort() });
    let seen;
    const since = async () => {
      const now = (await usageRows(run))[capability];
      return JSON.stringify({ ...Object.fromEntries(['used', 'calls', 'ok', 'failed'].map(key => [key, now[key] - before[key]])), denied: Object.keys(now.denied).map(reason => [reason, now.denied[reason] - (before.denied[reason] ?? 0)]).filter(([, n]) => n).sort() });
    };
    try { await run.poll(async () => (seen = await since()) === wanted, timeoutMs, 'timeout'); } catch (error) { if (error.message !== 'timeout') throw error; fail(`usage of ${capability} changed by ${seen}, expected ${wanted}`); }
  },
  /** The ledger and the spend meter agree on today's money: the paid rows of each spend category add up to that
   * category's amount (operator GET /usage against GET /spend; vision and sticker share one), and all rows add up to what
   * was spent. At least `minPaidRows` rows cost something. */
  async expectUsageMatchesSpend(run, _ctx, { minPaidRows = 1, timeoutMs = 15000 }) {
    let seen;
    const micros = value => Math.round(value * 1e6);
    const agree = async () => {
      const usage = await run.operator('GET', '/usage'), spend = await run.operator('GET', '/spend'), paid = usage.rows.filter(row => row.spendCategory);
      const categories = {};
      for (const row of paid) categories[row.spendCategory] = (categories[row.spendCategory] ?? 0) + micros(row.costYuan);
      seen = { day: [usage.day, spend.day], rows: Object.fromEntries(paid.map(row => [row.id, [row.costYuan, spend.byTier[row.spendCategory]]])), total: [paid.reduce((sum, row) => sum + micros(row.costYuan), 0), micros(spend.spentYuan)] };
      return usage.day === spend.day && Object.entries(categories).every(([category, amount]) => amount === micros(spend.byTier[category])) && seen.total[0] === seen.total[1] && paid.filter(row => row.costYuan > 0).length >= minPaidRows;
    };
    try { await run.poll(agree, timeoutMs, 'timeout'); } catch (error) { if (error.message !== 'timeout') throw error; fail(`the usage ledger and the spend meter disagree: ${JSON.stringify(seen)}`); }
  },
  /** One reply sent as several messages: the not-yet-matched messages delivered to `to`, in the order they
   * were sent, must be `minParts`..`maxParts` messages of at most `maxChars` characters each that together
   * are `text`, apart from white space and full stops (。: a message drops the one it ends with, capabilities/qq/split.js). */
  async expectSplitReply(run, ctx, { to, text, minParts = 2, maxParts = 4, maxChars = 60, timeoutMs = 60000 }) {
    const squeeze = value => value.replace(/\s+|。/g, ''), whole = squeeze(text);
    const pending = async () => (await run.sent()).filter(item => item.user_id === run.qq(to) && !ctx.matched.has(item.message_id));
    let parts = [];
    await run.poll(async () => { parts = await pending(); return parts.length > maxParts || squeeze(parts.map(item => item.text).join('')).length >= whole.length; }, timeoutMs, `${to} did not receive the whole reply`).catch(error => fail(`${error.message}: got ${parts.length} message(s) ${JSON.stringify(parts.map(item => item.text.slice(0, 20)))}`));
    for (const item of parts) ctx.matched.add(item.message_id);
    if (parts.length < minParts || parts.length > maxParts) fail(`${to} received the reply as ${parts.length} message(s), expected ${minParts}..${maxParts}`);
    const long = parts.find(item => item.text.length > maxChars);
    if (long) fail(`a message to ${to} has ${long.text.length} characters, more than ${maxChars}: ${JSON.stringify(long.text.slice(0, 40))}`);
    if (squeeze(parts.map(item => item.text).join('')) !== whole) fail(`the messages to ${to} do not add up to the reply, in order: ${JSON.stringify(parts.map(item => item.text.slice(0, 20)))}`);
  },
  /** The memory-hub note of every request for the run whose typed text contains `userText` tells the time in
   * one line, as Beijing wall-clock time within `toleranceMs` of when the model was really asked (the real
   * time, not a world clock that stopped during a pause); the note and the system message carry no UTC timestamp. */
  async expectBeijingTime(run, ctx, { userText, toleranceMs = 120000 }) {
    for (const entry of requestsOf(run, ctx, userText)) {
      if (typeof entry.context !== 'string' || !Number.isFinite(entry.at)) fail('the model request log lacks context/at');
      const lines = entry.context.match(/^现在是 .*$/gm) ?? [], told = /^现在是 (\d{4})年(\d{1,2})月(\d{1,2})日 周([日一二三四五六]) (\d\d):(\d\d)（北京时间）$/.exec(lines[0] ?? '');
      if (lines.length !== 1 || !told) fail(`the note for ${JSON.stringify(userText)} has no single Beijing time line: ${JSON.stringify(lines)}`);
      const [year, month, day, , hour, minute] = told.slice(1).map(Number), at = Date.UTC(year, month - 1, day, hour - 8, minute);
      if ('日一二三四五六'[new Date(at + 8 * 3600000).getUTCDay()] !== told[4]) fail(`the note names the wrong weekday: ${lines[0]}`);
      // The line is to the minute: the request may be up to a minute later than it says.
      if (entry.at - at < -toleranceMs || entry.at - at > 60000 + toleranceMs) fail(`the note says ${JSON.stringify(lines[0])}, but the model was asked at ${new Date(entry.at).toISOString()}`);
      const utc = /\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?Z/.exec(entry.context + '\n' + entry.system);
      if (utc) fail(`the model was shown the UTC timestamp ${utc[0]}`);
    }
  },
  /** Tool results the model was sent back during the run whose typed text contains `userText`, in order: the
   * `nth` one (1 = the first) must contain `contains` and must not contain `absent`. */
  async expectToolResult(run, ctx, { userText, nth = 1, contains, absent }) {
    const results = requestsOf(run, ctx, userText).filter(entry => entry.afterTool).map(entry => entry.toolResult);
    if (results.some(text => typeof text !== 'string')) fail('the model request log lacks toolResult');
    if (results.length < nth) fail(`the model got ${results.length} tool result(s) for ${JSON.stringify(userText)}, expected at least ${nth}`);
    if (!includes(results[nth - 1], { contains, absent })) fail(`tool result ${nth} for ${JSON.stringify(userText)} ${contains !== undefined && !results[nth - 1].includes(contains) ? 'lacks ' + JSON.stringify(contains) : 'contains ' + JSON.stringify(absent)}: ${JSON.stringify(results[nth - 1].slice(0, 200))}`);
  },
};

export class Runner {
  /** operator(method, route, body) and onebot(method, route, body) resolve to the `value` of an ok envelope. */
  /** gateway(route, body) (optional) posts to the staged gateway's inference socket and resolves to "ok" or the refusal code. */
  /** gatewayAnswer(route, body) (optional) does the same and resolves to { value } (a JSON answer), { bytes, type } (a file) or { code }. */
  /** mock(method, route, body) (optional) is the control socket of the second channel (fake-channel.mjs). */
  /** wechat(method, route, body) (optional) is the control socket of the fake WeChat screen driver (fake-driver.mjs). */
  /** `room` (optional): a passcode -> `{ status, text }` of the room page's POST /diary; `roomState`: of its GET /state. */
  constructor({ data, operator, onebot, mock, wechat, gateway, gatewayAnswer, room, roomState, modelScript, modelLog, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), say = () => {} }) {
    Object.assign(this, { data: validateScenarios(data), operator, onebot, mock, wechat, gateway, gatewayAnswer, room, roomState, modelScriptFile: modelScript, modelLogFile: modelLog, sleep, report: say });
    this.owner = Object.keys(data.people).find(name => data.people[name].owner);
  }
  qq(name) { return this.data.people[name].qq; }
  wechatCode(name) { return this.data.wechat?.[name] ?? fail(`${name} has no WeChat remark code in the scenario file`); }
  nameOf(qq) { return Object.keys(this.data.people).find(name => this.data.people[name].qq === qq) ?? qq; }
  /** The name Authority gave the person when they were admitted: on QQ, or (`"channel": "mock"`) on the second channel. */
  personId(name) { return this.data.people[name].owner ? 'person:owner' : this.data.people[name].channel === 'mock' ? 'person:mock:' + name : 'person:qq:' + this.qq(name); }
  /** The opaque label Authority shows for a person (operator /people). */
  async personLabel(name) {
    const person = (await this.operator('GET', '/people')).people.find(item => item.personId === this.personId(name));
    return person?.label ?? fail(`${name} is not a person in Authority`);
  }
  /** Every page of operator GET /memory for `filter` ("" or "person=<label>&"), newest first. */
  async memoryPages(filter, pageSize = 100) {
    const pages = [];
    for (let before; ;) {
      const page = await this.operator('GET', `/memory?${filter}limit=${pageSize}${before === undefined ? '' : '&beforeRevision=' + before}`);
      pages.push(page);
      if (page.more !== true || !page.items.length) return pages;
      if (pages.length >= 200) fail('the memory listing does not end');
      before = Math.min(...page.items.map(item => item.revision));
    }
  }
  /** The newest diaries of the current format (operator GET /memory, first page). */
  async diaries() { return (await this.operator('GET', '/memory?limit=100')).diaries.filter(diary => diary.v === 2 && typeof diary.text === 'string'); }
  /** The active machine digests of a person (operator GET /memory, every page). */
  async digests(name) {
    const label = await this.personLabel(name);
    return (await this.memoryPages(`person=${label}&`)).flatMap(page => page.items).filter(item => item.kind === 'digest' && item.status === 'active' && typeof item.summary === 'string');
  }
  async sent() { return (await this.onebot('GET', '/state')).sent; }
  // Groups of the scenario file: the platform's group number, the conversation Authority binds for it, and the label
  // Authority gives one member inside it (authority/src/context.js `opaqueMember`).
  groupId(name) { return this.data.groups?.[name]?.id ?? fail(`unknown group ${name}`); }
  groupStream(name) { return `qq:${this.data.bot.qq}:group:${this.groupId(name)}`; }
  memberLabel(group, person) { return 'm-' + createHash('sha256').update(`qq\0${this.groupStream(group)}\0qq:${this.data.bot.qq}:user:${this.qq(person)}`).digest('hex').slice(0, 6); }
  async groupSent() { return (await this.onebot('GET', '/groups')).groupSent; }
  async groupMessageCount(name) { return (await this.operator('GET', '/conversations')).find(item => item.streamId === this.groupStream(name))?.messages ?? 0; }
  /** The active digests of a group (operator GET /memory, every page). */
  async groupDigests(name) {
    return (await this.memoryPages('')).flatMap(page => page.items).filter(item => item.kind === 'digest' && item.status === 'active' && item.scope?.kind === 'group' && item.streamId === this.groupStream(name) && typeof item.summary === 'string');
  }
  async messageCount(name, channel = 'qq') {
    const row = (await this.operator('GET', '/conversations')).find(item => item.streamId === (channel === 'mock' ? mockStream(name) : channel === 'wechat' ? wechatStream(this.wechatCode(name)) : `qq:${this.data.bot.qq}:private:${this.qq(name)}`));
    return row ? row.messages : -1;
  }
  logLines() { try { return fs.readFileSync(this.modelLogFile, 'utf8').split('\n').filter(Boolean); } catch (error) { if (error.code === 'ENOENT') return []; throw error; } }
  modelLog(ctx) { return this.logLines().slice(ctx.logOffset).map(line => JSON.parse(line)); }
  async poll(probe, timeoutMs, message) {
    for (const deadline = Date.now() + timeoutMs; ;) {
      const value = await probe();
      if (value) return value;
      if (Date.now() >= deadline) fail(message);
      await this.sleep(250);
    }
  }
  async setPaused(paused) {
    const world = (await this.operator('GET', '/world')).world;
    if (world.paused !== paused) await this.operator('POST', '/world/pause', { paused, expectedRevision: world.revision });
  }
  /** Bridge logged in as MOCK-BOT, friends set, owner bound and mock key stored while paused, world resumed. */
  async prepare() {
    await this.poll(async () => (await this.onebot('GET', '/state')).clients > 0 && (await this.operator('GET', '/qq')).loggedIn, 45000, 'the QQ bridge never logged in to the fake OneBot');
    await this.onebot('POST', '/friends', { friends: Object.entries(this.data.people).filter(([, person]) => person.friend).map(([name, person]) => ({ user_id: person.qq, nickname: name })) });
    // The groups the bot is in, each member's card being the member's MOCK- name (a scenario file without groups has none).
    if (this.data.groups) await this.onebot('POST', '/groups', { groups: Object.entries(this.data.groups).map(([name, group]) => ({ group_id: group.id, name, members: group.members.map(member => ({ user_id: this.qq(member), card: member, nickname: member })) })) });
    // WeChat: its bridge has read the fake driver's state (it asks every few seconds).
    if (typeof this.wechat === 'function') await this.poll(async () => { const status = await this.operator('GET', '/wechat'); return status.connected && status.loggedIn; }, 45000, 'the WeChat bridge never reached the fake screen driver');
    await this.setPaused(true);
    // WeChat before QQ: until the owner has spoken, a notice to her goes to her newest private conversation, and the
    // scenarios (S3's cap notice) expect QQ.
    if (typeof this.wechat === 'function') await this.operator('POST', '/wechat', { ownerAccount: this.wechatCode(this.owner) });
    await this.operator('POST', '/qq', { allowedCallerUID: this.qq(this.owner) });
    await this.operator('POST', '/model', { model: 'deepseek-flash', apiKey: MOCK_MODEL_KEY });
    // Her night hours away from now (a night she is in is ended first: its hours cannot be moved while she sleeps).
    await this.operator('POST', '/initiative/sleep/wake', {});
    await this.operator('POST', '/initiative/settings', { wake: nightWindow(Date.now(), true) });
    await this.setPaused(false);
    await this.poll(async () => { const status = await this.operator('GET', '/qq'); return status.configured && status.callerConfigured && !status.paused; }, 15000, 'the QQ bridge is not configured');
    await this.poll(async () => (await this.operator('GET', '/people')).qq?.friends === Object.values(this.data.people).filter(person => person.friend).length, 15000, 'the QQ bridge did not load the friend list');
  }
  async scenario(written) {
    const base = Math.ceil(Date.now() / 60000) * 60000;
    // `{run}`: new on every replay (letters and digits only, so it is one retrieval token).
    // `{label:MOCK-X}`: the opaque label Authority gives that person (the first six hex digits of the SHA-256 of the
    // person ID, authority/src/context.js `opaquePerson`), for what the scripted model writes in her wake-up.
    const scenario = JSON.parse(JSON.stringify(written).replaceAll('{run}', 'R' + Date.now().toString(36).toUpperCase())
      .replace(/\{label:(MOCK-[A-Z0-9-]{1,24})\}/g, (_, name) => this.data.people[name] ? 'p-' + createHash('sha256').update(this.personId(name)).digest('hex').slice(0, 6) : fail(`unknown person in {label:${name}}`))
      // `{member:MOCK-GROUP-X:MOCK-A}`: the label Authority gives that person's account inside that group.
      .replace(/\{member:(MOCK-[A-Z0-9-]{1,24}):(MOCK-[A-Z0-9-]{1,24})\}/g, (_, group, name) => this.data.groups?.[group] && this.data.people[name] ? this.memberLabel(group, name) : fail(`unknown group or person in {member:${group}:${name}}`))
      // `{at+Nm}`: a Beijing time to the minute N minutes after the next whole minute (a timed task's `at`); `{day+Nm}`
      // its Beijing day. One base for the whole scenario.
      .replace(/\{(at|day)\+(\d{1,4})m\}/g, (_, form, minutes) => timedPlaceholder(form, base + Number(minutes) * 60000)));
    const ctx = { matched: new Set(), observed: new Map(), logOffset: this.logLines().length };
    let done = 0, error = null;
    const each = async steps => { for (const step of steps) { const [name] = Object.keys(step); await STEPS[name](this, ctx, step[name]); done++; } };
    try {
      fs.writeFileSync(this.modelScriptFile, JSON.stringify(scenario.model ?? []) + '\n', { mode: 0o600 });
      await this.onebot('POST', '/reset', {});
      if (typeof this.mock === 'function') await this.mock('POST', '/reset', {});
      if (typeof this.wechat === 'function') await this.wechat('POST', '/reset', {});
      await each(scenario.steps);
    } catch (cause) { error = `step ${done + 1} ${JSON.stringify(scenario.steps[done] ?? null)}: ${cause.message}`; }
    const steps = done;
    try { await each(scenario.finally ?? []); } catch (cause) { error ??= 'finally: ' + cause.message; }
    return { id: scenario.id, title: scenario.title, ok: !error, steps, ...(error ? { error } : {}) };
  }
  async run(only = null) {
    const selected = this.data.scenarios.filter(scenario => !only || only.includes(scenario.id));
    if (!selected.length || only && selected.length !== only.length) fail('unknown scenario in --only');
    const results = [];
    let setup = null;
    try { await this.prepare(); } catch (error) { setup = error.message; }
    for (const scenario of selected) {
      // A replay without WeChat (a release or a host where it is not prepared) leaves its scenarios out, saying so.
      if (typeof this.wechat !== 'function' && usesWeChat(scenario)) { this.report(`scenario ${scenario.id} SKIP ${scenario.title} -- no WeChat in this replay`); continue; }
      const result = setup ? { id: scenario.id, title: scenario.title, ok: false, steps: 0, error: 'setup: ' + setup } : await this.scenario(scenario);
      this.report(`scenario ${result.id} ${result.ok ? 'PASS' : 'FAIL'} ${result.title} (${result.steps}/${scenario.steps.length} steps)${result.error ? ' -- ' + result.error : ''}`);
      results.push(result);
    }
    // Leave the staging world paused, as the lifecycle found it.
    try { await this.setPaused(true); } catch {}
    return { passed: results.filter(result => result.ok).length, failed: results.filter(result => !result.ok).length, results };
  }
}

/** One-line result for the staging summary. */
export function summaryLine(summary) {
  return `${summary.passed}/${summary.passed + summary.failed} passed: ` + summary.results.map(result => `${result.id} ${result.ok ? 'PASS' : 'FAIL'}`).join(', ');
}

function request(options, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ ...options, agent: false, timeout: 20000, headers: { ...options.headers, ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }) } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        let envelope = null; try { envelope = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        if (res.statusCode === 200 && envelope?.ok === true) resolve(envelope.value);
        else reject(new Error(`${options.method} ${options.path} -> ${res.statusCode} ${envelope?.error?.code ?? envelope?.error ?? ''}`.trim()));
      });
    });
    req.on('timeout', () => req.destroy(new Error(`${options.method} ${options.path} timed out`)));
    req.on('error', reject); req.end(payload);
  });
}

/** `gateway` for the Runner: POST to the gateway's inference socket; "ok", or the error code it refused with. */
export function gatewayCaller(socketPath, token) {
  return (route, body) => request({ socketPath, method: 'POST', path: route, headers: { authorization: 'Bearer ' + token } }, body).then(() => 'ok', error => / -> \d+ (\S+)$/.exec(error.message)?.[1] ?? error.message);
}

/** `gatewayAnswer` for the Runner: POST to the gateway's inference socket; the JSON value, the bytes of a file, or the refusal code. */
export function gatewayReader(socketPath, token) {
  return (route, body) => new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({ socketPath, method: 'POST', path: route, agent: false, timeout: 20000, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const bytes = Buffer.concat(chunks), type = String(res.headers['content-type'] ?? '').split(';')[0];
        if (type !== 'application/json') { resolve(res.statusCode === 200 ? { bytes, type } : { code: String(res.statusCode) }); return; }
        let envelope = null; try { envelope = JSON.parse(bytes.toString('utf8')); } catch {}
        resolve(res.statusCode === 200 && envelope?.ok === true ? { value: envelope.value } : { code: envelope?.error?.code ?? String(res.statusCode) });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`POST ${route} timed out`)));
    req.on('error', reject); req.end(payload);
  });
}

/** `room` and `roomState` for the Runner: the room page's server on loopback (never a production port). */
export function roomCaller(port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || [3001, 3082, 6099, 4173].includes(port)) fail('refusing room port ' + port);
  const call = (method, route, body) => new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: route, agent: false, timeout: 20000, headers: payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error(`${method} ${route} timed out`)));
    req.on('error', reject); req.end(payload);
  });
  return { room: code => call('POST', '/diary', { code }), roomState: () => call('GET', '/state') };
}

async function main(argv) {
  const args = Object.fromEntries(argv.reduce((pairs, value, index, all) => index % 2 ? pairs : [...pairs, [value.replace(/^--/, ''), all[index + 1]]], []));
  const port = Number(args['operator-port']);
  if (!Number.isInteger(port) || [3001, 3082, 6099].includes(port)) fail('refusing operator port ' + args['operator-port']);
  const token = fs.readFileSync(args['operator-token-file'], 'utf8').trim();
  const runner = new Runner({
    data: JSON.parse(fs.readFileSync(args.scenarios, 'utf8')), modelScript: args['model-script'], modelLog: args['model-log'], say: line => console.log(line),
    operator: (method, route, body) => request({ host: '127.0.0.1', port, method, path: route, headers: { authorization: 'Bearer ' + token } }, body),
    onebot: (method, route, body) => request({ socketPath: args['onebot-control'], method, path: route }, body),
    ...(args['room-port'] ? roomCaller(Number(args['room-port'])) : {}),
    ...(args['mock-control'] ? { mock: (method, route, body) => request({ socketPath: args['mock-control'], method, path: route }, body) } : {}),
    ...(args['wechat-control'] ? { wechat: (method, route, body) => request({ socketPath: args['wechat-control'], method, path: route }, body) } : {}),
    ...(args['inference-socket'] && args['inference-token-file'] ? { gateway: gatewayCaller(args['inference-socket'], fs.readFileSync(args['inference-token-file'], 'utf8').trim()), gatewayAnswer: gatewayReader(args['inference-socket'], fs.readFileSync(args['inference-token-file'], 'utf8').trim()) } : {}),
  });
  const only = args.only ? args.only.split(',') : null;
  if (args.segment !== undefined && !/^[1-9]$/.test(args.segment)) fail('refusing segment ' + args.segment);
  scenarioSegments(runner.data, only);
  const ids = args.segment === undefined ? only : runner.data.scenarios.filter(scenario => (scenario.segment ?? 1) === Number(args.segment) && (!only || only.includes(scenario.id))).map(scenario => scenario.id);
  if (ids && !ids.length) fail('no scenario in segment ' + args.segment);
  const summary = await runner.run(ids);
  console.log('SCENARIOS ' + JSON.stringify({ passed: summary.passed, failed: summary.failed, line: summaryLine(summary) }));
  return summary.failed ? 1 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => { console.error('scenarios: ' + error.message); process.exitCode = 1; });
}
