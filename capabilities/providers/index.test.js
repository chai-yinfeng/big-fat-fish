import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DECLARATIONS, CAPABILITIES, ACTIVITIES } from './index.js';
import { CATEGORIES } from '../../model-gateway/spend.mjs';

test('the registry lists every declared capability once, as frozen dependency-free data', () => {
  assert.deepEqual(CAPABILITIES.map(item => item.id), ['chat', 'consolidation', 'vision', 'sticker', 'web', 'web-self', 'speech-tts', 'speech-asr', 'proactive', 'group-chat', 'video', 'video-note', 'video-frame', 'video-self', 'video-self-note', 'video-self-frame', 'file', 'workshop', 'task', 'task-look']);
  // One directory per capability, and none that the index forgot.
  const directories = fs.readdirSync(fileURLToPath(new URL('./', import.meta.url)), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  // The declarations without a meter (content actions that are not counted) have a directory and no ledger row.
  assert.deepEqual(DECLARATIONS.filter(item => !item.meter).map(item => item.id), ['media', 'sticker-library', 'job']);
  assert.deepEqual(DECLARATIONS.filter(item => item.meter), [...CAPABILITIES]);
  assert.deepEqual(directories, DECLARATIONS.map(item => item.id).sort());
  for (const id of directories) assert.doesNotMatch(fs.readFileSync(fileURLToPath(new URL(`./${id}/manifest.js`, import.meta.url)), 'utf8'), /^\s*import\s|require\(/m, `${id}: a declaration imports nothing`);
  assert.ok(Object.isFrozen(CAPABILITIES) && CAPABILITIES.every(item => Object.isFrozen(item) && Object.isFrozen(item.meter) && Object.isFrozen(item.actions)));
  assert.doesNotThrow(() => JSON.stringify(CAPABILITIES));
});

test('every declaration has the same closed shape', () => {
  for (const item of DECLARATIONS) {
    assert.deepEqual(Object.keys(item).filter(key => !['ability', 'alone'].includes(key)).sort(), ['actions', 'config', 'credentials', 'forget', 'id', 'meter', 'operatorConfig', 'outputs', 'runtime', 'title', 'visibility'], item.id);
    assert.match(item.id, /^[a-z][a-z0-9-]{1,31}$/); assert.ok(item.title.length > 0 && item.title.length <= 12);
    assert.ok(item.actions.length && item.actions.every(action => /^[a-z]+$/.test(action.name) && ['sync', 'background'].includes(action.mode) && (action.model === false || typeof action.model === 'object') && Object.keys(action).filter(key => key !== 'job').sort().join() === 'content,mode,model,name' && (action.job === undefined || action.mode === 'background' && /^[a-z]+(-[a-z]+)*$/.test(action.job))), item.id);
    assert.equal(item.visibility, 'private');
    assert.ok(item.outputs.length && item.outputs.every(output => typeof output.type === 'string' && (output.derived === null || typeof output.derived === 'string')), item.id);
    assert.ok(typeof item.runtime.process === 'string' && typeof item.runtime.subprocess === 'boolean', item.id);
    const { meter } = item;
    // Not metered: no ledger row, no credentials of its own.
    if (meter === null) { assert.deepEqual(item.credentials, [], item.id); continue; }
    assert.deepEqual(Object.keys(meter).filter(key => key !== 'legacyCounter' && key !== 'via').sort(), ['kind', 'perPerson', 'source', 'spendCategory', 'unit', 'units'], item.id);
    assert.ok(['paid', 'local'].includes(meter.kind) && ['gateway', 'reported'].includes(meter.source) && Array.isArray(meter.units) && typeof meter.perPerson === 'boolean', item.id);
    // Money: a paid capability names the spend category it is charged to; a local one names none. Nothing has a daily
    // count limit or a tier of its own: only the daily cap stops paid work.
    if (meter.kind === 'paid') assert.ok(CATEGORIES.includes(meter.spendCategory), item.id);
    else assert.equal(meter.spendCategory, null, item.id);
    assert.ok(!('dailyLimit' in meter) && !('stopTier' in meter), item.id);
    // Credentials are locations inside the data root, never values.
    assert.ok(item.credentials.every(entry => Object.keys(entry).sort().join() === 'holder,location,name' && !entry.location.startsWith('/') && !entry.location.includes('..')), item.id);
  }
});

test('metering as it is today: vision and web on the legacy counters, local speech only reported', () => {
  const meter = Object.fromEntries(CAPABILITIES.map(item => [item.id, item.meter]));
  assert.deepEqual([meter.vision.legacyCounter, meter.web.legacyCounter], ['visionCalls', 'webCalls']);
  assert.deepEqual([meter.chat.spendCategory, meter.consolidation.spendCategory], ['conversation', 'maintenance']);
  assert.deepEqual([meter['speech-tts'].source, meter['speech-tts'].units, meter['speech-asr'].source, meter['speech-asr'].units], ['reported', ['chars', 'audioSeconds'], 'reported', ['audioSeconds']]);
  // Reading a file: local and free, counted by the characters found.
  assert.deepEqual([meter.file.kind, meter.file.source, meter.file.units, meter.file.spendCategory], ['local', 'reported', ['chars'], null]);
  assert.deepEqual(CAPABILITIES.filter(item => item.meter.source === 'gateway').map(item => item.id), ['chat', 'consolidation', 'vision', 'sticker', 'web', 'web-self', 'proactive', 'group-chat', 'video-note', 'video-frame', 'video-self-note', 'video-self-frame', 'task', 'task-look']);
  // Her own web searches and page reads: a paid gateway row of their own, reached by web's `purpose: 'self'`, the money in
  // web's category; nothing the model calls by that name.
  assert.deepEqual([meter['web-self'].kind, meter['web-self'].source, meter['web-self'].spendCategory, meter['web-self'].legacyCounter, { ...meter['web-self'].via }], ['paid', 'gateway', 'web', undefined, { capability: 'web', purpose: 'self' }]);
  assert.equal(CAPABILITIES.find(item => item.id === 'web-self').actions.some(action => action.model || action.content), false);
});

test('companion_activity offers exactly the actions declared for it: watching a video, its status, its pages and its stills; handing over a piece of work, going on with one that asked, its status and its result', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(ACTIVITIES)), [{ capability: 'video', title: '看视频', actions: ['watch', 'status', 'page', 'frames'] }, { capability: 'task', title: '交办的活', actions: ['start', 'continue', 'status', 'page'] }]);
  const meter = Object.fromEntries(CAPABILITIES.map(item => [item.id, item.meter]));
  // A new video is counted in a local row; the summary's money is its own paid row.
  assert.deepEqual([meter.video.kind, meter.video.source, meter['video-note'].spendCategory], ['local', 'reported', 'activity']);
  // A still is a paid gateway row of its own, the money in vision's category; nothing the model calls.
  assert.deepEqual([meter['video-frame'].kind, meter['video-frame'].source, meter['video-frame'].spendCategory], ['paid', 'gateway', 'vision']);
  assert.equal(CAPABILITIES.find(item => item.id === 'video-frame').actions.some(action => action.model), false);
  // A task: the agent's requests are its own category, the pictures it looks at vision's money in a row of their own.
  assert.deepEqual([meter.task.kind, meter.task.source, meter.task.spendCategory, meter['task-look'].spendCategory, { ...meter['task-look'].via }], ['paid', 'gateway', 'task', 'vision', { capability: 'vision', purpose: 'task' }]);
  assert.equal(CAPABILITIES.find(item => item.id === 'task-look').actions.some(action => action.model), false);
  // Nothing of a particular site is in the declaration: it only points at the operator's file.
  assert.equal(CAPABILITIES.find(item => item.id === 'video').operatorConfig, 'operator/providers/video.json');
});
