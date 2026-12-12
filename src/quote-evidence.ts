import type { EventLedger } from './event-ledger.ts';
import type { SourceVersion } from './memory-contracts.ts';
import { parseEventResponse } from './adapter-response.ts';
import { array, integer, object, text } from './experiment-validation.ts';
import type { materialBundle } from './minimal-material.ts';

export function uniqueQuoteStart(original: string, quote: string): number {
  const start = original.indexOf(quote);
  if (start < 0 || original.indexOf(quote, start + 1) !== -1) throw Error('unique exact quote required');
  return start;
}

/** Explicit quote-only protocol. Legacy coordinate responses are rejected, never repaired. */
export function locateQuotedProposal(raw: unknown, bundle: Pick<ReturnType<typeof materialBundle>, 'current' | 'selectedOriginals' | 'linkedOriginals'>, ledger: EventLedger) {
  const data = object(raw, ['decision', 'evidence']);
  const supplied = new Map([bundle.current, ...bundle.selectedOriginals, ...bundle.linkedOriginals]
    .map(material => [material.seq, material]));
  const checked = new Set<number>();
  const locations: {method: 'locally_located_exact_quote'; sessionId: string; seq: number; blockIndex: number;
    start: number; end: number; sourceVersion: SourceVersion}[] = [];
  const evidence = array(data.evidence).map(value => {
    const e = object(value, ['sessionId', 'seq', 'blockIndex', 'quote']);
    const sessionId = text(e.sessionId), seq = integer(e.seq), blockIndex = integer(e.blockIndex), quote = text(e.quote);
    const material = supplied.get(seq);
    if (sessionId !== ledger.sessionId || seq > bundle.current.seq || !material) {
      throw Error('quote source not supplied to interpretation');
    }
    if (!checked.has(seq)) {
      if (!ledger.sourceMatches(material.version)) throw Error('stale source material');
      checked.add(seq);
    }
    const block = material.event.data.content[blockIndex];
    if (!block || block.type !== 'text') throw Error('quote source block is not text');
    const source = ledger.source(seq);
    if (source.type !== 'user/message' || source.data.source.kind !== 'user') throw Error('quote source is not a user original');
    const original = source.data.content[blockIndex];
    if (original?.type !== 'text' || original.text !== block.text) throw Error('supplied quote block differs from original');
    const start = uniqueQuoteStart(block.text, quote);
    const end = start + quote.length;
    locations.push({method: 'locally_located_exact_quote', sessionId, seq, blockIndex, start, end,
      sourceVersion: {...material.version}});
    return {sessionId, seq, blockIndex, start, end, quote};
  });
  // Retain the existing closed decision/span schema and the ledger's source/revision checks.
  return {proposal: parseEventResponse({decision: data.decision, evidence}), locations};
}
