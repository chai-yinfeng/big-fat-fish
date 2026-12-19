#!/usr/bin/env node
// Installs the local embedding model of semantic recall (memory step 5; capabilities/media/embed.js) and writes the
// content service's operator/embed.json. An explicit operator step, like install-speech and install-video: nothing
// here runs at deploy time, starts or restarts a service, or turns semantic recall on (that is the operator's switch,
// POST /memory/settings {semanticRecall:true}, after a restart of companion-content).
//   node ops/install-embed.mjs [--plan | --apply] [--base <dir>] [--runtime <dir>] [--hf-endpoint <url>] [--proxy <url>] [--threads N]
// --plan (the default) prints what --apply would do and writes nothing.
// It needs the pinned llama.cpp source and portable CMake that `install-speech.mjs --apply --models all` left in the
// speech runtime (<runtime>/llama.cpp, <runtime>/tools/cmake-*), and builds only `llama-server` from it, CPU only,
// into a build directory of its own (build-embed; the TTS build is not touched). The model is one pinned GGUF file
// (EMBED_MODEL: size and sha256 checked), fetched with curl from huggingface.co or https://hf-mirror.com; `--proxy` is
// passed to curl (home-agent: hf-mirror directly, or huggingface.co through http://127.0.0.1:7890).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
// Release: ops/ sits next to capabilities/; checkout: deploy/authority/.
const tree = fs.existsSync(path.join(here, '../capabilities')) ? path.resolve(here, '..') : path.resolve(here, '../..');
const { EMBED_MODEL, EMBED_LIMITS } = await import(pathToFileURL(path.join(tree, 'capabilities/media/embed.js')).href);
const { LLAMA_COMMIT, cmakeFor, hfUrl } = await import(pathToFileURL(path.join(here, 'install-speech.mjs')).href);

const fail = code => Object.assign(new Error(code), { code });
export const HF_ENDPOINTS = Object.freeze(['https://huggingface.co', 'https://hf-mirror.com']);
const defaultBase = () => path.join(os.homedir(), '.local/share/companion-world-v1');
const defaultRuntime = () => path.join(os.homedir(), '.local/opt/companion/speech-node');
/** The CMake options of the embedding build: the TTS build's (install-speech.mjs), CPU only, with the server and
 * without its web UI (no npm build, no asset download). */
export const BUILD_OPTIONS = Object.freeze(['-DCMAKE_BUILD_TYPE=Release', '-DGGML_CUDA=OFF', '-DGGML_VULKAN=OFF', '-DGGML_METAL=OFF', '-DGGML_CPU_KLEIDIAI=OFF', '-DGGML_BLAS=OFF', '-DLLAMA_OPENSSL=OFF', '-DLLAMA_BUILD_TESTS=OFF', '-DLLAMA_BUILD_EXAMPLES=OFF', '-DLLAMA_BUILD_SERVER=ON', '-DLLAMA_BUILD_APP=OFF', '-DLLAMA_CONNECT=OFF', '-DLLAMA_BUILD_UI=OFF', '-DLLAMA_USE_PREBUILT_UI=OFF']);

function proxyOrigin(proxy) {
  if (proxy === undefined) return null;
  let url; try { url = new URL(proxy); } catch { throw fail('EMBED_INSTALL_ARGUMENTS'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw fail('EMBED_INSTALL_ARGUMENTS');
  return url.origin;
}

/** What an install does, without doing it. */
export function embedInstallPlan({ base = defaultBase(), runtime = defaultRuntime(), hfEndpoint = HF_ENDPOINTS[0], proxy, threads = 2, arch = process.arch } = {}) {
  if (!path.isAbsolute(base) || path.basename(base) !== 'companion-world-v1' || !path.isAbsolute(runtime) || !HF_ENDPOINTS.includes(hfEndpoint)
    || !Number.isInteger(threads) || threads < EMBED_LIMITS.threads.min || threads > EMBED_LIMITS.threads.max) throw fail('EMBED_INSTALL_ARGUMENTS');
  const cmake = cmakeFor(arch), source = path.join(runtime, 'llama.cpp'), build = path.join(source, 'build-embed');
  const pinned = `${EMBED_MODEL.source}/resolve/${EMBED_MODEL.revision}/${EMBED_MODEL.file}`;
  const model = path.join(base, 'embed-models', EMBED_MODEL.file), executable = path.join(build, 'bin/llama-server');
  const cmakeBin = path.join(runtime, 'tools', cmake.directory, 'bin/cmake');
  return {
    mode: 'plan', base, model: { id: EMBED_MODEL.id, url: hfUrl(pinned, hfEndpoint), file: model, bytes: EMBED_MODEL.bytes, sha256: EMBED_MODEL.sha256, license: EMBED_MODEL.license },
    proxy: proxyOrigin(proxy), llamaCpp: { source, commit: LLAMA_COMMIT, build, executable },
    commands: [
      [cmakeBin, '-S', source, '-B', build, '-G', 'Unix Makefiles', ...BUILD_OPTIONS],
      [cmakeBin, '--build', build, '--target', 'llama-server', '-j2'],
    ],
    config: { file: path.join(base, 'operator/embed.json'), value: { schemaVersion: 1, executable, model, modelId: EMBED_MODEL.id, socketPath: path.join(base, 'embed-data/embed.sock'), threads } },
    next: ['restart companion-content', 'POST /memory/settings {"semanticRecall":true} on the operator socket'],
    writesPerformed: false, networkRequestsPerformed: false, servicesChanged: false,
  };
}

const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function run(executable, args, code, options = {}) {
  const result = spawnSync(executable, args, { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', ...options });
  if (result.status !== 0) { process.stderr.write(String(result.stderr ?? '').slice(-2000) + '\n'); throw fail(code); }
  return result;
}

/** --apply: the model file (kept if already there with the pinned digest), the llama-server build, embed.json. */
export function installEmbed({ apply = false, ...options } = {}) {
  const plan = embedInstallPlan(options);
  if (!apply) return plan;
  if (process.platform !== 'linux') throw fail('EMBED_INSTALL_PLATFORM');
  if (!fs.existsSync(path.join(plan.base, 'operator/content.json'))) throw fail('EMBED_CONTENT_NOT_PREPARED');
  const { source, build } = plan.llamaCpp, [configure, compile] = plan.commands;
  if (!fs.existsSync(path.join(source, 'CMakeLists.txt')) || !fs.existsSync(configure[0])) throw fail('EMBED_LLAMA_SOURCE_MISSING');
  const head = spawnSync('/usr/bin/git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  if (head.status !== 0 || head.stdout.trim() !== LLAMA_COMMIT) throw fail('EMBED_LLAMA_REVISION');
  // The model.
  const models = path.dirname(plan.model.file);
  fs.mkdirSync(models, { recursive: true, mode: 0o700 });
  const good = file => fs.existsSync(file) && fs.lstatSync(file).isFile() && fs.statSync(file).size === EMBED_MODEL.bytes && sha256(file) === EMBED_MODEL.sha256;
  if (!good(plan.model.file)) {
    if (fs.existsSync(plan.model.file)) throw fail('EMBED_MODEL_UNMANAGED');
    const part = plan.model.file + '.part';
    fs.rmSync(part, { force: true });
    run('/usr/bin/curl', ['-fsSL', '--max-time', '900', '--proto', '=https', ...(plan.proxy ? ['--proxy', plan.proxy] : []), '-o', part, plan.model.url], 'EMBED_DOWNLOAD_FAILED');
    if (!good(part)) { fs.rmSync(part, { force: true }); throw fail('EMBED_DOWNLOAD_DIGEST'); }
    fs.chmodSync(part, 0o600);
    fs.renameSync(part, plan.model.file);
  }
  // The server, CPU only, in its own build directory.
  const env = { PATH: '/usr/bin:/bin', HOME: os.homedir(), CUDA_VISIBLE_DEVICES: '' };
  run(configure[0], configure.slice(1), 'EMBED_CMAKE_FAILED', { env });
  run(compile[0], compile.slice(1), 'EMBED_BUILD_FAILED', { env });
  if (!fs.statSync(plan.llamaCpp.executable).isFile() || path.dirname(path.dirname(plan.llamaCpp.executable)) !== build) throw fail('EMBED_BUILD_FAILED');
  // The content service's operator file (embed.js loadEmbedConfig), and the private directory of its socket.
  fs.mkdirSync(path.dirname(plan.config.value.socketPath), { recursive: true, mode: 0o700 });
  const temporary = plan.config.file + '.next';
  fs.writeFileSync(temporary, JSON.stringify(plan.config.value, null, 2) + '\n', { mode: 0o600, flag: 'w' });
  fs.renameSync(temporary, plan.config.file);
  return { ...plan, mode: 'apply', writesPerformed: true, networkRequestsPerformed: true, servicesChanged: false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    const options = {}, names = { '--base': 'base', '--runtime': 'runtime', '--hf-endpoint': 'hfEndpoint', '--proxy': 'proxy', '--threads': 'threads' };
    let mode;
    for (let i = 2; i < process.argv.length; i++) {
      const value = process.argv[i];
      if (value === '--plan' || value === '--apply') { if (mode) throw fail('EMBED_INSTALL_ARGUMENTS'); mode = value; }
      else if (names[value]) { const next = process.argv[++i]; if (!next || next.startsWith('--')) throw fail('EMBED_INSTALL_ARGUMENTS'); options[names[value]] = value === '--threads' ? Number(next) : next; }
      else throw fail('EMBED_INSTALL_ARGUMENTS');
    }
    process.stdout.write(JSON.stringify(installEmbed({ ...options, apply: mode === '--apply' }), null, 2) + '\n');
  } catch (error) {
    process.stderr.write(/^EMBED_[A-Z_]+$/.test(error?.code || '') ? error.code + '\n' : 'EMBED_INSTALL_FAILED\n');
    process.exitCode = 1;
  }
}
