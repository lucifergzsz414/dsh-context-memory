import type { CommandResult } from '@deepseek-ai/dsh-commands';
import type { Session } from '@deepseek-ai/dsh-session';
import { dialogueSnapshot } from './originals.ts';

export function reviewOriginals(session: Session, rawInput: string): CommandResult {
  const match = /^--at (0|[1-9][0-9]*) --offset (0|[1-9][0-9]*)$/u.exec(rawInput.trim());
  if (!match) return { kind: 'error', text: '用法：/context-review --at 快照编号 --offset 偏移' };
  const snapshotSeq = Number(match[1]);
  const offset = Number(match[2]);
  if (!Number.isSafeInteger(snapshotSeq) || snapshotSeq >= session.seq || !Number.isSafeInteger(offset)) {
    return { kind: 'error', text: '快照编号或偏移超出当前会话有效范围。' };
  }
  const originals = dialogueSnapshot(session, snapshotSeq);
  if (offset > originals.length) return { kind: 'error', text: '偏移超过快照中的原始对话数量。' };
  const page = originals.slice(offset, offset + 5);
  const hasMoreOriginals = offset + page.length < originals.length;
  return { kind: 'success', text: JSON.stringify({
    sessionId: session.id, snapshotSeq, method: 'unfiltered-original-review-v1',
    reviewScope: 'current-session-user-assistant-events-all-content-blocks',
    totalDialogueCount: originals.length, inspectedLogEventCount: snapshotSeq + 1,
    offset, count: page.length, events: page, priorPagesRequired: offset > 0,
    hasMoreOriginals,
    nextCommand: hasMoreOriginals
      ? `/context-review --at ${snapshotSeq} --offset ${offset + page.length}` : null,
    notice: '请汇总同一快照的所有原话页，核对指代和更正。',
  }, null, 2) };
}
