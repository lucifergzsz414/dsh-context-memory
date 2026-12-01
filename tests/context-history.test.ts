import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import Commands from '@deepseek-ai/dsh-commands';
import Sessions, { Session, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session';
import * as plugin from '../src/index.ts';

// Only the session property and scope identity are used by this command path.
// This is not a real Agent loop, provider, client UI, or persistence adapter.
type CommandAgent = Parameters<Commands['execute']>[0];
const agentFor = (session: Session) => ({ session }) as CommandAgent;

function user(session: Session, text: string) {
  return session.append('user/message', {
    id: `fictional-${session.seq}` as SessionEvent<'user/message'>['data']['id'],
    role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }],
  }, { surfaceOp: 'append' });
}

async function setup(t: TestContext) {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const sessions = ctx.plugin(Sessions);
  const commands = ctx.plugin(Commands);
  await Promise.all([sessions.inertia, commands.inertia]);
  const fiber = ctx.plugin(plugin);
  await fiber.inertia;
  assert.equal(fiber.state, 2, 'plugin must actually activate');
  const session = ctx.sessions.create(SessionId('fictional-session-a'));
  const execute = (line: string, current = session) => ctx.commands.execute(
    agentFor(current), line, [], new AbortController().signal,
  );
  return { ctx, fiber, session, execute };
}

function json(execution: Awaited<ReturnType<Commands['execute']>>) {
  assert.ok(execution);
  assert.equal(execution.result.kind, 'success');
  assert.ok(execution.result.text);
  return JSON.parse(execution.result.text);
}

test('native registry registers the command and lists an empty raw log', async (t) => {
  const { ctx, session, execute } = await setup(t);
  assert.ok(ctx.commands.find(agentFor(session), 'context-history'));
  assert.deepEqual(json(await execute('/context-history')), {
    sessionId: session.id, view: 'raw-log', entries: [], nextBeforeSeq: null,
  });
});

test('user, assistant and later correction remain separate exact source records', async (t) => {
  const { session, execute } = await setup(t);
  const first = user(session, '虚构：周六去青石书店。\n保留换行与空格  ');
  const assistant = session.append('assistant/message', {
    turn: 1, step: 1, interrupted: true,
    message: {
      id: 'fictional-reply' as SessionEvent<'user/message'>['data']['id'], role: 'assistant',
      source: { kind: 'model', provider: 'fictional', model: 'not-called' },
      content: [{ type: 'text', text: '好的，周六见。' }],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [first.seq] });
  const correction = user(session, '更正：改成周日，地点不变。');
  for (const event of [first, assistant, correction]) {
    const result = json(await execute(`/context-history ${event.seq}`));
    assert.equal(result.sessionId, session.id);
    assert.equal(result.view, 'raw-log');
    assert.deepEqual(result.event, event);
  }
  const result = json(await execute('/context-history'));
  assert.deepEqual(result.entries.map((e: {seq: number}) => e.seq), [0, 1, 2]);
  assert.deepEqual(result.entries.map((e: {role: string}) => e.role), ['user', 'assistant', 'user']);
  assert.deepEqual(result.entries.map((e: {sourceKind: string}) => e.sourceKind), ['user', 'model', 'user']);
});

test('list pagination does not omit records or duplicate command output', async (t) => {
  const { session, execute } = await setup(t);
  for (let i = 0; i < 43; i++) user(session, `虚构记录 ${i}`);
  const seen: number[] = [];
  let line = '/context-history';
  for (let page = 0; page < 3; page++) {
    const result = json(await execute(line));
    assert.ok(result.entries.length <= 20);
    seen.push(...result.entries.map((e: {seq: number}) => e.seq));
    line = `/context-history before ${result.nextBeforeSeq}`;
    if (page === 2) assert.equal(result.nextBeforeSeq, null);
  }
  assert.deepEqual(seen.sort((a,b) => a-b), Array.from({length: 43}, (_,i) => i));
  assert.deepEqual(json(await execute('/context-history before 0')).entries, []);
});

test('invalid inputs and absent source records return explicit lookup errors', async (t) => {
  const { execute } = await setup(t);
  for (const input of ['-1', '01', '1.5', '1e2', 'NaN', '9007199254740992', '1 extra', 'before', 'before -1']) {
    assert.equal((await execute(`/context-history ${input}`))?.result.kind, 'error', input);
  }
  const missing = await execute('/context-history 999');
  assert.equal(missing?.result.kind, 'error');
  assert.match(missing!.result.text!, /未找到/);
  assert.doesNotMatch(missing!.result.text!, /没说过/);
});

test('non-message events are not mistaken for dialogue', async (t) => {
  const { session, execute } = await setup(t);
  await execute('/context-history');
  const commandEvent = session.events.find(e => e.type === 'command/done')!;
  assert.equal((await execute(`/context-history ${commandEvent.seq}`))?.result.kind, 'error');
  assert.deepEqual(json(await execute('/context-history')).entries, []);
});

test('queries are scoped to the invoking session even with identical event numbers', async (t) => {
  const { ctx, session, execute } = await setup(t);
  const other = ctx.sessions.create(SessionId('fictional-session-b'));
  user(session, '虚构甲：青石书店');
  user(other, '虚构乙：白塔车站');
  assert.match(JSON.stringify(json(await execute('/context-history 0'))), /青石书店/);
  const second = JSON.stringify(json(await execute('/context-history 0', other)));
  assert.match(second, /白塔车站/);
  assert.doesNotMatch(second, /青石书店/);
});

test('native command lifecycle appends but original log and model surface stay unchanged', async (t) => {
  const { session, execute } = await setup(t);
  user(session, '虚构：今天读一章。');
  const before = session.events;
  const surface = session.deriveMessages();
  const execution = await execute('/context-history 0');
  assert.deepEqual(session.events.slice(0, before.length), before);
  assert.deepEqual(session.events.slice(before.length).map(e => e.type), ['command/run', 'command/done']);
  const done = session.events.at(-1)!;
  assert.equal(done.type, 'command/done');
  if (done.type === 'command/done') assert.equal(done.data.text, execution!.result.text);
  assert.deepEqual(session.deriveMessages(), surface);
});

test('unmount removes command and remount reads restored native events without a side database', async (t) => {
  const { ctx, fiber, session, execute } = await setup(t);
  const event = user(session, '虚构：约定已取消。');
  const restored = Session.create(SessionId('fictional-restored'), session.events);
  await fiber.dispose();
  assert.equal(ctx.commands.find(agentFor(session), 'context-history'), undefined);
  assert.equal(await execute('/context-history'), undefined);
  const reloaded = ctx.plugin(plugin);
  await reloaded.inertia;
  assert.equal(reloaded.state, 2);
  assert.deepEqual(json(await execute('/context-history 0', restored)).event, event);
});

test('raw messages remain queryable after native surface replacement', async (t) => {
  const { session, execute } = await setup(t);
  const first = user(session, '虚构：周六去书店。');
  const second = user(session, '取消周六安排。');
  session.append('user/message', {
    ...second.data, id: 'fictional-replacement' as typeof second.data.id,
    content: [{ type: 'text', text: '虚构压缩摘要：安排已取消。' }],
  }, {
    surfaceOp: { op: 'replace', start: first.seq, end: second.seq },
    sourceEventSeqs: [first.seq, second.seq],
  });
  assert.equal(session.deriveMessages().length, 1);
  assert.deepEqual(json(await execute('/context-history 0')).event, first);
  const list = json(await execute('/context-history'));
  assert.equal(list.entries.length, 3);
  assert.deepEqual(list.entries[2].sourceEventSeqs, [0, 1]);
  assert.deepEqual(list.entries[2].surfaceOp, { op: 'replace', start: 0, end: 1 });
});

test('long source text is not clipped and whitespace-only input lists history', async (t) => {
  const { session, execute } = await setup(t);
  const event = user(session, '虚构🌧️\n'.repeat(3000) + ' 尾部约定：不变。 ');
  assert.deepEqual(json(await execute('/context-history 0')).event, event);
  assert.equal(json(await execute('/context-history \t  ')).entries.length, 1);
});
