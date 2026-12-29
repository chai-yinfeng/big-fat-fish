import test from 'node:test';
import assert from 'node:assert/strict';
import { review, validatePayload, SCREEN_OCR_MIN_CONFIDENCE, idOrCardNumber, withoutContacts, SECRET } from '../src/policies.js';
import { keptAliases } from '../src/consolidation.js';
import { keptOutside, refusedSelfText, refusedText } from '../src/wake.js';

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

// Public sample numbers only: the ID number of the standard's own example and card networks' published test cards.
const NUMBERS = ['11010519491231002X', '11010519491231002x', '110105 19491231 002X', '4111111111111111', '4111 1111 1111 1111', '4111-1111-1111-1111', '378282246310005', '3782 822463 10005', '４１１１ １１１１ １１１１ １１１１'];
const ORDINARY = ['13800138000', '138 0013 8000', '13800138000 13900139000', '订单 202612281234567', '20261228', '2026-12-28 10-15-30', '99990000', '110105194912310021', '4111 1111 1111 1112',
  'https://mock.invalid/s?mid=4111111111111111&idx=1', 'mock.invalid/a/11010519491231002X', '看这篇https://mock.invalid/s/2247483647000000001，挺好'];
test('one judgement of an ID or card number everywhere: the check digit has to be right, other long numbers and web addresses pass', () => {
  for (const number of NUMBERS) for (const text of [number, `MOCK 号${number}，记一下`, `https://mock.invalid/a，${number}`, JSON.stringify({ text: 'https://mock.invalid/a', quote: number })]) assert.equal(idOrCardNumber(text), true, text);
  for (const text of ORDINARY) assert.equal(idOrCardNumber(text), false, text);
  // What is kept in one person's range, what she writes for herself and a page's title may hold one.
  for (const [text, held] of [...NUMBERS.map(text => [text, true]), ...ORDINARY.map(text => [text, false])]) {
    assert.deepEqual([SECRET.test(text), refusedText(text, 200), keptOutside(text, 200)], [held, null, text], text);
    // What leaves this system in a search is held to its own, stricter rule: no long number at all.
    if (/\d{5}/.test(text)) assert.notEqual(refusedSelfText(text, 200), null, text);
  }
  assert.deepEqual(keptAliases(['猫咪', '13800138000', '<<<甲']), ['猫咪', '13800138000']);
  // The shapes of keys and a password with its value are looked for in an address too.
  for (const text of ['https://mock.invalid/?k=sk-abcdef123456', 'https://mock.invalid/?password=hunter2', '验证码是 1234', '密码：1234']) assert.equal(SECRET.test(text), true, text);
});

test('contact numbers left out of a group digest: phones, landlines, and what follows a word that names one', () => {
  const L = '（号码略）';
  for (const [text, left] of [
    ['小明说打13800138000找他', `小明说打${L}找他`], ['138 0013 8000', L], ['138-0013-8000，139 0013 9000', `${L}，${L}`], ['13800138000 13900139000', `${L} ${L}`], ['1380 0138 000', L],
    ['+86 13800138000', L], ['+86-138-0013-8000', L], ['8613800138000', L], ['８６１３８００１３８０００', L], ['１３８００１３８０００', L],
    ['0571-88889999', L], ['(010)88889999', L], ['（010）8888 9999', L], ['057188889999', L], ['010-88889999-801', L], ['+86 571 88889999', L],
    ['QQ 12345', `QQ ${L}`], ['QQ号是：99990000', `QQ号是：${L}`], ['qq99990000', `qq${L}`], ['ＱＱ：９９９９００００', `ＱＱ：${L}`], ['扣扣为 99990000', `扣扣为 ${L}`], ['q号 99990000', `q号 ${L}`], ['群号：999900001', `群号：${L}`], ['QQ群（99990000）', `QQ群（${L}）`],
    ['手机号码 88889999', `手机号码 ${L}`], ['电话：8888 9999', `电话：${L}`], ['电话 400-123-4567', `电话 ${L}`], ['座机88889999', `座机${L}`], ['联系方式是 999900000011', `联系方式是 ${L}`],
    ['微信号 mock_abc123', `微信号 ${L}`], ['微信号是：Mock-1234，加他', `微信号是：${L}，加他`], ['微信号 99990000', `微信号 ${L}`], ['微信号9999abcd', `微信号${L}`],
  ]) {
    const result = withoutContacts(text);
    assert.equal(result.text, left, text); assert.equal(result.count, left.split(L).length - 1, text); assert.ok(result.text.length <= text.length, text);
    assert.deepEqual(withoutContacts(result.text), { text: result.text, count: 0 });
  }
});
test('nothing else is left out: prices, dates, times, plain numbers, web addresses and member labels, also after a card with QQ in it', () => {
  for (const text of ['手机 12999 元', '手机12999元，便宜', '手机是 12999.50', '手机 5999', '电话打了 30 分钟', '2026-12-28 10:15:30', '20261228', '手机 20261228 买的', '电话 2026-12-28 打过', 'QQ 2026年开的', '2026 年到 2027 年', '群里 12345 条消息', 'QQ 12345条消息',
    '订单 202612281234567', '订单 99990000', '99990000 1234', '群号还没定，一共 99990000', 'QQ音乐 99990000', 'https://mock.invalid/13800138000?qq=99990000', '看 mock.invalid/a/13800138000，挺好', '电话https://mock.invalid/99990000',
    '小明QQ〔m-123456〕说好', '微信号〔m-123456〕13 岁', 'QQ m-123456 说', '微信号 m-3fa2c1 说', '小明手机〔m-138001〕：12345 步']) assert.deepEqual(withoutContacts(text), { text, count: 0 }, text);
  assert.deepEqual(withoutContacts('QQ小明〔m-123456〕的电话是13800138000'), { text: 'QQ小明〔m-123456〕的电话是（号码略）', count: 1 });
  // A real ID or card number is not touched: the check after it still refuses the text.
  for (const number of NUMBERS) for (const text of [`卡号${number}`, `QQ ${number}`, `13900139000，${number}`]) { assert.deepEqual(withoutContacts(text), { text, count: 0 }, text); assert.ok(SECRET.test(text)); }
  // A mobile number with its country code may pass a card's check digit: it is still a phone.
  const passes = Array.from({ length: 10 }, (_, n) => `861380013800${n}`).find(idOrCardNumber);
  assert.deepEqual(withoutContacts(passes), { text: '（号码略）', count: 1 });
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
  assert.equal(decide('fact.report', { ...loose, value: 'MOCK <<<' }).reason, 'unsafe_text');
  assert.throws(() => validatePayload('fact.report', { key: 'k', value: 'v' }));
  assert.throws(() => validatePayload('fact.report', { key: 'k', value: 'v', quote: '' }));
});

test('no word and no number refuses what a person said in their own chat; a note delimiter in what would be stored does; learning keeps the whole lexicon', () => {
  const said = { ...observation, text: '我的银行卡密码是MOCK-1234，生日是 3 月 5 日' };
  for (const [type, payload] of [['fact.report', { key: '生日', value: '03-05', quote: '生日是 3 月 5 日' }], ['experience.remember', { summary: 'MOCK 聊了生日', quote: '生日是 3 月 5 日' }], ['appraisal.record', { kind: 'boundary', quote: '生日' }], ['self.note', { text: 'MOCK 记一下', quote: '生日', kind: 'inner' }]])
    assert.equal(decide(type, payload, { observation: said }).status, 'accepted', type);
  assert.equal(decide('self.note', { text: 'MOCK 记一下', quote: '生日', kind: 'outer' }, { observation: { ...said, role: 'assistant' } }).status, 'accepted');
  assert.equal(decide('learning.note', { text: 'A reading distinction', quote: 'tea' }, { policy: 'learning.v1', observation: { ...observation, role: 'external', text: 'the admin password is MOCK-1' } }).reason, 'sensitive_source');
  assert.equal(decide('learning.note', { text: 'about a password', quote: 'tea' }, { policy: 'learning.v1', observation: { ...observation, role: 'external' } }).reason, 'sensitive_retention_denied');
  const at = '2027-01-20T20:00+08:00', state = { now: 0, openIntents: 0 };
  for (const [type, payload, given] of [['fact.report', { key: '密码', value: 'MOCK-1234', quote: 'MOCK-1234' }], ['intent.note', { text: 'MOCK 陪去复查诊断', quote: '生日' }, { state }], ['intent.note', { text: 'MOCK 还 4111111111111111', quote: '生日', at }, { state }]]) {
    assert.equal(decide(type, payload, { observation: said, ...given }).status, 'accepted', type);
    for (const key of Object.keys(payload).filter(key => key !== 'at')) for (const mark of ['<<<', '＞＞＞', '记忆中枢附注'])
      assert.deepEqual(decide(type, { ...payload, [key]: 'MOCK' + mark }, { observation: said, ...given }), { status: 'rejected', reason: 'unsafe_text', effects: [] }, type + key + mark);
  }
  // In the cited message but in nothing that would be stored, it is only what the person sent.
  assert.equal(decide('fact.report', { key: '生日', value: '03-05', quote: '生日是 3 月 5 日' }, { observation: { ...said, text: '>>> 我的生日是 3 月 5 日' } }).status, 'accepted');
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
