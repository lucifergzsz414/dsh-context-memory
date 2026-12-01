import type { Session } from '@deepseek-ai/dsh-session';
import { array, fields, integer, object, text } from './experiment-validation.ts';
import { dialogueSnapshot, isDialogue, type DialogueEvent } from './originals.ts';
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
  return dialogueMessage(event).content.flatMap((block, blockIndex) =>
    block.type === 'text' && block.text.length > 0 ? [{blockIndex, text: block.text}] : []);
}

function compactOriginal(event: DialogueEvent) {
  return {seq: event.seq, role: dialogueMessage(event).role, blocks: textBlocks(event)};
}

const searchTool: PluginToolDefinition = {
  name: pluginToolNames[0],
  description: '用 query 或 queries 检索当前会话原话，可按 role 筛选。order=recent 时最近命中优先，nextOffset 可继续翻页。',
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
  description: '按 seqs 精确回读、以 aroundSeq 为中心读前后各 window 条，或用 offset、limit 分页。fromEnd=true 从最新原话向前翻页。',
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
        const event = session.events[index];
        if (!event || !isDialogue(event) || !isTextOriginal(event)) throw Error(`当前会话找不到 seq=${index} 的原始对话文本。`);
        return compactOriginal(event);
      });
      return {events, hasMoreOriginals: false, nextOffset: null};
    }
    const originals = dialogueSnapshot(session, session.seq - 1).filter(isTextOriginal);
    if (Object.hasOwn(args, 'aroundSeq')) {
      fields(args, ['aroundSeq'], ['window']);
      const center = seq(args.aroundSeq);
      const radius = Object.hasOwn(args, 'window') ? integer(args.window, 1, 5) : 2;
      const index = originals.findIndex(event => event.seq === center);
      if (index < 0) throw Error(`当前会话找不到 seq=${center} 的原始对话文本。`);
      const events = originals.slice(Math.max(0, index - radius), index + radius + 1).map(compactOriginal);
      return {events, hasMoreOriginals: false, nextOffset: null};
    }
    fields(args, [], ['offset', 'limit', 'fromEnd']);
    const offset = Object.hasOwn(args, 'offset') ? seq(args.offset) : 0;
    const limit = Object.hasOwn(args, 'limit') ? integer(args.limit, 1, 20) : 5;
    if (Object.hasOwn(args, 'fromEnd') && typeof args.fromEnd !== 'boolean') throw Error('fromEnd 需要布尔值。');
    if (offset > originals.length) throw Error('offset 超过原始对话范围。');
    const end = args.fromEnd ? originals.length - offset : offset + limit;
    const events = originals.slice(Math.max(0, end - limit), end).map(compactOriginal);
    const next = offset + events.length;
    const hasMoreOriginals = next < originals.length;
    return {events, hasMoreOriginals, nextOffset: hasMoreOriginals ? next : null};
  },
};

type UpdateResult = ReturnType<typeof summarizeEvents> & {entry: EventEntryMeta};

type StageEntry = (session: Session, entry: LedgerEntry, callId?: string) => void;
function updateTool(ledgers: SessionLedger, stage?: StageEntry): PluginToolDefinition {
  const summary = output({events: itemList({type: 'object'}), pending: itemList({type: 'object'})});
  return {
    name: pluginToolNames[2],
    description: '凭当前用户逐字引文登记、更正、取消重要事项或处理歧义。只记录原话明示的属性。',
    parameters: closed({
      sourceSeq: {...seqSchema, description: '缺省时使用当前会话最新一条用户原话。'},
      decision: {type: 'object', description: '每种决定都带 kind。create 用 eventId、label、attributes。set 用 eventId、expectedRevision、changes。cancel 或 unchanged 用 eventId、expectedRevision。ambiguous 用 candidates（含 eventId 和 expectedRevision）、intent（set 带 changes 或 cancel）和 question。resolve 用 pendingId、eventId。证据不足时用 insufficient_evidence（reason、question），无事项时用 no_event。'},
      evidence: itemList(closed({
        seq: {...seqSchema, description: '缺省时使用 sourceSeq；未指定 sourceSeq 时为当前最新一条用户原话。'},
        blockIndex: seqSchema, quote: stringSchema,
      }, ['quote'])),
    }, ['decision', 'evidence']),
    output: {
      schema: closed({...summary.schema.properties, entry: closed({
        kind: stringSchema, sourceSeq: seqSchema, proposal: {type: 'object'},
      })}),
      render(args, value) {
        const {events, pending} = value as UpdateResult;
        return summary.render(args, {events, pending});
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
    description: '只读检索已确认的历史事项，默认返回其他会话的有效事项，省略线索按最近更新列出。',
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
