#!/usr/bin/env node
// Turns on the persona card inbox of an EXISTING world (deploy/persona/README.md): authority.json gets
// operator.personaInboxDir = /authority/persona-inbox, where isolation/launch.py mounts the host inbox directory read
// only once it exists. Run as the world owner after the directory was made; safe to run again; restart Authority
// afterwards. Changes nothing else in authority.json and never touches the inbox itself. A release from before the
// inbox passes the key to its operator server, which ignores it, so a rollback needs no edit.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const SANDBOX_INBOX = '/authority/persona-inbox';

export function preparePersonaInbox(base = path.join(os.homedir(), '.local/share/companion-world-v1')) {
  const file = path.join(base, 'operator/authority.json');
  const authority = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!authority?.operator || typeof authority.operator !== 'object') throw new Error('AUTHORITY_CONFIG_INVALID');
  if (authority.operator.personaInboxDir === SANDBOX_INBOX) return { prepared: true, changed: false, authorityRestartRequired: false };
  authority.operator.personaInboxDir = SANDBOX_INBOX;
  const temporary = file + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(authority, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.renameSync(temporary, file);
  return { prepared: true, changed: true, authorityRestartRequired: true };
}
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.umask(0o077);
  try { process.stdout.write(JSON.stringify(preparePersonaInbox()) + '\n'); }
  catch { process.stderr.write('Persona inbox preparation failed; authority.json was not changed.\n'); process.exitCode = 1; }
}
