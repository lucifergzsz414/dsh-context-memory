import type { EventLedger } from './event-ledger.ts';
import type { ProcessingSnapshot } from './memory-contracts.ts';
import { parseCandidateResponse, parseEventResponse } from './adapter-response.ts';
import { object, text, array, integer } from './experiment-validation.ts';

/** Exact user-origin records, not only records that made it into the derived ledger. */
export function originalMaterials(ledger: EventLedger, throughSeq: number) {
  return ledger.sourceVersionsThrough(throughSeq).flatMap(version => originalMaterial(ledger, version.seq, version) ?? []);
}

export function originalMaterial(ledger: EventLedger, seq: number, version = ledger.sourceVersion(seq)) {
  const event = ledger.source(seq);
  if (event.type === 'user/message' && event.data.source.kind === 'user')
    return {sessionId: ledger.sessionId, seq, version, event: structuredClone(event)};
}
export type OriginalMaterial = ReturnType<typeof originalMaterials>[number];
export function parseOriginalSelection(raw: unknown, snapshot: ProcessingSnapshot, originals: readonly OriginalMaterial[]) {
  const data = object(raw, ['sourceSeqs', 'targets', 'hasMore'], ['completeness']);
  const seqs = array(data.sourceSeqs).map(n => integer(n));
  if (new Set(seqs).size !== seqs.length || seqs.some(seq => !originals.some(o => o.seq === seq))) throw Error('invalid original selection');
  return {selected: seqs.map(seq => originals.find(o => o.seq === seq)!), candidates: parseCandidateResponse({
    snapshot, targets: data.targets, hasMore: data.hasMore,
    ...(Object.hasOwn(data, 'completeness') ? {completeness: data.completeness} : {}),
  })};
}
export function materialBundle(ledger: EventLedger, seq: number, selected: readonly OriginalMaterial[]) {
  const originals = originalMaterials(ledger, seq);
  const current = originals.find(o => o.seq === seq);
  if (!current) throw Error('current source must be a user original');
  const currentFacts = ledger.factView(); const pending = ledger.pending();
  const linkedSeqs = new Set([...currentFacts.facts.flatMap(f => f.evidence.map(e => e.seq)), ...pending.flatMap(p => p.evidence.map(e => e.seq))]);
  const linkedOriginals = originals.filter(o => linkedSeqs.has(o.seq));
  return {current, currentFacts, pending, selectedOriginals: selected, linkedOriginals};
}
export function proposalFromMaterial(raw: unknown, bundle: ReturnType<typeof materialBundle>) {
  const proposal = parseEventResponse(raw);
  const allowed = new Set([bundle.current.seq, ...bundle.selectedOriginals.map(o => o.seq), ...bundle.linkedOriginals.map(o => o.seq)]);
  if (proposal.evidence.some(e => !allowed.has(e.seq))) throw Error('proposal cites material not supplied to interpretation');
  return proposal;
}
export function parseVerification(raw: unknown) {
  const data = object(raw, ['supported', 'issues']);
  if (typeof data.supported !== 'boolean') throw Error('invalid verification result');
  const issues = array(data.issues).map(text);
  if (data.supported && issues.length) throw Error('inconsistent verification');
  return {supported: data.supported, issues};
}
