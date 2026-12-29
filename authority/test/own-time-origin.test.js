import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Authority, DEFAULT_ENTITY_ID } from '../src/engine.js';
import { createAuthorityServer } from '../src/server.js';
import { SELF_PERSON } from '../src/identity.js';
import { DEFAULT_CARD_ID } from '../src/cards.js';
import { opaquePerson } from '../src/context.js';
import { renderMade } from '../src/workspace.js';
import { ContentClient } from '../../capabilities/media/client.js';

// Her own time (initiations.js `clean`): it holds nothing that rests on a person, by where it
// came from; what she makes there she may show somebody. Visibly fake accounts.
const SELF = '999900000001', OWNER = '999900000002', A = '999900000011', B = '999900000012', OWN = 'qq:self', MINUTE = 60_000, HOUR = 3600_000;
const stream = uid => `qq:${SELF}:private:${uid}`, actor = uid => `qq:${SELF}:user:${uid}`, person = uid => `person:qq:${uid}`;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-clean-')), clock = { now: 1_800_000_000_000 };
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now, random: () => 0.5 });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  a.bindActor({ capabilityId: 'qq', externalActorId: actor(OWNER), personId: 'person:owner' });
  a.bindStream({ capabilityId: 'qq', streamId: stream(OWNER), personId: 'person:owner', audience: 'private' });
  for (const uid of [A, B]) { a.bindActor({ capabilityId: 'qq', externalActorId: actor(uid), personId: person(uid) }); a.bindStream({ capabilityId: 'qq', streamId: stream(uid), personId: person(uid), audience: 'private' }); }
  let seq = 0;
  const say = (uid, text) => a.observe('qq', { eventId: `e-${++seq}`, streamId: stream(uid), actorId: actor(uid), role: 'user', text, at: clock.now }).observationId;
  /** One of her own rows. `origin`: 'own', a person, or undefined (mixed, or of an earlier release). */
  const thought = (text, origin, { kind = 'wonder', ...extra } = {}) => { const id = `t-${++seq}`; a.store.transaction(() => a.store.insertMemory(DEFAULT_ENTITY_ID, 'notes', { visibility: 'private', at: clock.now, revision: a.store.nextRevision(), id, kind, text, personId: SELF_PERSON, cardId: DEFAULT_CARD_ID, ...(origin ? { origin } : {}), sourceType: origin === 'own' ? 'web' : 'chat', taint: false, derivedFrom: { diaries: [], memories: [], initiative: [] }, refreshedAt: clock.now, refreshCount: 0, state: kind === 'want' ? 'open' : 'active', via: 'reflection', ...extra }, a.worldStatus().worldNow, { importance: 0.5 })); return id; };
  const next = () => a.initiationNext('qq', {}).initiation, done = (id, outcome = 'done') => a.initiationAck('qq', { id, outcome });
  const self = input => a.selfRecord('qq', { streamId: OWN, ...input });
  const settings = wake => a.initiationSettings({ wake: { enabled: true, ...wake }, reach: { enabled: true, recentMinutes: 0 } });
  settings({});
  /** Her next scheduled wake-up, all of the day's being her own time (`own`) or with cards. */
  const scheduled = own => { settings({ ownCount: own ? 6 : 0 }); next(); clock.now = a.initiativeView().nextAt; const found = next(); assert.equal(found?.kind, 'wake'); return found; };
  const manual = () => { a.initiativeWake(); const found = next(); assert.equal(found?.kind, 'wake'); return found; };
  const context = (streamId = OWN, query = '') => a.context('qq', { streamId, query });
  /** Everything her tools and the note give her on `query` now. */
  const reached = query => JSON.stringify([context(OWN, query).memoryText, a.memorySearch('qq', { streamId: OWN, query, limit: 16, budgetChars: 8000 }), a.memoryRecall('qq', { streamId: OWN, fromAt: 0, toAt: clock.now + HOUR, limit: 16, budgetChars: 8000 })]);
  /** The executor's report of her workspace, in the own time that is out. */
  const report = (...list) => self({ workspace: { bytes: 10, files: list.length, maxBytes: 1024 ** 3, list: list.map(([file, own = true], index) => ({ path: file, bytes: 5, at: clock.now - index * MINUTE, ...(own ? { own: true } : {}) })) } });
  /** The same in an own time of its own. */
  const files = (...list) => { const own = scheduled(true); report(...list); done(own.id); clock.now += HOUR; };
  return { a, root, clock, say, thought, next, done, self, settings, scheduled, manual, context, reached, files };
}
const LAMP = '灯塔';

test('her own time holds nothing that came of a person: the briefing, what the note calls up and what recall finds give only what is of her own origin; a wake-up with cards gives all of it as before', t => {
  const { a, clock, say, thought, done, scheduled, manual, context, reached } = fixture(t);
  say(A, `MOCK ${LAMP}`);
  const mine = ['wonder', 'want', 'view'].map(kind => thought(`MOCK-自己的${kind} ${LAMP}`, 'own', { kind }));
  const theirs = [...['wonder', 'want', 'view'].map(kind => thought(`MOCK-甲的${kind} ${LAMP}`, person(A), { kind })), thought(`MOCK-混合的好奇 ${LAMP}`), thought(`MOCK-混合的看法 ${LAMP}`, undefined, { kind: 'view' })];
  thought('MOCK-自我认识带着甲', undefined, { kind: 'selfdoc' });
  const read = id => a.memoryRead('qq', { streamId: OWN, id }).item;
  const check = briefing => {
    assert.match(briefing, /MOCK-自己的wonder/); assert.doesNotMatch(briefing, /MOCK-甲|MOCK-混合|带着甲/);
    const all = reached(LAMP);
    for (const kind of ['wonder', 'want', 'view']) assert.match(all, new RegExp(`MOCK-自己的${kind}`));
    assert.doesNotMatch(all, /MOCK-甲|MOCK-混合/);
    assert.match(context(OWN, LAMP).memoryText, /MOCK-自己的view/);
    for (const id of mine) assert.equal(read(id)?.id, id);
    for (const id of theirs) assert.equal(read(id), null);
  };
  const own = scheduled(true);
  assert.equal(context().clean, true);
  check(own.briefing); done(own.id);
  // Out of it, and in every other wake-up: nothing says so, and all of hers is there.
  assert.equal(context().clean, undefined);
  for (const wake of [() => scheduled(false), manual]) {
    clock.now += HOUR;
    const { id, briefing } = wake();
    assert.equal(context().clean, undefined);
    assert.match(briefing, /MOCK-甲的wonder/); assert.match(briefing, /带着甲/);
    assert.match(reached(LAMP), /MOCK-甲的view/); assert.match(reached(LAMP), /MOCK-混合的好奇/);
    for (const item of [...mine, ...theirs]) assert.equal(read(item)?.id, item);
    done(id);
  }
  // Never a person's: neither the flag nor any of it.
  assert.equal(context(stream(A)).clean, undefined);
});

test('a mood, an essay and a timer written in her own time are marked by Authority and given in a later one; one of a wake-up with cards, or of the release before, is not', t => {
  const { a, clock, say, done, self, scheduled, manual, reached } = fixture(t);
  say(A, 'MOCK 在');
  const cards = manual();
  assert.deepEqual(self({ mood: `MOCK-心情看过小卡 ${LAMP}`, note: `MOCK-随笔看过小卡 ${LAMP}` }), { mood: 'accepted', note: 'accepted' });
  assert.equal(self({ timer: { text: 'MOCK-定时看过小卡', at: '2027-01-20T20:00+08:00' } }).timer, 'accepted');
  done(cards.id);
  const first = scheduled(true);
  assert.doesNotMatch(first.briefing, /看过小卡|还没有写过心情/); assert.doesNotMatch(reached(LAMP), /看过小卡/);
  self({ mood: `MOCK-心情干净 ${LAMP}`, note: `MOCK-随笔干净 ${LAMP}`, timer: { text: 'MOCK-定时干净', at: '2027-01-20T21:00+08:00' } });
  done(first.id);
  assert.deepEqual(['mood', 'essay'].map(kind => a.selfRecordList(kind).map(item => item.clean)), [[true, undefined], [true, undefined]]);
  // She cannot give the mark herself.
  clock.now += HOUR;
  const second = scheduled(true);
  assert.throws(() => self({ mood: 'MOCK', clean: true }), { code: 'VALIDATION_ERROR' });
  for (const text of ['MOCK-心情干净', 'MOCK-随笔干净', 'MOCK-定时干净']) assert.match(second.briefing, new RegExp(text));
  assert.doesNotMatch(second.briefing, /看过小卡/); assert.match(reached(LAMP), /MOCK-随笔干净/); assert.doesNotMatch(reached(LAMP), /看过小卡/);
  done(second.id);
  const later = manual();
  for (const text of ['MOCK-心情干净', 'MOCK-定时看过小卡', 'MOCK-定时干净', 'MOCK-随笔看过小卡']) assert.match(later.briefing, new RegExp(text));
  done(later.id);
});

test('why she wakes does not decide it: a timer set in her own time is her own time again, one set with cards before her or without the mark is not, nor one that goes off in her night, nor a wake-up the operator asked for', t => {
  const { a, clock, say, done, self, settings, scheduled, manual, context, next } = fixture(t);
  say(A, 'MOCK 在');
  const soon = minutes => new Date(clock.now + minutes * MINUTE + 8 * HOUR).toISOString().slice(0, 16) + '+08:00';
  const own = scheduled(true);
  assert.equal(self({ timer: { text: 'MOCK-定时干净', at: soon(30) } }).timer, 'accepted');
  assert.equal(self({ timer: { text: 'MOCK-定时旧的', at: soon(40) } }).timer, 'accepted'); done(own.id);
  // One of a release before the mark.
  const kept = JSON.parse(a.store.db.prepare("SELECT value FROM metadata WHERE key='initiative'").get().value); delete kept.timers.find(timer => /旧的/.test(timer.text)).clean; a.store.db.prepare("UPDATE metadata SET value=? WHERE key='initiative'").run(JSON.stringify(kept));
  clock.now += 31 * MINUTE;
  const due = next();
  assert.match(due.briefing, /MOCK-定时干净.*\n这是你自己的时间/); assert.doesNotMatch(due.briefing, /p-[0-9a-f]{6}|旧的/); assert.deepEqual([context().clean, due.timeoutMs], [true, 600000]); done(due.id);
  clock.now += 10 * MINUTE;
  const old = next();
  assert.match(old.briefing, /MOCK-定时旧的/); assert.match(old.briefing, /p-[0-9a-f]{6}/); assert.equal(context().clean, undefined); done(old.id);
  const asked = manual(); assert.equal(context().clean, undefined);
  self({ timer: { text: 'MOCK-定时看过小卡', at: soon(30) } }); done(asked.id);
  clock.now += 31 * MINUTE;
  const cards = next(); assert.match(cards.briefing, /MOCK-定时看过小卡/); assert.equal(context().clean, undefined); done(cards.id);
  // In her night: nothing of anybody, and not her own time either.
  const late = scheduled(true), hhmm = minutes => soon(minutes).slice(11, 16);
  self({ timer: { text: 'MOCK-定时夜里', at: soon(180), night: 'rise' } }); done(late.id);
  settings({ sleepAt: hhmm(60), wakeAt: hhmm(480) });
  clock.now += 181 * MINUTE;
  const night = next();
  assert.match(night.briefing, /MOCK-定时夜里.*\n这是你自己的时间，这次不找人/); assert.doesNotMatch(night.briefing, /p-[0-9a-f]{6}|工作区/); assert.deepEqual([context().clean, night.timeoutMs], [undefined, undefined]); done(night.id);
});

test('what she looks up in her own time: a topic of health or money is only a topic; a secret, a label, somebody\'s words and a known name are refused as ever; a wake-up with cards refuses as before', t => {
  const { a, clock, say, done, self, scheduled, manual } = fixture(t);
  const observationId = say(A, 'MOCK 我最近在灯塔边上看见一只白色的大鸟');
  a.submit('qq', { proposalId: 'p-name', observationId, type: 'fact.report', payload: { key: '名字', value: '莫克小满', quote: '我最近在灯塔边上' } }); a.processPending();
  const search = query => self({ activity: { action: 'search', query } }).activity;
  const topics = ['癌症科普', '抑郁是怎么回事', '银行卡是谁发明的'], people = ['莫克小满 是谁', `${opaquePerson(person(A))} 的事`, '灯塔边上看见一只白色的大鸟'];
  const own = scheduled(true);
  for (const query of [...people, '4111 1111 1111 1111 是什么', 'MOCK<<<']) assert.match(search(query), /^rejected:(sensitive|unsafe_text)/, query);
  for (const query of topics) assert.equal(search(query), 'accepted', query);
  done(own.id);
  clock.now += 1000;
  const cards = manual();
  // (The first is in no list of words, and never was refused.)
  for (const query of [...topics.slice(1), ...people]) assert.match(search(query), /^rejected:sensitive/, query);
  done(cards.id);
});

test('reaching out with something she made: the wake-up with cards names the newest five of the marked files, `about` takes one, and that person\'s turn says it; nothing of it in the operator\'s log', t => {
  const { a, clock, say, done, self, manual, files, next, scheduled } = fixture(t);
  say(A, 'MOCK 在'); say(B, 'MOCK 在');
  let wake = manual(); assert.doesNotMatch(wake.briefing, /你做好的东西/); done(wake.id);
  files(...Array.from({ length: 7 }, (_, index) => [`诗/MOCK-${index}.md`]), ['MOCK-旧的.md', false]);
  // Her own time names nobody, so it offers nothing to show.
  const own = scheduled(true); assert.doesNotMatch(own.briefing, /你做好的东西/); done(own.id);
  wake = manual();
  assert.equal(wake.briefing.match(/- \[w\d\]/g).length, 5);
  assert.match(wake.briefing, /你做好的东西.*\n- \[w1\] 诗\/MOCK-0\.md（/); assert.doesNotMatch(wake.briefing, /MOCK-旧的|\[w6\]/);
  // A number that was not given, or a path of her own making, is left out.
  assert.deepEqual(self({ reach: [{ label: opaquePerson(person(A)), reason: 'MOCK 想给他看', about: 'w9' }] }), { reach: ['accepted'], reachAboutIgnored: 1 });
  assert.deepEqual(self({ reach: [{ label: opaquePerson(person(A)), reason: 'MOCK 想给他看', about: 'w1' }] }), { reach: ['accepted'] });
  done(wake.id);
  assert.doesNotMatch(JSON.stringify(a.initiativeView().log), /MOCK-0/);
  const turn = next();
  assert.equal(turn.streamId, stream(A));
  assert.match(turn.event, /^你想把自己做的《诗\/MOCK-0\.md》给对方看。.*"own:诗\/MOCK-0\.md"/); assert.doesNotMatch(turn.event, /MOCK 想给他看|没有留给对方/);
  done(turn.id, 'declined');
});

test('something she wanted to show that is gone by then is not named: deleted, its mark lost, or the workspace being cleared', t => {
  const { a, clock, say, done, self, manual, files, next } = fixture(t);
  say(A, 'MOCK 在');
  const turn = meanwhile => {
    files(['MOCK-诗.md'], ['MOCK-画.md']);
    const wake = manual();
    assert.deepEqual(self({ reach: [{ label: opaquePerson(person(A)), reason: 'MOCK', about: 'w1' }] }), { reach: ['accepted'] });
    done(wake.id); meanwhile();
    const found = next(); if (found) done(found.id, 'declined');
    clock.now += HOUR;
    return found?.event;
  };
  /** What a report of a later own time would have left (the turn otherwise goes out before one can). */
  const listed = change => { const own = JSON.parse(a.store.db.prepare("SELECT value FROM metadata WHERE key='initiative'").get().value); change(own.workspace); a.store.db.prepare("UPDATE metadata SET value=? WHERE key='initiative'").run(JSON.stringify(own)); };
  assert.match(turn(() => {}), /MOCK-诗/);
  for (const gone of [() => listed(workspace => { workspace.list.shift(); }), () => listed(workspace => { delete workspace.list[0].own; })]) {
    const event = turn(gone);
    assert.match(event, /^你想找他说说话/); assert.doesNotMatch(event, /MOCK-诗|MOCK-画/);
  }
  assert.doesNotMatch(turn(() => a.workspaceClearRequest()) ?? '', /MOCK-诗/);
});

test('a forget between the wake-up and the turn: what that wake-up was shown goes, and with it the request that carries the file', t => {
  const { a, say, thought, done, self, manual, files, next } = fixture(t);
  say(A, 'MOCK 在'); files(['MOCK-诗.md']);
  const shown = thought('MOCK-念头', person(A)), wake = manual(); assert.match(wake.briefing, /MOCK-念头/);
  assert.deepEqual(self({ reach: [{ label: opaquePerson(person(A)), reason: 'MOCK', about: 'w1' }] }), { reach: ['accepted'] }); done(wake.id);
  const input = { entityId: DEFAULT_ENTITY_ID, ids: [shown] }, { memoryEpoch } = a.forgetPreview(input);
  a.setWorldPaused({ paused: true }); a.forgetApply({ ...input, expectedMemoryEpoch: memoryEpoch });
  a.cleanupPending().forEach(job => a.cleanupComplete({ id: job.id, memoryEpoch: job.memoryEpoch, report: { sdkPurged: true, localSourcesPurged: true, platform: 'outside-control' } }));
  a.setWorldPaused({ paused: false });
  assert.equal(next(), null); assert.equal(a.initiationLog().items.find(item => item.kind === 'proactive').outcome, 'dropped:forgotten');
});

test('a private chat is told how many things she made that she may show and the newest three names: the same for everyone, never a file without the mark, not in a group or in her own conversation, nothing when there is none', t => {
  const { a, clock, say, thought, files, manual, scheduled, done, self, next, context } = fixture(t), group = `qq:${SELF}:group:999800000001`;
  a.enableGroup({ capabilityId: 'qq', streamId: group });
  const line = (streamId = stream(A)) => context(streamId, 'MOCK').madeText, seen = say(A, 'MOCK 在'); say(B, 'MOCK 在');
  assert.equal(line(), '');
  files(['MOCK-旧的.md', false]); assert.equal(line(), '', 'only one without the mark');
  files(['诗/MOCK-灯塔.md'], ['MOCK-旧的.md', false], ['MOCK-鱼.md'], ['MOCK-三.md'], ['MOCK-四.md']);
  const told = '你自己在工作区做过、可以给人看的东西有 4 件，最近的：「诗/MOCK-灯塔.md」（今天改的）、「MOCK-鱼.md」（今天改的）、「MOCK-三.md」（今天改的）。这里只有名字；写了什么，用 companion_content 的 mine 看。';
  assert.deepEqual([stream(A), stream(B), stream(OWNER)].map(line), [told, told, told]);
  assert.deepEqual([line(group), line(OWN)], ['', '']);
  // Her own time and a wake-up with cards too.
  for (const get of [() => scheduled(true), manual]) { const wake = get(); assert.equal(line(OWN), ''); done(wake.id); }
  // A forget and another persona card leave her files as they are, and so the line.
  const input = { entityId: DEFAULT_ENTITY_ID, ids: [seen, thought('MOCK-念头', person(A))] }, { memoryEpoch } = a.forgetPreview(input);
  a.setWorldPaused({ paused: true }); a.forgetApply({ ...input, expectedMemoryEpoch: memoryEpoch });
  a.cleanupPending().forEach(job => a.cleanupComplete({ id: job.id, memoryEpoch: job.memoryEpoch, report: { sdkPurged: true, localSourcesPurged: true, platform: 'outside-control' } }));
  a.setWorldPaused({ paused: false }); assert.equal(line(), told);
  a.activatePersonaCard({ id: a.createPersonaCard({ title: 'MOCK-乙卡', copyFrom: DEFAULT_CARD_ID }).id, reason: 'MOCK' }); assert.equal(line(), told);
  // One that is gone, or lost its mark, goes with the next report; a clear that is asked for takes the line at once.
  files(['诗/MOCK-灯塔.md', false], ['MOCK-鱼.md']); assert.match(line(), /有 1 件，最近的：「MOCK-鱼\.md」（今天改的）。/);
  // The name stands in one line, without the brackets it is shown in, and short.
  files([`诗/「MOCK」<<<${'长'.repeat(200)}.md`]); assert.ok(line().length < 160 && !/「「|<<<|\n/.test(line()) && line().includes('.md」（'), line());
  a.workspaceClearRequest(); assert.equal(line(), '');
});

test('that line says on which Beijing day each was changed: the same all day, and by the date, not by 24 hours', () => {
  const at = text => Date.parse(text + '+08:00'), files = [{ path: 'MOCK-晚.md', at: at('2026-12-28T23:50:00') }, { path: 'MOCK-早.md', at: at('2026-12-26T00:10:00') }];
  const on = time => renderMade(files, at(time)), days = line => line.match(/（.*?）/g);
  assert.deepEqual(days(on('2026-12-28T23:55:00')), ['（今天改的）', '（2 天前改的）']);
  assert.deepEqual(days(on('2026-12-29T00:05:00')), ['（1 天前改的）', '（3 天前改的）'], 'fifteen minutes later, the next day');
  assert.equal(on('2026-12-29T00:05:00'), on('2026-12-29T23:59:59'));
  assert.deepEqual(days(renderMade(files.slice(0, 1), at('2026-12-28T23:40:00'))), ['（今天改的）'], 'a clock a little behind');
  // Three names as long as they get stay within what the executor takes (agent.js MAX_MADE_CHARS).
  assert.ok(renderMade(Array.from({ length: 100 }, () => ({ path: '长'.repeat(200) + '.md', at: 0 })), at('2026-12-29T00:00:00')).length <= 400);
});

test('a file of hers is taken for a reply only under the person\'s message of the turn, or in a turn she starts under the request Authority handed out for that very conversation', async t => {
  const { a, root, clock, say, done, self, manual, files, next } = fixture(t);
  const token = 'synthetic-content-credential-not-a-real-secret', tokenFile = path.join(root, 'cap.token'), socketPath = path.join(root, 'api.sock'), asked = [];
  fs.writeFileSync(tokenFile, token, { mode: 0o600 });
  const app = createAuthorityServer({ authority: a, socketPath, credentials: [{ role: 'capability', capabilityId: 'qq', hash: createHash('sha256').update(token).digest('hex') }], contentControl: async (scope, input) => { asked.push([scope.personId, input.sourceEventId, input.requestId]); return { id: 'media:mock' }; } });
  await app.start(); t.after(() => app.close());
  const client = new ContentClient({ socketPath, tokenFile });
  const bring = extra => client.call({ action: 'ownFile', streamId: stream(A), memoryEpoch: 0, name: 'MOCK.md', data: 'YQ==', ...extra });
  say(A, 'MOCK 给我看看'); say(B, 'MOCK 在');
  await bring({ sourceEventId: 'e-1', requestId: 'r' });
  // No message, a message of somebody else, a request that is not out, or none at all.
  for (const extra of [{}, { requestId: 'qq:init:made-up' }, { sourceEventId: 'e-2' }, { sourceEventId: 'e-2', requestId: 'qq:init:made-up' }]) await assert.rejects(bring(extra), { code: 'CONTENT_FORBIDDEN' }, JSON.stringify(extra));
  files(['MOCK.md']);
  const wake = manual(); self({ reach: [{ label: opaquePerson(person(A)), reason: 'MOCK', about: 'w1' }] }); done(wake.id);
  const turn = next(), requestId = `qq:init:${turn.id}`;
  await bring({ requestId });
  await assert.rejects(bring({ requestId, streamId: stream(B) }), { code: 'CONTENT_FORBIDDEN' });
  done(turn.id, 'declined');
  await assert.rejects(bring({ requestId }), { code: 'CONTENT_FORBIDDEN' });
  assert.deepEqual(asked, [[person(A), 'e-1', 'r'], [person(A), undefined, requestId]]);
});
