import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';

export type DialogueEvent = SessionEvent<'user/message' | 'assistant/message'>;

export function isDialogue(event: SessionEvent): event is DialogueEvent {
  return event.type === 'user/message' || event.type === 'assistant/message';
}

/** Full raw dialogue events within a validated native-log bound, never a ranked subset. */
export function dialogueSnapshot(session: Session, snapshotSeq: number): DialogueEvent[] {
  return session.events.slice(0, snapshotSeq + 1).filter(isDialogue);
}
