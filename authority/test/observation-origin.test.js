import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Authority } from '../src/engine.js';
import { AuthorityClient } from '../src/client.js';

test('an observation read off a screen says so (origin screen-ocr) and may carry how sure the reader was', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observation-origin-'));
  const a = new Authority({ file: path.join(dir, 'world.sqlite') });
  t.after(() => { a.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  a.registerCapability({ id: 'wechat', policy: 'conversation.v1' });
  const base = { streamId: 'wechat:private:Z01', actorId: 'wechat:user:Z01', role: 'user', text: '晚上吃什么', at: 1 };
  const first = a.observe('wechat', { ...base, eventId: 'wechat:Z01:1', origin: 'screen-ocr', confidence: 0.62 });
  assert.equal(first.duplicate, false);
  // The same event again is the same observation; the same event with another reading is a conflict.
  assert.equal(a.observe('wechat', { ...base, eventId: 'wechat:Z01:1', origin: 'screen-ocr', confidence: 0.62 }).observationId, first.observationId);
  assert.throws(() => a.observe('wechat', { ...base, eventId: 'wechat:Z01:1', origin: 'screen-ocr', confidence: 0.9 }), { code: 'CONFLICT' });
  assert.equal(a.observe('wechat', { ...base, eventId: 'wechat:Z01:2', origin: 'screen-ocr' }).duplicate, false);
  // Confidence only with that origin, and only a number in 0..1; no other origin is invented.
  for (const bad of [{ confidence: 0.5 }, { origin: 'attachment', confidence: 0.5 }, { origin: 'screen-ocr', confidence: 1.5 }, { origin: 'screen-ocr', confidence: -0.1 }, { origin: 'screen-ocr', confidence: '0.5' }, { origin: 'screen-ocr', confidence: Number.NaN }, { origin: 'ocr' }]) {
    assert.throws(() => a.observe('wechat', { ...base, eventId: 'wechat:Z01:9', ...bad }), { code: 'VALIDATION_ERROR' }, JSON.stringify(bad));
  }
});

test('the capability client checks the same shape before sending', async () => {
  const client = new AuthorityClient({ socketPath: '/nonexistent/authority.sock', tokenFile: '/nonexistent/token' });
  const base = { eventId: 'wechat:Z01:1', streamId: 'wechat:private:Z01', actorId: 'wechat:user:Z01', role: 'user', text: '好', at: 1 };
  for (const bad of [{ confidence: 0.5 }, { origin: 'screen-ocr', confidence: 2 }, { origin: 'ocr' }]) await assert.rejects(client.observe({ ...base, ...bad }), { code: 'INVALID_REQUEST' }, JSON.stringify(bad));
});
