import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { Authority } from '../src/engine.js';
import { createOperatorServer } from '../src/operator.js';
import { groupKey } from '../src/identity.js';
import { opaqueMember } from '../src/context.js';
// Visibly fake titles with made-up codes of the WeChat bridge's shape (capabilities/wechat/group.js: 16 hex digits;
// not imported here: a release carries the authority tests but not capabilities/wechat).
const G1 = '00000000000000a1', G2 = '00000000000000a2', G3 = '00000000000000a3';
const groupStream = code => `wechat:group:${code}`, memberActor = (code, n) => `wechat:member:${code}:${String(n).padStart(16, '0')}`;
const groupCode = () => '00000000000000ff';

async function fixture(t, { qq = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'operator-wechat-groups-')), token = 'operator'.repeat(6);
  const authority = new Authority({ file: path.join(dir, 'world.sqlite') });
  authority.registerCapability({ id: 'wechat', policy: 'conversation.v1' });
  authority.bindActor({ capabilityId: 'wechat', externalActorId: 'wechat:user:Z00', personId: 'person:owner' });
  authority.bindStream({ capabilityId: 'wechat', streamId: 'wechat:private:Z00', personId: 'person:owner', audience: 'private' });
  // The WeChat bridge's control socket: the groups its driver showed lately, and how often it was told to read its list again.
  const bridge = { down: false, refreshed: 0, groups: { [G1]: { name: 'MOCK-家人群', memberCount: 6 }, [G2]: { name: 'MOCK-大群', memberCount: 480 }, [G3]: { name: 'MOCK-不知多大的群', memberCount: null } } };
  const wechatControl = async (route, body) => {
    if (bridge.down) throw Object.assign(new Error('unavailable'), { statusCode: 503 });
    if (route === '/wechat/groups') return { groups: Object.entries(bridge.groups).map(([groupId, row]) => ({ groupId, name: row.name, memberCount: row.memberCount, listening: false })) };
    if (route === '/wechat/groups/check') { const row = bridge.groups[body.groupId]; return { seen: Boolean(row), memberCount: row?.memberCount ?? null, maxMembers: 100 }; }
    if (route === '/wechat/groups/refresh') { bridge.refreshed++; return { listening: 0 }; }
    throw new Error('unexpected route ' + route);
  };
  const qqControl = qq ? async route => { if (route === '/qq/groups') return { selfId: '999900000001', groups: [] }; if (route === '/qq/groups/refresh') return {}; throw new Error('unexpected route ' + route); } : undefined;
  const server = createOperatorServer({ authority, socketPath: path.join(dir, 'op.sock'), tokenHash: createHash('sha256').update(token).digest('hex'), origins: [], wechatControl, ...(qqControl ? { qqControl } : {}) });
  await server.start();
  t.after(async () => { await server.close(); authority.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = (route, body) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(dir, 'op.sock'), path: route, method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, res => { let raw = ''; res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(raw) })); });
    req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  return { authority, bridge, call };
}

test('WeChat groups in the operator\'s list: by the bridge\'s opaque code and title; enabling binds `wechat:group:<code>` to its own scope key and tells the bridge; disabling keeps everything', async t => {
  const { authority, bridge, call } = await fixture(t);
  const first = await call('/groups');
  assert.deepEqual([first.status, first.value.available, first.value.wechatAvailable], [200, false, true]);
  assert.deepEqual(first.value.groups.map(row => [row.capabilityId, row.groupId, row.name, row.memberCount, row.present, row.state]), [['wechat', G1, 'MOCK-家人群', 6, true, 'none'], ['wechat', G2, 'MOCK-大群', 480, true, 'none'], ['wechat', G3, 'MOCK-不知多大的群', null, true, 'none']]);
  const enabled = await call('/groups/enable', { capabilityId: 'wechat', groupId: G1 });
  assert.deepEqual([enabled.status, enabled.value.groups.find(row => row.groupId === G1).state, bridge.refreshed], [200, 'enabled', 1]);
  const streamId = groupStream(G1);
  assert.deepEqual({ ...authority.snapshot().streams.find(row => row.streamId === streamId) }, { capabilityId: 'wechat', streamId, personId: groupKey(streamId), audience: 'shared', entityId: 'entity:big-fat-fish' });
  // The bridge's own credential lists it, with the names she answers to.
  assert.deepEqual(authority.groupsFor('wechat').groups, [{ streamId }]);
  // A member is reported speaking (no roster on this screen): their label is Authority's opaque one; their line is recorded.
  const actorId = memberActor(G1, 1);
  assert.deepEqual(authority.syncGroupMembers('wechat', { streamId, complete: false, members: [{ actorId, name: 'MOCK-小明' }] }).labels, { [actorId]: opaqueMember('wechat', streamId, actorId) });
  authority.observe('wechat', { eventId: `wechat:group:${G1}:5`, streamId, actorId, role: 'user', text: 'MOCK-群里一句', at: 5 });
  assert.equal(authority.context('wechat', { streamId, query: '', budgetChars: 1 }).group, true);
  // Unknown size (the screen did not say) is no refusal; disabling keeps what was recorded.
  assert.equal((await call('/groups/enable', { capabilityId: 'wechat', groupId: G3 })).status, 200);
  const disabled = await call('/groups/disable', { capabilityId: 'wechat', groupId: G1 });
  const row = disabled.value.groups.find(item => item.groupId === G1);
  assert.deepEqual([disabled.status, row.state, row.members, row.messages], [200, 'disabled', 1, 1]);
  assert.deepEqual(authority.groupsFor('wechat').groups, [{ streamId: groupStream(G3) }]);
  // The bridge no longer shows it: listed without a title; the bridge down: Authority's own rows still show.
  delete bridge.groups[G1];
  assert.deepEqual((await call('/groups')).value.groups.filter(item => item.groupId === G1).map(item => [item.name, item.present, item.state]), [['', false, 'disabled']]);
  bridge.down = true;
  const offline = (await call('/groups')).value;
  assert.deepEqual([offline.wechatAvailable, offline.groups.map(item => [item.groupId, item.present])], [false, [[G1, false], [G3, false]]]);
});

test('enabling a WeChat group is refused unless the bridge has seen it and it is small enough; malformed names are refused; QQ\'s list is unchanged beside it', async t => {
  const { authority, call } = await fixture(t, { qq: true });
  const refused = async (groupId, reason) => { const answer = await call('/groups/enable', { capabilityId: 'wechat', groupId }); assert.deepEqual([answer.status, answer.error.reason], [409, reason], reason); };
  await refused(groupCode('MOCK-没见过的群'), 'not_in_group');
  await refused(G2, 'too_large');
  assert.deepEqual(authority.listGroups(), []);
  for (const body of [{ capabilityId: 'wechat', groupId: 'MOCK-家人群' }, { capabilityId: 'wechat', groupId: G1.toUpperCase() }, { capabilityId: 'wechat', groupId: G1 + '0' }, { capabilityId: 'wechat', groupId: G1, streamId: 'wechat:group:x' }]) assert.equal((await call('/groups/enable', body)).status, 400, JSON.stringify(body));
  assert.equal((await call('/groups/disable', { capabilityId: 'wechat', groupId: G1 })).status, 409, 'never enabled');
  const listed = (await call('/groups')).value;
  assert.deepEqual([listed.available, listed.wechatAvailable, listed.groups.filter(row => row.capabilityId === 'qq')], [true, true, []]);
});

test('without a WeChat bridge the group list is QQ\'s alone and a WeChat group cannot be enabled', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'operator-wechat-groups-')), token = 'operator'.repeat(6);
  const authority = new Authority({ file: path.join(dir, 'world.sqlite') });
  const server = createOperatorServer({ authority, socketPath: path.join(dir, 'op.sock'), tokenHash: createHash('sha256').update(token).digest('hex'), origins: [] });
  await server.start();
  t.after(async () => { await server.close(); authority.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = (route, body) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(dir, 'op.sock'), path: route, method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, res => { let raw = ''; res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(raw) })); });
    req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  assert.deepEqual(Object.keys((await call('/groups')).value).sort(), ['available', 'groups', 'settings']);
  assert.equal((await call('/groups/enable', { capabilityId: 'wechat', groupId: G1 })).status, 503);
});
