import type { Session } from '@deepseek-ai/dsh-session';
import { array, fields, integer, object, text } from './experiment-validation.ts';
import { eventAt, isDialogue, type DialogueEvent } from './originals.ts';
import { searchOriginals, searchQueries } from './search.ts';
import type { CrossSessionArchive } from './cross-session-archive.ts';
import type { LedgerEntry } from './memory-contracts.ts';
import { eventEntryKind, eventUpdateToolName, summarizeEvents, type EventEntryMeta, type SessionLedger } from './session-ledger.ts';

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

function readFrom(session: Session, start: number, direction: 1 | -1, count: number, skip = 0) {
  const page: DialogueEvent[] = [];
  for (let i = start; i >= 0 && i < session.seq && page.length < count; i += direction) {
    const event = eventAt(session, i);
    if (!event || !isDialogue(event) || !isTextOriginal(event)) continue;
    if (skip) skip--;
    else page.push(event);
  }
  if (skip) throw Error('offset 超过原始对话范围。');
  return page;
}

const searchTool: PluginToolDefinition = {
  name: pluginToolNames[0],
  description: '用 query 或 queries 查本会话原话。查用户用 role=user，翻页用 offset=nextOffset。',
  parameters: closed({...queryFields, role: {type: 'string', enum: ['user', 'assistant']},
    order: {type: 'string', enum: ['relevance', 'recent']}, offset: seqSchema}, []),
  output: output({
    candidates: itemList(closed({seq: seqSchema, score: {type: 'number'}, matchedFeatures: itemList(stringSchema)})),
    evidence: itemList(closed({seq: seqSchema, blockIndex: seqSchema, text: stringSchema})),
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
    const {candidates, evidence, hasMoreCandidates} = result;
    return {
      candidates: candidates.map(({seq, score, matchedFeatures}) => ({seq, score, matchedFeatures})),
      evidence: evidence.flatMap(event => textBlocks(event).map(block => ({seq: event.seq, ...block}))),
      hasMoreCandidates, nextOffset: hasMoreCandidates ? offset + candidates.length : null,
    };
  },
};

const readTool: PluginToolDefinition = {
  name: pluginToolNames[1],
  description: '读指定 seqs、aroundSeq 前后各 window 条，或用 offset 和 limit 分页（fromEnd 从末尾翻）。',
  parameters: closed({seqs: {type: 'array', items: seqSchema, maxItems: 20}, aroundSeq: seqSchema,
    window: {type: 'integer', minimum: 1, maximum: 5}, offset: seqSchema,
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
    fields(args, [], ['offset', 'limit', 'fromEnd']);
    const offset = Object.hasOwn(args, 'offset') ? seq(args.offset) : 0;
    const limit = Object.hasOwn(args, 'limit') ? integer(args.limit, 1, 20) : 5;
    if (Object.hasOwn(args, 'fromEnd') && typeof args.fromEnd !== 'boolean') throw Error('fromEnd 需要布尔值。');
    const page = args.fromEnd ? readFrom(session, session.seq - 1, -1, limit + 1, offset)
      : readFrom(session, 0, 1, limit + 1, offset);
    const hasMoreOriginals = page.length > limit;
    if (hasMoreOriginals) page.pop();
    if (args.fromEnd) page.reverse();
    return {events: page.map(compactOriginal), hasMoreOriginals, nextOffset: hasMoreOriginals ? offset + limit : null};
  },
};

type UpdateResult = ReturnType<typeof summarizeEvents> & {entry: EventEntryMeta};

type StageEntry = (session: Session, entry: LedgerEntry, callId?: string) => void;
function updateTool(ledgers: SessionLedger, stage?: StageEntry): PluginToolDefinition {
  const summary = output({events: itemList({type: 'object'}), pending: itemList({type: 'object'})});
  return {
    name: pluginToolNames[2],
    description: '登记事项，必引 sourceSeq 的用户原话，块内唯一。默认 sourceSeq 为最新用户消息，seq 同 sourceSeq，blockIndex 为 0。',
    parameters: closed({
      sourceSeq: seqSchema,
      decision: {type: 'object', description: '按 kind 填字段。create 用 eventId,label,attributes。set/cancel/unchanged 用 eventId,expectedRevision，set 另填 changes。attributes 和 changes 为非空字符串映射。ambiguous 用 candidates 数组（至少两个 eventId,expectedRevision 对象）、intent（kind 为 set 时带 changes 或 kind 为 cancel）、question。用户后续澄清才用 resolve（pendingId,eventId）。insufficient_evidence 用 reason,question。no_event 无其他字段。'},
      evidence: itemList(closed({
        seq: seqSchema, blockIndex: seqSchema, quote: stringSchema,
      }, ['quote'])),
    }, ['decision', 'evidence']),
    output: {
      schema: closed({...summary.schema.properties, entry: closed({
        kind: stringSchema, sourceSeq: seqSchema, proposal: {type: 'object'},
      })}),
      render(args, value) {
        // DSH keeps this text in history. Retain the complete structured result and recovery metadata separately.
        const {events, pending, entry} = value as UpdateResult;
        const {decision} = entry.proposal;
        const ids = new Set(decision.kind === 'ambiguous' ? decision.candidates.map(c => c.eventId)
          : 'eventId' in decision ? [decision.eventId] : []);
        const related = events.filter(event => ids.has(event.eventId));
        const otherEventCount = events.length - related.length;
        return summary.render(args, {events: related, pending, ...(otherEventCount ? {otherEventCount} : {})});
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
        entry: {kind: eventEntryKind, sourceSeq: entry.sourceSeq, proposal: entry.proposal},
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
    for (const tool of [searchTool, readTool, updateTool(ledgers, stage)]) disposers.push(runtime.register(tool));
    if (archive) disposers.push(runtime.register(crossSessionTool(archive)));
  } catch (error) {
    dispose();
    throw error;
  }
  return dispose;
}
