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

function normalize(text: string, lower = true) {
  // ASCII and basic Han are stable. The listed punctuation stays a token separator under NFKC.
  if (/[^\x00-\x7f\u4e00-\u9fff。，、！？：；“”‘’（）《》]/.test(text)) text = text.normalize('NFKC');
  return lower ? text.toLowerCase() : text;
}
const tokens = (normalized: string) => normalized.replace(/(\p{Script=Han}+)/gu, ' $1 ').match(/[\p{L}\p{N}]+/gu) ?? [];
const isHan = (term: string) => /^\p{Script=Han}+$/u.test(term);

export function extractFeatures(text: string, document = false): Set<string> {
  const result = new Set<string>();
  for (const token of tokens(normalize(text))) {
    if (isHan(token)) {
      const chars = Array.from(token);
      if (document || chars.length === 1) for (const char of chars) result.add(char);
      for (let i = 1; i < chars.length; i++) result.add(chars[i - 1]! + chars[i]!);
    } else result.add(token);
  }
  return result;
}

// Accumulate only query features, while counting searchable blocks even on a miss.
export function compileQuery(queries: readonly string[]) {
  const wanted = [...extractFeatures(queries.join('\n'))];
  const postings = new Map(wanted.map(term => [term, [] as number[]]));
  const han = wanted.filter(isHan);
  const words = wanted.filter(term => !isHan(term));
  function record(term: string, index: number) {
    const indices = postings.get(term);
    // Each document is scanned in order. Repeated words and blocks count only once.
    if (indices && indices.at(-1) !== index) indices.push(index);
  }
  function collectFeatures(terms: Set<string>, index: number) {
    if (terms.size <= wanted.length) {
      for (const term of terms) record(term, index);
    } else {
      for (const term of wanted) if (terms.has(term)) record(term, index);
    }
    return terms.size > 0;
  }
  function collect(text: string, index: number): boolean {
    // Bound repeated substring scans for long clues by tokenizing the block once.
    if (wanted.length > 32) return collectFeatures(extractFeatures(text, true), index);
    const normalized = normalize(text, words.length > 0);
    // Han unigrams and bigrams are literal substrings. Other clues require entire tokens.
    for (const term of han) if (normalized.includes(term)) record(term, index);
    if (words.length && words.some(term => normalized.includes(term))) {
      for (const token of tokens(normalized)) record(token, index);
    }
    return /[\p{L}\p{N}]/u.test(normalized);
  }
  return {postings, collect, collectFeatures};
}

export function inverseDocumentFrequency(count: number, frequency: number) {
  return Math.log(1 + (count - frequency + 0.5) / (frequency + 0.5));
}

export function scoreDocuments(postings: Map<string, number[]>, count: number) {
  const hits: {index: number; score: number; matchedFeatures: string[]}[] = [];
  for (const [term, indices] of postings) {
    const weight = inverseDocumentFrequency(count, indices.length);
    for (const index of indices) {
      const hit = hits[index] ??= {index, score: 0, matchedFeatures: []};
      hit.score += weight;
      hit.matchedFeatures.push(term);
    }
  }
  return hits.filter(Boolean);
}

export function searchOriginals(session: Session, question: string | readonly string[], snapshotSeq: number, offset: number,
  include?: (event: DialogueEvent) => boolean, order: 'relevance' | 'recent' = 'relevance') {
  const queries = typeof question === 'string' ? [question] : question;
  const {postings, collect} = compileQuery(queries);
  if (!postings.size) return {error: USAGE};

  const snapshot = dialogueSnapshot(session, snapshotSeq);
  const dialogue = include ? snapshot.filter(include) : snapshot;
  let skippedNonTextBlocks = 0;
  let scannedTextCharacters = 0;
  let searchableDialogueCount = 0;
  dialogue.forEach((event, index) => {
    const message = event.type === 'user/message' ? event.data : event.data.message;
    let searchable = false;
    for (const block of message.content) {
      if (block.type !== 'text') { skippedNonTextBlocks++; continue; }
      scannedTextCharacters += block.text.length;
      if (collect(block.text, index)) searchable = true;
    }
    if (searchable) searchableDialogueCount++;
  });
  const candidates = scoreDocuments(postings, dialogue.length);
  if (order === 'recent') candidates.reverse();
  else candidates.sort((a, b) => b.score - a.score || b.index - a.index);
  if (offset > candidates.length) return {error: '偏移超过当前快照候选范围；请从第一页重新查询。'};
  const evidence = new Set<DialogueEvent>();
  const followUps = new Map<number, DialogueEvent>();
  const page = candidates.slice(offset, offset + PAGE_SIZE).map(({index, score, matchedFeatures}) => {
    // Neighbors are context, not a claim of coreference or current factual authority.
    const window = dialogue.slice(Math.max(0, index - 1), index + 2);
    const followUp = dialogue[index + 2];
    if (followUp) followUps.set(dialogue[index]!.seq, followUp);
    for (const event of window) evidence.add(event);
    const contextSeqs = window.filter(event => event.seq !== dialogue[index]!.seq).map(event => event.seq);
    return { seq: dialogue[index]!.seq, score, matchedFeatures, contextSeqs };
  });
  const hasMoreCandidates = offset + page.length < candidates.length;
  return {
    candidates: page, candidatesTotal: candidates.length, hasMoreCandidates, followUps,
    evidence: [...evidence].sort((a, b) => a.seq - b.seq),
    scannedDialogueCount: dialogue.length,
    searchableDialogueCount,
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
