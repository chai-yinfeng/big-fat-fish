// Local text embeddings for Authority's semantic recall (memory step 5). A resident llama.cpp `llama-server` child of
// the content service, CPU only, bound to a private Unix socket; the text never leaves the host. Authority asks through
// the content service's `/embed` (its control credential); nothing else talks to the child. Its operator file sits
// beside content.json (operator/embed.json, written by ops/prepare-embed.mjs; absent: no embeddings, every `/embed`
// is unavailable and Authority keeps to lexical retrieval). No new key in content.json: the previous release reads the
// same content.json and never reads this file.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';

/** The one model this release embeds with. Changing it (or its file) changes `id`, and Authority re-embeds every item
 * whose vector was made by another id. bge-small-zh-v1.5 (BAAI, MIT), GGUF q8_0 as CompendiumLabs converted it. */
export const EMBED_MODEL = Object.freeze({
  id: 'bge-small-zh-v1.5-q8_0',
  dim: 512,
  file: 'bge-small-zh-v1.5-q8_0.gguf',
  bytes: 26472640,
  sha256: '5a88d266870fbd27c6f329df60de80e2d4cf3bbd5e6f080bd5c1b2e5abb12039',
  source: 'https://huggingface.co/CompendiumLabs/bge-small-zh-v1.5-gguf',
  revision: '5bf683e6a1bd454bbb60ba051088c50731d63fcb',
  upstream: 'BAAI/bge-small-zh-v1.5',
  license: 'MIT',
  pooling: 'cls',
});
/** Bounds of one `/embed` request and of the child. A text longer than `textChars` is cut (bge reads at most 512
 * tokens; a Chinese character is one). */
export const EMBED_LIMITS = Object.freeze({ texts: 32, textChars: 480, context: 512, threads: { min: 1, max: 4 }, startMs: 30000, restartMs: 5000 });

const failure = code => Object.assign(new Error(code), { code });
const absolute = value => typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0');

/** operator/embed.json -> `{ executable, model, modelId, socketPath, threads }`, or null when the file is absent. */
export function loadEmbedConfig(file) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw failure('MEDIA_EMBED_CONFIG'); }
  if (!stat.isFile() || stat.size > 4096 || (stat.mode & 0o077)) throw failure('MEDIA_EMBED_CONFIG');
  let raw; try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw failure('MEDIA_EMBED_CONFIG'); }
  const keys = ['schemaVersion', 'executable', 'model', 'modelId', 'socketPath', 'threads'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.schemaVersion !== 1 || Object.keys(raw).some(key => !keys.includes(key))
    || !absolute(raw.executable) || !absolute(raw.model) || !absolute(raw.socketPath) || raw.modelId !== EMBED_MODEL.id
    || !Number.isInteger(raw.threads) || raw.threads < EMBED_LIMITS.threads.min || raw.threads > EMBED_LIMITS.threads.max) throw failure('MEDIA_EMBED_CONFIG');
  return { executable: raw.executable, model: raw.model, modelId: raw.modelId, socketPath: raw.socketPath, threads: raw.threads };
}

/** The child's arguments: embeddings only, CLS pooling (bge), unit length, CPU only, one slot, no web UI. */
export function embedServerArgs({ model, socketPath, threads }) {
  const n = String(EMBED_LIMITS.context);
  return ['-m', model, '--embedding', '--pooling', EMBED_MODEL.pooling, '--embd-normalize', '2', '--host', socketPath,
    '--device', 'none', '-ngl', '0', '-t', String(threads), '-tb', String(threads), '-c', n, '-b', n, '-ub', n, '-np', '1', '--no-webui', '--log-disable'];
}

function request(socketPath, method, route, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    const req = http.request({ socketPath, path: route, method, agent: false, headers: body === undefined ? {} : { 'content-type': 'application/json' } }, res => {
      const chunks = []; let bytes = 0;
      res.on('data', chunk => { bytes += chunk.length; if (bytes > 8 * 1024 * 1024) req.destroy(failure('MEDIA_EMBED_FAILED')); else chunks.push(chunk); });
      res.on('error', () => reject(failure('MEDIA_EMBED_FAILED')));
      res.on('end', () => {
        if (res.statusCode !== 200) { reject(failure('MEDIA_EMBED_FAILED')); return; }
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(failure('MEDIA_EMBED_FAILED')); }
      });
    });
    const timer = setTimeout(() => req.destroy(failure('MEDIA_EMBED_TIMEOUT')), timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.on('error', error => reject(error?.code === 'MEDIA_EMBED_TIMEOUT' ? error : failure('MEDIA_EMBED_UNAVAILABLE')));
    req.end(body);
  });
}

/** Checks `{ texts }` as `/embed` takes it: 1 to EMBED_LIMITS.texts strings, each cut to EMBED_LIMITS.textChars. */
export function embedTexts(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => key !== 'texts')
    || !Array.isArray(input.texts) || !input.texts.length || input.texts.length > EMBED_LIMITS.texts || input.texts.some(text => typeof text !== 'string' || text.length > 4000)) throw failure('CONTENT_REQUEST_INVALID');
  return input.texts.map(text => text.slice(0, EMBED_LIMITS.textChars).trim() || '.');
}

/** Talks to a llama-server that serves embeddings on `socketPath`: `{ model, dim, vectors }`, each vector a plain list
 * of numbers of unit length, in the order of `texts`. */
export async function embedOver(socketPath, texts, { modelId = EMBED_MODEL.id, timeoutMs = 10000 } = {}) {
  const answer = await request(socketPath, 'POST', '/v1/embeddings', { input: texts }, timeoutMs);
  const data = Array.isArray(answer?.data) ? [...answer.data].sort((a, b) => a.index - b.index) : [];
  if (data.length !== texts.length || data.some(row => !Array.isArray(row?.embedding) || row.embedding.length !== EMBED_MODEL.dim || row.embedding.some(value => !Number.isFinite(value)))) throw failure('MEDIA_EMBED_FAILED');
  return { model: modelId, dim: EMBED_MODEL.dim, vectors: data.map(row => row.embedding) };
}

/** The resident child: started at once, started again `restartMs` after it ends (until close()). `embed(texts)`
 * answers MEDIA_EMBED_UNAVAILABLE while it is not ready. `spawnImpl` is for tests. */
export function createLocalEmbedder({ executable, model, modelId, socketPath, threads }, { spawnImpl = spawn, log = line => process.stderr.write(line + '\n') } = {}) {
  let child = null, ready = false, closed = false, timer = null;
  const waitReady = async () => {
    const until = Date.now() + EMBED_LIMITS.startMs;
    while (!closed && child && Date.now() < until) {
      try { const health = await request(socketPath, 'GET', '/health', undefined, 1000); if (health?.status === 'ok') return true; } catch {}
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    return false;
  };
  function start() {
    if (closed) return;
    try { fs.rmSync(socketPath, { force: true }); } catch {}
    fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    const current = spawnImpl(executable, embedServerArgs({ model, socketPath, threads }), { stdio: ['ignore', 'ignore', 'ignore'], env: { PATH: '/usr/bin:/bin' } });
    child = current; ready = false;
    current.on('error', () => {});
    current.on('exit', () => {
      if (child !== current) return;
      child = null; ready = false;
      if (!closed) { log('Embedding model stopped; starting it again.'); timer = setTimeout(start, EMBED_LIMITS.restartMs); }
    });
    waitReady().then(ok => { if (child === current) { ready = ok; if (!ok && !closed) { log('Embedding model did not become ready.'); current.kill('SIGTERM'); } } });
  }
  start();
  return {
    modelId,
    get ready() { return ready; },
    /** The child's process ID while it runs (its memory is measured by the bench). */
    get pid() { return child?.pid ?? null; },
    async embed(texts, { timeoutMs = 10000 } = {}) {
      if (!ready) throw failure('MEDIA_EMBED_UNAVAILABLE');
      return embedOver(socketPath, texts, { modelId, timeoutMs });
    },
    close() { closed = true; clearTimeout(timer); const current = child; child = null; ready = false; current?.kill('SIGTERM'); },
  };
}
