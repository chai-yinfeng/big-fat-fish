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

test('review takes a screen read as evidence only at or above the threshold; platform text is unchanged', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observation-origin-'));
  const a = new Authority({ file: path.join(dir, 'world.sqlite') });
  t.after(() => { a.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (const [cap, stream, actor] of [['wechat', 'wechat:private:Z01', 'wechat:user:Z01'], ['qq', 'qq:private:1', 'qq:user:1']]) {
    a.registerCapability({ id: cap, policy: 'conversation.v1' });
    a.bindActor({ capabilityId: cap, externalActorId: actor, personId: 'person:mock' });
    a.bindStream({ capabilityId: cap, streamId: stream, personId: 'person:mock', audience: 'private' });
  }
  const cases = [['high', 'wechat', { origin: 'screen-ocr', confidence: 0.987 }, 'accepted'], ['low', 'wechat', { origin: 'screen-ocr', confidence: 0.62 }, 'rejected'], ['none', 'wechat', { origin: 'screen-ocr' }, 'rejected'], ['qq', 'qq', {}, 'accepted']];
  for (const [name, cap, extra] of cases) {
    const streamId = cap === 'wechat' ? 'wechat:private:Z01' : 'qq:private:1', actorId = cap === 'wechat' ? 'wechat:user:Z01' : 'qq:user:1';
    const { observationId } = a.observe(cap, { eventId: `${cap}:${name}`, streamId, actorId, role: 'user', text: `我喜欢喝茶 ${name}`, at: 1, ...extra });
    a.submit(cap, { proposalId: `p-${name}`, observationId, type: 'fact.report', payload: { key: '饮料-' + name, value: '茶', quote: '我喜欢喝茶' } });
  }
  a.processPending();
  for (const [name, cap, , status] of cases) {
    const receipt = a.getReceipt(cap, `p-${name}`);
    assert.equal(receipt.status, status, name);
    if (status === 'rejected') assert.equal(receipt.reason, 'ocr_confidence_low', name);
  }
});

test('the capability client checks the same shape before sending', async () => {
  const client = new AuthorityClient({ socketPath: '/nonexistent/authority.sock', tokenFile: '/nonexistent/token' });
  const base = { eventId: 'wechat:Z01:1', streamId: 'wechat:private:Z01', actorId: 'wechat:user:Z01', role: 'user', text: '好', at: 1 };
  for (const bad of [{ confidence: 0.5 }, { origin: 'screen-ocr', confidence: 2 }, { origin: 'ocr' }]) await assert.rejects(client.observe({ ...base, ...bad }), { code: 'INVALID_REQUEST' }, JSON.stringify(bad));
});
