import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { prepareWeChat } from '../../../deploy/authority/prepare-wechat.mjs';
import { load } from '../config.js';
import { validate as validateAuthority } from '../../../authority/src/config.js';

const hash = value => createHash('sha256').update(value).digest('hex');

test('prepare-wechat gives the channel its own capability credential and its own executor, like QQ, and is idempotent', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-prepare-')), base = path.join(root, 'companion-world-v1');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.throws(() => prepareWeChat(path.join(root, 'elsewhere')), /WECHAT_BASE/);
  assert.throws(() => prepareWeChat(base), /WECHAT_PREREQUISITES/);
  for (const dir of ['operator', 'service-config']) fs.mkdirSync(path.join(base, dir), { recursive: true });
  const qq = { hash: 'a'.repeat(64), role: 'capability', capabilityId: 'qq' };
  const authority = { schemaVersion: 1, databasePath: '/authority/state/a.sqlite', socketPath: '/authority/ipc/a.sock', credentials: [qq], capabilities: [{ id: 'qq', policy: 'conversation.v1' }], actors: [], streams: [], operator: { socketPath: '/authority/operator/o.sock', tokenHash: 'b'.repeat(64), origins: [] } };
  fs.writeFileSync(path.join(base, 'operator/authority.json'), JSON.stringify(authority), { mode: 0o600 });
  fs.writeFileSync(path.join(base, 'operator/console.token'), 'console-token\n', { mode: 0o600 });
  fs.writeFileSync(path.join(base, 'service-config/inference.token'), 'inference\n', { mode: 0o600 });
  assert.deepEqual(prepareWeChat(base), { prepared: true, existingWorldPreserved: true, wechatConfigured: false });
  const written = JSON.parse(fs.readFileSync(path.join(base, 'operator/authority.json'), 'utf8'));
  const capabilityToken = fs.readFileSync(path.join(base, 'wechat-worker/capability.token'), 'utf8').trim();
  // QQ's credential untouched; WeChat's is its own token, held as a hash only.
  assert.deepEqual(written.credentials, [qq, { hash: hash(capabilityToken), role: 'capability', capabilityId: 'wechat' }]);
  assert.deepEqual(written.capabilities, [{ id: 'qq', policy: 'conversation.v1' }, { id: 'wechat', policy: 'conversation.v1' }]);
  assert.equal(written.operator.wechatSocketPath, '/authority/wechat-control/control.sock');
  assert.doesNotThrow(() => validateAuthority(written));
  for (const file of ['wechat-worker/capability.token', 'conversation-wechat-config/caller.token', 'operator/wechat-bridge.json', 'operator/conversation-wechat.json']) assert.equal(fs.statSync(path.join(base, file)).mode & 0o077, 0, file);
  // The bridge's configuration loads; it and its executor hold the wechat credential, never QQ's.
  const bridge = load(path.join(base, 'operator/wechat-bridge.json'), { strict: true });
  const executor = JSON.parse(fs.readFileSync(path.join(base, 'operator/conversation-wechat.json'), 'utf8'));
  assert.equal(bridge.authority.tokenFile, path.join(base, 'wechat-worker/capability.token'));
  assert.equal(executor.authority.tokenFile, path.join(base, 'wechat-worker/capability.token'));
  assert.equal(bridge.conversation.socketPath, executor.socketPath);
  assert.equal(executor.callerTokenHash, hash(fs.readFileSync(bridge.conversation.tokenFile, 'utf8').trim()));
  assert.equal(bridge.operatorTokenHash, hash('console-token'));
  // The driver's socket sits in its own directory, the only runtime directory besides the login data the container mounts.
  assert.equal(bridge.driverSocket, path.join(base, 'wechat-runtime/socket/driver.sock'));
  assert.equal(fs.statSync(path.join(base, 'wechat-runtime/socket')).mode & 0o777, 0o700);
  assert.deepEqual(Object.keys(executor).sort(), ['authority', 'callerTokenHash', 'gateway', 'sessionsDir', 'socketPath']);
  // Again: nothing new, the same token.
  prepareWeChat(base);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(base, 'operator/authority.json'), 'utf8')).credentials, written.credentials);
  // A wechat credential with another hash is not overwritten.
  fs.writeFileSync(path.join(base, 'operator/authority.json'), JSON.stringify({ ...written, credentials: [qq, { hash: 'c'.repeat(64), role: 'capability', capabilityId: 'wechat' }] }), { mode: 0o600 });
  assert.throws(() => prepareWeChat(base), /WECHAT_CREDENTIAL_CONFLICT/);
});
