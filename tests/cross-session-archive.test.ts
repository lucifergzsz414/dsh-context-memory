import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import Commands from '@deepseek-ai/dsh-commands';
import { createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm';
import Sessions, {Session, SessionId, type SessionEvent} from '@deepseek-ai/dsh-session';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import * as plugin from '../src/index.ts';
import { CrossSessionArchive } from '../src/cross-session-archive.ts';
import { EventLedger } from '../src/event-ledger.ts';
import type { PluginToolDefinition } from '../src/plugin-tools.ts';
import type { EventDecision } from '../src/memory-contracts.ts';

const update = 'context_update_event', recall = 'context_search_cross_session';
const scratch = resolve(import.meta.dirname, '../.test-runs');
function tempArchive() {
  mkdirSync(scratch, {recursive: true});
  return join(mkdtempSync(join(scratch, 'archive-')), 'fictional.jsonl');
}
async function host(t: TestContext, archivePath?: string) {
  const ctx = new Context(), tools = new Map<string, PluginToolDefinition>();
  t.after(() => ctx.fiber.dispose());
  await Promise.all([ctx.plugin(Sessions).inertia, ctx.plugin(Commands).inertia,
    ctx.plugin(SystemPrompt, {includeHarnessIdentity: false}).inertia, ctx.plugin({
      apply(local: Context) {
        local.provide('tools', {register(tool: PluginToolDefinition) {
          tools.set(tool.name, tool); return () => { tools.delete(tool.name); };
        }});
      },
    }).inertia]);
  const fiber = ctx.plugin(plugin, archivePath ? {archivePath} : {});
  await fiber.inertia;
  await tick();
  assert.equal(fiber.state, 2);
  const signal = new AbortController().signal;
  const call = (session: Session, name: string, args: unknown) => tools.get(name)!.execute(args, {agent: {session}, signal});
  const command = async (session: Session, input: string) => {
    const result = await ctx.commands.execute({session} as Parameters<Commands['execute']>[0], input, [], signal);
    assert.equal(result?.result.kind, 'success');
    assert.ok(result.result.text);
    return result.result.text;
  };
  async function write(session: Session, line: string, decision: EventDecision, accept = true) {
    const turn = session.seq + 1, step = 1;
    session.append('turn/start', {turn});
    session.append('step/start', {turn, step});
    const source = session.append('user/message', createUserMessage({source: {kind: 'user'}, content: [{type: 'text', text: line}]}),
      {surfaceOp: 'append'});
    const args = {decision, evidence: [{quote: line}]};
    const callId = ToolCallId('fictional-' + session.seq);
    const c = session.append('tool/call', {turn, step, callId, name: update, arguments: JSON.stringify(args)});
    const result = await call(session, update, args);
    const definition = tools.get(update)!;
    const meta = definition.output.presentationMeta?.(args, result) as NonNullable<SessionEvent<'tool/result'>['data']['meta']>;
    const message = createToolResultMessage({callId, content: definition.output.render(args, result), isError: !accept});
    session.append('tool/result', {turn, step, message, meta}, {surfaceOp: 'append', sourceEventSeqs: [c.seq]});
    session.append('step/end', {turn, step});
    session.append('turn/end', {turn, reason: {kind: 'completed'}});
    return source.seq;
  }
  return {ctx, tools, fiber, command, call, write};
}

test('only confirmed native results archive current facts and slash clear is explicit', async t => {
  const path = tempArchive(), h = await host(t, path);
  const first = h.ctx.sessions.create(SessionId('fictional-original')), other = h.ctx.sessions.create(SessionId('fictional-other'));
  assert.ok(h.tools.get(recall)?.isConcurrencySafe({}));
  const archive = new CrossSessionArchive(path);
  const created = (eventId: string, label: string): EventDecision => ({kind: 'create', eventId, label, attributes: {when: '周五', place: '青室'}});
  await h.write(first, '虚构：甲灯周五在青室。', created('x', '甲灯'), false);
  await h.write(first, '虚构闲聊。', {kind: 'no_event'});
  await h.write(first, '虚构：安排不确定。', {kind: 'insufficient_evidence', reason: '未提供对象', question: '是哪件事？'});
  assert.equal(existsSync(path), false);
  const seq = await h.write(first, '虚构：甲灯周五在青室。', created('x', '甲灯'));
  const y = await h.write(first, '虚构：乙灯周五在青室。', created('y', '乙灯'));
  const view = archive.search(other.id);
  assert.deepEqual(view.items.map(item => item.eventId), ['y', 'x']);
  assert.equal(archive.search(first.id).total, 0);
  assert.equal(archive.search(first.id, {includeCurrentSession: true}).total, 2);
  assert.deepEqual(archive.search(other.id, {limit: 1, offset: 1}).items, [view.items[1]]);
  await h.write(first, '虚构：其中一个改到蓝廊。', {
    kind: 'ambiguous', candidates: view.items.map(({eventId, revision}) => ({eventId, expectedRevision: revision})),
    intent: {kind: 'set', changes: {place: '蓝廊'}}, question: '是哪个？',
  });
  assert.equal(archive.search(other.id, {query: '蓝廊'}).total, 0);
  const status = JSON.parse(await h.command(first, '/context-events'));
  const resolved = await h.write(first, '虚构：改的是乙灯。', {kind: 'resolve', pendingId: status.pending[0].id, eventId: 'y'});
  const [changed] = archive.search(other.id, {queries: ['蓝廊']}).items;
  assert.deepEqual(changed?.attributes, {when: '周五', place: '蓝廊'});
  assert.equal(changed?.evidence.length, 3);
  assert.ok(changed.evidence.some(e => e.seq === y) && changed.evidence.some(e => e.seq === resolved));
  const {revision: xRev} = view.items[1]!;
  await h.write(first, '虚构：甲灯照旧。', {kind: 'unchanged', eventId: 'x', expectedRevision: xRev});
  await h.write(first, '虚构：甲灯取消。', {kind: 'cancel', eventId: 'x', expectedRevision: xRev});
  const raw = readFileSync(path, 'utf8').trimEnd().split('\n').map(s => JSON.parse(s));
  assert.equal(raw.length, 4);
  assert.deepEqual(raw[0].evidence, [{seq, blockIndex: 0, start: 0, end: raw[0].evidence[0].quote.length, quote: '虚构：甲灯周五在青室。'}]);
  assert.deepEqual(raw.at(-1).attributes, {});
  appendFileSync(path, JSON.stringify(raw[0]) + '\n'); // replaying a stale create after a cancellation
  assert.deepEqual(archive.search(other.id).items.map(row => row.eventId), ['y']);
  const cancelled = archive.search(other.id, {status: 'cancelled'}).items[0]!;
  assert.equal(cancelled.eventId, 'x');
  assert.equal(Object.hasOwn(cancelled, 'attributes'), false);
  assert.deepEqual(await h.call(other, recall, {}), archive.search(other.id));
  assert.equal(JSON.parse(await h.command(other, '/context-archive 乙灯')).total, 1);
  assert.equal(JSON.parse(await h.command(other, '/context-archive --all')).total, 2);
  const agent = {session: other} as Parameters<Commands['execute']>[0];
  const fresh = await h.ctx.systemPrompt.assemble({agent, scope: agent});
  assert.equal(fresh.contexts.some(x => x.name === 'context-memory:facts'), false);
  assert.equal(fresh.sections.find(x => x.name === 'context-memory:guidance')?.text.split('\n').length, 5);
  assert.deepEqual(JSON.parse(await h.command(other, '/context-archive --clear')), {cleared: true});
  assert.equal(readFileSync(path, 'utf8'), '');
  await h.fiber.dispose();
  assert.equal(h.tools.has(recall), false);
  assert.equal(h.ctx.commands.list(agent).some(command => command.name === 'context-archive'), false);
  assert.equal((await h.ctx.systemPrompt.assemble({agent, scope: agent})).sections.some(x => x.name === 'context-memory:guidance'), false);
});

test('default plugin keeps single-session registrations and gives an explicit archive-off answer', async t => {
  const h = await host(t);
  assert.equal(h.tools.size, 3);
  assert.equal(h.tools.has(recall), false);
  const s = h.ctx.sessions.create(SessionId('fictional-default'));
  assert.match(await h.command(s, '/context-archive'), /未启用/);
  const agent = {session: s} as Parameters<Commands['execute']>[0];
  const guide = (await h.ctx.systemPrompt.assemble({agent, scope: agent})).sections.find(x => x.name === 'context-memory:guidance');
  assert.equal(guide?.text.split('\n').length, 4);
  assert.ok(guide.text.endsWith('只记录原话明确陈述的属性，不声称已执行工具未做的提醒或外部动作。按原话核对事实视图。'));
});

test('malformed JSONL and symlinked paths fail closed, also after a successful query', () => {
  const path = tempArchive(), archive = new CrossSessionArchive(path);
  assert.equal(archive.search('fictional').total, 0);
  for (const data of ['garbled\n', '{}\n', '{"truncated":', Buffer.from([0xff, 0x0a])]) {
    writeFileSync(path, data);
    assert.throws(() => archive.search('fictional'));
  }
  const target = join(dirname(path), 'isolated-target');
  mkdirSync(target);
  const alias = target + '-alias';
  symlinkSync(target, alias, 'junction');
  assert.throws(() => new CrossSessionArchive(alias), /链接/);
  assert.throws(() => new CrossSessionArchive(join(alias, 'archive.jsonl')), /链接/);
});

test('failed archive publication cannot serve the last active row after a confirmed cancellation', () => {
  const path = tempArchive(), archive = new CrossSessionArchive(path);
  const s = Session.create(SessionId('fictional-archive-write-failure')), ledger = new EventLedger(s);
  function confirmed(decision: EventDecision, quote: string) {
    const {seq} = s.append('user/message', createUserMessage({source: {kind: 'user'}, content: [{type: 'text', text: quote}]}),
      {surfaceOp: 'append'});
    return ledger.apply(seq, {decision, evidence: [{sessionId: s.id, seq, blockIndex: 0, start: 0, end: quote.length, quote}]});
  }
  archive.record(ledger, confirmed({kind: 'create', label: '甲灯', eventId: 'x', attributes: {place: '东廊'}}, '虚构：甲灯在东廊。'));
  assert.equal(archive.search('other').total, 1);
  const cancel = confirmed({kind: 'cancel', eventId: 'x', expectedRevision: 1}, '虚构：甲灯取消。');
  renameSync(path, path + '.saved');
  const linkTarget = join(dirname(path), 'empty-target');
  mkdirSync(linkTarget);
  symlinkSync(linkTarget, path, 'junction');
  assert.throws(() => archive.record(ledger, cancel), /链接/);
  assert.throws(() => archive.clear(), /链接/);
  renameSync(path, path + '.alias');
  renameSync(path + '.saved', path);
  assert.throws(() => archive.search('other'), /停止归档读写/);
  assert.throws(() => archive.record(ledger, cancel), /停止归档读写/);
  archive.clear();
  assert.equal(archive.search('other').total, 0);
});
