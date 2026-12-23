import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { embedInstallPlan, installEmbed, BUILD_OPTIONS, HF_ENDPOINTS } from './install-embed.mjs';
import { LLAMA_COMMIT } from './install-speech.mjs';
import { EMBED_MODEL, loadEmbedConfig } from '../../capabilities/media/embed.js';

const base = '/home/companion/.local/share/companion-world-v1', runtime = '/home/companion/.local/opt/companion/speech-node';

test('the plan: the pinned model (size, sha256) from huggingface.co or hf-mirror, a CPU-only llama-server build beside the TTS build, and the embed.json the content service reads', t => {
  const plan = embedInstallPlan({ base, runtime, arch: 'x64' });
  assert.deepEqual([plan.mode, plan.writesPerformed, plan.networkRequestsPerformed, plan.servicesChanged], ['plan', false, false, false]);
  assert.equal(plan.model.url, `https://huggingface.co/CompendiumLabs/bge-small-zh-v1.5-gguf/resolve/${EMBED_MODEL.revision}/${EMBED_MODEL.file}`);
  assert.deepEqual([plan.model.bytes, plan.model.sha256, plan.model.file], [EMBED_MODEL.bytes, EMBED_MODEL.sha256, `${base}/embed-models/${EMBED_MODEL.file}`]);
  assert.equal(embedInstallPlan({ base, runtime, arch: 'x64', hfEndpoint: 'https://hf-mirror.com' }).model.url, `https://hf-mirror.com/CompendiumLabs/bge-small-zh-v1.5-gguf/resolve/${EMBED_MODEL.revision}/${EMBED_MODEL.file}`);
  assert.equal(embedInstallPlan({ base, runtime, arch: 'x64', proxy: 'http://127.0.0.1:7890' }).proxy, 'http://127.0.0.1:7890');
  assert.deepEqual(plan.llamaCpp, { source: `${runtime}/llama.cpp`, commit: LLAMA_COMMIT, build: `${runtime}/llama.cpp/build-embed`, executable: `${runtime}/llama.cpp/build-embed/bin/llama-server` });
  const [configure, compile] = plan.commands;
  assert.equal(configure[0], `${runtime}/tools/cmake-4.4.5-linux-x86_64/bin/cmake`);
  for (const option of ['-DGGML_VULKAN=OFF', '-DLLAMA_BUILD_SERVER=ON', '-DLLAMA_BUILD_UI=OFF', '-DLLAMA_USE_PREBUILT_UI=OFF', '-DLLAMA_OPENSSL=OFF']) assert.ok(configure.includes(option) && BUILD_OPTIONS.includes(option), option);
  assert.ok(!configure.includes(`${runtime}/llama.cpp/build`), 'the TTS build directory is not touched');
  assert.deepEqual(compile.slice(1), ['--build', `${runtime}/llama.cpp/build-embed`, '--target', 'llama-server', '-j2']);
  assert.deepEqual(plan.config, { file: `${base}/operator/embed.json`, value: { schemaVersion: 1, executable: `${runtime}/llama.cpp/build-embed/bin/llama-server`, model: `${base}/embed-models/${EMBED_MODEL.file}`, modelId: EMBED_MODEL.id, socketPath: `${base}/embed-data/embed.sock`, threads: 2 } });
  // What it writes is what the content service accepts.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'embed-install-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'embed.json'), JSON.stringify(plan.config.value), { mode: 0o600 });
  assert.deepEqual(loadEmbedConfig(path.join(root, 'embed.json')).socketPath, plan.config.value.socketPath);
  assert.ok(`${base}/embed-data/embed.sock`.length < 104, 'a Unix socket path the kernel accepts');
});

test('the plan refuses what it does not know; --apply off Linux is refused before anything is written', () => {
  assert.deepEqual(HF_ENDPOINTS, ['https://huggingface.co', 'https://hf-mirror.com']);
  for (const bad of [{ hfEndpoint: 'https://example.com' }, { proxy: 'socks5://127.0.0.1:7890' }, { proxy: 'http://user:pw@127.0.0.1:7890' }, { threads: 0 }, { threads: 9 }, { base: 'relative' }, { base: '/tmp/other-world' }, { runtime: 'relative' }]) assert.throws(() => embedInstallPlan({ base, runtime, ...bad }), { code: 'EMBED_INSTALL_ARGUMENTS' }, JSON.stringify(bad));
  assert.equal(installEmbed({ base, runtime }).mode, 'plan');
  if (process.platform !== 'linux') assert.throws(() => installEmbed({ base, runtime, apply: true }), { code: 'EMBED_INSTALL_PLATFORM' });
});
