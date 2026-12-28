import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { renderMorning } from '../../../authority/src/wake.js';
import { fixture, morningHandOut } from './fixture.mjs';
import { eventFromDriver, wechatRequestId, FACTS } from '../source.js';
import { EARLIER_HEAD, NIGHT_KEEP_MS, nightOf, withNight } from '../night.js';
import { MAX_TURN_CHARS } from '../../channels/completion.js';
import { forget } from '../dispatch-forget.js';

// What the person's messages of her night say beyond their observation (night.js), up to her morning turn. Authority's
// side of the hand-out (`night`) is authority/test/sleep.test.js. Everything here is synthetic.
const STREAM = 'wechat:private:Z01';
const ID = n => String(n).repeat(32).slice(0, 32);
const VOICE = { voiceSeconds: 5, transcript: { text: 'MOCK-VOICE 明天去爬山', ocrConfidence: 0.95 } };
const CARD = { card: { type: 'link', title: 'MOCK-CARD 标题', source: 'MOCK 来源', ocrConfidence: 0.95 } };
const QUOTE = { quote: { text: 'Z01：MOCK-QUOTE 几点', ocrConfidence: 0.95 } };
const restricted = () => { throw Object.assign(new Error('CONTENT_SPEND_RESTRICTED'), { code: 'CONTENT_SPEND_RESTRICTED' }); };

async function setup(t, { describe, ...options } = {}) {
  const calls = [];
  let n = 0;
  const content = { call: async input => {
    calls.push([input.action, input.streamId, input.sourceEventId ?? null]);
    if (input.action === 'ingest') return { id: `media:MOCK-${++n}` };
    return describe ? describe(input, n) : { description: `MOCK-PICTURE ${n}`, ref: `media:desc-${n}` };
  } };
  const f = await fixture(t, { content, ...options });
  f.executor.reply = () => 'MOCK 早';
  const file = path.join(f.dir, 'dispatch.night.json');
  const stored = () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const handOut = (id, options) => morningHandOut(f, STREAM, id, options);
  const wakeUp = async (id, options, bridge = f.bridge) => { f.authority.asleep = false; f.authority.initiations.push(handOut(id, options)); await bridge.pollInitiations(); await f.settle(); };
  return Object.assign(f, { calls, file, stored, handOut, wakeUp });
}
/** A night of everything: text, voice, card, a quote with its text, a picture, a fixed voice. */
async function night(f) {
  f.authority.asleep = true;
  const events = [f.say('Z01', 'MOCK 睡了吗'), f.send('Z01', 'voice', VOICE), f.send('Z01', 'card', CARD), f.say('Z01', 'MOCK 六点', QUOTE), f.send('Z01', 'image', { mediaId: ID(1) }), f.send('Z01', 'voice', { voiceSeconds: 3 })];
  await f.exchange(); await f.settle();
  return events;
}
const lineOf = event => eventFromDriver(event).message.line;
const picture = n => new RegExp(`\\[对方发了一张图片\\]\\n\\n\\[以下是附件派生感知[^\\n]*\\n图片 media:MOCK-${n} 的机器描述（来自聊天窗口缩略图截屏）：\\nMOCK-PICTURE ${n}\\n\\[可用素材引用\\]\\n[^\\n]*`);

test('a night of text, voice, card, quote and picture: only the content is kept, no turn is run; her morning turn reads each as by day, in order; then the file is empty', async t => {
  const f = await setup(t);
  const [text, voice, card, quote, image, fixed] = await night(f);
  assert.deepEqual([f.requests.length, f.observations.length, f.records().map(record => record.status)], [0, 0, Array(6).fill('night')]);
  // Fixed lines, typed words and the voice's transcript went to Authority; what is kept is the rest.
  assert.ok(!JSON.stringify(f.authority.kept).match(/MOCK-(CARD|QUOTE|PICTURE)/));
  assert.deepEqual([f.authority.kept[1].text, f.authority.kept[1].transcript], [lineOf(voice), true]);
  assert.deepEqual(Object.keys(f.stored()).sort(), [card, quote, image].map(event => wechatRequestId({ streamId: STREAM, eventId: event.eventId })).sort());
  const raw = fs.readFileSync(f.file, 'utf8');
  assert.ok(!raw.includes('MOCK 睡了吗') && !raw.includes('MOCK 六点') && !raw.includes('MOCK-VOICE'));
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  await f.wakeUp('m1');
  const { input, timeoutMs } = f.requests[0], seen = picture(1).exec(input.text)[0];
  assert.equal(input.text, renderMorning({ lines: [text.text, lineOf(voice), lineOf(card), lineOf(quote), seen, FACTS.voice(3)] }));
  assert.ok(lineOf(quote).startsWith('[引用：对方：MOCK-QUOTE 几点]\n'));
  // The transcript is there once, and does not look memory up beside typed words.
  assert.deepEqual([input.text.split('MOCK-VOICE').length, input.queryText.includes('MOCK-VOICE')], [2, false]);
  assert.deepEqual([input.morning, input.evidence.length, input.mediaRefs.map(ref => ref.kind), timeoutMs, Object.hasOwn(input, 'night')], [true, 6, ['image', 'description'], 420000, false]);
  // The two typed messages of the night, by where Authority says they stand.
  assert.equal(input.typedChars, 'MOCK睡了吗MOCK六点'.length);
  assert.deepEqual([f.requests.length, f.stored(), f.acks], [1, {}, [{ id: 'm1', outcome: 'sent' }]]);
  assert.ok(!f.logs.some(line => /MOCK/.test(line)), f.logs.join('\n'));
});

test('riding on the person\'s turn: the same content, before their new messages; then the file is empty, also when she says nothing', async t => {
  const f = await setup(t);
  const [text, voice, card, quote, , fixed] = await night(f);
  f.authority.asleep = false;
  const carry = [f.handOut('c1', { carried: true })];
  f.authority.initiationCarry = async () => ({ initiation: carry.shift() ?? null });
  f.executor.reply = () => '<不说>';
  f.say('Z01', 'MOCK 早'); await f.exchange();
  const { input } = f.requests[0], seen = picture(1).exec(input.text)[0];
  const block = renderMorning({ lines: [text.text, lineOf(voice), lineOf(card), lineOf(quote), seen, lineOf(fixed)], carried: true });
  assert.ok(input.text.startsWith(block + '\nMOCK 早\n'), input.text);
  assert.deepEqual([input.queryText, input.morning, input.evidence.length, input.mediaRefs.length], ['MOCK 早', true, 7, 2]);
  assert.equal(input.typedChars, 'MOCK睡了吗MOCK六点MOCK早'.length);
  assert.deepEqual([f.requests.length, f.stored(), f.acks], [1, {}, [{ id: 'c1', outcome: 'carried' }]]);
});

test('a restart in the night: the content is still there and no turn is run for it; the morning has it', async t => {
  const f = await setup(t);
  const [, voice] = await night(f);
  const again = f.make(); await again.refreshState();
  f.authority.asleep = false;
  await f.poll(again); await again.recover(); await f.advance(60000);
  assert.deepEqual([f.requests.length, f.driver.sent.length, Object.keys(f.stored()).length], [0, 0, 3]);
  await f.wakeUp('m1', {}, again);
  assert.ok(f.requests[0].input.text.includes(lineOf(voice)) && picture(1).test(f.requests[0].input.text));
  assert.deepEqual([f.requests.length, f.stored()], [1, {}]);
});

test('forgetting one message of the night, online and offline: its content goes, the others stay', async t => {
  const f = await setup(t);
  const [, voice, card, quote, image] = await night(f);
  const source = event => ({ streamId: STREAM, eventId: event.eventId });
  f.bridge.forgetDispatch({ sourceEvents: [source(image)] });
  assert.ok(!fs.readFileSync(f.file, 'utf8').includes('MOCK-PICTURE'));
  assert.equal(Object.keys(f.stored()).length, 2);
  // Offline, over the files of a stopped bridge.
  const base = path.join(f.dir, 'base'), inside = (root, file) => file;
  fs.mkdirSync(path.join(base, 'wechat-data'), { recursive: true });
  for (const name of ['dispatch.json', 'dispatch.night.json']) fs.copyFileSync(path.join(f.dir, name), path.join(base, 'wechat-data', name));
  const copy = () => fs.readFileSync(path.join(base, 'wechat-data/dispatch.night.json'), 'utf8');
  forget({ sourceEvents: [source(card)] }, { base, inside, dryRun: true });
  assert.ok(copy().includes('MOCK-CARD'));
  forget({ sourceEvents: [source(card)] }, { base, inside });
  assert.ok(!copy().includes('MOCK-CARD') && copy().includes('MOCK-QUOTE'));
  // The morning: the forgotten voice is not among Authority's messages, and nothing of it is shown.
  f.authority.kept = f.authority.kept.filter(row => row.eventId !== voice.eventId);
  await f.wakeUp('m1');
  assert.ok(!f.requests[0].input.text.includes('MOCK-VOICE') && f.requests[0].input.text.includes(lineOf(quote)));
});

test('a picture forgotten while it is looked at is not kept', async t => {
  let answer;
  const f = await setup(t, { describe: () => new Promise(resolve => { answer = resolve; }) });
  f.authority.asleep = true;
  const event = f.send('Z01', 'image', { mediaId: ID(1) });
  await f.exchange(); while (!answer) await f.settle();
  f.bridge.forgetDispatch({ sourceEvents: [{ streamId: STREAM, eventId: event.eventId }] });
  answer({ description: 'MOCK-PICTURE late', ref: 'media:late' }); await f.settle();
  assert.deepEqual(f.stored(), {});
});

test('pictures do not hold up what comes after them; one that cannot be looked at keeps its fixed line; the cap says she did not see it', async t => {
  let release;
  const f = await setup(t, { describe: (input, n) => n === 1 ? new Promise(resolve => { release = resolve; }) : n === 2 ? restricted() : (() => { throw Object.assign(new Error('CONTENT_BROKEN'), { code: 'CONTENT_BROKEN' }); })() });
  f.authority.asleep = true;
  for (const n of [1, 2, 3, 4]) { f.send('Z01', 'image', { mediaId: ID(n) }); if (n === 4) f.driver.media.delete(ID(4)); }
  const card = f.send('Z01', 'card', CARD);
  await f.exchange(); while (!release) await f.settle();
  // The first picture is still being looked at: every later message is taken and the card is kept.
  assert.deepEqual([f.authority.kept.length, Object.keys(f.stored()).length, f.bridge.turns.busy()], [5, 1, false]);
  // She is woken now: her turn waits for the looks under way.
  f.authority.asleep = false; f.authority.initiations.push(f.handOut('m1'));
  const turn = f.bridge.pollInitiations(); await f.settle();
  assert.equal(f.requests.length, 0);
  release({ description: 'MOCK-PICTURE 1', ref: 'media:desc-1' }); await turn; await f.settle();
  const { text } = f.requests[0].input;
  assert.match(text, picture(1));
  assert.match(text, /图片 media:MOCK-2：这次没能看图，你没有看到它的内容。不要编造它的内容。/);
  assert.ok(text.endsWith(`\n${FACTS.imageShown}\n${FACTS.imageShown}\n${lineOf(card)}`), text);
  assert.deepEqual([f.stored(), f.logs.filter(line => line.startsWith('wechat picture'))], [{}, ['wechat picture: no longer held by the driver', 'wechat picture: not looked at - CONTENT_BROKEN']]);
});

test('voices only: memory is looked up by what they say; nothing readable: no queryText', async t => {
  const f = await setup(t);
  f.authority.asleep = true;
  f.send('Z01', 'voice', VOICE); f.send('Z01', 'card', CARD); await f.exchange();
  await f.wakeUp('m1');
  assert.equal(f.requests[0].input.queryText, 'MOCK-VOICE 明天去爬山\nMOCK-CARD 标题');
  f.authority.asleep = true; f.authority.kept = [];
  f.send('Z01', 'voice', { voiceSeconds: 3 }); await f.exchange();
  await f.wakeUp('m2');
  assert.equal('queryText' in f.requests[1].input, false);
});

test('the earlier messages Authority only sums up: their content stands before the first shown one; too much together: the newest is kept, and the ceiling record counts the rest', async t => {
  const f = await setup(t, { describe: (input, n) => ({ description: `MOCK-LONG-${n} ` + '长'.repeat(3900), ref: `media:desc-${n}` }) });
  f.authority.ceilings = []; f.authority.ceilingHit = async value => { f.authority.ceilings.push(value.name); };
  f.authority.asleep = true;
  for (let n = 1; n <= 8; n++) { f.send('Z01', 'image', { mediaId: ID(n) }); await f.exchange(); await f.settle(); }
  const said = f.say('Z01', 'MOCK 晚安'); await f.exchange();
  await f.wakeUp('m1', { shown: 3 });
  const { text, evidence } = f.requests[0].input;
  assert.ok(text.length <= MAX_TURN_CHARS);
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map(n => text.includes(`MOCK-LONG-${n} `)), [false, false, false, true, true, true, true, true]);
  assert.ok(text.slice(text.indexOf(EARLIER_HEAD)).startsWith(EARLIER_HEAD + '\n' + FACTS.imageShown) && text.endsWith('\n' + said.text));
  assert.deepEqual([evidence.length, f.authority.ceilings, f.stored()], [3, ['wechat.night_content'], {}]);
  assert.ok(f.logs.includes(`ceiling reached: wechat.night_content left=3 max=${MAX_TURN_CHARS}`));
});

test('texts read with low confidence carry the by-day mark in the morning, with or without a quote; an earlier one that has nothing else adds no line', async t => {
  const f = await setup(t);
  f.authority.asleep = true;
  const low = { ocrConfidence: 0.5 };
  const events = [f.say('Z01', 'MOCK 早先看不清', low), f.say('Z01', 'MOCK 看不清', low), f.say('Z01', 'MOCK 也看不清', { ...low, ...QUOTE }), f.say('Z01', 'MOCK 清楚')];
  await f.exchange();
  assert.ok(!/看不清|清楚/.test(fs.readFileSync(f.file, 'utf8')));
  assert.equal(Object.keys(f.stored()).length, 3);
  await f.wakeUp('m1', { shown: 3 });
  const { text } = f.requests[0].input;
  assert.equal(text, renderMorning({ lines: events.slice(1).map(lineOf), earlier: 1 }));
  assert.equal(text.split(FACTS.lowConfidence).length, 3);
  assert.ok(!text.includes(EARLIER_HEAD));
  assert.deepEqual(f.stored(), {});
});

test('a morning that does not go out (paused, expired, another epoch, a failed run) empties the file as well; without any morning it goes after NIGHT_KEEP_MS', async t => {
  const f = await setup(t);
  const cases = [
    ['dropped:expired', () => ({ expiresAt: f.now })], ['dropped:epoch', () => ({ memoryEpoch: 7 })],
    ['dropped:paused', () => { f.world.paused = true; return {}; }], ['failed', () => { f.world.paused = false; f.executor.reply = () => { throw new Error('MOCK'); }; return {}; }],
  ];
  for (const [index, [outcome, arrange]] of cases.entries()) {
    f.world.paused = false; f.authority.asleep = true; f.authority.kept = [];
    f.send('Z01', 'card', CARD); await f.exchange();
    assert.equal(Object.keys(f.stored()).length, 1);
    await f.wakeUp('m' + index, arrange());
    assert.deepEqual([f.acks.at(-1).outcome, f.stored()], [outcome, {}]);
  }
  f.authority.asleep = true;
  f.send('Z01', 'card', CARD); await f.exchange();
  f.tick(NIGHT_KEEP_MS - 60000); await f.bridge.pollInitiations();
  assert.equal(Object.keys(f.stored()).length, 1);
  f.tick(60000); await f.bridge.pollInitiations();
  assert.deepEqual(f.stored(), {});
});

test('nightOf refuses places that do not fit the text; withNight leaves a morning without kept content as it is', () => {
  const morning = { text: '头\nMOCK 一\nMOCK 二', queryText: 'MOCK', evidence: [{ ref: 'a', eventId: 'e1', role: 'user' }, { ref: 'b', eventId: 'e2', role: 'user' }] };
  const row = (at, length = 6, typed = true) => ({ at, length, typed }), good = { shown: [row(2), row(9)], earlier: [] };
  const night = nightOf(morning, good);
  assert.deepEqual(withNight(morning, night, () => undefined, 100), { morning, refs: [], left: 0 });
  for (const bad of [undefined, null, {}, { shown: [row(2)], earlier: [] }, { shown: [row(2), row(3)], earlier: [] }, { shown: [row(2), row(90)], earlier: [] }, { shown: [row(2), row(9)] }, { shown: [row(2), row(9)], earlier: [1] }, { shown: [row(2), { at: 9, length: 6 }], earlier: [] }]) assert.equal(nightOf(morning, bad), null);
});
