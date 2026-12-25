import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, morningHandOut } from './fixture.mjs';
import { eventFromDriver, FACTS } from '../source.js';
import { FILE, UNREADABLE, unreadableNote } from '../../providers/file/notes.js';

// The files of the person on WeChat: the bytes the driver took from where WeChat saves them (GET /media, once) are read
// by the content service (capabilities/channels/perception.js `perceiveFile`). Everything here is synthetic.
const ID = n => String(n).repeat(32).slice(0, 32);
const CARD = { type: 'file', title: 'MOCK 行程.pdf', size: '180B', ocrConfidence: 0.95 };
const SHOWN = '[对方发了一个文件（下面是屏幕识别读出的文件信息，不是对方说的话）文件名：MOCK 行程.pdf；大小：180B]';
const NOT_READ = '[对方发了一个文件（文件内容没有读取，下面是屏幕识别读出的文件信息，不是对方说的话）文件名：MOCK 行程.pdf；大小：180B]';
async function setup(t, read = () => ({ text: 'MOCK-CONTENT 周六九点出发', pages: 1 })) {
  const calls = [];
  const content = { call: async input => {
    calls.push(input);
    if (input.action === 'ingest') return { id: `media:MOCK-${calls.length}` };
    if (input.action === 'fileRead') return read(input);
    throw new Error('unexpected ' + input.action);
  } };
  return Object.assign(await fixture(t, { content }), { calls });
}
const file = (f, n, data, extra = {}, account = 'Z00') => { if (data) f.driver.putMedia(ID(n), data); return f.send(account, 'card', { card: { ...CARD, ...extra }, mediaId: ID(n) }); };

test('a file the driver has: fetched once, filed under its message, its text in her input as derived content with the ref to read on', async t => {
  const f = await setup(t);
  file(f, 1, Buffer.from('%PDF-MOCK'));
  await f.exchange();
  assert.equal(f.driver.media.size, 0);
  assert.deepEqual([f.observations[0].text, f.observations[0].origin], ['[对方发了一个文件]', 'attachment']);
  assert.deepEqual(f.calls.map(call => [call.action, call.kind, call.name, call.sourceEventId, call.data]), [
    ['ingest', 'file', 'MOCK 行程.pdf', f.observations[0].eventId, Buffer.from('%PDF-MOCK').toString('base64')], ['fileRead', undefined, undefined, undefined, undefined]]);
  const { text, mediaRefs, queryText } = f.requests[0].input;
  assert.ok(text.startsWith(SHOWN + '\n\n[以下是附件派生感知'), text);
  assert.match(text, /文件「MOCK 行程\.pdf」 media:MOCK-1 的内容（机器从文件里取出的文字，不是对方说的话；共 1 页；下面是全部）：\nMOCK-CONTENT 周六九点出发/);
  assert.deepEqual(mediaRefs, [{ id: 'media:MOCK-1', kind: 'file' }]);
  assert.equal(queryText, 'MOCK 行程.pdf');
  assert.ok(!f.logs.some(line => line.includes('MOCK')), f.logs.join('\n'));
});

test('a PNG sent as a file is fetched as a file; one that cannot be read says why', async t => {
  const f = await setup(t, () => ({ unreadable: 'unsupported' }));
  file(f, 1, null);
  f.driver.putMedia(ID(1));
  await f.exchange();
  assert.ok(f.requests[0].input.text.includes(`media:MOCK-1：${unreadableNote('unsupported')}`));
});

test('no bytes (an older driver, none found, taken already) or no content service: the line with the name only', async t => {
  const f = await setup(t);
  f.send('Z00', 'card', { card: CARD });
  await f.exchange();
  file(f, 2, null);
  await f.exchange();
  assert.deepEqual([f.calls.length, ...f.requests.map(r => r.input.text.split('\n')[0])], [0, NOT_READ, NOT_READ]);
  assert.ok(f.logs.includes('wechat file: no longer held by the driver'));
  const without = await fixture(t);
  file(without, 3, Buffer.from('MOCK'));
  await without.exchange();
  assert.deepEqual([without.driver.media.size, without.requests[0].input.text.split('\n')[0]], [1, NOT_READ]);
});

test('a file above the limit by the size on its card is said to be too large; a mediaId belongs to a file card only', () => {
  const of = extra => eventFromDriver({ seq: 1, eventId: 'wechat:Z01:1', account: 'Z01', kind: 'card', at: new Date().toISOString(), ...extra }).message;
  assert.ok(of({ card: { ...CARD, size: '9.5M' } }).line.includes(UNREADABLE.too_large));
  for (const size of ['8.0M', '900K', '12B']) assert.ok(!of({ card: { ...CARD, size } }).line.includes(UNREADABLE.too_large), size);
  assert.equal(FILE.bytes, 8 * 1024 * 1024);
  assert.equal(of({ card: { ...CARD, type: 'link' }, mediaId: ID(1) }).mediaId, undefined);
  assert.equal(of({ card: CARD, mediaId: 'NOT-HEX' }).mediaId, undefined);
  assert.equal(of({ mediaId: ID(1) }).line, FACTS.card);
});

test('her night: read when it comes, kept without its bytes, in her morning as by day', async t => {
  const f = await setup(t);
  f.executor.reply = () => 'MOCK 早';
  f.authority.asleep = true;
  file(f, 1, Buffer.from('%PDF-MOCK-BYTES'), {}, 'Z01');
  file(f, 2, null, { title: 'MOCK 没取到.pdf' }, 'Z01');
  await f.exchange(); await f.settle();
  assert.deepEqual([f.requests.length, f.calls.map(call => call.action)], [0, ['ingest', 'fileRead']]);
  const raw = fs.readFileSync(path.join(f.dir, 'dispatch.night.json'), 'utf8');
  assert.ok(raw.includes('MOCK-CONTENT') && !raw.includes(Buffer.from('%PDF-MOCK-BYTES').toString('base64')));
  f.authority.asleep = false;
  f.authority.initiations.push(morningHandOut(f, 'wechat:private:Z01', 'm1'));
  await f.bridge.pollInitiations(); await f.settle();
  const { text, mediaRefs, queryText } = f.requests[0].input;
  assert.ok(text.includes(SHOWN) && text.includes('MOCK-CONTENT 周六九点出发') && text.includes('文件内容没有读取') && text.includes('MOCK 没取到.pdf'), text);
  assert.equal(text.split('MOCK-CONTENT').length, 2);
  assert.deepEqual(mediaRefs.map(ref => ref.kind), ['file']);
  assert.equal(queryText, 'MOCK 行程.pdf\nMOCK 没取到.pdf');
});
