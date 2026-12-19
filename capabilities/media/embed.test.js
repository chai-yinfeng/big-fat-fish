// Local embeddings (embed.js) and the content service's `/embed`: the operator file, the child's arguments, the request
// bounds, the answer checks, and the child's lifecycle. No model and no llama-server: a fake child serves the same
// HTTP face on the Unix socket.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { EMBED_MODEL, EMBED_LIMITS, loadEmbedConfig, embedServerArgs, embedTexts, embedOver, createLocalEmbedder } from './embed.js';
import { createContentServer } from './server.mjs';

const tmp = t => { const root = fs.realpathSync(fs.mkdtempSync(path.join(os.platform() === 'darwin' ? '/tmp' : os.tmpdir(), 'fish-embed-'))); t.after(() => fs.rmSync(root, { recursive: true, force: true })); return root; };
const unit = seed => { const v = Array.from({ length: EMBED_MODEL.dim }, (_, i) => Math.sin(seed + i)); const n = Math.hypot(...v); return v.map(x => x / n); };

/** A stand-in for llama-server on `socketPath`: /health, and /v1/embeddings in the OpenAI shape (out of order). */
async function fakeServer(socketPath, { delayMs = 0, dim = EMBED_MODEL.dim } = {}) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    if (req.url === '/health') { res.end(JSON.stringify({ status: 'ok' })); return; }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')); seen.push(body.input);
    await new Promise(resolve => setTimeout(resolve, delayMs));
    res.end(JSON.stringify({ data: body.input.map((_, index) => ({ index, embedding: unit(index).slice(0, dim) })).reverse() }));
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  return { seen, close: () => new Promise(resolve => server.close(resolve)) };
}

test('operator/embed.json: absent is null; checked strictly (keys, absolute paths, this release\'s model, threads, not readable by others)', t => {
  const root = tmp(t), file = path.join(root, 'embed.json');
  assert.equal(loadEmbedConfig(file), null);
  const good = { schemaVersion: 1, executable: '/opt/x/llama-server', model: '/opt/x/m.gguf', modelId: EMBED_MODEL.id, socketPath: '/w/embed-data/embed.sock', threads: 2 };
  fs.writeFileSync(file, JSON.stringify(good), { mode: 0o600 });
  assert.deepEqual(loadEmbedConfig(file), { executable: good.executable, model: good.model, modelId: good.modelId, socketPath: good.socketPath, threads: 2 });
  for (const bad of [{ ...good, extra: 1 }, { ...good, modelId: 'other' }, { ...good, threads: 9 }, { ...good, model: 'relative.gguf' }, { ...good, schemaVersion: 2 }]) {
    fs.writeFileSync(file, JSON.stringify(bad), { mode: 0o600 });
    assert.throws(() => loadEmbedConfig(file), { code: 'MEDIA_EMBED_CONFIG' }, JSON.stringify(bad));
  }
  fs.writeFileSync(file, JSON.stringify(good)); fs.chmodSync(file, 0o644);
  assert.throws(() => loadEmbedConfig(file), { code: 'MEDIA_EMBED_CONFIG' });
});

test('the child: embeddings only, CLS pooling, unit length, CPU only, one slot, the socket, no web UI', () => {
  const args = embedServerArgs({ model: '/m.gguf', socketPath: '/w/e.sock', threads: 2 });
  for (const [flag, value] of [['-m', '/m.gguf'], ['--pooling', 'cls'], ['--embd-normalize', '2'], ['--host', '/w/e.sock'], ['--device', 'none'], ['-ngl', '0'], ['-t', '2'], ['-c', '512'], ['-ub', '512'], ['-np', '1']]) assert.equal(args[args.indexOf(flag) + 1], value, flag);
  for (const flag of ['--embedding', '--no-webui']) assert.ok(args.includes(flag), flag);
  assert.ok(!args.some(arg => /^--port$|^0\.0\.0\.0$/.test(arg)));
});

test('/embed bounds: 1 to 32 strings, each cut to the model\'s reach; anything else is refused', () => {
  assert.deepEqual(embedTexts({ texts: ['a', ' ', 'x'.repeat(1000)] }), ['a', '.', 'x'.repeat(EMBED_LIMITS.textChars)]);
  for (const bad of [null, [], {}, { texts: [] }, { texts: ['a'], extra: 1 }, { texts: [1] }, { texts: Array(EMBED_LIMITS.texts + 1).fill('a') }, { texts: ['x'.repeat(4001)] }]) assert.throws(() => embedTexts(bad), { code: 'CONTENT_REQUEST_INVALID' }, JSON.stringify(bad));
});

test('embedOver: vectors in the order of the texts; a wrong size, a slow child or no child is an error', async t => {
  const root = tmp(t), socketPath = path.join(root, 'e.sock');
  await assert.rejects(embedOver(socketPath, ['a']), { code: 'MEDIA_EMBED_UNAVAILABLE' });
  let child = await fakeServer(socketPath);
  const value = await embedOver(socketPath, ['甲', '乙']);
  assert.deepEqual([value.model, value.dim, value.vectors.length], [EMBED_MODEL.id, EMBED_MODEL.dim, 2]);
  assert.deepEqual(value.vectors[0], unit(0));
  assert.deepEqual(child.seen, [['甲', '乙']]);
  await child.close();
  child = await fakeServer(socketPath, { dim: 8 });
  await assert.rejects(embedOver(socketPath, ['a']), { code: 'MEDIA_EMBED_FAILED' });
  await child.close();
  child = await fakeServer(socketPath, { delayMs: 300 });
  await assert.rejects(embedOver(socketPath, ['a'], { timeoutMs: 50 }), { code: 'MEDIA_EMBED_TIMEOUT' });
  await child.close();
});

test('the resident child: unavailable until healthy, then embeds; started again after it ends; closed for good', async t => {
  const root = tmp(t), socketPath = path.join(root, 'sock', 'e.sock'), spawned = [];
  let served = null;
  const spawnImpl = (executable, args, options) => {
    const child = new EventEmitter();
    spawned.push({ executable, args, env: options.env });
    child.kill = () => { void served?.close().then(() => { served = null; child.emit('exit', 0); }); };
    setTimeout(async () => { served = await fakeServer(socketPath); }, 100);
    return child;
  };
  const embedder = createLocalEmbedder({ executable: '/opt/llama-server', model: '/m.gguf', modelId: EMBED_MODEL.id, socketPath, threads: 2 }, { spawnImpl, log: () => {} });
  t.after(() => embedder.close());
  await assert.rejects(embedder.embed(['a']), { code: 'MEDIA_EMBED_UNAVAILABLE' });
  for (let i = 0; i < 100 && !embedder.ready; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(embedder.ready, true);
  assert.equal((await embedder.embed(['a'])).vectors.length, 1);
  assert.deepEqual([spawned.length, spawned[0].executable, spawned[0].env], [1, '/opt/llama-server', { PATH: '/usr/bin:/bin' }]);
  assert.equal((fs.statSync(path.dirname(socketPath)).mode & 0o777), 0o700);
  embedder.close();
  assert.equal(embedder.ready, false);
  await assert.rejects(embedder.embed(['a']), { code: 'MEDIA_EMBED_UNAVAILABLE' });
});

test('content service /embed: its one credential; bounded; unavailable without embeddings; never counted as busy', async t => {
  const root = tmp(t), token = randomBytes(32).toString('base64url'), tokenFile = path.join(root, 'token'), socketPath = path.join(root, 'c.sock');
  fs.writeFileSync(tokenFile, token + '\n', { mode: 0o600 });
  const post = (route, body, bearer = token) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: route, method: 'POST', agent: false, headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' } }, res => { let raw = ''; res.on('data', chunk => { raw += chunk; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw) })); });
    req.on('error', reject); req.end(JSON.stringify(body));
  });
  const calls = [];
  let embedCall;
  const server = createContentServer({ socketPath, tokenFile, service: { call: async () => ({}) }, worldStatus: async () => ({ paused: true, revision: 1 }), forgetCall: () => ({ forgotten: true }), embedCall: texts => embedCall(texts) });
  await server.start(); t.after(() => server.close());
  embedCall = async texts => { calls.push(texts); return { model: EMBED_MODEL.id, dim: 2, vectors: texts.map(() => [1, 0]) }; };
  assert.equal((await post('/embed', { texts: ['a'] }, 'another-synthetic-credential-of-enough-length')).status, 401);
  assert.deepEqual(await post('/embed', { texts: ['甲'] }), { status: 200, body: { ok: true, value: { model: EMBED_MODEL.id, dim: 2, vectors: [[1, 0]] } } });
  assert.equal((await post('/embed', { texts: [] })).status, 400);
  // While an embedding is under way, forgetting is not refused as busy (no store of the process is involved).
  let release; embedCall = texts => new Promise(resolve => { release = () => resolve({ model: EMBED_MODEL.id, dim: 2, vectors: texts.map(() => [1, 0]) }); });
  const inflight = post('/embed', { texts: ['乙'] });
  while (!release) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual((await post('/forget', { id: 'job' })).body, { ok: true, value: { forgotten: true } });
  release(); assert.equal((await inflight).status, 200);
  embedCall = async () => { throw Object.assign(new Error('x'), { code: 'MEDIA_EMBED_UNAVAILABLE' }); };
  assert.deepEqual(await post('/embed', { texts: ['a'] }), { status: 503, body: { ok: false, error: { code: 'MEDIA_EMBED_UNAVAILABLE' } } });
  assert.deepEqual(calls, [['甲']]);
});
