import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync,
  renameSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { EventLedger } from './event-ledger.ts';
import { buildFactView } from './fact-view.ts';
import type { LedgerEntry, SourceSpan } from './memory-contracts.ts';
import { dataArray, dataText, integer, object, text } from './experiment-validation.ts';
import { compileQuery, extractFeatures, inverseDocumentFrequency, scoreDocuments, searchQueries } from './search.ts';

interface ArchiveRow {
  kind: 'event-v1'; sessionId: string; sourceSeq: number; eventId: string; label: string;
  revision: number; status: 'active' | 'cancelled'; attributes: Record<string, string>;
  evidence: Omit<SourceSpan, 'sessionId'>[]; archivedAt: string;
}

const seq = (value: unknown) => integer(value, 0, Number.MAX_SAFE_INTEGER);
function parseRow(line: string): ArchiveRow {
  const r = object(JSON.parse(line), ['kind', 'sessionId', 'sourceSeq', 'eventId', 'label', 'revision', 'status',
    'attributes', 'evidence', 'archivedAt']);
  if (r.kind !== 'event-v1' || (r.status !== 'active' && r.status !== 'cancelled')) throw Error('invalid archive event');
  const archivedAt = text(r.archivedAt);
  if (new Date(archivedAt).toISOString() !== archivedAt) throw Error('invalid archive timestamp');
  const sourceSeq = seq(r.sourceSeq);
  const evidence = dataArray(r.evidence, 1).map(value => {
    const e = object(value, ['seq', 'blockIndex', 'start', 'end', 'quote']);
    const quote = text(e.quote), start = seq(e.start), end = seq(e.end);
    if (end - start !== quote.length) throw Error('invalid archive span');
    return {seq: integer(e.seq, 0, sourceSeq), blockIndex: seq(e.blockIndex), start, end, quote};
  });
  if (!evidence.some(e => e.seq === sourceSeq)) throw Error('missing archive source quote');
  const attributes = Object.fromEntries(Object.entries(object(r.attributes)).map(([key, value]) => [text(key), dataText(value, false)]));
  if ((r.status === 'active') !== (Object.keys(attributes).length > 0)) throw Error('invalid archive attributes');
  return {kind: r.kind, sessionId: text(r.sessionId), sourceSeq, eventId: text(r.eventId), label: text(r.label),
    revision: integer(r.revision, 1, Number.MAX_SAFE_INTEGER), status: r.status, attributes, evidence, archivedAt};
}

type Projection = Map<string, ArchiveRow>;
const keyFor = (row: Pick<ArchiveRow, 'sessionId' | 'eventId'>) => JSON.stringify([row.sessionId, row.eventId]);
function project(rows: Projection, row: ArchiveRow) {
  const key = keyFor(row), old = rows.get(key);
  if (old) {
    if (old.revision === row.revision) {
      if (!isDeepStrictEqual({...old, archivedAt: row.archivedAt}, row)) throw Error('conflicting archive revision');
      return;
    }
    const [earlier, later] = old.revision < row.revision ? [old, row] : [row, old];
    if (earlier.status === 'cancelled' && later.status === 'active') throw Error('cancelled archive event cannot be revived');
    if (row.revision < old.revision) return;
    rows.delete(key); // Preserve append order when distinct events share a timestamp.
  }
  rows.set(key, row);
}

// Projection replaces the row on revision. Its terms have the same lifetime.
const quoteTerms = new WeakMap<ArchiveRow, Set<string>>();
function quoteFeatures(row: ArchiveRow) {
  let terms = quoteTerms.get(row);
  if (!terms) {
    terms = extractFeatures(row.evidence.map(e => e.quote).join('\n'), true);
    quoteTerms.set(row, terms);
  }
  return terms;
}

// A quotation can pick up the subject without repeating its name. Only use
// shared terms that distinguish it better than the label, never to add rows.
function sharedClues(rows: ArchiveRow[], anchor: ArchiveRow, query: Map<string, number[]>) {
  const scores = new Map<number, number>();
  const subjects = rows.reduce((n, row) => n + Number(row.label === anchor.label), 0);
  if (subjects <= 2) return scores;
  const clues = compileQuery([...quoteFeatures(anchor)].filter(t => t.length > 1 && !query.has(t)));
  if (!clues.postings.size) return scores;
  rows.forEach((row, i) => clues.collectFeatures(quoteFeatures(row), i));
  for (const indices of clues.postings.values()) {
    if (indices.length < 2 || indices.length >= subjects) continue;
    const weight = Math.log((subjects + 0.5) / (indices.length + 0.5));
    for (const i of indices) if (rows[i]!.label === anchor.label)
      scores.set(i, Math.max(scores.get(i) ?? 0, weight));
  }
  return scores;
}

export class CrossSessionArchive {
  private readonly path: string;
  private cached?: {stamp: string; rows: Projection};
  private writeFailed = false;
  constructor(path: string) {
    this.path = resolve(text(path));
    this.stat();
  }

  private stat() {
    const parent = dirname(this.path);
    if (relative(parent, realpathSync.native(parent))) throw Error('归档目录不能经过符号链接。');
    const stat = lstatSync(this.path, {bigint: true, throwIfNoEntry: false});
    if (stat && (!stat.isFile() || stat.nlink !== 1n)) throw Error('归档必须是独立文件，不能使用链接。');
    return stat;
  }

  private stamp(stat: ReturnType<CrossSessionArchive['stat']>) {
    return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/') : 'missing';
  }

  private read(stat: ReturnType<CrossSessionArchive['stat']>) {
    const rows: Projection = new Map();
    let beforeRows = 0;
    if (stat?.size) {
      const bytes = readFileSync(this.path);
      if (bytes.at(-1) !== 10) throw Error('归档末行不完整。');
      const lines = new TextDecoder('utf-8', {fatal: true}).decode(bytes.subarray(0, -1)).split('\n');
      beforeRows = lines.length;
      for (const [i, line] of lines.entries()) {
        try { project(rows, parseRow(line)); }
        catch { throw Error(`归档第 ${i + 1} 行无效。`); }
      }
    }
    return {rows, beforeRows};
  }

  private load(stat: ReturnType<CrossSessionArchive['stat']>): Projection {
    const stamp = this.stamp(stat);
    if (this.cached?.stamp !== stamp) this.cached = {stamp, rows: this.read(stat).rows};
    return this.cached.rows;
  }

  // Every writer takes the same lock so a rewrite cannot discard a concurrent append.
  private withWriteLock<T>(action: () => T): T {
    this.stat();
    const lock = this.path + '.lock';
    const deadline = Date.now() + 5000;
    const wait = new Int32Array(new SharedArrayBuffer(4));
    let fd: number;
    for (;;) {
      try { fd = openSync(lock, 'wx', 0o600); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (Date.now() >= deadline) throw Error('归档写锁被占用，请确认其他写入进程已退出。');
        Atomics.wait(wait, 0, 0, 25);
      }
    }
    try { return action(); }
    finally { closeSync(fd); unlinkSync(lock); }
  }

  private replace(before: ReturnType<CrossSessionArchive['stat']>, rows: Projection) {
    const temp = this.path + '.' + randomUUID() + '.tmp';
    const fd = openSync(temp, 'wx', 0o600);
    try {
      try {
        for (const row of rows.values()) writeFileSync(fd, JSON.stringify(row) + '\n');
        fsyncSync(fd);
      } finally { closeSync(fd); }
      if (this.stamp(this.stat()) !== this.stamp(before)) throw Error('归档已更改，请重新执行命令。');
      renameSync(temp, this.path);
      this.cached = undefined;
    } catch (error) {
      unlinkSync(temp);
      throw error;
    }
  }

  compact() {
    this.assertAvailable();
    return this.withWriteLock(() => {
      const before = this.stat(), {rows, beforeRows} = this.read(before);
      if (before) this.replace(before, rows);
      return {beforeRows, afterRows: rows.size};
    });
  }

  remove(sessionId: string, eventId: string) {
    const key = keyFor({sessionId: text(sessionId), eventId: text(eventId)});
    this.assertAvailable();
    return this.withWriteLock(() => {
      const before = this.stat(), {rows} = this.read(before);
      const removed = rows.delete(key);
      if (removed) this.replace(before, rows);
      return {removed, remaining: rows.size};
    });
  }

  record(ledger: EventLedger, entry: LedgerEntry): void {
    const effect = entry.effect;
    if (!effect || effect.kind === 'unchanged') return;
    this.assertAvailable();
    try { this.withWriteLock(() => this.recordConfirmed(ledger, entry, effect)); }
    catch (error) {
      // DSH has already committed its result. An older archived row can no longer be served as current.
      this.writeFailed = true;
      this.cached = undefined;
      throw error;
    }
  }

  private assertAvailable() {
    if (this.writeFailed) throw Error('归档写入失败，已停止归档读写。请核对路径并用 /context-archive --clear 重置。');
  }

  private recordConfirmed(ledger: EventLedger, entry: LedgerEntry, effect: NonNullable<LedgerEntry['effect']>) {
    // Validate all registered sources, then project only the event being published.
    if (!ledger.sourcesMatch()) throw Error('归档原话已更改。');
    const history = ledger.history();
    const {facts} = buildFactView(history, true, 'current', effect.eventId);
    if (!facts.some(f => f.recordRevision === entry.revision) || facts.some(f => f.recordRevision > entry.revision)) return;
    const creation = history.find(e => e.effect?.eventId === effect.eventId)?.effect;
    if (creation?.kind !== 'create') throw Error('归档缺少事项来源。');
    const spans = facts.flatMap(f => f.evidence).map(({seq, blockIndex, start, end, quote}) => ({seq, blockIndex, start, end, quote}));
    const unique = new Map(spans.map(span => [JSON.stringify([span.seq, span.blockIndex, span.start, span.end]), span]));
    const row: ArchiveRow = {kind: 'event-v1', sessionId: ledger.sessionId, sourceSeq: entry.sourceSeq, eventId: effect.eventId,
      label: creation.label, revision: entry.revision, status: effect.kind === 'cancel' ? 'cancelled' : 'active',
      attributes: Object.fromEntries(facts.filter(f => f.kind === 'attribute').map(f => [f.key, f.value])),
      evidence: [...unique.values()], archivedAt: new Date().toISOString()};
    const before = this.stat(), rows = this.load(before);
    const old = rows.get(keyFor(row));
    project(rows, row);
    if (rows.get(keyFor(row)) === old) return;
    const line = JSON.stringify(row) + '\n';
    this.cached = undefined;
    appendFileSync(this.path, line, {mode: 0o600});
    const after = this.stat();
    if (after && (!before || (before.dev === after.dev && before.ino === after.ino)) &&
        after.size === (before?.size ?? 0n) + BigInt(Buffer.byteLength(line)))
      this.cached = {stamp: this.stamp(after), rows};
  }

  search(currentSessionId: string, raw: unknown = {}) {
    this.assertAvailable();
    const args = object(raw, [], ['query', 'queries', 'status', 'limit', 'offset', 'includeCurrentSession']);
    const queries = searchQueries(args, false);
    const status = Object.hasOwn(args, 'status') ? args.status : 'active';
    if (status !== 'active' && status !== 'cancelled' && status !== 'all') throw Error('invalid archive status');
    if ('includeCurrentSession' in args && typeof args.includeCurrentSession !== 'boolean') throw Error('boolean required');
    const limit = 'limit' in args ? integer(args.limit, 1, 20) : 5;
    const offset = 'offset' in args ? seq(args.offset) : 0;
    const candidates = [...this.load(this.stat()).values()].reverse().filter(row =>
      (args.includeCurrentSession || row.sessionId !== currentSessionId) && (status === 'all' || row.status === status));
    let matches = candidates.sort((a, b) => b.archivedAt.localeCompare(a.archivedAt));
    if (queries.length && candidates.length) {
      const {postings, collect, collectFeatures} = compileQuery(queries);
      const labels = compileQuery(queries);
      const lengths = candidates.map((row, index) => {
        const metadata = [row.eventId, row.label, ...Object.values(row.attributes)].join('\n');
        collect(metadata, index);
        collectFeatures(quoteFeatures(row), index);
        labels.collect(row.label, index);
        return row.evidence.reduce((n, e) => n + 1 + e.quote.length, metadata.length);
      });
      // Distinguish a subject match from a mention. Use BM25 length normalization
      // for binary term counts, with UTF-16 length as the document size.
      const labelScores = new Map(scoreDocuments(labels.postings, candidates.length).map(h => [h.index, h.score]));
      const mean = lengths.reduce((sum, n) => sum + n, 0) / lengths.length;
      const norm = (index: number) => 1 + 1.2 * (0.25 + 0.75 * lengths[index]! / mean);
      let hits = scoreDocuments(postings, candidates.length);
      for (const hit of hits) {
        hit.score = (hit.score + (labelScores.get(hit.index) ?? 0)) / norm(hit.index);
      }
      const byScore = (a: {score: number}, b: {score: number}) => b.score - a.score;
      hits.sort(byScore);
      const first = hits[0];
      if (first && labelScores.has(first.index) && hits.length > 1) {
        const support = sharedClues(candidates, candidates[first.index]!, postings);
        const repeated = new Map<string, number>();
        for (const term of first.matchedFeatures) {
          if (labels.postings.get(term)!.length === 0)
            repeated.set(term, inverseDocumentFrequency(candidates.length, postings.get(term)!.length) / 2);
        }
        const rest = hits.slice(1);
        // A repeated topic can be a follow-up when the quotes also share an independent clue.
        for (const hit of rest) {
          const delta = support.get(hit.index) ??
            -hit.matchedFeatures.reduce((sum, term) => sum + (repeated.get(term) ?? 0), 0);
          hit.score += delta / norm(hit.index);
        }
        hits = [first, ...rest.sort(byScore)];
      }
      matches = hits.map(match => candidates[match.index]!);
    }
    const items = matches.slice(offset, offset + limit).map(r => ({
      sessionId: r.sessionId, eventId: r.eventId, label: r.label, revision: r.revision, status: r.status,
      ...(r.status === 'active' && {attributes: {...r.attributes}}), evidence: r.evidence.map(({seq, quote}) => ({seq, quote})), archivedAt: r.archivedAt,
    }));
    const next = offset + items.length, hasMore = next < matches.length;
    return {items, total: matches.length, hasMore, nextOffset: hasMore ? next : null};
  }

  clear(): void {
    this.withWriteLock(() => {
      if (this.stat()) truncateSync(this.path, 0);
      this.cached = undefined;
      this.writeFailed = false;
    });
  }
}
