import type { Session } from '@deepseek-ai/dsh-session';
import { array, fields, integer, object, text } from './experiment-validation.ts';
import { eventAt, isDialogue, type DialogueEvent } from './originals.ts';
import { extractFeatures, searchOriginals, searchQueries } from './search.ts';
import { buildFactView } from './fact-view.ts';
import { sameSpan, type EventLedger, type SourceOwner } from './event-ledger.ts';
import type { CrossSessionArchive } from './cross-session-archive.ts';
import type { EventDecision, EventTarget, LedgerEntry, SourceSpan } from './memory-contracts.ts';
import { eventUpdateToolName, indexCreations, originalHints, recoveryEntry, summarizeEvents, type EventEntryMeta, type SessionLedger } from './session-ledger.ts';

type Schema = {
  type: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';
  description?: string;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: Schema;
  oneOf?: Schema[];
} | {oneOf: Schema[]};
type ObjectSchema = {type: 'object'; properties: Record<string, Schema>; required: string[]; additionalProperties: false};
export interface PluginToolExecution {
  readonly agent?: {readonly session?: Session};
  readonly signal: AbortSignal;
  readonly parent?: unknown;
  readonly callId?: string;
}
export interface PluginToolDefinition {
  name: string;
  description: string;
  parameters: ObjectSchema;
  output: {
    schema: ObjectSchema;
    render(args: unknown, value: unknown): {type: 'text'; text: string}[];
    presentationMeta?(args: unknown, value: unknown): unknown;
  };
  execute(args: unknown, exec: PluginToolExecution): Promise<unknown>;
  isConcurrencySafe(args: unknown): boolean;
}
export interface PluginToolRuntime {
  register(definition: PluginToolDefinition): () => void;
}

export const pluginToolNames = ['context_search_originals', 'context_read_originals', eventUpdateToolName] as const;
export const archiveToolName = 'context_search_cross_session';
const seqSchema: Schema = {type: 'integer'};
const stringSchema: Schema = {type: 'string'};
const itemList = (items: Schema): Schema => ({type: 'array', items});
const queryFields = {
  query: stringSchema, queries: {type: 'array', items: stringSchema, minItems: 1, maxItems: 6},
} satisfies Record<string, Schema>;
const nextOffsetSchema: Schema = {oneOf: [seqSchema, {type: 'null'}]};
const closed = (properties: Record<string, Schema>, required = Object.keys(properties)): ObjectSchema =>
  ({type: 'object', properties, required, additionalProperties: false});
const output = (properties: Record<string, Schema>): PluginToolDefinition['output'] => ({
  schema: closed(properties),
  render: (_args, value) => [{type: 'text', text: JSON.stringify(value)}],
});

function sessionFor(exec: PluginToolExecution): Session {
  const session = exec.agent?.session;
  if (!session) throw Error('上下文工具需要当前会话。');
  exec.signal.throwIfAborted();
  return session;
}
const seq = (value: unknown) => integer(value, 0, Number.MAX_SAFE_INTEGER);

function dialogueMessage(event: DialogueEvent) {
  return event.type === 'user/message' ? event.data : event.data.message;
}

function isTextOriginal(event: DialogueEvent): boolean {
  const message = dialogueMessage(event);
  return (event.type === 'assistant/message' || message.source.kind === 'user') &&
    message.content.some(block => block.type === 'text' && block.text.length > 0);
}

function textBlocks(event: DialogueEvent) {
  const {content} = dialogueMessage(event);
  const blocks: {blockIndex: number; text: string}[] = [];
  for (let blockIndex = 0; blockIndex < content.length; blockIndex++) {
    const block = content[blockIndex]!;
    if (block.type === 'text' && block.text.length) blocks.push({blockIndex, text: block.text});
  }
  return blocks;
}

function compactOriginal(event: DialogueEvent) {
  return {seq: event.seq, role: dialogueMessage(event).role, blocks: textBlocks(event)};
}

function readFrom(session: Session, start: number, direction: 1 | -1, count: number, skip = 0, userOnly = false) {
  const page: DialogueEvent[] = [];
  for (let i = start; i >= 0 && i < session.seq && page.length < count; i += direction) {
    const event = eventAt(session, i);
    if (!event || !isDialogue(event) || (userOnly && event.type !== 'user/message') || !isTextOriginal(event)) continue;
    if (skip) skip--;
    else page.push(event);
  }
  if (skip) throw Error('offset 超过原始对话范围。');
  return page;
}

type SearchHit = {seq: number; matchedFeatures: string[]};
type Ambiguity = {candidates: EventTarget[]; question: string; originalHints?: string[];
  cancelled?: string[]; pendingId?: string};

function clarification(ledger: EventLedger, creations: ReturnType<typeof indexCreations>, owners: SourceOwner[]): Ambiguity {
  const cancelled: string[] = [];
  const candidates = owners.map(({eventId}) => {
    const change = ledger.latestChange(eventId)!;
    if (change.effect?.kind === 'cancel') cancelled.push(eventId);
    return {eventId, expectedRevision:change.revision};
  });
  const pending = ledger.pending().filter(p => p.candidates.length === candidates.length &&
    candidates.every(c => p.candidates.some(r => r.eventId === c.eventId && r.expectedRevision === c.expectedRevision)));
  const waiting = pending.length === 1 ? pending[0] : undefined;
  const hints = originalHints(creations, candidates);
  const question = waiting?.question ?? (hints ? '你指的是原定' + hints.map(h => '「' + h + '」').join('还是') + '的那项？'
    : '你指的是哪一项？请补充能区分它的原始安排。');
  return {candidates, question, ...(hints && {originalHints:hints}), ...(cancelled.length && {cancelled}),
    ...(waiting && {pendingId:waiting.id})};
}

// Only the original's own quotes and explicitly confirmed names can narrow a hit.
function matchingEvents(owners: readonly SourceOwner[], hit: SearchHit, queries: string[], entries: readonly LedgerEntry[],
  ledger: EventLedger, issues: Map<SourceSpan, Ambiguity>) {
  if (owners.length < 2) return owners;
  const scopes = owners.map(owner => ({
    owner, quoted: extractFeatures(owner.spans.map(s => s.quote).concat(owner.sharedText ?? []).join('\n'), true),
  }));
  const labels = new Map<string, Set<string>>();
  let origins: ReturnType<typeof indexCreations> | undefined;
  const selected = new Set<SourceOwner>();
  for (const query of queries) {
    const clues = extractFeatures(query);
    const terms = hit.matchedFeatures.filter(term => clues.has(term));
    if (!terms.length) continue;
    const matches = scopes.filter(s => terms.every(term => s.quoted.has(term))).map(s => s.owner);
    if (!matches.length) return owners;
    // Only break a tie on identical quoted spans. Distinct quotes can independently support the same clue.
    const first = matches[0]!.spans[0]!;
    const shared = matches.length > 1 && matches.every(({spans}) => spans.length === 1 && sameSpan(spans[0]!, first));
    if (!shared) {
      for (const owner of matches) selected.add(owner);
      continue;
    }
    // A repeated word can describe both events even if only one label repeats it.
    const text = first.quote.normalize('NFKC').toLowerCase();
    if (!origins) {
      origins = indexCreations(entries, new Set(owners.map(o => o.eventId)));
      for (const [id, entry] of origins) labels.set(id, extractFeatures(entry.effect.label, true));
    }
    const once = terms.filter(t => text.includes(t) && text.indexOf(t) === text.lastIndexOf(t));
    const unique = once.filter(t => matches.some(m => labels.get(m.eventId)!.has(t)));
    const named = unique.length ? matches.filter(m => unique.every(t => labels.get(m.eventId)!.has(t))) : [];
    const group = named.length ? named : matches;
    const creations = origins;
    const label = creations.get(group[0]!.eventId)!.effect.label;
    const specific = once.filter(t => !labels.get(group[0]!.eventId)!.has(t));
    if (group.length > 1 && specific.length && group.every(o => {
      const origin = creations.get(o.eventId)!;
      return origin.sourceSeq === hit.seq && origin.effect.label === label;
    })) {
      const confirmed = group.filter(o => o.identities?.some(span => {
        const words = extractFeatures(span.quote, true);
        return specific.every(term => words.has(term));
      }));
      if (confirmed.length === 1) { selected.add(confirmed[0]!); continue; }
      if (!issues.has(first)) issues.set(first, clarification(ledger, creations, group));
    }
    for (const owner of group) selected.add(owner);
  }
  return [...selected];
}

const evidenceBlocks = (events: DialogueEvent[]) =>
  events.flatMap(event => textBlocks(event).map(block => ({seq: event.seq, ...block})));

function userEvidence(session: Session, ledgers: SessionLedger, candidates: SearchHit[], queries: string[],
  evidence: DialogueEvent[], followUps: Map<number, DialogueEvent>) {
  const bySeq = new Map<number, DialogueEvent>(evidence.map(event => [event.seq, event]));
  const links = new Map<number, Map<SourceSpan, string>>();
  const issues = new Map<SourceSpan, Ambiguity>();
  function link(seq: number, owner: SourceOwner) {
    if (!owner.links.length) return;
    const group = links.get(seq) ?? new Map<SourceSpan, string>();
    for (const span of owner.links) group.set(span, owner.eventId);
    links.set(seq, group);
  }
  const ledger = ledgers.peekLedger(session);
  if (ledger && candidates.some(hit => ledger.sourceOwners(hit.seq).length) && ledger.sourcesMatch()) {
    const entries = ledger.history();
    const hitsById = new Map<string, number[]>();
    const siblings = new Set<string>();
    for (const hit of candidates) {
      const owners = ledger.sourceOwners(hit.seq);
      const matched = matchingEvents(owners, hit, queries, entries, ledger, issues);
      for (const owner of owners) if (!matched.includes(owner)) siblings.add(owner.eventId);
      for (const owner of matched) {
        link(hit.seq, owner);
        const {eventId} = owner;
        const hits = hitsById.get(eventId) ?? [];
        hits.push(hit.seq);
        hitsById.set(eventId, hits);
      }
    }
    // Omit a neighbor only when the entire message is a separate sibling update.
    // Direct matches and all sources of the selected facts remain available.
    const siblingOnly = (event: DialogueEvent) => {
      if (candidates.some(hit => hit.seq === event.seq)) return false;
      const record = ledger.recordForSource(event.seq);
      if (!record || entries[record.revision]?.sourceSeq === event.seq) return false;
      const {decision, evidence: quotes} = record.proposal;
      if ((decision.kind !== 'set' && decision.kind !== 'cancel') ||
          !siblings.has(decision.eventId) || hitsById.has(decision.eventId)) return false;
      const blocks = textBlocks(event);
      return blocks.length === 1 && quotes.length === 1 && quotes[0]!.quote === blocks[0]!.text;
    };
    if (siblings.size) {
      for (const event of evidence) if (siblingOnly(event)) bySeq.delete(event.seq);
      for (const [hit, event] of followUps) if (siblingOnly(event)) followUps.delete(hit);
    }
    const related = entries.filter(e => e.effect && hitsById.has(e.effect.eventId));
    const seen = new Set<number>();
    for (const fact of buildFactView(related, true, 'current').facts) {
      if (seen.has(fact.recordRevision)) continue;
      seen.add(fact.recordRevision);
      const hits = hitsById.get(fact.eventId)!;
      const sourceSeq = entries[fact.recordRevision - 1]!.sourceSeq;
      link(sourceSeq, ledger.sourceOwners(sourceSeq).find(o => o.eventId === fact.eventId)!);
      for (const span of fact.evidence) {
        const {seq} = span;
        for (const hit of hits) if (seq > hit) followUps.delete(hit);
        if (bySeq.has(seq)) continue;
        const event = eventAt(session, seq);
        if (event?.type === 'user/message' && isTextOriginal(event)) bySeq.set(seq, event);
      }
    }
  }
  // Without a linked change, allow one intervening user turn.
  for (const event of followUps.values()) bySeq.set(event.seq, event);
  return evidenceBlocks([...bySeq.values()].sort((a, b) => a.seq - b.seq)).map(block => {
    const scoped = [...(links.get(block.seq) ?? [])].filter(([span]) => span.blockIndex === block.blockIndex)
      .map(([span, eventId]) => ({eventId, quote: span.quote}));
    if (!issues.size) return scoped.length ? {...block, links: scoped} : block;
    const ambiguities = [...issues].filter(([span]) => span.seq === block.seq && span.blockIndex === block.blockIndex)
      .map(([,issue]) => issue);
    return {...block, ...(scoped.length && {links:scoped}), ...(ambiguities.length && {ambiguities})};
  });
}

const searchTool = (ledgers: SessionLedger): PluginToolDefinition => ({
  name: pluginToolNames[0],
  description: '用 query 或 queries 查本会话原话。查用户用 role=user，翻页用 offset=nextOffset。',
  parameters: closed({...queryFields, role: {type: 'string', enum: ['user', 'assistant']},
    order: {type: 'string', enum: ['relevance', 'recent']}, offset: seqSchema}, []),
  output: output({
    candidates: itemList(closed({seq: seqSchema, score: {type: 'number'}, matchedFeatures: itemList(stringSchema)})),
    evidence: itemList(closed({seq: seqSchema, blockIndex: seqSchema, text: stringSchema,
      links: itemList(closed({eventId: stringSchema, quote: stringSchema})),
      ambiguities: itemList(closed({candidates:itemList(closed({eventId:stringSchema,expectedRevision:seqSchema})),
        question:stringSchema,originalHints:itemList(stringSchema),cancelled:itemList(stringSchema),pendingId:stringSchema},
        ['candidates','question']))}, ['seq', 'blockIndex', 'text'])),
    hasMoreCandidates: {type: 'boolean'}, nextOffset: nextOffsetSchema,
  }),
  isConcurrencySafe: () => true,
  async execute(raw, exec) {
    const session = sessionFor(exec);
    const args = object(raw, [], ['query', 'queries', 'role', 'order', 'offset']);
    const queries = searchQueries(args, true);
    const {role, order} = args;
    if (role !== undefined && role !== 'user' && role !== 'assistant') throw Error('role 请选择 user 或 assistant。');
    if (order !== undefined && order !== 'relevance' && order !== 'recent') throw Error('order 请选择 relevance 或 recent。');
    const offset = Object.hasOwn(args, 'offset') ? seq(args.offset) : 0;
    const result = searchOriginals(session, queries, session.seq - 1, offset,
      event => isTextOriginal(event) && (!role || dialogueMessage(event).role === role), order);
    if (result.error !== undefined) throw Error(result.error);
    const {candidates, hasMoreCandidates} = result;
    const evidence = role === 'user' && candidates.length
      ? userEvidence(session, ledgers, candidates, queries, result.evidence, result.followUps) : evidenceBlocks(result.evidence);
    return {
      candidates: candidates.map(({seq, score, matchedFeatures}) => ({seq, score, matchedFeatures})),
      evidence,
      hasMoreCandidates, nextOffset: hasMoreCandidates ? offset + candidates.length : null,
    };
  },
});

const readTool: PluginToolDefinition = {
  name: pluginToolNames[1],
  description: '读 seqs、aroundSeq 前后各 window 条，或 offset/limit 分页。fromEnd 倒翻，afterUserSeq 只读该条之后的用户原话。',
  parameters: closed({seqs: {type: 'array', items: seqSchema, maxItems: 20}, aroundSeq: seqSchema,
    window: {type: 'integer', minimum: 1, maximum: 5}, offset: seqSchema, afterUserSeq: seqSchema,
    limit: {type: 'integer', minimum: 1, maximum: 20}, fromEnd: {type: 'boolean'}}, []),
  output: output({
    events: itemList(closed({seq: seqSchema, role: stringSchema, blocks: itemList(closed({blockIndex: seqSchema, text: stringSchema}))})),
    hasMoreOriginals: {type: 'boolean'}, nextOffset: nextOffsetSchema,
  }),
  isConcurrencySafe: () => true,
  async execute(raw, exec) {
    const session = sessionFor(exec);
    const args = object(raw);
    if (Object.hasOwn(args, 'seqs')) {
      fields(args, ['seqs']);
      const seqs = array(args.seqs).map(seq);
      if (seqs.length > 20) throw Error('每次最多读取 20 条原话。');
      const events = seqs.map(index => {
        const event = eventAt(session, index);
        if (!event || !isDialogue(event) || !isTextOriginal(event)) throw Error(`当前会话找不到 seq=${index} 的原始对话文本。`);
        return compactOriginal(event);
      });
      return {events, hasMoreOriginals: false, nextOffset: null};
    }
    if (Object.hasOwn(args, 'aroundSeq')) {
      fields(args, ['aroundSeq'], ['window']);
      const center = seq(args.aroundSeq);
      const radius = Object.hasOwn(args, 'window') ? integer(args.window, 1, 5) : 2;
      const anchor = eventAt(session, center);
      if (!anchor || !isDialogue(anchor) || !isTextOriginal(anchor)) throw Error(`当前会话找不到 seq=${center} 的原始对话文本。`);
      const before = readFrom(session, center - 1, -1, radius).reverse();
      const after = readFrom(session, center + 1, 1, radius);
      const events = [...before, anchor, ...after].map(compactOriginal);
      return {events, hasMoreOriginals: false, nextOffset: null};
    }
    const userOnly = Object.hasOwn(args, 'afterUserSeq');
    fields(args, [], ['offset', 'limit', userOnly ? 'afterUserSeq' : 'fromEnd']);
    const offset = Object.hasOwn(args, 'offset') ? seq(args.offset) : 0;
    const limit = Object.hasOwn(args, 'limit') ? integer(args.limit, 1, 20) : 5;
    if (Object.hasOwn(args, 'fromEnd') && typeof args.fromEnd !== 'boolean') throw Error('fromEnd 需要布尔值。');
    let start = 0;
    if (userOnly) {
      const anchor = eventAt(session, seq(args.afterUserSeq));
      if (anchor?.type !== 'user/message' || !isTextOriginal(anchor)) throw Error('afterUserSeq 需要用户原话编号。');
      start = anchor.seq + 1;
    }
    const page = args.fromEnd ? readFrom(session, session.seq - 1, -1, limit + 1, offset)
      : readFrom(session, start, 1, limit + 1, offset, userOnly);
    const hasMoreOriginals = page.length > limit;
    if (hasMoreOriginals) page.pop();
    if (args.fromEnd) page.reverse();
    return {events: page.map(compactOriginal), hasMoreOriginals, nextOffset: hasMoreOriginals ? offset + limit : null};
  },
};

type UpdateResult = ReturnType<typeof summarizeEvents> & {entry: EventEntryMeta; notApplied?: 'already_cancelled'};

type StageEntry = (session: Session, entry: LedgerEntry, callId?: string) => void;
function updateTool(ledgers: SessionLedger, stage?: StageEntry): PluginToolDefinition {
  const summary = output({events: itemList({type: 'object'}), pending: itemList({type: 'object'})});
  return {
    name: pluginToolNames[2],
    description: '逐项引用块内唯一子句，共指不拆。默认 sourceSeq 最新用户消息，seq 同 sourceSeq，blockIndex 为 0。resolve 仅在确认专名时加 identityQuote，须同引原消息的专名和含该名称的澄清。',
    parameters: closed({
      sourceSeq: seqSchema,
      decision: {type: 'object', description: '按 kind 填字段。create 用 eventId,label,attributes。set/cancel/unchanged 用 eventId,expectedRevision，set 另填 changes。attributes 和 changes 为非空字符串映射。ambiguous 用 candidates 数组（至少两个 eventId,expectedRevision 对象）、intent（kind 为 set 时带 changes 或 kind 为 cancel）、question。用户后续澄清才用 resolve（pendingId,eventId）。insufficient_evidence 用 reason,question。no_event 无其他字段。'},
      evidence: itemList(closed({
        seq: seqSchema, blockIndex: seqSchema, quote: stringSchema,
      }, ['quote'])),
    }, ['decision', 'evidence']),
    output: {
      schema: closed({...summary.schema.properties, notApplied: stringSchema, entry: closed({
        kind: stringSchema, sourceSeq: seqSchema, proposal: {type: 'object'},
      })}, ['events','pending','entry']),
      render(args, value) {
        // DSH keeps this text in history. Retain the complete structured result and recovery metadata separately.
        const {events, pending, notApplied} = value as UpdateResult;
        const {decision} = args as {decision: EventDecision};
        const ids = new Set(decision.kind === 'ambiguous' ? decision.candidates.map(c => c.eventId)
          : 'eventId' in decision ? [decision.eventId] : []);
        const related = events.filter(event => ids.has(event.eventId));
        const otherEventCount = events.length - related.length;
        return summary.render(args, {events: related, pending, notApplied, ...(otherEventCount ? {otherEventCount} : {})});
      },
      presentationMeta: (_args, value) => (value as UpdateResult).entry,
    },
    isConcurrencySafe: () => false,
    async execute(raw, exec) {
      const session = sessionFor(exec);
      if (exec.parent !== undefined) throw Error('事件更新需要原生工具调用以保存恢复记录。');
      const args = object(raw, ['decision', 'evidence'], ['sourceSeq']);
      const sourceSeq = Object.hasOwn(args, 'sourceSeq') ? seq(args.sourceSeq) : undefined;
      const evidence = array(args.evidence).map(item => {
        const quote = object(item, ['quote'], ['seq', 'blockIndex']);
        return {sessionId: session.id, ...(Object.hasOwn(quote, 'seq') ? {seq: seq(quote.seq)} : {}),
          blockIndex: Object.hasOwn(quote, 'blockIndex') ? seq(quote.blockIndex) : 0, quote: text(quote.quote)};
      });
      const ledger = ledgers.getLedger(session);
      const previousRevision = ledger.revision;
      const entry = ledgers.recordEventWithQuotes(session, sourceSeq, args.decision, evidence);
      const result: UpdateResult = {
        ...summarizeEvents(ledger),
        ...(entry.proposal.decision.kind === 'resolve' && entry.effect?.kind === 'unchanged'
          ? {notApplied: 'already_cancelled' as const} : {}),
        entry: recoveryEntry(ledger, entry),
      };
      if (stage && entry.revision > previousRevision && entry.effect && entry.effect.kind !== 'unchanged')
        stage(session, entry, exec.callId);
      return result;
    },
  };
}

function crossSessionTool(archive: CrossSessionArchive): PluginToolDefinition {
  return {
    name: archiveToolName,
    description: '默认查其他会话有效事项，无关键词按更新倒序。',
    parameters: closed({...queryFields, status: {type: 'string', enum: ['active', 'cancelled', 'all']},
      limit: {type: 'integer', minimum: 1, maximum: 20}, offset: seqSchema, includeCurrentSession: {type: 'boolean'}}, []),
    output: output({items: itemList({type: 'object'}), total: seqSchema, hasMore: {type: 'boolean'}, nextOffset: nextOffsetSchema}),
    isConcurrencySafe: () => true,
    async execute(raw, exec) { return archive.search(sessionFor(exec).id, raw); },
  };
}

export function registerPluginTools(runtime: PluginToolRuntime, ledgers: SessionLedger, archive?: CrossSessionArchive,
  stage?: StageEntry): () => void {
  const disposers: (() => void)[] = [];
  const dispose = () => {
    for (const unregister of disposers.splice(0).reverse()) unregister();
  };
  try {
    for (const tool of [searchTool(ledgers), readTool, updateTool(ledgers, stage)]) disposers.push(runtime.register(tool));
    if (archive) disposers.push(runtime.register(crossSessionTool(archive)));
  } catch (error) {
    dispose();
    throw error;
  }
  return dispose;
}
