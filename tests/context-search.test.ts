import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import Commands from '@deepseek-ai/dsh-commands';
import Sessions, { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session';
import * as plugin from '../src/index.ts';

type CommandAgent = Parameters<Commands['execute']>[0];
function append(session: Session, text: string) {
  return session.append('user/message', {
    id: `fictional-search-${session.seq}` as SessionEvent<'user/message'>['data']['id'],
    role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }],
  }, { surfaceOp: 'append' });
}

async function setup(t: TestContext) {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const services = [ctx.plugin(Sessions), ctx.plugin(Commands)];
  await Promise.all(services.map(f => f.inertia));
  const fiber = ctx.plugin(plugin);
  await fiber.inertia;
  const session = ctx.sessions.create(SessionId('fictional-search'));
  const execute = (line: string, target = session) => ctx.commands.execute(
    { session: target } as CommandAgent, line, [], new AbortController().signal,
  );
  const search = async (line: string, target = session) => {
    const execution = await execute(line, target);
    assert.equal(execution?.result.kind, 'success');
    return JSON.parse(execution!.result.text!);
  };
  return { ctx, session, fiber, execute, search };
}

test('question lookup returns exact Chinese sources, not a generated answer', async (t) => {
  const { session, search } = await setup(t);
  const source = append(session, '虚构：蓝色杯子放在玄关第二层，\n不要放到阳台。 ');
  append(session, '虚构：橙色围巾已经洗好。');
  const result = await search('/context-search 蓝色杯子放在哪里？');
  assert.equal(result.method, 'lexical-original-v1');
  assert.equal(result.status, 'lexical_candidates');
  assert.equal(result.candidates[0].seq, source.seq);
  assert.deepEqual(result.evidence.find((e: {seq: number}) => e.seq === source.seq), source);
  assert.equal(result.scanComplete, true);
});

test('neighboring correction is preserved without claiming it resolved the current fact', async (t) => {
  const { session, search } = await setup(t);
  const first = append(session, '虚构：借书约在周六。');
  const changed = append(session, '改成周五，别的保持不变。');
  const result = await search('/context-search 借书约在什么时候？');
  const hit = result.candidates.find((e: {seq: number}) => e.seq === first.seq);
  assert.ok(hit.contextSeqs.includes(changed.seq));
  assert.deepEqual(result.evidence.find((e: {seq: number}) => e.seq === changed.seq), changed);
});

test('all matching candidates can be paged at a fixed snapshot without truncating source text', async (t) => {
  const { session, search } = await setup(t);
  for (let i = 0; i < 12; i++) append(session, `虚构：邮票记录 ${i}，细节各不相同。`);
  const first = await search('/context-search 邮票记录');
  assert.equal(first.candidatesTotal, 12);
  assert.equal(first.candidates.length, 5);
  assert.equal(first.hasMoreCandidates, true);
  append(session, '虚构：邮票记录新增的一条，不属于原快照。');
  const second = await search(first.nextCommand);
  const third = await search(second.nextCommand);
  const seen = [...first.candidates, ...second.candidates, ...third.candidates].map(e => e.seq);
  assert.equal(new Set(seen).size, 12);
  assert.equal(third.hasMoreCandidates, false);
  assert.equal(third.nextCommand, null);
  assert.equal(second.snapshotSeq, first.snapshotSeq);
  assert.equal(second.candidatesTotal, 12);
  for (const page of [first, second, third]) {
    assert.equal(page.scanComplete, true);
    assert.equal(new Set(page.evidence.map((e: {seq: number}) => e.seq)).size, page.evidence.length);
    for (const candidate of page.candidates) {
      for (const seq of [candidate.seq, ...candidate.contextSeqs]) {
        const evidence = page.evidence.find((e: {seq: number}) => e.seq === seq);
        assert.deepEqual(evidence, session.events[seq]);
      }
    }
  }
});

test('no lexical hit is not evidence that the user never said it', async (t) => {
  const { session, search } = await setup(t);
  append(session, '虚构：雨具在门后。');
  const result = await search('/context-search 量子计算机');
  assert.equal(result.status, 'no_lexical_match');
  assert.equal(result.candidatesTotal, 0);
  assert.match(result.notice, /未命中.*查看原话/);
  assert.deepEqual(result.evidence, []);
});

test('Unicode, English casing and one-character Chinese queries work without rewriting originals', async (t) => {
  const { session, search } = await setup(t);
  const first = append(session, '虚构：ＤＯＣＫＥＲ Release 在白色便签上。');
  const second = append(session, '虚构：雨伞在门后。');
  assert.equal((await search('/context-search docker release')).candidates[0].seq, first.seq);
  assert.ok((await search('/context-search 伞')).candidates.some((e: {seq: number}) => e.seq === second.seq));
});

test('literal and compatibility forms share search features across punctuation and case', async t => {
  const {session, search} = await setup(t);
  const literal = append(session, '借阅《book》，第12期。');
  const mixed = append(session, '借阅《ＢＯＯＫ》，第⑫期。');
  const upper = append(session, '借阅《BOOK》，第12期。');
  append(session, '借阅《booklet》，第120期。');
  const result = await search('/context-search Book，１２');
  assert.deepEqual(result.candidates.map((c: {seq: number}) => c.seq), [upper.seq, mixed.seq, literal.seq]);
  for (const hit of result.candidates) assert.deepEqual(hit.matchedFeatures, ['book', '12']);
  assert.deepEqual(result.evidence[1], mixed);
});

test('mixed clues preserve word boundaries, query order and per-message document frequency', async (t) => {
  const { session, search } = await setup(t);
  const first = append(session, '𠮷木ＡＲＴ木 𠮷木');
  const second = append(session, 'cart 𠮷木');
  append(session, 'art2');
  append(session, '！？');
  const result = await search('/context-search ART 𠮷 𠮷木');
  assert.equal(result.searchableDialogueCount, 3);
  assert.equal(result.candidatesTotal, 2);
  const [a, b] = result.candidates;
  assert.equal(a.seq, first.seq);
  assert.deepEqual(a.matchedFeatures, ['art', '𠮷', '𠮷木']);
  assert.equal(b.seq, second.seq);
  assert.deepEqual(b.matchedFeatures, ['𠮷', '𠮷木']);
  assert.equal(a.score, Math.log(1 + 3.5 / 1.5) + Math.log(2) + Math.log(2));
  assert.equal(b.score, 2 * Math.log(2));
});

test('a long query still matches overlapping Han pairs at both ends of the clue', async (t) => {
  const { session, search } = await setup(t);
  const clue = Array.from({length: 2048}, (_, i) => String.fromCodePoint(0x4e00 + i)).join('');
  append(session, clue.slice(-2) + ' ' + clue.slice(0, 3));
  const result = await search('/context-search ' + clue);
  assert.deepEqual(result.candidates[0].matchedFeatures, [clue.slice(0, 2), clue.slice(1, 3), clue.slice(-2)]);
});

test('native command records are excluded and original model-visible messages do not change', async (t) => {
  const { session, search } = await setup(t);
  append(session, '虚构：自行车停在南门。');
  const original = session.events;
  const surface = session.deriveMessages();
  const first = await search('/context-search 自行车');
  const second = await search('/context-search 自行车');
  assert.equal(first.candidatesTotal, 1);
  assert.equal(second.candidatesTotal, 1);
  assert.deepEqual(session.events.slice(0, original.length), original);
  assert.deepEqual(session.deriveMessages(), surface);
});

test('search is isolated to the invoking session and unregisters with the plugin', async (t) => {
  const { ctx, session, fiber, search, execute } = await setup(t);
  append(session, '虚构：红色信封的暗号是山风。');
  const other = ctx.sessions.create(SessionId('fictional-other-search'));
  append(other, '虚构：蓝色杯子在木柜。');
  const result = await search('/context-search 红色信封', other);
  assert.equal(result.candidatesTotal, 0);
  assert.doesNotMatch(JSON.stringify(result), /山风/);
  await fiber.dispose();
  assert.equal(await execute('/context-search 红色信封'), undefined);
});

test('empty, excessive and malformed continuation queries are errors, never silently truncated', async (t) => {
  const { execute } = await setup(t);
  for (const input of ['', '   ', '?!', '杯'.repeat(2049), '--at -1 --offset 0 -- 邮票',
    '--at 999999 --offset 0 -- 邮票', '--at 0 --offset 9007199254740992 -- 邮票',
    '--at 0 --offset 2 -- 邮票']) {
    assert.equal((await execute(`/context-search ${input}`))?.result.kind, 'error', input.slice(0, 100));
  }
});

test('assistant text is searchable, non-text blocks are counted but not indexed', async (t) => {
  const { session, search } = await setup(t);
  const message = append(session, '虚构：先不安排出门。').data;
  const source = session.append('assistant/message', {
    turn: 1, step: 1, message: {
      ...message, role: 'assistant', source: { kind: 'model', provider: 'fictional', model: 'not-called' },
      content: [
        { type: 'text', text: '青铜书签放在木盒。' },
        { type: 'tool-call', id: 'fictional-call' as never, name: 'not-executed', arguments: '{"private":"蜜桃"}' },
      ],
    },
  }, { surfaceOp: 'append' });
  const result = await search('/context-search 青铜书签');
  assert.equal(result.candidates[0].seq, source.seq);
  assert.equal(result.skippedNonTextBlocks, 1);
  assert.deepEqual(result.evidence.find((e: {seq: number}) => e.seq === source.seq), source);
  assert.equal((await search('/context-search 蜜桃')).candidatesTotal, 0);
});

test('empty dialogue and multi-block text are searched without clipping or cross-block invented terms', async (t) => {
  const { session, search } = await setup(t);
  const base = append(session, '虚构：临时记录').data;
  const source = session.append('user/message', {
    ...base, id: 'fictional-multiblock' as typeof base.id,
    content: [{ type: 'text', text: '青' }, { type: 'text', text: '铜' },
      { type: 'text', text: '虚构长消息。'.repeat(3000) + '银杏钥匙放在东边。' },
      { type: 'text', text: '再说一遍，银杏。' }],
  }, { surfaceOp: 'append' });
  session.append('user/message', { ...base, id: 'fictional-empty' as typeof base.id, content: [] }, { surfaceOp: 'append' });
  const result = await search('/context-search 银杏钥匙');
  assert.deepEqual(result.evidence.find((e: {seq: number}) => e.seq === source.seq), source);
  assert.equal(result.scannedDialogueCount, 3);
  assert.equal(result.searchableDialogueCount, 2);
  const repeated = await search('/context-search 银杏');
  assert.equal(repeated.candidatesTotal, 1);
  assert.deepEqual(repeated.candidates[0].matchedFeatures, ['银杏']);
  assert.equal(repeated.candidates[0].score, Math.log(1 + 2.5 / 1.5));
  assert.equal((await search('/context-search 青铜')).candidatesTotal, 0);
});
