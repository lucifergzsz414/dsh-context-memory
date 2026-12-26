import type { DialogueEvent } from './originals.ts';

/** UTF-16 offsets into one original text block, never a paraphrased quotation. */
export interface SourceSpan {
  sessionId: string;
  seq: number;
  blockIndex: number;
  start: number;
  end: number;
  quote: string;
}
/** Computed from the native event locally, never supplied by an interpretation adapter. */
export interface SourceVersion { sessionId: string; seq: number; sha256: string }
export type CompletenessStatus = 'complete' | 'partial' | 'unknown';
export interface MaterialCompleteness {
  status: CompletenessStatus;
  scope: 'registered_sources' | 'adapter_candidates';
}
export interface FactValidity {
  state: 'current' | 'superseded' | 'cancelled' | 'source_changed';
  eligible: boolean;
}
export interface FactRecord {
  eventId: string;
  kind: 'attribute' | 'status';
  key: string;
  value: string;
  recordRevision: number;
  supersededBy: number | null;
  evidence: readonly SourceSpan[];
  sourceVersions: readonly SourceVersion[];
  validity: FactValidity;
}
export interface FactView {
  ledgerRevision: number;
  mode: 'current' | 'history';
  facts: readonly FactRecord[];
  completeness: MaterialCompleteness;
}
export interface EventTarget { eventId: string; expectedRevision: number }
export type Attributes = Readonly<Record<string, string>>;
export type ChangeIntent = { kind: 'set'; changes: Attributes } | { kind: 'cancel' };
export type EventEffect =
  | { kind: 'create'; eventId: string; label: string; attributes: Attributes }
  | ({ kind: 'set'; changes: Attributes } & EventTarget)
  | ({ kind: 'cancel' | 'unchanged' } & EventTarget);
export type EventDecision = EventEffect
  | { kind: 'no_event' }
  | { kind: 'insufficient_evidence'; reason: string; question: string }
  | { kind: 'ambiguous'; candidates: readonly EventTarget[]; intent: ChangeIntent; question: string }
  | { kind: 'resolve'; pendingId: string; eventId: string; identityQuote?: string };
export interface EventProposal { decision: EventDecision; evidence: readonly SourceSpan[] }
export interface PendingClarification {
  id: string;
  candidates: readonly EventTarget[];
  intent: ChangeIntent;
  question: string;
  evidence: readonly SourceSpan[];
}
export interface LedgerEntry {
  revision: number;
  sourceSeq: number;
  sourceTime: number;
  proposal: EventProposal;
  effect: EventEffect | null;
  pending: PendingClarification | null;
  resolvesPendingId: string | null;
  evidence: readonly SourceSpan[];
  sourceVersions: readonly SourceVersion[];
  candidateCompleteness: CompletenessStatus;
}
export interface EventState {
  eventId: string;
  label: string;
  attributes: Attributes;
  status: 'active' | 'cancelled';
  revision: number;
  history: readonly number[];
}
export interface ProcessingSnapshot { sessionId: string; throughSeq: number; ledgerRevision: number }
export interface CandidateRequest {
  snapshot: ProcessingSnapshot;
  source: DialogueEvent;
  availableEvents: readonly EventState[];
}
export interface CandidateResult {
  snapshot: ProcessingSnapshot;
  targets: readonly EventTarget[];
  hasMore: boolean;
  /** Accepted for historical adapter responses. Candidate pagination is governed by hasMore. */
  completeness?: CompletenessStatus;
}
/** Raw data crosses this boundary as unknown; processEventMessage enforces the schema. */
export interface SemanticRetrievalPort { retrieve(request: CandidateRequest): Promise<unknown> }
export interface SemanticInterpretationPort {
  interpret(request: {
    snapshot: ProcessingSnapshot;
    source: DialogueEvent;
    recentSources: readonly DialogueEvent[];
    candidates: readonly EventState[];
    pending: readonly PendingClarification[];
  }): Promise<unknown>;
}
export interface SemanticPorts { retrieval: SemanticRetrievalPort; interpretation: SemanticInterpretationPort }
