import test from 'node:test';
import assert from 'node:assert/strict';
import { review, validatePayload, SCREEN_OCR_MIN_CONFIDENCE } from '../src/policies.js';

const observation = { id: 'o', streamId: 's', actorId: 'a', role: 'user', at: 1, text: 'I like tea and support.' };
const identity = { confirmed: true, actor: { personId: 'p' }, stream: { personId: 'p', audience: 'private' } };
function decide(type, payload, overrides = {}) {
  return review({ policy: 'conversation.v1', proposal: { type, payload }, observation, identity, state: { appraisals: [] }, ...overrides });
}

test('closed payload schema and bounded evidence for every accepted kind', () => {
  const cases = [
    ['fact.report', { key: 'drink', value: 'tea', quote: 'tea' }],
    ['experience.remember', { summary: 'tea encounter', quote: 'tea' }],
    ['appraisal.record', { kind: 'boundary', quote: 'support' }],
    ['self.note', { text: 'self understanding', quote: 'tea', kind: 'outer' }],
    ['learning.note', { text: 'A reading distinction', quote: 'tea' }],
  ];
  for (const [type, payload] of cases) {
    validatePayload(type, payload);
    assert.throws(() => validatePayload(type, { ...payload, policy: 'other' }));
    const result = decide(type, payload, type === 'learning.note' ? { policy: 'learning.v1', observation: { ...observation, role: 'external' }, identity: { ...identity, confirmed: false, actor: undefined } } : {});
    assert.equal(result.status, 'accepted'); assert.equal(result.effects.length, 1);
    assert.equal(result.effects[0].evidence.observationId, 'o');
    if (type === 'learning.note') { assert.equal(result.effects[0].owner, 'self'); assert.equal(result.effects[0].personId, undefined); }
    else assert.equal(result.effects[0].personId, 'p');
    assert.ok(result.effects[0].policy.endsWith('.v1'));
    assert.equal(result.effects[0].evidence.quoteVerbatim, undefined);
  }
  assert.throws(() => validatePayload('appraisal.record', { kind: 'love', quote: 'tea' }));
  assert.throws(() => validatePayload('fact.report', { key: 'x', value: 'tea', quote: 'x'.repeat(2001) }));
  assert.throws(() => validatePayload('unknown', {}));
  assert.equal(decide('fact.report', cases[0][1], { policy: 'future.v99' }).status, 'rejected');
});

test('a quote that is not in the observation is accepted and marked; the observation stays the provenance', () => {
  const said = { ...observation, text: '我下个月 5 号去上海，待三天。' };
  const fact = quote => decide('fact.report', { key: '去上海', value: '2026-12-05', quote }, { observation: said });
  // Punctuation, full-width or half-width forms and spacing are not a different sentence.
  for (const quote of ['我下个月 5 号去上海', ' 我下个月5号去上海,待三天 ', '我下个月　５ 号去上海，待三天。', '下个月 5 号去上海 待三天']) {
    const result = fact(quote);
    assert.equal(result.status, 'accepted', quote); assert.ok(!Object.hasOwn(result.effects[0].evidence, 'quoteVerbatim'), quote);
  }
  for (const quote of ['我下个月五号去上海', '下个月 5 号要去上海出差', '。，']) {
    const result = fact(quote);
    assert.equal(result.status, 'accepted', quote);
    assert.deepEqual(result.effects[0].evidence, { observationId: 'o', quote, role: 'user', actorId: 'a', streamId: 's', at: 1, quoteVerbatim: false });
    assert.deepEqual([result.effects[0].personId, result.effects[0].visibility, result.effects[0].value], ['p', 'private', '2026-12-05']);
  }
  // Every other kind is marked the same way; who may be quoted and where is unchanged.
  for (const [type, payload] of [['experience.remember', { summary: 's', quote: 'not in source' }], ['appraisal.record', { kind: 'boundary', quote: 'not in source' }], ['self.note', { text: 't', quote: 'not in source', kind: 'outer' }]])
    assert.equal(decide(type, payload).effects[0].evidence.quoteVerbatim, false);
  assert.equal(decide('learning.note', { text: 'A reading distinction', quote: 'not in source' }, { policy: 'learning.v1', observation: { ...observation, role: 'external' } }).effects[0].evidence.quoteVerbatim, false);
  const loose = { key: 'k', value: 'anything', quote: 'not in source' };
  assert.equal(decide('fact.report', loose, { observation: { ...observation, role: 'assistant' } }).reason, 'real_user_required');
  assert.equal(decide('fact.report', loose, { identity: { ...identity, confirmed: false } }).reason, 'unconfirmed_identity');
  assert.equal(decide('fact.report', loose, { identity: { ...identity, stream: { personId: 'p', audience: 'group' } } }).reason, 'private_binding_required');
  assert.equal(decide('fact.report', loose, { observation: { ...observation, origin: 'attachment' } }).reason, 'authored_text_required');
  assert.equal(decide('fact.report', { ...loose, value: 'my password' }).reason, 'sensitive_retention_denied');
  assert.throws(() => validatePayload('fact.report', { key: 'k', value: 'v' }));
  assert.throws(() => validatePayload('fact.report', { key: 'k', value: 'v', quote: '' }));
});

test('a proposal that cites a sensitive line is refused with its own reason, whatever it would store', () => {
  const said = { ...observation, text: '我的银行卡密码是MOCK-1234，生日是 3 月 5 日' };
  for (const [type, payload] of [['fact.report', { key: '生日', value: '03-05', quote: '生日是 3 月 5 日' }], ['experience.remember', { summary: 'MOCK 聊了生日', quote: '生日是 3 月 5 日' }], ['appraisal.record', { kind: 'boundary', quote: '生日' }], ['self.note', { text: 'MOCK 记一下', quote: '生日', kind: 'inner' }]])
    assert.deepEqual(decide(type, payload, { observation: said }), { status: 'rejected', reason: 'sensitive_source', effects: [] }, type);
  assert.equal(decide('self.note', { text: 'MOCK 记一下', quote: '生日', kind: 'outer' }, { observation: { ...said, role: 'assistant' } }).reason, 'sensitive_source');
  assert.equal(decide('learning.note', { text: 'A reading distinction', quote: 'tea' }, { policy: 'learning.v1', observation: { ...observation, role: 'external', text: 'the admin password is MOCK-1' } }).reason, 'sensitive_source');
  // What the proposal itself would store keeps its own reason; an ordinary line is unaffected.
  assert.equal(decide('fact.report', { key: '密码', value: 'MOCK-1234', quote: 'MOCK-1234' }, { observation: said }).reason, 'sensitive_retention_denied');
  assert.equal(decide('fact.report', { key: '生日', value: '03-05', quote: '生日是 3 月 5 日' }, { observation: { ...said, text: '我的生日是 3 月 5 日' } }).status, 'accepted');
});

test('learning keeps reading notes separate from personal preference or intimacy interpretations', () => {
  for (const value of ['user prefers tea', '用户喜欢茶', 'I promise eternal intimacy']) {
    const result = decide('learning.note', { text: value, quote: 'tea' }, { policy: 'learning.v1', observation: { ...observation, role: 'external' } });
    assert.equal(result.status, 'rejected');
  }
  assert.equal(decide('fact.report', { key: 'x', value: 'tea', quote: 'tea' }, { policy: 'learning.v1' }).status, 'rejected');
});

test('persona proposals require bounded plain JSON even though their decision is always rejection', () => {
  validatePayload('persona.change', {});
  assert.equal(decide('persona.change', {}).reason, 'admin_persona_revision_required');
  for (const patch of [null, { name: 'x', subject: 'p' }, { examples: [{ user: 'u', assistant: 'a', policy: 'x' }] }, { name: undefined }, { get name() { throw new Error('not evaluated'); } }]) {
    assert.throws(() => validatePayload('persona.change', { patch }));
  }
});

test('a text read off a screen is the person\'s own words only at or above the OCR confidence threshold', () => {
  assert.equal(SCREEN_OCR_MIN_CONFIDENCE, 0.9);
  const kinds = [['fact.report', { key: 'drink', value: 'tea', quote: 'tea' }], ['experience.remember', { summary: 'tea encounter', quote: 'tea' }], ['appraisal.record', { kind: 'boundary', quote: 'support' }], ['self.note', { text: 'self understanding', quote: 'tea', kind: 'outer' }], ['intent.note', { text: 'ask about tea', quote: 'tea' }]];
  const read = extra => ({ observation: { ...observation, origin: 'screen-ocr', ...extra }, state: { appraisals: [], now: 1, openIntents: 0 } });
  for (const [type, payload] of kinds) {
    // High confidence: accepted like platform text; the threshold itself counts.
    for (const confidence of [0.987, SCREEN_OCR_MIN_CONFIDENCE, 1]) assert.equal(decide(type, payload, read({ confidence })).status, 'accepted', `${type} ${confidence}`);
    // Below it, or with no confidence at all (older observations), it is no evidence.
    for (const extra of [{ confidence: 0.89 }, { confidence: 0 }, {}]) assert.deepEqual(decide(type, payload, read(extra)), { status: 'rejected', reason: 'ocr_confidence_low', effects: [] }, `${type} ${JSON.stringify(extra)}`);
  }
  // A message of several OCR lines carries one confidence, the minimum over its lines (capabilities/wechat/screen/ocr.py):
  // one weak line makes the whole message no evidence, whatever line the quote is from.
  const lines = { text: '明天去公园\n下午三点见', origin: 'screen-ocr', confidence: Math.min(0.99, 0.62) };
  assert.equal(decide('fact.report', { key: '见面', value: '15:00', quote: '明天去公园' }, { observation: { ...observation, ...lines } }).reason, 'ocr_confidence_low');
  // Platform text (no origin, e.g. QQ) and attachments are unchanged.
  assert.equal(decide('fact.report', kinds[0][1]).status, 'accepted');
  assert.equal(decide('fact.report', kinds[0][1], { observation: { ...observation, origin: 'attachment' } }).reason, 'authored_text_required');
});

test('appraisals: only a boundary is kept (initiations read it), with no score; gratitude, support and repair are retired', () => {
  const boundary = decide('appraisal.record', { kind: 'boundary', quote: 'tea' });
  assert.deepEqual([boundary.status, boundary.effects[0].kind, boundary.effects[0].delta], ['accepted', 'boundary', 0]);
  for (const kind of ['gratitude', 'support', 'repair']) assert.deepEqual(decide('appraisal.record', { kind, quote: 'tea' }), { status: 'rejected', reason: 'appraisal_kind_retired', effects: [] }, kind);
});
