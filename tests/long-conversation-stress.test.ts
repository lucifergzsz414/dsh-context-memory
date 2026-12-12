import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { Context } from '@deepseek-ai/cordis';
import { createAssistantMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm';
import Sessions, {Session, SessionId, type SessionEvent} from '@deepseek-ai/dsh-session';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import * as memory from '../src/index.ts';
import { readPromptFacts } from './prompt-facts.ts';
import type {PluginToolDefinition} from '../src/plugin-tools.ts';
import type {summarizeEvents} from '../src/session-ledger.ts';

const read = 'context_read_originals', update = 'context_update_event', archive = 'context_search_cross_session';
type State = ReturnType<typeof summarizeEvents>;
type ReadPage = {events: {seq: number; role: string; blocks: {blockIndex: number; text: string}[]}[]; nextOffset: number | null};
const primary = SessionId('fictional-24-turn-workshop');

async function boot(archivePath: string) {
  const ctx = new Context(), tools = new Map<string, PluginToolDefinition>();
  await Promise.all([ctx.plugin(Sessions).inertia, ctx.plugin(SystemPrompt, {includeHarnessIdentity: false}).inertia,
    ctx.plugin({apply(c: Context) {
      c.provide('tools', {register(definition: PluginToolDefinition) {
        tools.set(definition.name, definition); return () => tools.delete(definition.name);
      }});
    }}).inertia]);
  const fiber = ctx.plugin(memory, {archivePath});
  await fiber.inertia;
  await tick();
  assert.equal(fiber.state, 2);
  const signal = new AbortController().signal;
  async function call<T>(session: Session, name: string, args: object, callId?: string): Promise<T> {
    return await tools.get(name)!.execute(args, {agent: {session}, signal, callId}) as T;
  }
  async function state(session: Session): Promise<State> {
    const agent = {session} as NonNullable<Parameters<SystemPrompt['assemble']>[0]>['agent'];
    const prompt = await ctx.systemPrompt.assemble({agent, scope: agent});
    const facts = prompt.contexts.find(item => item.name === 'context-memory:facts');
    return facts ? readPromptFacts(facts.text) : {events: [], pending: []};
  }
  function open(id: SessionId, seed?: SessionEvent[]) {
    const session = Session.create(id, seed);
    ctx.sessions.enter(session);
    ctx.sessions.announce(session);
    return session;
  }
  async function turn(session: Session, number: number, text: string, decisions: readonly object[], shouldFail = false) {
    session.append('turn/start', {turn: number});
    const step = {turn: number, step: 1};
    session.append('step/start', step);
    const user = session.append('user/message', createUserMessage({
      source: {kind: 'user'}, content: [{type: 'text', text}],
    }), {surfaceOp: 'append'});
    for (const decision of decisions) {
      const definition = tools.get(update)!;
      const args = {decision, evidence: [{quote: text}]};
      const callId = ToolCallId('stress-' + session.seq);
      session.append('assistant/message', {...step, message: createAssistantMessage({
        source: {provider: 'fixture', model: 'offline'}, content: [{type: 'tool-call', id: callId,
          name: update, arguments: JSON.stringify(args)}],
      })}, {surfaceOp: 'append'});
      const issued = session.append('tool/call', {...step, callId, name: update, arguments: JSON.stringify(args)});
      const attempt = call(session, update, args, callId);
      let result: SessionEvent<'tool/result'>['data'];
      if (shouldFail) {
        await assert.rejects(attempt, /cancelled/);
        result = {...step, message: createToolResultMessage({callId, isError: true, content: []}),
          error: {name: 'ToolError', code: 'FIXTURE_REJECTED'}};
      } else {
        const value = await attempt;
        const meta = definition.output.presentationMeta!(args, value) as SessionEvent<'tool/result'>['data']['meta'];
        result = {...step, meta, message: createToolResultMessage({callId, isError: false, content: definition.output.render(args, value)})};
      }
      session.append('tool/result', result, {surfaceOp: 'append', sourceEventSeqs: [issued.seq]});
    }
    session.append('assistant/message', {...step, message: createAssistantMessage({
      source: {provider: 'fixture', model: 'offline'}, content: [{type: 'text', text: '虚构回执 ' + number}],
    })}, {surfaceOp: 'append'});
    session.append('step/end', step);
    session.append('turn/end', {turn: number, reason: {kind: 'completed'}});
    return user.seq;
  }
  return {ctx, call, state, open, turn};
}

const create = (eventId: string, label: string, when: string) => ({kind: 'create', eventId, label, attributes: {when}});
const set = (eventId: string, expectedRevision: number, when: string) => ({kind: 'set', eventId, expectedRevision, changes: {when}});
const cancel = (eventId: string, expectedRevision: number) => ({kind: 'cancel', eventId, expectedRevision});
const resolve = (pendingId: string, eventId: string) => ({kind: 'resolve', pendingId, eventId});
const ambiguous = (candidates: [string, number][], when: string) => ({kind: 'ambiguous',
  candidates: candidates.map(([eventId, expectedRevision]) => ({eventId, expectedRevision})),
  intent: {kind: 'set', changes: {when}}, question: '需要更改哪一个？'});
const script: [string, ...object[]][] = [
  ['今天阳光很好。'],
  ['LAMPTRAIL 红灯周一，蓝灯周二。',create('red','红灯制作','周一'),create('blue','蓝灯制作','周二')],
  ['BOOKMARK 还红书周三，还蓝书周四。',create('book-r','红书归还','周三'),create('book-b','蓝书归还','周四')],
  ['排练周五。',create('music','乐团排练','周五')],
  ['HIKETAG 远足周日。',create('hike','山谷远足','周日')],
  ['有一堂制灯课改到周六。',ambiguous([['red',1],['blue',2]],'周六')],
  ['今天喝了桂花茶。'],
  ['LAMPTRAIL 改的是蓝灯制作。',resolve('clarification-7','blue')],
  ['BOOKMARK 红书改周五。',set('book-r',3,'周五')],
  ['排练改周六。',set('music',5,'周六')],
  ['BOOKMARK 红书再改周一。',set('book-r',9,'周一')],
  ['窗外只有几只海鸥。'],
  ['HIKETAG 远足改周三。',set('hike',6,'周三')],
  ['有一本书改到周日归还。',ambiguous([['book-r',11],['book-b',4]],'周日')],
  ['这杯茶有点凉。'],
  ['LAMPTRAIL 红灯改周四。',set('red',1,'周四')],
  ['等会儿再说书的事。'],
  ['今天云层很薄。'],
  ['BOOKMARK 指的是红书，蓝书照旧。',resolve('clarification-13','book-r')],
  ['排练取消。',cancel('music',10)],
  ['把已取消的那次排练改到明天。',set('music',16,'明天')],
  ['LAMPTRAIL 蓝灯改到周一。',set('blue',8,'周一')],
  ['HIKETAG 远足也取消。',cancel('hike',12)],
  ['请核对还有效的事项。'],
];

test('24 interleaved turns survive consecutive surface replacements, a cold host, an isolated fork and archive recall', async t => {
  const scratch = join(import.meta.dirname, '../.test-runs');
  mkdirSync(scratch, {recursive: true});
  const dir = mkdtempSync(join(scratch, 'stress-24-'));
  const path = join(dir, 'archive.jsonl');
  let host = await boot(path), session = host.open(primary);
  t.after(() => host.ctx.fiber.dispose());
  const seqs: number[] = [];
  async function play(start: number, end: number) {
    for (let n = start; n <= end; n++) {
      const [text, ...decisions] = script[n - 1]!;
      seqs.push(await host.turn(session, n, text, decisions, n === 21));
    }
  }
  await play(1,18);
  const before = await host.state(session);
  assert.equal(before.pending.length, 1);
  assert.deepEqual(before.pending[0]!.candidates.map(c => c.eventId), ['book-r','book-b']);
  const originals = await host.call<ReadPage>(session, read, {seqs});
  assert.deepEqual(originals.events.map(row => row.blocks[0]!.text), script.slice(0,18).map(([text]) => text));
  for (const until of [8,17]) {
    const nodes = [...session.surface.nodes];
    const nextUserIndex = nodes.indexOf(seqs[until]!);
    assert.ok(nextUserIndex > 0);
    const source = nodes.slice(0, nextUserIndex);
    assert.ok(source.length > 1);
    session.append('user/message', createUserMessage({source: {kind: 'plugin', plugin: 'stress', form:'recall'},
      content: [{type:'text',text:'LAMPTRAIL 插件摘要'}]}),
      {surfaceOp: {op:'replace',start:source[0]!,end:source.at(-1)!},sourceEventSeqs:source});
    assert.ok(session.surface.nodes.length < nodes.length);
  }
  assert.deepEqual(await host.call(session, read, {seqs}), originals);
  assert.deepEqual(await host.state(session), before);
  const checkpoint = join(dir,'fictional-session.json');
  writeFileSync(checkpoint, JSON.stringify(session.events));
  await host.ctx.fiber.dispose();
  host = await boot(path);
  const seed = JSON.parse(readFileSync(checkpoint,'utf8')) as SessionEvent[];
  session = host.open(primary, seed);
  assert.deepEqual(await host.state(session), before);
  assert.deepEqual(await host.call(session, read, {seqs}), originals);
  const fork = host.open(SessionId('fictional-24-turn-fork'), seed);
  await host.turn(fork,19,'分支里改的是蓝书。',[resolve('clarification-13','book-b')]);
  const branch = await host.state(fork);
  assert.deepEqual(branch.pending, []);
  assert.equal(branch.events.find(e=>e.eventId==='book-b')?.attributes?.when,'周日');
  assert.deepEqual(await host.state(session),before);
  await play(19,24);
  assert.equal(session.events.filter(e=>e.type==='turn/end').length,24);
  const final = await host.state(session);
  assert.deepEqual(final.pending, []);
  assert.equal(final.events.find(e=>e.eventId==='book-b')?.attributes?.when,'周四');
  assert.equal(final.events.find(e=>e.eventId==='book-r')?.attributes?.when,'周日');
  assert.deepEqual(final.events.filter(e=>e.status==='cancelled').map(e=>e.eventId).sort(),['hike','music']);
  assert.deepEqual(await host.state(fork),branch);
  const hits = await host.call<{candidates:{seq:number}[]}>(session,'context_search_originals',
    {queries:['LAMPTRAIL','HIKETAG'],order:'recent',role:'user'});
  assert.deepEqual(hits.candidates.map(c=>c.seq),[23,22,16,13,8].map(n=>seqs[n-1]));
  const window = await host.call<ReadPage>(session,read,{aroundSeq:seqs[1],window:1});
  assert.deepEqual(window.events.map(e=>e.blocks[0]!.text),['虚构回执 1',script[1]![0],'虚构回执 2']);
  const latest = await host.call<ReadPage>(session,read,{fromEnd:true,limit:2});
  assert.deepEqual(latest.events.map(e=>e.blocks[0]!.text),[script[23]![0],'虚构回执 24']);
  const previous = await host.call<ReadPage>(session,read,{fromEnd:true,limit:2,offset:latest.nextOffset});
  assert.deepEqual(previous.events.map(e=>e.blocks[0]!.text),[script[22]![0],'虚构回执 23']);

  const fresh = host.open(SessionId('fictional-archive-reader'));
  assert.deepEqual(await host.state(fresh),{events:[],pending:[]});
  type Hits = {items:{sessionId:string;eventId:string;attributes?:Record<string,string>}[]};
  const active = await host.call<Hits>(fresh,archive,{limit:20});
  assert.deepEqual(active.items.filter(r=>r.sessionId===primary).map(r=>r.eventId).sort(),['blue','book-b','book-r','red']);
  const books = await host.call<Hits>(fresh,archive,{query:'红书'});
  assert.equal(books.items.find(r=>r.sessionId===primary && r.eventId==='book-r')?.attributes?.when,'周日');
  const cancelled = await host.call<Hits>(fresh,archive,{status:'cancelled'});
  assert.deepEqual(cancelled.items.map(r=>r.eventId).sort(),['hike','music']);
  assert.deepEqual(await host.state(fresh),{events:[],pending:[]});
});
