import { randomUUID } from 'node:crypto';

/** How long a turn lease lasts without being renewed. A channel bridge holds one from before a turn of a person's
 * conversation starts until it has ended; it renews it when the turn starts running, before it asks the executor and
 * before each message it sends. The longest stretch between two of those in a normal turn is the executor's run (at
 * most 420 s as the bridges ask for it) followed by planning the reply (a voice reply is synthesized: up to 300 s) and
 * the first message's pause (at most 30 s): about 12.5 minutes. */
export const TURN_LEASE_TTL_MS = 15 * 60000;
/** When a bridge that was refused asks again. */
export const TURN_RETRY_AFTER_MS = 2000;

/** Turn leases: one person, one turn at a time, across every channel. Held only in this process's memory: a restart
 * of Authority forgets them all, and an unrenewed lease lapses after TURN_LEASE_TTL_MS. Keyed by person; a group
 * conversation (nobody's) never takes one. */
export class TurnLeases {
  constructor(clock) { this.clock = clock; this.byPerson = new Map(); this.byId = new Map(); }
  /** `scope`: the conversation as Authority's binding says it is (contextScope). -> {granted, leaseId, ttlMs} or
   * {granted:false, retryAfterMs}. The same conversation of the same channel asking again (its bridge restarted) takes
   * the lease over. */
  begin(capabilityId, scope, requestId) {
    if (scope.audience !== 'private') return { granted: true, leaseId: null, ttlMs: TURN_LEASE_TTL_MS };
    const now = this.clock(), held = this.byPerson.get(scope.personId);
    if (held && held.expiresAt > now && !(held.capabilityId === capabilityId && held.streamId === scope.streamId)) return { granted: false, retryAfterMs: TURN_RETRY_AFTER_MS };
    if (held) this.byId.delete(held.leaseId);
    const lease = { leaseId: randomUUID(), personId: scope.personId, capabilityId, streamId: scope.streamId, requestId, expiresAt: now + TURN_LEASE_TTL_MS };
    this.byPerson.set(lease.personId, lease); this.byId.set(lease.leaseId, lease);
    return { granted: true, leaseId: lease.leaseId, ttlMs: TURN_LEASE_TTL_MS };
  }
  /** The lease of this channel, if it is still the person's (lapsed but not taken by anyone is still theirs). */
  #own(capabilityId, leaseId) {
    const lease = this.byId.get(leaseId);
    return lease && lease.capabilityId === capabilityId && this.byPerson.get(lease.personId) === lease ? lease : null;
  }
  /** -> {renewed, ttlMs?} */
  renew(capabilityId, leaseId) {
    const lease = this.#own(capabilityId, leaseId);
    if (!lease) return { renewed: false };
    lease.expiresAt = this.clock() + TURN_LEASE_TTL_MS;
    return { renewed: true, ttlMs: TURN_LEASE_TTL_MS };
  }
  /** Idempotent. -> {released} */
  end(capabilityId, leaseId) {
    const lease = this.#own(capabilityId, leaseId);
    if (!lease) return { released: false };
    this.byPerson.delete(lease.personId); this.byId.delete(leaseId);
    return { released: true };
  }
}
