import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadConsole, fakeReact } from './test-harness.mjs';
import { validRuntime, COOKIE_STATES } from './runtime-client.js';
import { operatorRequest, validVideos } from './operator-client.js';

const world = { world: { paused: true, revision: 1 }, persona: { revision: 1, value: {} }, counts: { facts: 0, notes: 0, experiences: 0, pending: 0 }, channels: [], bindings: [], model: { provider: 'deepseek', model: 'deepseek-flash', configured: true, status: 'configured' } };
const speech = { speech: { status: 'ready', configurationRevision: 'r1', numThreads: 8, maxTextChars: 100, models: {} }, voices: { defaultVoice: null, profiles: [], cleanupPending: false }, imageGeneration: { configured: false, status: 'not_configured' } };
const video = (cookie = {}, configured = true) => ({ configured, cookie: { state: 'configured', lastSuccessAt: null, suspectedExpired: false, ...cookie } });

test('the runtime status may carry the video capability\'s state; an older server has none, a malformed one is refused', () => {
  assert.equal(validRuntime(speech), true);
  assert.equal(validRuntime({ ...speech, video: null }), true);
  for (const state of COOKIE_STATES) assert.equal(validRuntime({ ...speech, video: video({ state }) }), true, state);
  assert.equal(validRuntime({ ...speech, video: video({ lastSuccessAt: 1_800_000_000_000, suspectedExpired: true }) }), true);
  const degraded = { speech: { status: 'not_configured' }, voices: null, imageGeneration: { configured: false, status: 'not_configured' } };
  assert.equal(validRuntime({ ...degraded, video: video() }), true, 'the video state does not depend on speech');
  for (const bad of [{ configured: 'yes', cookie: video().cookie }, video({ state: 'other' }), video({ lastSuccessAt: 'yesterday' }), video({ suspectedExpired: 1 }), { configured: true }]) assert.equal(validRuntime({ ...speech, video: bad }), false, JSON.stringify(bad));
});

test('the video card on the runtime page shows configured or not, the cookies\' state, last success and possibly expired, never more', async () => {
  const states = { token: 'operator-test', input: '', data: world, draft: {}, tab: 'runtime', busy: false, error: '', notice: '', modelName: 'deepseek-flash', qq: null, memory: null, forgetPreview: null, runtimeInfo: null, speechDraft: { numThreads: 8, maxTextChars: 100 } }; let calls = 0;
  const { React, rendered } = fakeReact(states);
  const storage = { getItem: () => 'operator-test', setItem() {}, removeItem() {} };
  const loaded = await loadConsole({ window: { location: { protocol: 'http:', hostname: '127.0.0.1', port: '19082', hash: '' }, sessionStorage: storage }, sessionStorage: storage, AbortController, AbortSignal, setTimeout, clearTimeout, fetch: async () => { calls++; return { ok: true, status: 200, json: async () => ({ ok: true, value: world }) }; } });
  const component = loaded.factory(() => React).WorldConsole;
  const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...tree.children.flatMap(nodes)];
  const textOf = node => typeof node === 'boolean' || node == null ? '' : typeof node !== 'object' ? String(node) : node.children.map(textOf).join(' ');
  const card = runtime => {
    states.runtimeInfo = runtime;
    const tree = rendered(() => component({ t: key => key, standalone: true }));
    // The innermost section with the title: the card itself, not a page around it.
    return nodes(tree).filter(node => node.type === 'section' && node.props.className === 'bff-card' && textOf(node).includes('videoPanel.title')).at(-1);
  };
  // Not loaded yet, then an older content service that says nothing about videos.
  assert.match(textOf(card(null)), /speechPanel\.pending/);
  assert.match(textOf(card(speech)), /videoPanel\.unavailable/);
  // No cookie file.
  let text = textOf(card({ ...speech, video: video({ state: 'none' }, false) }));
  assert.match(text, /videoPanel\.notConfigured/); assert.match(text, /videoPanel\.cookieState\.none/); assert.match(text, /videoPanel\.lastSuccess —/);
  assert.doesNotMatch(text, /videoPanel\.suspectedExpired/);
  // Configured, with a last success and then a sign of expiry.
  const at = Date.UTC(2026, 10, 25, 4, 0, 0);
  text = textOf(card({ ...speech, video: video({ lastSuccessAt: at }) }));
  assert.match(text, /videoPanel\.configured/); assert.match(text, /videoPanel\.cookieState\.configured/); assert.ok(text.includes(new Date(at).toLocaleString()));
  assert.doesNotMatch(text, /videoPanel\.suspectedExpired/);
  const suspected = card({ ...speech, video: video({ lastSuccessAt: at, suspectedExpired: true }) });
  assert.ok(nodes(suspected).some(node => node.props?.className === 'bff-badge warn' && textOf(node).includes('videoPanel.suspectedExpired')));
  // Unsafe permissions: said in red; no "possibly expired" beside a file that is not used.
  const unsafe = card({ ...speech, video: video({ state: 'unsafe', suspectedExpired: true }) });
  assert.ok(nodes(unsafe).some(node => node.props?.className === 'bff-badge danger' && textOf(node).includes('videoPanel.cookieState.unsafe')));
  assert.doesNotMatch(textOf(unsafe), /videoPanel\.suspectedExpired/);
  // Nothing to type or press about the cookies: they are the operator's to put on the host. (The only field is the link
  // of the list of videos for her, below, which is not there while that list cannot be read.)
  assert.deepEqual(nodes(unsafe).filter(node => ['input', 'form', 'textarea'].includes(node.type)), []);
  assert.match(text, /videoPanel\.list\.unavailable/);
  assert.equal(calls, 0);
  for (const name of ['en', 'zh']) {
    const panel = JSON.parse(await readFile(new URL(`./locale/${name}.json`, import.meta.url), 'utf8')).videoPanel;
    assert.deepEqual(Object.keys(panel.cookieState), COOKIE_STATES, name);
    for (const key of ['title', 'hint', 'unavailable', 'capability', 'configured', 'notConfigured', 'cookie', 'suspectedExpired', 'lastSuccess', 'cookieHint']) assert.equal(typeof panel[key], 'string', `${name} ${key}`);
  }
});

const AT = Date.UTC(2026, 11, 12, 4, 0, 0);
const item = (id, change = {}) => ({ id: 'own:' + id, source: 'list', url: 'https://video.mock.invalid/v/' + id, title: 'MOCK 视频 ' + id, uploader: 'MOCK-UP', durationMs: 95000, addedAt: AT, status: 'ready', code: null, watchedAt: null, ...change });
const listing = (...items) => ({ configured: true, limits: { items: 200, maxDurationSeconds: 3600 }, items, feed: null });
const feed = (code, change = {}) => ({ code, triedAt: AT, gotAt: AT, total: 20, skipped: 3, ...change });

test('GET /videos is checked, and its routes are read and write as declared', async () => {
  assert.equal(validVideos(listing(item('MOCK1'), item('MOCK2', { status: 'checking', title: '', uploader: '', durationMs: null }), item('MOCK3', { status: 'failed', code: 'unavailable' }))), true);
  assert.equal(validVideos({ ...listing(), limits: { items: 200, maxDurationSeconds: null }, configured: false }), true);
  assert.equal(validVideos({ ...listing(), feed: feed('waiting', { triedAt: null, gotAt: null }) }), true);
  for (const bad of [null, {}, { ...listing(), feed: undefined }, { ...listing(), feed: feed(3) }, { ...listing(), feed: feed('ok', { total: null }) }, { ...listing(), items: null }, listing(item('x', { status: 'other' })), listing(item('x', { code: 3 })), listing(item('x', { watchedAt: 'yesterday' })), listing(item('x', { url: undefined }))]) assert.equal(validVideos(bad), false, JSON.stringify(bad));
  const asked = [], location = { protocol: 'http:', hostname: '127.0.0.1', hash: '' }, fetchImpl = async (url, options) => { asked.push(`${options.method} ${new URL(url).pathname}`); return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }; };
  await operatorRequest({ location, token: 'x', path: '/videos', fetchImpl });
  await operatorRequest({ location, token: 'x', path: '/videos/add', payload: { url: 'MOCK' }, fetchImpl });
  await operatorRequest({ location, token: 'x', path: '/videos/remove', payload: { id: 'MOCK' }, fetchImpl });
  assert.deepEqual(asked, ['GET /videos', 'POST /videos/add', 'POST /videos/remove']);
  await assert.rejects(operatorRequest({ location, token: 'x', path: '/videos', payload: {}, fetchImpl }), /operator_get_required/);
  await assert.rejects(operatorRequest({ location, token: 'x', path: '/videos/add', fetchImpl }), /operator_post_required/);
});

test('the list of videos for her: a pasted link is added, what each entry is like is said in words, one is removed; a refusal is said and keeps what was typed', async () => {
  const states = { token: 'operator-test', input: '', data: { ...world, world: { paused: false, revision: 1 } }, draft: {}, tab: 'runtime', busy: false, error: '', notice: '', modelName: 'deepseek-flash', runtimeInfo: { ...speech, video: video() }, speechDraft: { numThreads: 8, maxTextChars: 100 } };
  const { React, rendered } = fakeReact(states), storage = { getItem: () => 'operator-test', setItem() {}, removeItem() {} }, calls = [];
  let view = listing(item('MOCK5', { status: 'checking', title: '', uploader: '', durationMs: null }), item('MOCK4', { watchedAt: AT }), item('MOCK3', { status: 'failed', code: 'unavailable' }), item('MOCK2', { status: 'failed', code: 'too_long', durationMs: 86400000 }), item('MOCK1')), answer = null;
  const loaded = await loadConsole({ window: { location: { protocol: 'http:', hostname: '127.0.0.1', port: '19082', hash: '' }, sessionStorage: storage }, sessionStorage: storage, AbortController, AbortSignal, setTimeout, clearTimeout, URLSearchParams,
    fetch: async (url, options) => { calls.push([options.method, new URL(url).pathname, options.body && JSON.parse(options.body)]); return { ok: true, status: 200, json: async () => ({ ok: true, value: options.method === 'GET' ? view : answer }) }; } });
  const { WorldConsole: component, flattenDictionary } = loaded.factory(() => React), zh = flattenDictionary(JSON.parse(await readFile(new URL('./locale/zh.json', import.meta.url), 'utf8')));
  const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...tree.children.flatMap(nodes)], textOf = node => typeof node === 'boolean' || node == null ? '' : typeof node !== 'object' ? String(node) : node.children.map(textOf).join('');
  const card = () => nodes(rendered(() => component({ t: key => zh[key] || key, standalone: true }))).filter(node => node.type === 'section' && node.props.className === 'bff-card' && textOf(node).includes(zh['videoPanel.title'])).at(-1);
  const settled = () => new Promise(resolve => setTimeout(resolve, 10));
  // Not read yet (or an older content service): no field to type into.
  assert.ok(textOf(card()).includes(zh['videoPanel.list.unavailable']));
  states.videos = view;
  const rows = () => nodes(nodes(card()).find(node => node.type === 'tbody')).filter(node => node.type === 'tr').map(row => row.children.map(textOf));
  assert.deepEqual(rows().map(row => [row[0], row[1], row[3]]), [
    ['https://video.mock.invalid/v/MOCK5', '—', '正在取标题'],
    ['MOCK 视频 MOCK4 · MOCK-UPhttps://video.mock.invalid/v/MOCK4', '2 分钟', `她看过了 · ${new Date(AT).toLocaleString()}`],
    ['MOCK 视频 MOCK3 · MOCK-UPhttps://video.mock.invalid/v/MOCK3', '2 分钟', '不给她看 视频打不开（可能已删除）'],
    ['MOCK 视频 MOCK2 · MOCK-UPhttps://video.mock.invalid/v/MOCK2', '1440 分钟', '不给她看 超过时长上限'],
    ['MOCK 视频 MOCK1 · MOCK-UPhttps://video.mock.invalid/v/MOCK1', '2 分钟', '她还没看'],
  ]);
  assert.ok(textOf(card()).includes('5 / 200 条 · 最长 60 分钟'));
  // Adding: the link as pasted, then the list again.
  const type = value => nodes(card()).find(node => node.type === 'input').props.onChange({ target: { value } }), submit = () => nodes(card()).find(node => node.type === 'form').props.onSubmit({ preventDefault() {} });
  type(' https://video.mock.invalid/v/MOCK6 '); answer = { added: item('MOCK6', { status: 'checking' }) }; view = listing(answer.added, ...view.items); calls.length = 0;
  submit(); await settled();
  assert.deepEqual(calls, [['POST', '/videos/add', { url: 'https://video.mock.invalid/v/MOCK6' }], ['GET', '/videos', undefined]]);
  assert.deepEqual([states.videoLink, states.notice, states.error, rows().length], ['', zh['videoPanel.list.adding'], '', 6]);
  // Refused: said in words, what was typed stays.
  for (const code of ['unsupported_link', 'duplicate', 'full', 'blocked', 'not_configured']) {
    type('https://elsewhere.invalid/x'); answer = { refused: code }; submit(); await settled();
    assert.deepEqual([states.videoLink, states.error, states.notice], ['https://elsewhere.invalid/x', zh[`videoPanel.list.refused.${code}`], ''], code);
  }
  // Removing the oldest.
  answer = { removed: 'own:MOCK1' }; view = listing(...view.items.slice(0, -1)); calls.length = 0;
  nodes(card()).filter(node => node.type === 'button' && textOf(node).includes(zh['videoPanel.list.remove'])).at(-1).props.onClick(); await settled();
  assert.deepEqual([calls, rows().length], [[['POST', '/videos/remove', { id: 'own:MOCK1' }], ['GET', '/videos', undefined]], 5]);
  // What the accounts she follows posted: nothing while it is not configured, else how the last request ended, in words.
  assert.ok(!textOf(card()).includes(zh['videoPanel.list.feed.title']));
  for (const code of ['ok', 'waiting', 'login_required', 'blocked', 'format', 'failed', 'timeout', 'no_cookies', 'invalid', 'site_unknown', 'not_configured']) {
    states.videos = { ...listing(), feed: feed(code) };
    assert.ok(textOf(card()).includes(zh[`videoPanel.list.feed.state.${code}`]), code);
    assert.equal(textOf(card()).includes('取到 20 · 缺字段跳过 3'), ['ok', 'format'].includes(code), code);
  }
  states.videos = listing();
  assert.ok(textOf(card()).includes(zh['videoPanel.list.empty']));
  const en = flattenDictionary(JSON.parse(await readFile(new URL('./locale/en.json', import.meta.url), 'utf8')));
  assert.deepEqual(Object.keys(en).filter(key => key.startsWith('videoPanel.')).sort(), Object.keys(zh).filter(key => key.startsWith('videoPanel.')).sort());
});
