import { randomUUID } from 'node:crypto';
import { DEFAULT_ENTITY_ID } from '../src/engine.js';

/** A learning note as an earlier release wrote it: nothing writes one any more, a database may still hold some. An
 * observation of outside material and the note made of it, owned by nobody. Returns the note's ID. */
export function oldLearningNote(a, { capabilityId, streamId, text, source }) {
  const id = randomUUID(), at = a.now(), eventId = `old:${id}`, actorId = 'reader:author';
  const { observationId } = a.observe(capabilityId, { eventId, streamId, actorId, role: 'external', text: source, at });
  a.store.transaction(() => a.store.insertMemory(DEFAULT_ENTITY_ID, 'notes', {
    owner: 'self', visibility: 'private', policy: 'learning.v1', kind: 'learning', text,
    evidence: { observationId, quote: source, role: 'external', actorId, streamId, at },
    id, capabilityId, proposalId: `old:${id}`, revision: a.store.nextRevision(), at,
  }, a.worldStatus().worldNow));
  return id;
}
