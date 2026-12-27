#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
const project = fileURLToPath(new URL('../../', import.meta.url));
const sourceRevision = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: project, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const changes = execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: project, encoding: 'utf8' });
if (!/^[a-f0-9]{40,64}$/.test(sourceRevision) || changes.trim()) throw new Error('Release requires a committed, clean source tree');
const version = JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8')).version;
if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(version)) throw new Error('Root package.json needs a plain semantic version');
// Deploy-managed release name: authority-<version>-<first 12 hex of the commit>.
const releaseName = `authority-${version}-${sourceRevision.slice(0, 12)}`;
const output = path.resolve(process.argv[2] || path.join(project, '.build', releaseName));
if (fs.existsSync(output)) throw new Error('Refusing to overwrite a versioned release');
fs.mkdirSync(output, { recursive: true });
const copied = {}, executables = [];
function record(destination, bytes, mode) {
  copied[destination] = createHash('sha256').update(bytes).digest('hex');
  if (mode & 0o111) executables.push(destination);
}
function write(destination, text) {
  const target = path.join(output, destination);
  fs.writeFileSync(target, text, { flag: 'wx', mode: 0o644 });
  record(destination, Buffer.from(text), 0o644);
}
function copy(relative, destination = relative) {
  const source = path.join(project, relative), target = path.join(output, destination);
  const stat = fs.lstatSync(source);
  if (path.basename(relative).startsWith('._') || path.basename(relative) === '.DS_Store' || stat.isSymbolicLink()) throw new Error('Unadmitted source artifact');
  // Python's bytecode cache (capabilities/wechat/screen after its tests ran): generated, ignored by Git, never shipped.
  if (stat.isDirectory() && path.basename(relative) === '__pycache__') return;
  if (stat.isDirectory()) {
    fs.mkdirSync(target, { recursive: true });
    for (const name of fs.readdirSync(source).sort()) copy(path.join(relative, name), path.join(destination, name));
  } else if (stat.isFile()) {
    const bytes = fs.readFileSync(source);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes, { flag: 'wx', mode: stat.mode & 0o777 });
    record(destination, bytes, stat.mode);
  } else throw new Error('Unadmitted source entry');
}
for (const item of ['model-gateway', 'authority/src', 'authority/test', 'authority/package.json', 'authority/PROTOCOL.md', 'capabilities/qq', 'capabilities/wechat', 'capabilities/memory', 'capabilities/media', 'capabilities/speech', 'capabilities/providers', 'capabilities/channels', 'capabilities/workshop', 'deploy/qq', 'room']) copy(item);
// The WeChat driver container's runtime preparation and its notes (the image itself is built apart, deploy/wechat/README.md).
for (const item of ['prepare.mjs', 'README.md']) copy('deploy/wechat/' + item);
// Dependency-free conversation modules used by QQ, the purge and the shipped tests; the executor itself is bundled below.
for (const item of ['index.js', 'executor.js', 'client.js', 'sessions.js', 'delivery.js', 'tools.js', 'tool-rules.js', 'workspace.js', 'package.json']) copy('capabilities/conversation/' + item);
for (const item of ['bootstrap.mjs', 'prepare-model.mjs', 'prepare-qq.mjs', 'prepare-conversation.mjs', 'prepare-memory.mjs', 'prepare-speech.mjs', 'prepare-content.mjs', 'prepare-console.mjs', 'prepare-room.mjs', 'prepare-wechat.mjs', 'prepare-persona-inbox.mjs', 'install-speech.mjs', 'install-video.mjs', 'install-embed.mjs', 'benchmark-speech.mjs', 'media-runtime.package.json', 'file-reader/package.json', 'file-reader/package-lock.json', 'task-tools/requirements.lock', 'workshop-runtime/package.json', 'workshop-runtime/package-lock.json', 'purge-execution.mjs', 'preflight.mjs', 'diag-export.mjs', 'tone-metrics.mjs', 'old-data-preview.mjs', 'config-keys.mjs', 'isolation/launch.py', 'isolation/units']) copy('deploy/authority/' + item, 'ops/' + item);
// The workshop's installer, unit and notes (deploy/workshop/README.md): run by the owner, apart from companion-deploy.
for (const item of ['companion-workshop', 'companion-workshop.service', 'companion-workshop.conf', 'README.md']) copy('deploy/workshop/' + item, 'ops/workshop/' + item);
copy('console/dist', 'console-web');
// One self-contained ESM file (pi-agent-core, pi-ai, openai SDK); no node_modules in a release.
// The way of a chat's task to its model (capabilities/providers/task) is the second one, under its source's own name: the
// provider imports the same path in a checkout and in a release.
const bundle = 'capabilities/conversation/conversation.mjs', route = 'capabilities/conversation/gateway-route.mjs';
for (const [target, entry] of [[bundle, 'main.mjs'], [route, 'gateway-route.mjs']]) {
  execFileSync(process.execPath, [path.join(project, 'capabilities/conversation/build.mjs'), path.join(output, target), entry], { cwd: project, stdio: ['ignore', 'ignore', 'inherit'] });
  fs.chmodSync(path.join(output, target), 0o644);
  record(target, fs.readFileSync(path.join(output, target)), 0o644);
}
write('package.json', JSON.stringify({ name: '@companion/release', private: true, type: 'module', version, engines: { node: '>=24' } }, null, 2) + '\n');
// schemaVersion 2: `files` lists every release file except this manifest (generated ones included).
const files = Object.fromEntries(Object.entries(copied).sort(([a], [b]) => a < b ? -1 : 1));
fs.writeFileSync(path.join(output, 'source-manifest.json'), JSON.stringify({ schemaVersion: 2, productVersion: version, releaseName, sourceRevision, files, executables: executables.sort() }, null, 2) + '\n');
console.log(JSON.stringify({ output, releaseName, sourceFiles: Object.keys(copied).length, conversationBundleBytes: fs.statSync(path.join(output, bundle)).size, legacyPluginIncluded: false, privateDataIncluded: false }));
