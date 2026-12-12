import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';

// DSH 0.2 exposes the log through methods; 0.1 exposes the immutable events array.
type SessionLog = {readonly seq: number} & ({
  eventAt(seq: number): SessionEvent | undefined;
  snapshotEvents(from?: number, to?: number): readonly SessionEvent[];
  isOwnSeq(seq: number): boolean;
} | {
  readonly events: readonly SessionEvent[];
  readonly header: {readonly seedLength?: number};
  readonly firstLiveSeq: number;
});

export function eventAt(session: SessionLog, seq: number): SessionEvent | undefined {
  return 'eventAt' in session ? session.eventAt(seq) : session.events[seq];
}

export function sessionSnapshot(session: SessionLog, from = 0, to = session.seq): readonly SessionEvent[] {
  if ('snapshotEvents' in session) return session.snapshotEvents(from, to);
  return from === 0 && to === session.seq ? session.events : session.events.slice(from, to);
}

export function isOwnSeq(session: SessionLog, seq: number): boolean {
  return 'isOwnSeq' in session ? session.isOwnSeq(seq) : seq >= (session.header.seedLength ?? session.firstLiveSeq);
}

export type DialogueEvent = SessionEvent<'user/message' | 'assistant/message'>;

export function isDialogue(event: SessionEvent): event is DialogueEvent {
  return event.type === 'user/message' || event.type === 'assistant/message';
}

/** Full raw dialogue events within a validated native-log bound, never a ranked subset. */
export function dialogueSnapshot(session: Session, snapshotSeq: number): DialogueEvent[] {
  return sessionSnapshot(session, 0, snapshotSeq + 1).filter(isDialogue);
}
