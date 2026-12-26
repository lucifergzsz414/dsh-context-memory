import assert from 'node:assert/strict';
import fs, { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync,
  statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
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

test('archive ranks partial Chinese bigram matches by IDF, then by the latest timestamp', () => {
  const path = tempArchive(), archive = new CrossSessionArchive(path);
  const rows = ['木版拓印课', '制版课程', '排版课程', '刻版课程'].map((label, i) => ({
    kind: 'event-v1', sessionId: 'fictional-s', sourceSeq: i, eventId: 'item-' + i, label,
    revision: i + 1, status: 'active', attributes: {place: '青廊'},
    evidence: [{seq: i, blockIndex: 0, start: 0, end: 2, quote: '周五'}],
    archivedAt: new Date(i * 1000).toISOString(),
  }));
  writeFileSync(path, rows.map(row => JSON.stringify(row) + '\n').join(''));
  const hits = archive.search('other', {query: '木版课', limit: 2});
  assert.deepEqual(hits.items.map(row => row.eventId), ['item-0', 'item-3']);
  assert.equal(hits.total, 4);
  assert.equal(hits.nextOffset, 2);
  assert.deepEqual(archive.search('other', {queries: ['木版课', '木版课'], offset: 2}).items.map(r => r.eventId), ['item-2', 'item-1']);
  for (const query of ['青廊', '周五', 'item']) assert.equal(archive.search('other', {query}).total, 4);
  assert.equal(archive.search('other', {query: '!!!'}).total, 0);
  assert.equal(archive.search('other').items[0]?.eventId, 'item-3');
});

test('archive distinguishes a named subject from a passing mention and retains the other matches', async t => {
  const h = await host(t, tempArchive());
  const reader = h.ctx.sessions.create(SessionId('fictional-archive-reader'));
  const write = async (id: string, label: string, quote: string) => {
    const s = h.ctx.sessions.create(SessionId('fictional-' + id));
    await h.write(s, quote, {kind:'create', eventId:id, label, attributes:{color:'蓝色'}});
  };
  await write('one', '海风', '海风的封面换了颜色。');
  await write('two', '山谷', '山谷和海风封面相似。');
  await write('alt', '云层', '云层的新封面颜色更深，设计师还谈到了印刷材料、字体和包装的变化。');
  const find = async (query: string) => {
    const page = await h.call(reader, recall, {query}) as {items:{eventId:string}[]};
    return page.items.map(item=>item.eventId);
  };
  assert.deepEqual(await find('海风'), ['one','two']);
  assert.deepEqual(await find('封面'), ['two','one','alt']);
  assert.deepEqual(await find('印刷材料'), ['alt']);
});

test('a distinctive shared clue can connect a later unnamed update without adding archive matches', async t => {
  const h = await host(t, tempArchive());
  const write = async (id: string, label: string, quote: string) => {
    const session = h.ctx.sessions.create(SessionId('fictional-' + id));
    await h.write(session, quote, {kind: 'create', eventId: id, label, attributes: {type: '试样'}});
  };
  await write('ref', '南组', '青瓷釉面采用松烟。');
  await write('trial', '南组', '松烟减至半量。');
  await write('now', '南组', '松烟开裂，已经停用。');
  await write('old', '南组', '青瓷杯子。');
  await write('alt', '南组', '青瓷碗架。');
  await write('car', '南组', '青瓷摆件。');
  await write('bag', '南组', '青瓷挂坠。');
  await write('key', '南组', '青瓷茶壶。');
  await write('out', '北组', '松烟开裂，已经停用。');
  const viewer = h.ctx.sessions.create(SessionId('fictional-unrelated-viewer'));
  const find = (offset: number, limit: number) => h.call(viewer, recall, {query: '南组 青瓷釉面', offset, limit}) as
    Promise<{items: {eventId: string; evidence: {quote: string}[]}[]; total: number}>;
  const page = await find(0, 5);
  assert.equal(page.total, 8);
  assert.equal(page.items[0]!.eventId, 'ref');
  assert.equal(page.items.find(e => e.eventId === 'trial')?.evidence[0]!.quote, '松烟减至半量。');
  assert.equal(page.items.find(e => e.eventId === 'now')?.evidence[0]!.quote, '松烟开裂，已经停用。');
  const all = (await find(0, 20)).items;
  assert.deepEqual([...page.items, ...(await find(5, 5)).items], all);
  assert.deepEqual(all.map(e => e.eventId).sort(), ['alt', 'bag', 'car', 'key', 'now', 'old', 'ref', 'trial']);
});

test('a repeated topic with independent evidence stays ahead of a similar object', async t => {
  const h = await host(t, tempArchive());
  const rows = ['青瓷釉面采用松烟。', '釉面试烧后效果还可以，松烟减至半量。', '松烟改用新配比。', '漆器杯。', '漆器碗。', '竹篮。'];
  for (const [i, quote] of rows.entries()) {
    const s = h.ctx.sessions.create(SessionId('fictional-sample-' + i));
    await h.write(s, quote, {kind: 'create', eventId: 'p' + i, label: '南组', attributes: {type: '试样'}});
  }
  const viewer = h.ctx.sessions.create(SessionId('fictional-viewer'));
  const page = await h.call(viewer, recall, {query: '南组 青瓷 釉面 漆器', limit: 2}) as {items: {eventId: string}[]};
  assert.deepEqual(page.items.map(e => e.eventId), ['p0', 'p1']);
});

test('slash compaction and single removal preserve revision order, evidence and session isolation', async t => {
  const path = tempArchive(), h = await host(t, path), reader = new CrossSessionArchive(path);
  const a = h.ctx.sessions.create(SessionId('fictional-a')), b = h.ctx.sessions.create(SessionId('fictional-b'));
  const other = h.ctx.sessions.create(SessionId('fictional-reader'));
  const create = (place: string, eventId = 'lamp'): EventDecision => ({kind: 'create', eventId, label: '花灯', attributes: {place}});
  await h.write(a, '虚构：花灯在东室。', create('东室'));
  await h.write(b, '虚构：花灯在西室。', create('西室'));
  await h.write(a, '虚构：花灯取消。', {kind: 'cancel', eventId: 'lamp', expectedRevision: 1});
  const all = reader.search(other.id, {status: 'all'});
  const lines = () => readFileSync(path, 'utf8').trimEnd().split('\n');
  const before = lines();
  appendFileSync(path, before[0] + '\n'); // stale active revision after its cancellation
  const run = async (arg: string) => JSON.parse(await h.command(other, '/context-archive ' + arg));
  assert.deepEqual(await run('--compact'), {compacted: true, beforeRows: 4, afterRows: 2});
  assert.deepEqual(lines(), before.slice(1));
  assert.deepEqual(reader.search(other.id, {status: 'all'}), all);
  assert.deepEqual(await run('--remove fictional-a lamp'), {removed: true, remaining: 1});
  assert.deepEqual(lines(), [before[1]]);
  assert.deepEqual(reader.search(other.id, {status: 'all'}).items, all.items.filter(row => row.sessionId === b.id));
  const unchanged = statSync(path, {bigint: true});
  assert.deepEqual(await run('--remove fictional-a lamp'), {removed: false, remaining: 1});
  const agent = {session: other} as Parameters<Commands['execute']>[0];
  for (const args of ['--xxx', '--remove', '--remove fictional-b', '--remove fictional-b lamp extra', '--clear now', '--all extra',
    '--compact now', '--remove fictional-b "lamp', '--remove fictional-b "bad\\escape"', '--remove fictional-b ""']) {
    const res = await h.ctx.commands.execute(agent, '/context-archive ' + args, [], new AbortController().signal);
    assert.equal(res?.result.kind, 'error');
    assert.match(res.result.text!, /用法.*--remove/);
  }
  assert.equal(statSync(path, {bigint: true}).ino, unchanged.ino);
  assert.equal(statSync(path, {bigint: true}).mtimeNs, unchanged.mtimeNs);
  assert.throws(() => reader.remove(' ', 'lamp'));
  assert.throws(() => reader.remove(b.id, ''));
  const spaced = h.ctx.sessions.create(SessionId('fictional other'));
  const eventId = 'wood "class"';
  await h.write(spaced, '虚构：花灯在南室。', create('南室', eventId));
  assert.deepEqual(await run('--remove ' + JSON.stringify(spaced.id) + ' ' + JSON.stringify(eventId)), {removed: true, remaining: 1});
  assert.deepEqual(reader.search(other.id).items.map(row => row.sessionId), [b.id]);
  assert.deepEqual(await run('--remove fictional-b lamp'), {removed: true, remaining: 0});
  assert.equal(readFileSync(path, 'utf8'), '');
});

test('failed sync leaves the original archive intact and cleans temporary and lock files', t => {
  const path = tempArchive(), archive = new CrossSessionArchive(path);
  writeFileSync(path, '');
  const files = readdirSync(dirname(path)), inode = statSync(path, {bigint: true}).ino;
  const fault = t.mock.method(fs, 'fsyncSync', () => { throw Error('synthetic sync failure'); });
  syncBuiltinESMExports();
  try { assert.throws(() => archive.compact(), /synthetic sync failure/); }
  finally { fault.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(readdirSync(dirname(path)), files);
  assert.equal(statSync(path, {bigint: true}).ino, inode);
  assert.equal(readFileSync(path, 'utf8'), '');
  assert.deepEqual(archive.compact(), {beforeRows: 0, afterRows: 0});
});

test('malformed JSONL and symlinked paths fail closed, also after a successful query', () => {
  const path = tempArchive(), archive = new CrossSessionArchive(path);
  assert.equal(archive.search('fictional').total, 0);
  for (const data of ['garbled\n', '{}\n', '{"truncated":', Buffer.from([0xff, 0x0a])]) {
    writeFileSync(path, data);
    assert.throws(() => archive.search('fictional'));
    assert.throws(() => archive.compact());
    assert.throws(() => archive.remove('fictional', 'x'));
    assert.deepEqual(readFileSync(path), Buffer.from(data));
  }
  linkSync(path, path + '.hardlink');
  assert.throws(() => archive.compact(), /链接/);
  assert.throws(() => archive.remove('fictional', 'x'), /链接/);
  const target = join(dirname(path), 'isolated-target');
  mkdirSync(target);
  const alias = target + '-alias';
  symlinkSync(target, alias, 'junction');
  assert.throws(() => new CrossSessionArchive(alias), /链接/);
  assert.throws(() => new CrossSessionArchive(join(alias, 'archive.jsonl')), /链接/);
});

test('archiving one event still checks the sources of unrelated events', () => {
  const path = tempArchive(), archive = new CrossSessionArchive(path);
  const events: SessionEvent[] = [];
  const ledger = new EventLedger({id: 'fictional-archive-drift', events} as unknown as Session);
  function create(label: string) {
    const seq = events.length, quote = label + '在东廊。';
    events.push({type: 'user/message', seq, time: seq + 1,
      data: createUserMessage({source: {kind: 'user'}, content: [{type: 'text', text: quote}]})} as SessionEvent);
    return ledger.apply(seq, {decision: {kind: 'create', eventId: label, label, attributes: {place: '东廊'}},
      evidence: [{sessionId: ledger.sessionId, seq, blockIndex: 0, start: 0, end: quote.length, quote}]});
  }
  create('甲灯');
  const second = create('乙灯');
  events[0] = {...events[0]!, time: 100};
  assert.throws(() => archive.record(ledger, second), /归档原话已更改/);
  assert.equal(existsSync(path), false);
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
  assert.throws(() => archive.compact(), /停止归档读写/);
  assert.throws(() => archive.remove(s.id, 'x'), /停止归档读写/);
  renameSync(path, path + '.alias');
  renameSync(path + '.saved', path);
  assert.throws(() => archive.search('other'), /停止归档读写/);
  assert.throws(() => archive.record(ledger, cancel), /停止归档读写/);
  archive.clear();
  assert.equal(archive.search('other').total, 0);
});
