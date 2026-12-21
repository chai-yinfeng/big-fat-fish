import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import { DEFAULT_PERSONA } from './persona.js';
import { readInbox } from './persona-inbox.js';
import { SELF_PERSON } from './identity.js';
import { writtenView } from './written.js';
import { forgetPreviewItems } from './forget-items.js';
import { CHANNELS, channel } from '../../capabilities/channels/index.js';

function object(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))) throw Object.assign(new Error('Invalid operation'), { statusCode: 400, code: 'INVALID_REQUEST' });
  return value;
}
async function json(req, limit = 98304) {
  const chunks = []; let length = 0;
  for await (const chunk of req) { length += chunk.length; if (length > limit) throw Object.assign(new Error('Request too large'), { statusCode: 413, code: 'BODY_TOO_LARGE' }); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Invalid JSON'), { statusCode: 400, code: 'INVALID_REQUEST' }); }
}

/** The gateway's spend status as the console gets it: never a person tag (the console sees people, by
 * `/spend/people`, never tags), whatever the gateway put in it. */
function untagged(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const { tags, byPerson, grants, ...rest } = value;
  return rest;
}

/** The page asked for by a read-only list route: `before`, a time (older than it); any other parameter but `allowed` is refused. */
function pageBefore(params, message, allowed = []) {
  if ([...params.keys()].some(key => key !== 'before' && !allowed.includes(key))) throw Object.assign(new Error(message), { statusCode: 400, code: 'INVALID_REQUEST' });
  if (!params.has('before')) return {};
  const before = Number(params.get('before'));
  if (!Number.isSafeInteger(before) || before < 0) throw Object.assign(new Error(message), { statusCode: 400, code: 'INVALID_REQUEST' });
  return { before };
}

/** Human control plane. Its socket/token are never mounted to the model worker. */
export function createOperatorServer({ authority, socketPath, tokenHash, origins, modelControl, qqControl, wechatControl, contentOperator, contentJobs, contentStickers, assetsDir, personaInboxDir, allowDiaryTrigger = false, onResume = () => {}, onForget = () => {} }) {
  if (!path.isAbsolute(socketPath) || !/^[a-f0-9]{64}$/.test(tokenHash) || !Array.isArray(origins)) throw new Error('Invalid operator configuration');
  if (personaInboxDir !== undefined && (typeof personaInboxDir !== 'string' || !path.isAbsolute(personaInboxDir))) throw new Error('Invalid operator configuration');
  const expected = Buffer.from(tokenHash, 'hex');
  // Control sockets of channel bridges, by channel id (the QQ bridge's and the WeChat bridge's).
  const channelControls = { ...(qqControl ? { qq: qqControl } : {}), ...(wechatControl ? { wechat: wechatControl } : {}) };
  // Group chat (QQ, and WeChat when its bridge is configured). A refusal to enable a group says which condition was not met (`reason`), nothing else.
  const refuse = reason => Object.assign(new Error('Group operation refused'), { statusCode: 409, code: 'CONFLICT', reason });
  const groupId = value => typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value);
  // A WeChat group has no number: the bridge names it by a fixed opaque code (capabilities/wechat/group.js groupCode).
  const wechatCode = value => typeof value === 'string' && /^[0-9a-f]{16}$/.test(value), WECHAT_GROUP = /^wechat:group:([0-9a-f]{16})$/;
  /** The groups her QQ account is in (the bridge's list; null when the bridge cannot be asked) joined with what
   * Authority holds for each: its switch, member rows, recorded lines, her last reply and its digests. A group
   * Authority holds that the account is no longer in (or that belongs to an earlier account) is listed too, without
   * a name. Account numbers are only ever shown on this owner-only port. */
  async function groupListing(authorization) {
    const live = qqControl ? await qqControl('/qq/groups', undefined, authorization).catch(() => null) : null;
    const self = groupId(live?.selfId) ? live.selfId : null, held = new Map();
    for (const row of authority.listGroups('qq')) {
      const match = /^qq:([1-9]\d{0,19}):group:([1-9]\d{0,19})$/.exec(row.streamId);
      if (match) held.set(`${match[1]}:${match[2]}`, { ...row, selfId: match[1], groupId: match[2] });
    }
    const state = row => row ? row.enabled ? 'enabled' : 'disabled' : 'none';
    const counts = row => row ? { members: row.members, messages: row.messages, lastReplyAt: row.lastReplyAt ?? null, digests: row.digests } : { members: 0, messages: 0, lastReplyAt: null, digests: 0 };
    const groups = (Array.isArray(live?.groups) ? live.groups : []).filter(row => groupId(row?.groupId)).map(row => {
      const own = held.get(`${self}:${row.groupId}`); held.delete(`${self}:${row.groupId}`);
      return { capabilityId: 'qq', groupId: row.groupId, name: typeof row.name === 'string' ? row.name : '', memberCount: Number.isSafeInteger(row.memberCount) ? row.memberCount : null, present: true, state: state(own), ...counts(own) };
    });
    for (const row of held.values()) groups.push({ capabilityId: 'qq', groupId: row.groupId, name: '', memberCount: null, present: false, current: row.selfId === self, state: state(row), ...counts(row) });
    if (!wechatControl) return { available: live !== null, settings: authority.groupSettings(), groups };
    // WeChat groups (only with a WeChat bridge): the groups its driver showed lately, by their opaque code and title
    // (the bridge's memory; Authority keeps no title), joined with what Authority holds for each code the same way.
    const seen = await wechatControl('/wechat/groups', undefined, authorization).catch(() => null), heldWechat = new Map();
    for (const row of authority.listGroups('wechat')) { const match = WECHAT_GROUP.exec(row.streamId); if (match) heldWechat.set(match[1], row); }
    for (const row of (Array.isArray(seen?.groups) ? seen.groups : []).filter(row => wechatCode(row?.groupId)).slice(0, 100)) {
      const own = heldWechat.get(row.groupId); heldWechat.delete(row.groupId);
      groups.push({ capabilityId: 'wechat', groupId: row.groupId, name: typeof row.name === 'string' ? row.name.slice(0, 64) : '', memberCount: Number.isSafeInteger(row.memberCount) ? row.memberCount : null, present: true, state: state(own), ...counts(own) });
    }
    for (const [code, row] of heldWechat) groups.push({ capabilityId: 'wechat', groupId: code, name: '', memberCount: null, present: false, state: state(row), ...counts(row) });
    return { available: live !== null, wechatAvailable: seen !== null, settings: authority.groupSettings(), groups };
  }
  /** Two people named by their opaque labels (as the console lists them) as person IDs; a label that names nobody known,
   * or more than one person, is refused. */
  function mergeParties(from, into) {
    const known = authority.listPeople().people, find = label => {
      const found = typeof label === 'string' && /^p-[0-9a-f]{6}$/.test(label) ? known.filter(person => person.label === label) : [];
      if (found.length !== 1) throw Object.assign(new Error('Unknown person'), { statusCode: 400, code: 'INVALID_REQUEST' });
      return found[0].personId;
    };
    return { from: find(from), into: find(into) };
  }
  async function overview(authorization) {
    // Counted and read for this page only (overviewState): never the whole store (snapshot).
    const state = authority.overviewState();
    // Her own conversation (bound to the reserved `person:self`, wake.js) is nobody's binding: not listed, not counted.
    const bindings = state.streams.filter(row => row.personId !== SELF_PERSON).map(row => ({ sourceId: row.capabilityId, conversationId: row.streamId, entityId: row.entityId, personId: row.personId, audience: row.audience }));
    // One row per channel: every declared production channel, and whatever else is registered as a conversation
    // capability. A channel whose bridge has a control socket here reports its own state; the others only say
    // whether they are registered.
    const registered = state.capabilities.filter(row => row.policy === 'conversation.v1').map(row => row.id);
    const ids = [...new Set([...CHANNELS.filter(item => !item.testOnly).map(item => item.id), ...registered])];
    const channels = [];
    for (const id of ids) {
      const declared = channel(id), control = channelControls[id];
      const live = control ? await control('/' + id, undefined, authorization).catch(() => null) : undefined;
      const status = live === null ? 'error' : live ? !live.loggedIn ? 'waiting_login' : !live.configured ? 'not_configured' : live.connected ? 'ready' : 'disconnected' : registered.includes(id) && !control ? 'available' : 'not_configured';
      channels.push({ id, name: declared?.title ?? id, status, enabled: live ? Boolean(live.configured && live.loggedIn && live.connected) : status === 'available', boundStreams: bindings.filter(row => row.sourceId === id).length,
        ...(declared ? { expression: declared.expression, friends: declared.friends, receipts: declared.receipts } : {}) });
    }
    return {
      world: authority.worldStatus(), persona: { revision: state.personaRevision, value: state.persona, default: DEFAULT_PERSONA },
      counts: { facts: state.counts.facts, notes: state.counts.notes, experiences: state.counts.experiences, pending: authority.health().pending,
        // The memory page's six categories, counted the way that page lists them (numbers only).
        memory: authority.memoryCounts() },
      channels, bindings, model: modelControl ? await modelControl('/model', undefined, authorization) : { provider: 'deepseek', model: 'deepseek-flash', configured: false, status: 'unconfigured' },
      // The world's conversation settings (whether everyday chat thinks).
      conversation: authority.conversationSettings(),
      // Memory maintenance (whether consolidation maintains items by id and revises portraits).
      memory: authority.memorySettings(),
      // Today's spend (Beijing day) from the model gateway; null when unavailable.
      spend: modelControl ? untagged(await modelControl('/spend', undefined, authorization).catch(() => null)) : null,
    };
  }
  const server = http.createServer({ maxHeaderSize: 8192 }, async (req, res) => {
    const contentAbort = new AbortController();
    res.once('close', () => { if (!res.writableEnded) contentAbort.abort(); });
    const origin = req.headers.origin;
    const allowedOrigin = !origin || origins.includes(origin);
    const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...(origin && allowedOrigin ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {}) };
    const respond = (status, value) => { res.writeHead(status, headers); res.end(JSON.stringify(value)); };
    try {
      if (!allowedOrigin) { respond(403, { ok: false, error: { code: 'ORIGIN_DENIED', message: 'This console origin is not allowed' } }); return; }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { ...headers, 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'authorization, content-type' }); res.end(); return;
      }
      const staticFiles = { '/': ['index.html', 'text/html; charset=utf-8'], '/index.html': ['index.html', 'text/html; charset=utf-8'], '/console.js': ['console.js', 'text/javascript; charset=utf-8'], '/console.css': ['console.css', 'text/css; charset=utf-8'], '/icon.svg': ['icon.svg', 'image/svg+xml'] };
      if (assetsDir && ['GET', 'HEAD'].includes(req.method) && Object.hasOwn(staticFiles, req.url)) {
        const [name, mime] = staticFiles[req.url], root = fs.realpathSync(assetsDir), file = path.join(root, name);
        if (!fs.existsSync(file) || !fs.lstatSync(file).isFile() || fs.realpathSync(file) !== file) { respond(404, { ok: false }); return; }
        const bytes = fs.readFileSync(file);
        res.writeHead(200, { 'content-type': mime, 'content-length': bytes.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cross-origin-resource-policy': 'same-origin', 'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" });
        res.end(req.method === 'HEAD' ? undefined : bytes); return;
      }
      const match = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(req.headers.authorization || '');
      if (!match || !timingSafeEqual(createHash('sha256').update(match[1]).digest(), expected)) { respond(401, { ok: false, error: { code: 'AUTH_REQUIRED', message: 'Operator access is required' } }); return; }
      const url = new URL(req.url, 'http://operator.invalid');
      // The ceiling record (ceilings.js): names, counts and times only.
      if (req.method === 'GET' && req.url === '/ceilings') { respond(200, { ok: true, value: authority.ceilingsView() }); return; }
      if (req.method === 'GET' && url.pathname === '/memory/status') { respond(200, { ok: true, value: authority.memoryStatus() }); return; }
      if (req.method === 'GET' && url.pathname === '/entities') { respond(200, { ok: true, value: authority.listEntities() }); return; }
      if (req.method === 'GET' && url.pathname === '/memory') {
        const input = {};
        if (url.searchParams.has('entityId')) input.entityId = url.searchParams.get('entityId');
        if (url.searchParams.has('limit')) input.limit = Number(url.searchParams.get('limit'));
        if (url.searchParams.has('beforeRevision')) input.beforeRevision = Number(url.searchParams.get('beforeRevision'));
        if (url.searchParams.has('person')) input.person = url.searchParams.get('person');
        respond(200, { ok: true, value: authority.listMemory(input) }); return;
      }
      // Read-only: what context() injected lately (IDs and sizes; kept in memory, cleared by a restart).
      if (req.method === 'GET' && url.pathname === '/memory/trace') {
        const input = {};
        if (url.searchParams.has('person')) input.person = url.searchParams.get('person');
        if (url.searchParams.has('limit')) input.limit = Number(url.searchParams.get('limit'));
        respond(200, { ok: true, value: authority.contextTrace(input) }); return;
      }
      // Read-only: consolidation counters and backlog per conversation (labels and numbers, no text).
      if (req.method === 'GET' && url.pathname === '/memory/consolidation') {
        respond(200, { ok: true, value: authority.consolidationStatus(url.searchParams.has('entityId') ? { entityId: url.searchParams.get('entityId') } : {}) }); return;
      }
      // Read on request: the observations one memory item was made from (private evidence).
      if (req.method === 'GET' && url.pathname === '/memory/sources') {
        respond(200, { ok: true, value: authority.memorySources({ id: url.searchParams.get('id') ?? '', ...(url.searchParams.has('entityId') ? { entityId: url.searchParams.get('entityId') } : {}) }) }); return;
      }
      // The open diary's list: everyone known, who is on it, who has a passcode (never the passcode itself).
      if (req.method === 'GET' && req.url === '/diary/open') { respond(200, { ok: true, value: authority.openDiaryList() }); return; }
      if (req.method === 'GET' && req.url === '/memory/cleanup/pending') { respond(200, { ok: true, value: authority.cleanupPending() }); return; }
      // Read-only: each pending cleanup job (and the latest closed ones) with who has confirmed and who has not.
      if (req.method === 'GET' && req.url === '/memory/cleanup/status') { respond(200, { ok: true, value: authority.cleanupStatus() }); return; }
      if (req.method === 'GET' && req.url === '/world') { respond(200, { ok: true, value: await overview(req.headers.authorization) }); return; }
      if (req.method === 'GET' && req.url === '/people') {
        const qq = qqControl ? await qqControl('/qq/people', undefined, req.headers.authorization).catch(() => null) : null;
        // With the merges of two people (labels and counts; whether the newest can still be undone).
        respond(200, { ok: true, value: { ...authority.listPeople(), qq, merges: authority.personMerges() } }); return;
      }
      // Read-only: what merging one person into another would move, and which facts conflict. People by their labels.
      if (req.method === 'GET' && url.pathname === '/people/merge/preview') {
        if ([...url.searchParams.keys()].some(key => !['from', 'into'].includes(key))) throw Object.assign(new Error('Invalid merge request'), { statusCode: 400, code: 'INVALID_REQUEST' });
        respond(200, { ok: true, value: authority.previewPersonMerge(mergeParties(url.searchParams.get('from'), url.searchParams.get('into'))) }); return;
      }
      // The persona card library: every card with its persona, and which one is current.
      if (req.method === 'GET' && req.url === '/persona/cards') { respond(200, { ok: true, value: authority.listPersonaCards() }); return; }
      // The persona inbox (persona-inbox.js), only when `operator.personaInboxDir` is configured: the bundle waiting
      // there (its text, for the console to check and preview like an uploaded one), or that it was imported already.
      if (req.method === 'GET' && req.url === '/persona/inbox') {
        if (!personaInboxDir) { respond(200, { ok: true, value: { enabled: false } }); return; }
        const file = readInbox(personaInboxDir), imported = authority.personaInboxImported();
        const value = file.state !== 'ready' ? { enabled: true, ...file }
          : imported?.sha256 === file.sha256 ? { enabled: true, state: 'imported', sha256: file.sha256, mtime: file.mtime, importedAt: imported.importedAt }
            : { enabled: true, state: 'pending', sha256: file.sha256, mtime: file.mtime, source: file.source };
        respond(200, { ok: true, value }); return;
      }
      // Group chat: her groups on QQ with their switches (see groupListing).
      if (req.method === 'GET' && req.url === '/groups') { respond(200, { ok: true, value: await groupListing(req.headers.authorization) }); return; }
      if (req.method === 'GET' && req.url === '/conversations') { respond(200, { ok: true, value: authority.listConversations() }); return; }
      // Read-only: the newest runs she was asked to start herself and how each ended (labels and times, no text).
      // Read-only: her private wake-up (settings, schedule, her moods and notes, the wake log with the pick worked through).
      // Each person's inbox there includes the finished jobs the content service lists as untold (read-only; unreachable: none).
      // Her moods, notes and the wake log come a page at a time: `before` (a time) asks for the page older than it.
      if (req.method === 'GET' && url.pathname === '/initiative') {
        const page = pageBefore(url.searchParams, 'Invalid initiative request');
        let pending = [];
        try { const value = contentJobs ? await contentJobs({ action: 'pending' }) : null; pending = Array.isArray(value?.jobs) ? value.jobs : []; } catch {}
        respond(200, { ok: true, value: authority.initiativeView(pending, page) }); return;
      }
      // Read-only: what she keeps for herself (her items and self document per persona card, the owner's lock, how the
      // last nightly reflection went). Her own words; nothing of anyone.
      // What she read or watched comes a page at a time: `before` (a time) asks for the page older than it.
      if (req.method === 'GET' && url.pathname === '/self/reflection') {
        const page = pageBefore(url.searchParams, 'Invalid reflection request', ['entityId']);
        respond(200, { ok: true, value: authority.reflectionView({ ...(url.searchParams.has('entityId') ? { entityId: url.searchParams.get('entityId') } : {}), ...(page.before !== undefined ? { activitiesBefore: page.before } : {}) }) }); return;
      }
      // Read-only: everything she wrote herself, newest first, filtered and paged, each entry with the anomaly rules it
      // hits (written.js). Owner only; nothing is changed.
      if (req.method === 'GET' && url.pathname === '/self/written') {
        const params = url.searchParams, input = {};
        if ([...params.keys()].some(key => !['entityId', 'types', 'from', 'to', 'q', 'person', 'flagged', 'offset', 'limit'].includes(key))) throw Object.assign(new Error('Invalid written request'), { statusCode: 400, code: 'INVALID_REQUEST' });
        for (const key of ['entityId', 'from', 'to', 'q', 'person']) if (params.has(key)) input[key] = params.get(key);
        if (params.has('types')) input.types = params.get('types').split(',').filter(Boolean);
        if (params.has('flagged')) input.flagged = params.get('flagged') === '1';
        for (const key of ['offset', 'limit']) if (params.has(key)) input[key] = Number(params.get(key));
        respond(200, { ok: true, value: writtenView(authority, input) }); return;
      }
      // Read-only: one person's portrait (by label): its sentences with what each rests on, the versions it replaced,
      // the lock and how the last nightly run for them went.
      if (req.method === 'GET' && url.pathname === '/people/portrait') {
        if ([...url.searchParams.keys()].some(key => !['person', 'entityId'].includes(key))) throw Object.assign(new Error('Invalid portrait request'), { statusCode: 400, code: 'INVALID_REQUEST' });
        respond(200, { ok: true, value: authority.portraitView({ person: url.searchParams.get('person') ?? '', ...(url.searchParams.has('entityId') ? { entityId: url.searchParams.get('entityId') } : {}) }) }); return;
      }
      // Read-only: the relations kept between two people (relations.js): labels, the relation, when; no name.
      if (req.method === 'GET' && url.pathname === '/people/relations') {
        if ([...url.searchParams.keys()].some(key => key !== 'entityId')) throw Object.assign(new Error('Invalid relations request'), { statusCode: 400, code: 'INVALID_REQUEST' });
        respond(200, { ok: true, value: authority.relationsView(url.searchParams.has('entityId') ? { entityId: url.searchParams.get('entityId') } : {}) }); return;
      }
      if (req.method === 'GET' && req.url === '/initiative/log') { respond(200, { ok: true, value: authority.initiationLog() }); return; }
      // Read-only: the content service's background jobs (state, times, result, why one was refused), people as opaque labels.
      if (req.method === 'GET' && req.url === '/jobs') {
        if (!contentJobs) throw Object.assign(new Error('Content runtime unavailable'), { statusCode: 503 });
        respond(200, { ok: true, value: authority.jobList(await contentJobs({ action: 'list' })) }); return;
      }
      // Her sticker library on the QQ channel page: the list (levels and how many people sent each, never who) and
      // one picture's bytes. The content service keeps the library; this only passes the owner's request on.
      if (req.method === 'GET' && (req.url === '/stickers' || url.pathname === '/stickers/image')) {
        if (!contentStickers) throw Object.assign(new Error('Content runtime unavailable'), { statusCode: 503 });
        if (req.url !== '/stickers' && ([...url.searchParams.keys()].some(key => key !== 'hash') || !/^[a-f0-9]{64}$/.test(url.searchParams.get('hash') ?? ''))) throw Object.assign(new Error('Invalid sticker request'), { statusCode: 400, code: 'INVALID_REQUEST' });
        respond(200, { ok: true, value: await contentStickers(req.url === '/stickers' ? { action: 'list' } : { action: 'image', hash: url.searchParams.get('hash') }) }); return;
      }
      if (req.method === 'GET' && req.url === '/spend') {
        if (!modelControl) throw Object.assign(new Error('Model unavailable'), { statusCode: 503 });
        respond(200, { ok: true, value: untagged(await modelControl('/spend', undefined, req.headers.authorization)) }); return;
      }
      // Today's spend by person: the gateway's day by tag, fetched with this request's own token, matched to people here.
      if (req.method === 'GET' && req.url === '/spend/people') {
        if (!modelControl) throw Object.assign(new Error('Model unavailable'), { statusCode: 503 });
        const value = authority.spendByPerson(await modelControl('/spend/people', undefined, req.headers.authorization));
        if (!value) throw Object.assign(new Error('Model unavailable'), { statusCode: 503 });
        respond(200, { ok: true, value }); return;
      }
      // Today's usage per capability and the finished days before it, from the model gateway's ledger (same proxying as /spend).
      if (req.method === 'GET' && (req.url === '/usage' || url.pathname === '/usage/history')) {
        const days = req.url === '/usage' ? null : Number(url.searchParams.get('days') ?? 7);
        if (days !== null && (!Number.isSafeInteger(days) || days < 1 || days > 90 || [...url.searchParams.keys()].some(key => key !== 'days'))) throw Object.assign(new Error('Invalid usage history request'), { statusCode: 400, code: 'INVALID_REQUEST' });
        if (!modelControl) throw Object.assign(new Error('Model unavailable'), { statusCode: 503 });
        respond(200, { ok: true, value: await modelControl(days === null ? '/usage' : `/usage/history?days=${days}`, undefined, req.headers.authorization) }); return;
      }
      // Which providers hold a key (the model gateway's listing; never a key or a part of one).
      if (req.method === 'GET' && req.url === '/providers') {
        if (!modelControl) throw Object.assign(new Error('Model unavailable'), { statusCode: 503 });
        respond(200, { ok: true, value: await modelControl('/providers', undefined, req.headers.authorization) }); return;
      }
      if (req.method === 'GET' && req.url === '/qq' && qqControl) { respond(200, { ok: true, value: await qqControl('/qq', undefined, req.headers.authorization) }); return; }
      if (req.method === 'GET' && req.url === '/wechat' && wechatControl) { respond(200, { ok: true, value: await wechatControl('/wechat', undefined, req.headers.authorization) }); return; }
      if (req.method === 'GET' && req.url === '/runtime') {
        if (!contentOperator) throw Object.assign(new Error('Content runtime unavailable'), { statusCode: 503 });
        respond(200, { ok: true, value: await contentOperator('status', {}, { signal: contentAbort.signal }) }); return;
      }
      if (req.method !== 'POST') { respond(404, { ok: false, error: { code: 'NOT_FOUND', message: 'Unknown console operation' } }); return; }
      const body = await json(req, ['/voice/reference', '/stickers/upload', '/stickers/describe'].includes(req.url) ? 3 * 1024 * 1024 : 98304);
      let value;
      const contentActions = {
        '/speech': ['configure', ['expectedRevision', 'numThreads', 'maxTextChars']],
        '/voice/reference': ['reference', ['expectedRevision', 'voiceId', 'label', 'language', 'usageScope', 'audioBase64', 'transcript', 'authorized']],
        '/voice/reference/remove': ['removeReference', ['expectedRevision', 'voiceId', 'confirmed']],
        '/voice/default': ['setDefaultVoice', ['expectedRevision', 'voiceId']],
        '/voice/test': ['test', ['voiceId']],
      };
      if (Object.hasOwn(contentActions, req.url)) {
        if (!contentOperator) throw Object.assign(new Error('Content runtime unavailable'), { statusCode: 503 });
        const world = authority.worldStatus();
        if (!world.paused) throw Object.assign(new Error('Pause before changing voice runtime'), { statusCode: 409, code: 'CONFLICT' });
        const [action, fields] = contentActions[req.url]; object(body, fields);
        value = await contentOperator(action, { ...body, worldRevision: world.revision }, { signal: contentAbort.signal });
        const current = authority.worldStatus();
        if (!current.paused || current.revision !== world.revision) throw Object.assign(new Error('World changed during operation'), { statusCode: 409, code: 'CONFLICT' });
        respond(200, { ok: true, value }); return;
      }
      // The owner's changes to her sticker library (content service `/stickers`; field checks are its own).
      const stickerActions = {
        '/stickers/update': ['update', ['hash', 'name', 'tags', 'status']], '/stickers/upload': ['upload', ['imageBase64', 'name', 'tags']],
        '/stickers/describe': ['describe', ['imageBase64']], '/stickers/approve': ['approve', ['hash']], '/stickers/reject': ['reject', ['hash']],
        '/stickers/settings': ['settings', ['publicThreshold']],
      };
      if (Object.hasOwn(stickerActions, req.url)) {
        if (!contentStickers) throw Object.assign(new Error('Content runtime unavailable'), { statusCode: 503 });
        const [action, fields] = stickerActions[req.url];
        respond(200, { ok: true, value: await contentStickers({ ...object(body, fields), action }) }); return;
      }
      const memoryActions = {
        '/entities': 'createEntity', '/memory/forget-preview': 'forgetPreview', '/memory/forget': 'forgetApply',
        '/memory/cleanup/complete': 'cleanupComplete', '/memory/retention': 'setMemoryRetention',
        '/memory/public': 'markMemoryPublic', '/diary/private': 'writePrivateDiary',
        // One of her intents, removed by the owner (not a forget; no pause needed).
        '/memory/intent/delete': 'deleteIntent',
        // One of her own timers (initiations.js `own.timers`), removed by the owner.
        '/initiative/timer/delete': 'deleteSelfTimer',
        // One of her moods or notes, removed by the owner (not a forget; no pause needed).
        '/self/initiative/delete': 'deleteSelfRecord',
        // Her self document of one persona card: locked against the nightly reflection, or emptied; and one of her
        // items removed (none of these is a forget; no pause needed).
        '/self/doc/lock': 'setSelfDocLock', '/self/doc/clear': 'clearSelfDoc', '/self/item/delete': 'deleteSelfItem',
        // A person's portrait locked against the nightly run, or unlocked (not a forget; no pause needed).
        '/people/portrait/lock': 'setPortraitLock',
        // A relation between two people removed by the owner, both rows (not a forget; no pause needed). No hand-written one.
        '/people/relations/delete': 'deleteRelation',
        // An old-format public draft (the public half of the old diary task, which no longer writes any) can still be published.
        '/diary/publish': 'publishDiary',
        // Who gets an open diary, and a new passcode for one of them (shown to the owner once).
        '/diary/open/listed': 'setOpenDiaryListed', '/diary/open/code': 'resetOpenDiaryCode',
      };
      // A forget leaves a cleanup job: the content service is asked for its part at once (bridges and executors ask themselves).
      // The forget preview also lists what each part of it is, item by item (forget-items.js; read-only, the forget itself is unchanged).
      if (req.url === '/memory/forget-preview') value = forgetPreviewItems(authority, body);
      else if (Object.hasOwn(memoryActions, req.url)) { value = authority[memoryActions[req.url]](body); if (req.url === '/memory/forget') onForget(); }
      else if (req.url === '/world/pause') {
        object(body, ['paused', 'expectedRevision']);
        if (body.paused === false && authority.cleanupPending().length) throw Object.assign(new Error('Complete controlled cleanup before resuming'), { statusCode: 409, code: 'CONFLICT' });
        value = authority.setWorldPaused(body);
        if (!value.paused) onResume();
        else if (modelControl) await modelControl('/cancel', {}, req.headers.authorization);
      } else if (req.url === '/people/attach') {
        // One account of a channel is the same human as a person already known. Only here: no bridge can do this.
        value = authority.attachAccount(object(body, ['capabilityId', 'actorId', 'streamId', 'personId', 'move']));
      } else if (req.url === '/people/merge') {
        // One person is the same human as another: `from` is folded into `into` (labels as the console shows them).
        object(body, ['from', 'into']);
        value = authority.mergePeople(mergeParties(body.from, body.into));
      } else if (req.url === '/people/merge/undo') {
        // The newest merge, named by its id as the console listed it.
        value = authority.undoPersonMerge(object(body, ['id']));
      } else if ((req.url === '/groups/enable' || req.url === '/groups/disable') && body?.capabilityId === 'wechat') {
        // A WeChat group, named by the WeChat bridge's opaque code for it. Enabling needs no pause and sends nothing;
        // before it the bridge says that its driver showed the group lately and, when the screen says how large it
        // is, that it is not too large. Whether the owner is in it cannot be read off the screen: the operator answers
        // for that when confirming.
        object(body, ['capabilityId', 'groupId']);
        if (!wechatCode(body.groupId)) throw Object.assign(new Error('Invalid group'), { statusCode: 400, code: 'INVALID_REQUEST' });
        if (!wechatControl) throw Object.assign(new Error('WeChat unavailable'), { statusCode: 503 });
        const streamId = `wechat:group:${body.groupId}`;
        if (req.url === '/groups/enable') {
          const check = await wechatControl('/wechat/groups/check', { groupId: body.groupId }, req.headers.authorization);
          if (check?.seen !== true) throw refuse('not_in_group');
          if (check.memberCount !== null && (!Number.isSafeInteger(check.memberCount) || !Number.isSafeInteger(check.maxMembers) || check.memberCount > check.maxMembers)) throw refuse('too_large');
          authority.enableGroup({ capabilityId: 'wechat', streamId });
        } else authority.disableGroup({ capabilityId: 'wechat', streamId });
        await wechatControl('/wechat/groups/refresh', {}, req.headers.authorization).catch(() => null);
        value = await groupListing(req.headers.authorization);
      } else if (req.url === '/groups/enable' || req.url === '/groups/disable') {
        // She starts (or stops) listening in one QQ group. The operator names the group as the console lists it; the
        // conversation's own name is put together here from the account the bridge is logged in as, like the owner's
        // private conversation. Enabling needs no pause and sends nothing; before it the bridge says that she is in
        // the group, that the owner is in it too, and that it is not too large.
        object(body, ['capabilityId', 'groupId']);
        if (body.capabilityId !== 'qq' || !groupId(body.groupId)) throw Object.assign(new Error('Invalid group'), { statusCode: 400, code: 'INVALID_REQUEST' });
        if (!qqControl) throw Object.assign(new Error('QQ unavailable'), { statusCode: 503 });
        const { expectedSelfId } = await qqControl('/qq/identity', undefined, req.headers.authorization);
        if (!groupId(expectedSelfId)) throw refuse('not_logged_in');
        const streamId = `qq:${expectedSelfId}:group:${body.groupId}`;
        if (req.url === '/groups/enable') {
          const check = await qqControl('/qq/groups/check', { groupId: body.groupId }, req.headers.authorization);
          if (check?.selfId !== expectedSelfId || check.inGroup !== true) throw refuse('not_in_group');
          if (check.ownerInGroup !== true) throw refuse('owner_absent');
          if (!Number.isSafeInteger(check.memberCount) || !Number.isSafeInteger(check.maxMembers) || check.memberCount > check.maxMembers) throw refuse('too_large');
          authority.enableGroup({ capabilityId: 'qq', streamId });
        } else authority.disableGroup({ capabilityId: 'qq', streamId });
        // The bridge hears of it at once (otherwise on its next round); its answer is not waited on for the result.
        await qqControl('/qq/groups/refresh', {}, req.headers.authorization).catch(() => null);
        value = await groupListing(req.headers.authorization);
      } else if (req.url === '/groups/settings') {
        // The other names she answers to in a group. Applies when the bridge next reads its list.
        authority.setGroupSettings(object(body, ['callNames']));
        if (qqControl) await qqControl('/qq/groups/refresh', {}, req.headers.authorization).catch(() => null);
        if (wechatControl) await wechatControl('/wechat/groups/refresh', {}, req.headers.authorization).catch(() => null);
        value = await groupListing(req.headers.authorization);
      } else if (req.url === '/initiative/poke') {
        // "Try it on me": the body is empty, so the request can only ever be about the owner's own conversation.
        value = authority.initiationPoke(object(body, []));
      } else if (req.url === '/jobs/cancel') {
        object(body, ['id']);
        if (typeof body.id !== 'string' || !/^job:[a-f0-9-]{36}$/.test(body.id)) throw Object.assign(new Error('Invalid job'), { statusCode: 400, code: 'INVALID_REQUEST' });
        if (!contentJobs) throw Object.assign(new Error('Content runtime unavailable'), { statusCode: 503 });
        value = await contentJobs({ action: 'cancel', id: body.id });
      } else if (req.url === '/memory/diary/trigger' && allowDiaryTrigger === true) {
        // Staging and tests only (private configuration `operator.allowDiaryTrigger`; no prepare script of a release
        // writes it): the running day's diaries are written now instead of after the day has ended.
        value = authority.diaryTrigger(object(body, []));
      } else if (req.url === '/memory/reflection/trigger' && allowDiaryTrigger === true) {
        // Staging and tests only, under the same switch: the running day is reflected on now.
        value = authority.reflectionTrigger(object(body, []));
      } else if (req.url === '/memory/relations/trigger' && allowDiaryTrigger === true) {
        // Staging and tests only, under the same switch: the relations of the running day are looked for now.
        value = authority.relationsTrigger(object(body, []));
      } else if (req.url === '/memory/portrait/trigger' && allowDiaryTrigger === true) {
        // Staging and tests only, under the same switch: the portraits of the running day are written now.
        value = authority.portraitTrigger(object(body, []));
      } else if (req.url === '/conversation/settings') {
        // Whether everyday chat thinks (runs she starts herself think regardless) and how many lines of the person make
        // a private conversation lively (zestMessages), whether retrieval also asks by the earlier lines (recentTurns), whether
        // the executor offers the unified memory tools (unifiedRecall).
        // Applies from the next run on.
        value = authority.setConversationSettings(object(body, ['chatThinking', 'zestMessages', 'recentTurns', 'unifiedRecall']));
      } else if (req.url === '/memory/settings') {
        // Whether consolidation maintains this person's items by id and revises their portrait (on unless turned off;
        // kept for one release). Applies from the next batch on.
        value = authority.setMemorySettings(object(body, ['maintainById']));
      } else if (req.url === '/initiative/settings') {
        value = authority.initiationSettings(object(body, ['wake', 'reach', 'followup']));
      } else if (req.url === '/initiative/wake') {
        // "Wake now": the body is empty; every rule of a wake-up still applies when the bridge next asks.
        value = authority.initiativeWake(object(body, []));
      } else if (req.url === '/workspace/clear') {
        // Clear her workspace: the body is empty; done by the executor at her next wake-up or work time.
        value = authority.workspaceClearRequest(object(body, []));
      } else if (req.url === '/initiative/sleep/wake') {
        // "Wake her up": ends this night only (her night, not a switch); the body is empty.
        value = authority.sleepWake(object(body, []));
      } else if (req.url === '/spend/settings') {
        object(body, ['dailyCapYuan']);
        if (!modelControl) throw Object.assign(new Error('Model unavailable'), { statusCode: 503 });
        value = await modelControl('/spend/settings', body, req.headers.authorization);
      } else if (req.url === '/providers/key' || req.url === '/providers/clear') {
        object(body, req.url === '/providers/key' ? ['provider', 'apiKey'] : ['provider']);
        if (!modelControl) throw Object.assign(new Error('Model unavailable'), { statusCode: 503 });
        value = await modelControl(req.url, body, req.headers.authorization);
      } else if (req.url === '/model' || req.url === '/model/test') {
        object(body, req.url === '/model' ? ['model', 'apiKey'] : []);
        if (!modelControl) throw Object.assign(new Error('Model unavailable'), { statusCode: 503 });
        value = await modelControl(req.url, body, req.headers.authorization);
      } else if (req.url === '/qq') {
        object(body, ['allowedCallerUID']);
        if (!qqControl) throw Object.assign(new Error('QQ unavailable'), { statusCode: 503 });
        if (!authority.worldStatus().paused || typeof body.allowedCallerUID !== 'string' || !/^[1-9]\d{0,19}$/.test(body.allowedCallerUID)) throw Object.assign(new Error('QQ configuration requires pause'), { statusCode: 409 });
        const { expectedSelfId } = await qqControl('/qq/identity', undefined, req.headers.authorization);
        if (!/^[1-9]\d{0,19}$/.test(expectedSelfId || '') || expectedSelfId === body.allowedCallerUID) throw Object.assign(new Error('Complete bot login and use a different caller'), { statusCode: 409 });
        authority.bindActor({ capabilityId: 'qq', externalActorId: `qq:${expectedSelfId}:user:${body.allowedCallerUID}`, personId: 'person:owner' });
        authority.bindStream({ capabilityId: 'qq', streamId: `qq:${expectedSelfId}:private:${body.allowedCallerUID}`, personId: 'person:owner', audience: 'private' });
        value = await qqControl('/qq', { expectedSelfId, allowedCallerUID: body.allowedCallerUID }, req.headers.authorization);
      } else if (req.url === '/wechat') {
        // The owner's own WeChat conversation, as on QQ: only while paused; the account is the remark code the owner has
        // as a friend of her WeChat account (the channel declaration's shape). Bound to the owner here, then the bridge
        // is told whose conversation is the owner's.
        object(body, ['ownerAccount']);
        if (!wechatControl) throw Object.assign(new Error('WeChat unavailable'), { statusCode: 503 });
        if (!authority.worldStatus().paused || typeof body.ownerAccount !== 'string' || !new RegExp(channel('wechat').account, 'u').test(body.ownerAccount)) throw Object.assign(new Error('WeChat configuration requires pause'), { statusCode: 409 });
        authority.bindActor({ capabilityId: 'wechat', externalActorId: `wechat:user:${body.ownerAccount}`, personId: 'person:owner' });
        authority.bindStream({ capabilityId: 'wechat', streamId: `wechat:private:${body.ownerAccount}`, personId: 'person:owner', audience: 'private' });
        value = await wechatControl('/wechat', { ownerAccount: body.ownerAccount }, req.headers.authorization);
      } else if (req.url === '/persona' || req.url === '/persona/preview') {
        object(body, req.url === '/persona' ? ['entityId', 'expectedRevision', 'patch'] : ['entityId', 'patch']);
        object(body.patch, Object.keys(DEFAULT_PERSONA));
        value = req.url === '/persona' ? authority.revisePersona({ ...body, reason: 'Explicit world console edit' }) : authority.previewPersona(body);
      } else if (req.url === '/persona/cards') {
        value = authority.createPersonaCard(object(body, ['entityId', 'title', 'tags', 'summary', 'copyFrom']));
      } else if (req.url === '/persona/cards/update') {
        object(body, ['entityId', 'id', 'title', 'tags', 'summary', 'patch', 'expectedRevision']);
        if (body.patch !== undefined) object(body.patch, Object.keys(DEFAULT_PERSONA));
        value = authority.updatePersonaCard({ ...body, reason: 'Explicit world console edit' });
      } else if (req.url === '/persona/cards/activate') {
        value = authority.activatePersonaCard({ ...object(body, ['entityId', 'id', 'expectedRevision']), reason: 'Explicit world console card switch' });
      } else if (req.url === '/persona/cards/delete') {
        value = authority.deletePersonaCard(object(body, ['entityId', 'id']));
      } else if (req.url === '/persona/inbox/confirm' && personaInboxDir) {
        // After the console wrote the previewed bundle: the file is read again and must still be the one previewed
        // (same sha256), or nothing is recorded and the console shows the new file.
        object(body, ['sha256']);
        const file = readInbox(personaInboxDir);
        if (file.state !== 'ready' || file.sha256 !== body.sha256) throw Object.assign(new Error('Inbox changed'), { statusCode: 409, code: 'CONFLICT', reason: 'inbox_changed' });
        value = authority.markPersonaInboxImported({ sha256: body.sha256 });
      } else { respond(404, { ok: false, error: { code: 'NOT_FOUND', message: 'Unknown console operation' } }); return; }
      respond(200, { ok: true, value });
    } catch (error) {
      const status = [400, 403, 409, 413, 503].includes(error.statusCode) ? error.statusCode : 500;
      // A validation error may name the field and the rule it broke (never the field's content).
      const detail = error.code === 'VALIDATION_ERROR' && error.detail ? { field: error.detail.field, rule: error.detail.rule, ...(error.detail.limit === undefined ? {} : { limit: error.detail.limit }) } : {};
      respond(status, { ok: false, error: { code: ['VALIDATION_ERROR', 'CONFLICT', 'INVALID_REQUEST', 'BODY_TOO_LARGE'].includes(error.code) ? error.code : 'OPERATION_FAILED', message: status === 409 ? 'State changed; refresh before saving' : status === 400 ? 'The operation does not match the field requirements' : 'The operator operation failed', ...detail, ...(typeof error.reason === 'string' && /^[a-z_]{1,32}$/.test(error.reason) ? { reason: error.reason } : {}) } });
    }
  });
  server.requestTimeout = 10000; server.headersTimeout = 5000; server.keepAliveTimeout = 1000;
  return {
    server,
    async start() {
      fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
      if (fs.existsSync(socketPath)) {
        if (!fs.lstatSync(socketPath).isSocket()) throw new Error('Refusing non-socket operator target');
        // Authority's exclusive DB lease has already ruled out another writer.
        fs.unlinkSync(socketPath);
      }
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, () => { server.off('error', reject); resolve(); }); });
      fs.chmodSync(socketPath, 0o600);
    },
    async close() { server.closeIdleConnections(); await new Promise(resolve => server.close(resolve)); },
  };
}
