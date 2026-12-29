// Consistency: every hand-written list of capabilities, actions, fields, purposes and spend categories in the
// product, held against the capability declarations and the tables derived from them (./index.js). The executor
// (tools.js), the model gateway, the content service, Authority's /v1/content and the console's spend card read their
// tables already; each other test here names one list that is still written by hand.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DECLARATIONS, CAPABILITIES, ACTIVITIES, ACTIVITY_TOOL, CONTENT_TOOL, MODEL_ACTIONS, ACTIVITY_TOOL_DEFINITION, CONTENT_SCOPE_FIELDS, CONTENT_ACTIONS, CONTENT_FIELDS, GATEWAY_PURPOSES, abilityList, aloneList, SPEND_CATEGORIES, CONFIGS, FORGET_OWNERS } from './index.js';
import { TOOL_RULES } from '../conversation/tool-rules.js';
import { ACTIVITY_TOOL_SCHEMA, CONTENT_TOOL_SCHEMA, RECALL_TOOL_SCHEMA, REMEMBER_TOOL_SCHEMA, SELF_TOOL_SCHEMA, OWN_SELF_TOOL_SCHEMA, SELF_CONTENT_TOOL_SCHEMA, WORKSPACE_TOOL_SCHEMA, WORKSHOP_TOOL_SCHEMA, createCompanionTools, createOwnTools, createSelfTools } from '../conversation/tools.js';
import { CATEGORIES, RESERVED_CATEGORIES } from '../../model-gateway/spend.mjs';
import { CONTENT_SERVICE_ACTIONS, checkContentActions } from '../media/service.js';
import { CHANNELS } from '../channels/index.js';

const source = file => fs.readFileSync(fileURLToPath(new URL(`../../${file}`, import.meta.url)), 'utf8');
const sorted = list => [...list].sort();
const quoted = text => [...text.matchAll(/'([^']+)'/g)].map(match => match[1]);
const keysOf = text => text.split(',').map(part => part.trim().replace(/:.*$/s, '').replace(/'/g, '')).filter(Boolean);
const found = (text, pattern, what) => { const match = pattern.exec(text); assert.ok(match, `${what}: the hand-written list was not found where this test looks for it`); return match[1]; };

test('declarations: the new fields have one closed shape, and `rules` only picks names from the tool layer\'s table', () => {
  for (const item of DECLARATIONS) {
    for (const action of item.actions) {
      const where = `${item.id}.${action.name}`;
      if (action.content !== null) {
        assert.deepEqual(Object.keys(action.content), ['action', 'fields', 'source'], where);
        assert.match(action.content.action, /^[a-zA-Z]+$/, where);
        assert.ok(['required', 'optional', 'none'].includes(action.content.source), where);
        // A source message is the field `sourceEventId`; the scope fields are never an action's own.
        assert.equal(action.content.fields.includes('sourceEventId'), action.content.source !== 'none', where);
        assert.deepEqual(action.content.fields.filter(field => CONTENT_SCOPE_FIELDS.includes(field)), [], where);
      }
      if (action.model === false) continue;
      const activity = action.model.tool === ACTIVITY_TOOL;
      assert.deepEqual(Object.keys(action.model).sort(), activity ? ['description', 'input', 'rules', 'tool'] : ['input', 'rules', 'tool'], where);
      assert.ok([ACTIVITY_TOOL, CONTENT_TOOL].includes(action.model.tool), where);
      // What the model may call is reached through /v1/content; only her own workspace is read by the executor itself.
      assert.equal(action.content === null, where === 'media.mine', where);
      for (const [key, field] of Object.entries(action.model.input)) {
        assert.equal(typeof field.required, 'boolean', `${where} ${key}`);
        // Only a generated tool carries what the model is shown; the frozen tool's schema stays in tools.js.
        assert.deepEqual(Object.keys(field).filter(name => name !== 'max').sort(), activity ? ['description', 'required', 'schema'] : ['required'], `${where} ${key}`);
      }
      assert.ok(action.model.rules.length && action.model.rules.every(rule => Object.hasOwn(TOOL_RULES, rule)), `${where}: rules must be names of capabilities/conversation/tool-rules.js`);
      assert.equal(new Set(action.model.rules).size, action.model.rules.length, where);
      // Every model action is bound to the scope and re-checked; an activity is never open in a turn she started, but work
      // may be handed over in a timed turn, and looked at in the one that tells it.
      assert.ok(['scopeBound', 'worldGuard', 'derivedNotEvidence'].every(rule => action.model.rules.includes(rule)), where);
      if (activity) assert.ok([item.id !== 'task' ? 'notInitiated' : ['start', 'continue'].includes(action.name) ? 'notInitiatedUnlessTimed' : 'notInitiatedUnlessForTimed', 'neutralizeExternalText'].every(rule => action.model.rules.includes(rule)), where);
    }
    if (item.meter?.via) {
      assert.deepEqual(Object.keys(item.meter.via), ['capability', 'purpose'], item.id);
      const route = CAPABILITIES.find(other => other.id === item.meter.via.capability);
      // Borrowing a route keeps the money where the route's is.
      assert.deepEqual([route?.meter.source, route?.meter.spendCategory], ['gateway', item.meter.spendCategory], item.id);
    }
    if (item.config !== null) assert.deepEqual(Object.keys(item.config), ['file', 'module', 'load'], item.id);
    assert.equal(item.config?.file ?? null, item.operatorConfig, `${item.id}: config.file is the operatorConfig file`);
    if (item.forget !== null) assert.deepEqual([Object.keys(item.forget), typeof item.forget.what], [['owner', 'what'], 'string'], item.id);
  }
  // No name in the table that no declaration uses.
  assert.deepEqual(sorted(new Set(MODEL_ACTIONS.flatMap(action => action.rules))), sorted(Object.keys(TOOL_RULES)));
  // Name -> function: each rule is code of the tool layer, run at one of its stages.
  assert.ok(Object.isFrozen(TOOL_RULES) && Object.values(TOOL_RULES).every(rule => typeof rule === 'function' && ['turn', 'request', 'call', 'result'].includes(rule.stage) && typeof rule.text === 'string' && rule.text.length > 0));
  // The seven actions that had no declaration now have one, none of them with a ledger row.
  const unmetered = DECLARATIONS.filter(item => !item.meter).flatMap(item => item.actions.map(action => action.content?.action ?? null));
  assert.deepEqual(unmetered, ['ingest', 'asset', 'attach', null, 'ownFile', 'pending', 'stickerKeep', 'stickerPick', 'jobResult']);
});

test('executor (tools.js): the companion_activity definition is the generated one', () => {
  // service.test.js pins what is sent to the provider (PINNED_ALL_TOOLS_SHA256) from tools.js, so the bytes of the
  // generated definition are held there.
  assert.equal(ACTIVITY_TOOL_SCHEMA, ACTIVITY_TOOL_DEFINITION);
  // The executor checks a declared field as a string or an integer, nothing else.
  for (const action of MODEL_ACTIONS.filter(action => action.tool === ACTIVITY_TOOL)) for (const key of action.keys) assert.ok(['string', 'integer'].includes(action.input[key].schema.type), `${action.capability}.${action.action} ${key}`);
  assert.deepEqual(MODEL_ACTIONS.filter(action => action.tool === ACTIVITY_TOOL).map(action => `${action.capability}.${action.action}`), ACTIVITIES.flatMap(item => item.actions.map(action => `${item.capability}.${action}`)));
  // One field name means one thing across the tool: two actions share one only within a capability and with the same schema.
  const fields = new Map();
  for (const action of MODEL_ACTIONS.filter(action => action.tool === ACTIVITY_TOOL)) for (const key of action.keys) {
    const shape = [action.capability, action.input[key].schema];
    assert.deepEqual(shape, fields.get(key) ?? shape, `${action.capability}.${action.action} ${key}`); fields.set(key, shape);
  }
});

test('executor (tools.js): the frozen companion_content tool offers exactly the declared actions and fields', async () => {
  const declared = MODEL_ACTIONS.filter(action => action.tool === CONTENT_TOOL), properties = CONTENT_TOOL_SCHEMA.parameters.properties;
  assert.deepEqual(sorted(properties.action.enum), sorted(declared.map(action => action.action)));
  assert.deepEqual(sorted(Object.keys(properties).filter(key => key !== 'action')), sorted(new Set(declared.flatMap(action => action.keys))));
  // The dispatch is the declarations': an action that is not a declared one of this tool is refused before anything
  // is asked (a content action's own name, another tool's action, no action at all).
  const asked = [];
  const tool = createCompanionTools({ authority: {}, content: { call: async request => { asked.push(request); return {}; } }, scope: { streamId: 's1', memoryEpoch: 3 }, requestId: 'r1', evidence: [], guard: async () => {} }).find(item => item.name === CONTENT_TOOL);
  const undeclared = [...CONTENT_ACTIONS.map(row => row.action), ...MODEL_ACTIONS.filter(action => action.tool !== CONTENT_TOOL).map(action => action.action), undefined].filter(name => !declared.some(action => action.action === name));
  for (const action of undeclared) await assert.rejects(tool.execute('call', { action, ref: 'ref-1', url: 'https://video.invalid/v/1', query: 'weather' }), { code: 'INVALID_REQUEST' }, String(action));
  assert.equal(asked.length, 0);
});

// The older model tools, written out: the whole list of what they offer. An approval gate, not a ban: an action
// that belongs in one of them by meaning is added there, by changing this list with the owner's approval (the tool
// definition changes, so the prompt cache is lost once).
const FROZEN_TOOLS = Object.freeze({
  // Her own memory, which Authority owns. No capability declaration offers anything through it today. `actions`: the ways
  // recall looks and the operations remember does by id; `types`: the kinds of memory remember keeps.
  recall: Object.freeze({ actions: ['query', 'from', 'to', 'id'], declared: [] }),
  remember: Object.freeze({ actions: ['confirm', 'update', 'fade', 'merge', 'settle'], types: ['fact.report', 'experience.remember', 'appraisal.record', 'self.note', 'intent.note'], declared: [] }),
  // `read` gained the optional field `page` (a long page read in pages) with the owner's approval of 11-24 (主人 11-24 批准);
  // the tool definition changed and the prompt cache is lost once.
  // `readfile` (the text of a file somebody sent, in pages) was added for the owner's request of 12-25 for reading files
  // (主人 12-25 要求补上文件内容); the tool definition changed and the prompt cache is lost once.
  // `mine` (what she made herself in her workspace: the list, or one piece in pages; `attach` takes its ref) was added with the
  // owner's approval of 12-28 (主人 12-28 批准); the tool definition changed and the prompt cache is lost once.
  companion_content: Object.freeze({ actions: ['search', 'read', 'describe', 'transcribe', 'attach', 'readfile', 'mine'], declared: ['vision.describe', 'web.search', 'web.read', 'speech-asr.transcribe', 'file.readfile', 'media.attach', 'media.mine'] }),
});

test('frozen tools: recall, remember and companion_content offer the written-out actions, and no declaration adds one', () => {
  const how = '按语义选工具：同步只读查阅→companion_content；她的记忆→recall、remember；要花时间或有副作用→companion_activity。往前三个工具加动作需要更新冻结名单（consistency.test.js 的 FROZEN_TOOLS；经主人批准，会让提示缓存失效一次）。';
  assert.deepEqual(Object.keys(RECALL_TOOL_SCHEMA.parameters.properties), FROZEN_TOOLS.recall.actions, how);
  assert.deepEqual(REMEMBER_TOOL_SCHEMA.parameters.properties.op.enum, FROZEN_TOOLS.remember.actions, how);
  assert.deepEqual(CONTENT_TOOL_SCHEMA.parameters.properties.action.enum, FROZEN_TOOLS.companion_content.actions, how);
  assert.deepEqual(REMEMBER_TOOL_SCHEMA.parameters.properties.type.enum, FROZEN_TOOLS.remember.types, how);
  assert.deepEqual([RECALL_TOOL_SCHEMA.name, REMEMBER_TOOL_SCHEMA.name, CONTENT_TOOL_SCHEMA.name, CONTENT_TOOL], ['recall', 'remember', 'companion_content', 'companion_content']);
  for (const item of DECLARATIONS) for (const action of item.actions) {
    if (!action.model || !Object.hasOwn(FROZEN_TOOLS, action.model.tool)) continue;
    const frozen = FROZEN_TOOLS[action.model.tool], name = `${item.id}.${action.name}`;
    assert.ok(frozen.declared.includes(name) && frozen.actions.includes(action.name), `${name} 声明了 model.tool: '${action.model.tool}'，但它不在冻结名单里。${how}`);
  }
  // And none has gone missing: the list is exactly what is declared.
  for (const [tool, frozen] of Object.entries(FROZEN_TOOLS)) assert.deepEqual(DECLARATIONS.flatMap(item => item.actions.filter(action => action.model && action.model.tool === tool).map(action => `${item.id}.${action.name}`)), frozen.declared, how);
});

test('the list of what she can do in a private chat: every line has something behind it, and everything the model can call there is under a line', () => {
  const listed = DECLARATIONS.filter(item => item.ability), tools = [RECALL_TOOL_SCHEMA.name, REMEMBER_TOOL_SCHEMA.name];
  const has = (channel, field) => field.split('.').reduce((value, key) => value?.[key], channel);
  for (const { id, ability, actions } of listed) {
    assert.deepEqual(Object.keys(ability).filter(key => !['does', 'needs', 'where', 'tools'].includes(key)), [], id);
    assert.ok(ability.does.length > 0 && !/\n|<<<|>>>|应该|记得|必须|一定要/.test(JSON.stringify(ability)), id);
    for (const field of [ability.needs, ability.where?.field].filter(Boolean)) for (const channel of CHANNELS) assert.equal(typeof has(channel, field), 'boolean', `${id}: ${field} on ${channel.id}`);
    if (ability.where) assert.deepEqual(Object.keys(ability.where), ['field', 'yes', 'no'], id);
    // Behind a line: an action of this capability the model can call, an older tool of the chat, or what a reply itself
    // can carry there (the bridge calls the declared action: her voice, a sticker).
    const carried = ability.needs?.startsWith('expression.') && actions.some(action => action.content);
    assert.ok(actions.some(action => action.model) || ability.tools?.length || carried, `${id}: nothing can be called for this line`);
    for (const tool of ability.tools ?? []) assert.ok(tools.includes(tool), `${id}: ${tool}`);
  }
  // The other way round, so a capability added later cannot be left off the list.
  for (const { capability, action } of MODEL_ACTIONS) assert.ok(listed.some(item => item.id === capability), `${capability}.${action}: the model can call it, and its declaration has no \`ability\``);
  for (const tool of tools) assert.ok(listed.some(item => item.ability.tools?.includes(tool)), tool);
  // Her own time's, and the workshop, are nothing of a chat.
  for (const id of ['workshop', 'web-self', 'video-self', 'chat', 'group-chat']) assert.ok(!listed.some(item => item.id === id), id);
});

test('the list by channel: what a channel cannot do is not offered or said otherwise, by its declaration; the same bytes each time and short', () => {
  const of = Object.fromEntries(CHANNELS.map(channel => [channel.id, abilityList(channel)]));
  for (const channel of CHANNELS) { assert.equal(abilityList(channel), of[channel.id]); assert.ok(of[channel.id].length <= 450 && of[channel.id].startsWith('你会做的事：\n- '), channel.id); assert.doesNotMatch(of[channel.id], /工坊/); }
  const say = { voice: /以语音发出/, heard: /对方发来语音时，能听/, files: /对方发来文件（.*）时，能读/, stickers: /表情包/, send: /或者发文件/, none: /念一段或讲讲，这里发不了文件/ };
  const said = id => Object.keys(say).filter(key => say[key].test(of[id]));
  assert.deepEqual([said('qq'), said('wechat'), said('mock')], [['voice', 'heard', 'stickers', 'none'], ['files', 'send'], ['none']]);
  // It follows the declaration, not the channel's name.
  const changed = structuredClone(CHANNELS.find(channel => channel.id === 'qq')); changed.expression.files = true; changed.expression.voice = false;
  assert.match(abilityList(changed), say.send); assert.doesNotMatch(abilityList(changed), say.voice);
  assert.equal(abilityList(null), '');
});

test('the lists of her time alone, own time and people time: each line names a tool of that time, every field and action of its tools is under a line, and nothing of the other time is in it', () => {
  const values = schema => [...Object.keys(schema.parameters.properties).filter(key => key !== 'action'), ...(schema.parameters.properties.action?.enum ?? [])];
  const kinds = {
    own: { tools: [OWN_SELF_TOOL_SCHEMA, SELF_CONTENT_TOOL_SCHEMA, WORKSHOP_TOOL_SCHEMA, RECALL_TOOL_SCHEMA], needed: ['mood', 'note', 'timer', 'search', 'read', 'videos', 'watch', 'make'] },
    people: { tools: [SELF_TOOL_SCHEMA, SELF_CONTENT_TOOL_SCHEMA, RECALL_TOOL_SCHEMA], needed: ['mood', 'note', 'reach', 'timer', 'search', 'read', 'videos', 'watch'] },
  };
  for (const [time, { tools, needed }] of Object.entries(kinds)) {
    const entries = DECLARATIONS.flatMap(item => item.alone ?? []).filter(entry => !entry.time || entry.time === time), text = aloneList(time, { workshop: true });
    for (const entry of entries) {
      assert.deepEqual(Object.keys(entry).filter(key => !['does', 'tool', 'fields', 'time', 'needs'].includes(key)), []);
      assert.ok(!/\n|<<<|>>>|应该|记得|必须|一定要/.test(entry.does) && text.includes(entry.does));
      const tool = tools.find(schema => schema.name === entry.tool); assert.ok(tool, `${time}: ${entry.tool}`);
      for (const field of entry.fields ?? []) assert.ok(values(tool).includes(field), `${time}: ${entry.tool} ${field}`);
    }
    assert.deepEqual(sorted(new Set(entries.map(entry => entry.tool))), sorted(tools.map(schema => schema.name)), time);
    assert.deepEqual(sorted(entries.flatMap(entry => entry.fields ?? [])), sorted(needed), time);
    assert.ok(text.length <= 450 && text === aloneList(time, { workshop: true }), time);
  }
  // Her own time names nobody; the other has no workspace. The workshop is there only when one is.
  assert.doesNotMatch(aloneList('own', { workshop: true }), /小卡|reach/); assert.doesNotMatch(aloneList('people', { workshop: true }), /工坊|companion_workspace/);
  assert.match(aloneList('own', { workshop: true }), /工坊/); assert.doesNotMatch(aloneList('own'), /工坊|make/);
});

// The tools of her private wake-ups, written out: companion_self (what she writes down), and companion_content as it is
// there (its own definition: the four things she may look up or watch by herself). They are offered in her own conversation
// only: they leave the tools of a conversation with a person and their pinned hashes alone, no capability declaration offers
// anything through them, and the frozen list above does not apply to them. Changing what they take is changing this list.
const SELF_TOOL = Object.freeze({ name: 'companion_self', fields: { mood: 120, note: 400 }, reach: { people: 1, fields: ['label', 'reason', 'about'], required: ['label', 'reason'], reason: 80 }, activity: { actions: ['search', 'read', 'videos', 'watch'], fields: ['action', 'query', 'url', 'pick', 'about'], query: 64, url: 2048, pick: 8 }, timer: { fields: ['ref', 'text', 'at', 'repeat', 'night', 'cancel'], ref: 4, text: 200, at: 40, repeats: ['once', 'daily', 'weekly'], nights: ['stay', 'rise'] } });

test('companion_self: the private wake-up\'s own tool, apart from the tools of a conversation and from every declaration', () => {
  const { name, parameters } = SELF_TOOL_SCHEMA;
  assert.equal(name, SELF_TOOL.name);
  assert.deepEqual([parameters.additionalProperties, parameters.required, Object.keys(parameters.properties)], [false, undefined, ['mood', 'note', 'reach', 'timer']]);
  // In her own time there is nobody to name: the same tool without `reach`.
  assert.deepEqual([OWN_SELF_TOOL_SCHEMA.name, Object.keys(OWN_SELF_TOOL_SCHEMA.parameters.properties)], [name, ['mood', 'note', 'timer']]);
  assert.deepEqual([parameters.properties.mood.maxLength, parameters.properties.note.maxLength], [SELF_TOOL.fields.mood, SELF_TOOL.fields.note]);
  // One person at most, named by the opaque label of a card, with a reason and, if she likes, the short ref of what she
  // wants to pick up (`about`), and nothing else.
  const { reach } = parameters.properties;
  assert.deepEqual([reach.type, reach.maxItems, reach.items.additionalProperties, reach.items.required, Object.keys(reach.items.properties), reach.items.properties.reason.maxLength], ['array', SELF_TOOL.reach.people, false, SELF_TOOL.reach.required, SELF_TOOL.reach.fields, SELF_TOOL.reach.reason]);
  // What she does on her own: a web search or one read, the videos she may choose from or one number of them, and nothing
  // else; a read takes a link and no page, source or scope, a video no link at all.
  const activity = SELF_CONTENT_TOOL_SCHEMA.parameters;
  assert.deepEqual([activity.type, activity.additionalProperties, activity.required, Object.keys(activity.properties), activity.properties.action.enum, activity.properties.query.maxLength, activity.properties.url.maxLength, activity.properties.pick.maxLength],
    ['object', false, ['action'], SELF_TOOL.activity.fields, SELF_TOOL.activity.actions, SELF_TOOL.activity.query, SELF_TOOL.activity.url, SELF_TOOL.activity.pick]);
  // Something for herself at a time: a short ref of her briefing, her words, a Beijing time and how it repeats; nobody in it.
  const { timer } = parameters.properties, tp = timer.properties;
  assert.deepEqual([timer.type, timer.additionalProperties, timer.required, Object.keys(tp), tp.ref.maxLength, tp.text.maxLength, tp.at.maxLength, tp.repeat.enum, tp.night.enum, tp.cancel.type],
    ['object', false, undefined, SELF_TOOL.timer.fields, SELF_TOOL.timer.ref, SELF_TOOL.timer.text, SELF_TOOL.timer.at, SELF_TOOL.timer.repeats, SELF_TOOL.timer.nights, 'boolean']);
  // Nothing in it selects a conversation or a scope, or takes an identifier other than that label and the short refs of her briefing.
  assert.equal(JSON.stringify([SELF_TOOL_SCHEMA, OWN_SELF_TOOL_SCHEMA, SELF_CONTENT_TOOL_SCHEMA, WORKSHOP_TOOL_SCHEMA]).match(/streamId|memoryEpoch|entityId|personId|requestId/), null);
  assert.ok(!Object.hasOwn(FROZEN_TOOLS, name) && ![ACTIVITY_TOOL, CONTENT_TOOL].includes(name));
  for (const item of DECLARATIONS) for (const action of item.actions) assert.notEqual(action.model && action.model.tool, name, `${item.id}.${action.name}`);
  assert.ok(!MODEL_ACTIONS.some(action => action.tool === name));
  const conversation = createCompanionTools({ authority: {}, scope: { streamId: 's1', memoryEpoch: 3 }, requestId: 'r1', evidence: [], guard: async () => {} }).map(tool => tool.name);
  assert.deepEqual(conversation, [RECALL_TOOL_SCHEMA.name, REMEMBER_TOOL_SCHEMA.name, CONTENT_TOOL_SCHEMA.name, ACTIVITY_TOOL]);
  assert.deepEqual(createSelfTools({ authority: {}, scope: { streamId: 's1', memoryEpoch: 3 }, guard: async () => {} }).map(tool => tool.name), [name, CONTENT_TOOL_SCHEMA.name, RECALL_TOOL_SCHEMA.name]);
  assert.deepEqual(createOwnTools({ authority: {}, scope: { streamId: 's1', memoryEpoch: 3 }, guard: async () => {}, workspace: null }).map(tool => tool.name), [name, CONTENT_TOOL_SCHEMA.name, WORKSPACE_TOOL_SCHEMA.name, RECALL_TOOL_SCHEMA.name]);
});

test('executor (tools.js): every declared model action runs with its declared fields and reaches its declared content action', async () => {
  const sample = { ref: 'ref-1', question: 'what is this', query: 'weather', url: 'https://video.invalid/v/1', page: 2, task: 'MOCK add the columns', refs: 'ref-1 ref-2', answer: 'MOCK the last one', result_page: 2 };
  const scope = { streamId: 's1', memoryEpoch: 3 }, asked = [];
  const tools = createCompanionTools({ authority: {}, content: { call: async request => { asked.push(request); return { text: 'x' }; } }, scope, requestId: 'r1', evidence: [{ ref: 'obs-1', eventId: 'e1', role: 'user' }], guard: async () => {}, turn: { text: `看看 ${sample.url}`, initiated: false } });
  const tool = name => tools.find(item => item.name === name);
  for (const action of MODEL_ACTIONS) {
    const where = `${action.capability}.${action.action}`, pick = keys => Object.fromEntries(keys.map(key => [key, sample[key]]));
    const call = input => action.tool === ACTIVITY_TOOL ? { capability: action.capability, action: action.action, input } : { action: action.action, ...input };
    for (const keys of new Set([action.required, action.keys])) {
      asked.length = 0;
      await tool(action.tool).execute('call', call(pick(keys)));
      if (action.contentAction === null) { assert.equal(asked.length, 0, where); continue; }
      assert.equal(asked.length, 1, where);
      const [request] = asked, used = CONTENT_ACTIONS.find(row => row.action === action.contentAction).uses.find(use => use.capability === action.capability && use.name === action.action);
      assert.equal(request.action, action.contentAction, where);
      if (action.tool === ACTIVITY_TOOL) assert.deepEqual([request.capability, request.activity], [action.capability, action.action], where);
      // Nothing reaches the content service that the declaration does not list.
      assert.deepEqual(Object.keys(request).filter(key => ![...CONTENT_SCOPE_FIELDS, ...used.fields].includes(key)), [], where);
      // (The evidence here has a user observation, so an optional source is taken as well.)
      assert.equal(Object.hasOwn(request, 'sourceEventId'), used.source !== 'none', where);
      assert.equal(Object.hasOwn(request, 'requestId'), action.rules.includes('requestBound'), where);
    }
    // A field the declaration does not list is refused, and so is a missing required one.
    asked.length = 0;
    await assert.rejects(tool(action.tool).execute('call', call({ ...pick(action.required), undeclared: 'x' })), { code: 'INVALID_REQUEST' }, where);
    if (action.required.length) await assert.rejects(tool(action.tool).execute('call', call({})), { code: 'INVALID_REQUEST' }, where);
    assert.equal(asked.length, 0, where);
  }
});

test('Authority (server.js /v1/content): the action allowlist, the field allowlist and "must carry a source" are read from the derived table', () => {
  const server = source('authority/src/server.js'), route = server.split("route === '/v1/content'")[1]?.split('} else if (')[0];
  assert.ok(route, 'the /v1/content branch');
  assert.ok(server.includes("import { CONTENT_ACTIONS, CONTENT_FIELDS } from '../../capabilities/providers/index.js';"));
  assert.ok(route.includes('bodyOf(req, CONTENT_FIELDS,'), 'field allowlist from CONTENT_FIELDS');
  assert.ok(route.includes('const declared = CONTENT_ACTIONS.find(row => row.action === body.action);') && route.includes("if (!declared) throw failure('INVALID_REQUEST');"), 'action allowlist from CONTENT_ACTIONS');
  assert.ok(route.includes("if (declared.sourceRequired && typeof body.sourceEventId !== 'string') throw failure('INVALID_REQUEST');"), 'source rule from CONTENT_ACTIONS');
  assert.doesNotMatch(route, /\[\s*'\w+'\s*,/, 'no hand-written list left in the route');
  // What the hand-written lists had differed in: `quality` (no action takes it) is gone, and stickerPick needs a source
  // message at Authority as at the content service.
  assert.equal(CONTENT_FIELDS.includes('quality'), false);
  assert.deepEqual(sorted(CONTENT_ACTIONS.filter(row => row.sourceRequired).map(row => row.action)), ['ingest', 'stickerPick', 'synthesize']);
});

test('content client (media/client.js): what it lets through to /v1/content is the derived action list', async () => {
  const client = source('capabilities/media/client.js');
  assert.ok(client.includes("import { CONTENT_ACTIONS } from '../providers/index.js';") && client.includes('!CONTENT_ACTIONS.some(row => row.action === input.action)'));
  assert.doesNotMatch(client, /\['ingest', /, 'no hand-written action list left');
  // An action that is not declared is refused before anything is sent (the socket does not exist).
  const { ContentClient } = await import('../media/client.js');
  const content = new ContentClient({ socketPath: '/nonexistent/content.sock', tokenFile: '/nonexistent/token' });
  for (const action of ['jobStart', 'paint', undefined]) await assert.rejects(content.call({ action, streamId: 's1', memoryEpoch: 0 }), { code: 'CONTENT_REQUEST_INVALID' }, String(action));
  for (const { action } of CONTENT_ACTIONS) await assert.rejects(content.call({ action, streamId: 's1', memoryEpoch: 0 }), { code: 'CONTENT_CREDENTIAL_UNAVAILABLE' }, action);
});

test('PROTOCOL.md: the /v1/content actions are pointed at, not listed', () => {
  const protocol = source('authority/PROTOCOL.md');
  assert.doesNotMatch(protocol, /\nActions are `/);
  assert.ok(protocol.includes('(`capabilities/providers/index.js`: `CONTENT_ACTIONS`, `CONTENT_FIELDS`)'));
});

test('content service (media/service.js, main.mjs, video/provider.js, task/provider.js): what is dispatched is what is declared', () => {
  // The registry is what main.mjs checks before it starts: each declared action implemented, nothing else but the
  // operator-only `jobStart` (only Authority's operator route sends it).
  checkContentActions(CONTENT_ACTIONS);
  const operatorOnly = Object.keys(CONTENT_SERVICE_ACTIONS).filter(name => CONTENT_SERVICE_ACTIONS[name].operatorOnly);
  assert.deepEqual(operatorOnly, ['jobStart']);
  assert.deepEqual(sorted(Object.keys(CONTENT_SERVICE_ACTIONS).filter(name => !operatorOnly.includes(name))), sorted(CONTENT_ACTIONS.map(row => row.action)));
  assert.match(source('capabilities/media/main.mjs'), /checkContentActions\(CONTENT_ACTIONS\)/);
  // Either side out of step refuses, naming the action.
  assert.throws(() => checkContentActions([...CONTENT_ACTIONS, { action: 'paint' }]), /declared but not implemented: paint\./);
  assert.throws(() => checkContentActions(CONTENT_ACTIONS.filter(row => row.action !== 'fetch')), /implemented but not declared: fetch\./);
  assert.throws(() => checkContentActions([...CONTENT_ACTIONS, { action: 'jobStart' }]), /declared but operator only: jobStart\./);
  // The providers behind the `activity` action, and the activities each one answers.
  const main = source('capabilities/media/main.mjs');
  const provided = CONTENT_ACTIONS.find(row => row.action === 'activity').uses;
  assert.deepEqual(keysOf(found(main, /activities: \{ ([^}]*) \}/, 'main.mjs activities')), [...new Set(provided.map(use => use.capability))]);
  const provider = source('capabilities/providers/video/provider.js');
  assert.deepEqual(sorted(new Set([...provider.matchAll(/activity [!=]== '(\w+)'/g)].map(match => match[1]))), sorted(ACTIVITIES.find(item => item.capability === 'video').actions));
  const handed = source('capabilities/providers/task/provider.js');
  assert.deepEqual(sorted(new Set([...handed.matchAll(/activity [!=]== '(\w+)'/g)].map(match => match[1]))), sorted(ACTIVITIES.find(item => item.capability === 'task').actions));
  // Her own (video-self): the same held for its provider; no model tool of a conversation offers it.
  const own = source('capabilities/providers/video/own.js');
  assert.deepEqual(sorted(new Set([...own.matchAll(/activity [!=]== '(\w+)'/g)].map(match => match[1]))), sorted(provided.filter(use => use.capability === 'video-self').map(use => use.name)));
  assert.ok(!ACTIVITIES.some(item => item.capability === 'video-self') && !MODEL_ACTIONS.some(item => item.capability.startsWith('video-self')));
  // Job kinds: a declared capability each, or the `job` an action of one names (the stills job of `video`).
  const runners = keysOf(found(main, /runners: \{ ([^}]*) \}/, 'main.mjs runners'));
  const named = DECLARATIONS.flatMap(item => item.actions.filter(action => action.job).map(action => action.job));
  assert.deepEqual(runners.filter(kind => !DECLARATIONS.some(item => item.id === kind)), named);
});

test('model gateway (server.mjs): purposes are read from the derived tables; no daily count limit is left', () => {
  const server = source('model-gateway/server.mjs');
  assert.ok(server.includes('const PURPOSES = Object.freeze({ __proto__: null, ...GATEWAY_PURPOSES.vision });'), 'PURPOSES from GATEWAY_PURPOSES');
  assert.ok(server.includes('const WEB_PURPOSES = Object.freeze({ __proto__: null, ...GATEWAY_PURPOSES.web });'), 'WEB_PURPOSES from GATEWAY_PURPOSES');
  assert.deepEqual(Object.keys(GATEWAY_PURPOSES), ['vision', 'web']);
  assert.doesNotMatch(server, /web: 20|vision: 12|web: 40|vision: 30|budgets/, 'no daily count limit left');
  // The values the gateway had written by hand before it read the tables: the same, so nothing it decides changes.
  assert.deepEqual({ ...GATEWAY_PURPOSES.vision }, { sticker: 'sticker', frame: 'video-frame', 'self-frame': 'video-self-frame', task: 'task-look' });
  // Her own web searches and page reads (the content service marks them from the scope's person).
  assert.deepEqual({ ...GATEWAY_PURPOSES.web }, { self: 'web-self' });
  // Every row the gateway counts itself is named in it as a literal.
  for (const item of CAPABILITIES.filter(item => item.meter.source === 'gateway')) assert.ok(server.includes(`'${item.id}'`), `${item.id}: counted by the gateway`);
});

test('model gateway (spend.mjs): categories are the derived ones plus the reserved `generation`; no stop tiers', () => {
  const spend = source('model-gateway/spend.mjs');
  assert.doesNotMatch(spend, /STOP|stopTier|reducedPercent|restrictedPercent|personPercent/, 'no stop tier or person share left');
  assert.deepEqual(CATEGORIES, [...SPEND_CATEGORIES.map(row => row.category), ...RESERVED_CATEGORIES]);
  // A reserved category has no declaration charged to it; a declaration that claims it moves it out of RESERVED_CATEGORIES.
  assert.deepEqual([...RESERVED_CATEGORIES], ['generation']);
  assert.deepEqual(RESERVED_CATEGORIES.filter(category => SPEND_CATEGORIES.some(row => row.category === category)), []);
  assert.deepEqual(sorted(CATEGORIES), sorted(['conversation', 'maintenance', 'vision', 'web', 'generation', 'proactive', 'group', 'activity', 'task']));
});

test('console (view.js, locale): the spend card lists the categories the gateway reports, titled by their capabilities', () => {
  // The gateway's /spend carries SPEND_CATEGORIES as `categories` (model-gateway/usage-ledger.test.mjs holds the value).
  assert.ok(source('model-gateway/spend.mjs').includes('categories: SPEND_CATEGORIES.map('));
  const view = source('console/view.js');
  assert.ok(view.includes('(Array.isArray(spend.categories) ? spend.categories : []).map(row =>'), 'view.js spend card');
  assert.doesNotMatch(view, /spend\.byTier\./, 'no hand-written category line left');
  for (const locale of ['zh', 'en']) assert.equal(JSON.parse(source(`console/locale/${locale}.json`)).spend.byTier, undefined, locale);
  // Every category with money has a line, including the two the hand-written list had missed.
  assert.ok(['proactive', 'activity'].every(category => SPEND_CATEGORIES.some(row => row.category === category)));
});

test('configuration and forgetting: each declared loader exists, and the owners are the processes the purge knows', async () => {
  assert.deepEqual(CONFIGS.map(row => [row.file, row.capabilities]), [['operator/speech.json', ['speech-tts', 'speech-asr']], ['operator/providers/video.json', ['video']], ['operator/providers/video-feeds.json', ['video-self']], ['operator/workshop.json', ['workshop']]]);
  for (const row of CONFIGS) assert.equal(typeof (await import(new URL(`../../${row.module}`, import.meta.url)))[row.load], 'function', row.file);
  // Every declaration says who forgets for it, or that nothing is kept.
  assert.deepEqual(DECLARATIONS.filter(item => item.forget === null).map(item => item.id), []);
  assert.deepEqual(sorted(Object.values(FORGET_OWNERS).flat()), sorted(DECLARATIONS.filter(item => item.forget).map(item => item.id)));
  assert.deepEqual(Object.keys(FORGET_OWNERS), ['companion-conversation', 'authority', 'companion-content']);
  const purge = source('deploy/authority/purge-execution.mjs');
  const units = quoted(found(purge, /const units = \[([^\]]*)\]/, 'purge units')).map(unit => unit.replace(/\.service$/, ''));
  const called = [...found(purge, /const owners = \[([^]*?)\n\];/, 'purge owners').matchAll(/\['([^']+)',/g)].map(match => match[1]);
  // The offline purge stops the services whose files are forgotten and calls each one's forget; Authority's own rows
  // are Authority's. A channel's bridge is declared in its channel's manifest. WeChat's executor is a second instance
  // of companion-conversation (its own configuration and sessions), so the purge stops and clears it too.
  const owners = [...Object.keys(FORGET_OWNERS).filter(owner => owner !== 'authority'), ...CHANNELS.filter(item => item.forget).map(item => item.forget.owner), 'companion-conversation-wechat'];
  assert.deepEqual(sorted(units), sorted(owners));
  assert.deepEqual(sorted(called), sorted(owners));
});

test('`collect` (describe without collecting a sticker) is a channel field: Authority takes it, no model action offers it', () => {
  assert.ok(CONTENT_FIELDS.includes('collect'));
  assert.deepEqual(CONTENT_ACTIONS.find(row => row.action === 'describe').uses.filter(use => use.fields.includes('collect')).map(use => use.capability), ['sticker']);
  assert.ok(MODEL_ACTIONS.every(action => !action.keys.includes('collect')));
});
