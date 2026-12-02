import type { CommandResult } from '@deepseek-ai/dsh-commands';
import type { Session } from '@deepseek-ai/dsh-session';
import { dialogueSnapshot, type DialogueEvent } from './originals.ts';
import { array, text } from './experiment-validation.ts';

const PAGE_SIZE = 5;
const USAGE = '用法：/context-search 问题；翻页请使用返回的 nextCommand。';

export function searchQueries(args: {query?: unknown; queries?: unknown}, required: boolean): string[] {
  const queries = args.queries === undefined ? [] : array(args.queries).map(text);
  if (args.queries !== undefined && !queries.length) throw Error('queries 需要 1～6 条非空线索。');
  if (args.query !== undefined) queries.unshift(text(args.query));
  if ((required && !queries.length) || queries.length > 6 || queries.reduce((n, q) => n + q.length, 0) > 2048)
    throw Error('提供 1～6 条检索线索，总长度最多 2048 字符。');
  return queries.map(query => query.trim());
}

// Normalization is for matching only. Returned evidence always uses the native event.
export function extractFeatures(text: string, document = false): Set<string> {
  const normalized = text.normalize('NFKC').toLowerCase().replace(/(\p{Script=Han}+)/gu, ' $1 ');
  const result = new Set<string>();
  for (const token of normalized.match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (/^\p{Script=Han}+$/u.test(token)) {
      const chars = Array.from(token);
      if (document || chars.length === 1) for (const char of chars) result.add(char);
      for (let i = 1; i < chars.length; i++) result.add(chars[i - 1]! + chars[i]!);
    } else result.add(token);
  }
  return result;
}

export function scoreDocuments(documents: Set<string>[], wanted: string[]) {
  const weights = new Map(wanted.map(term => {
    const frequency = documents.filter(doc => doc.has(term)).length;
    return [term, Math.log(1 + (documents.length - frequency + 0.5) / (frequency + 0.5))];
  }));
  return documents.flatMap((doc, index) => {
    const matchedFeatures = wanted.filter(term => doc.has(term));
    if (!matchedFeatures.length) return [];
    const score = matchedFeatures.reduce((sum, term) => sum + weights.get(term)!, 0);
    return [{index, score, matchedFeatures}];
  });
}

export function searchOriginals(session: Session, question: string | readonly string[], snapshotSeq: number, offset: number,
  include?: (event: DialogueEvent) => boolean, order: 'relevance' | 'recent' = 'relevance') {
  const queries = typeof question === 'string' ? [question] : question;
  const wanted = [...extractFeatures(queries.join('\n'))];
  if (!wanted.length) return {error: USAGE};

  const snapshot = dialogueSnapshot(session, snapshotSeq);
  const dialogue = include ? snapshot.filter(include) : snapshot;
  let skippedNonTextBlocks = 0;
  let scannedTextCharacters = 0;
  const documents = dialogue.map(event => {
    const message = event.type === 'user/message' ? event.data : event.data.message;
    const terms = new Set<string>();
    for (const block of message.content) {
      if (block.type !== 'text') { skippedNonTextBlocks++; continue; }
      scannedTextCharacters += block.text.length;
      for (const term of extractFeatures(block.text, true)) terms.add(term);
    }
    return terms;
  });
  const candidates = scoreDocuments(documents, wanted).map(({index, score, matchedFeatures}) => {
    // Neighbors are context, not a claim of coreference or current factual authority.
    const contextSeqs = dialogue.slice(Math.max(0, index - 1), index + 2)
      .filter(event => event.seq !== dialogue[index]!.seq).map(event => event.seq);
    return { seq: dialogue[index]!.seq, score, matchedFeatures, contextSeqs };
  }).sort((a, b) => order === 'recent' ? b.seq - a.seq : b.score - a.score || b.seq - a.seq);
  if (offset > candidates.length) return {error: '偏移超过当前快照候选范围；请从第一页重新查询。'};
  const page = candidates.slice(offset, offset + PAGE_SIZE);
  const evidenceSeqs = new Set(page.flatMap(candidate => [candidate.seq, ...candidate.contextSeqs]));
  const hasMoreCandidates = offset + page.length < candidates.length;
  return {
    candidates: page, candidatesTotal: candidates.length, hasMoreCandidates,
    evidence: dialogue.filter(event => evidenceSeqs.has(event.seq)),
    scannedDialogueCount: dialogue.length,
    searchableDialogueCount: documents.filter(doc => doc.size > 0).length,
    skippedNonTextBlocks, scannedTextCharacters,
  };
}

export function searchHistory(session: Session, rawInput: string): CommandResult {
  let question = rawInput.trim();
  let snapshotSeq = session.seq - 1;
  let offset = 0;
  if (question.startsWith('--')) {
    const match = /^--at (0|[1-9][0-9]*) --offset (0|[1-9][0-9]*) -- ([\s\S]+)$/u.exec(question);
    if (!match) return { kind: 'error', text: USAGE };
    snapshotSeq = Number(match[1]);
    offset = Number(match[2]);
    question = match[3]!.trim();
  }
  if (!Number.isSafeInteger(snapshotSeq) || snapshotSeq < 0 || snapshotSeq >= session.seq ||
      !Number.isSafeInteger(offset) || question.length === 0 || question.length > 2048) {
    return { kind: 'error', text: USAGE };
  }
  const result = searchOriginals(session, question, snapshotSeq, offset);
  if (result.error !== undefined) return {kind: 'error', text: result.error};
  const {candidates, candidatesTotal, evidence, hasMoreCandidates, scannedDialogueCount,
    searchableDialogueCount, skippedNonTextBlocks, scannedTextCharacters} = result;
  return { kind: 'success', text: JSON.stringify({
    sessionId: session.id, method: 'lexical-original-v1', question, snapshotSeq,
    searchScope: 'current-session-user-assistant-text-blocks',
    status: candidatesTotal ? 'lexical_candidates' : 'no_lexical_match',
    scanComplete: true,
    originalReview: {
      totalDialogueCount: scannedDialogueCount,
      startCommand: scannedDialogueCount ? `/context-review --at ${snapshotSeq} --offset 0` : null,
    },
    scannedDialogueCount,
    searchableDialogueCount,
    skippedNonTextBlocks, scannedTextCharacters,
    candidatesTotal, offset, candidates,
    evidence,
    hasMoreCandidates,
    nextCommand: hasMoreCandidates
      ? `/context-search --at ${snapshotSeq} --offset ${offset + PAGE_SIZE} -- ${question}` : null,
    notice: '仅返回字面候选。即使未命中，也可查看原话核对是否提过、指代和更正。',
  }, null, 2) };
}
