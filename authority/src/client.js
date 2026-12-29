import http from 'node:http';
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute } from 'node:path';

const fail = code => Object.assign(new Error(code), { code });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const text = (value, max = 256) => typeof value === 'string' && value.length > 0 && value.length <= max;
/** The memory tools' optional `windowFromAt` (ms). */
const windowFrom = value => value.windowFromAt === undefined || Number.isSafeInteger(value.windowFromAt) && value.windowFromAt >= 0;
function closed(value, allowed, required) {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key)) || required.some(key => !Object.hasOwn(value, key))) throw fail('INVALID_REQUEST');
}

/** Bytes of one answer that hands the memory worker material and the persona: up to about 20000 characters, mostly
 * Chinese (3 bytes each), more than the client's own default takes. */
const WORK_BYTES = 128 * 1024;

/** Capability-only HTTP/UDS face. No arbitrary route, admin, engine or DB access. */
export class AuthorityClient {
  #socketPath; #tokenFile; #timeoutMs; #maxResponseBytes;
  constructor({ socketPath, tokenFile, timeoutMs = 2000, maxResponseBytes = 32768 }) {
    if (!text(socketPath, 4096) || !isAbsolute(socketPath) || !text(tokenFile, 4096) || !isAbsolute(tokenFile) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000 || !Number.isInteger(maxResponseBytes) || maxResponseBytes < 128 || maxResponseBytes > 65536) throw fail('INVALID_CONFIG');
    this.#socketPath = socketPath;
    this.#tokenFile = tokenFile;
    this.#timeoutMs = timeoutMs;
    this.#maxResponseBytes = maxResponseBytes;
  }
  health() { return this.#request('GET', '/v1/health'); }
  async observe(value) {
    closed(value, ['eventId', 'streamId', 'actorId', 'role', 'text', 'at', 'origin', 'confidence', 'transcript'], ['eventId', 'streamId', 'actorId', 'role', 'text', 'at']);
    if (value.origin !== undefined && !['attachment', 'screen-ocr'].includes(value.origin)) throw fail('INVALID_REQUEST');
    if (value.confidence !== undefined && (value.origin !== 'screen-ocr' || typeof value.confidence !== 'number' || !(value.confidence >= 0 && value.confidence <= 1))) throw fail('INVALID_REQUEST');
    if (value.transcript !== undefined && (value.transcript !== true || value.origin !== 'attachment' || value.role !== 'user')) throw fail('INVALID_REQUEST');
    if (![value.eventId, value.streamId, value.actorId].every(v => text(v)) || !['user', 'assistant', 'external'].includes(value.role) || !text(value.text, 16000) || !Number.isSafeInteger(value.at) || value.at < 0) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/observations', value);
  }
  /** A conversation channel's credential, for a private message of the person: kept for her morning while she is
   * asleep (`{asleep:true, observationId, ...}`, as `observe` answers), or nothing written (`{asleep:false}`). */
  async asleepObserve(value) {
    closed(value, ['eventId', 'streamId', 'actorId', 'role', 'text', 'at', 'origin', 'confidence', 'transcript'], ['eventId', 'streamId', 'actorId', 'role', 'text', 'at']);
    if (value.origin !== undefined && !['attachment', 'screen-ocr'].includes(value.origin)) throw fail('INVALID_REQUEST');
    if (value.confidence !== undefined && (value.origin !== 'screen-ocr' || typeof value.confidence !== 'number' || !(value.confidence >= 0 && value.confidence <= 1))) throw fail('INVALID_REQUEST');
    if (value.transcript !== undefined && (value.transcript !== true || value.origin !== 'attachment' || value.role !== 'user')) throw fail('INVALID_REQUEST');
    if (![value.eventId, value.streamId, value.actorId].every(v => text(v)) || value.role !== 'user' || !text(value.text, 16000) || !Number.isSafeInteger(value.at) || value.at < 0) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/sleep/observe', value);
  }
  /** A conversation channel's credential: is she asleep now (`{asleep}`)? */
  sleepState() { return this.#request('POST', '/v1/sleep/state', {}); }
  async submit(value) {
    closed(value, ['proposalId', 'observationId', 'type', 'payload'], ['proposalId', 'observationId', 'type', 'payload']);
    if (![value.proposalId, value.observationId, value.type].every(v => text(v)) || !object(value.payload)) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/proposals', value);
  }
  async getReceipt(id) {
    if (!text(id)) throw fail('INVALID_REQUEST');
    return this.#request('GET', `/v1/receipts/${encodeURIComponent(id)}`);
  }
  async context(value) {
    closed(value, ['streamId', 'query', 'recent', 'budgetChars', 'exclude', 'profile', 'selfDoc', 'windowFromAt'], ['streamId']);
    if (value.recent !== undefined && (!Array.isArray(value.recent) || value.recent.length > 4 || !value.recent.every(line => typeof line === 'string' && line.trim() && line.length <= 512))) throw fail('INVALID_REQUEST');
    if (value.windowFromAt !== undefined && (!Number.isSafeInteger(value.windowFromAt) || value.windowFromAt < 0)) throw fail('INVALID_REQUEST');
    if (!text(value.streamId) || (value.query !== undefined && (typeof value.query !== 'string' || value.query.length > 512)) || (value.budgetChars !== undefined && (!Number.isInteger(value.budgetChars) || value.budgetChars < 1 || value.budgetChars > 4000))) throw fail('INVALID_REQUEST');
    if (value.profile !== undefined && typeof value.profile !== 'boolean') throw fail('INVALID_REQUEST');
    if (value.selfDoc !== undefined && typeof value.selfDoc !== 'boolean') throw fail('INVALID_REQUEST');
    if (value.exclude !== undefined && (!Array.isArray(value.exclude) || value.exclude.length > 256 || !value.exclude.every(id => text(id)))) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/context', value);
  }
  async memorySearch(value) {
    closed(value, ['streamId', 'query', 'limit', 'budgetChars', 'windowFromAt'], ['streamId', 'query']);
    if (!windowFrom(value)) throw fail('INVALID_REQUEST');
    if (!text(value.streamId) || typeof value.query !== 'string' || value.query.length > 2000 || (value.limit !== undefined && (!Number.isInteger(value.limit) || value.limit < 1 || value.limit > 32)) || (value.budgetChars !== undefined && (!Number.isInteger(value.budgetChars) || value.budgetChars < 0 || value.budgetChars > 2400))) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/memory/search', value);
  }
  async memoryRead(value) {
    closed(value, ['streamId', 'id', 'windowFromAt'], ['streamId', 'id']);
    if (!text(value.streamId) || !text(value.id) || !windowFrom(value)) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/memory/read', value);
  }
  async memoryRecall(value) {
    closed(value, ['streamId', 'fromAt', 'toAt', 'limit', 'budgetChars', 'windowFromAt'], ['streamId', 'fromAt', 'toAt']);
    if (!windowFrom(value)) throw fail('INVALID_REQUEST');
    if (!text(value.streamId) || !Number.isSafeInteger(value.fromAt) || !Number.isSafeInteger(value.toAt) || value.fromAt < 0 || value.toAt < value.fromAt) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/memory/recall', value);
  }
  /** The conversation's `remember` with a target (Authority memoryMaintain): `{status, id|reason}`. On a message of the
   * person (`observationId`), or, in a turn of a timed intent, on the request that turn is for (`requestId`). */
  async memoryMaintain(value) {
    closed(value, ['streamId', 'op', 'target', 'targets', 'observationId', 'value', 'key', 'quote', 'aliases', 'at', 'repeat', 'night', 'quiet', 'requestId', 'progress'], ['streamId', 'op']);
    if ((value.requestId === undefined) === (value.observationId === undefined)) throw fail('INVALID_REQUEST');
    if (!text(value.streamId) || !text(value.requestId ?? value.observationId) || value.progress !== undefined && (typeof value.progress !== 'string' || value.progress.length > 2000) || value.quiet !== undefined && typeof value.quiet !== 'boolean' || !['confirm', 'update', 'merge', 'fade', 'settle'].includes(value.op)) throw fail('INVALID_REQUEST');
    // A new time for an intent (`update`): a Beijing time, how it repeats, her choice for her night.
    if (['at', 'repeat', 'night'].some(key => value[key] !== undefined && (typeof value[key] !== 'string' || value[key].length > 40))) throw fail('INVALID_REQUEST');
    if (value.op === 'merge' ? !Array.isArray(value.targets) || value.targets.length > 8 || !value.targets.every(id => text(id)) || value.target !== undefined : !text(value.target) || value.targets !== undefined) throw fail('INVALID_REQUEST');
    for (const key of ['value', 'key', 'quote']) if (value[key] !== undefined && (typeof value[key] !== 'string' || value[key].length > 2000)) throw fail('INVALID_REQUEST');
    if (value.aliases !== undefined && (!Array.isArray(value.aliases) || value.aliases.length > 6 || !value.aliases.every(word => typeof word === 'string' && word.length <= 64))) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/memory/maintain', value);
  }
  async admitPerson(value) {
    closed(value, ['uid', 'actorId', 'streamId'], ['uid', 'actorId', 'streamId']);
    if (![value.uid, value.actorId, value.streamId].every(item => typeof item === 'string' && item && item.length <= 128)) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/people/admit', value);
  }
  /** A conversation channel's credential: the person of this private conversation asked for their diary passcode.
   * `{listed:true,code}` (a new passcode; the caller sends it and keeps it nowhere) or `{listed:false}`. */
  /** A conversation channel's credential: the group conversations of that channel she listens in (`groups`, each a
   * `streamId`) and the names she answers to there (`callNames`). */
  groups() { return this.#request('POST', '/v1/groups', {}); }
  /** The channel's bridge reports who is in one of those groups (`complete`: the whole roster, otherwise accounts that
   * are speaking now); the answer gives each reported account's member label. */
  async syncGroupMembers(value) {
    closed(value, ['streamId', 'members', 'complete'], ['streamId', 'members', 'complete']);
    if (!text(value.streamId) || typeof value.complete !== 'boolean' || !Array.isArray(value.members) || value.members.some(member => !object(member) || !text(member.actorId))) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/groups/members', value);
  }
  async diaryCode(value) {
    closed(value, ['streamId'], ['streamId']);
    if (!text(value.streamId)) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/diary/code', value);
  }
  /** A conversation channel's credential: the next run she starts herself, as Authority chose it, or `initiation: null` with a reason. */
  initiationNext(value = {}) {
    // `busy`: this channel's bridge has turns queued or running (it only holds back her own wake-up). `merge`: the
    // bridge can run one turn for several things of one conversation (an initiation with `jobRefs`).
    closed(value, ['busy', 'merge'], []);
    if (value.busy !== undefined && typeof value.busy !== 'boolean') throw fail('INVALID_REQUEST');
    if (value.merge !== undefined && typeof value.merge !== 'boolean') throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/initiations/next', value);
  }
  /** A conversation channel's credential, from inside her private wake-up on that channel (the executor's tool
   * `companion_self`): a mood, a note, and whom she wants to reach out to (`reach`: at most two `{label,reason}`). Each
   * text and each reach entry comes back `accepted` or `rejected:<reason>`. */
  async selfRecord(value) {
    // `work`: she asks for time in her workspace (a wake-up only). `workspace`: what her workspace holds, reported by the
    // executor from inside her work time (sizes, names and times; never a file's text). `workspaceCleared`: what the
    // executor removed for a clear the operator asked for (`{files,dirs,failed?}`), from the run that carried it.
    // `timer`: one of her own timers set, changed or cancelled (`{ref?,text?,at?,repeat?,night?,cancel?}`, a wake-up only).
    closed(value, ['streamId', 'mood', 'note', 'reach', 'activity', 'activityResult', 'work', 'workspace', 'workspaceCleared', 'timer'], ['streamId']);
    if (!text(value.streamId) || ['mood', 'note'].some(key => value[key] !== undefined && typeof value[key] !== 'string') || value.work !== undefined && value.work !== true) throw fail('INVALID_REQUEST');
    if (['activity', 'activityResult', 'workspace', 'workspaceCleared', 'timer'].some(key => value[key] !== undefined && (value[key] === null || typeof value[key] !== 'object' || Array.isArray(value[key])))) throw fail('INVALID_REQUEST');
    if (value.reach !== undefined && (!Array.isArray(value.reach) || value.reach.length > 2 || value.reach.some(item => item === null || typeof item !== 'object' || typeof item.label !== 'string' || typeof item.reason !== 'string' || item.about !== undefined && typeof item.about !== 'string'))) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/self', value);
  }
  /** A conversation channel's credential, as an ordinary turn of this conversation begins: a finished background job of it that
   * the person was not told about yet, handed out to ride on this turn, or `initiation: null`. */
  async initiationCarry(value) {
    // `night`: this bridge can put the messages of her night before the person's new ones (a morning request).
    closed(value, ['streamId', 'night'], ['streamId']);
    if (!text(value.streamId) || value.night !== undefined && typeof value.night !== 'boolean') throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/initiations/carry', value);
  }
  /** A conversation channel's credential: the day's cap (`kind`: `budget_exhausted`) stopped a turn in this
   * conversation of the channel. Authority tells the owner once a day; the answer is only `{recorded}`. */
  async limitsHit(value) {
    closed(value, ['streamId', 'kind'], ['streamId', 'kind']);
    if (!text(value.streamId) || value.kind !== 'budget_exhausted') throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/limits/hit', value);
  }
  /** A channel's credential (bridge or executor): a fixed ceiling it reached (authority/src/ceilings.js), by name only. */
  async ceilingHit(value) {
    closed(value, ['name'], ['name']);
    if (!text(value.name, 64)) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/ceilings/hit', value);
  }
  /** The memory worker's credential: a fixed ceiling it reached, by name only. */
  async maintenanceCeilingHit(value) {
    closed(value, ['name'], ['name']);
    if (!text(value.name, 64)) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/maintenance/ceilings/hit', value);
  }
  /** A conversation channel's credential, before a turn of one of its conversations: `{granted:true, leaseId, ttlMs}`
   * (leaseId null for a group conversation, which takes no lease) or `{granted:false, retryAfterMs}` while the same
   * person has a turn under way elsewhere. */
  async turnBegin(value) {
    closed(value, ['streamId', 'requestId'], ['streamId', 'requestId']);
    if (!text(value.streamId) || !text(value.requestId)) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/turns/begin', value);
  }
  /** The lease is still needed: `{renewed}`. */
  async turnRenew(value) {
    closed(value, ['leaseId'], ['leaseId']);
    if (!text(value.leaseId, 64)) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/turns/renew', value);
  }
  /** The turn has ended: `{released}` (the same lease again: false). */
  async turnEnd(value) {
    closed(value, ['leaseId'], ['leaseId']);
    if (!text(value.leaseId, 64)) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/turns/end', value);
  }
  async initiationAck(value) {
    closed(value, ['id', 'outcome'], ['id', 'outcome']);
    if (!text(value.id) || !text(value.outcome, 64)) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/initiations/ack', value);
  }
  /** A conversation channel's credential, as that channel's bridge or executor (`party`): the oldest cleanup job
   * this party has not confirmed, cut down to this channel (`{ job }`, or `job: null`). A job may name many
   * messages, so this one answer may be larger than the others. */
  async cleanupNext(value) {
    closed(value, ['party'], ['party']);
    if (!['bridge', 'executor'].includes(value.party)) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/cleanup/next', value, 4 * 1024 * 1024);
  }
  /** The same party, once its own files of that job are gone (`report`: its counts, numbers only). */
  async cleanupAck(value) {
    closed(value, ['id', 'memoryEpoch', 'party', 'report'], ['id', 'memoryEpoch', 'party']);
    if (!text(value.id) || !Number.isSafeInteger(value.memoryEpoch) || !['bridge', 'executor'].includes(value.party) || value.report !== undefined && !object(value.report)) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/cleanup/ack', value);
  }
  /** Maintenance credential: the next consolidation batch Authority chose, or `task: null` with a reason. The three
   * answers that carry the persona have a bound of their own (WORK_BYTES). */
  consolidationNext() { return this.#request('POST', '/v1/maintenance/consolidation/next', {}, WORK_BYTES); }
  async consolidationCommit(value) {
    closed(value, ['taskId', 'outcome', 'digest', 'facts', 'intents', 'ops', 'portrait'], ['taskId', 'outcome']);
    if (!text(value.taskId) || !['ok', 'invalid', 'deferred'].includes(value.outcome)) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/maintenance/consolidation/commit', value);
  }
  /** Maintenance credential: the day Authority wants her diary written for, or `task: null` with a reason. */
  diaryNext() { return this.#request('POST', '/v1/maintenance/diary/next', {}, WORK_BYTES); }
  async diaryCommit(value) {
    closed(value, ['taskId', 'outcome', 'private', 'open', 'usedIds'], ['taskId', 'outcome']);
    if (!text(value.taskId) || !['ok', 'invalid', 'deferred'].includes(value.outcome)) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/maintenance/diary/commit', value);
  }
  /** Maintenance credential: the night Authority wants her reflection made for, or `task: null` with a reason. */
  reflectionNext() { return this.#request('POST', '/v1/maintenance/reflection/next', {}, WORK_BYTES); }
  /** Maintenance credential: the next summary of the earlier messages of a night to make, or `task: null`. */
  nightNext() { return this.#request('POST', '/v1/maintenance/night/next', {}); }
  async nightCommit(value) {
    closed(value, ['taskId', 'outcome', 'summary'], ['taskId', 'outcome']);
    if (!text(value.taskId) || !['ok', 'invalid', 'deferred'].includes(value.outcome) || value.summary !== undefined && typeof value.summary !== 'string') throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/maintenance/night/commit', value);
  }
  async reflectionCommit(value) {
    closed(value, ['taskId', 'outcome', 'add', 'refresh', 'drop', 'doc', 'docFrom'], ['taskId', 'outcome']);
    if (!text(value.taskId) || !['ok', 'invalid', 'deferred'].includes(value.outcome)) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/maintenance/reflection/commit', value);
  }
  /** Maintenance credential: the night's relations request (relations.js), or `task: null` with a reason. */
  relationsNext() { return this.#request('POST', '/v1/maintenance/relations/next', {}); }
  async relationsCommit(value) {
    closed(value, ['taskId', 'outcome', 'relations', 'remove'], ['taskId', 'outcome']);
    if (!text(value.taskId) || !['ok', 'invalid', 'deferred'].includes(value.outcome)) throw fail('INVALID_REQUEST');
    return this.#request('POST', '/v1/maintenance/relations/commit', value);
  }
  async #request(method, path, value, maxResponseBytes = this.#maxResponseBytes) {
    let body;
    try { body = value === undefined ? undefined : Buffer.from(JSON.stringify(value)); } catch { throw fail('INVALID_REQUEST'); }
    if (body?.length > 32768) throw fail('REQUEST_LIMIT');
    let token;
    try {
      const handle = await open(this.#tokenFile, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        if (!(await handle.stat()).isFile()) throw fail('CREDENTIAL_UNAVAILABLE');
        const buffer = Buffer.alloc(4097);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (bytesRead > 4096) throw fail('CREDENTIAL_UNAVAILABLE');
        token = buffer.subarray(0, bytesRead).toString('utf8').trim();
      } finally { await handle.close(); }
      if (!/^[A-Za-z0-9._~+\/-]{1,4096}={0,2}$/.test(token)) throw fail('CREDENTIAL_UNAVAILABLE');
    } catch { throw fail('CREDENTIAL_UNAVAILABLE'); }
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error); else resolve(result);
      };
      const request = http.request({ socketPath: this.#socketPath, path, method, agent: false, headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json', 'content-length': body.length } : {}) } }, response => {
        const chunks = []; let bytes = 0;
        response.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > maxResponseBytes) { finish(fail('RESPONSE_LIMIT')); response.destroy(); request.destroy(); return; }
          chunks.push(chunk);
        });
        response.on('error', () => finish(fail('TRANSPORT_ERROR')));
        response.on('end', () => {
          if (response.statusCode < 200 || response.statusCode >= 300) { finish(Object.assign(new Error(`Authority request failed (${response.statusCode})`), { code: 'AUTHORITY_REJECTED', status: response.statusCode })); return; }
          try {
            const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (!object(envelope) || envelope.ok !== true || !Object.hasOwn(envelope, 'value') || Object.keys(envelope).some(key => !['ok', 'value'].includes(key))) throw fail('INVALID_RESPONSE');
            finish(null, envelope.value);
          } catch { finish(fail('INVALID_RESPONSE')); }
        });
      });
      const timer = setTimeout(() => { finish(fail('TIMEOUT')); request.destroy(); }, this.#timeoutMs);
      request.on('error', () => finish(fail('TRANSPORT_ERROR')));
      request.end(body);
    });
  }
}
