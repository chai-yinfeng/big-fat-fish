/** The reserved person her own conversation (her private wake-up, wake.js) is bound to. It is nobody: no account is
 * ever bound to it, and no operator binding may name it. */
export const SELF_PERSON = 'person:self';
export class AuthorityError extends Error {
  /** `detail` ({ field, rule, limit? }): which field broke which rule, for the console; never the field's content. */
  constructor(code, message, statusCode = 400, detail) {
    super(message); this.name = 'AuthorityError'; this.code = code; this.statusCode = statusCode;
    if (detail) this.detail = detail;
  }
}
export function fail(code, message, statusCode = 400, detail) { throw new AuthorityError(code, message, statusCode, detail); }
export function closed(value, allowed, required = allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail('VALIDATION_ERROR', 'Expected a plain object');
  if (Reflect.ownKeys(value).some(key => typeof key !== 'string' || !allowed.includes(key)) || required.some(key => !Object.hasOwn(value, key))) fail('VALIDATION_ERROR', 'Unexpected or missing fields');
  for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value))) if (!Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) fail('VALIDATION_ERROR', 'Expected enumerable JSON data fields');
  return value;
}
export function text(value, max = 256, empty = false) {
  if (typeof value !== 'string' || value.length > max || (!empty && !value.trim()) || value.includes('\0')) fail('VALIDATION_ERROR', 'Invalid string length or type');
  return value;
}
export function identifier(value) {
  text(value); if (/[\u0000-\u001f\u007f]/u.test(value)) fail('VALIDATION_ERROR', 'Invalid identifier'); return value;
}
export function integer(value, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail('VALIDATION_ERROR', 'Invalid integer range'); return value;
}
export function enumeration(value, values) {
  if (!values.includes(value)) fail('VALIDATION_ERROR', 'Unsupported enum value'); return value;
}
export function jsonValue(value, depth = 0, budget = { nodes: 0, chars: 0 }) {
  budget.nodes += 1;
  if (depth > 6 || budget.nodes > 1000) fail('VALIDATION_ERROR', 'JSON complexity exceeds limit');
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'string') { text(value, 24000, true); budget.chars += value.length; if (budget.chars > 24000) fail('VALIDATION_ERROR', 'JSON text exceeds limit'); return; }
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (!value || typeof value !== 'object') fail('VALIDATION_ERROR', 'Expected JSON data');
  if (Array.isArray(value)) {
    if (value.length > 100 || Reflect.ownKeys(value).length !== value.length + 1) fail('VALIDATION_ERROR', 'Invalid JSON array');
    for (let i = 0; i < value.length; i++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
      if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) fail('VALIDATION_ERROR', 'Invalid JSON array data');
      jsonValue(descriptor.value, depth + 1, budget);
    }
  } else {
    const keys = Object.keys(value); if (keys.length > 100) fail('VALIDATION_ERROR', 'JSON object exceeds limit');
    closed(value, keys); for (const key of keys) jsonValue(value[key], depth + 1, budget);
  }
}
export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}
/** The policy a stored or configured name stands for. `learning.v1` is what `health.v1` was called while it could also
 * keep learning notes: the `health` capability of an installation from before the change has the old name in its private
 * configuration and in its `capabilities` row. Both are left as they are, because an earlier release knows only the old
 * name and refuses to start when the row and the configuration differ. This is the one place that knows the old name.
 * Remove it once production's configuration and row say `health.v1` and no release that knows only `learning.v1` is kept
 * to roll back to. */
export const policyName = name => name === 'learning.v1' ? 'health.v1' : name;
export function capability(store, id) {
  identifier(id);
  const result = store.db.prepare('SELECT * FROM capabilities WHERE id=?').get(id);
  if (!result) fail('FORBIDDEN', 'Unknown capability', 403);
  return { ...result, policy: policyName(result.policy) };
}
/** A group conversation is bound to an opaque scope key, never to a person: `group:<streamId>`. The prefix is
 * reserved: no account and no private conversation is ever bound to a name that starts with it. */
export const GROUP_PREFIX = 'group:';
export const groupKey = streamId => GROUP_PREFIX + streamId;
/** The switch of a group conversation, `{ enabled }`, or undefined when this conversation never had one (a `shared`
 * binding from before groups keeps what it always was: it reads public material and nothing is written from it). */
export function groupFlag(store, capabilityId, streamId) {
  if (!store.groups) return undefined;
  const row = store.db.prepare('SELECT enabled FROM conversation_flags WHERE capability_id=? AND stream_id=?').get(capabilityId, streamId);
  return row ? { enabled: row.enabled === 1 } : undefined;
}
/** `{ key }` when this conversation is an enabled group (a `shared` stream bound to its own scope key, switched on),
 * otherwise null. */
export function groupScope(store, capabilityId, streamId) {
  if (!groupFlag(store, capabilityId, streamId)?.enabled) return null;
  const stream = store.db.prepare("SELECT person_id AS personId FROM streams WHERE capability_id=? AND stream_id=? AND audience='shared'").get(capabilityId, streamId);
  return stream?.personId === groupKey(streamId) ? { key: stream.personId } : null;
}
/** In a private conversation an account is confirmed when it is bound to the person the conversation is bound to.
 * In an enabled group it is confirmed when it is a present member of that group; who it is (`subjectPersonId`) is
 * whatever person the account is bound to, or nobody (null). */
export function resolveIdentity(store, capabilityId, observation) {
  const stream = store.db.prepare('SELECT person_id AS personId, audience, entity_id AS entityId FROM streams WHERE capability_id=? AND stream_id=?').get(capabilityId, observation.streamId);
  const actor = store.db.prepare('SELECT person_id AS personId FROM actors WHERE capability_id=? AND actor_id=?').get(capabilityId, observation.actorId);
  const group = stream?.audience === 'shared' ? groupScope(store, capabilityId, observation.streamId) : null;
  if (group) {
    const member = store.db.prepare('SELECT 1 FROM group_members WHERE capability_id=? AND stream_id=? AND actor_id=? AND left_at IS NULL').get(capabilityId, observation.streamId, observation.actorId);
    return { stream, actor, group, subjectPersonId: actor?.personId ?? null, confirmed: member !== undefined };
  }
  return { stream, actor, confirmed: !!stream && !!actor && actor.personId === stream.personId };
}
export function contextScope(store, capabilityId, streamId) {
  const stream = store.db.prepare('SELECT person_id AS personId, audience, entity_id AS entityId FROM streams WHERE capability_id=? AND stream_id=?').get(capabilityId, streamId);
  if (!stream) fail('FORBIDDEN', 'Unbound stream', 403);
  return { audience: stream.audience, personId: stream.personId, entityId: stream.entityId, streamId };
}
