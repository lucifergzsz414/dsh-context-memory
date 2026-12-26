import type { Attributes, CandidateResult, ChangeIntent, EventDecision, EventProposal, EventTarget, ProcessingSnapshot, SourceSpan } from './memory-contracts.ts';
import { dataArray, dataText, fields, integer, object } from './experiment-validation.ts';

type Stage = 'retrieval' | 'interpretation';
export class AdapterResponseError extends Error {
  readonly code = 'INVALID_ADAPTER_RESPONSE';
  readonly stage: Stage;
  readonly path: string;
  constructor(stage: Stage, path: string, expectation: string) {
    super(`Invalid ${stage} response at ${path}: ${expectation}`);
    this.name = 'AdapterResponseError'; this.stage = stage; this.path = path;
  }
}

function reader(stage: Stage) {
  const fail = (path: string, expected: string): never => { throw new AdapterResponseError(stage, path, expected); };
  const at = (path: string) => (expected: string, missingKey?: string): never =>
    fail(missingKey === undefined ? path : `${path}.${missingKey}`, expected);
  return {
    fail,
    object: (value: unknown, path: string, required?: readonly string[], optional?: readonly string[]) =>
      object(value, required, optional, at(path)),
    fields: (value: Record<string, unknown>, path: string, required: readonly string[], optional?: readonly string[]) =>
      fields(value, required, optional, at(path)),
    text: (value: unknown, path: string, nonblank = true) => dataText(value, nonblank, at(path)),
    integer: (value: unknown, path: string, minimum = 0) => integer(value, minimum, Number.MAX_SAFE_INTEGER, at(path)),
    array: (value: unknown, path: string, minimum = 0) => dataArray(value, minimum, at(path)),
  };
}
type Reader = ReturnType<typeof reader>;
function payload(value: unknown, stage: Stage): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value) as unknown; }
  catch { throw new AdapterResponseError(stage, '$', 'strict JSON text required'); }
}
function targetFields(data: Record<string, unknown>, path: string, r: Reader): EventTarget {
  return {eventId: r.text(data.eventId, `${path}.eventId`), expectedRevision: r.integer(data.expectedRevision, `${path}.expectedRevision`, 1)};
}
function target(value: unknown, path: string, r: Reader): EventTarget {
  return targetFields(r.object(value, path, ['eventId', 'expectedRevision']), path, r);
}
function attributes(value: unknown, path: string, r: Reader): Attributes {
  const data = r.object(value, path);
  if (!Object.keys(data).length) r.fail(path, 'nonempty string map required');
  return Object.fromEntries(Object.entries(data).map(([key, value]) => {
    if (!key.trim()) r.fail(path, 'nonblank attribute names required');
    return [key, r.text(value, path, false)];
  }));
}
function intent(value: unknown, path: string, r: Reader): ChangeIntent {
  const data = r.object(value, path);
  if (data.kind === 'cancel') { r.fields(data, path, ['kind']); return {kind: 'cancel'}; }
  if (data.kind === 'set') {
    r.fields(data, path, ['kind', 'changes']);
    return {kind: 'set', changes: attributes(data.changes, `${path}.changes`, r)};
  }
  return r.fail(`${path}.kind`, 'supported change intent required');
}
function decision(value: unknown, path: string, r: Reader): EventDecision {
  const data = r.object(value, path);
  switch (data.kind) {
    case 'no_event':
      r.fields(data, path, ['kind']);
      return {kind: 'no_event'};
    case 'insufficient_evidence':
      r.fields(data, path, ['kind', 'reason', 'question']);
      return {kind: 'insufficient_evidence', reason: r.text(data.reason, `${path}.reason`), question: r.text(data.question, `${path}.question`)};
    case 'create':
      r.fields(data, path, ['kind', 'eventId', 'label', 'attributes']);
      return {kind: 'create', eventId: r.text(data.eventId, `${path}.eventId`), label: r.text(data.label, `${path}.label`), attributes: attributes(data.attributes, `${path}.attributes`, r)};
    case 'set':
      r.fields(data, path, ['kind', 'eventId', 'expectedRevision', 'changes']);
      return {kind: 'set', ...targetFields(data, path, r), changes: attributes(data.changes, `${path}.changes`, r)};
    case 'cancel': case 'unchanged':
      r.fields(data, path, ['kind', 'eventId', 'expectedRevision']);
      return {kind: data.kind, ...targetFields(data, path, r)};
    case 'ambiguous':
      r.fields(data, path, ['kind', 'candidates', 'intent', 'question']);
      return {kind: 'ambiguous', candidates: r.array(data.candidates, `${path}.candidates`, 2).map((item, i) => target(item, `${path}.candidates[${i}]`, r)),
        intent: intent(data.intent, `${path}.intent`, r), question: r.text(data.question, `${path}.question`)};
    case 'resolve':
      r.fields(data, path, ['kind', 'pendingId', 'eventId'], ['identityQuote']);
      return {kind: 'resolve', pendingId: r.text(data.pendingId, `${path}.pendingId`), eventId: r.text(data.eventId, `${path}.eventId`),
        ...(Object.hasOwn(data, 'identityQuote') && {identityQuote: r.text(data.identityQuote, `${path}.identityQuote`)})};
    default: return r.fail(`${path}.kind`, 'supported event decision required');
  }
}
function span(value: unknown, path: string, r: Reader): SourceSpan {
  const data = r.object(value, path, ['sessionId', 'seq', 'blockIndex', 'start', 'end', 'quote']);
  const start = r.integer(data.start, `${path}.start`);
  const end = r.integer(data.end, `${path}.end`);
  const quote = r.text(data.quote, `${path}.quote`, false);
  if (end <= start || quote.length !== end - start) r.fail(path, 'nonempty quote and matching UTF-16 span length required');
  return {sessionId: r.text(data.sessionId, `${path}.sessionId`), seq: r.integer(data.seq, `${path}.seq`),
    blockIndex: r.integer(data.blockIndex, `${path}.blockIndex`), start, end, quote};
}

/** Shape validation only; snapshot/event/source validity is checked by the workflow. */
export function parseCandidateResponse(raw: unknown): CandidateResult {
  const r = reader('retrieval');
  const data = r.object(payload(raw, 'retrieval'), '$', ['snapshot', 'targets', 'hasMore'], ['completeness']);
  const source = r.object(data.snapshot, '$.snapshot', ['sessionId', 'throughSeq', 'ledgerRevision']);
  const snapshot: ProcessingSnapshot = {sessionId: r.text(source.sessionId, '$.snapshot.sessionId'),
    throughSeq: r.integer(source.throughSeq, '$.snapshot.throughSeq'), ledgerRevision: r.integer(source.ledgerRevision, '$.snapshot.ledgerRevision')};
  if (typeof data.hasMore !== 'boolean') r.fail('$.hasMore', 'boolean required');
  if (Object.hasOwn(data, 'completeness') && !['complete', 'partial', 'unknown'].includes(data.completeness as string))
    r.fail('$.completeness', 'declared completeness status required');
  return {snapshot, targets: r.array(data.targets, '$.targets').map((item, i) => target(item, `$.targets[${i}]`, r)), hasMore: data.hasMore as boolean,
    ...(Object.hasOwn(data, 'completeness') ? {completeness: data.completeness as CandidateResult['completeness']} : {})};
}
export function parseEventResponse(raw: unknown): EventProposal {
  const r = reader('interpretation');
  const data = r.object(payload(raw, 'interpretation'), '$', ['decision', 'evidence']);
  return {decision: decision(data.decision, '$.decision', r),
    evidence: r.array(data.evidence, '$.evidence', 1).map((item, i) => span(item, `$.evidence[${i}]`, r))};
}
