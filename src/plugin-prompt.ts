import type { Context } from '@deepseek-ai/cordis';
import type { SystemPrompt } from '@deepseek-ai/dsh-system-prompt';
import type {} from '@deepseek-ai/dsh-agent';
import { summarizeEvents, type SessionLedger } from './session-ledger.ts';

const factsName = 'context-memory:facts';

export function registerToolGuidance(prompt: SystemPrompt, crossSession = false): () => void {
  return prompt.section({
    name: 'context-memory:guidance',
    order: 2300,
    text: [
      '需要核对旧原话时，用 context_search_originals 找候选，再用 context_read_originals 读取正文。',
      '用户提出、更正、取消或澄清重要事项时，用 context_update_event 随附逐字引文（引用本轮用户原话时可省略 seq）。',
      '对象指代不明时，先用 context_update_event 登记 ambiguous 保留所有合理候选，再向用户中立追问。',
      '只记录原话明确陈述的属性，不声称已执行工具未做的提醒或外部动作。按原话核对事实视图。',
      ...(crossSession ? ['需核对其他历史会话已确认的事项时，用 context_search_cross_session，不自动改写当前会话账本。'] : []),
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
      const summary = summarizeEvents(ledger, {maxCancelled: 5});
      if (!summary.events.length && !summary.pending.length) return '';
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
