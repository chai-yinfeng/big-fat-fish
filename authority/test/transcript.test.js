// A voice's machine transcript as a source of memory (WeChat private chats): taken only when the observation says it is
// one, and whatever rests on it says so wherever she reads it. Everything here is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Authority, DEFAULT_ENTITY_ID } from '../src/engine.js';
import { AuthorityClient } from '../src/client.js';
import { review } from '../src/policies.js';
import { HEARD } from '../src/context.js';
import { renderMorning, renderReachEvent, renderTimedEvent } from '../src/wake.js';

const STREAM = 'wechat:private:Z01', ACTOR = 'wechat:user:Z01', PERSON = 'person:wechat:Z01';
const NOTE = '（来自语音转写，可能听错）';
const voice = words => `[对方发了一条 5 秒语音（微信自动转写，可能听错）：${words}]`;
const HOUR = 3600000;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-transcript-')), clock = { now: 1_800_000_000_000 };
  const a = new Authority({ file: path.join(root, 'world.sqlite'), clock: () => clock.now, random: () => 0.5 });
  t.after(() => { a.close(); fs.rmSync(root, { recursive: true, force: true }); });
  a.registerCapability({ id: 'wechat', policy: 'conversation.v1' });
  a.bindActor({ capabilityId: 'wechat', externalActorId: ACTOR, personId: PERSON });
  a.bindStream({ capabilityId: 'wechat', streamId: STREAM, personId: PERSON, audience: 'private' });
  let seq = 0;
  const observe = (text, extra = {}) => { clock.now += 1000; return a.observe('wechat', { eventId: `wechat:Z01:${++seq}`, streamId: STREAM, actorId: ACTOR, role: 'user', text, at: clock.now, ...extra }).observationId; };
  const say = text => observe(text, { origin: 'screen-ocr', confidence: 0.99 }), speak = words => observe(voice(words), { origin: 'attachment', transcript: true });
  const propose = (observationId, type, payload) => { a.submit('wechat', { proposalId: `p-${++seq}`, observationId, type, payload }); return a.processPending()[0]; };
  const fact = (observationId, key, value, quote = value) => { assert.equal(propose(observationId, 'fact.report', { key, value, quote }).status, 'accepted'); return a.listMemory({ limit: 100 }).items.find(item => item.key === key && item.status === 'active'); };
  const context = (extra = {}) => a.context('wechat', { streamId: STREAM, query: '', ...extra });
  /** A consolidation batch of everything said so far, answered with `extra`. */
  const batch = extra => {
    a.observe('wechat', { eventId: `wechat:sent:${++seq}`, streamId: STREAM, actorId: 'wechat:model', role: 'assistant', text: 'MOCK 嗯', at: clock.now });
    clock.now += 1000; context({ windowFromAt: clock.now });
    const { task } = a.consolidationNext(DEFAULT_ENTITY_ID), result = a.consolidationCommit(DEFAULT_ENTITY_ID, { taskId: task.taskId, outcome: 'ok', digest: { summary: 'MOCK 摘要' }, facts: [], ...extra(task) });
    a.processPending(); return { task, result };
  };
  const forget = ids => {
    const preview = a.forgetPreview({ entityId: DEFAULT_ENTITY_ID, ids });
    a.setWorldPaused({ paused: true });
    a.forgetApply({ entityId: DEFAULT_ENTITY_ID, ids, expectedMemoryEpoch: preview.memoryEpoch });
    for (const job of a.cleanupPending()) a.cleanupComplete({ id: job.id, memoryEpoch: job.memoryEpoch, report: { sdkPurged: true, localSourcesPurged: true, platform: 'outside-control' } });
    a.setWorldPaused({ paused: false });
  };
  return { a, clock, observe, say, speak, propose, fact, context, batch, forget };
}

test('the field: only true, only with origin attachment, only of the person; the client and Authority refuse anything else', async t => {
  const { a } = fixture(t), base = { eventId: 'e', streamId: STREAM, actorId: ACTOR, role: 'user', text: voice('MOCK'), at: 1 };
  const client = new AuthorityClient({ socketPath: '/nonexistent/a.sock', tokenFile: '/nonexistent/token' });
  for (const bad of [{ transcript: true }, { origin: 'screen-ocr', transcript: true }, { origin: 'attachment', transcript: false }, { origin: 'attachment', transcript: 'yes' }, { origin: 'attachment', transcript: true, role: 'assistant' }]) {
    assert.throws(() => a.observe('wechat', { ...base, ...bad }), { code: 'VALIDATION_ERROR' }, JSON.stringify(bad));
    await assert.rejects(client.observe({ ...base, ...bad }), { code: 'INVALID_REQUEST' });
  }
});

test('review: with the field a transcript is a source and its evidence says so; without it (all an earlier version reads) it is refused as any attachment; every other check stands', () => {
  const observation = { id: 'o1', role: 'user', actorId: ACTOR, streamId: STREAM, at: 1, text: voice('MOCK 我家猫叫煤球'), origin: 'attachment', transcript: true };
  const identity = { confirmed: true, stream: { personId: PERSON, audience: 'private' } }, state = { appraisals: [], now: 1, openIntents: 0 };
  const decide = (given = {}, payload = { key: '猫', value: '煤球', quote: 'MOCK 我家猫叫煤球' }, extra = {}) => review({ policy: 'conversation.v1', proposal: { type: 'fact.report', payload }, observation: { ...observation, ...given }, identity, state, ...extra });
  assert.equal(decide().effects[0].evidence.transcript, true);
  assert.equal('transcript' in review({ policy: 'conversation.v1', proposal: { type: 'fact.report', payload: { key: '猫', value: '煤球', quote: '煤球' } }, observation: { ...observation, origin: undefined, transcript: undefined, text: '煤球' }, identity, state }).effects[0].evidence, false);
  // Rolled back, the code before this field looks at `origin` alone: it stays 'attachment', so the answer is a refusal.
  assert.deepEqual(decide({ transcript: undefined }), { status: 'rejected', reason: 'authored_text_required', effects: [] });
  assert.equal(decide({ text: voice('我的密码换了') }).reason, 'sensitive_source');
  assert.equal(decide({}, { key: 'x', value: '银行卡', quote: 'x' }).reason, 'sensitive_retention_denied');
  assert.equal(decide({}, undefined, { identity: { ...identity, confirmed: false } }).reason, 'unconfirmed_identity');
  assert.equal(decide({}, undefined, { identity: { confirmed: true, stream: { personId: PERSON, audience: 'shared' } } }).reason, 'private_binding_required');
});

test('a fact and an intent from a voice are marked in the profile, association, search, read, recall, her cards and the timed event; the same from typed words are not', t => {
  const { a, clock, say, speak, propose, fact, context } = fixture(t);
  const heard = fact(speak('MOCK 我家猫叫煤球'), '猫的名字', '煤球'), typed = fact(say('MOCK 我住海城'), '住处', '海城');
  const marked = (text, value) => text.split('\n').filter(line => line.includes(value)).map(line => line.includes(HEARD));
  assert.deepEqual([marked(context({ profile: true }).profileText, '煤球'), marked(context({ profile: true }).profileText, '海城')], [[true], [false]]);
  assert.deepEqual(marked(context({ query: '猫的名字' }).text, '煤球'), [true]);
  const search = query => a.memorySearch('wechat', { streamId: STREAM, query });
  assert.deepEqual([search('猫的名字').items.find(item => item.id === heard.id).heard, search('住处').items.find(item => item.id === typed.id).heard], [HEARD, undefined]);
  assert.ok(search('猫的名字').text.includes(HEARD));
  const read = id => a.memoryRead('wechat', { streamId: STREAM, id }).item;
  assert.deepEqual([read(heard.id).heard, read(heard.id).evidence.heard, read(typed.id).heard, read(typed.id).evidence.heard], [HEARD, HEARD, undefined, undefined]);
  const recalled = Object.fromEntries(a.memoryRecall('wechat', { streamId: STREAM, fromAt: 0, toAt: clock.now }).items.map(item => [item.id, item.heard]));
  assert.deepEqual([recalled[heard.id], recalled[typed.id]], [HEARD, undefined]);
  // An intent, in the context and in what the wake-up's cards and events are written from.
  assert.equal(propose(speak('MOCK 记得把书单发我'), 'intent.note', { text: 'MOCK 发书单', quote: '把书单发我' }).status, 'accepted');
  const intents = a.openIntents(DEFAULT_ENTITY_ID, PERSON), stats = { lastAt: null, lastUserAt: null, lastSelfAt: null, reachedAt: null, unanswered: 0, reached7: 0, firstAt: null };
  assert.deepEqual(intents.map(item => item.heard), [true]);
  assert.ok(renderReachEvent({ about: null, intents, stats, now: clock.now }).includes(`"MOCK 发书单"${NOTE}`));
  assert.ok(renderTimedEvent({ text: 'MOCK 叫起床', at: clock.now, now: clock.now, heard: true }).includes(`"MOCK 叫起床"${NOTE}`));
  // What is made of marked facts (a relation, relations.js) is marked too.
  assert.deepEqual([[typed.id, heard.id], [typed.id]].map(sources => a.store.heard({ kind: 'relation', sources })), [true, false]);
});

test('typed words that say the same take the mark away; forgetting them brings it back; forgetting the voice removes what rests on it', t => {
  const { a, say, speak, fact, context, batch, forget } = fixture(t);
  const spoken = speak('MOCK 我家猫叫煤球'), item = fact(spoken, '猫的名字', '煤球'), typed = say('MOCK 煤球今天很乖，对就是我家猫');
  const lines = () => context({ profile: true }).profileText.split('\n').filter(line => line.includes('煤球'));
  const { task } = batch(offered => ({ ops: [{ op: 'confirm', id: 'f1', ref: offered.observations.find(row => row.text.includes('很乖')).ref }] }));
  // Consolidation sees the label in the line, and the mark on the item.
  assert.deepEqual(task.items.facts, [{ id: 'f1', key: '猫的名字', value: '煤球', heard: true }]);
  assert.ok(task.observations.some(row => row.text === voice('MOCK 我家猫叫煤球')));
  assert.deepEqual(lines().map(line => line.includes(HEARD)), [false]);
  forget([typed]);
  assert.deepEqual(lines().map(line => line.includes(HEARD)), [true]);
  forget([spoken]);
  assert.deepEqual([lines(), a.listMemory({ limit: 100 }).items.filter(row => row.id === item.id)], [[], []]);
});

test('a card or a file of theirs is what a timed intent is set, moved or settled for, and nothing else: no fact, no quote, not offered to consolidation; forgotten with it', () => {
  const observation = { id: 'o1', role: 'user', actorId: ACTOR, streamId: STREAM, at: 1, text: '[对方发了一张链接卡片]', origin: 'attachment' };
  const identity = { confirmed: true, actor: { personId: PERSON }, stream: { personId: PERSON, audience: 'private' } };
  const timed = { text: 'MOCK 看完再说', quote: 'MOCK 卡片标题', at: '2027-01-20T20:00+08:00' };
  const decide = (over = {}, payload = timed, rest = {}, type = 'intent.note') => review({ policy: 'conversation.v1', proposal: { type, payload }, observation: { ...observation, ...over }, identity, state: { now: 1, openIntents: 0 }, ...rest });
  assert.deepEqual(decide().effects[0].evidence, { observationId: 'o1', role: 'user', actorId: ACTOR, streamId: STREAM, at: 1, attachment: true });
  for (const [type, payload] of [['fact.report', { key: 'k', value: 'v', quote: 'q' }], ['experience.remember', { summary: 's', quote: 'q' }], ['appraisal.record', { kind: 'boundary', quote: 'q' }], ['self.note', { text: 't', quote: 'q', kind: 'outer' }], ['intent.note', { text: 't', quote: 'q' }], ['intent.note', { text: 't', quote: 'q', due: '2027-01-20' }]])
    assert.equal(decide({}, payload, {}, type).reason, 'authored_text_required', type);
  // Every other check stands: whose it is, where, by whom; and a line the screen read badly is refused as before.
  assert.equal(decide({}, timed, { identity: { ...identity, confirmed: false } }).reason, 'unconfirmed_identity');
  assert.equal(decide({}, timed, { identity: { ...identity, stream: { personId: PERSON, audience: 'shared' } } }).reason, 'private_binding_required');
  assert.equal(decide({ role: 'assistant' }).reason, 'real_user_required');
  assert.equal(decide({ origin: 'screen-ocr', confidence: 0.5 }).reason, 'ocr_confidence_low');
});

test('consolidation: a fact it takes from a voice, an update and a merge resting on one, and a portrait sentence citing one are marked', t => {
  const { a, say, speak, fact, context, batch } = fixture(t);
  fact(say('MOCK 我住海城'), '住处', '海城'); fact(say('MOCK 我养了猫'), '宠物', '一只猫');
  speak('MOCK 我搬到山城了');
  batch(task => {
    const ref = task.observations.find(row => row.text.includes('山城')).ref, id = key => task.items.facts.find(row => row.key === key).id;
    return { ops: [{ op: 'update', id: id('住处'), value: '山城', quote: 'MOCK 我搬到山城了', ref }], facts: [{ key: '近况', value: '刚搬家', quote: 'MOCK 我搬到山城了', ref }],
      portrait: [{ op: 'add', text: 'MOCK 住在山城。', from: [id('住处')] }, { op: 'add', text: 'MOCK 养猫。', from: [id('宠物')] }] };
  });
  assert.deepEqual(a.portraitShown(DEFAULT_ENTITY_ID, PERSON).sentences.map(row => row.text), ['MOCK 住在山城。' + NOTE, 'MOCK 养猫。']);
  assert.ok(context({ profile: true }).profileText.includes('MOCK 住在山城。' + NOTE));
  // The stored sentence is the model's own; the mark is said of it when it is offered again.
  assert.deepEqual(a.portraitForConsolidation(DEFAULT_ENTITY_ID, PERSON).rows, [{ id: 'p1', text: 'MOCK 住在山城。', heard: true }, { id: 'p2', text: 'MOCK 养猫。' }]);
  say('MOCK 再说一句');
  const { task } = batch(offered => ({ ops: [{ op: 'merge', ids: ['住处', '宠物'].map(key => offered.items.facts.find(row => row.key === key).id), value: '山城，一只猫' }] }));
  assert.deepEqual(Object.fromEntries(task.items.facts.map(row => [row.key, row.heard])), { 住处: true, 近况: true, 宠物: undefined });
  assert.equal(a.listMemory({ limit: 100 }).items.find(row => row.status === 'active' && row.value === '山城，一只猫').heard, true);
});

test('her morning: the voice\'s line stands there as observed; memory is not asked by it when something was typed', t => {
  const { a, clock, say, speak } = fixture(t);
  const night = (text, extra) => a.observe('wechat', { eventId: `wechat:Z01:n${clock.now += 1000}`, streamId: STREAM, actorId: ACTOR, role: 'user', text, at: clock.now, ...extra }, true);
  a.initiationSettings({ wake: { sleepAt: '23:00', wakeAt: '07:00' } });
  say('MOCK 晚安');
  while (!a.sleepState('wechat').asleep) clock.now += HOUR;
  night(voice('MOCK 明天去爬山'), { origin: 'attachment', transcript: true }); night('MOCK 六点', { origin: 'screen-ocr', confidence: 0.99 });
  a.sleepWake();
  const { initiation } = a.initiationNext('wechat', {});
  assert.equal(initiation.text, renderMorning({ lines: [voice('MOCK 明天去爬山'), 'MOCK 六点'] }));
  assert.deepEqual([initiation.queryText, initiation.night.shown.map(row => row.typed)], ['MOCK 六点', [false, true]]);
});
