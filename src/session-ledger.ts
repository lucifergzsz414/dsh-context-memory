import type { Context } from '@deepseek-ai/cordis';
import { isDeepStrictEqual } from 'node:util';
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';
import { EventLedger, sameSpan } from './event-ledger.ts';
import { buildFactView, sourceVersion } from './fact-view.ts';
import type { EventEffect, EventProposal, EventState, EventTarget, FactRecord, LedgerEntry, SourceSpan, SourceVersion } from './memory-contracts.ts';
import { parseEventResponse } from './adapter-response.ts';
import { array, integer, object, text } from './experiment-validation.ts';
import { eventAt, isOwnSeq, sessionSnapshot } from './originals.ts';
import { originalMaterial } from './minimal-material.ts';
import { locateQuotedProposal, uniqueQuoteStart } from './quote-evidence.ts';

export const eventUpdateToolName = 'context_update_event';
export const eventEntryKind = 'context-memory/entry-v1';
export interface EventEntryMeta {kind: typeof eventEntryKind; sourceSeq: number; proposal: EventProposal}

// rc.3 requires every ambiguous target to be active. The native call keeps the full
// decision. Its paired v1 result records what was known or applied at that point.
function mixedProposal(entry: LedgerEntry): EventProposal {
  const {effect, pending, evidence} = entry;
  if (effect) return {decision: effect, evidence};
  // A shared source can contain distinct questions with identical wording.
  return {decision: {kind: 'insufficient_evidence', reason: `${pending!.id} 需确认是否指已取消的事项。`,
    question: pending!.question}, evidence};
}

export function recoveryEntry(ledger: EventLedger, entry: LedgerEntry): EventEntryMeta {
  const {sourceSeq, proposal} = entry;
  const meta: EventEntryMeta = {kind: eventEntryKind, sourceSeq, proposal};
  const {decision, evidence} = proposal;
  if (ledger.hadCancelledCandidate(entry)) {
    meta.proposal = mixedProposal(entry);
  } else if (decision.kind === 'resolve' && decision.identityQuote !== undefined) {
    const {kind, pendingId, eventId} = decision;
    meta.proposal = {decision: {kind, pendingId, eventId}, evidence};
  }
  return meta;
}

export interface QuotedEvidence {sessionId: string; seq?: number; blockIndex: number; quote: string}

function latestUserSeq(session: Session, before: number = session.seq): number {
  for (let i = before - 1; i >= 0; i--) {
    const event = eventAt(session, i)!;
    if (event.type === 'user/message' && event.data.source.kind === 'user') return event.seq;
  }
  throw Error('current session has no user original');
}

function locate(ledger: EventLedger, seq: number, decision: unknown,
  evidence: readonly (QuotedEvidence & {seq: number})[]) {
  const cited = new Set(evidence.map(item => item.seq));
  cited.delete(seq);
  const current = originalMaterial(ledger, seq);
  if (!current) throw Error('current source must be a user original');
  const selectedOriginals = [...cited].filter(n => n < seq).flatMap(n => originalMaterial(ledger, n) ?? []);
  return locateQuotedProposal({decision, evidence}, {current, selectedOriginals, linkedOriginals: []}, ledger);
}

type ToolResultEvent = SessionEvent<'tool/result'>;
type ToolCallEvent = SessionEvent<'tool/call'>;

export function updateCall(session: Session, result: ToolResultEvent): ToolCallEvent | undefined {
  const matches = (event: SessionEvent | undefined): event is ToolCallEvent =>
    event?.type === 'tool/call' && event.seq < result.seq &&
    event.data.callId === result.data.message.source.callId &&
    event.data.turn === result.data.turn && event.data.step === result.data.step;
  const linked = result.sourceEventSeqs?.[0];
  if (linked !== undefined) {
    const call = eventAt(session, linked);
    return matches(call) && call.data.name === eventUpdateToolName ? call : undefined;
  }
  for (let i = result.seq - 1; i >= 0; i--) {
    const call = eventAt(session, i);
    if (matches(call)) return call.data.name === eventUpdateToolName ? call : undefined;
  }
  return undefined;
}

// DSH 0.2 uses a tool-role message; 0.1 keeps the error flag on its result block.
export function failedToolResult({message, error}: {message: {isError?: boolean; content: readonly object[]}; error?: unknown}): boolean {
  const first = message.content[0];
  return error !== undefined || message.isError === true || (!!first && 'isError' in first && first.isError === true);
}

function callInput(call: ToolCallEvent) {
  let args: unknown;
  try { args = JSON.parse(call.data.arguments); }
  catch { throw Error('invalid event call arguments'); }
  return object(args);
}

function replayProposal(call: ToolCallEvent, seq: number, receipt: EventProposal, parsed?: Record<string, unknown>) {
  const {kind} = receipt.decision;
  if (kind === 'create' || kind === 'no_event' || kind === 'ambiguous') return {proposal: receipt};
  const input = parsed ?? callInput(call), decision = object(input.decision);
  if (kind === decision.kind && kind !== 'resolve') return {proposal: receipt};
  if ((decision.kind !== 'resolve' && decision.kind !== 'ambiguous') ||
      (input.sourceSeq !== undefined && input.sourceSeq !== seq)) throw Error('clarification call and receipt mismatch');

  // A projected answer also cites the question. Replay just the answer's own
  // citations and let the state machine derive the combined evidence and effect.
  const quotes = array(input.evidence);
  const evidence = decision.kind === 'resolve' && kind !== 'resolve'
    ? receipt.evidence.slice(-quotes.length) : receipt.evidence;
  if (quotes.length !== evidence.length || quotes.some((q, i) => {
    const raw = object(q, ['quote'], ['seq', 'blockIndex']), span = evidence[i]!;
    return (raw.seq ?? seq) !== span.seq || (raw.blockIndex ?? 0) !== span.blockIndex || raw.quote !== span.quote;
  })) throw Error('clarification evidence mismatch');
  // Keep the parsed receipt's spans so fork and migration coordinates are applied once.
  const proposal = {decision: parseEventResponse({decision, evidence}).decision, evidence};
  if (kind === 'resolve') {
    const choice = receipt.decision, inputChoice = proposal.decision;
    if (inputChoice.kind !== 'resolve' || choice.pendingId !== inputChoice.pendingId || choice.eventId !== inputChoice.eventId ||
        (choice.identityQuote !== undefined && choice.identityQuote !== inputChoice.identityQuote))
      throw Error('resolve call and receipt mismatch');
    return {proposal};
  }
  return {proposal, verify(entry: LedgerEntry) {
    if (!isDeepStrictEqual(mixedProposal(entry), receipt))
      throw Error('clarification call and receipt mismatch');
  }};
}

// The V3 → V4 converter closes a restarted turn at the next start's timestamp.
// It renumbers native event links, but leaves plugin JSON and tool arguments alone.
function insertedTurnEnd(session: Session, end: SessionEvent<'turn/end'>) {
  if (end.data.reason.kind !== 'interrupted' || session.header.version !== 4 || end.seq === 0) return false;
  const splice = eventAt(session, end.seq - 1), next = eventAt(session, end.seq + 1);
  return splice?.type === 'agent/inbox/spliced' && splice.data.target === 'next-turn' &&
    splice.data.inserted.length > 0 && next?.type === 'turn/start' &&
    next.data.turn === end.data.turn + 1 && next.time === end.time;
}

// Native writes after a migrated prefix use V4 coordinates. The default is
// the last user before the call, even when adjacent messages are identical.
function receiptSource(session: Session, call: ToolCallEvent, recorded: number, shifted: number, explicit: unknown,
  evidence: readonly SourceSpan[]) {
  if (explicit === undefined) {
    const latest = latestUserSeq(session, call.seq);
    if (latest === recorded || latest === shifted) return latest;
    throw Error('recovery entry does not match the latest user source');
  }
  if (explicit !== recorded) throw Error('call and receipt source mismatch');
  // An explicit source can refer to an older message. Only the two exact
  // addresses are possible. Never search the log for a replacement quote.
  const matches = (seq: number) => {
    if (seq >= call.seq) return false;
    const source = eventAt(session, seq);
    if (source?.type !== 'user/message' || source.data.source.kind !== 'user') return false;
    return evidence.every(span => {
      if (span.seq !== recorded) return true;
      const block = source.data.content[span.blockIndex];
      return block?.type === 'text' && block.text.slice(span.start, span.end) === span.quote;
    });
  };
  const native = matches(recorded);
  if (native === matches(shifted)) throw Error('no unique source after session migration');
  return native ? recorded : shifted;
}

function rehydrateLedger(session: Session, start: number): EventLedger | undefined {
  let resultSeq: number | undefined;
  function* records() {
    const insertions: number[] = [];
    function fromV3(seq: number) {
      for (const boundary of insertions) {
        if (seq < boundary) break;
        seq++;
      }
      return seq;
    }
    for (const event of sessionSnapshot(session, start)) {
      if (event.type === 'turn/end' && insertedTurnEnd(session, event))
        insertions.push(event.seq);
      if (event.type !== 'tool/result' || failedToolResult(event.data)) continue;
      const meta = event.data.meta;
      if (!meta || typeof meta !== 'object' || Array.isArray(meta) || meta.kind !== eventEntryKind) continue;
      resultSeq = event.seq;
      const entry = object(meta, ['kind', 'sourceSeq', 'proposal']);
      const call = updateCall(session, event);
      if (!call) throw Error('recovery entry does not match an event update call');
      const recorded = integer(entry.sourceSeq, 0, call.seq - 1);
      const shifted = fromV3(recorded);
      const input = shifted === recorded ? undefined : callInput(call);
      const proposal = parseEventResponse(entry.proposal);
      const seq = input ? receiptSource(session, call, recorded, shifted, input.sourceSeq, proposal.evidence) : recorded;
      const originalId = proposal.evidence[0]!.sessionId;
      if ((isOwnSeq(session, event.seq) && originalId !== session.id) || proposal.evidence.some(span => span.sessionId !== originalId))
        throw Error('quote session does not match the log');
      // Calls and receipts must agree in their original coordinate system.
      const replay = replayProposal(call, recorded, proposal, input);
      const versions = new Map<number, SourceVersion>();
      for (const span of proposal.evidence) {
        if (span.seq > recorded) throw Error('future quote source');
        if (seq !== recorded) span.seq = fromV3(span.seq);
        const source = eventAt(session, integer(span.seq));
        if (source?.type !== 'user/message' || source.data.source.kind !== 'user') throw Error('quote source is not a user original');
        const block = source.data.content[integer(span.blockIndex)];
        if (block?.type !== 'text' || uniqueQuoteStart(block.text, text(span.quote)) !== span.start)
          throw Error('recorded quote coordinates do not match the original');
        span.sessionId = session.id;
        if (!versions.has(span.seq)) versions.set(span.seq, sourceVersion(session.id, source));
      }
      yield {sourceSeq: seq, ...replay, versions: [...versions.values()]};
      resultSeq = undefined;
    }
  }
  try {
    return EventLedger.replay(session, records());
  } catch (cause) {
    if (resultSeq === undefined) throw cause;
    const reason = cause instanceof Error ? cause.message : 'invalid entry';
    throw Error(`invalid context-memory entry at tool/result seq ${resultSeq}: ${reason}`, {cause});
  }
}

export function createSessionLedger(ctx: Context) {
  // A number is the end of an already scanned empty prefix.
  let ledgers = new WeakMap<Session, EventLedger | number>();
  ctx.on('session/disposed', session => { ledgers.delete(session); });
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'tool/result') {
      // Only extend a known empty prefix. A gap or receipt still needs replay.
      if (ledgers.get(session) === event.seq) ledgers.set(session, event.seq + 1);
      return;
    }
    // A post-execution rejection must not leave a provisional revision in the live cache.
    if (ledgers.has(session) && failedToolResult(event.data) && updateCall(session, event))
      ledgers.delete(session);
  });
  ctx.effect(() => () => { ledgers = new WeakMap(); }, 'context-memory session ledgers');

  function peekLedger(session: Session): EventLedger | undefined {
    const cached = ledgers.get(session);
    if (cached instanceof EventLedger) return cached;
    if (cached === session.seq) return undefined;
    const ledger = rehydrateLedger(session, cached ?? 0);
    ledgers.set(session, ledger ?? session.seq);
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

type Creation = LedgerEntry & {effect: Extract<EventEffect, {kind: 'create'}>};
function isCreation(entry: LedgerEntry): entry is Creation { return entry.effect?.kind === 'create'; }

export function indexCreations(entries: readonly LedgerEntry[], ids?: Set<string>) {
  const byId = new Map<string, Creation>();
  for (const entry of entries) {
    if (isCreation(entry) && (!ids || ids.has(entry.effect.eventId))) byId.set(entry.effect.eventId, entry);
    if (ids && byId.size === ids.size) break;
  }
  return byId;
}

// Historical hints follow candidate order. They are never current attributes or an inferred choice.
export function originalHints(byId: ReadonlyMap<string, Creation>, candidates: readonly EventTarget[]) {
  const created = candidates.map(({eventId}) => byId.get(eventId)!);
  const first = created[0]!;
  const span = first.evidence.find(s => s.seq === first.sourceSeq)!;
  if (!created.every(e => e.sourceSeq === first.sourceSeq && e.effect.label === first.effect.label &&
      e.evidence.some(s => sameSpan(s, span)))) return;
  for (const key of Object.keys(first.effect.attributes)) {
    const values = created.map(e => e.effect.attributes[key]);
    if (values.every((v): v is string => !!v && span.quote.includes(v) &&
        span.quote.indexOf(v) === span.quote.lastIndexOf(v)) && new Set(values).size === values.length) return values;
  }
}

/** Project the model-facing summary from admissible current facts and pending decisions. */
export function summarizeEvents(ledger: EventLedger, {maxCancelled}: {maxCancelled?: number} = {}) {
  if (maxCancelled !== undefined && (!Number.isInteger(maxCancelled) || maxCancelled < 0)) {
    throw new RangeError('maxCancelled must be a non-negative integer');
  }
  // Only the summary escapes. Avoid deep-freezing a second, temporary view.
  const entries = ledger.history();
  const current = ledger.sourcesMatch();
  const {facts} = buildFactView(entries, current, 'current');
  const creations = indexCreations(entries);
  const pending = ledger.pending().map(({id, candidates, intent, question}) => {
    const hints = current && originalHints(creations, candidates);
    return {pendingId: id, candidates, intent, question, ...(hints && {originalHints:hints})};
  });
  const events: EventSummary[] = [];
  if (facts.length === 0) return {events, pending};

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
    const status = isCancelledStatus(records[0]!) ? 'cancelled' : 'active';
    const revision = records.at(-1)!.recordRevision;
    const sources = new Set<number>();
    for (const fact of records) for (const span of fact.evidence) sources.add(span.seq);
    const sourceSeqs = [...sources].sort((a, b) => a - b);
    const attributes = status === 'active' ? {
      attributes: Object.fromEntries(records.filter(fact => fact.kind === 'attribute').map(fact => [fact.key, fact.value])),
    } : {};
    events.push({eventId, label: creations.get(eventId)!.effect.label, revision, status, ...attributes, sourceSeqs});
  }
  return {events, pending};
}
