#!/usr/bin/env node
// The WeChat channel's private configuration on an existing world, the way prepare-qq.mjs and prepare-conversation.mjs
// do it for QQ: a capability credential of its own (`wechat`, role capability) whose hash goes into authority.json, the
// capability itself (policy conversation.v1), the bridge's configuration (operator/wechat-bridge.json), and a
// conversation executor of its own (operator/conversation-wechat.json): a channel's executor holds that channel's
// credential only, so it can reach no QQ conversation (the same split staging uses for its second channel). Never
// resets identity, memory or sessions; an existing credential with another hash is refused.
// Shipped as ops/prepare-wechat.mjs and run by hand, once, on an existing world (bootstrap does not call it: a world
// without WeChat is the default). Until it has run, companion-wechat.service and companion-conversation-wechat.service
// stay up idle; after it, restart the units (Authority reads the new credential at start).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export function prepareWeChat(base = path.join(os.homedir(), '.local/share/companion-world-v1')) {
  if (!path.isAbsolute(base) || path.basename(base) !== 'companion-world-v1') throw Error('WECHAT_BASE');
  const file = path.join(base, 'operator/authority.json'), gatewayToken = path.join(base, 'service-config/inference.token');
  if (!fs.existsSync(file) || !fs.existsSync(gatewayToken)) throw Error('WECHAT_PREREQUISITES');
  const authority = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const dir of ['wechat-worker', 'wechat-data', 'wechat-runtime/socket', 'ipc/wechat-control', 'conversation-wechat-config', 'conversation-wechat-data/sessions', 'ipc/conversation-wechat']) fs.mkdirSync(path.join(base, dir), { recursive: true, mode: 0o700 });
  const token = name => { const target = path.join(base, name); if (!fs.existsSync(target)) fs.writeFileSync(target, randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 }); return target; };
  const hash = value => createHash('sha256').update(value).digest('hex');
  const tokenFile = token('wechat-worker/capability.token'), callerToken = token('conversation-wechat-config/caller.token');
  const tokenHash = hash(fs.readFileSync(tokenFile, 'utf8').trim());
  if (!authority.credentials.some(c => c.capabilityId === 'wechat')) authority.credentials.push({ hash: tokenHash, role: 'capability', capabilityId: 'wechat' });
  else if (!authority.credentials.some(c => c.capabilityId === 'wechat' && c.hash === tokenHash)) throw new Error('WECHAT_CREDENTIAL_CONFLICT');
  if (!authority.capabilities.some(c => c.id === 'wechat')) authority.capabilities.push({ id: 'wechat', policy: 'conversation.v1' });
  // Where Authority's operator server reaches the bridge's control socket, as the Authority unit sees it (QQ's sits
  // under the same mount point); the unit must mount ipc/wechat-control there.
  authority.operator.wechatSocketPath = '/authority/wechat-control/control.sock';
  const executor = {
    socketPath: path.join(base, 'ipc/conversation-wechat/execute.sock'),
    callerTokenHash: hash(fs.readFileSync(callerToken, 'utf8').trim()),
    sessionsDir: path.join(base, 'conversation-wechat-data/sessions'),
    authority: { socketPath: path.join(base, 'ipc/authority/authority.sock'), tokenFile },
    gateway: { socketPath: path.join(base, 'ipc/model/inference.sock'), tokenFile: gatewayToken },
  };
  const bridge = {
    authority: { socketPath: path.join(base, 'ipc/authority/authority.sock'), tokenFile },
    conversation: { socketPath: executor.socketPath, tokenFile: callerToken },
    controlSocket: path.join(base, 'ipc/wechat-control/control.sock'),
    // The driver container mounts only wechat-runtime/socket (deploy/wechat/prepare.mjs), never the runtime root.
    driverSocket: path.join(base, 'wechat-runtime/socket/driver.sock'),
    operatorTokenHash: hash(fs.readFileSync(path.join(base, 'operator/console.token'), 'utf8').trim()),
    settingsFile: path.join(base, 'wechat-data/settings.json'), stateFile: path.join(base, 'wechat-data/dispatch.json'),
  };
  fs.writeFileSync(path.join(base, 'operator/conversation-wechat.json'), JSON.stringify(executor, null, 2) + '\n', { mode: 0o600 });
  fs.writeFileSync(path.join(base, 'operator/wechat-bridge.json'), JSON.stringify(bridge, null, 2) + '\n', { mode: 0o600 });
  fs.writeFileSync(file, JSON.stringify(authority, null, 2) + '\n', { mode: 0o600 });
  return { prepared: true, existingWorldPreserved: true, wechatConfigured: fs.existsSync(bridge.settingsFile) };
}
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try { console.log(JSON.stringify(prepareWeChat())); } catch { console.error('WeChat infrastructure preparation failed; no world reset.'); process.exitCode = 1; }
}
