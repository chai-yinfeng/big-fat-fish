import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { Authority } from '../src/engine.js';
import { createOperatorServer } from '../src/operator.js';

test('human WeChat configuration binds the owner\'s remark-coded conversation to the owner, as QQ\'s does, and only while paused', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'operator-wechat-')), token = 'operator'.repeat(6);
  const authority = new Authority({ file: path.join(dir, 'world.sqlite'), initialPaused: true });
  authority.registerCapability({ id: 'wechat', policy: 'conversation.v1' });
  const state = { connected: true, loggedIn: true, driverState: 'LOGGED_IN', configured: false, paused: true }, asked = [];
  const server = createOperatorServer({ authority, socketPath: path.join(dir, 'op.sock'), tokenHash: createHash('sha256').update(token).digest('hex'), origins: [], wechatControl: async (route, body) => {
    asked.push([route, body]);
    if (body) { assert.deepEqual(body, { ownerAccount: 'Z00' }); state.configured = true; }
    return state;
  } });
  await server.start();
  t.after(async () => { await server.close(); authority.close(); fs.rmSync(dir, { recursive: true }); });
  const call = (route, body) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(dir, 'op.sock'), path: route, method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, res => { let raw = ''; res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(raw) })); }); req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  // Not a remark code, or another field: refused, nothing bound, the bridge not asked.
  for (const body of [{ ownerAccount: '妈妈' }, { ownerAccount: 'Z1' }, { ownerAccount: 'Z00', extra: 1 }]) assert.notEqual((await call('/wechat', body)).status, 200, JSON.stringify(body));
  assert.equal(asked.length, 0); assert.equal(authority.snapshot().streams.length, 0);
  assert.equal((await call('/wechat', { ownerAccount: 'Z00' })).status, 200);
  const snapshot = authority.snapshot();
  assert.deepEqual(snapshot.streams.filter(s => s.capabilityId === 'wechat').map(s => [s.streamId, s.personId, s.audience]), [['wechat:private:Z00', 'person:owner', 'private']]);
  assert.deepEqual(snapshot.actors.filter(a => a.capabilityId === 'wechat').map(a => [a.externalActorId, a.personId]), [['wechat:user:Z00', 'person:owner']]);
  // Now a friend of hers on WeChat can be admitted (the owner is bound on this channel).
  assert.equal(authority.admitPerson('wechat', { uid: 'Z01', actorId: 'wechat:user:Z01', streamId: 'wechat:private:Z01' }).admitted, true);
  assert.equal((await call('/world')).value.channels.find(c => c.id === 'wechat').status, 'ready');
  assert.equal((await call('/wechat')).value.driverState, 'LOGGED_IN');
  authority.setWorldPaused({ paused: false, expectedRevision: 1 });
  assert.equal((await call('/wechat', { ownerAccount: 'Z00' })).status, 409);
});

test('without a WeChat bridge socket the route is unavailable and the channel is listed as not configured', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'operator-wechat-')), token = 'operator'.repeat(6);
  const authority = new Authority({ file: path.join(dir, 'world.sqlite'), initialPaused: true });
  const server = createOperatorServer({ authority, socketPath: path.join(dir, 'op.sock'), tokenHash: createHash('sha256').update(token).digest('hex'), origins: [] });
  await server.start();
  t.after(async () => { await server.close(); authority.close(); fs.rmSync(dir, { recursive: true }); });
  const call = (route, body) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(dir, 'op.sock'), path: route, method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, res => { let raw = ''; res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(raw) })); }); req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  assert.equal((await call('/wechat', { ownerAccount: 'Z00' })).status, 503);
  assert.deepEqual((await call('/world')).value.channels.find(c => c.id === 'wechat'), { id: 'wechat', name: '微信', status: 'not_configured', enabled: false, boundStreams: 0, expression: { voice: false, images: false, faces: false, stickers: false, split: true, files: true }, friends: true, receipts: 'unreliable' });
});
