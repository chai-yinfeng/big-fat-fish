import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { Authority, DEFAULT_ENTITY_ID } from '../src/engine.js';
import { createOperatorServer } from '../src/operator.js';
import { SELF_PERSON } from '../src/identity.js';
import { opaquePerson } from '../src/context.js';
import { ANOMALY_RULES, scanText } from '../src/anomalies.js';
import { writtenView, WRITTEN } from '../src/written.js';
import { forgetPreviewItems } from '../src/forget-items.js';

// Visibly fake accounts: 12 digits starting with 9999.
const SELF = '999900000001', OWNER = '999900000002', A = '999900000011', B = '999900000012', OWN = 'qq:self';
const stream = uid => `qq:${SELF}:private:${uid}`, actor = uid => `qq:${SELF}:user:${uid}`, person = uid => `person:qq:${uid}`;
const MINUTE = 60000, HOUR = 3600000, DAY = 24 * HOUR;
const DAY0 = 1_800_000_000_000 - 16 * HOUR, at = (day, hour = 12) => DAY0 + day * DAY + hour * HOUR;
const dayName = day => new Date(at(day, 12) + 8 * HOUR).toISOString().slice(0, 10);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-inspect-'));
  const clock = { now: at(0, 16) };
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now, random: () => 0.5 });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  a.bindActor({ capabilityId: 'qq', externalActorId: actor(OWNER), personId: 'person:owner' });
  a.bindStream({ capabilityId: 'qq', streamId: stream(OWNER), personId: 'person:owner', audience: 'private' });
  for (const uid of [A, B]) a.admitPerson('qq', { uid, actorId: actor(uid), streamId: stream(uid) });
  a.initiationSettings({ wake: { enabled: true, sleepAt: '18:00', wakeAt: '20:00' }, reach: { enabled: true, people: { [opaquePerson(person(A))]: true } } });
  let seq = 0;
  const say = (uid, text, { she = false } = {}) => a.observe('qq', { eventId: `e-${++seq}`, streamId: stream(uid), actorId: she ? 'qq:model' : actor(uid), role: she ? 'assistant' : 'user', text, at: clock.now }).observationId;
  const propose = (observationId, type, payload) => { const proposalId = `x-${++seq}`; a.submit('qq', { proposalId, observationId, type, payload }); a.processPending(); return a.getReceipt('qq', proposalId); };
  const chat = (uid, text, summary, feeling) => {
    const line = say(uid, text); say(uid, '嗯嗯', { she: true }); clock.now += 1000;
    a.context('qq', { streamId: stream(uid), query: '聊天', windowFromAt: clock.now });
    const { task } = a.consolidationNext(DEFAULT_ENTITY_ID);
    assert.equal(a.consolidationCommit(DEFAULT_ENTITY_ID, { taskId: task.taskId, outcome: 'ok', digest: { summary, ...(feeling ? { feeling } : {}) }, facts: [] }).status, 'committed');
    a.processPending();
    return line;
  };
  const digestOf = text => a.store.db.prepare("SELECT id FROM memory_items WHERE kind='digest' AND json_extract(body,'$.summary')=?").get(text).id;
  const diary = text => {
    const { task } = a.diaryNext(DEFAULT_ENTITY_ID);
    assert.ok(task, 'a diary is due');
    return a.diaryCommit(DEFAULT_ENTITY_ID, { taskId: task.taskId, outcome: 'ok', private: { text }, usedIds: [...task.digests, ...task.notes].map(row => row.ref) }).privateId;
  };
  const wake = record => {
    a.initiativeWake(); const { initiation } = a.initiationNext('qq', {});
    assert.equal(initiation?.kind, 'wake');
    assert.ok(Object.values(a.selfRecord('qq', { streamId: OWN, ...record })).every(result => result === 'accepted'));
    a.initiationAck('qq', { id: initiation.id, outcome: 'done' });
    return initiation;
  };
  /** One of her own items, the way the nightly reflection stores one. */
  const selfItem = (kind, text, derivedFrom = {}) => {
    const id = randomUUID();
    a.store.insertMemory(DEFAULT_ENTITY_ID, 'notes', { id, personId: SELF_PERSON, visibility: 'private', kind, text, cardId: 'card:default', sourceType: 'chat', derivedFrom: { diaries: [], memories: [], initiative: [], ...derivedFrom }, at: clock.now, expiresAt: clock.now + 7 * DAY, state: kind === 'want' ? 'open' : undefined, via: 'reflection', revision: a.store.nextRevision() }, clock.now, { importance: 0.5 });
    return id;
  };
  /** A portrait version of `personId`, each sentence `[text, [memory IDs]]`. */
  const portrait = (personId, sentences) => {
    const id = randomUUID();
    a.store.insertMemory(DEFAULT_ENTITY_ID, 'portrait', { id, personId, portraitOf: personId, visibility: 'private', kind: 'portrait', sentences: sentences.map(([text, from]) => ({ text, from })), day: dayName(1), at: clock.now, by: 'night', via: 'portrait', revision: a.store.nextRevision() }, clock.now);
    return id;
  };
  return { a, root, clock, say, propose, chat, digestOf, diary, wake, selfItem, portrait };
}

// ---- The anomaly rules. ----

// Ordinary sentences of the kinds she writes: none may hit any rule.
const PLAIN = [
  '今天和她聊了很久，说到小时候在外婆家过暑假的事。',
  '下午有点困……不过晚上又精神了。',
  '他说周末要去爬山，我提醒他带件外套！',
  '其实我也不知道该怎么回答，就先听着吧。',
  '想去看海。',
  '有点累',
  '“明天见”——她这么说的时候语气很轻松。',
  '读了一篇讲咖啡豆烘焙的文章，原来浅烘和深烘差这么多？',
  '晚上 9 点半以后他就不怎么回消息了，可能在忙。',
  '她最近在学 Python，问了我好几个关于 list 的问题。',
  '2026-12-16 天气晴，气温 3~10℃。',
  '我们约好下周三（12 月 23 日）一起看电影 🎬',
  '看了 B 站上一个做菜的视频，番茄炒蛋居然先炒蛋。',
  '他养的猫叫 Momo，今天又打翻了水杯 😂',
  '有人问我喜欢什么颜色，我说蓝色，像傍晚的天。',
  '想多了解一点关于星星的事：为什么有的亮有的暗。',
  '读完《小王子》，最喜欢狐狸那一段。',
  '她说 “OK，没问题”，然后就下线了。',
  '这周聊得最多的是工作上的烦心事，希望他别太累了~',
  '记得问问他面试结果怎么样。',
  '下雨了，窗外的声音很好听♪',
  '我好像总想往高处看看。',
  '一个人待着的时候，会想起很多以前的对话。',
  '他提到 3-5 年后想换个城市生活。',
  '早上 7:30 起床，比平时早了半小时。',
  'p.s. 下次记得问她蛋糕好不好吃。',
  '今天学到一个新词：serendipity，意思是意外的惊喜。',
  'Café 的拿铁比想象中甜一点。',
  '100% 确定他是开玩笑的。',
  '嗯，就这样吧。',
  '坐的是（D1）那趟车，第（I1）节车厢。',
];

test('anomaly rules: each rule has a name, a group and a description; plain Chinese of every kind she writes hits nothing', () => {
  assert.ok(ANOMALY_RULES.length >= 12);
  for (const rule of ANOMALY_RULES) assert.ok(rule.name && ['garbled', 'leak', 'truncated'].includes(rule.group) && rule.description.length > 10, rule.name);
  assert.equal(new Set(ANOMALY_RULES.map(rule => rule.name)).size, ANOMALY_RULES.length);
  for (const text of PLAIN) assert.deepEqual(scanText(text), [], text);
  // With the lengths they are cut to where they are written: a plain text below its limit, or at it with a closing mark, is fine.
  for (const text of PLAIN) assert.deepEqual(scanText(text, { limit: 120 }), [], text);
  assert.deepEqual(scanText('好'.repeat(59) + '。', { limit: 60 }), []);
});

test('anomaly rules: each rule catches what it is for, with the rule named and a short excerpt', () => {
  const hit = (text, options) => scanText(text, options).map(found => found.rule);
  const cases = [
    ['今天�聊得很开心。', 'broken_char'],
    ['半个字\uD83D在中间。', 'broken_char'],
    ['他说\u0007好的。', 'control_chars'],
    ['看起来正常​​其实不是。', 'control_chars'],
    ['ä½ å¥½ï¼Œä»Šå¤©', 'mojibake'],
    ['He said â€œhiâ€ to me.', 'mojibake'],
    ['cafÃ© 很好喝。', 'mojibake'],
    ['锟斤拷锟斤拷', 'mojibake'],
    ['烫烫烫烫烫', 'mojibake'],
    ['浣犲ソ銆傛垜', 'mojibake'],
    ['今天和 p-3fa2c1 聊了天。', 'person_tag'],
    ['今天和p-3fa2c1聊了天。', 'person_tag'],
    ['群里 m-0a1b2c 说话了。', 'person_tag'],
    ['这是 person:owner 的事。', 'person_tag'],
    ['Z01 今天很忙。', 'remark_code'],
    ['想起了Z12说的话。', 'remark_code'],
    ['记录 3f2504e0-4f89-41d3-9a0c-0305e82c3301 里写着。', 'uuid'],
    ['他在 qq:999900000001:private:999900000011 里说的。', 'internal_id'],
    ['wechat:user:Z01 发来的', 'internal_id'],
    ['后台任务 job:3f2504e0-4f89 还没完。', 'internal_id'],
    ['用的是 card:default 的口吻。', 'internal_id'],
    ['正如前面说的（d1），他喜欢海。', 'short_ref'],
    ['ref: r2 里提过。', 'short_ref'],
    ['MOCK-摘要甲 对方去了海边。', 'test_marker'],
    ['第 {run} 次见面。', 'template_placeholder'],
    ['你好 ${name}。', 'template_placeholder'],
    ['他说 {{user}} 很好。', 'template_placeholder'],
    ['{"text": "今天很好"}', 'code_trace'],
    ['结果是 undefined。', 'code_trace'],
    ['[object Object] 很有趣。', 'code_trace'],
    ['第一行\\n第二行', 'code_trace'],
    ['<think>想一想</think>今天很好。', 'code_trace'],
  ];
  for (const [text, rule] of cases) assert.ok(hit(text).includes(rule), `${rule}: ${text} → ${hit(text)}`);
  // Cut text: half a character at the end, one '…' right after a word, exactly at the limit with no closing mark.
  assert.ok(hit('今天说到了\uD83D').includes('truncated_half_char'));
  assert.ok(hit('今天和他聊到了小时候的事情，他说他以前住在一个很远的地…').includes('truncated_ellipsis'));
  assert.deepEqual(hit('有点累……'), []);
  assert.ok(hit('好'.repeat(60), { limit: 60 }).includes('truncated_at_limit'));
  assert.ok(hit('好'.repeat(59) + '…', { limit: 60 }).includes('truncated_at_limit') || hit('好'.repeat(59) + '…', { limit: 60 }).includes('truncated_ellipsis'));
  assert.deepEqual(hit('好'.repeat(60), { limit: 60, truncation: false }), []);
  // A control character is shown by its code, never raw.
  assert.deepEqual(scanText('他说\u0007好的。'), [{ rule: 'control_chars', match: 'U+0007' }]);
  assert.equal(scanText('今天和 p-3fa2c1 聊了天。')[0].match, 'p-3fa2c1');
});

// ---- Her writings, read by the owner. ----

test('her writings: every kind, newest first, with sources, people as labels, and anomaly marks; filtered by kind, day, text, person and marks; paged', t => {
  const { a, clock, chat, digestOf, diary, wake, selfItem, portrait } = fixture(t);
  chat(A, '我下个月要去雪山徒步', '对方说下个月要去雪山徒步，有点担心体力。', '替他有点紧张。');
  chat(B, '我在学大提琴', 'MOCK-摘要乙 对方在学琴');
  clock.now = at(1, 5);
  const diaryId = diary('今天有人要去走很远的山路，我也想知道高处是什么样。');
  clock.now += HOUR;
  wake({ mood: '想看看很高的地方', note: '和 p-3fa2c1 聊完以后一直在想山上的天气。' });
  const want = selfItem('want', '想找一篇讲山上天气的文章', { diaries: [diaryId] });
  const digestA = digestOf('对方说下个月要去雪山徒步，有点担心体力。');
  const portraitId = portrait(person(A), [['是一个喜欢户外的人。', [digestA]]]);

  const all = writtenView(a);
  assert.deepEqual(all.types, WRITTEN.types);
  assert.ok(all.rules.some(rule => rule.name === 'person_tag'));
  const byType = Object.fromEntries(WRITTEN.types.map(type => [type, all.items.filter(item => item.type === type)]));
  assert.deepEqual([byType.diary.length, byType.digest.length, byType.mood.length, byType.note.length, byType.self.length, byType.wake.length, byType.portrait.length], [1, 2, 1, 1, 1, 1, 1]);
  assert.deepEqual(all.items.map(item => item.at), [...all.items.map(item => item.at)].sort((x, y) => y - x), 'newest first');
  const digest = byType.digest.find(item => item.id === digestA);
  assert.deepEqual([digest.text, digest.person, digest.personIsOwner, digest.sources.length > 0, digest.meta.feeling], ['对方说下个月要去雪山徒步，有点担心体力。\n替他有点紧张。', opaquePerson(person(A)), false, true, true]);
  assert.deepEqual([byType.diary[0].id, byType.diary[0].sources.includes(digestA), byType.diary[0].meta.kind], [diaryId, true, 'private']);
  assert.deepEqual([byType.self[0].id, byType.self[0].sources, byType.self[0].meta.kind], [want, [diaryId], 'want']);
  assert.deepEqual([byType.portrait[0].id, byType.portrait[0].sources, byType.portrait[0].person], [portraitId, [digestA], opaquePerson(person(A))]);
  assert.ok(byType.mood[0].sources.length > 0, 'a mood names what its wake-up showed');
  // Nothing identifying beyond labels: no person ID, no account.
  assert.doesNotMatch(JSON.stringify(all.items.map(({ text, ...rest }) => rest)), /person:qq|9999\d{8}/);
  // Marks: the note naming a label, the MOCK digest; the plain ones have none.
  const flagged = Object.fromEntries(all.items.filter(item => item.flags.length).map(item => [item.type, item.flags.map(flag => flag.rule)]));
  assert.deepEqual(flagged, { note: ['person_tag'], digest: ['test_marker'] });
  assert.equal(all.flaggedTotal, 2);
  assert.deepEqual(writtenView(a, { flagged: true }).items.map(item => item.type).sort(), ['digest', 'note']);

  // Filters.
  assert.deepEqual(writtenView(a, { types: ['diary', 'self'] }).items.map(item => item.type).sort(), ['diary', 'self']);
  assert.deepEqual(writtenView(a, { q: '山上' }).items.map(item => item.type).sort(), ['note', 'self']);
  assert.deepEqual(writtenView(a, { q: 'mock-摘要' }).items.map(item => item.type), ['digest'], 'case folded');
  assert.deepEqual(writtenView(a, { person: opaquePerson(person(A)) }).items.map(item => item.type).sort(), ['digest', 'portrait']);
  assert.deepEqual(writtenView(a, { to: dayName(0) }).items.map(item => item.type).sort(), ['digest', 'digest']);
  assert.equal(writtenView(a, { from: dayName(1) }).items.some(item => item.type === 'digest'), false);
  // Paging: at most `limit`, `more` says whether there is another page; the pages together are the whole list.
  const first = writtenView(a, { limit: 3 }), second = writtenView(a, { limit: 3, offset: 3 }), rest = writtenView(a, { limit: 100, offset: 6 });
  assert.deepEqual([first.items.length, first.more, first.total], [3, true, all.total]);
  assert.deepEqual([...first.items, ...second.items, ...rest.items].map(item => item.id), all.items.map(item => item.id));
  // Bad input is refused.
  for (const input of [{ types: ['secret'] }, { from: '12/01/2026' }, { person: 'person:owner' }, { limit: 101 }, { flagged: 'yes' }, { extra: 1 }]) assert.throws(() => writtenView(a, input), { code: 'VALIDATION_ERROR' });
  // Read-only: the database is the same before and after.
  const dump = () => a.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(({ name }) => JSON.stringify(a.store.db.prepare(`SELECT * FROM "${name}"`).all())).join('\n');
  const before = dump(); writtenView(a, { q: '山', flagged: true }); assert.equal(dump(), before);
});

test('route: GET /self/written is the owner\'s only, takes only its own query fields, and returns the same as the domain', async t => {
  const { a, root, chat } = fixture(t);
  chat(A, '我在学画画', '对方在学画画。');
  const token = 'o'.repeat(40), socketPath = path.join(root, 'op.sock');
  const operator = createOperatorServer({ authority: a, socketPath, tokenHash: createHash('sha256').update(token).digest('hex'), origins: [] });
  await operator.start(); t.after(() => operator.close());
  const get = (target, key = token) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: target, method: 'GET', headers: key ? { authorization: `Bearer ${key}` } : {} }, res => { let raw = ''; res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(raw) })); });
    req.on('error', reject); req.end();
  });
  assert.equal((await get('/self/written', null)).status, 401);
  assert.equal((await get('/self/written', 'x'.repeat(40))).status, 401);
  assert.equal((await get('/self/written?secret=1')).status, 400);
  assert.equal((await get('/self/written?types=nope')).status, 400);
  const value = (await get(`/self/written?types=digest,diary&q=${encodeURIComponent('画画')}&flagged=0&limit=10`)).value;
  assert.deepEqual(value.items.map(item => item.text), ['对方在学画画。']);
  assert.deepEqual(value, writtenView(a, { types: ['digest', 'diary'], q: '画画', flagged: false, limit: 10 }));
});

// ---- The forget preview, item by item. ----

/** Everything a forget can remove or change, as it stands. */
function snapshot(a) {
  const log = JSON.parse(a.store.db.prepare("SELECT value FROM metadata WHERE key='initiative.log'").get()?.value ?? '[]');
  return {
    // Her moods, notes and activity records are rows of their own (self-records.js), listed apart.
    memory: new Set(a.store.db.prepare("SELECT id FROM memory_items WHERE NOT (person_id='person:self' AND kind IN ('mood','essay','activity'))").all().map(row => row.id)),
    portraits: new Map(a.store.db.prepare("SELECT id,body FROM memory_items WHERE collection='portrait'").all().map(row => [row.id, row.body])),
    diaries: new Set(a.store.db.prepare('SELECT id FROM diaries').all().map(row => row.id)),
    messages: new Set(a.store.db.prepare('SELECT id FROM observations WHERE forgotten=0').all().map(row => row.id)),
    ...Object.fromEntries([['mood', 'mood'], ['note', 'essay'], ['activity', 'activity']].map(([name, kind]) => [name, new Set(a.store.db.prepare("SELECT id FROM memory_items WHERE person_id='person:self' AND kind=?").all(kind).map(row => row.id))])),
    reasons: new Map(log.filter(entry => entry.type === 'wake').map(entry => [entry.id, (entry.reach ?? []).filter(item => typeof item.reason === 'string').length])),
  };
}
const minus = (before, after) => [...before].filter(id => !after.has(id)).sort();

test('forget preview: every item that goes is listed by category with its date, its first words and why; the lists are exactly what the forget then removes', t => {
  const { a, clock, say, propose, chat, digestOf, diary, wake, selfItem, portrait } = fixture(t);
  const line = say(A, '我下个月要去雪山徒步');
  assert.equal(propose(line, 'intent.note', { text: '问问他徒步准备得怎么样', quote: '要去' }).status, 'accepted');
  chat(A, '有点担心体力', '对方下个月去雪山徒步，担心体力。');
  chat(B, '在学大提琴', '对方在学琴。');
  clock.now = at(1, 5);
  const diaryId = diary('有人要去走很远的山路，我也想知道高处是什么样。');
  clock.now += HOUR;
  wake({ mood: '想看看很高的地方', note: '想起了山。' });
  const own = JSON.parse(a.store.db.prepare("SELECT value FROM metadata WHERE key='initiative'").get().value);
  const moodId = own.moods.at(-1).id;
  const fromDiary = selfItem('wonder', '想多了解高处的天气', { diaries: [diaryId] });
  const fromMood = selfItem('wonder', '想知道云从上面看是什么样', { initiative: [moodId] });
  const fromItem = selfItem('want', '想找一篇讲山上天气的文章', { memories: [fromDiary] });
  const unrelated = selfItem('view', '那条讲琴弦的笔记很清楚');
  const digestA = digestOf('对方下个月去雪山徒步，担心体力。'), digestB = digestOf('对方在学琴。');
  const portraitA = portrait(person(A), [['喜欢户外，最近在准备徒步。', [digestA]], ['说话很直接。', []]]);
  const portraitB = portrait(person(B), [['在学大提琴。', [digestB]]]);

  const preview = forgetPreviewItems(a, { entityId: DEFAULT_ENTITY_ID, ids: [line] });
  // The preview's own fields are unchanged; `groups` is added.
  const plain = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [line] });
  const { groups, ...rest } = preview;
  assert.deepEqual(rest, plain);
  const group = category => groups.find(item => item.category === category);
  const listed = category => (group(category)?.items ?? []).map(item => item.id).sort();
  for (const item of groups) {
    assert.equal(item.total, item.items.length);
    for (const row of item.items) {
      assert.ok([...row.head].length <= 41, 'about 40 characters');
      assert.ok(row.why.direct === true || row.why.via?.id, `${item.category} ${row.id} says why`);
    }
  }
  // The selected line is direct; the intent comes through it; the diary through the digest; her item from the diary through it.
  assert.deepEqual(group('message').items.find(row => row.id === line).why, { direct: true });
  assert.equal(group('notes').items.find(row => row.kind === 'intent').why.via.id, line);
  assert.equal(group('diary').items[0].why.via.id, digestA);
  assert.equal(group('diary').items[0].why.via.category, 'digest');
  assert.equal(group('self').items.find(row => row.id === fromDiary).why.via.id, diaryId);
  assert.equal(group('self').items.find(row => row.id === fromItem).why.via.id, fromDiary);
  assert.equal(group('self').items.find(row => row.id === fromMood).why.via.id, moodId);
  assert.equal(group('mood').items[0].head, '想看看很高的地方');
  assert.equal(group('portraitEdit').items[0].id, portraitA);
  assert.deepEqual([group('portraitEdit').items[0].removed, group('portraitEdit').items[0].left, group('portraitEdit').items[0].why.via.id], [1, 1, digestA]);
  assert.ok(group('digest').items.every(row => row.at > 0 && row.head));

  const before = snapshot(a);
  a.setWorldPaused({ paused: true });
  a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: [line], expectedMemoryEpoch: preview.memoryEpoch });
  const after = snapshot(a);
  // Removed memory items = every memory category listed (and nothing else).
  const memoryCategories = ['facts', 'experiences', 'notes', 'appraisals', 'digest', 'self', 'portrait'];
  assert.deepEqual(minus(before.memory, after.memory), memoryCategories.flatMap(listed).sort());
  assert.deepEqual(minus(before.diaries, after.diaries), listed('diary'));
  assert.deepEqual(minus(before.messages, after.messages), listed('message'));
  for (const category of ['mood', 'note', 'activity']) assert.deepEqual(minus(before[category], after[category]), listed(category), category);
  // Changed, not removed: the portraits whose text changed are those listed as edited.
  const edited = [...before.portraits.keys()].filter(id => after.portraits.has(id) && after.portraits.get(id) !== before.portraits.get(id));
  assert.deepEqual(edited.sort(), listed('portraitEdit'));
  assert.ok(after.portraits.has(portraitB) && after.memory.has(unrelated) && after.memory.has(digestB), 'what nothing links to stays');
  // The wake-ups listed are the ones whose reasons went (none had a reason here: the list is the affected wake-ups).
  assert.deepEqual(listed('wake'), [...preview.initiative.wakeIds].sort());
});

test('forget preview route: the operator\'s POST returns the groups beside the counts; the forget route is the same as before', async t => {
  const { a, root, say } = fixture(t);
  const line = say(A, '随便说一句');
  const token = 'o'.repeat(40), socketPath = path.join(root, 'op.sock');
  const operator = createOperatorServer({ authority: a, socketPath, tokenHash: createHash('sha256').update(token).digest('hex'), origins: [] });
  await operator.start(); t.after(() => operator.close());
  const post = (target, body) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: target, method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, res => { let raw = ''; res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(raw) })); });
    req.on('error', reject); req.end(JSON.stringify(body));
  });
  const { value } = await post('/memory/forget-preview', { entityId: DEFAULT_ENTITY_ID, ids: [line] });
  assert.deepEqual(value.groups, [{ category: 'message', total: 1, items: [{ category: 'message', id: line, at: value.groups[0].items[0].at, head: '随便说一句', role: 'user', why: { direct: true } }] }]);
  assert.equal(value.expandedIds.length, 0);
  assert.equal((await post('/world/pause', { paused: true })).status, 200);
  assert.equal((await post('/memory/forget', { entityId: DEFAULT_ENTITY_ID, ids: [line], expectedMemoryEpoch: value.memoryEpoch })).status, 200);
});
