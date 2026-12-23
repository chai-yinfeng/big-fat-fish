import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Authority, DEFAULT_ENTITY_ID } from '../src/engine.js';
import { AUDIT_KEEP } from '../src/store.js';

// Audit rows older than a year go at night, on the memory worker's own poll (relations.js `relationsNext`).
// Visibly fake accounts: 12 digits starting with 9999.
const HOUR = 3600_000, DAY = 24 * HOUR, NOON = 1_800_000_000_000 - 4 * HOUR, STREAM = 'qq:999900000001:private:999900000011', ACTOR = 'qq:999900000001:user:999900000011';
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-audit-')), clock = { now: NOON };
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  a.bindActor({ capabilityId: 'qq', externalActorId: ACTOR, personId: 'person:qq:999900000011' });
  a.bindStream({ capabilityId: 'qq', streamId: STREAM, personId: 'person:qq:999900000011', audience: 'private' });
  const put = (name, at) => a.store.db.prepare('INSERT INTO audit(body) VALUES(?)').run(typeof name === 'string' ? JSON.stringify({ type: 'MOCK', name, at }) : name.raw);
  const names = () => a.store.db.prepare("SELECT body FROM audit ORDER BY seq").all().map(row => { try { return JSON.parse(row.body); } catch { return { type: 'MOCK', name: row.body }; } }).filter(row => row.type === 'MOCK').map(row => row.name);
  /** The first poll of a night late enough to wait for nothing. */
  const night = days => { clock.now = NOON + days * DAY - 1 * HOUR; };
  const poll = () => a.relationsNext(DEFAULT_ENTITY_ID).reason;
  return { a, clock, put, names, night, poll };
}

test('audit rows older than 365 days go; a younger one, and one without a reliable time, stay', t => {
  const { a, clock, put, names, night, poll } = fixture(t);
  night(1);
  const edge = clock.now - 365 * DAY;
  put('old', edge - DAY); put('just over', edge - 1); put('a year to the millisecond', edge); put('new', clock.now); put('ahead', clock.now + DAY);
  put('no time'); put('null', null); put('text', '2020-01-01T00:00:00Z'); put('text of digits', String(edge - DAY)); put('seconds', Math.floor((edge - DAY) / 1000)); put('zero', 0); put('fraction', edge - DAY + 0.5); put({ raw: 'MOCK not json' });
  assert.equal(poll(), 'idle');
  assert.deepEqual(names(), ['a year to the millisecond', 'new', 'ahead', 'no time', 'null', 'text', 'text of digits', 'seconds', 'zero', 'fraction', 'MOCK not json']);
  // Once a night: one that turns a year old meanwhile waits for the next.
  clock.now += HOUR; poll();
  assert.ok(names().includes('a year to the millisecond'));
  night(2); poll();
  assert.ok(!names().includes('a year to the millisecond') && names().includes('new'));
});

test('bounded: at most one batch a poll, the oldest first, until none is left; not by day-time polls before the night, nor while the world is paused', t => {
  const { a, clock, put, names, night, poll } = fixture(t);
  a.store.transaction(() => { for (let n = 0; n < AUDIT_KEEP.batch * 2 + 3; n++) put(`old-${n}`, NOON - 400 * DAY); });
  clock.now = NOON + 13 * HOUR; // One in the night: her diary's hour has not come.
  poll();
  assert.equal(names().length, AUDIT_KEEP.batch * 2 + 3);
  night(1); a.setWorldPaused({ paused: true });
  assert.deepEqual([poll(), names().length], ['paused', AUDIT_KEEP.batch * 2 + 3]);
  a.setWorldPaused({ paused: false });
  const left = [];
  for (let n = 0; n < 4; n++) { poll(); left.push(names().length); }
  assert.deepEqual(left, [AUDIT_KEEP.batch + 3, 3, 0, 0]);
});

test('what reads old audit rows still works without them: a forget of a memory whose audit row is gone, and the state export', t => {
  const { a, clock, night, poll } = fixture(t);
  const { observationId } = a.observe('qq', { eventId: 'e-1', streamId: STREAM, actorId: ACTOR, role: 'user', text: 'MOCK 我养了一只MOCK-乌龟', at: clock.now });
  a.submit('qq', { proposalId: 'p-1', observationId, type: 'fact.report', payload: { key: '宠物', value: 'MOCK-乌龟', quote: '养了一只MOCK-乌龟' } });
  assert.equal(a.processPending()[0].status, 'accepted');
  const rows = () => a.store.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE json_extract(body,'$.observationId')=?").get(observationId).n;
  assert.ok(rows() > 0);
  night(367); poll();
  assert.equal(rows(), 0);
  const input = { entityId: DEFAULT_ENTITY_ID, ids: [observationId] }, { memoryEpoch } = a.forgetPreview(input);
  a.setWorldPaused({ paused: true });
  a.forgetApply({ ...input, expectedMemoryEpoch: memoryEpoch });
  assert.equal(a.listMemory({ limit: 100 }).items.length, 0);
  assert.ok(Array.isArray(a.snapshot().audit));
});
