import { ceilingLine } from '../../authority/src/ceilings.js';

/** The ceilings this worker reached in one run (authority/src/ceilings.js): `hits` is `[{name, numbers}]`. Each gets
 * one line of this process's log (the name and its numbers, never any text) and is reported to Authority by name over
 * the maintenance credential. A report that fails changes nothing. */
export async function reportCeilings(authority, hits, log = line => process.stderr.write(line + '\n')) {
  for (const { name, numbers } of hits) {
    try { log(ceilingLine(name, numbers)); } catch {}
    try { await authority.maintenanceCeilingHit({ name }); } catch {}
  }
}
