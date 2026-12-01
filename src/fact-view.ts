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
  mode: 'current' | 'history'): FactView {
  const facts: Omit<FactRecord, 'validity'>[] = [];
  const latest = new Map<string, Map<string, number>>();
  const cancelled = new Set<string>();
  for (const entry of entries) {
    const effect = entry.effect;
    if (!effect) continue;
    const add = (kind: 'attribute' | 'status', key: string, value: string) => {
      const fields = latest.get(effect.eventId) ?? new Map<string, number>();
      const identity = JSON.stringify([kind, key]);
      const previous = fields.get(identity);
      if (previous !== undefined) facts[previous]!.supersededBy = entry.revision;
      fields.set(identity, facts.length); latest.set(effect.eventId, fields);
      facts.push({eventId: effect.eventId, kind, key, value, recordRevision: entry.revision,
        supersededBy: null, evidence: entry.evidence, sourceVersions: entry.sourceVersions});
    };
    if (effect.kind === 'create') {
      add('status', 'status', 'active');
      for (const [key, value] of Object.entries(effect.attributes)) add('attribute', key, value);
    } else if (effect.kind === 'set') {
      for (const [key, value] of Object.entries(effect.changes)) add('attribute', key, value);
    } else if (effect.kind === 'cancel') {
      cancelled.add(effect.eventId);
      add('status', 'status', 'cancelled');
    }
  }
  const annotated = facts.map(fact => ({...fact, validity: factValidity({
    sourceMatches: complete, superseded: fact.supersededBy !== null,
    cancelled: fact.kind === 'attribute' && cancelled.has(fact.eventId),
  })}));
  return {ledgerRevision: entries.length, mode,
    facts: mode === 'current' ? annotated.filter(f => f.validity.eligible) : annotated,
    completeness: {status: complete ? 'complete' : 'partial', scope: 'registered_sources'}};
}
