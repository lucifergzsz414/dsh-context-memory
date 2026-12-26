import type { Context } from '@deepseek-ai/cordis';
import type { SystemPrompt } from '@deepseek-ai/dsh-system-prompt';
import type {} from '@deepseek-ai/dsh-agent';
import { summarizeEvents, type SessionLedger } from './session-ledger.ts';

const factsName = 'context-memory:facts';
const eventColumns = ['eventId', 'label', 'revision', 'status', 'attributes', 'sourceSeqs'] as const;

export function registerToolGuidance(prompt: SystemPrompt, crossSession = false): () => void {
  return prompt.section({
    name: 'context-memory:guidance',
    order: 2300,
    text: [
      'context_search_originals 已含原话，需核对发言者、补查后续更正或取消时再用 context_read_originals。',
      '新增、修改、取消或澄清重要事项用 context_update_event，逐字引用本轮用户原话可省略 seq。',
      '单项不明先用 context_update_event 登记 ambiguous（沿用 ambiguities 全部候选和问题），再中立追问。用户澄清才 resolve。',
      '只记录原话明确陈述的属性，不声称已执行工具未做的提醒或外部动作。按原话核对事实视图。',
      ...(crossSession ? ['用 context_search_cross_session 只读核对其他会话已归档的事项。'] : []),
    ].join('\n'),
  });
}

export function registerFactContext(ctx: Context, ledgers: SessionLedger): void {
  ctx.systemPrompt.context({
    name: factsName,
    order: 130,
    text({agent}) {
      const session = agent?.session;
      const ledger = session && ledgers.peekLedger(session);
      if (!ledger) return '';
      const {events, pending} = summarizeEvents(ledger, {maxCancelled: 5});
      if (!events.length && !pending.length) return '';
      // From two events onward a shared header is smaller than repeating the keys.
      const summary = events.length < 2 ? {events, pending} : {
        eventColumns, events: events.map(event => eventColumns.map(key => event[key] ?? null)), pending,
      };
      // The native renderer interprets double opening braces as variables. Keep the JSON text literal.
      return JSON.stringify(summary).replace(/\{(?=\{)/gu, '\\u007b');
    },
  });
  // SystemPrompt 0.1.2 retains empty providers in raw assemblies until rendering.
  ctx.on('system-prompt/assemble', (assembly, _context, next) => {
    const empty = assembly.contexts.findIndex(entry => entry.name === factsName && entry.text === '');
    if (empty !== -1) assembly.contexts.splice(empty, 1);
    return next();
  });
}
