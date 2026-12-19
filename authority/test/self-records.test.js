// Her own records as memory_items rows (self-records.js, 方案 B): the migration of the metadata lists, who reads them,
// the windows she reads them in, her diary's own material and its token index, and the operator's pages.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Authority, DEFAULT_ENTITY_ID } from '../src/engine.js';
import { createOperatorServer } from '../src/operator.js';
import { MIGRATIONS, BACKUP_DIR, listBackups } from '../src/migrations.js';
import { SELF_PERSON } from '../src/identity.js';
import { dropListCopies, recordBody, recordOf, writeRecord } from '../src/self-records.js';
import { BRIEFING } from '../src/self-items.js';

const SELF = '999900000001', OWNER = '999900000002', A = '999900000011', B = '999900000012', OWN = 'qq:self';
const stream = uid => `qq:${SELF}:private:${uid}`, actor = uid => `qq:${SELF}:user:${uid}`, person = uid => `person:qq:${uid}`;
const admit = uid => ({ uid, actorId: actor(uid), streamId: stream(uid) });
const MINUTE = 60000, HOUR = 3600000, DAY = 24 * HOUR;
const DAY0 = 1_800_000_000_000 - 16 * HOUR, at = (day, hour = 12) => DAY0 + day * DAY + hour * HOUR;
const GROUP_STREAM = `qq:${SELF}:group:999900000099`;

function fixture(t, { file } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-self-records-'));
  const clock = { now: at(0, 16) };
  const a = new Authority({ file: file ?? path.join(root, 'world.sqlite'), clock: () => clock.now, random: () => 0.5 });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  a.bindActor({ capabilityId: 'qq', externalActorId: actor(OWNER), personId: 'person:owner' });
  a.bindStream({ capabilityId: 'qq', streamId: stream(OWNER), personId: 'person:owner', audience: 'private' });
  a.admitPerson('qq', admit(A)); a.admitPerson('qq', admit(B));
  a.bindStream({ capabilityId: 'qq', streamId: GROUP_STREAM, personId: person(A), audience: 'shared' });
  // Her night is kept out of the hours these tests run in.
  a.initiationSettings({ wake: { enabled: true, sleepAt: '18:00', wakeAt: '20:00' } });
  let seq = 0;
  const say = (uid, text, { she = false } = {}) => a.observe('qq', { eventId: `e-${++seq}`, streamId: stream(uid), actorId: she ? 'qq:model' : actor(uid), role: she ? 'assistant' : 'user', text, at: clock.now }).observationId;
  const chat = (uid, text, summary) => {
    const line = say(uid, text); say(uid, 'MOCK-REPLY 嗯', { she: true }); clock.now += 1000;
    a.context('qq', { streamId: stream(uid), query: 'MOCK', windowFromAt: clock.now });
    const { task } = a.consolidationNext(DEFAULT_ENTITY_ID);
    assert.equal(a.consolidationCommit(DEFAULT_ENTITY_ID, { taskId: task.taskId, outcome: 'ok', digest: { summary }, facts: [] }).status, 'committed');
    a.processPending();
    return line;
  };
  /** A wake-up: `write(self)` is called inside it with a function that writes one record; returns the briefing. */
  const wake = (write = () => {}) => {
    a.initiativeWake(); const { initiation } = a.initiationNext('qq', {});
    assert.equal(initiation?.kind, 'wake');
    write(body => a.selfRecord('qq', { streamId: OWN, ...body }));
    a.initiationAck('qq', { id: initiation.id, outcome: 'done' });
    return initiation;
  };
  const rows = kind => a.store.db.prepare("SELECT id,body FROM memory_items WHERE person_id=? AND kind=? ORDER BY json_extract(body,'$.at'),rowid").all(SELF_PERSON, kind).map(row => ({ id: row.id, ...JSON.parse(row.body) }));
  const forget = ids => {
    const preview = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids });
    a.setWorldPaused({ paused: true });
    a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids, expectedMemoryEpoch: preview.memoryEpoch });
    a.cleanupPending().forEach(job => a.cleanupComplete({ id: job.id, memoryEpoch: job.memoryEpoch, report: { sdkPurged: true, localSourcesPurged: true, platform: 'outside-control' } }));
    a.setWorldPaused({ paused: false });
    return preview;
  };
  return { a, root, clock, say, chat, wake, rows, forget };
}

test('migration 2 moves every mood, note and activity record of the metadata lists into rows, ID, time and text one by one; backed up, recorded, run once; the lists are gone after it', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-self-records-m2-')), file = path.join(root, 'authority.sqlite');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // The database as the release before this one leaves it (migration 1 only), with her private time in the metadata lists.
  let a = new Authority({ file, migrations: MIGRATIONS.slice(0, 1) });
  // (Her own conversation is not bound yet: the records go to the default entity.)
  const T = 1_790_000_000_000;
  const own = {
    wake: { enabled: true },
    moods: [
      // A release before records had IDs: a mood and a note written in one call share their old name.
      { text: 'MOCK-旧心情 无编号', at: T, wakeId: 'w-old' },
      ...Array.from({ length: 29 }, (_, index) => ({ id: `mood-${index}`, text: `MOCK-心情 ${index}`, at: T + (index + 1) * HOUR, wakeId: `w-${index}`, cardId: index % 2 ? 'card:default' : 'card:other', shownIds: [`m-${index}`], ...(index === 3 ? { afterRead: true } : {}) })),
    ],
    notes: [{ text: 'MOCK-旧随笔 无编号', at: T, wakeId: 'w-old' }, { id: 'note-1', text: 'MOCK-随笔 海边的风', at: T + 2 * DAY, wakeId: 'w-9', cardId: 'card:default' }],
    activities: [
      { id: 'act-web', at: T + 3 * HOUR, day: '2026-09-21', wakeId: 'w-2', cardId: 'card:default', kind: 'web', about: 'own-want', host: 'example.com', title: 'MOCK-页面标题', excerpt: 'MOCK-摘录', status: 'done', doneAt: T + 3 * HOUR + 1 },
      { id: 'act-video', at: T + 4 * HOUR, day: '2026-09-21', wakeId: 'w-3', cardId: 'card:default', kind: 'video', host: null, title: '', excerpt: '', status: 'started', shownIds: ['m-3'] },
      { id: 'act-failed', at: T + 5 * HOUR, day: '2026-09-21', wakeId: 'w-4', cardId: 'card:default', kind: 'web', host: 'example.org', title: '', excerpt: '', status: 'failed', code: 'unavailable' },
    ],
  };
  a.store.db.prepare("INSERT INTO metadata(key,value) VALUES('initiative',?)").run(JSON.stringify(own));
  a.close();
  const stored = () => { const db = new Authority({ file, migrations: MIGRATIONS.slice(0, 1) }); try { return db.store.db.prepare("SELECT value FROM metadata WHERE key='initiative'").get().value; } finally { db.close(); } };
  a = new Authority({ file });
  assert.deepEqual(a.store.migrated.applied, [{ id: 2, name: 'self-records' }, { id: 3, name: 'diary-tokens' }, { id: 4, name: 'memory-vectors' }]);
  assert.match(path.basename(a.store.migrated.backup), /^authority-m1-m4-\d{8}T\d{9}Z\.sqlite$/);
  assert.equal(listBackups(path.join(root, BACKUP_DIR)).length, 1);
  const kinds = kind => a.store.db.prepare("SELECT id,entity_id,collection,visibility,created_world_at,body FROM memory_items WHERE person_id=? AND kind=?").all(SELF_PERSON, kind);
  // One row a record: as many, the same IDs (an old note named apart from the mood it shares a name with), the same
  // time and text, every field it had.
  for (const [list, kind] of [['moods', 'mood'], ['notes', 'essay'], ['activities', 'activity']]) {
    const found = new Map(kinds(kind).map(row => [row.id, row]));
    assert.equal(found.size, own[list].length, list);
    for (const item of own[list]) {
      const id = item.id ?? (kind === 'essay' ? `${item.wakeId}:${item.at}:note` : `${item.wakeId}:${item.at}`), row = found.get(id);
      assert.ok(row, `${list} ${id}`);
      assert.deepEqual([row.entity_id, row.collection, row.visibility, row.created_world_at], [DEFAULT_ENTITY_ID, 'notes', 'private', item.at]);
      assert.deepEqual(recordOf(JSON.parse(row.body)), item.id ? item : { ...item, id, legacyId: `${item.wakeId}:${item.at}` });
    }
  }
  // In the token index: her memory tools in her own conversation find them.
  assert.ok(a.store.db.prepare("SELECT COUNT(*) AS n FROM memory_tokens t JOIN memory_items m ON m.id=t.memory_id WHERE m.person_id=? AND m.kind IN ('mood','essay','activity')").get(SELF_PERSON).n > 30);
  // Recorded: counts only.
  const audit = a.store.db.prepare("SELECT body FROM audit WHERE json_extract(body,'$.type')='migration.self-records'").all().map(row => JSON.parse(row.body));
  assert.deepEqual(audit.map(({ moods, notes, activities }) => ({ moods, notes, activities })), [{ moods: 30, notes: 2, activities: 3 }]);
  assert.doesNotMatch(JSON.stringify(audit), /MOCK/);
  a.close();
  // The lists are gone, the rest of the key is as it was.
  assert.deepEqual(JSON.parse(stored()), { wake: { enabled: true } });
  // Reopening moves nothing again and makes no backup.
  a = new Authority({ file });
  assert.deepEqual([a.store.migrated, kinds('mood').length, kinds('essay').length, kinds('activity').length], [{ applied: [], backup: null }, 30, 2, 3]);
  a.close();
  assert.equal(listBackups(path.join(root, BACKUP_DIR)).length, 1);
});

test('copies of her records that a release before this left in the metadata are gone once the database is open, the rows stay; after a forget the text is nowhere in the file', t => {
  const { a, root, clock, chat, wake, rows, forget } = fixture(t);
  chat(A, 'MOCK-A 我在学游泳', 'MOCK-摘要甲 对方在学游泳');
  clock.now += HOUR;
  wake(self => {
    self({ mood: 'MOCK-COPY-MOOD', note: 'MOCK-COPY-NOTE' });
    const { activityId } = self({ activity: { action: 'read', url: 'https://example.com/MOCK/copy' } });
    self({ activityResult: { id: activityId, title: 'MOCK-COPY-TITLE', excerpt: 'MOCK-COPY-EXCERPT' } });
  });
  const kinds = { moods: 'mood', notes: 'essay', activities: 'activity' }, all = () => Object.values(kinds).map(kind => rows(kind).map(row => row.id)), before = all();
  const own = () => JSON.parse(a.store.db.prepare("SELECT value FROM metadata WHERE key='initiative'").get().value), clean = own();
  const copies = Object.fromEntries(Object.entries(kinds).map(([list, kind]) => [list, a.store.db.prepare('SELECT body FROM memory_items WHERE person_id=? AND kind=?').all(SELF_PERSON, kind).map(row => recordOf(JSON.parse(row.body)))]));
  assert.deepEqual(Object.values(copies).map(list => list.length), [1, 1, 1]);
  const put = value => a.store.db.prepare("UPDATE metadata SET value=? WHERE key='initiative'").run(JSON.stringify(value));
  put({ ...clean, ...copies });
  // What each start does (Store): the copies go, everything else of the key and every row stays.
  a.store.transaction(() => dropListCopies(a.store.db));
  assert.deepEqual([own(), all()], [clean, before]);
  // Any save of the key leaves them out as well.
  put({ ...clean, ...copies });
  clock.now += MINUTE;
  wake();
  assert.deepEqual(Object.keys(copies).filter(list => Object.hasOwn(own(), list)), []);
  // Forgotten: the bytes of the file hold the text nowhere (secure_delete; the journal goes when the database is closed).
  forget(Object.values(before).flat().filter(id => !rows('activity').some(row => row.id === id)));
  a.deleteSelfRecord({ kind: 'activity', id: rows('activity')[0].id });
  a.close();
  for (const name of fs.readdirSync(root).filter(name => name.startsWith('world.sqlite'))) assert.ok(!fs.readFileSync(path.join(root, name)).includes('MOCK-COPY'), name);
});

test('a copy in the metadata whose row is missing: the start is refused and nothing is removed; with its row there the copy goes at the start and the row stays', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-self-records-copy-')), file = path.join(root, 'authority.sqlite');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  new Authority({ file }).close();
  const read = fn => { const db = new DatabaseSync(file); try { return fn(db); } finally { db.close(); } };
  const own = JSON.stringify({ wake: { enabled: true }, moods: [{ id: 'mood-alone', text: 'MOCK-只在旧副本里', at: 1, wakeId: 'w' }], notes: [], activities: [] });
  read(db => db.prepare("INSERT INTO metadata(key,value) VALUES('initiative',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(own));
  assert.throws(() => new Authority({ file }), error => error.code === 'SELF_RECORD_WITHOUT_ROW' && !error.message.includes('MOCK'));
  assert.equal(read(db => db.prepare("SELECT value FROM metadata WHERE key='initiative'").get().value), own);
  // With the row there, the same database opens: the copy is gone (from the file too, but for the row), the row is not.
  const item = JSON.parse(own).moods[0], edit = value => read(db => db.prepare("UPDATE metadata SET value=? WHERE key='initiative'").run(value));
  edit(JSON.stringify({ wake: { enabled: true } }));
  let a = new Authority({ file });
  a.store.transaction(() => writeRecord(a.store.db, DEFAULT_ENTITY_ID, recordBody('moods', item), item.at));
  a.close();
  edit(own);
  a = new Authority({ file });
  t.after(() => a.close());
  assert.deepEqual(JSON.parse(a.store.db.prepare("SELECT value FROM metadata WHERE key='initiative'").get().value), { wake: { enabled: true } });
  assert.deepEqual(recordOf(JSON.parse(a.store.db.prepare('SELECT body FROM memory_items WHERE id=?').get(item.id).body)), item);
  assert.equal(fs.readFileSync(file).toString('utf8').split(item.text).length, 2);
});

test('her records are read in her own conversation only, and there by her memory tools: no private chat, no group, no context, no listing, no portrait', t => {
  const { a, clock, chat, wake } = fixture(t);
  chat(A, 'MOCK-A 我周末去海边', 'MOCK-摘要甲 对方周末去海边');
  clock.now += HOUR;
  let ids;
  wake(self => {
    self({ mood: 'MOCK-心情 想去看看灯塔', note: 'MOCK-随笔 灯塔在雾里亮着' });
    const { activityId } = self({ activity: { action: 'read', url: 'https://example.com/MOCK/lighthouse' } });
    self({ activityResult: { id: activityId, title: 'MOCK-灯塔的历史', excerpt: 'MOCK-摘录 灯塔守护人' } });
    ids = a.store.db.prepare("SELECT id,kind FROM memory_items WHERE person_id=? AND kind IN ('mood','essay','activity')").all(SELF_PERSON);
  });
  assert.deepEqual(ids.map(row => row.kind).sort(), ['activity', 'essay', 'mood']);
  const query = '灯塔 雾里 守护人';
  // Her own conversation: search, read and recall find them, each labelled; what she read is a machine excerpt.
  const mine = a.memorySearch('qq', { streamId: OWN, query, limit: 8 });
  assert.deepEqual(mine.items.map(item => item.kind).sort(), ['activity', 'essay', 'mood']);
  assert.match(mine.items.find(item => item.kind === 'activity').label, /机器从外部内容截取/);
  assert.match(mine.text, /灯塔在雾里亮着/);
  for (const { id, kind } of ids) assert.equal(a.memoryRead('qq', { streamId: OWN, id }).item.kind, kind);
  // Not by the retrieval of a context, not even in her own conversation (her briefing gives her the newest).
  const texts = /想去看看灯塔|灯塔在雾里|灯塔的历史|灯塔守护人/;
  assert.doesNotMatch(JSON.stringify(a.context('qq', { streamId: OWN, query })), texts);
  // Nobody else's conversation: a private chat, the owner's, a shared one.
  for (const streamId of [stream(A), stream(OWNER), GROUP_STREAM]) {
    assert.doesNotMatch(JSON.stringify([a.memorySearch('qq', { streamId, query, limit: 32 }), a.context('qq', { streamId, query, windowFromAt: clock.now }), a.memoryRecall('qq', { streamId, fromAt: 0, toAt: clock.now + DAY, limit: 16 })]), texts, streamId);
    for (const { id } of ids) assert.equal(a.memoryRead('qq', { streamId, id }).item, null, `${streamId} ${id}`);
  }
  // No memory listing, no portrait (a portrait is of a person; she is nobody).
  assert.doesNotMatch(JSON.stringify(a.listMemory({ limit: 100 })), texts);
  assert.ok(!a.portraitPeople(DEFAULT_ENTITY_ID).includes(SELF_PERSON));
  assert.equal(a.memoryCounts().essays, 2);
});

test('all of them are kept: past 30 moods and essays nothing goes, her briefing reads the newest mood and the newest essays, her reflection the last week (what she read: two)', t => {
  const { a, clock, wake, rows } = fixture(t);
  clock.now = at(0, 9);
  wake(self => { for (let index = 0; index < 35; index++) self({ mood: `MOCK-心情 第${index}条`, note: `MOCK-随笔 第${index}篇` }); clock.now += MINUTE; });
  assert.deepEqual([rows('mood').length, rows('essay').length, a.memoryCounts().essays], [35, 35, 70]);
  clock.now += HOUR;
  const { briefing } = wake();
  // The newest mood, the newest BRIEFING.essays essays; nothing older.
  assert.match(briefing, /MOCK-心情 第34条/);
  assert.doesNotMatch(briefing, /MOCK-心情 第33条/);
  for (let index = 34; index > 34 - BRIEFING.essays; index--) assert.match(briefing, new RegExp(`MOCK-随笔 第${index}篇`));
  assert.doesNotMatch(briefing, new RegExp(`MOCK-随笔 第${34 - BRIEFING.essays}篇`));
  // No copy of them in the metadata.
  const own = JSON.parse(a.store.db.prepare("SELECT value FROM metadata WHERE key='initiative'").get().value);
  assert.deepEqual(['moods', 'notes', 'activities'].filter(list => Object.hasOwn(own, list)), []);
  // The reflection reads moods and essays of the last 7 days and what she read of the last 14: by time, from the rows.
  clock.now = at(8, 9);
  wake(self => self({ mood: 'MOCK-心情 一周以后' }));
  const material = a.selfMaterial('card:default', { since: clock.now - 7 * DAY, seenSince: clock.now - 14 * DAY });
  assert.deepEqual(material.moods.map(row => row.text), ['MOCK-心情 一周以后']);
  assert.deepEqual([material.notes, a.selfMaterial('card:default').moods.length], [[], 36]);
});

test('her diary is written with her own moods and essays of the day (never what she read); a topic from an essay is hers, a want made of it is from herself, and forgetting the essay takes the diary, the topic and the want', t => {
  const { a, clock, chat, wake, rows, forget } = fixture(t);
  chat(A, 'MOCK-A 我在学游泳', 'MOCK-摘要甲 对方在学游泳');
  clock.now += HOUR;
  wake(self => {
    self({ mood: 'MOCK-心情 有点想海' });
    const { activityId } = self({ activity: { action: 'read', url: 'https://example.com/MOCK/fish' } });
    self({ activityResult: { id: activityId, title: 'MOCK-深海鱼图鉴', excerpt: 'MOCK-摘录 鮟鱇鱼会发光' } });
    self({ note: 'MOCK-随笔 想多知道深海鱼怎么发光' });
  });
  const [mood] = rows('mood'), [essay] = rows('essay');
  a.diaryTrigger({ entityId: DEFAULT_ENTITY_ID });
  const { task } = a.diaryNext(DEFAULT_ENTITY_ID);
  // Her own words with refs; the one after reading marked; nothing of the page.
  assert.deepEqual(task.own, { moods: [{ ref: 'm1', time: task.own.moods[0].time, text: 'MOCK-心情 有点想海' }], essays: [{ ref: 'e1', time: task.own.essays[0].time, text: 'MOCK-随笔 想多知道深海鱼怎么发光', after: 'read' }] });
  assert.doesNotMatch(JSON.stringify(task), /深海鱼图鉴|鮟鱇鱼/);
  const result = a.diaryCommit(DEFAULT_ENTITY_ID, { taskId: task.taskId, outcome: 'ok', private: { text: 'MOCK-私密日记 今天想着深海里会发光的鱼' },
    topics: [{ text: 'MOCK深海鱼', from: ['e1'] }, { text: 'MOCK游泳课', from: ['d1'] }], usedIds: ['d1', 'm1', 'e1'] });
  a.diaryNext(DEFAULT_ENTITY_ID);
  const diary = JSON.parse(a.store.db.prepare('SELECT body FROM diaries WHERE id=?').get(result.privateId).body);
  assert.deepEqual([diary.topics, diary.topicMeta], [['MOCK深海鱼', 'MOCK游泳课'], [{ from: 'self', taint: true }, { from: 'chat' }]]);
  assert.deepEqual(a.store.db.prepare('SELECT memory_id FROM diary_sources WHERE diary_id=?').all(result.privateId).map(row => row.memory_id).filter(id => [mood.id, essay.id].includes(id)).sort(), [mood.id, essay.id].sort());
  // Her private diary is found by her memory tools in her own conversation only: search, read, recall by date.
  const search = a.memorySearch('qq', { streamId: OWN, query: '会发光的鱼', limit: 8 });
  assert.ok(search.items.some(item => item.id === result.privateId && item.kind === 'diary'));
  assert.equal(a.memoryRead('qq', { streamId: OWN, id: result.privateId }).item.text, 'MOCK-私密日记 今天想着深海里会发光的鱼');
  assert.ok(a.memoryRecall('qq', { streamId: OWN, fromAt: clock.now - DAY, toAt: clock.now + MINUTE }).items.some(item => item.id === result.privateId));
  for (const streamId of [stream(A), GROUP_STREAM]) {
    assert.doesNotMatch(JSON.stringify([a.memorySearch('qq', { streamId, query: '会发光的鱼', limit: 32 }), a.memoryRecall('qq', { streamId, fromAt: 0, toAt: clock.now + DAY, limit: 16 })]), /私密日记/);
    assert.equal(a.memoryRead('qq', { streamId, id: result.privateId }).item, null);
  }
  // The reflection: the topic from her essay is hers (and tainted, like the essay written after reading), and so is
  // a want made of it.
  clock.now += MINUTE; a.reflectionTrigger({ entityId: DEFAULT_ENTITY_ID });
  const night = a.reflectionNext(DEFAULT_ENTITY_ID).task;
  const topic = night.topics.find(row => row.text === 'MOCK深海鱼'), chatTopic = night.topics.find(row => row.text === 'MOCK游泳课');
  assert.deepEqual([topic.from, chatTopic.from], ['self', 'chat']);
  a.reflectionCommit(DEFAULT_ENTITY_ID, { taskId: night.taskId, outcome: 'ok', add: [{ kind: 'want', text: 'MOCK-ZIYOU 想找一部讲深海的纪录片', activity: 'video', from: [topic.ref] }, { kind: 'wonder', text: 'MOCK-ZIYOU 想知道游泳难不难', from: [chatTopic.ref] }] });
  const items = a.store.db.prepare("SELECT body FROM memory_items WHERE person_id=? AND kind IN ('want','wonder')").all(SELF_PERSON).map(row => JSON.parse(row.body));
  const want = items.find(item => item.kind === 'want'), wonder = items.find(item => item.kind === 'wonder');
  assert.deepEqual([want.sourceType, want.taint, want.derivedFrom.diaries, wonder.sourceType], ['self', true, [result.privateId], 'chat']);
  // Forgetting the essay: the diary goes whole, with its topics and what the reflection made of them.
  const preview = forget([essay.id]);
  assert.deepEqual([preview.initiative.noteIds, preview.diaryIds, [...preview.selfItemIds].sort()], [[essay.id], [result.privateId], [want.id, wonder.id].sort()]);
  assert.deepEqual([rows('essay'), a.store.db.prepare('SELECT COUNT(*) AS n FROM diaries WHERE id=?').get(result.privateId).n, a.store.db.prepare('SELECT COUNT(*) AS n FROM diary_tokens WHERE diary_id=?').get(result.privateId).n, rows('mood').length],
    [[], 0, 0, 1]);
  assert.doesNotMatch(JSON.stringify(a.memorySearch('qq', { streamId: OWN, query: '会发光的鱼', limit: 8 })), /私密日记/);
});

test('the owner\'s pages of her private time come a page at a time: moods, notes and the wake log of /initiative, what she read of /self/reflection', async t => {
  const { a, clock, wake } = fixture(t);
  wake(self => { for (let index = 0; index < 60; index++) { self({ mood: `MOCK-心情 ${index}`, note: `MOCK-随笔 ${index}` }); clock.now += MINUTE; } });
  const first = a.initiativeView([], { limit: 50 });
  assert.deepEqual([first.moods.length, first.moods[0].text, first.more.moods, first.notes.length, first.more.notes], [50, 'MOCK-心情 59', true, 50, true]);
  const second = a.initiativeView([], { limit: 50, before: first.moods.at(-1).at });
  assert.deepEqual([second.moods.length, second.moods[0].text, second.moods.at(-1).text, second.more.moods], [10, 'MOCK-心情 9', 'MOCK-心情 0', false]);
  // Over the operator socket.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-self-records-http-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const token = 'o'.repeat(40), operator = createOperatorServer({ authority: a, socketPath: path.join(root, 'op.sock'), tokenHash: createHash('sha256').update(token).digest('hex'), origins: [] });
  await operator.start(); t.after(() => operator.close());
  const get = url => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(root, 'op.sock'), path: url, method: 'GET', headers: { authorization: `Bearer ${token}` } }, res => { let raw = ''; res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(raw) })); });
    req.on('error', reject); req.end();
  });
  const page = await get(`/initiative?before=${first.moods.at(-1).at}`);
  assert.deepEqual([page.status, page.value.moods.length, page.value.more.moods], [200, 10, false]);
  for (const bad of ['/initiative?before=x', '/initiative?limit=5', '/self/reflection?before=-1', '/self/reflection?other=1']) assert.equal((await get(bad)).status, 400, bad);
  const reflection = await get('/self/reflection');
  assert.deepEqual([reflection.status, reflection.value.activities, reflection.value.activitiesMore], [200, [], false]);
});
