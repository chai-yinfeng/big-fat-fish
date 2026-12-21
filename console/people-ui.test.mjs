import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole, fakeReact } from './test-harness.mjs';
import { operatorRequest, spendPayload, maskAccount, validSpend, mergeQuery, validMergePreview, portraitQuery, validPortrait, validRelations } from './operator-client.js';

const location = { protocol: 'http:', hostname: '127.0.0.1', hash: '' };
const spend = { day: '2026-11-09', timezone: 'Asia/Shanghai', spentYuan: 1.2345, reservedYuan: 0.01, capYuan: 5, percent: 24.9, tier: 'normal', byTier: { conversation: 1.2, maintenance: 0.0345, vision: 0, web: 0, proactive: 0.002, activity: 0.5, generation: 0 }, calls: 3, unreportedUsage: 0, window: 'peak', pricing: 'file',
  categories: [{ category: 'conversation', capabilities: [{ id: 'chat', title: '聊天' }] }, { category: 'vision', capabilities: [{ id: 'vision', title: '看图' }, { id: 'sticker', title: '表情识别' }] }, { category: 'proactive', capabilities: [{ id: 'proactive', title: '主动开口' }] }, { category: 'activity', capabilities: [{ id: 'video-note', title: '视频摘要' }] }] };
const world = { world: { paused: false, revision: 1 }, persona: { revision: 1, value: {} }, counts: { facts: 0, notes: 0, experiences: 0, pending: 0 }, channels: [], bindings: [], model: { provider: 'deepseek', model: 'deepseek-flash', configured: false, status: 'unconfigured' }, spend };
const people = { people: [{ personId: 'person:owner', label: 'p-aaaaaa', owner: true, actors: [{ capabilityId: 'qq', externalActorId: 'qq:100:user:123456789' }], conversations: 1 }, { personId: 'person:qq:987654321', label: 'p-bbbbbb', owner: false, actors: [{ capabilityId: 'qq', externalActorId: 'qq:100:user:987654321' }], conversations: 1 }], limit: 40, admitted: 1, qq: { friends: 5 } };
const conversations = [{ capabilityId: 'qq', streamId: 'qq:100:private:987654321', personId: 'person:qq:987654321', audience: 'private', messages: 4, lastAt: 1, memoryEpoch: 2, label: 'p-bbbbbb', owner: false }];

test('people/spend operator paths: GETs stay GET, settings must POST a validated cap (the only setting)', async () => {
  const seen = [];
  const fetchImpl = async (url, options) => { seen.push([url, options.method]); return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }; };
  for (const path of ['/people', '/conversations', '/spend']) await operatorRequest({ location, token: 'operator-test', path, fetchImpl });
  await operatorRequest({ location, token: 'operator-test', path: '/spend/settings', payload: spendPayload({ dailyCapYuan: '3' }), fetchImpl });
  assert.deepEqual(seen.map(([url, method]) => `${method} ${url.slice(url.indexOf('3082') + 4)}`), ['GET /people', 'GET /conversations', 'GET /spend', 'POST /spend/settings']);
  await assert.rejects(operatorRequest({ location, token: 'operator-test', path: '/spend/settings', fetchImpl }), /operator_post_required/);
  await assert.rejects(operatorRequest({ location, token: 'operator-test', path: '/people', payload: {}, fetchImpl }), /operator_get_required/);
  // Only the cap is sent, whatever else a draft holds.
  assert.deepEqual(spendPayload({ dailyCapYuan: '0.01', reducedPercent: '1', restrictedPercent: '99', personPercent: '40' }), { dailyCapYuan: 0.01 });
  for (const bad of [{ dailyCapYuan: '0' }, { dailyCapYuan: '1000.5' }, { dailyCapYuan: 'x' }, {}])
    assert.throws(() => spendPayload(bad), error => error.code === 'invalid_spend_settings');
  assert.equal(maskAccount('qq:100:user:987654321'), '98*****21');
  assert.equal(validSpend(spend), true); assert.equal(validSpend({ ...spend, tier: 'exhausted' }), true);
  for (const tier of ['x', 'reduced', 'restricted']) assert.equal(validSpend({ ...spend, tier }), false, tier);
});

function harness(states, responses) {
  const calls = [];
  const { React, rendered } = fakeReact(states);
  const storage = { getItem: () => 'operator-test', setItem() {}, removeItem() {} };
  return loadConsole({ window: { location, sessionStorage: storage }, sessionStorage: storage, AbortController, AbortSignal, setTimeout, clearTimeout, URLSearchParams,
    fetch: async (url, options) => { calls.push({ url, method: options.method, payload: options.body && JSON.parse(options.body) }); return { ok: true, status: 200, json: async () => ({ ok: true, value: responses(url) }) }; } })
    .then(loaded => {
      const component = loaded.factory(() => React).WorldConsole;
      const render = () => rendered(() => component({ t: key => key }));
      const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...tree.children.flatMap(nodes)];
      return { render, nodes, calls };
    });
}

test('overview shows today’s spend and the cap, which it does not change (that is the parameter panel’s)', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'overview' };
  const { render, nodes, calls } = await harness(states, url => url.endsWith('/world') ? world : spend);
  const tree = render();
  const text = JSON.stringify(tree);
  assert.ok(text.includes('spend.title') && text.includes('¥1.23 / ¥5') && text.includes('spend.tier.normal') && text.includes('spend.window.peak'));
  // One line per category the gateway reports, titled by the capabilities charged to it; nothing for a category it
  // does not list (the reserved `generation`). Then the cap, by the parameter's one name, shown only.
  const lines = nodes(tree).filter(n => n.type === 'dt').map(n => n.children.join('')).filter(title => !title.startsWith('spend.tokens.'));
  assert.deepEqual(lines.slice(lines.indexOf('spend.reserved'), lines.indexOf('spend.reserved') + 6), ['spend.reserved', '聊天', '看图 · 表情识别', '主动开口', '视频摘要', 'params.dailyCap.label']);
  assert.ok(text.includes('¥0.5000') && text.includes('¥0.0020') && text.includes('spend.capHint'));
  // Nothing on the card to type into or submit: the only inputs on the overview are the parameter panel's (`param-*`).
  const card = nodes(tree).filter(n => n.type === 'section' && JSON.stringify(n).includes('spend.title')).at(-1);
  assert.ok(!nodes(card).some(n => ['input', 'form', 'button'].includes(n.type)));
  assert.ok(nodes(tree).filter(n => n.type === 'input').every(n => n.props.name.startsWith('param-')));
  assert.deepEqual(calls, []);
  // At the cap the badge says so.
  states.data = { ...world, spend: { ...spend, percent: 100, tier: 'exhausted' } };
  assert.ok(JSON.stringify(render()).includes('spend.tier.exhausted'));
  // Without a gateway the card says so instead of failing the overview.
  states.data = { ...world, spend: null };
  assert.ok(JSON.stringify(render()).includes('spend.unavailable'));
});

test('overview shows today’s token totals and cache hit rate, and omits them for a gateway without totals', async () => {
  const withTokens = { ...world, spend: { ...spend, tokens: { requests: 12, cacheHit: 30000, cacheMiss: 10000, output: 4321, reasoning: 3000 } } };
  const states = { token: 'operator-test', input: '', data: withTokens, draft: {}, tab: 'overview' };
  const { render, nodes } = await harness(states, () => null);
  const cells = tree => Object.fromEntries(nodes(tree).filter(n => n.type === 'div' && n.children[0]?.type === 'dt').map(n => [n.children[0].children[0], n.children[1].children[0]]));
  const shown = cells(render());
  assert.deepEqual(['hitRate', 'cacheHit', 'cacheMiss', 'output', 'reasoning', 'requests'].map(key => shown[`spend.tokens.${key}`]), ['75%', '30,000', '10,000', '4,321', '3,000', '12']);
  assert.ok(JSON.stringify(render()).includes('spend.tokens.hint'));
  states.data = { ...world, spend: { ...spend, tokens: { requests: 0, cacheHit: 0, cacheMiss: 0, output: 0, reasoning: 0 } } };
  assert.equal(cells(render())['spend.tokens.hitRate'], '—', 'no input yet: no rate');
  states.data = world;
  assert.ok(!JSON.stringify(render()).includes('spend.tokens.'), 'an older gateway reports no totals');
});

test('overview shows today\'s cache hit rate by spend category and the overall rate of the days before, numbers only', async () => {
  const one = (cacheHit, cacheMiss) => ({ requests: 1, cacheHit, cacheMiss, output: 1, reasoning: 0 });
  const withDays = { ...world, spend: { ...spend, tokens: one(30000, 10000), tokensBy: { conversation: one(900, 100), proactive: one(0, 0) },
    history: [{ day: '2026-11-10', tokens: one(1, 3), tokensBy: {} }, { day: '2026-11-11', tokens: one(2, 2), tokensBy: { conversation: one(2, 2) } }] } };
  const states = { token: 'operator-test', input: '', data: withDays, draft: {}, tab: 'overview' };
  const { render, nodes } = await harness(states, () => null);
  const cells = tree => Object.fromEntries(nodes(tree).filter(n => n.type === 'div' && n.children[0]?.type === 'dt').map(n => [n.children[0].children[0], n.children[1].children[0]]));
  const shown = cells(render()), text = JSON.stringify(render());
  // Titled like the spend lines (the capabilities charged to the category); no input yet: no rate.
  assert.deepEqual([shown['聊天'], shown['主动开口']], ['90%', '—']);
  // Newest day first.
  assert.deepEqual([shown['2026-11-11'], shown['2026-11-10']], ['50%', '25%']);
  assert.ok(text.indexOf('2026-11-11') < text.indexOf('2026-11-10'));
  assert.ok(text.includes('spend.tokens.byCategory') && text.includes('spend.tokens.days'));
  // A gateway that keeps neither: no such lines.
  states.data = { ...world, spend: { ...spend, tokens: one(1, 1) } };
  assert.ok(!JSON.stringify(render()).includes('spend.tokens.byCategory') && !JSON.stringify(render()).includes('spend.tokens.days'));
});

test('people page lists admitted people and conversations with opaque labels and masked numbers', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'people' };
  states.people = { ...people, conversations };
  const { render } = await harness(states, () => null);
  const text = JSON.stringify(render());
  assert.ok(text.includes('peoplePanel.owner') && text.includes('p-bbbbbb') && text.includes('98*****21'));
  assert.ok(!text.includes('987654321') && !text.includes('123456789'), 'full QQ numbers are not rendered');
  assert.ok(text.includes('peoplePanel.admitted: 1 / 40') && text.includes('peoplePanel.friends: 5'));
});

test('"the same person": an account of another channel is moved to a known person explicitly, and no account or person ID is ever rendered', async () => {
  const twoChannels = { ...people, people: [...people.people, { personId: 'person:mock:MOCK-SECOND-ACCOUNT', label: 'p-cccccc', owner: false, actors: [{ capabilityId: 'mock', externalActorId: 'mock:user:MOCK-SECOND-ACCOUNT' }], conversations: 1 }], admitted: 2 };
  const both = [...conversations, { capabilityId: 'mock', streamId: 'mock:private:MOCK-SECOND-ACCOUNT', personId: 'person:mock:MOCK-SECOND-ACCOUNT', audience: 'private', messages: 1, lastAt: 2, memoryEpoch: 0, label: 'p-cccccc', owner: false }];
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'people' };
  states.people = { ...twoChannels, conversations: both };
  const { render, nodes, calls } = await harness(states, url => url.endsWith('/people') ? twoChannels : url.endsWith('/conversations') ? both : {});
  render();
  const form = () => nodes(render()).find(node => node.type === 'form' && nodes(node).some(child => child.props.value === '2:0'));
  const submit = () => form().props.onSubmit({ preventDefault() {} });
  // The lists: accounts of people other than the owner by label, channel and masked account; nothing raw anywhere.
  const text = JSON.stringify(render());
  assert.ok(text.includes('p-cccccc · mock MO' + '*'.repeat(15) + 'NT') && text.includes('peoplePanel.attach.title'));
  for (const raw of ['987654321', '123456789', 'MOCK-SECOND-ACCOUNT', 'person:qq:', 'person:mock:']) assert.ok(!text.includes(raw), raw);
  // Nothing is sent until an account, another person and the confirmation are all there.
  submit(); states.attachDraft = { account: '2:0', target: 'p-bbbbbb', confirmed: false }; submit();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.filter(call => call.url.endsWith('/people/attach')).length, 0);
  assert.equal(nodes(form()).find(node => node.type === 'button').props.disabled, true);
  // The account's own person is not offered as its target.
  assert.deepEqual(nodes(form()).filter(node => node.type === 'option').map(node => node.props.value).filter(value => value.startsWith('p-')), ['p-aaaaaa', 'p-bbbbbb']);
  states.attachDraft = { account: '2:0', target: 'p-bbbbbb', confirmed: true }; submit();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(calls.filter(call => call.url.endsWith('/people/attach')).map(call => [call.method, call.payload]), [['POST', { capabilityId: 'mock', actorId: 'mock:user:MOCK-SECOND-ACCOUNT', streamId: 'mock:private:MOCK-SECOND-ACCOUNT', personId: 'person:qq:987654321', move: true }]]);
  assert.equal(JSON.stringify(states.attachDraft), JSON.stringify({ account: '', target: '', confirmed: false }));
  await assert.rejects(operatorRequest({ location, token: 'operator-test', path: '/people/attach', fetchImpl: async () => ({}) }), /operator_post_required/);
});

test('channels page: one row per channel the API lists, with what its declaration says it can carry; private conversation IDs are not shown', async () => {
  const channels = [{ id: 'qq', name: 'QQ', status: 'ready', enabled: true, boundStreams: 2, expression: { voice: true, images: true, faces: true, split: true }, friends: true, receipts: 'reliable' },
    { id: 'mock', name: 'MOCK', status: 'available', enabled: true, boundStreams: 1, expression: { voice: false, images: false, faces: false, split: false }, friends: true, receipts: 'unreliable' }, { id: 'older', name: 'older', status: 'whatever', enabled: false, boundStreams: 0 }];
  const bindings = [{ sourceId: 'qq', conversationId: 'qq:100:private:987654321', personId: 'person:owner', audience: 'private' }, { sourceId: 'mock', conversationId: 'mock:private:MOCK-SECOND-ACCOUNT', personId: 'person:owner', audience: 'private' }];
  const states = { token: 'operator-test', input: '', data: { ...world, channels, bindings }, draft: {}, tab: 'channels' };
  const { render } = await harness(states, () => null);
  const text = JSON.stringify(render());
  assert.ok(text.includes('channelFeatures.voice · channelFeatures.images · channelFeatures.faces · channelFeatures.split · channelFeatures.friends · channelFeatures.receipts.reliable'));
  assert.ok(text.includes('"channelFeatures.friends · channelFeatures.receipts.unreliable"'));
  assert.ok(text.includes('qqChannelStatus.ready') && text.includes('"available"') && text.includes('"unknown"'));
  assert.equal(text.split('privateConversation').length - 1, 2);
  for (const raw of ['987654321', 'MOCK-SECOND-ACCOUNT']) assert.ok(!text.includes(raw), raw);
});

test('"merge into…": a preview by labels first, then the confirmed merge; the newest merge can be undone once confirmed; nothing raw is rendered', async () => {
  const three = { ...people, people: [...people.people, { personId: 'person:mock:MOCK-SECOND-ACCOUNT', label: 'p-cccccc', owner: false, actors: [{ capabilityId: 'mock', externalActorId: 'mock:user:MOCK-SECOND-ACCOUNT' }], conversations: 1 }], admitted: 2, merges: [] };
  const counts = { facts: 2, experiences: 0, digests: 1, notes: 0, intents: 1, appraisals: 1 };
  const preview = {
    from: { personId: 'person:mock:MOCK-SECOND-ACCOUNT', label: 'p-cccccc', owner: false, actors: [{ capabilityId: 'mock', externalActorId: 'mock:user:MOCK-SECOND-ACCOUNT' }], conversations: 1, counts, rows: 5, diaries: 0, relationship: 1 },
    into: { personId: 'person:qq:987654321', label: 'p-bbbbbb', owner: false, actors: [{ capabilityId: 'qq', externalActorId: 'qq:100:user:987654321' }], conversations: 1, counts: { ...counts, digests: 0 }, rows: 4, diaries: 0, relationship: 2 },
    conflicts: [{ key: 'MOCK-城市', intoId: 'f-1', intoValue: 'MOCK-北京', fromId: 'f-2', fromValue: 'MOCK-上海' }],
    settings: { reach: { into: true, from: false, merged: false }, openDiary: { into: false, from: true, merged: true } }, inTurn: false,
  };
  assert.equal(validMergePreview(preview), true);
  assert.equal(validMergePreview({ ...preview, inTurn: 'no' }), false);
  assert.equal(mergeQuery({ from: 'p-cccccc', into: 'p-bbbbbb' }), '?from=p-cccccc&into=p-bbbbbb');
  for (const bad of [{ from: 'p-cccccc' }, { from: 'person:qq:1', into: 'p-bbbbbb' }, { from: 'p-bbbbbb', into: 'p-bbbbbb' }]) assert.throws(() => mergeQuery(bad), /invalid_merge_query/);
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'people' };
  states.people = { ...three, conversations };
  const { render, nodes, calls } = await harness(states, url => url.includes('/people/merge/preview') ? preview : url.endsWith('/people') ? three : url.endsWith('/conversations') ? conversations : {});
  const titled = key => nodes(render()).filter(node => node.type === 'section' && nodes(node).some(child => child.type === 'h2' && child.children.includes(key))).at(-1);
  const card = () => titled('peoplePanel.merge.title');
  const form = () => nodes(card()).find(node => node.type === 'form');
  const submit = () => form().props.onSubmit({ preventDefault() {} });
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  const merges = () => calls.filter(call => call.url.endsWith('/people/merge'));
  // The owner is never offered as the one who goes; the one who goes is not offered as the one kept.
  states.mergeDraft = { from: 'p-cccccc', into: '', preview: null, confirmed: false };
  const selects = nodes(form()).filter(node => node.type === 'select');
  assert.deepEqual(nodes(selects[0]).filter(node => node.type === 'option').map(node => node.props.value), ['', 'p-bbbbbb', 'p-cccccc']);
  assert.deepEqual(nodes(selects[1]).filter(node => node.type === 'option').map(node => node.props.value), ['', 'p-aaaaaa', 'p-bbbbbb']);
  // Nothing is merged without a preview; the preview is a GET by labels.
  states.mergeDraft = { from: 'p-cccccc', into: 'p-bbbbbb', preview: null, confirmed: true };
  submit(); await settle();
  assert.equal(merges().length, 0);
  nodes(form()).find(node => node.type === 'button' && node.children.includes('peoplePanel.merge.preview')).props.onClick();
  await settle();
  assert.deepEqual(calls.filter(call => call.url.includes('/people/merge/preview')).map(call => [call.method, call.url.slice(call.url.indexOf('/people'))]), [['GET', '/people/merge/preview?from=p-cccccc&into=p-bbbbbb']]);
  assert.equal(states.mergeDraft.preview.conflicts.length, 1);
  // The preview shows both sides, the conflict marked to check, the settings as they come out; nothing raw.
  const text = JSON.stringify(card());
  assert.ok(text.includes('peoplePanel.merge.conflict') && text.includes('MOCK-城市: MOCK-上海 ↔ MOCK-北京') && text.includes('peoplePanel.merge.kinds.digests') && text.includes('peoplePanel.merge.off') && text.includes('peoplePanel.merge.listed'));
  for (const raw of ['987654321', 'MOCK-SECOND-ACCOUNT', 'person:qq:', 'person:mock:']) assert.ok(!text.includes(raw), raw);
  // Not confirmed: nothing. One of them in a turn: nothing either.
  submit(); await settle();
  assert.equal(merges().length, 0);
  states.mergeDraft = { ...states.mergeDraft, preview: { ...preview, inTurn: true }, confirmed: true };
  assert.ok(JSON.stringify(card()).includes('peoplePanel.merge.refused.in_turn'));
  submit(); await settle();
  assert.equal(merges().length, 0);
  states.mergeDraft = { ...states.mergeDraft, preview, confirmed: true };
  submit(); await settle();
  assert.deepEqual(merges().map(call => [call.method, call.payload]), [['POST', { from: 'p-cccccc', into: 'p-bbbbbb' }]]);
  assert.equal(JSON.stringify(states.mergeDraft), JSON.stringify({ from: '', into: '', preview: null, confirmed: false }));
  // The newest merge, while undoable: shown at the top; undone only once confirmed, by its id.
  states.people = { ...states.people, merges: [{ id: 'merge:1', at: 1, from: 'p-cccccc', into: 'p-bbbbbb', intoOwner: false, counts: {}, conflicts: 1, undoneAt: null, undoable: true }] };
  const undoCard = () => titled('peoplePanel.merge.undoTitle');
  const undoButton = () => nodes(undoCard()).find(node => node.type === 'button');
  assert.ok(JSON.stringify(undoCard()).includes('p-cccccc → p-bbbbbb'));
  assert.equal(undoButton().props.disabled, true);
  states.mergeUndo = true;
  undoButton().props.onClick(); await settle();
  assert.deepEqual(calls.filter(call => call.url.endsWith('/people/merge/undo')).map(call => [call.method, call.payload]), [['POST', { id: 'merge:1' }]]);
  // Made final by a forget (its backups deleted): the card only says so, with no undo button.
  states.people = { ...states.people, merges: [{ ...states.people.merges[0], undoable: false, forgottenAt: 3 }] };
  assert.ok(JSON.stringify(undoCard()).includes('peoplePanel.merge.final'));
  assert.equal(undoButton(), undefined);
  // Undone: no card.
  states.people = { ...states.people, merges: [{ ...states.people.merges[0], undoable: false, undoneAt: 2, forgottenAt: null }] };
  assert.equal(undoCard(), undefined);
  await assert.rejects(operatorRequest({ location, token: 'operator-test', path: '/people/merge', fetchImpl: async () => ({}) }), /operator_post_required/);
  await assert.rejects(operatorRequest({ location, token: 'operator-test', path: '/people/merge/preview', fetchImpl: async () => ({}) }), /operator_query_unsupported/);
});

test('"portrait": read-only, by label; each sentence with what it rests on, one whose material is gone marked not shown; nothing raw is rendered', async () => {
  const view = {
    entityId: 'default', person: 'p-bbbbbb', owner: false, locked: false,
    current: { id: 'portrait-2', at: 2, day: '2026-12-07', text: 'MOCK-在上海工作。MOCK-喜欢爬山。', sentences: [
      { text: 'MOCK-在上海工作。', shown: true, sources: [{ id: 'f-1', kind: 'fact', key: 'MOCK-城市', value: 'MOCK-上海' }, { id: 'd-1', kind: 'digest', summary: 'MOCK-聊了工作', date: '2026-12-06' }] },
      { text: 'MOCK-喜欢爬山。', shown: false, sources: [{ id: 'f-2', kind: 'gone' }] }] },
    versions: [{ id: 'portrait-1', at: 1, day: '2026-12-06', text: 'MOCK-旧的一版。' }],
    state: { lastDay: '2026-12-07', lastAt: 2, last: { day: '2026-12-07', written: 'written', sentences: 2, rejected: { uncited: 1 } } },
  };
  assert.equal(validPortrait(view), true);
  assert.equal(validPortrait({ ...view, current: null, versions: [], state: { lastDay: null, lastAt: null, last: null } }), true);
  for (const bad of [{ ...view, person: 'person:qq:1' }, { ...view, locked: 'no' }, { ...view, current: { ...view.current, sentences: [{ text: 'x', shown: true, sources: [{ id: 'f', kind: 'other' }] }] } }, { ...view, state: { ...view.state, last: 'written' } }])
    assert.equal(validPortrait(bad), false);
  assert.equal(portraitQuery({ person: 'p-bbbbbb' }), '?person=p-bbbbbb');
  for (const bad of [{}, { person: 'person:qq:1' }]) assert.throws(() => portraitQuery(bad), /invalid_portrait_query/);
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'people' };
  states.people = { ...people, conversations, merges: [] };
  const { render, nodes, calls } = await harness(states, url => url.includes('/people/portrait') ? view : {});
  const card = () => nodes(render()).filter(node => node.type === 'section' && nodes(node).some(child => child.type === 'h2' && child.children.includes('peoplePanel.portrait.title'))).at(-1);
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  // Every person can be chosen (the owner by the word, never an account); nothing is read before one is chosen.
  const select = nodes(card()).find(node => node.type === 'select');
  assert.deepEqual(nodes(select).filter(node => node.type === 'option').map(node => node.props.value), ['', 'p-aaaaaa', 'p-bbbbbb']);
  const read = () => nodes(card()).find(node => node.type === 'button' && node.children.includes('peoplePanel.portrait.read'));
  assert.equal(read().props.disabled, true);
  states.portraitDraft = { person: 'p-bbbbbb', view: null };
  read().props.onClick(); await settle();
  assert.deepEqual(calls.map(call => [call.method, call.url.slice(call.url.indexOf('/people'))]), [['GET', '/people/portrait?person=p-bbbbbb']]);
  const text = JSON.stringify(card());
  assert.ok(text.includes('MOCK-在上海工作。') && text.includes('peoplePanel.portrait.fact MOCK-城市: MOCK-上海') && text.includes('peoplePanel.portrait.digest 2026-12-06 MOCK-聊了工作'));
  assert.ok(text.includes('peoplePanel.portrait.hidden') && text.includes('peoplePanel.portrait.gone') && text.includes('MOCK-旧的一版。') && text.includes('peoplePanel.portrait.written.written') && text.includes('uncited 1'));
  for (const raw of ['987654321', '123456789', 'person:qq:', 'person:owner']) assert.ok(!text.includes(raw), raw);
  // Read-only: no form, nothing posted, no input but the person select.
  assert.ok(!nodes(card()).some(node => node.type === 'form' || node.type === 'input'));
  assert.ok(calls.every(call => call.method === 'GET'));
  // Another person chosen: the view read for the first is not shown for them.
  states.portraitDraft = { ...states.portraitDraft, person: 'p-aaaaaa' };
  assert.ok(!JSON.stringify(card()).includes('MOCK-在上海工作。'));
  await assert.rejects(operatorRequest({ location, token: 'operator-test', path: '/people/portrait', fetchImpl: async () => ({}) }), /operator_query_unsupported/);
  await assert.rejects(operatorRequest({ location, token: 'operator-test', path: '/people/portrait', payload: {}, fetchImpl: async () => ({}) }), /operator_get_required/);
});

test('"relations": listed by opaque label with the relation each way and the night, no name; the owner deletes one after a confirmation, nothing can be written', async () => {
  const view = { entityId: 'default', relations: [{ id: 'pair-1', a: 'p-bbbbbb', aOwner: false, b: 'p-aaaaaa', bOwner: true, relation: 'MOCK-妈妈', inverse: 'MOCK-儿子', day: '2026-12-20', at: 2, shown: true }, { id: 'pair-2', a: 'p-bbbbbb', aOwner: false, b: 'p-cccccc', bOwner: false, relation: 'MOCK-表姐', inverse: 'MOCK-表妹', day: '2026-12-19', at: 1, shown: false }],
    state: { lastDay: '2026-12-20', lastAt: 2, last: { day: '2026-12-20', written: 1, same: 0, removed: 0, rejected: { uncited: 1 } }, skipped: 0 } };
  assert.equal(validRelations(view), true);
  assert.equal(validRelations({ relations: [], state: { lastDay: null, lastAt: null, last: null, skipped: 0 } }), true);
  // A portrait sentence may rest on a relation (worded by Authority, no name).
  assert.equal(validPortrait({ person: 'p-bbbbbb', owner: false, locked: false, current: { id: 'v', at: 1, day: null, text: 'x', sentences: [{ text: 'x', shown: true, sources: [{ id: 'r', kind: 'relation', text: '这个人是主人的妈妈' }] }] }, versions: [], state: { lastDay: null, lastAt: null, last: null } }), true);
  for (const bad of [{ ...view, relations: [{ ...view.relations[0], a: 'person:qq:1' }] }, { ...view, relations: [{ ...view.relations[0], shown: 'yes' }] }, { ...view, state: null }, null])
    assert.equal(validRelations(bad), false);
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'people' };
  states.people = { ...people, conversations, merges: [], relations: view };
  const { render, nodes, calls } = await harness(states, url => url.endsWith('/people') ? people : url.endsWith('/conversations') ? conversations : url.endsWith('/people/relations') ? { relations: [], state: view.state } : {});
  const card = () => nodes(render()).filter(node => node.type === 'section' && nodes(node).some(child => child.type === 'h2' && child.children.includes('peoplePanel.relations.title'))).at(-1);
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  const text = JSON.stringify(card());
  assert.ok(text.includes('p-bbbbbb') && text.includes('peoplePanel.owner') && text.includes('MOCK-妈妈 / MOCK-儿子') && text.includes('2026-12-20') && text.includes('peoplePanel.relations.hidden') && text.includes('uncited 1'));
  for (const raw of ['987654321', '123456789', 'person:qq:', 'person:owner']) assert.ok(!text.includes(raw), raw);
  // Nothing to type into: no hand-written relation.
  assert.ok(!nodes(card()).some(node => node.type === 'form' || node.type === 'input' || node.type === 'select'));
  const buttons = () => nodes(card()).filter(node => node.type === 'button');
  // A delete asks first; only the confirmation sends it, then the page is read again.
  buttons().find(node => node.children.includes('peoplePanel.relations.delete')).props.onClick();
  assert.equal(states.relationDelete, 'pair-1');
  assert.equal(calls.length, 0);
  buttons().find(node => node.children.includes('peoplePanel.relations.confirm')).props.onClick(); await settle();
  assert.deepEqual(calls.filter(call => call.method === 'POST').map(call => [call.url.slice(call.url.indexOf('/people')), call.payload]), [['/people/relations/delete', { id: 'pair-1' }]]);
  assert.ok(calls.some(call => call.method === 'GET' && call.url.endsWith('/people/relations')));
  await assert.rejects(operatorRequest({ location, token: 'operator-test', path: '/people/relations/delete', fetchImpl: async () => ({}) }), /operator_post_required/);
  await assert.rejects(operatorRequest({ location, token: 'operator-test', path: '/people/relations', payload: {}, fetchImpl: async () => ({}) }), /operator_get_required/);
  // Unreadable: the card says so.
  states.people = { ...states.people, relations: null };
  assert.ok(JSON.stringify(card()).includes('peoplePanel.relations.unavailable'));
});
