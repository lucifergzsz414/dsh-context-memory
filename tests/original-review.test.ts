import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import Commands from '@deepseek-ai/dsh-commands';
import Sessions, { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session';
import * as plugin from '../src/index.ts';

function user(session: Session, text: string) {
  return session.append('user/message', {
    id: `fictional-review-${session.seq}` as SessionEvent<'user/message'>['data']['id'],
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
  const session = ctx.sessions.create(SessionId('fictional-review'));
  const execute = (line: string, current = session) => ctx.commands.execute(
    { session: current } as Parameters<Commands['execute']>[0], line, [], new AbortController().signal,
  );
  const json = async (line: string, current = session) => {
    const result = (await execute(line, current))?.result;
    assert.equal(result?.kind, 'success');
    return JSON.parse(result!.text!);
  };
  return { ctx, session, fiber, execute, json };
}

test('a paraphrase miss exposes an unfiltered original review rather than claiming semantic success', async (t) => {
  const { session, json } = await setup(t);
  const source = user(session, '虚构：围脖搁在门边的藤篮。');
  user(session, '书页的折角已经抚平。');
  const search = await json('/context-search 那条颈部保暖织物收哪儿了？');
  assert.equal(search.candidatesTotal, 0, 'demonstrate genuine lexical failure on new content');
  assert.ok(search.originalReview.startCommand);
  const review = await json(search.originalReview.startCommand);
  assert.deepEqual(review.events[0], source);
});

test('distant anchorless correction remains available even when lexical search already has a hit', async (t) => {
  const { session, json } = await setup(t);
  const original = user(session, '虚构：风筝工坊约在周四。');
  for (let i = 0; i < 11; i++) user(session, `虚构闲聊${i}：窗前的叶子缓缓晃动。`);
  const correction = user(session, '改成下周一，报名已经改好了。');
  const search = await json('/context-search 风筝工坊哪天？');
  assert.ok(search.candidates.some((c: {seq: number}) => c.seq === original.seq));
  assert.ok(!search.evidence.some((e: {seq: number}) => e.seq === correction.seq));
  const seen: SessionEvent[] = [];
  let next = search.originalReview.startCommand;
  while (next !== null) {
    const page = await json(next);
    seen.push(...page.events);
    next = page.nextCommand;
  }
  assert.equal(seen.length, 13);
  assert.equal(new Set(seen.map(e => e.seq)).size, 13);
  assert.deepEqual(seen.find(e => e.seq === correction.seq), correction);
});

test('an unrelated lexical hit cannot suppress archive review', async (t) => {
  const { session, json } = await setup(t);
  const first = user(session, '虚构：那个沉甸甸的家伙叫砚台，放在书架底层。');
  for (let i = 0; i < 6; i++) user(session, `虚构过渡消息${i}：今天风很轻。`);
  user(session, '虚构：朋友问工具什么时候到货。');
  const search = await json('/context-search 那块研墨工具什么时候收进去了？');
  assert.ok(search.candidatesTotal > 0);
  assert.ok(!search.evidence.some((e: {seq: number}) => e.seq === first.seq));
  const page = await json(search.originalReview.startCommand);
  assert.deepEqual(page.events[0], first);
});

test('review uses the search snapshot and its final page does not imply previous pages were returned', async (t) => {
  const { session, json } = await setup(t);
  for (let i = 0; i < 8; i++) user(session, `虚构茶席${i}：不同记录。`);
  const before = session.events;
  const surface = session.deriveMessages();
  const search = await json('/context-search 茶席');
  user(session, '虚构茶席后来增加的消息。');
  const last = await json(`/context-review --at ${search.snapshotSeq} --offset 5`);
  assert.equal(last.totalDialogueCount, 8);
  assert.equal(last.priorPagesRequired, true);
  assert.equal(last.hasMoreOriginals, false);
  assert.equal(last.nextCommand, null);
  assert.deepEqual(last.events, before.slice(5, 8));
  assert.deepEqual(session.events.slice(0, before.length), before);
  assert.deepEqual(session.deriveMessages().slice(0, surface.length), surface);
});

test('empty and invalid requests are explicit and the review command unregisters', async (t) => {
  const { session, fiber, execute, json } = await setup(t);
  const search = await json('/context-search 桥梁');
  assert.equal(search.originalReview.startCommand, null);
  const empty = await json(`/context-review --at ${search.snapshotSeq} --offset 0`);
  assert.equal(empty.totalDialogueCount, 0);
  assert.deepEqual(empty.events, []);
  for (const input of ['', '--at -1 --offset 0', '--at 999999 --offset 0',
    '--at 0 --offset -1', '--at 0 --offset 1', '--at 0 --offset 9007199254740992',
    '--at 0 --offset 0 trailing']) {
    assert.equal((await execute(`/context-review ${input}`))?.result.kind, 'error', input);
  }
  await fiber.dispose();
  assert.equal(await execute('/context-review --at 0 --offset 0'), undefined);
});

test('review is scoped to its invoking session, not an arbitrary source session', async (t) => {
  const { ctx, session, json } = await setup(t);
  user(session, '虚构甲：密码短句是青荷。');
  const other = ctx.sessions.create(SessionId('fictional-review-other'));
  const second = user(other, '虚构乙：油纸灯在柜中。');
  const page = await json('/context-review --at 0 --offset 0', other);
  assert.equal(page.sessionId, other.id);
  assert.deepEqual(page.events, [second]);
  assert.doesNotMatch(JSON.stringify(page), /青荷/);
});

test('mixed roles, non-text blocks, command gaps and replaced originals remain exact', async (t) => {
  const { session, json } = await setup(t);
  const first = user(session, '虚构：竹笛放在抽屉。');
  await json('/context-history'); // Native command events create gaps between source seqs.
  session.append('assistant/message', {
    turn: 1, step: 1, interrupted: true,
    message: {
      id: 'fictional-long-reply' as typeof first.data.id, role: 'assistant',
      source: { kind: 'model', provider: 'fictional', model: 'not-called', replayState: { fixture: true } },
      content: [{ type: 'text', text: '虚构🌿\n'.repeat(2000) },
        { type: 'tool-call', id: 'fictional-not-run' as never, name: 'not-executed', arguments: '{"fixture":"preserve"}' }],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [first.seq] });
  session.append('user/message', { ...first.data, id: 'fictional-empty-review' as typeof first.data.id, content: [] }, { surfaceOp: 'append' });
  session.append('user/message', {
    ...first.data, id: 'fictional-replaced-review' as typeof first.data.id,
    content: [{ type: 'text', text: '虚构压缩说明。' }],
  }, { surfaceOp: { op: 'replace', start: first.seq, end: first.seq }, sourceEventSeqs: [first.seq] });
  for (let i = 0; i < 3; i++) user(session, `虚构末尾${i}`);
  const expected = session.events.filter(e => e.type === 'user/message' || e.type === 'assistant/message');
  const snapshot = session.seq - 1;
  const collected: SessionEvent[] = [];
  let next: string | null = `/context-review --at ${snapshot} --offset 0`;
  while (next !== null) {
    const page = await json(next);
    collected.push(...page.events);
    next = page.nextCommand;
  }
  assert.deepEqual(collected, expected);
  assert.deepEqual((await json(`/context-review --at ${snapshot} --offset 0`)).events, expected.slice(0, 5));
});
