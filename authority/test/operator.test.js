import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { Authority } from '../src/engine.js';
import { createOperatorServer } from '../src/operator.js';
import { SELF_PERSON } from '../src/identity.js';

test('operator UI uses its separate credential and real world/persona operations', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'world-operator-'));
  const authority = new Authority({ file: path.join(dir, 'world.sqlite'), initialPaused: true });
  const token = 'o'.repeat(43), socketPath = path.join(dir, 'operator.sock');
  let resumed = 0;
  const app = createOperatorServer({ authority, socketPath, tokenHash: createHash('sha256').update(token).digest('hex'), origins: ['http://127.0.0.1:3081'], onResume: () => { resumed++; } });
  await app.start();
  t.after(async () => { await app.close(); authority.close(); fs.rmSync(dir, { recursive: true }); });
  const call = (method, target, data, key = token) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: target, method, headers: { origin: 'http://127.0.0.1:3081', authorization: `Bearer ${key}`, 'content-type': 'application/json' } }, res => {
      let raw = ''; res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw), cors: res.headers['access-control-allow-origin'] }));
    }); req.on('error', reject); req.end(data ? JSON.stringify(data) : undefined);
  });
  assert.equal((await call('GET', '/world', undefined, 'capability'.repeat(5))).status, 401);
  const first = await call('GET', '/world');
  assert.equal(first.cors, 'http://127.0.0.1:3081');
  assert.equal(first.body.value.world.paused, true);
  // The memory page's six categories, numbers only (memory-list.test.js counts them).
  assert.deepEqual(first.body.value.counts.memory, { facts: 0, digests: 0, essays: 0, diary: 0, selfDoc: 0, selfNotes: 0 });
  assert.deepEqual(first.body.value.channels.map(channel => channel.id), ['qq', 'wechat']);
  assert.equal(first.body.value.channels[0].status, 'not_configured');
  assert.equal((await call('POST', '/world/pause', { paused: false })).body.value.paused, false);
  assert.equal(resumed, 1);
  assert.equal((await call('POST', '/world/pause', { paused: true, expectedRevision: 1 })).status, 409);
  assert.equal((await call('POST', '/world/pause', { paused: true })).body.value.paused, true);
  assert.equal((await call('POST', '/test-conversations', { conversationId: 'test-first' })).status, 404);
  const edited = await call('POST', '/persona', { patch: { name: '大肥鱼' } });
  assert.equal(edited.body.value.personaRevision, 2);
  const persona = await call('GET', '/world');
  assert.equal(persona.body.value.persona.default.name, '大肥鱼'); assert.ok(persona.body.value.persona.default.examples.length > 0);
  const examples = [{ user: '你好', assistant: '嗨～' }, { user: '再见', assistant: '回头见' }];
  const full = await call('POST', '/persona', { patch: { userCallName: '小明', relationshipStage: 'friend', examples } });
  assert.equal(full.status, 200); assert.equal(full.body.value.personaRevision, 3); assert.deepEqual(full.body.value.persona.examples, examples);
  assert.equal(full.body.value.persona.name, '大肥鱼');
  assert.equal((await call('POST', '/persona', { patch: { examples: [{ user: '缺回复' }] } })).status, 400);
  assert.equal((await call('POST', '/persona', { patch: { mood: 'x' } })).status, 400);
  const preview = await call('POST', '/persona/preview', { patch: { name: '预览鱼' } });
  assert.equal(preview.status, 200); assert.equal(preview.body.value.limit, 2400);
  assert.ok(preview.body.value.text.startsWith('[人格]\n你是预览鱼。用户称呼：你。')); assert.equal(preview.body.value.chars, preview.body.value.text.length);
  assert.match(preview.body.value.text, /对方：再见\n你：回头见/);
  assert.equal((await call('POST', '/persona/preview', { patch: { name: '' } })).status, 400);
  assert.equal((await call('GET', '/world')).body.value.persona.revision, 3, 'preview never writes');
  assert.equal((await call('GET', '/world')).body.value.bindings.length, 0);
});

test('/world hides her own conversation (the reserved person:self) from the bindings and the channel count; Authority keeps it', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'world-operator-'));
  const authority = new Authority({ file: path.join(dir, 'world.sqlite'), initialPaused: true });
  authority.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  authority.bindActor({ capabilityId: 'qq', externalActorId: 'qq:999900000001:user:999900000002', personId: 'person:owner' });
  authority.bindStream({ capabilityId: 'qq', streamId: 'qq:999900000001:private:999900000002', personId: 'person:owner', audience: 'private' });
  // As the wake-up binds it (initiations.js): an ordinary private stream of the reserved person.
  authority.store.db.prepare('INSERT INTO streams(capability_id,stream_id,person_id,audience,entity_id) VALUES(?,?,?,?,?)').run('qq', 'qq:999900000001:private:999900000001', SELF_PERSON, 'private', authority.snapshot().streams[0].entityId);
  const token = 'o'.repeat(43), socketPath = path.join(dir, 'operator.sock');
  const app = createOperatorServer({ authority, socketPath, tokenHash: createHash('sha256').update(token).digest('hex'), origins: [] });
  await app.start();
  t.after(async () => { await app.close(); authority.close(); fs.rmSync(dir, { recursive: true }); });
  const world = await new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: '/world', method: 'GET', headers: { authorization: `Bearer ${token}` } }, res => { let raw = ''; res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve(JSON.parse(raw).value)); });
    req.on('error', reject); req.end();
  });
  assert.deepEqual(world.bindings.map(row => row.personId), ['person:owner']);
  assert.equal(world.channels.find(item => item.id === 'qq').boundStreams, 1);
  assert.ok(!JSON.stringify(world).includes(SELF_PERSON));
  assert.deepEqual(authority.snapshot().streams.map(row => row.personId).sort(), ['person:owner', SELF_PERSON]);
});

test('/world counts memory without reading the whole store (snapshot is never called), and its counts equal the full read', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'world-operator-'));
  const authority = new Authority({ file: path.join(dir, 'world.sqlite'), initialPaused: true });
  authority.registerCapability({ id: 'qq', policy: 'conversation.v1' });
  authority.registerCapability({ id: 'learner', policy: 'learning.v1' });
  authority.bindStream({ capabilityId: 'qq', streamId: 'qq:999900000001:private:999900000002', personId: 'person:owner', audience: 'private' });
  const entityId = authority.overviewState().streams[0].entityId;
  const add = (id, collection, extra = {}, options = {}) => authority.store.transaction(() => authority.store.insertMemory(entityId, collection, { id, personId: 'person:owner', revision: authority.store.nextRevision(), ...extra }, 0, options));
  add('f1', 'facts', { key: 'city', value: 'A' }); add('f2', 'facts', { key: 'city', value: 'B' }, { status: 'superseded' }); add('f3', 'facts', { key: 'pet', value: 'cat' });
  add('n1', 'notes', { text: 'note' }); add('e1', 'experiences', { summary: 'went out' }); add('e2', 'experiences', { summary: 'came back' });
  const full = authority.snapshot();
  const token = 'o'.repeat(43), socketPath = path.join(dir, 'operator.sock');
  const app = createOperatorServer({ authority, socketPath, tokenHash: createHash('sha256').update(token).digest('hex'), origins: [] });
  await app.start();
  t.after(async () => { await app.close(); authority.close(); fs.rmSync(dir, { recursive: true }); });
  authority.snapshot = () => { throw new Error('the overview must not read the whole store'); };
  const world = await new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: '/world', method: 'GET', headers: { authorization: `Bearer ${token}` } }, res => { let raw = ''; res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve(JSON.parse(raw))); });
    req.on('error', reject); req.end();
  });
  assert.equal(world.ok, true);
  assert.deepEqual([world.value.counts.facts, world.value.counts.notes, world.value.counts.experiences], [full.facts.length, full.notes.length, full.experiences.length]);
  assert.deepEqual([world.value.counts.facts, world.value.counts.notes, world.value.counts.experiences], [3, 1, 2]);
  assert.deepEqual(world.value.persona.value, full.persona); assert.equal(world.value.persona.revision, full.personaRevision);
  assert.deepEqual(world.value.bindings, full.streams.map(row => ({ sourceId: row.capabilityId, conversationId: row.streamId, entityId: row.entityId, personId: row.personId, audience: row.audience })));
  assert.equal(world.value.channels.find(item => item.id === 'qq').boundStreams, 1);
  assert.ok(!world.value.channels.some(item => item.id === 'learner'));
});

test('the everyday-chat thinking switch: off by default, changed only by the operator, read by every context() call', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'world-operator-'));
  const authority = new Authority({ file: path.join(dir, 'world.sqlite'), initialPaused: false });
  authority.registerCapability({ id: 'source', policy: 'conversation.v1' });
  authority.bindActor({ capabilityId: 'source', externalActorId: 'owner', personId: 'person:owner' });
  authority.bindStream({ capabilityId: 'source', streamId: 'private', personId: 'person:owner', audience: 'private' });
  const token = 'o'.repeat(43), socketPath = path.join(dir, 'operator.sock');
  const app = createOperatorServer({ authority, socketPath, tokenHash: createHash('sha256').update(token).digest('hex'), origins: ['http://127.0.0.1:3081'] });
  await app.start();
  t.after(async () => { await app.close(); authority.close(); fs.rmSync(dir, { recursive: true }); });
  const call = (method, target, data) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: target, method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, res => {
      let raw = ''; res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
    }); req.on('error', reject); req.end(data ? JSON.stringify(data) : undefined);
  });
  assert.deepEqual((await call('GET', '/world')).body.value.conversation, { chatThinking: false, zestMessages: 10, recentTurns: true, unifiedRecall: true });
  assert.equal(authority.context('source', { streamId: 'private', query: 'x' }).chatThinking, false);
  const revision = authority.worldStatus().revision;
  // While the world runs: it changes no stored text, only the thinking of later requests.
  assert.deepEqual((await call('POST', '/conversation/settings', { chatThinking: true })).body.value, { chatThinking: true, zestMessages: 10, recentTurns: true, unifiedRecall: true });
  assert.deepEqual((await call('GET', '/world')).body.value.conversation, { chatThinking: true, zestMessages: 10, recentTurns: true, unifiedRecall: true });
  assert.equal(authority.context('source', { streamId: 'private', query: 'x' }).chatThinking, true);
  assert.equal(authority.worldStatus().revision, revision);
  for (const body of [{}, { chatThinking: 'yes' }, { chatThinking: true, extra: 1 }, { zestMessages: 0 }, { zestMessages: 201 }, { zestMessages: '10' }]) assert.equal((await call('POST', '/conversation/settings', body)).status, 400);
  // The lively threshold (zestMessages) is set alone and leaves the other setting as it was.
  assert.deepEqual((await call('POST', '/conversation/settings', { zestMessages: 4 })).body.value, { chatThinking: true, zestMessages: 4, recentTurns: true, unifiedRecall: true });
  assert.deepEqual((await call('POST', '/conversation/settings', { chatThinking: false })).body.value, { chatThinking: false, zestMessages: 4, recentTurns: true, unifiedRecall: true });
  assert.deepEqual((await call('GET', '/world')).body.value.conversation, { chatThinking: false, zestMessages: 4, recentTurns: true, unifiedRecall: true });
  assert.equal(authority.context('source', { streamId: 'private', query: 'x' }).chatThinking, false);
  // Maintenance by id (on by default, kept for one release): switched off and on again, nothing else changes.
  assert.deepEqual((await call('GET', '/world')).body.value.memory, { maintainById: true, semanticRecall: false });
  assert.deepEqual((await call('POST', '/memory/settings', { maintainById: false })).body.value, { maintainById: false, semanticRecall: false });
  assert.deepEqual((await call('GET', '/world')).body.value.memory, { maintainById: false, semanticRecall: false });
  for (const body of [{}, { maintainById: 'no' }, { maintainById: true, extra: 1 }, { semanticRecall: 'yes' }]) assert.equal((await call('POST', '/memory/settings', body)).status, 400);
  assert.deepEqual((await call('POST', '/memory/settings', { maintainById: true })).body.value, { maintainById: true, semanticRecall: false });
  // Semantic recall (off by default): turned on and off again by itself, nothing else changes.
  assert.deepEqual((await call('POST', '/memory/settings', { semanticRecall: true })).body.value, { maintainById: true, semanticRecall: true });
  assert.deepEqual((await call('POST', '/memory/settings', { semanticRecall: false })).body.value, { maintainById: true, semanticRecall: false });
  assert.equal(authority.worldStatus().revision, revision);
});
