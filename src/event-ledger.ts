import type { Session } from '@deepseek-ai/dsh-session';
import { dialogueSnapshot, isDialogue } from './originals.ts';
import type { Attributes, CompletenessStatus, EventEffect, EventProposal, EventState, EventTarget, LedgerEntry, PendingClarification, SourceSpan, SourceVersion } from './memory-contracts.ts';
import { buildFactView, sourceVersion } from './fact-view.ts';

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function attributes(value: Attributes): void {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length ||
      Object.entries(value).some(([key, text]) => !key.trim() || typeof text !== 'string')) {
    throw new Error('attributes must be a nonempty string map');
  }
}

/** In-memory derived claims only. Does not register listeners, call models or write DSH. */
export class EventLedger {
  readonly sessionId: string;
  private session: Session;
  private entries: LedgerEntry[] = [];
  private readonly registeredSources = new Map<number, SourceVersion>();
  constructor(session: Session) { this.session = session; this.sessionId = session.id; }
  get revision(): number { return this.entries.length; }
  get latestSourceSeq(): number { return this.entries.at(-1)?.sourceSeq ?? -1; }
  history(): readonly LedgerEntry[] { return Object.freeze([...this.entries]); }
  recordForSource(seq: number): LedgerEntry | undefined { return this.entries.find(e => e.sourceSeq === seq); }
  sourceVersion(seq: number): SourceVersion { return sourceVersion(this.sessionId, this.source(seq)); }
  sourceVersionsThrough(seq: number): readonly SourceVersion[] {
    this.source(seq);
    return freeze(dialogueSnapshot(this.session, seq).map(event => sourceVersion(this.sessionId, event)));
  }
  sourceMatches(version: SourceVersion): boolean {
    try { return version.sessionId === this.sessionId && this.sourceVersion(version.seq).sha256 === version.sha256; }
    catch { return false; }
  }
  sourcesMatch(capturedVersions: readonly SourceVersion[] = []): boolean {
    const checked = new Set<number>();
    for (const version of capturedVersions) {
      const registered = this.registeredSources.get(version.seq);
      if ((registered && registered.sha256 !== version.sha256) || !this.sourceMatches(version)) return false;
      checked.add(version.seq);
    }
    for (const version of this.registeredSources.values()) {
      if (!checked.has(version.seq) && !this.sourceMatches(version)) return false;
    }
    return true;
  }
  assertSourcesCurrent(): void { if (!this.sourcesMatch()) throw new Error('source version changed; re-evidence is required'); }
  factView(mode: 'current' | 'history' = 'current') {
    return freeze(buildFactView(this.entries, this.sourcesMatch(), mode));
  }
  /** Candidate identity/status remain visible, but retired attributes are never current material. */
  effectiveEvents(): readonly EventState[] {
    this.assertSourcesCurrent();
    const facts = buildFactView(this.entries, true, 'current').facts;
    return freeze(this.projectEvents().map(event => ({...event, attributes: Object.fromEntries(
      facts.filter(f => f.eventId === event.eventId && f.kind === 'attribute').map(f => [f.key, f.value]),
    )})));
  }
  source(seq: number) {
    const event = Number.isSafeInteger(seq) && seq >= 0 ? this.session.events[seq] : undefined;
    if (!event || !isDialogue(event)) throw new Error('source must be an existing dialogue event');
    return event;
  }
  recentSources(seq: number) { this.source(seq); return Object.freeze(dialogueSnapshot(this.session, seq).slice(-6)); }
  pending(): readonly PendingClarification[] {
    const resolved = new Set(this.entries.map(e => e.resolvesPendingId));
    return Object.freeze(this.entries.flatMap(e => e.pending && !resolved.has(e.pending.id) ? [e.pending] : []));
  }
  /** Compatibility/operational projection, including historical attributes of cancelled entities.
   * Fact consumers must use factView(); retrieval uses effectiveEvents(). */
  currentEvents(): readonly EventState[] {
    this.assertSourcesCurrent();
    return this.projectEvents();
  }
  private projectEvents(): readonly EventState[] {
    const events = new Map<string, EventState>();
    for (const entry of this.entries) {
      const effect = entry.effect;
      if (!effect) continue;
      const old = events.get(effect.eventId);
      if (effect.kind === 'create') {
        events.set(effect.eventId, {eventId: effect.eventId, label: effect.label, attributes: {...effect.attributes},
          status: 'active', revision: entry.revision, history: [entry.revision]});
      } else {
        if (!old) throw new Error('invalid derived history');
        events.set(effect.eventId, {...old,
          attributes: effect.kind === 'set' ? {...old.attributes, ...effect.changes} : old.attributes,
          status: effect.kind === 'cancel' ? 'cancelled' : old.status,
          revision: effect.kind === 'unchanged' ? old.revision : entry.revision,
          history: [...old.history, entry.revision]});
      }
    }
    return freeze([...events.values()]);
  }
  private validateEvidence(spans: readonly SourceSpan[], throughSeq: number): void {
    if (!spans.length || !spans.some(span => span.seq === throughSeq)) throw new Error('current source evidence is required');
    for (const span of spans) {
      if (span.sessionId !== this.sessionId || span.seq > throughSeq) throw new Error('evidence scope or future source mismatch');
      const source = this.source(span.seq);
      const message = source.type === 'user/message' ? source.data : source.data.message;
      const block = Number.isSafeInteger(span.blockIndex) && span.blockIndex >= 0 ? message.content[span.blockIndex] : undefined;
      if (!block || block.type !== 'text' || !Number.isSafeInteger(span.start) || !Number.isSafeInteger(span.end) ||
          span.start < 0 || span.end <= span.start || span.end > block.text.length || block.text.slice(span.start, span.end) !== span.quote) {
        throw new Error('evidence must be an exact original text span');
      }
    }
  }
  apply(sourceSeq: number, input: EventProposal, candidateCompleteness: CompletenessStatus = 'unknown',
    capturedVersions?: readonly SourceVersion[], options?: {allowSameSourceSeq?: boolean}): LedgerEntry {
    this.assertSourcesCurrent();
    const source = this.source(sourceSeq);
    const existing = this.recordForSource(sourceSeq);
    if (existing) {
      const serialized = JSON.stringify(input);
      if (JSON.stringify(existing.proposal) === serialized) return existing;
      if (options?.allowSameSourceSeq !== true) throw new Error('source already has a different decision');
      const duplicate = this.entries.find(e => e.sourceSeq === sourceSeq && JSON.stringify(e.proposal) === serialized);
      if (duplicate) return duplicate;
    }
    if (sourceSeq < this.latestSourceSeq) throw new Error('source order must increase');
    // Detach adapter-owned objects before validating or storing them.
    const proposal = structuredClone(input);
    this.validateEvidence(proposal.evidence, sourceSeq);
    const expected = capturedVersions && new Map(capturedVersions.map(version => [version.seq, version]));
    const versions = new Map<number, SourceVersion>();
    for (const {seq} of proposal.evidence) {
      if (versions.has(seq)) continue;
      const version = this.registeredSources.get(seq) ?? this.sourceVersion(seq);
      const captured = expected?.get(seq);
      if (expected && (captured?.sessionId !== this.sessionId || captured.sha256 !== version.sha256)) {
        throw new Error('source version changed before commit');
      }
      versions.set(seq, version);
    }
    const current = this.projectEvents();
    const target = (ref: EventTarget, requireActive = true) => {
      const event = current.find(e => e.eventId === ref.eventId);
      if (!event || event.revision !== ref.expectedRevision) throw new Error('unknown or stale event target');
      if (requireActive && event.status === 'cancelled') throw new Error('cancelled event cannot be implicitly revived');
      return event;
    };
    const decision = proposal.decision;
    let effect: EventEffect | null = null;
    let pending: PendingClarification | null = null;
    let resolvesPendingId: string | null = null;
    let evidence = proposal.evidence;
    switch (decision.kind) {
      case 'no_event': break;
      case 'insufficient_evidence':
        if (!decision.reason.trim() || !decision.question.trim()) throw new Error('insufficient evidence needs a reason and question');
        break;
      case 'create':
        if (!decision.eventId.trim() || !decision.label.trim() || current.some(e => e.eventId === decision.eventId)) throw new Error('invalid or duplicate event identity');
        attributes(decision.attributes); effect = decision; break;
      case 'set': attributes(decision.changes); target(decision); effect = decision; break;
      case 'cancel': target(decision); effect = decision; break;
      case 'unchanged': target(decision, false); effect = decision; break;
      case 'ambiguous': {
        if (decision.candidates.length < 2 || new Set(decision.candidates.map(e => e.eventId)).size !== decision.candidates.length || !decision.question.trim()) throw new Error('ambiguity needs distinct candidates and a question');
        decision.candidates.forEach(ref => target(ref));
        if (decision.intent.kind === 'set') attributes(decision.intent.changes);
        else if (decision.intent.kind !== 'cancel') throw new Error('invalid clarification intent');
        pending = {id: `clarification-${this.revision + 1}`, candidates: decision.candidates, intent: decision.intent,
          question: decision.question, evidence};
        break;
      }
      case 'resolve': {
        const question = this.pending().find(p => p.id === decision.pendingId);
        const choice = question?.candidates.find(c => c.eventId === decision.eventId);
        if (!question || !choice) throw new Error('unknown pending clarification or invalid choice');
        if (source.type !== 'user/message' || source.data.source.kind !== 'user' ||
            question.evidence.some(span => span.seq >= sourceSeq)) throw new Error('clarification needs a later user source');
        target(choice);
        effect = {...question.intent, ...choice};
        evidence = [...question.evidence, ...evidence];
        resolvesPendingId = question.id;
        break;
      }
      default: throw new Error('unknown event decision');
    }
    const entry: LedgerEntry = freeze({revision: this.revision + 1, sourceSeq, sourceTime: source.time, proposal,
      effect, pending, resolvesPendingId, evidence,
      sourceVersions: [...new Set(evidence.map(s => s.seq))].map(seq => versions.get(seq) ?? this.registeredSources.get(seq)!),
      candidateCompleteness});
    for (const version of entry.sourceVersions) this.registeredSources.set(version.seq, version);
    this.entries.push(entry);
    return entry;
  }
}
