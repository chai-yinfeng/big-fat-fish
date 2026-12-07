import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const here = path.dirname(fileURLToPath(import.meta.url));
const run = (...args) => spawnSync(process.execPath, [path.join(here, 'old-data-preview.mjs'), ...args], { encoding: 'utf8' });
const T0 = Date.parse('2026-11-01T02:00:00Z'), T1 = Date.parse('2026-11-20T10:30:00Z');
// Everything here that is words, names, accounts, tags or keys: none of it may reach the output.
const SECRETS = ['MOCK-旧日记正文', 'MOCK-旧公开草稿', 'MOCK-已发布正文', 'MOCK-新日记正文', 'MOCK-醒来理由', 'MOCK-张三', 'MOCK-88990011', 'MOCK-tag-AAAAAAAAAAAAAAA',
  'MOCK-安静', 'MOCK-秘密值', 'MOCK-grant-tag-BBBBBBBBBB', 'MOCK-qq-stream-777', 'MOCK-演示输入', 'MOCK-演示结果', 'MOCK-心情', 'MOCK-outreach'];

function write(file, value) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 }); }

/** A small fake data root with every kind of old data, and some current data that must not be counted. */
function dataRoot(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-old-data-'));
  t.after(() => { fs.chmodSync(path.join(base, 'model-data'), 0o700); fs.rmSync(base, { recursive: true, force: true }); });
  write(path.join(base, 'operator/authority.json'), { databasePath: '/authority/state/authority.sqlite' });
  write(path.join(base, 'operator/model-gateway.json'), { settingsFile: path.join(base, 'model-data/settings.json') });
  write(path.join(base, 'model-data/settings.json'), { apiKey: 'MOCK-秘密值' });
  fs.mkdirSync(path.join(base, 'authority-data'), { recursive: true });
  const db = new DatabaseSync(path.join(base, 'authority-data/authority.sqlite'));
  db.exec(`CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE diaries(id TEXT PRIMARY KEY,entity_id TEXT NOT NULL,kind TEXT NOT NULL,status TEXT NOT NULL,revision INTEGER NOT NULL,world_at INTEGER NOT NULL,body TEXT NOT NULL);
    CREATE TABLE diary_sources(diary_id TEXT NOT NULL,memory_id TEXT NOT NULL,PRIMARY KEY(diary_id,memory_id));`);
  const diary = db.prepare('INSERT INTO diaries(id,entity_id,kind,status,revision,world_at,body) VALUES(?,?,?,?,?,?,?)');
  diary.run('d1', 'e', 'private', 'private', 1, T0, JSON.stringify({ text: 'MOCK-旧日记正文' }));
  diary.run('d2', 'e', 'private', 'private', 2, T1, JSON.stringify({ text: 'MOCK-旧日记正文 2' }));
  diary.run('d3', 'e', 'public', 'draft', 3, T0, JSON.stringify({ text: 'MOCK-旧公开草稿' }));
  diary.run('d4', 'e', 'public', 'published', 4, T1, JSON.stringify({ text: 'MOCK-已发布正文' }));
  diary.run('d5', 'e', 'private', 'private', 5, T1, JSON.stringify({ v: 2, day: '2026-11-20', text: 'MOCK-新日记正文', at: T1 }));
  diary.run('d6', 'e', 'open', 'open', 6, T1, JSON.stringify({ v: 2, day: '2026-11-20', personId: 'person:MOCK-张三', text: 'MOCK-新日记正文' }));
  for (const [id, memory] of [['d1', 'm1'], ['d1', 'm2'], ['d3', 'm3'], ['d5', 'm4']]) db.prepare('INSERT INTO diary_sources VALUES(?,?)').run(id, memory);
  const meta = (key, value) => db.prepare('INSERT INTO metadata(key,value) VALUES(?,?)').run(key, JSON.stringify(value));
  meta('state', { world: {} });
  meta('initiative.log', [
    { id: 'w1', at: T0, reason: 'intent_due', cards: 1, did: {} },                                   // old: no reach
    { id: 'w2', at: T1, reason: 'schedule', did: {} },                                               // old: no reach
    { type: 'skip', day: '2026-11-02', at: T0, counts: { daily_limit: 2 } },
    { type: 'skip', day: '2026-11-03', at: T0, counts: { busy: 1 } },
    { id: 'w3', at: T1, reason: 'schedule', did: {}, reach: [{ person: 'p-abcdef', reason: 'MOCK-醒来理由' }] },
  ]);
  meta('ownerDecisions', [{ id: 'o1', kind: 'person_share', day: '2026-11-01', personId: 'person:MOCK-张三', name: 'MOCK-张三', status: 'open', createdAt: T0 },
    { id: 'o2', kind: 'budget_exhausted', day: '2026-11-20', status: 'kept', createdAt: T1 }]);
  meta('initiations', { quiet: { fromMinute: 1380, toMinute: 420, note: 'MOCK-安静' }, items: [
    { id: 'i1', kind: 'notice', notice: 'person_share', fields: { label: 'MOCK-张三（QQ MOCK-88990011）' }, decisionId: 'o1', status: 'closed', createdAt: T0 },
    { id: 'i2', kind: 'proactive', source: 'poke', status: 'closed', createdAt: T1 },
    { id: 'i3', kind: 'completion', source: 'job', jobRef: 'job:demo-1', status: 'closed', createdAt: T1 },
    { id: 'i4', kind: 'completion', source: 'job', jobRef: 'job:video-1', status: 'closed', createdAt: T1 },
  ] });
  meta('initiative', { wake: { enabled: true, perDay: 2, minutes: [600] }, outreach: { tier: 'MOCK-outreach', at: T0 }, nextReason: 'schedule', moods: [{ text: 'MOCK-心情' }],
    reach: { enabled: true, fuses: { per_day: 20, per_person_day: 4, per_hour: 3 } } });
  meta('spend.tagKey', 'MOCK-tag-AAAAAAAAAAAAAAA');
  meta('mystery.key', { x: 'MOCK-秘密值' });
  db.close();
  write(path.join(base, 'model-data/spend-settings.json'), { dailyCapYuan: 5, reducedPercent: 60, restrictedPercent: 80 });
  write(path.join(base, 'model-data/spend.json'), { schema: 1, day: '2026-11-20', spentMicros: 0, byPerson: { 'MOCK-tag-AAAAAAAAAAAAAAA': 1 }, grants: { 'MOCK-grant-tag-BBBBBBBBBB': 1, 'MOCK-tag-AAAAAAAAAAAAAAA': 2 } });
  write(path.join(base, 'model-data/usage-limits.json'), { schema: 1, limits: { vision: 10, web: 5, sticker: 3 } });
  write(path.join(base, 'model-data/usage-ledger.json'), { schema: 1, day: '2026-11-21', rows: { demo: { calls: 1 }, chat: { calls: 9 } } });
  write(path.join(base, 'model-data/usage-history.jsonl'), [{ day: '2026-11-19', rows: { demo: { calls: 2 } } }, { day: '2026-11-20', rows: { chat: { calls: 3 } } }].map(line => JSON.stringify(line)).join('\n') + '\n');
  write(path.join(base, 'qq-data/dispatch.json'), { records: {}, personNotices: { day: '2026-11-20', streams: { 'MOCK-qq-stream-777': 'sent' } } });
  write(path.join(base, 'media-data/jobs.json'), { schema: 1, jobs: [
    { id: 'job:demo-1', capability: 'demo', status: 'done', createdAt: T0, input: { note: 'MOCK-演示输入' }, result: { text: 'MOCK-演示结果' } },
    { id: 'job:demo-2', capability: 'demo', status: 'queued', createdAt: T1, input: {} },
    { id: 'job:video-1', capability: 'video', status: 'done', createdAt: T1 },
  ] });
  return base;
}

/** Every file under `dir` with its sha256 (the directory list itself included by the keys). */
function snapshot(dir) {
  const out = {};
  const walk = current => { for (const name of fs.readdirSync(current).sort()) { const file = path.join(current, name), stat = fs.lstatSync(file);
    if (stat.isDirectory()) walk(file); else out[path.relative(dir, file)] = createHash('sha256').update(fs.readFileSync(file)).digest('hex') + ':' + stat.mtimeMs; } };
  walk(dir);
  return out;
}

test('old data preview: counts each kind, prints no content and changes nothing', t => {
  const base = dataRoot(t), before = snapshot(base);
  const json = run('--json', '--base', base), text = run('--base', base);
  assert.equal(json.status, 0, json.stderr);
  assert.equal(text.status, 0, text.stderr);
  assert.deepEqual(snapshot(base), before, 'no file under the data root changed or appeared');
  for (const secret of SECRETS) {
    assert.ok(!json.stdout.includes(secret), `json leaks ${secret}`);
    assert.ok(!text.stdout.includes(secret), `table leaks ${secret}`);
  }
  const out = JSON.parse(json.stdout), by = Object.fromEntries(out.rows.map(row => [row.id, row]));
  assert.equal(out.database, 'ok');
  const counts = Object.fromEntries(out.rows.map(row => [row.id, row.count]));
  assert.deepEqual(counts, {
    'diary.legacyPrivate': 2, 'diary.legacyPublic': 2, 'diary.legacyOther': 0, 'wake.oldEntries': 2, 'metadata.ownerDecisions': 2,
    'initiations.quiet': 1, 'initiations.oldNoticeFields': 1, 'initiative.oldFields': 3, 'initiative.oldFuses': 2, 'metadata.unknownKeys': 1,
    'gateway.spendSettingsOld': 2, 'gateway.spendGrants': 2, 'gateway.usageLimits': 3, 'qq.personNotices': 1, 'wechat.personNotices': null,
    'demo.jobs': 2, 'demo.ledger': 2, 'demo.completions': 1,
  });
  assert.equal(by['diary.legacyPrivate'].earliest, T0);
  assert.equal(by['diary.legacyPrivate'].latest, T1);
  assert.equal(by['diary.legacyPrivate'].detail.sources, 2);
  assert.ok(by['diary.legacyPrivate'].bytes > 0);
  assert.deepEqual([by['diary.legacyPublic'].detail.drafts, by['diary.legacyPublic'].detail.published], [1, 1]);
  assert.deepEqual([by['wake.oldEntries'].detail.intentDue, by['wake.oldEntries'].detail.oldSkipDays], [1, 1]);
  assert.equal(by['metadata.ownerDecisions'].detail.withName, 1);
  assert.deepEqual(by['initiative.oldFields'].detail, { perDay: 1, outreach: 1, due: 0, nextReason: 1 });
  // The fuse in force (per_day) is not old data; the two of the three others that are stored are.
  assert.deepEqual([by['initiative.oldFuses'].detail, by['initiative.oldFuses'].bytes], [{ per_person_day: 1, per_person_week: 0, per_hour: 1 }, 2]);
  assert.deepEqual(by['metadata.unknownKeys'].detail.keys, ['mystery.key']);
  assert.deepEqual(by['gateway.spendSettingsOld'].detail, { reducedPercent: 1, restrictedPercent: 1, personPercent: 0 });
  assert.equal(by['demo.jobs'].detail.queuedOrRunning, 1);
  assert.equal(by['demo.ledger'].detail.calls, 3);
  assert.equal(by['wechat.personNotices'].status, 'missing');
  for (const row of out.rows) assert.ok(typeof row.effect === 'string' && row.effect.length > 0);
  assert.match(text.stdout, /旧版自动日记/);
  assert.match(text.stdout, /删掉会怎样/);
});

test('old data preview: an unreadable file is marked, not fatal', { skip: process.getuid?.() === 0 }, t => {
  const base = dataRoot(t);
  fs.chmodSync(path.join(base, 'model-data'), 0o000);
  const result = run('--json', '--base', base);
  assert.equal(result.status, 0, result.stderr);
  const by = Object.fromEntries(JSON.parse(result.stdout).rows.map(row => [row.id, row]));
  for (const id of ['gateway.spendSettingsOld', 'gateway.spendGrants', 'gateway.usageLimits', 'demo.ledger']) {
    assert.equal(by[id].status, 'unreadable', id);
    assert.equal(by[id].count, null, id);
  }
  assert.equal(by['diary.legacyPrivate'].count, 2);
  fs.chmodSync(path.join(base, 'model-data'), 0o700);
  assert.match(run('--base', base).stdout, /旧数据预览/);
});

test('old data preview: an empty data root is all "missing", and bad arguments are refused', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-old-data-empty-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const result = run('--json', '--base', base);
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.equal(out.database, 'missing');
  assert.ok(out.rows.every(row => row.status === 'missing' && row.count === null));
  assert.deepEqual(fs.readdirSync(base), []);
  assert.equal(run('--base', 'relative/path').status, 2);
  assert.equal(run('--delete').status, 2);
});
