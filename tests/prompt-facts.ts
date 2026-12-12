import assert from 'node:assert/strict';
import type { summarizeEvents } from '../src/session-ledger.ts';

type Summary = ReturnType<typeof summarizeEvents>;

// Decode only in tests so the lifecycle assertions also cover the exact model-facing text.
export function readPromptFacts(text: string): Summary {
  const {eventColumns, events, pending} = JSON.parse(text);
  if (events.length < 2) {
    assert.equal(eventColumns, undefined);
    return {events, pending};
  }
  assert.deepEqual(eventColumns, ['eventId', 'label', 'revision', 'status', 'attributes', 'sourceSeqs']);
  return {events: events.map((row: unknown[]) => {
    assert.equal(row.length, eventColumns.length);
    const [eventId, label, revision, status, attributes, sourceSeqs] = row;
    if (status === 'cancelled') assert.equal(attributes, null);
    return {eventId, label, revision, status, ...(attributes === null ? {} : {attributes}), sourceSeqs};
  }), pending};
}
