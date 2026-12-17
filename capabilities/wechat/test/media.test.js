// GET /media and the optional event fields mediaId / quote (DRIVER-API.md "Pictures and quotes"), through the bridge's
// own driver-client.js against the fake driver. Everything here is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DriverClient } from '../driver-client.js';
import { startFakeDriver, MOCK_PNG } from './fake-driver.mjs';

async function setup(t) {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wxm-'));
  if (dir.length > 80) { fs.rmSync(dir, { recursive: true, force: true }); dir = fs.mkdtempSync('/tmp/wxm-'); }
  const socketPath = path.join(dir, 'd.sock');
  const driver = await startFakeDriver({ socketPath });
  t.after(async () => { await driver.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { driver, client: new DriverClient({ socketPath }) };
}

test('an image event\'s mediaId: the PNG once, then null; a bad id is refused before asking', async t => {
  const { driver, client } = await setup(t);
  driver.inject({ account: 'Z01', kind: 'image', mediaId: 'a'.repeat(32) });
  driver.putMedia('b'.repeat(32), Buffer.concat([MOCK_PNG.subarray(0, 8), Buffer.from('synthetic')]));
  driver.inject({ account: 'Z01', kind: 'sticker', mediaId: 'b'.repeat(32) });
  driver.inject({ account: 'Z01', kind: 'text', text: '合成回复', ocrConfidence: 0.95, quote: { text: '合成甲：合成原话', ocrConfidence: 0.9 } });
  const { events } = await client.events({ after: 0 });
  assert.deepEqual(events.map(e => [e.kind, e.mediaId ?? null]), [['image', 'a'.repeat(32)], ['sticker', 'b'.repeat(32)], ['text', null]]);
  assert.deepEqual(events[2].quote, { text: '合成甲：合成原话', ocrConfidence: 0.9 });
  assert.deepEqual(await client.media('a'.repeat(32)), MOCK_PNG);
  assert.equal(await client.media('a'.repeat(32)), null);
  assert.equal((await client.media('b'.repeat(32))).subarray(8).toString(), 'synthetic');
  assert.equal(await client.media('c'.repeat(32)), null);
  for (const bad of ['', 'short', '../state', 'a'.repeat(65), 42]) await assert.rejects(client.media(bad), { code: 'DRIVER_REQUEST_INVALID' });
});

test('an answer that is not a PNG is refused', async t => {
  const { driver, client } = await setup(t);
  driver.putMedia('d'.repeat(32), Buffer.from('not a png'));
  await assert.rejects(client.media('d'.repeat(32)), { code: 'DRIVER_RESPONSE_INVALID' });
});
