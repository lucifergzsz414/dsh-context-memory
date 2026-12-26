import type { Session } from '@deepseek-ai/dsh-session';
import { dialogueSnapshot, eventAt, isDialogue, type DialogueEvent } from './originals.ts';
import type { Attributes, CompletenessStatus, EventEffect, EventProposal, EventState, EventTarget, LedgerEntry, PendingClarification, SourceSpan, SourceVersion } from './memory-contracts.ts';
import { buildFactView, sourceVersion } from './fact-view.ts';

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

// Appends are deep-frozen. Detached restores can still contain mutable data.
function frozenData(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return typeof value !== 'function';
  if (!Object.isFrozen(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype && proto !== Array.prototype) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key)!;
    if (!Object.hasOwn(field, 'value') || !frozenData(field.value)) return false;
  }
  return true;
}

export interface SourceOwner {
  readonly eventId: string;
  readonly spans: readonly SourceSpan[];
  readonly links: readonly SourceSpan[];
  readonly sharedText?: readonly string[];
  readonly identities?: readonly SourceSpan[];
}
interface RegisteredSource { version: SourceVersion; immutable?: DialogueEvent; owners?: readonly SourceOwner[] }

export const sameSpan = (a: SourceSpan, b: SourceSpan) =>
  a.seq === b.seq && a.blockIndex === b.blockIndex && a.start === b.start && a.end === b.end;

// Rebuild only this message's group. The original quotations stay in the receipts.
function groupOwners(entries: LedgerEntry[]): readonly SourceOwner[] {
  const quotes = new Map<string, SourceSpan[]>();
  for (const {effect, proposal, sourceSeq} of entries) {
    if (!effect) continue;
    const spans = quotes.get(effect.eventId) ?? [];
    for (const span of proposal.evidence) {
      if (span.seq === sourceSeq && !spans.some(s => sameSpan(s, span))) spans.push(span);
    }
    quotes.set(effect.eventId, spans);
  }
  const scopes = [...quotes].map(([eventId, spans]) => ({eventId, spans, sharedText: [] as string[]}));
  // Narrow a shared passage only when every owner supplied an inner quote.
  // Uncovered text (e.g. a common venue) remains searchable, never a new evidence link.
  for (const outer of [...quotes.values()].flat()) {
    const shared = scopes.filter(o => o.spans.some(s => sameSpan(s, outer)));
    if (shared.length < 2) continue;
    // Read the submitted spans so nested passages are independent of citation order.
    const parts = shared.map(o => quotes.get(o.eventId)!.filter(s => s.blockIndex === outer.blockIndex &&
      s.start >= outer.start && s.end <= outer.end && !sameSpan(s, outer)));
    if (parts.some(group => !group.length)) continue;
    const context: string[] = [];
    let cursor = outer.start;
    for (const part of parts.flat().sort((a, b) => a.start - b.start)) {
      if (part.start > cursor) context.push(outer.quote.slice(cursor - outer.start, part.start - outer.start));
      cursor = Math.max(cursor, part.end);
    }
    if (cursor < outer.end) context.push(outer.quote.slice(cursor - outer.start));
    for (const owner of shared) {
      owner.spans = owner.spans.filter(s => !sameSpan(s, outer));
      owner.sharedText.push(...context);
    }
  }
  return freeze(scopes.map(owner => ({
    ...owner,
    links: scopes.length === 1 ? [] : owner.spans.filter(span => !scopes.some(other =>
      other !== owner && other.spans.some(s => s.blockIndex === span.blockIndex &&
        s.start < span.end && span.start < s.end))),
  })));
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
  // Index the last mutating entry, including cancellation. An unchanged receipt keeps its target revision.
  private readonly latestChanges = new Map<string, LedgerEntry>();
  private readonly registeredSources = new Map<number, RegisteredSource>();
  constructor(session: Session) { this.session = session; this.sessionId = session.id; }
  get revision(): number { return this.entries.length; }
  get latestSourceSeq(): number { return this.entries.at(-1)?.sourceSeq ?? -1; }
  history(): readonly LedgerEntry[] { return Object.freeze([...this.entries]); }
  latestChange(eventId: string) { return this.latestChanges.get(eventId); }
  sourceOwners(seq: number): readonly SourceOwner[] { return this.registeredSources.get(seq)?.owners ?? []; }
  recordForSource(seq: number): LedgerEntry | undefined {
    // Source order is monotonic. Multiple decisions on one message form a contiguous group.
    let lo = 0, hi = this.entries.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.entries[mid]!.sourceSeq < seq) lo = mid + 1;
      else hi = mid;
    }
    const first = this.entries[lo];
    return first?.sourceSeq === seq ? first : undefined;
  }
  sourceVersion(seq: number): SourceVersion { return sourceVersion(this.sessionId, this.source(seq)); }
  private versionOf(event: DialogueEvent): SourceVersion {
    const registered = this.registeredSources.get(event.seq);
    return registered?.immutable === event ? registered.version : sourceVersion(this.sessionId, event);
  }
  sourceVersionsThrough(seq: number): readonly SourceVersion[] {
    this.source(seq);
    return freeze(dialogueSnapshot(this.session, seq).map(event => this.versionOf(event)));
  }
  /** Pin unregistered originals only for this adapter round. Hash immutable ones if replaced or cited. */
  pinSourcesThrough(throughSeq: number) {
    const pins = new Map<number, DialogueEvent | SourceVersion>();
    for (const event of dialogueSnapshot(this.session, throughSeq)) {
      if (!this.registeredSources.has(event.seq)) {
        pins.set(event.seq, frozenData(event) ? event : sourceVersion(this.sessionId, event));
      }
    }
    const version = (pin: DialogueEvent | SourceVersion) => 'type' in pin ? sourceVersion(this.sessionId, pin) : pin;
    return {
      intact: () => {
        if (!this.sourcesMatch()) return false;
        for (const [seq, pin] of pins) {
          if ('type' in pin && eventAt(this.session, seq) === pin) continue;
          if (!this.sourceMatches(version(pin))) return false;
        }
        return true;
      },
      versionsFor: (evidence: readonly SourceSpan[]) => {
        const versions: SourceVersion[] = [];
        for (const seq of new Set(evidence.map(span => span.seq))) {
          const pin = pins.get(seq) ?? this.registeredSources.get(seq)?.version;
          if (pin) versions.push(version(pin));
        }
        return freeze(versions);
      },
    };
  }
  sourceMatches(version: SourceVersion): boolean {
    try {
      if (version.sessionId !== this.sessionId) return false;
      return this.versionOf(this.source(version.seq)).sha256 === version.sha256;
    } catch { return false; }
  }
  sourcesMatch(capturedVersions: readonly SourceVersion[] = []): boolean {
    const checked = new Set<number>();
    for (const version of capturedVersions) {
      const registered = this.registeredSources.get(version.seq);
      if ((registered && registered.version.sha256 !== version.sha256) || !this.sourceMatches(version)) return false;
      checked.add(version.seq);
    }
    for (const {version} of this.registeredSources.values()) {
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
    const attributes = new Map<string, [string, string][]>();
    for (const fact of buildFactView(this.entries, true, 'current').facts) {
      if (fact.kind !== 'attribute') continue;
      const fields = attributes.get(fact.eventId) ?? [];
      fields.push([fact.key, fact.value]);
      attributes.set(fact.eventId, fields);
    }
    return this.projectEvents(attributes);
  }
  source(seq: number) {
    const event = Number.isSafeInteger(seq) && seq >= 0 ? eventAt(this.session, seq) : undefined;
    if (!event || !isDialogue(event)) throw new Error('source must be an existing dialogue event');
    return event;
  }
  recentSources(seq: number) {
    const recent = [this.source(seq)];
    for (let i = seq - 1; i >= 0 && recent.length < 6; i--) {
      const event = eventAt(this.session, i);
      if (event && isDialogue(event)) recent.push(event);
    }
    return Object.freeze(recent.reverse());
  }
  pending(): readonly PendingClarification[] {
    const open = new Map<string, PendingClarification>();
    for (const {pending, resolvesPendingId} of this.entries) {
      if (pending) open.set(pending.id, pending);
      if (resolvesPendingId) open.delete(resolvesPendingId);
    }
    return Object.freeze([...open.values()]);
  }
  /** Read the candidate revisions as they stood when asked, before any later cancellation. */
  hadCancelledCandidate(entry: LedgerEntry): boolean {
    const ask = entry.pending ?? (entry.resolvesPendingId
      ? this.entries.find(e => e.pending?.id === entry.resolvesPendingId)?.pending : null);
    return !!ask?.candidates.some(c => this.entries[c.expectedRevision - 1]!.effect?.kind === 'cancel');
  }
  /** Compatibility/operational projection, including historical attributes of cancelled entities.
   * Fact consumers must use factView(); retrieval uses effectiveEvents(). */
  currentEvents(): readonly EventState[] {
    this.assertSourcesCurrent();
    return this.projectEvents();
  }
  private projectEvents(effective?: Map<string, [string, string][]>): readonly EventState[] {
    // Each projection owns its histories until the completed result is frozen.
    const events = new Map<string, EventState & {history: number[]}>();
    for (const entry of this.entries) {
      const effect = entry.effect;
      if (!effect) continue;
      const old = events.get(effect.eventId);
      if (effect.kind === 'create') {
        const attributes = effective ? Object.fromEntries(effective.get(effect.eventId) ?? []) : {...effect.attributes};
        events.set(effect.eventId, {eventId: effect.eventId, label: effect.label, attributes,
          status: 'active', revision: entry.revision, history: [entry.revision]});
      } else {
        if (!old) throw new Error('invalid derived history');
        old.history.push(entry.revision);
        if (effect.kind !== 'unchanged') old.revision = entry.revision;
        if (effect.kind === 'cancel') old.status = 'cancelled';
        if (effect.kind === 'set' && !effective) old.attributes = {...old.attributes, ...effect.changes};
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
    return this.#append(sourceSeq, input, candidateCompleteness, capturedVersions, options?.allowSameSourceSeq === true);
  }
  /** No live ledger is exposed while consuming the synchronous recovery stream. */
  static replay(session: Session, records: Iterable<{
    sourceSeq: number; proposal: EventProposal; versions: readonly SourceVersion[];
    verify?: (entry: LedgerEntry) => void;
  }>): EventLedger | undefined {
    let ledger: EventLedger | undefined;
    for (const {sourceSeq, proposal, versions, verify} of records) {
      ledger ??= new EventLedger(session);
      const entry = ledger.#append(sourceSeq, proposal, 'complete', versions, true);
      verify?.(entry);
    }
    ledger?.assertSourcesCurrent();
    return ledger;
  }
  #append(sourceSeq: number, input: EventProposal, candidateCompleteness: CompletenessStatus,
    capturedVersions: readonly SourceVersion[] | undefined, allowSameSourceSeq: boolean): LedgerEntry {
    const source = this.source(sourceSeq);
    const existing = sourceSeq <= this.latestSourceSeq && this.recordForSource(sourceSeq);
    if (existing) {
      const serialized = JSON.stringify(input);
      if (JSON.stringify(existing.proposal) === serialized) return existing;
      if (!allowSameSourceSeq) throw new Error('source already has a different decision');
      // One-based revision is the array index of the following entry.
      for (let i = existing.revision; this.entries[i]?.sourceSeq === sourceSeq; i++) {
        const entry = this.entries[i]!;
        if (JSON.stringify(entry.proposal) === serialized) return entry;
      }
    }
    if (sourceSeq < this.latestSourceSeq) throw new Error('source order must increase');
    // Detach adapter-owned objects before validating or storing them.
    const proposal = structuredClone(input);
    this.validateEvidence(proposal.evidence, sourceSeq);
    const expected = capturedVersions && new Map(capturedVersions.map(version => [version.seq, version]));
    const versions = new Map<number, RegisteredSource>();
    for (const {seq} of proposal.evidence) {
      if (versions.has(seq)) continue;
      let registered = this.registeredSources.get(seq);
      if (!registered) {
        const event = this.source(seq);
        registered = {version: sourceVersion(this.sessionId, event), immutable: frozenData(event) ? event : undefined};
      }
      const captured = expected?.get(seq);
      if (expected && (captured?.sessionId !== this.sessionId || captured.sha256 !== registered.version.sha256)) {
        throw new Error('source version changed before commit');
      }
      versions.set(seq, registered);
    }
    const target = (ref: EventTarget, requireActive = true) => {
      const event = this.latestChanges.get(ref.eventId);
      if (!event || event.revision !== ref.expectedRevision) throw new Error('unknown or stale event target');
      if (requireActive && event.effect?.kind === 'cancel') throw new Error('cancelled event cannot be implicitly revived');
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
        if (!decision.eventId.trim() || !decision.label.trim() || this.latestChanges.has(decision.eventId)) throw new Error('invalid or duplicate event identity');
        attributes(decision.attributes); effect = decision; break;
      case 'set': attributes(decision.changes); target(decision); effect = decision; break;
      case 'cancel': target(decision); effect = decision; break;
      case 'unchanged': target(decision, false); effect = decision; break;
      case 'ambiguous': {
        if (decision.candidates.length < 2 || new Set(decision.candidates.map(e => e.eventId)).size !== decision.candidates.length || !decision.question.trim()) throw new Error('ambiguity needs distinct candidates and a question');
        // Identity is still uncertain when one candidate has already been cancelled.
        const choices = decision.candidates.map(ref => target(ref, false));
        if (choices.every(entry => entry.effect?.kind === 'cancel')) throw new Error('all candidates are cancelled');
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
        // Validate the exact revision even for a no-op. A later cancellation is a stale choice.
        const selected = target(choice, false);
        if (decision.identityQuote !== undefined) {
          // Only a deliberately identified name can narrow a past shared citation.
          // Ordinary context quotes, including a shared venue, never create an alias.
          const name = decision.identityQuote;
          const cited = evidence.filter(s => s.seq < sourceSeq && s.quote === name);
          if (cited.length !== 1 || !evidence.some(s => s.seq === sourceSeq && s.quote.includes(name))) {
            throw new Error('identity needs the original name and a later user confirmation');
          }
          const span = cited[0]!;
          const origin = versions.get(span.seq)!;
          const owners = origin.owners ?? [];
          const shared = owners.filter(o => o.spans.some(s => s.blockIndex === span.blockIndex &&
            s.start <= span.start && s.end >= span.end && !sameSpan(s, span)));
          if (shared.length < 2 || !shared.some(o => o.eventId === choice.eventId) ||
              !shared.every(o => question.candidates.some(c => c.eventId === o.eventId))) {
            throw new Error('identity must distinguish candidates in the same original');
          }
          versions.set(span.seq, {...origin, owners: freeze(owners.map(o =>
            o.eventId === choice.eventId && !o.identities?.some(s => sameSpan(s, span))
              ? {...o, identities: [...(o.identities ?? []), span]} : o))});
        }
        effect = selected.effect?.kind === 'cancel' ? {kind:'unchanged', ...choice} : {...question.intent, ...choice};
        evidence = [...question.evidence, ...evidence];
        resolvesPendingId = question.id;
        break;
      }
      default: throw new Error('unknown event decision');
    }
    const entry: LedgerEntry = freeze({revision: this.revision + 1, sourceSeq, sourceTime: source.time, proposal,
      effect, pending, resolvesPendingId, evidence,
      sourceVersions: [...new Set(evidence.map(s => s.seq))].map(seq => (versions.get(seq) ?? this.registeredSources.get(seq)!).version),
      candidateCompleteness});
    if (effect) {
      const current = versions.get(sourceSeq)!;
      current.owners = existing
        ? groupOwners([...this.entries.slice(existing.revision - 1), entry])
        : freeze([{eventId: effect.eventId, spans: proposal.evidence.filter(s => s.seq === sourceSeq), links: []}]);
    }
    for (const [seq, registered] of versions) this.registeredSources.set(seq, registered);
    this.entries.push(entry);
    if (effect && effect.kind !== 'unchanged') this.latestChanges.set(effect.eventId, entry);
    return entry;
  }
}
