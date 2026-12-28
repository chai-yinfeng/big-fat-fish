import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, OWNER } from './fixture.mjs';
import { startFakeDriver } from './fake-driver.mjs';
import { sendIdOf, STALE_EVENT_MS, IN_PROGRESS_ASKS } from '../bridge.js';
import { DRIVER_VERSION } from '../driver-client.js';
import { FACTS, wechatRequestId } from '../source.js';
import { channel } from '../../channels/index.js';

const OCR_LINE = channel('wechat').turnPolicy.ocr;
const rid = event => wechatRequestId({ streamId: 'wechat:private:' + event.account, eventId: event.eventId });

test('a text message is observed as OCR read it, answered, and her reply goes out through the driver once and is observed as hers', async t => {
  const f = await fixture(t);
  f.executor.reply = () => '七点吧';
  const at = f.now, event = f.say('Z01', '晚上几点吃饭', { ocrConfidence: 0.93 });
  await f.exchange();
  // The person is admitted in the channel's own terms; the owner is bound already and never admitted.
  assert.deepEqual(f.admitted, [{ uid: 'Z01', actorId: 'wechat:user:Z01', streamId: 'wechat:private:Z01' }]);
  assert.deepEqual(f.observations[0], { eventId: event.eventId, streamId: 'wechat:private:Z01', actorId: 'wechat:user:Z01', role: 'user', text: '晚上几点吃饭', at, origin: 'screen-ocr', confidence: 0.93 });
  assert.equal(f.requests.length, 1);
  const { scope, requestId, input } = f.requests[0];
  assert.deepEqual(scope, { streamId: 'wechat:private:Z01', memoryEpoch: 0 });
  assert.equal(requestId, rid(event));
  assert.equal(input.text, `晚上几点吃饭\n${OCR_LINE}`);
  assert.equal(input.queryText, '晚上几点吃饭');
  assert.deepEqual(input.evidence, [{ ref: 'observation-1', eventId: event.eventId, role: 'user' }]);
  const sendId = sendIdOf(requestId, 0);
  assert.deepEqual(f.driver.sent, [{ account: 'Z01', text: '七点吧', sendId, status: 'sent' }]);
  assert.deepEqual(f.observations[1], { eventId: 'wechat:sent:' + sendId, streamId: 'wechat:private:Z01', actorId: 'wechat:model', role: 'assistant', text: '七点吧', at: f.now });
  assert.deepEqual(f.records().map(r => [r.status, r.receipts]), [['sent', [sendId]]]);
  assert.deepEqual(f.bridge.state.sends[sendId].status, 'sent');
  assert.deepEqual(f.delivered.map(d => d.delivery.parts), [[{ kind: 'text', status: 'sent', chars: 3 }]]);
  // Nothing of the conversation is kept by the bridge: no text in its state file.
  const stored = fs.readFileSync(path.join(f.dir, 'dispatch.json'), 'utf8');
  assert.ok(!stored.includes('晚上') && !stored.includes('七点') && !stored.includes('Z01'));
  // The owner's own message: no admission.
  f.say(OWNER, '在吗'); await f.exchange();
  assert.equal(f.admitted.length, 1);
  assert.equal(f.requests.at(-1).scope.streamId, 'wechat:private:Z00');
});

test('messages in quick succession are each observed but answered once, in order', async t => {
  const f = await fixture(t);
  const events = [f.say('Z01', '在吗'), f.say('Z01', '跟你说个事'), f.say('Z01', '明天几点出发？')];
  await f.exchange();
  assert.equal(f.requests.length, 1); assert.equal(f.driver.sent.length, 1);
  assert.equal(f.requests[0].input.text, `在吗\n跟你说个事\n明天几点出发？\n${OCR_LINE}`);
  assert.deepEqual(f.requests[0].input.evidence.map(item => item.eventId), events.map(event => event.eventId));
  assert.equal(f.requests[0].requestId, rid(events[2]));
  assert.deepEqual(f.records().map(r => r.status), ['sent', 'sent', 'sent']);
  assert.deepEqual(f.admitted.length, 1);
});

test('a conversation without a remark code, or an event of another shape, is never read: nothing is admitted, observed or answered', async t => {
  const f = await fixture(t);
  for (const account of ['妈妈', 'Z1', 'z01', 'Z001', 'Z01 妈妈', '', 'ZZ1']) f.say(account, '你好');
  // An eventId that is not wechat:<account>:<seq>, an unknown kind, a text kind without text.
  f.driver.inject({ account: 'Z02', kind: 'text', text: '你好', eventId: 'wechat:Z03:999' });
  f.driver.inject({ account: 'Z02', kind: 'video' });
  f.driver.inject({ account: 'Z02', kind: 'text', text: '   ' });
  await f.exchange();
  assert.deepEqual([f.admitted.length, f.observations.length, f.requests.length, f.driver.calls.length], [0, 0, 0, 0]);
  // They are passed over all the same: the cursor is past them.
  assert.equal(f.bridge.state.cursor, f.driver.seq);
  assert.ok(f.logs.every(line => !line.includes('你好')));
});

test('nothing is read before the owner\'s conversation is configured, and configuring needs a pause and a remark code', async t => {
  const f = await fixture(t, { configure: false });
  f.say('Z01', '你好'); await f.exchange();
  assert.deepEqual([f.observations.length, f.requests.length], [0, 0]);
  await assert.rejects(f.bridge.configure({ ownerAccount: OWNER }), /NOT_READY/);
  f.world.paused = true;
  for (const ownerAccount of ['妈妈', 'Z1', undefined]) await assert.rejects(f.bridge.configure({ ownerAccount }), /NOT_READY/);
  assert.deepEqual(await f.bridge.configure({ ownerAccount: OWNER }), { connected: true, loggedIn: true, driverState: 'LOGGED_IN', configured: true, paused: true, driver: { version: 'fake-0', expected: DRIVER_VERSION } });
});

test('the status says which driver is running beside the one this release was made with; an older driver, a swapped one and none', async t => {
  const f = await fixture(t), driver = async () => (await f.bridge.status()).driver;
  assert.deepEqual(await driver(), { version: 'fake-0', expected: DRIVER_VERSION });
  // Asked once per connection: a driver swapped behind the socket is asked again once the connection broke.
  f.driver.version = '0.1.0';
  await f.bridge.refreshState(); assert.equal((await driver()).version, 'fake-0');
  await f.driver.close();
  await f.bridge.refreshState(); assert.deepEqual(await driver(), { version: null, expected: DRIVER_VERSION });
  const older = await startFakeDriver({ socketPath: path.join(f.dir, 'driver.sock') }); f.after(() => older.close());
  older.version = '0.1.0';
  await f.bridge.refreshState(); assert.equal((await driver()).version, '0.1.0');
});

test('a low-confidence read is marked as possibly misread in her input; an unknown confidence counts as low', async t => {
  const f = await fixture(t);
  f.say('Z01', '明天去公圆', { ocrConfidence: 0.42 }); f.say('Z01', '好吗', { ocrConfidence: undefined });
  await f.exchange();
  assert.deepEqual(f.observations.slice(0, 2).map(o => [o.text, o.origin, o.confidence]), [['明天去公圆', 'screen-ocr', 0.42], ['好吗', 'screen-ocr', undefined]]);
  assert.equal(f.requests[0].input.text, `明天去公圆\n${FACTS.lowConfidence}\n好吗\n${FACTS.lowConfidence}\n${OCR_LINE}`);
  // The observation itself is what was read: the mark is execution context only.
  assert.ok(f.observations.every(o => !o.text.includes('可能识别错')));
});

test('pictures, voice, cards and stickers are not read: each is a fixed line, observed as a placeholder and answered', async t => {
  const f = await fixture(t);
  f.send('Z01', 'image'); f.send('Z01', 'voice', { voiceSeconds: 8 }); f.send('Z01', 'voice'); f.send('Z01', 'card'); f.send('Z01', 'sticker');
  await f.exchange();
  const lines = ['[对方发了一张图片，未读取]', '[对方发了一条 8 秒语音，未转写]', '[对方发了一条语音，未转写]', FACTS.card, FACTS.sticker];
  assert.deepEqual(f.observations.slice(0, 5).map(o => [o.text, o.origin, o.confidence]), lines.map(line => [line, 'attachment', undefined]));
  assert.equal(f.requests[0].input.text, [...lines, OCR_LINE].join('\n'));
  // No words of the person: no queryText (the executor refuses an empty one, capabilities/conversation/agent.js).
  assert.equal('queryText' in f.requests[0].input, false);
  assert.equal(f.requests[0].input.evidence.length, 5);
});

test('only a link card, no words: the turn runs at once with its title and address, and the card is the evidence she can name', async t => {
  const f = await fixture(t);
  const sent = f.send('Z01', 'card', { card: { type: 'link', title: 'MOCK 海边的一年', source: 'MOCK 日报', url: 'https://mock.invalid/a', ocrConfidence: 0.99 } });
  await f.exchange();
  const { input } = f.requests[0], observed = f.observations[0];
  assert.match(input.text, /^\[对方发了一张链接卡片（[^\n]*标题：MOCK 海边的一年；来源：MOCK 日报\] https:\/\/mock\.invalid\/a\n/);
  assert.deepEqual([observed.text, observed.origin, input.queryText], ['[对方发了一张链接卡片]', 'attachment', 'MOCK 海边的一年']);
  assert.equal(input.typedChars, 0);
  assert.deepEqual(input.evidence.map(item => [typeof item.ref, item.eventId, item.role]), [['string', sent.eventId, 'user']]);
  assert.ok(f.driver.calls.length > 0, 'answered');
});

test('how much was typed: the person\'s text messages alone, an address in them included; no card, picture, voice transcript or quote', async t => {
  const f = await fixture(t), card = { card: { type: 'link', title: 'MOCK 海边的一年', url: 'https://mock.invalid/a', ocrConfidence: 0.99 } };
  f.send('Z01', 'card', card); f.say('Z01', '今'.repeat(70), { quote: { text: '对方：MOCK 引用', ocrConfidence: 0.99 } });
  f.send('Z01', 'voice', { voiceSeconds: 9, transcript: { text: 'MOCK 说了很多很多话', ocrConfidence: 0.99 } }); f.send('Z01', 'image'); f.say('Z01', '看 https://m.invalid');
  await f.exchange();
  assert.deepEqual([f.requests.length, f.requests[0].input.typedChars], [1, 70 + 18]);
});

test('a gap, a message sent from the phone and a recall are channel facts: never observed, never evidence, told where they stand in the next turn', async t => {
  const f = await fixture(t);
  f.send('Z01', 'gap'); f.send('Z01', 'self_sent_elsewhere', { text: '我等会到' }); f.send('Z01', 'recall');
  await f.exchange();
  // Facts alone start no turn.
  assert.deepEqual([f.observations.length, f.requests.length, f.driver.calls.length], [0, 0, 0]);
  const said = f.say('Z01', '刚才说到哪了');
  await f.exchange();
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].input.text, [FACTS.gap, FACTS.self_sent_elsewhere, FACTS.recall, '刚才说到哪了', OCR_LINE].join('\n'));
  // What was sent from the phone is nobody's words here: not in her input, not observed.
  assert.ok(!f.requests[0].input.text.includes('我等会到') && f.observations.every(o => !o.text.includes('我等会到')));
  assert.deepEqual(f.requests[0].input.evidence.map(item => item.eventId), [said.eventId]);
  assert.deepEqual(f.observations.filter(o => o.role === 'user').map(o => o.eventId), [said.eventId]);
  // Taken once: the next turn has none of them.
  f.say('Z01', '好'); await f.exchange();
  assert.equal(f.requests[1].input.text, `好\n${OCR_LINE}`);
  // A fact of another conversation stays with that one.
  f.send('Z02', 'gap'); f.say('Z01', '嗯'); await f.exchange();
  assert.equal(f.requests[2].input.text, `嗯\n${OCR_LINE}`);
});

test('delivery: sent counts as delivered; failed means nothing went out; unknown is never said to be sent and never sent again', async t => {
  const f = await fixture(t);
  f.executor.reply = () => '好的';
  f.driver.sendResult({ status: 'failed', reason: 'mismatch' });
  const failed = f.say('Z01', '一');
  await f.exchange();
  const failedRecord = f.bridge.state.records[rid(failed)];
  assert.equal(failedRecord.status, 'failed'); assert.equal(failedRecord.receipts, undefined);
  assert.deepEqual(f.delivered.at(-1).delivery.parts, [{ kind: 'text', status: 'unsent', chars: 2 }]);
  // Her words that did not go out are observed as hers with the delivery line, not as sent.
  const undelivered = f.observations.at(-1);
  assert.equal(undelivered.eventId, 'wechat:undelivered:' + rid(failed)); assert.ok(undelivered.text.startsWith('好的') && undelivered.text.includes('送达情况'), undelivered.text);
  f.driver.sendResult('unknown');
  const unknown = f.say('Z02', '二');
  await f.exchange();
  assert.equal(f.bridge.state.records[rid(unknown)].status, 'unknown');
  assert.deepEqual(f.delivered.at(-1).delivery.parts, [{ kind: 'text', status: 'unknown', chars: 2 }]);
  assert.equal(f.bridge.state.sends[sendIdOf(rid(unknown), 0)].status, 'unknown');
  assert.ok(!f.observations.some(o => o.eventId === 'wechat:sent:' + sendIdOf(rid(unknown), 0)));
  // A split reply: the first message goes, the second is unknown, the third is never handed over.
  let n = 0; f.driver.sendResult(() => ++n === 1 ? 'sent' : 'unknown');
  f.executor.reply = () => '第一句话写得比较长一些，好让它被切成好几条消息发出去，再多写几个字凑够长度。第二句话也写得比较长一些，好让它被切成好几条，再多写几个字凑够长度。第三句话同样写得比较长一些，好让它单独成为一条，再多写几个字凑够长度。';
  const split = f.say('Z03', '三');
  await f.exchange();
  const record = f.bridge.state.records[rid(split)];
  assert.equal(record.status, 'partial_unknown'); assert.equal(record.receipts.length, 1);
  assert.deepEqual(f.delivered.at(-1).delivery.parts.map(part => part.status), ['sent', 'unknown', 'unsent']);
  assert.equal(f.driver.calls.filter(call => call.account === 'Z03').length, 2);
  // Every call had its own sendId, and none was ever asked twice.
  assert.equal(new Set(f.driver.calls.map(call => call.sendId)).size, f.driver.calls.length);
});

test('a driver that goes away while a message is handed over leaves it unknown', async t => {
  const f = await fixture(t);
  f.driver.sendResult('hang');
  const event = f.say('Z01', '在吗');
  const turns = await f.poll(); await f.advance(8000);
  for (let i = 0; i < 50 && !f.driver.calls.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  await f.driver.close();
  await Promise.all(turns);
  assert.equal(f.bridge.state.records[rid(event)].status, 'unknown');
});

test('a restart turns what was being sent into unknown and never sends it again; the cursor keeps old events from being taken twice', async t => {
  const f = await fixture(t);
  const event = f.say('Z01', '在吗');
  const requestId = rid(event), sendId = sendIdOf(requestId, 0);
  // As a crash would leave it: the record and the send written, the driver's answer never read.
  f.bridge.state.records[requestId] = { status: 'sending', memoryEpoch: 0, entityId: 'entity:big-fat-fish', worldRevision: 2 };
  f.bridge.state.sends[sendId] = { status: 'sending', at: f.now, chars: 2 };
  f.bridge.state.records.other = { status: 'queued' };
  f.bridge.save();
  const restarted = f.make();
  assert.deepEqual([restarted.state.records[requestId].status, restarted.state.sends[sendId].status, restarted.state.records.other.status], ['unknown', 'unknown', 'interrupted']);
  // The same event read again (the cursor was not saved past it) is a known record: not answered, not sent.
  await restarted.pollEvents(0); await f.advance(8000); await f.settle();
  assert.deepEqual([f.requests.length, f.driver.calls.length], [0, 0]);
  // And a send id with a record is never handed over again, whatever asks.
  assert.equal(await restarted.sendOne({ account: 'Z01', text: '在吗', sendId }), 'unknown');
  assert.equal(f.driver.calls.length, 0);
  // A later bridge starts after the cursor: nothing old is read again.
  const later = f.make();
  assert.equal(later.state.cursor, f.driver.seq);
});

test('the first start reads only what comes after the driver\'s newest event; a driver whose counter went back is read from its newest', async t => {
  const f = await fixture(t, { configure: false, startSeq: 40 });
  f.world.paused = true; await f.bridge.configure({ ownerAccount: OWNER }); f.world.paused = false; f.world.revision++;
  await f.exchange();
  assert.equal(f.bridge.state.cursor, 40);
  f.bridge.state.cursor = 90;
  await f.poll();
  assert.equal(f.bridge.state.cursor, 40);
  assert.ok(f.logs.some(line => /seq went back/.test(line)));
  f.say('Z01', '你好'); await f.exchange();
  assert.equal(f.requests.length, 1);
});

test('a message the driver saw long ago (the bridge was down) is not answered', async t => {
  const f = await fixture(t);
  f.say('Z01', '早上好', { at: new Date(f.now - STALE_EVENT_MS - 1000).toISOString() });
  await f.exchange();
  assert.deepEqual([f.observations.length, f.requests.length], [0, 0]);
});

test('while the driver is not logged in nothing is sent: the reply waits, and goes once the login is back', async t => {
  const f = await fixture(t);
  f.driver.setState('QR_SHOWN'); await f.bridge.refreshState();
  let waited = 0;
  f.hooks.sleep = async ms => { if (ms === 5000 && ++waited === 3) f.driver.setState('LOGGED_IN'); };
  f.say('Z01', '在吗');
  await f.exchange();
  assert.equal(waited, 3);
  assert.equal(f.driver.sent.length, 1);
  assert.equal(f.records()[0].status, 'sent');
});

test('a reply held longer than the hold is given up: its messages stay unsent and are never sent later', async t => {
  const f = await fixture(t, { holdMs: 10000 });
  f.driver.setState('NO_WINDOW'); await f.bridge.refreshState();
  const event = f.say('Z01', '在吗');
  await f.exchange();
  assert.equal(f.bridge.state.records[rid(event)].status, 'held');
  assert.deepEqual(f.delivered.at(-1).delivery.parts, [{ kind: 'text', status: 'unsent', chars: 1 }]);
  f.driver.setState('LOGGED_IN'); await f.bridge.refreshState(); await f.settle();
  assert.equal(f.driver.calls.length, 0);
  // A driver that cannot be reached at all holds the same way.
  await f.driver.close();
  assert.equal(await f.bridge.waitForLogin(), false);
});

test('her choice to say nothing sends nothing; markers this channel cannot carry are taken out', async t => {
  const f = await fixture(t);
  f.executor.reply = () => '<不说>';
  f.say('Z01', '嗯'); await f.exchange();
  assert.deepEqual([f.records()[0].status, f.driver.calls.length], ['declined', 0]);
  f.executor.reply = () => '晚安[表情:晚安]';
  f.say('Z01', '睡了'); await f.exchange();
  assert.deepEqual(f.driver.sent.map(s => s.text), ['晚安']);
  assert.deepEqual(f.delivered.at(-1).delivery.parts, [{ kind: 'text', status: 'sent', chars: 2 }, { kind: 'sticker', status: 'unsent', reason: 'none', marker: '[表情:晚安]' }]);
});

test('a paused world or a changed memory epoch stops a turn before anything is sent', async t => {
  const f = await fixture(t);
  f.world.paused = true;
  f.say('Z01', '在吗'); await f.exchange();
  assert.deepEqual([f.records()[0].status, f.requests.length], ['paused', 0]);
  f.world.paused = false;
  let first = true;
  f.executor.reply = () => { if (first) { first = false; f.setEpoch(1); } return '好'; };
  f.say('Z01', '还在吗'); await f.exchange();
  assert.equal(f.records()[1].status, 'paused'); assert.equal(f.driver.calls.length, 0);
});

test('a conversation whose queue is full: the new message is not handled, and the ceiling record says so (as on QQ)', async t => {
  const f = await fixture(t);
  const hits = [];
  f.authority.ceilingHit = async value => { hits.push(value); return { recorded: true }; };
  f.bridge.turns.full = () => true; f.bridge.turns.queued = () => 8;
  f.say('Z01', '在吗'); await f.exchange();
  assert.deepEqual([f.records()[0].status, f.requests.length], ['paused', 0]);
  assert.ok(f.logs.some(line => line.startsWith('ceiling reached: wechat.stream_queue queued=8 max=')));
  assert.deepEqual(hits, [{ name: 'wechat.stream_queue' }]);
});

test('runs she starts herself: to the owner, to a person Authority named, a notice; never to anyone else; a completion without the content service dropped', async t => {
  const f = await fixture(t);
  const later = f.now + 600000;
  f.executor.reply = request => request.input.initiated ? '在忙吗' : '好';
  f.authority.initiations.push({ id: 'a1', kind: 'proactive', streamId: 'wechat:private:Z00', memoryEpoch: 0, expiresAt: later });
  await f.bridge.pollInitiations(); await f.settle();
  assert.deepEqual(f.driver.sent.map(s => [s.account, s.text]), [['Z00', '在忙吗']]);
  assert.deepEqual(f.acks, [{ id: 'a1', outcome: 'sent' }]);
  assert.equal(f.requests[0].input.initiated, true);
  // Reaching out to a person, with Authority's event block.
  f.authority.initiations.push({ id: 'a2', kind: 'proactive', event: '[她想起了对方]', light: true, streamId: 'wechat:private:Z05', memoryEpoch: 0, expiresAt: later });
  await f.bridge.pollInitiations(); await f.settle();
  assert.deepEqual(f.driver.sent.at(-1).account, 'Z05'); assert.equal(f.requests.at(-1).input.text, '[她想起了对方]');
  // The "try it on me" kind to anyone but the owner, a malformed target, a completion with no content service to read
  // its result through (completion.test.js has the rest): dropped, nothing sent.
  for (const [id, initiation] of [['b1', { kind: 'proactive', streamId: 'wechat:private:Z05' }], ['b2', { kind: 'proactive', streamId: 'qq:1:private:2' }], ['b3', { kind: 'completion', streamId: 'wechat:private:Z00', jobRef: 'job:00000000-0000-0000-0000-000000000000' }]]) {
    f.authority.initiations.push({ id, memoryEpoch: 0, expiresAt: later, ...initiation });
    await f.bridge.pollInitiations(); await f.settle();
  }
  assert.deepEqual(f.acks.slice(2), [{ id: 'b1', outcome: 'dropped:target' }, { id: 'b2', outcome: 'dropped:target' }, { id: 'b3', outcome: 'dropped:target' }]);
  // A notice goes to the owner as fixed text: no model, not observed.
  const before = [f.requests.length, f.observations.length];
  f.authority.initiations.push({ id: 'n1', kind: 'notice', notice: 'fuse', streamId: 'wechat:private:Z00', memoryEpoch: 0, expiresAt: later });
  await f.bridge.pollInitiations(); await f.settle();
  assert.match(f.driver.sent.at(-1).text, /^\[系统提醒\]/);
  assert.deepEqual([f.requests.length, f.observations.length], before);
  assert.deepEqual(f.acks.at(-1), { id: 'n1', outcome: 'sent' });
  // Her wake-up runs in her own conversation and sends nothing.
  const sent = f.driver.calls.length;
  f.authority.initiations.push({ id: 'w1', kind: 'wake', streamId: 'wechat:self', memoryEpoch: 0, expiresAt: later, briefing: '醒来了' });
  await f.bridge.pollInitiations(); await f.settle();
  assert.deepEqual(f.requests.at(-1).input, { text: '醒来了', wake: true });
  assert.equal(f.driver.calls.length, sent);
  assert.deepEqual(f.acks.at(-1), { id: 'w1', outcome: 'done' });
  // A longer run time Authority gives (her work time) is passed on.
  f.authority.initiations.push({ id: 'w2', kind: 'wake', streamId: 'wechat:self', memoryEpoch: 0, expiresAt: later, briefing: '工作时间', timeoutMs: 600000 });
  await f.bridge.pollInitiations(); await f.settle();
  assert.deepEqual([f.requests.at(-1).input.text, f.requests.at(-1).timeoutMs], ['工作时间', 600000]);
  // Authority's clear of her workspace is passed on as it is.
  f.authority.initiations.push({ id: 'w3', kind: 'wake', streamId: 'wechat:self', memoryEpoch: 0, expiresAt: later, briefing: '醒来了', workspaceClear: true });
  await f.bridge.pollInitiations(); await f.settle();
  assert.deepEqual(f.requests.at(-1).input, { text: '醒来了', wake: true, workspaceClear: true });
});

test('forgetting turns the record of a forgotten message into a tombstone; the bridge, a declared party, forgets a cleanup job it is handed and confirms it', async t => {
  const f = await fixture(t);
  const event = f.say('Z01', '在吗'); await f.exchange();
  assert.deepEqual(f.bridge.forgetDispatch({ sourceEvents: [{ streamId: 'wechat:private:Z01', eventId: event.eventId }, { streamId: 'wechat:private:Z09', eventId: 'wechat:Z09:1' }] }), { dispatchForgotten: 1 });
  assert.deepEqual(f.bridge.state.records[rid(event)], { status: 'forgotten' });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.dir, 'dispatch.json'), 'utf8')).records[rid(event)], { status: 'forgotten' });
  assert.equal(channel('wechat').forget.owner, 'companion-wechat');
  // While it runs: Authority hands it the job (as `bridge`), it forgets its records of it and confirms.
  const second = f.say('Z01', '还在吗'); await f.exchange();
  const jobs = [{ id: 'cleanup-1', memoryEpoch: 1, affectedStreams: [{ streamId: 'wechat:private:Z01', memoryEpoch: 1 }], sourceEvents: [{ streamId: 'wechat:private:Z01', eventId: second.eventId }] }], acked = [];
  f.authority.cleanupNext = async ({ party }) => { assert.equal(party, 'bridge'); return { job: jobs.shift() ?? null }; };
  f.authority.cleanupAck = async value => { acked.push(value); return { status: 'confirmed' }; };
  assert.deepEqual(await f.bridge.pollForget(), { completed: 1 });
  assert.deepEqual(acked.map(({ id, party, report }) => [id, party, report.dispatchForgotten]), [['cleanup-1', 'bridge', 1]]);
  assert.deepEqual(f.bridge.state.records[rid(second)], { status: 'forgotten' });
  // The same events again are tombstones: nothing is answered.
  f.bridge.state.cursor = 0; await f.exchange();
  assert.equal(f.requests.length, 2);
});

test('a gap of the whole channel (account *) is told once to the next turn of each conversation, as nobody\'s words', async t => {
  const f = await fixture(t);
  const gap = f.driver.inject({ account: '*', kind: 'gap' });
  assert.equal(gap.eventId, `wechat:*:${gap.seq}`);
  await f.exchange();
  assert.deepEqual([f.observations.length, f.requests.length, f.admitted.length], [0, 0, 0]);
  f.say('Z01', '在吗'); await f.exchange();
  f.say('Z02', '你好'); await f.exchange();
  f.say('Z01', '还在吗'); await f.exchange();
  assert.deepEqual(f.requests.map(r => r.input.text), [`${FACTS.gapAll}\n在吗\n${OCR_LINE}`, `${FACTS.gapAll}\n你好\n${OCR_LINE}`, `还在吗\n${OCR_LINE}`]);
  // A gap long past says nothing to a conversation that starts now.
  f.driver.inject({ account: '*', kind: 'gap' }); await f.exchange();
  f.tick(STALE_EVENT_MS + 1000);
  f.say('Z03', '嗨'); await f.exchange();
  assert.equal(f.requests.at(-1).input.text, `嗨\n${OCR_LINE}`);
  // '*' is a gap's only: anything else with it is not read.
  f.driver.inject({ account: '*', kind: 'text', text: '谁' }); await f.exchange();
  assert.equal(f.requests.length, 4);
});

test('a send the driver says is in progress is asked again with the same sendId (never a new one) until it is final, a few times at most', async t => {
  const f = await fixture(t);
  let asks = 0;
  f.driver.sendResult(() => ++asks < 3 ? { status: 'unknown', reason: 'in_progress' } : 'sent');
  const first = f.say('Z01', '在吗'); await f.exchange();
  assert.equal(f.bridge.state.records[rid(first)].status, 'sent');
  assert.equal(f.driver.calls.length, 3); assert.equal(new Set(f.driver.calls.map(call => call.sendId)).size, 1);
  assert.equal(f.driver.sent.length, 1);
  // Still in progress after every ask: unknown, and left so.
  f.driver.sendResult(() => ({ status: 'unknown', reason: 'in_progress' }));
  const second = f.say('Z02', '你好'); await f.exchange();
  assert.equal(f.bridge.state.records[rid(second)].status, 'unknown');
  const calls = f.driver.calls.filter(call => call.account === 'Z02');
  assert.equal(calls.length, 1 + IN_PROGRESS_ASKS); assert.equal(new Set(calls.map(call => call.sendId)).size, 1);
  // Any other unknown is not asked again.
  f.driver.sendResult({ status: 'unknown', reason: 'window_lost' });
  f.say('Z03', '嗨'); await f.exchange();
  assert.equal(f.driver.calls.filter(call => call.account === 'Z03').length, 1);
});

test('the daily cap stopping a private turn is reported to Authority once a Beijing day per conversation (the person gets silence); its notice goes to the owner as fixed text', async t => {
  const f = await fixture(t);
  f.executor.reply = () => { throw Object.assign(new Error('limit'), { code: 'BUDGET_EXHAUSTED' }); };
  f.say('Z05', '在吗'); await f.exchange();
  f.say('Z05', '在吗'); await f.exchange();
  f.say('Z01', '在吗'); await f.exchange();
  assert.deepEqual(f.authority.limits, [{ streamId: 'wechat:private:Z05', kind: 'budget_exhausted' }, { streamId: 'wechat:private:Z01', kind: 'budget_exhausted' }]);
  assert.deepEqual(f.driver.sent, []);
  assert.deepEqual(f.records().map(item => item.status).sort(), ['budget_exhausted', 'budget_exhausted', 'budget_exhausted']);
  // The next Beijing day, once more.
  f.tick(86400000);
  f.say('Z05', '在吗'); await f.exchange();
  assert.equal(f.authority.limits.length, 3);
  // Authority's notice: fixed text; a notice this release does not have, or one with fields, is dropped and nothing sent.
  f.executor.reply = () => '好';
  f.authority.initiations.push({ id: 'n1', kind: 'notice', notice: 'budget_exhausted', streamId: 'wechat:private:Z00', memoryEpoch: 0, expiresAt: f.now + 600000 });
  await f.bridge.pollInitiations(); await f.settle();
  assert.equal(f.driver.sent.at(-1).text, '今天的额度用完了，我先不回消息了，明天恢复。谁用了多少可以在控制台的“按人花费”里看。');
  const sent = f.driver.sent.length;
  f.authority.initiations.push({ id: 'n2', kind: 'notice', notice: 'person_share', fields: { label: 'Z05（微信）' }, streamId: 'wechat:private:Z00', memoryEpoch: 0, expiresAt: f.now + 600000 });
  await f.bridge.pollInitiations(); await f.settle();
  f.authority.initiations.push({ id: 'n3', kind: 'notice', notice: 'budget_exhausted', fields: { label: 'x' }, streamId: 'wechat:private:Z00', memoryEpoch: 0, expiresAt: f.now + 600000 });
  await f.bridge.pollInitiations(); await f.settle();
  assert.deepEqual([f.driver.sent.length, f.acks.map(ack => ack.outcome)], [sent, ['sent', 'dropped:unsupported', 'dropped:unsupported']]);
});

test('a timed turn (as on QQ): on time she speaks; declined, failed or stopped by the cap, the fixed line goes out once (not observed) as `reminded`; late, she may let it pass', async t => {
  const f = await fixture(t);
  const later = f.now + 600000, timed = (id, extra = {}) => ({ id, kind: 'timed', streamId: 'wechat:private:Z05', memoryEpoch: 0, expiresAt: later, event: '[到点了：MOCK 收衣服]', remind: 'MOCK 收衣服', mustSpeak: true, ...extra });
  f.executor.reply = () => 'MOCK 衣服该收啦';
  f.authority.initiations.push(timed('t1'));
  await f.bridge.pollInitiations(); await f.settle();
  assert.deepEqual(f.requests.at(-1).input, { text: '[到点了：MOCK 收衣服]', initiated: true, timed: true, mustSpeak: true, request: { id: 't1' } });
  assert.deepEqual([f.driver.sent.at(-1).account, f.driver.sent.at(-1).text, f.acks.at(-1)], ['Z05', 'MOCK 衣服该收啦', { id: 't1', outcome: 'sent' }]);
  const observed = f.observations.length;
  for (const [id, reply] of [['t2', () => '<不说>'], ['t3', () => { throw Object.assign(new Error('x'), { code: 'MODEL_UNAVAILABLE' }); }], ['t4', () => { throw Object.assign(new Error('x'), { code: 'BUDGET_EXHAUSTED' }); }]]) {
    f.executor.reply = reply; f.authority.initiations.push(timed(id));
    await f.bridge.pollInitiations(); await f.settle();
    assert.deepEqual([f.driver.sent.at(-1).text, f.acks.at(-1)], ['到点了，你之前让我提醒：MOCK 收衣服', { id, outcome: 'reminded' }], id);
  }
  assert.equal(f.observations.length, observed);
  // Late: she may let it pass.
  const sent = f.driver.sent.length;
  f.executor.reply = () => '<不说>'; f.authority.initiations.push(timed('t5', { mustSpeak: undefined }));
  await f.bridge.pollInitiations(); await f.settle();
  assert.deepEqual([f.driver.sent.length, f.acks.at(-1), f.requests.at(-1).input.timed, f.requests.at(-1).input.mustSpeak], [sent, { id: 't5', outcome: 'declined' }, true, undefined]);
});

test('a timed turn that comes while the person is talking waits for the turn on their words, then goes out once, after it', async t => {
  const f = await fixture(t);
  f.executor.reply = request => request.input.timed ? 'MOCK 后面讲的是灯塔' : 'MOCK 在读呢';
  f.say('Z05', 'MOCK 读到哪了'); await f.poll();
  f.authority.initiations.push({ id: 't9', kind: 'timed', streamId: 'wechat:private:Z05', memoryEpoch: 0, expiresAt: f.now + 600000, event: '[到点了：MOCK 接着读]', remind: 'MOCK 接着读', mustSpeak: true });
  const polled = f.bridge.pollInitiations(); await f.exchange(); await polled; await f.settle(); await f.bridge.pollInitiations(); await f.settle();
  assert.deepEqual([f.driver.sent.map(sent => sent.text), f.requests.map(request => request.input.timed === true), f.acks], [['MOCK 在读呢', 'MOCK 后面讲的是灯塔'], [false, true], [{ id: 't9', outcome: 'sent' }]]);
});

test('a timed turn she may keep to herself (as on QQ): silence and failures send nothing; one that failed before ends with the line that says it could not be done; no receipt, never sent again', async t => {
  const f = await fixture(t), stuck = { remind: 'MOCK 盯票价', stuck: true };
  const go = async (id, reply, extra = {}) => { f.executor.reply = reply; f.authority.initiations.push({ id, kind: 'timed', streamId: 'wechat:private:Z05', memoryEpoch: 0, expiresAt: f.now + 600000, event: '[到点了：MOCK 盯票价]', sourceEventId: 'wechat:7', ...extra }); await f.bridge.pollInitiations(); await f.settle(); };
  const fails = code => () => { throw Object.assign(new Error('x'), { code }); };
  await go('q1', () => '<不说>');
  assert.deepEqual(f.requests.at(-1).input, { text: '[到点了：MOCK 盯票价]', initiated: true, timed: true, request: { id: 'q1', sourceEventId: 'wechat:7' } });
  await go('q2', fails('MODEL_UNAVAILABLE')); await go('q3', fails('BUDGET_EXHAUSTED')); await go('q4', () => '<不说>', stuck);
  assert.deepEqual([f.driver.sent.length, f.acks.map(ack => ack.outcome)], [0, ['declined', 'failed', 'deferred:budget', 'declined']]);
  await go('q5', fails('MODEL_UNAVAILABLE'), stuck); await go('q6', () => '<不说>', { ...stuck, mustSpeak: true });
  assert.deepEqual([f.driver.sent.map(sent => sent.text), f.acks.slice(-2).map(ack => ack.outcome), f.observations.length], [Array(2).fill('你之前交代我的这件事，我这边没能做下去：MOCK 盯票价'), ['reminded', 'reminded'], 0]);
  f.driver.sendResult({ status: 'unknown', reason: 'window_lost' }); await go('q7', () => 'MOCK 降到 780 啦');
  const calls = f.driver.calls.length; await go('q7', () => 'MOCK 降到 780 啦'); await f.bridge.pollInitiations(); await f.settle();
  assert.deepEqual([f.acks.at(-1), f.driver.calls.length], [{ id: 'q7', outcome: 'unknown' }, calls]);
});
