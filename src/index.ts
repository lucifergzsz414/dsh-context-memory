import type { Context } from '@deepseek-ai/cordis';
import { isDeepStrictEqual } from 'node:util';
import type { CommandResult } from '@deepseek-ai/dsh-commands';
import type { Session } from '@deepseek-ai/dsh-session';
import { searchHistory } from './search.ts';
import { isDialogue, type DialogueEvent } from './originals.ts';
import { reviewOriginals } from './review.ts';
import type { FactView, LedgerEntry } from './memory-contracts.ts';
import { createSessionLedger, eventEntryKind, eventUpdateToolName, type SessionLedger } from './session-ledger.ts';
import { CrossSessionArchive } from './cross-session-archive.ts';
import { registerPluginTools, type PluginToolRuntime } from './plugin-tools.ts';
import { registerFactContext, registerToolGuidance } from './plugin-prompt.ts';

export const name = 'context-memory';
const PAGE_SIZE = 20;
const ARCHIVE_HINT = '关键词 | --all | --compact | --remove <sessionId> <eventId> | --clear';
const EMPTY_FACT_VIEW: FactView = {
  ledgerRevision: 0, mode: 'current', facts: [], completeness: {status: 'complete', scope: 'registered_sources'},
};
function success(value: object): CommandResult {
  return { kind: 'success', text: JSON.stringify(value, null, 2) };
}

function query(session: Session, rawInput: string): CommandResult {
  const input = rawInput.trim();
  const match = /^(?:(before)\s+)?(0|[1-9][0-9]*)$/u.exec(input);
  if (input !== '' && (!match || !Number.isSafeInteger(Number(match[2])))) {
    return { kind: 'error', text: '用法：/context-history [事件编号 | before 事件编号]' };
  }
  const seq = match ? Number(match[2]) : undefined;
  const envelope = { sessionId: session.id, view: 'raw-log' };

  if (seq !== undefined && !match?.[1]) {
    const event = session.events.find(event => event.seq === seq);
    if (!event || !isDialogue(event)) {
      return { kind: 'error', text: `当前会话未找到编号 ${seq} 的用户或助手完整消息；这不代表相关事实从未说过。` };
    }
    // Return the complete immutable source event, not a paraphrase or projection.
    return success({ ...envelope, event });
  }

  const events = session.events.filter((event): event is DialogueEvent =>
    isDialogue(event) && (seq === undefined || event.seq < seq));
  const page = events.slice(-PAGE_SIZE);
  return success({
    ...envelope,
    entries: page.map(event => {
      const message = event.type === 'user/message' ? event.data : event.data.message;
      return {
        seq: event.seq, time: event.time, role: message.role, messageId: message.id,
        sourceKind: message.source.kind,
        surfaceOp: event.surfaceOp, sourceEventSeqs: event.sourceEventSeqs,
      };
    }),
    nextBeforeSeq: events.length > PAGE_SIZE ? page[0]!.seq : null,
  });
}

function registerCommands(ctx: Context, ledgers: SessionLedger, archive?: CrossSessionArchive): void {
  ctx.effect(() => ctx.commands.register({
    name: 'context-history',
    description: '查询当前会话原始消息；日志中可能包含后来被更正或替换的内容',
    input: { hint: '事件编号，或 before 事件编号；留空列出最近 20 条' },
    handler: ({ agent, rawInput }) => query(agent.session, rawInput),
  }), 'context-history command');
  ctx.effect(() => ctx.commands.register({
    name: 'context-search',
    description: '按问题的文字线索查找当前会话原话；不生成事实回答',
    input: { hint: '问题；翻页使用结果中的 nextCommand' },
    handler: ({ agent, rawInput }) => searchHistory(agent.session, rawInput),
  }), 'context-search command');
  ctx.effect(() => ctx.commands.register({
    name: 'context-review',
    description: '分批回查当前会话快照全部原始对话；不判断语义或生成回答',
    input: { hint: '--at 快照编号 --offset 偏移；使用搜索返回的入口' },
    handler: ({ agent, rawInput }) => reviewOriginals(agent.session, rawInput),
  }), 'context-review command');
  ctx.effect(() => ctx.commands.register({
    name: 'context-events',
    description: '查看当前会话的有效事件事实与待澄清事项',
    handler: ({ agent, rawInput }) => {
      if (rawInput.trim()) return {kind: 'error', text: '用法：/context-events'};
      const ledger = ledgers.peekLedger(agent.session);
      return success({factView: ledger?.factView('current') ?? EMPTY_FACT_VIEW, pending: ledger?.pending() ?? []});
    },
  }), 'context-events command');
  ctx.effect(() => ctx.commands.register({
    name: 'context-archive', description: '查询跨会话事项，压缩旧修订、删除指定事项或清空归档',
    input: {hint: ARCHIVE_HINT},
    handler: ({agent, rawInput}) => {
      if (!archive) return {kind: 'success', text: '跨会话归档未启用，请配置 archivePath。'};
      const input = rawInput.trim();
      if (input === '--clear') {
        archive.clear();
        return success({cleared: true});
      }
      if (input === '--compact') return success({compacted: true, ...archive.compact()});
      if (input === '--all') return success(archive.search(agent.session.id, {status: 'all'}));
      if (input.startsWith('--')) {
        const ids = /^--remove\s+("(?:\\.|[^"\\])*"|[^\s"]+)\s+("(?:\\.|[^"\\])*"|[^\s"]+)$/u.exec(input);
        if (ids) {
          let parts: string[];
          try { parts = ids.slice(1).map(id => id.startsWith('"') ? JSON.parse(id) as string : id); }
          catch { return {kind: 'error', text: '用法：/context-archive --remove <sessionId> <eventId>，带空格的 ID 请使用 JSON 双引号。'}; }
          if (parts[0]!.trim() && parts[1]!.trim()) return success(archive.remove(parts[0]!, parts[1]!));
        }
        return {kind: 'error', text: `用法：/context-archive [${ARCHIVE_HINT}]`};
      }
      return success(archive.search(agent.session.id, input ? {query: input} : {}));
    },
  }), 'context-archive command');
}

// An execute() return is provisional until DSH publishes its successful tool/result.
function archiveOnSuccess(ctx: Context, ledgers: SessionLedger, archive: CrossSessionArchive) {
  const staged = new WeakMap<Session, Map<string, LedgerEntry>>();
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'tool/result') return;
    const id = event.data.message.source.callId;
    const calls = staged.get(session);
    if (!calls) return;
    const entry = calls.get(id);
    if (!entry) return;
    calls.delete(id);
    if (event.data.error || event.data.message.content[0]?.isError) return;
    const at = event.sourceEventSeqs?.[0];
    const call = at === undefined ? session.events.slice(0, event.seq).reverse().find(e => e.type === 'tool/call' && e.data.callId === id) : session.events[at];
    if (call?.type !== 'tool/call' || call.data.name !== eventUpdateToolName || call.data.callId !== id ||
        call.data.turn !== event.data.turn || call.data.step !== event.data.step || entry.sourceSeq >= call.seq ||
        !isDeepStrictEqual(event.data.meta, {kind: eventEntryKind, sourceSeq: entry.sourceSeq, proposal: entry.proposal})) return;
    archive.record(ledgers.getLedger(session), entry);
  });
  return (session: Session, entry: LedgerEntry, callId?: string) => {
    const last = session.events.at(-1);
    const id = callId ?? (last?.type === 'tool/call' && last.data.name === eventUpdateToolName ? last.data.callId : undefined);
    if (!id) return;
    const calls = staged.get(session) ?? new Map<string, LedgerEntry>();
    calls.set(id, entry);
    staged.set(session, calls);
  };
}

export interface ContextMemoryConfig { archivePath?: string }

export function apply(ctx: Context, config?: ContextMemoryConfig): void {
  const ledgers = createSessionLedger(ctx);
  const archive = config?.archivePath === undefined ? undefined : new CrossSessionArchive(config.archivePath);
  const stage = archive && archiveOnSuccess(ctx, ledgers, archive);
  ctx.inject(['commands'], service => registerCommands(service, ledgers, archive));
  ctx.inject(['tools'], service => {
    service.effect(() => registerPluginTools(service.get('tools') as PluginToolRuntime, ledgers, archive, stage), 'context-memory tools');
    service.inject(['systemPrompt'], prompt => {
      prompt.effect(() => registerToolGuidance(prompt.systemPrompt, !!archive), 'context-memory guidance');
    });
  });
  ctx.inject(['systemPrompt'], service => {
    registerFactContext(service, ledgers);
  });
}
