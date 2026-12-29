import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Authority, DEFAULT_ENTITY_ID } from '../src/engine.js';
import { oldLearningNote } from './old-learning.js';

const main = fileURLToPath(new URL('../src/main.js', import.meta.url));
const hash = value => createHash('sha256').update(value).digest('hex');
function world(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-health-')), file = path.join(root, 'world.sqlite');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const read = sql => { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare(sql).all().map(row => ({ ...row })); } finally { db.close(); } };
  return { root, file, rows: () => read('SELECT * FROM capabilities ORDER BY id'), registered: () => read("SELECT count(*) AS n FROM audit WHERE json_extract(body,'$.type') LIKE '%capability.register%'")[0].n };
}

test('a database and a configuration that still say learning.v1 start, answer the health check, and are left as they are', async t => {
  const w = world(t), token = randomBytes(32).toString('base64url'), socketPath = path.join(w.root, 'a.sock'), config = path.join(w.root, 'authority.json');
  new Authority({ file: w.file }).close();
  const db = new DatabaseSync(w.file); db.prepare('INSERT INTO capabilities(id,policy) VALUES(?,?)').run('health', 'learning.v1'); db.close();
  const write = policy => fs.writeFileSync(config, JSON.stringify({ schemaVersion: 1, databasePath: w.file, socketPath, credentials: [{ hash: hash(token), role: 'capability', capabilityId: 'health' }], capabilities: [{ id: 'health', policy }], actors: [], streams: [], operator: { socketPath: path.join(w.root, 'o.sock'), tokenHash: 'b'.repeat(64), origins: [] } }), { mode: 0o600 });
  const before = [w.rows(), w.registered()];
  assert.deepEqual(before[0], [{ id: 'health', policy: 'learning.v1' }]);
  // The old configuration twice, then one that has been changed to the new name while the row has not.
  for (const policy of ['learning.v1', 'learning.v1', 'health.v1']) {
    write(policy);
    const text = fs.readFileSync(config, 'utf8'), child = spawn(process.execPath, [main, '--config', config], { env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'ignore'] });
    t.after(() => child.kill('SIGTERM'));
    const exited = new Promise(resolve => child.on('exit', resolve));
    await new Promise((resolve, reject) => { child.stdout.on('data', chunk => { if (String(chunk).includes('ready')) resolve(); }); child.on('exit', () => reject(new Error('Authority exited'))); });
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ socketPath, path: '/v1/health', method: 'GET', agent: false, headers: { authorization: 'Bearer ' + token } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject); req.end();
    });
    assert.equal(status, 200, policy);
    child.kill('SIGTERM'); await exited;
    assert.deepEqual([w.rows(), w.registered()], before, policy);
    assert.equal(fs.readFileSync(config, 'utf8'), text);
  }
});

test('a configuration with the old name on a new database writes it as it is given; another policy is still a conflict, and an unknown one is refused', t => {
  const w = world(t), a = new Authority({ file: w.file }); t.after(() => a.close());
  a.registerCapability({ id: 'health', policy: 'learning.v1' }); a.registerCapability({ id: 'fresh', policy: 'health.v1' });
  assert.deepEqual(a.store.db.prepare('SELECT * FROM capabilities ORDER BY id').all().map(row => ({ ...row })), [{ id: 'fresh', policy: 'health.v1' }, { id: 'health', policy: 'learning.v1' }]);
  assert.deepEqual(a.overviewState().capabilities.map(row => row.policy), ['health.v1', 'health.v1']);
  for (const id of ['health', 'fresh']) assert.throws(() => a.registerCapability({ id, policy: 'conversation.v1' }), { code: 'CONFLICT' });
  assert.throws(() => a.registerCapability({ id: 'other', policy: 'learning.v2' }), { code: 'VALIDATION_ERROR' });
});

test('a learning note of an earlier release is listed and can be forgotten, is read in no conversation, and a proposal left pending is refused', t => {
  const w = world(t), a = new Authority({ file: w.file }); t.after(() => a.close());
  a.registerCapability({ id: 'qq', policy: 'conversation.v1' }); a.registerCapability({ id: 'reader', policy: 'learning.v1' });
  a.bindStream({ capabilityId: 'qq', streamId: 'one', personId: 'p1', audience: 'private' }); a.bindStream({ capabilityId: 'reader', streamId: 'reading', personId: 'p1', audience: 'private' });
  a.store.db.prepare('INSERT INTO streams(capability_id,stream_id,person_id,audience,entity_id) VALUES(?,?,?,?,?)').run('qq', 'qq:self', 'person:self', 'private', DEFAULT_ENTITY_ID);
  const note = oldLearningNote(a, { capabilityId: 'reader', streamId: 'reading', text: 'MOCK-JIUBIJI 候鸟', source: 'MOCK-YUANWEN 候鸟' });
  assert.deepEqual(a.listMemory({ person: 'none' }).items.map(item => [item.id, item.text, item.source.proposal]), [[note, 'MOCK-JIUBIJI 候鸟', 'learning.note']]);
  for (const [capabilityId, streamId] of [['qq', 'one'], ['qq', 'qq:self'], ['reader', 'reading']]) {
    assert.deepEqual(a.memorySearch(capabilityId, { streamId, query: 'JIUBIJI 候鸟' }).items, [], streamId);
    assert.deepEqual(a.context(capabilityId, { streamId, query: 'JIUBIJI 候鸟' }).memoryIds, [], streamId);
  }
  const { observationId } = a.observe('reader', { eventId: 'left', streamId: 'reading', actorId: 'reader:author', role: 'external', text: 'MOCK', at: 1 }), body = { proposalId: 'left', observationId, type: 'learning.note', payload: { text: 'MOCK', quote: 'MOCK' } };
  a.store.db.prepare('INSERT INTO inbox(capability_id,proposal_id,observation_id,canonical,body,policy,status,receipt,entity_id) VALUES(?,?,?,?,?,?,?,?,?)').run('reader', 'left', observationId, JSON.stringify(body), JSON.stringify(body), 'learning.v1', 'pending', '{}', DEFAULT_ENTITY_ID);
  assert.deepEqual(a.processPending().map(receipt => receipt.status), ['rejected']);
  const preview = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids: [note] });
  a.setWorldPaused({ paused: true });
  a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids: [note], expectedMemoryEpoch: preview.memoryEpoch });
  assert.deepEqual(a.listMemory({ person: 'none' }).items, []);
  assert.doesNotMatch(JSON.stringify(a.snapshot()), /JIUBIJI|YUANWEN/);
});
