import type { Context } from '@deepseek-ai/cordis';
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';
import { EventLedger } from './event-ledger.ts';
import type { EventProposal, EventState, FactRecord } from './memory-contracts.ts';
import { parseEventResponse } from './adapter-response.ts';
import { integer, object } from './experiment-validation.ts';
import { materialBundle, originalMaterials } from './minimal-material.ts';
import { locateQuotedProposal } from './quote-evidence.ts';

export const eventUpdateToolName = 'context_update_event';
export const eventEntryKind = 'context-memory/entry-v1';
export interface EventEntryMeta {kind: typeof eventEntryKind; sourceSeq: number; proposal: EventProposal}

export interface QuotedEvidence {sessionId: string; seq?: number; blockIndex: number; quote: string}

function latestUserSeq(session: Session): number {
  const events = session.events;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type === 'user/message' && event.data.source.kind === 'user') return event.seq;
  }
  throw Error('current session has no user original');
}

function locate(ledger: EventLedger, seq: number, decision: unknown,
  evidence: readonly (QuotedEvidence & {seq: number})[]) {
  const cited = new Set(evidence.map(item => item.seq));
  cited.delete(seq);
  const selected = cited.size > 0 ? originalMaterials(ledger, seq).filter(item => cited.has(item.seq)) : [];
  return locateQuotedProposal({decision, evidence}, materialBundle(ledger, seq, selected), ledger);
}

type ToolResultEvent = SessionEvent<'tool/result'>;
type ToolCallEvent = SessionEvent<'tool/call'>;

function updateCall(events: Session['events'], result: ToolResultEvent): ToolCallEvent | undefined {
  const matches = (event: Session['events'][number] | undefined): event is ToolCallEvent =>
    event?.type === 'tool/call' && event.seq < result.seq &&
    event.data.callId === result.data.message.source.callId &&
    event.data.turn === result.data.turn && event.data.step === result.data.step;
  const linked = result.sourceEventSeqs?.[0];
  if (linked !== undefined) {
    const call = events[linked];
    return matches(call) && call.data.name === eventUpdateToolName ? call : undefined;
  }
  for (let i = result.seq - 1; i >= 0; i--) {
    const call = events[i];
    if (matches(call)) return call.data.name === eventUpdateToolName ? call : undefined;
  }
  return undefined;
}

function failedResult(event: ToolResultEvent): boolean {
  return event.data.error !== undefined || event.data.message.content[0]?.isError === true;
}

function rehydrateLedger(session: Session, events: Session['events'], start: number): EventLedger | undefined {
  let ledger: EventLedger | undefined;
  for (let i = start; i < events.length; i++) {
    const event = events[i]!;
    if (event.type !== 'tool/result' || failedResult(event)) continue;
    const meta = event.data.meta;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta) || meta.kind !== eventEntryKind) continue;
    try {
      const entry = object(meta, ['kind', 'sourceSeq', 'proposal']);
      const call = updateCall(events, event);
      if (!call) throw Error('recovery entry does not match an event update call');
      const seq = integer(entry.sourceSeq, 0, call.seq - 1);
      const proposal = parseEventResponse(entry.proposal);
      const originalId = proposal.evidence[0]!.sessionId;
      const inherited = event.seq < (session.header.seedLength ?? session.firstLiveSeq);
      if ((!inherited && originalId !== session.id) || proposal.evidence.some(span => span.sessionId !== originalId))
        throw Error('quote session does not match the log');
      ledger ??= new EventLedger(session);
      const quotes = proposal.evidence.map(({seq, blockIndex, quote}) => ({sessionId: session.id, seq, blockIndex, quote}));
      const checked = locate(ledger, seq, proposal.decision, quotes).proposal;
      if (checked.evidence.some((span, n) => span.start !== proposal.evidence[n]!.start || span.end !== proposal.evidence[n]!.end))
        throw Error('recorded quote coordinates do not match the original');
      ledger.apply(seq, checked, 'complete', undefined, {allowSameSourceSeq: true});
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : 'invalid entry';
      throw Error(`invalid context-memory entry at tool/result seq ${event.seq}: ${reason}`, {cause});
    }
  }
  return ledger;
}

export function createSessionLedger(ctx: Context) {
  // A number is the end of an already scanned empty prefix.
  let ledgers = new WeakMap<Session, EventLedger | number>();
  ctx.on('session/disposed', session => { ledgers.delete(session); });
  ctx.on('session/event', (session, event) => {
    // A post-execution rejection must not leave a provisional revision in the live cache.
    if (event.type === 'tool/result' && ledgers.has(session) && failedResult(event) && updateCall(session.events, event))
      ledgers.delete(session);
  });
  ctx.effect(() => () => { ledgers = new WeakMap(); }, 'context-memory session ledgers');

  function peekLedger(session: Session): EventLedger | undefined {
    const cached = ledgers.get(session);
    if (cached instanceof EventLedger) return cached;
    const events = session.events;
    if (cached === events.length) return undefined;
    const ledger = rehydrateLedger(session, events, cached ?? 0);
    ledgers.set(session, ledger ?? events.length);
    return ledger;
  }

  function getLedger(session: Session): EventLedger {
    let ledger = peekLedger(session);
    if (!ledger) {
      ledger = new EventLedger(session);
      ledgers.set(session, ledger);
    }
    return ledger;
  }

  function recordEventWithQuotes(session: Session, sourceSeq: number | undefined, decision: unknown,
    quotedEvidence: readonly QuotedEvidence[]) {
    const targetSeq = sourceSeq ?? latestUserSeq(session);
    const evidence = quotedEvidence.map(item => ({...item, seq: item.seq ?? targetSeq}));
    const ledger = getLedger(session);
    const {proposal, locations} = locate(ledger, targetSeq, decision, evidence);
    return ledger.apply(targetSeq, proposal, 'complete', locations.map(location => location.sourceVersion), {allowSameSourceSeq: true});
  }

  return {getLedger, peekLedger, recordEventWithQuotes};
}

export type SessionLedger = ReturnType<typeof createSessionLedger>;

interface EventSummary {
  eventId: string;
  label: string;
  revision: number;
  status: EventState['status'];
  attributes?: Record<string, string>;
  sourceSeqs: number[];
}

function isCancelledStatus(fact: FactRecord): boolean {
  return fact.kind === 'status' && fact.value === 'cancelled';
}

/** Project the model-facing summary from admissible current facts and pending decisions. */
export function summarizeEvents(ledger: EventLedger, {maxCancelled}: {maxCancelled?: number} = {}) {
  if (maxCancelled !== undefined && (!Number.isInteger(maxCancelled) || maxCancelled < 0)) {
    throw new RangeError('maxCancelled must be a non-negative integer');
  }
  const {facts} = ledger.factView('current');
  const pending = ledger.pending().map(({id, candidates, intent, question}) => ({pendingId: id, candidates, intent, question}));
  const events: EventSummary[] = [];
  if (facts.length === 0) return {events, pending};

  const labels = new Map<string, string>();
  for (const {effect} of ledger.history()) {
    if (effect?.kind === 'create') labels.set(effect.eventId, effect.label);
  }

  const grouped = new Map<string, FactRecord[]>();
  // Current facts retain ledger revision order, so earlier cancellation records are the first to skip.
  let cancelledToSkip = maxCancelled === undefined ? 0 : facts.filter(isCancelledStatus).length - maxCancelled;
  for (const fact of facts) {
    if (cancelledToSkip > 0 && isCancelledStatus(fact)) {
      cancelledToSkip--;
      continue;
    }
    const records = grouped.get(fact.eventId);
    if (records) records.push(fact);
    else grouped.set(fact.eventId, [fact]);
  }
  for (const [eventId, records] of grouped) {
    const status = records.some(isCancelledStatus) ? 'cancelled' : 'active';
    const revision = records.reduce((latest, fact) => Math.max(latest, fact.recordRevision), 0);
    const sourceSeqs = [...new Set(records.flatMap(fact => fact.evidence.map(span => span.seq)))].sort((a, b) => a - b);
    const attributes = status === 'active' ? {
      attributes: Object.fromEntries(records.filter(fact => fact.kind === 'attribute').map(fact => [fact.key, fact.value])),
    } : {};
    events.push({eventId, label: labels.get(eventId)!, revision, status, ...attributes, sourceSeqs});
  }
  return {events, pending};
}
