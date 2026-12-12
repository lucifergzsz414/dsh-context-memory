import { createHash } from 'node:crypto';
import type { DialogueEvent } from './originals.ts';
import type { FactRecord, FactValidity, FactView, LedgerEntry, SourceVersion } from './memory-contracts.ts';

export function sourceVersion(sessionId: string, event: DialogueEvent): SourceVersion {
  return {sessionId, seq: event.seq, sha256: createHash('sha256').update(JSON.stringify(event)).digest('hex')};
}

/** Structural currency only: this does not certify the meaning or truth of a claim. */
export function factValidity(input: {sourceMatches: boolean; superseded: boolean; cancelled: boolean}): FactValidity {
  const state = !input.sourceMatches ? 'source_changed' : input.superseded ? 'superseded'
    : input.cancelled ? 'cancelled' : 'current';
  return {state, eligible: state === 'current'};
}

/** One policy for both the current selection and explicitly annotated historical records. */
export function buildFactView(entries: readonly LedgerEntry[], complete: boolean,
  mode: 'current' | 'history', onlyEventId?: string): FactView {
  const facts: FactRecord[] = [];
  // Scanning backwards gives the immediate successor before we emit a fact.
  // The undefined key is the event status, distinct from an attribute named "status".
  const newer = new Map<string, Map<string | undefined, number>>();
  const cancelled = new Set<string>();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    const effect = entry.effect;
    if (!effect || effect.kind === 'unchanged') continue;
    const {eventId} = effect;
    if (onlyEventId !== undefined && eventId !== onlyEventId) continue;
    if (mode === 'current' && cancelled.has(eventId)) continue;
    const fields = newer.get(eventId) ?? new Map<string | undefined, number>();
    newer.set(eventId, fields);
    const add = (key: string | undefined, value: string) => {
      const supersededBy = fields.get(key) ?? null;
      fields.set(key, entry.revision);
      const validity = factValidity({sourceMatches: complete, superseded: supersededBy !== null,
        cancelled: key !== undefined && cancelled.has(eventId)});
      if (mode === 'current' && !validity.eligible) return;
      facts.push({eventId, kind: key === undefined ? 'status' : 'attribute', key: key ?? 'status', value,
        recordRevision: entry.revision, supersededBy, evidence: entry.evidence, sourceVersions: entry.sourceVersions, validity});
    };
    if (effect.kind === 'cancel') {
      cancelled.add(eventId);
      add(undefined, 'cancelled');
    } else if (effect.kind === 'create' || effect.kind === 'set') {
      const attributes = effect.kind === 'create' ? effect.attributes : effect.changes;
      for (const [key, value] of Object.entries(attributes).reverse()) add(key, value);
      if (effect.kind === 'create') add(undefined, 'active');
    }
  }
  return {ledgerRevision: entries.length, mode, facts: facts.reverse(),
    completeness: {status: complete ? 'complete' : 'partial', scope: 'registered_sources'}};
}
