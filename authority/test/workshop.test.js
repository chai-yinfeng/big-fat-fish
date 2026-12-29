// What she has the workshop make, as Authority keeps it: something she did herself, asked for and taken in inside her
// own time only, and then material of her own nightly reflection.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Authority, DEFAULT_ENTITY_ID } from '../src/engine.js';
import { renderReads } from '../src/workspace.js';

const SELF = '999900000001', OWNER = '999900000002', OWN = 'qq:self', DAY = 86400000, START = 1_800_000_000_000;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-workshop-')), clock = { now: START };
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now, random: () => 0.5 });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  a.bindActor({ capabilityId: 'qq', externalActorId: `qq:${SELF}:user:${OWNER}`, personId: 'person:owner' });
  a.bindStream({ capabilityId: 'qq', streamId: `qq:${SELF}:private:${OWNER}`, personId: 'person:owner', audience: 'private' });
  a.initiationSettings({ wake: { enabled: true } });
  const self = input => a.selfRecord('qq', { streamId: OWN, ...input }), next = () => a.initiationNext('qq', {}).initiation, ack = id => a.initiationAck('qq', { id, outcome: 'done' });
  const wake = () => { a.initiativeWake(); return next(); };
  const own = () => { a.initiationSettings({ wake: { ownCount: 6 } }); next(); clock.now = a.initiativeView().nextAt; return next(); };
  const row = id => { const found = a.store.db.prepare('SELECT body FROM memory_items WHERE id=?').get(id); return found && JSON.parse(found.body); };
  const say = text => a.observe('qq', { eventId: 'e-' + text, streamId: `qq:${SELF}:private:${OWNER}`, actorId: `qq:${SELF}:user:${OWNER}`, role: 'user', text, at: clock.now }).observationId;
  const forget = ids => {
    const preview = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids });
    a.setWorldPaused({ paused: true });
    a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids, expectedMemoryEpoch: preview.memoryEpoch });
  };
  return { a, clock, say, forget, self, wake, own, ack, row };
}

test('asked for and taken in inside her own time only; made or not made is kept once; one not taken in is as if never asked', t => {
  const f = fixture(t), { self, row } = f;
  const first = f.wake();
  assert.throws(() => self({ activity: { action: 'make' } }), { code: 'CONFLICT' });
  assert.throws(() => self({ activityResult: { id: 'x', outcome: 'made', title: 'a' } }), { code: 'CONFLICT' });
  f.ack(first.id);
  const work = f.own();
  for (const bad of [{ action: 'make', query: 'x' }, { action: 'make', url: 'https://example.com' }]) assert.throws(() => self({ activity: bad }), { code: 'VALIDATION_ERROR' });
  const { activity, activityId } = self({ activity: { action: 'make' } });
  assert.equal(activity, 'accepted');
  assert.deepEqual((({ activity: kind, status, title }) => [kind, status, title])(row(activityId)), ['workshop', 'started', '']);
  const { activityId: lost } = self({ activity: { action: 'make' } });
  assert.deepEqual(self({ activityResult: { id: lost, outcome: 'refused' } }), { activityResult: 'recorded' });
  assert.equal(row(lost), undefined);
  const { activityId: failed } = self({ activity: { action: 'make' } });
  f.ack(work.id);
  assert.equal(f.a.initiativeView().log.find(entry => entry.id === work.id).did.make, 2);
  // Taken in in a later own time.
  f.ack(f.own().id); f.own();
  for (const bad of [{ outcome: 'unmade' }, { outcome: 'unmade', code: 'MOCK 出错' }, { outcome: 'made', code: 'quota' }, { outcome: 'unmade', code: 'quota', title: 'x' }]) assert.throws(() => self({ activityResult: { id: activityId, ...bad } }), { code: 'VALIDATION_ERROR' }, JSON.stringify(bad));
  assert.deepEqual(self({ activityResult: { id: activityId } }), { activityResult: 'rejected:unknown' });
  assert.deepEqual(self({ activityResult: { id: activityId, outcome: 'made', title: '交给工坊做的：星图', excerpt: 'MOCK 说明' } }), { activityResult: 'recorded' });
  assert.deepEqual(self({ activityResult: { id: failed, outcome: 'unmade', code: 'quota' } }), { activityResult: 'recorded' });
  assert.deepEqual([row(activityId).status, row(activityId).title, row(failed).status, row(failed).code], ['done', '交给工坊做的：星图', 'failed', 'quota']);
  for (const id of [activityId, failed, 'unknown-id']) assert.deepEqual(self({ activityResult: { id, outcome: 'made', title: 'x' } }), { activityResult: 'rejected:unknown' });
  // A page she read cannot be ended that way.
  const { activityId: page } = self({ activity: { action: 'read', url: 'https://example.com/a' } });
  assert.deepEqual(self({ activityResult: { id: page, outcome: 'made', title: 'x' } }), { activityResult: 'rejected:unknown' });
});

test('what was made is in the night\'s `seen` and her next briefings as outside content; what was not made is not', t => {
  const f = fixture(t), { a, self } = f;
  f.own();
  const made = self({ activity: { action: 'make' } }).activityId, failed = self({ activity: { action: 'make' } }).activityId;
  self({ activityResult: { id: made, outcome: 'made', title: '交给工坊做的：星图', excerpt: 'MOCK 说明' } }); self({ activityResult: { id: failed, outcome: 'unmade', code: 'timeout' } });
  const [read] = a.selfRecordList('activity', { cardId: a.currentCardId(DEFAULT_ENTITY_ID), done: true });
  assert.match(renderReads([read], f.clock.now)[0], /交给工坊做的东西（机器截取的外部内容.*\n- （0 天前 · 工坊）"交给工坊做的：星图"$/);
  // The night after.
  f.clock.now = START + 14 * 3600000;
  const { task } = a.reflectionNext(DEFAULT_ENTITY_ID);
  assert.deepEqual(task.seen.map(({ kind, title, note }) => [kind, title, note]), [['workshop', '交给工坊做的：星图', 'MOCK 说明']]);
  const result = a.reflectionCommit(DEFAULT_ENTITY_ID, { taskId: task.taskId, outcome: 'ok', add: [{ kind: 'view', text: 'MOCK 星图挺好看', from: ['s1'] }], refresh: [], drop: [] });
  assert.ok(result);
  const view = JSON.parse(a.store.db.prepare("SELECT body FROM memory_items WHERE kind='view'").get().body);
  assert.deepEqual([view.sourceType, view.taint], ['workshop', true]);
});

test('a forget ends what is still being made, as it ends a video under way: what comes of it later is not kept', t => {
  const f = fixture(t), line = f.say('MOCK 一句话'), work = f.own(), { activityId } = f.self({ activity: { action: 'make' } });
  f.ack(work.id);
  f.forget([line]);
  assert.deepEqual([f.row(activityId).status, f.row(activityId).code], ['failed', 'interrupted']);
});
