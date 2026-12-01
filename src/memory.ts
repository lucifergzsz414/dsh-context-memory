import { EventLedger } from './event-ledger.ts';
import type { EventDecision, LedgerEntry, MaterialCompleteness, SemanticPorts } from './memory-contracts.ts';
import { parseCandidateResponse, parseEventResponse } from './adapter-response.ts';

export { EventLedger };
export type * from './memory-contracts.ts';
export { AdapterResponseError, parseCandidateResponse, parseEventResponse } from './adapter-response.ts';

function outcome(record: LedgerEntry) {
  const decision = record.proposal.decision;
  const kind = decision.kind === 'no_event' || decision.kind === 'insufficient_evidence' ? decision.kind
    : record.pending ? 'needs_clarification' as const : 'recorded' as const;
  return {kind,
    record, clarification: record.pending,
    completeness: {status: record.candidateCompleteness, scope: 'adapter_candidates'} as MaterialCompleteness};
}

/** Explicit opt-in workflow; ports have no default implementation or network client. */
export async function processEventMessage(ledger: EventLedger, sourceSeq: number, ports: SemanticPorts) {
  ledger.assertSourcesCurrent();
  const source = structuredClone(ledger.source(sourceSeq));
  // Earlier, not-yet-registered originals can also be cited by a proposal. Pin the entire
  // bounded prefix locally; these hashes do not expand the material sent to the adapter.
  const versions = ledger.sourceVersionsThrough(sourceSeq);
  const intact = () => ledger.sourcesMatch(versions);
  const unknown: MaterialCompleteness = {status: 'unknown', scope: 'adapter_candidates'};
  const replay = ledger.recordForSource(sourceSeq);
  if (replay) return {...outcome(replay), kind: 'already_processed' as const};
  if (sourceSeq <= ledger.latestSourceSeq) throw new Error('source order must increase before invoking adapters');
  const revision = ledger.revision;
  const snapshot = Object.freeze({sessionId: ledger.sessionId, throughSeq: sourceSeq, ledgerRevision: revision});
  const availableEvents = ledger.effectiveEvents();
  const rawCandidates = await ports.retrieval.retrieve({snapshot, source, availableEvents});
  if (ledger.revision !== revision || !intact()) return {kind: 'stale' as const, completeness: unknown};
  const result = parseCandidateResponse(rawCandidates);
  if (result.snapshot.sessionId !== snapshot.sessionId || result.snapshot.throughSeq !== sourceSeq ||
      result.snapshot.ledgerRevision !== revision) throw new Error('candidate snapshot mismatch');
  if (result.hasMore === true) return {kind: 'needs_more_candidates' as const,
    completeness: {status: 'partial', scope: 'adapter_candidates'} as MaterialCompleteness};
  const ids = new Set<string>();
  const candidates = result.targets.map(ref => {
    const event = availableEvents.find(e => e.eventId === ref.eventId && e.revision === ref.expectedRevision);
    if (!event || ids.has(ref.eventId)) throw new Error('invalid candidate target');
    ids.add(ref.eventId); return event;
  });
  const rawProposal = await ports.interpretation.interpret({snapshot, source,
    recentSources: structuredClone(ledger.recentSources(sourceSeq)), candidates, pending: ledger.pending()});
  if (ledger.revision !== revision || !intact()) return {kind: 'stale' as const, completeness: unknown};
  const proposal = parseEventResponse(rawProposal);
  const decision: EventDecision = proposal.decision;
  const targets = decision.kind === 'ambiguous' ? decision.candidates.map(c => c.eventId)
    : decision.kind === 'create' || decision.kind === 'no_event' || decision.kind === 'insufficient_evidence' ? [] : [decision.eventId];
  if (targets.some(id => !ids.has(id))) return {kind: 'needs_more_candidates' as const,
    completeness: {status: 'partial', scope: 'adapter_candidates'} as MaterialCompleteness};
  return outcome(ledger.apply(sourceSeq, proposal, 'complete', versions));
}
