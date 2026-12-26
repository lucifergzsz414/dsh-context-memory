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

async function boot(archivePath?: string) {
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
      const args = 'decision' in decision ? decision : {decision, evidence: [{quote: text}]};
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

type Ambiguity = {candidates: {eventId: string; expectedRevision: number}[]; question: string;
  originalHints?: string[]; cancelled?: string[]; pendingId?: string};
type SearchPage = {candidates: {seq: number}[];
  evidence: {seq: number; text: string; links?: {eventId: string; quote: string}[];
    ambiguities?: Ambiguity[]}[]; hasMoreCandidates: boolean};

test('same-name search hands a mixed-status pair to clarification and only changes the confirmed event', async t => {
  let host = await boot(), session = host.open(SessionId('fictional-ask-same-name'));
  t.after(() => host.ctx.fiber.dispose());
  const original = '雨燕展台定在周三，白鹭展台定在周四。';
  const anchor = await host.turn(session,1,original,[create('swift','展台','周三'),create('egret','展台','周四')]);
  for (let n=2; n<=6; n++) await host.turn(session,n,'隔了几天。',[]);
  const retired = await host.turn(session,7,'第二场取消了。',[cancel('egret',2)]);
  await host.turn(session,8,'第一场改周五。',[set('swift',1,'周五')]);
  const find = (query: string) => host.call<SearchPage>(session,'context_search_originals',{role:'user',query});
  const initial = await host.state(session);
  const page = await find('雨燕');
  assert.equal(page.hasMoreCandidates,false);
  const [issue] = page.evidence.find(e => e.seq === anchor)!.ambiguities ?? [];
  assert.ok(issue);
  assert.deepEqual(issue.candidates,[{eventId:'swift',expectedRevision:4},{eventId:'egret',expectedRevision:3}]);
  assert.deepEqual(issue.cancelled,['egret']);
  assert.deepEqual(issue.originalHints,['周三','周四']);
  assert.match(issue.question,/周三.*周四.*？/);
  assert.deepEqual(await host.state(session),initial);
  const intent = {kind:'set',changes:{when:'周一'}};
  const asked = await host.turn(session,9,'雨燕展台改到周一。',[
    {kind:'ambiguous',candidates:issue.candidates,question:issue.question,intent},
  ]);
  const waiting = await host.state(session);
  assert.deepEqual(waiting.events,initial.events);
  assert.equal(waiting.pending.length,1);
  const pendingId = waiting.pending[0]!.pendingId;
  assert.equal((await find('雨燕')).evidence.find(e => e.seq === anchor)?.ambiguities?.[0]?.pendingId,pendingId);
  const reopen = async () => {
    const seed = JSON.parse(JSON.stringify(session.events)) as SessionEvent[];
    await host.ctx.fiber.dispose();
    host = await boot();
    session = host.open(session.id,seed);
  };
  await reopen();
  assert.deepEqual(await host.state(session),waiting);
  const answer = '我说的是原定周三的雨燕展台。';
  const answered = await host.turn(session,10,answer,[{
    decision:{...resolve(pendingId,'swift'),identityQuote:'雨燕展台'},evidence:[{quote:answer},{seq:anchor,quote:'雨燕展台'}],
  }]);
  await reopen();
  const final = await host.state(session);
  assert.equal(final.pending.length,0);
  const selected = final.events.find(e => e.eventId === 'swift')!;
  assert.deepEqual(selected.attributes,{when:'周一'});
  assert.ok(selected.sourceSeqs.includes(asked) && selected.sourceSeqs.includes(answered));
  assert.deepEqual(final.events.find(e => e.eventId === 'egret'),initial.events.find(e => e.eventId === 'egret'));
  const again = await find('雨燕');
  assert.ok(!again.evidence.some(e => e.seq === retired || e.ambiguities));
  assert.equal(again.evidence.find(e => e.seq === anchor)!.text,original);
  assert.ok((await find('白鹭')).evidence.some(e => e.ambiguities));
});

test('mixed-status clarification restores both branches from v1 facts and the original calls', async t => {
  const h = await boot(), s = h.open(SessionId('fictional-mixed-rollback'));
  t.after(() => h.ctx.fiber.dispose());
  await h.turn(s,1,'蓝灯周二，绿灯周三。',[create('blue','灯','周二'),create('green','灯','周三')]);
  await h.turn(s,2,'绿灯取消。',[cancel('green',2)]);
  const question = {kind:'ambiguous',question:'要取消哪场？',intent:{kind:'cancel'},
    candidates:[{eventId:'blue',expectedRevision:1},{eventId:'green',expectedRevision:3}]};
  const ask = await h.turn(s,3,'有一场取消。',[question]);
  const saved = () => JSON.parse(JSON.stringify(s.events)) as SessionEvent[];
  const reopen = (seed:readonly SessionEvent[]) => Session.create(s.id,structuredClone([...seed]));
  const receipts = (seed:readonly SessionEvent[]) => seed.filter(e=>e.type==='tool/result')
    .map(e=>e.data.meta as unknown as {proposal:{decision:Record<string,unknown>;evidence:{seq:number}[]}});
  const pending = saved(), waiting = await h.state(s);
  assert.equal(receipts(pending).at(-1)!.proposal.decision.kind,'insufficient_evidence');
  assert.deepEqual(await h.state(reopen(pending)),waiting);
  assert.deepEqual(waiting.pending[0]!.candidates,question.candidates);
  const fork = Session.create(SessionId('fictional-mixed-fork'),structuredClone(pending));
  await h.turn(fork,4,'是蓝灯。',[resolve('clarification-4','blue')]);
  const forkState = await h.state(Session.create(fork.id,structuredClone([...fork.events])));
  assert.equal(forkState.pending.length,0);
  assert.ok(forkState.events.every(e=>e.status==='cancelled'));
  const other = reopen(pending);
  await h.turn(other,4,'说的是绿灯。',[resolve('clarification-4','green')]);
  assert.equal(receipts(other.events).at(-1)!.proposal.decision.kind,'unchanged');
  assert.deepEqual(await h.state(reopen(other.events)),{events:waiting.events,pending:[]});
  const answer = await h.turn(s,4,'说的是蓝灯。',[resolve('clarification-4','blue')]);
  const closed = saved(), result = receipts(closed).at(-1)!.proposal;
  assert.deepEqual(result.decision,cancel('blue',1));
  assert.deepEqual(result.evidence.map(e=>e.seq),[ask,answer]);
  const restored = await h.state(reopen(closed));
  assert.deepEqual(restored,await h.state(s));
  assert.ok(restored.events.every(e=>e.status==='cancelled'));
  result.decision.kind='unchanged';
  await assert.rejects(h.state(reopen(closed)),/mismatch/);
  result.decision.kind='cancel';
  result.evidence.shift();
  await assert.rejects(h.state(reopen(closed)),/mismatch/);
  receipts(pending).at(-1)!.proposal.decision.question='另一个问题？';
  await assert.rejects(h.state(reopen(pending)),/mismatch/);
});

test('identically worded mixed questions in one message keep separate revisions', async t => {
  const h = await boot(), s = h.open(SessionId('fictional-two-questions'));
  t.after(() => h.ctx.fiber.dispose());
  await h.turn(s,1,'蓝灯周二，绿灯周三，红灯周五。',[
    create('blue','灯','周二'),create('green','灯','周三'),create('red','灯','周五')]);
  await h.turn(s,2,'绿灯取消。',[cancel('green',2)]);
  await h.turn(s,3,'有两场想调整。',[
    ambiguous([['blue',1],['green',4]],'周四'),ambiguous([['red',3],['green',4]],'周日')]);
  const asks = s.events.filter(e=>e.type==='tool/result').slice(-2);
  assert.notDeepEqual(asks[0]!.data.meta,asks[1]!.data.meta);
  const again = await h.state(Session.create(s.id,structuredClone([...s.events])));
  assert.deepEqual(again,await h.state(s));
  assert.deepEqual(again.pending.map(p=>p.pendingId),['clarification-5','clarification-6']);
});

test('an explicit name confirmed in a native resolve reaches the optional archive', async t => {
  const scratch = join(import.meta.dirname,'../.test-runs');
  mkdirSync(scratch,{recursive:true});
  const h = await boot(join(mkdtempSync(join(scratch,'resolve-')),'archive.jsonl'));
  t.after(() => h.ctx.fiber.dispose());
  const s = h.open(SessionId('fictional-named-archive'));
  const anchor = await h.turn(s,1,'木星课周二，星环课周三。',[create('g','课程','周二'),create('h','课程','周三')]);
  await h.turn(s,2,'有一节改周四。',[ambiguous([['g',1],['h',2]],'周四')]);
  const reply = '我指的是木星课。';
  await h.turn(s,3,reply,[{decision:{...resolve('clarification-3','g'),identityQuote:'木星课'},
    evidence:[{quote:reply},{seq:anchor,quote:'木星课'}]}]);
  const hits = await h.call<{items:{eventId:string;attributes:{when:string}}[]}>(
    h.open(SessionId('fictional-archive-reader')),archive,{});
  assert.equal(hits.items.find(e=>e.eventId==='g')!.attributes.when,'周四');
});

test('v1 resolve stays closed and the paired native call restores an explicitly confirmed name', async t => {
  const h = await boot(), session = h.open(SessionId('fictional-rollback'));
  t.after(() => h.ctx.fiber.dispose());
  const anchor = await h.turn(session,1,'木星课和星环课分别定在周二和周三。',[
    create('g','课程','周二'),create('h','课程','周三'),
  ]);
  await h.turn(session,2,'其中一门改周四。',[ambiguous([['g',1],['h',2]],'周四')]);
  const answer = '是原定周二的木星课。';
  const choice = resolve('clarification-3','g');
  await h.turn(session,3,answer,[{decision:{...choice,identityQuote:'木星课'},
    evidence:[{quote:answer},{seq:anchor,quote:'木星课'}]}]);
  const seed = JSON.parse(JSON.stringify(session.events)) as SessionEvent[];
  const call = seed.filter(e => e.type==='tool/call').at(-1) as SessionEvent<'tool/call'>;
  const result = seed.filter(e => e.type==='tool/result').at(-1) as SessionEvent<'tool/result'>;
  const meta = result.data.meta as unknown as {kind:string;proposal:{decision:Record<string,string>}};
  assert.equal(meta.kind,'context-memory/entry-v1');
  assert.deepEqual({...meta.proposal.decision},choice);
  const args = JSON.parse(call.data.arguments);
  assert.equal(args.decision.identityQuote,'木星课');
  const restored = () => h.call<SearchPage>(Session.create(session.id,structuredClone(seed)),
    'context_search_originals',{role:'user',query:'木星'});
  const live = await h.call<SearchPage>(session,'context_search_originals',{role:'user',query:'木星'});
  assert.ok(!live.evidence.some(e => e.ambiguities));
  assert.deepEqual(await restored(),live);
  meta.proposal.decision.identityQuote='木星课';
  assert.deepEqual(await restored(),live,'the previous candidate also kept the name in its metadata');
  delete meta.proposal.decision.identityQuote;
  delete args.decision.identityQuote;
  call.data.arguments = JSON.stringify(args);
  assert.ok((await restored()).evidence.some(e => e.ambiguities),'old citations alone do not assign names');
  args.decision.identityQuote='星环课';
  call.data.arguments = JSON.stringify(args);
  await assert.rejects(restored(),/identity/);
  args.decision.identityQuote='木星课';
  args.decision.eventId='h';
  call.data.arguments = JSON.stringify(args);
  await assert.rejects(restored(),/mismatch/);
  call.data.arguments = 'invalid raw private marker';
  await assert.rejects(restored(),e => e instanceof Error && /invalid context-memory/.test(e.message) && !/private marker/.test(e.message));
});

test('an unrelated pending choice cannot assign the shared original by reusing a quote', async t => {
  const host = await boot(), session = host.open(SessionId('fictional-unrelated'));
  t.after(() => host.ctx.fiber.dispose());
  const anchor = await host.turn(session,1,'云舟展台周三，溪谷展台周五。',[
    create('a','展台','周三'),create('b','展台','周五'),
  ]);
  await host.turn(session,2,'我还有临时摊位。',[create('c','摊位','周日')]);
  await host.turn(session,3,'一个摊位改周一。',[ambiguous([['a',1],['c',3]],'周一')]);
  await host.turn(session,4,'提到云舟展台的那件事。',[{
    decision:resolve('clarification-4','a'),evidence:[{quote:'云舟展台'},{seq:anchor,quote:'云舟展台'}],
  }]);
  const result = await host.call<SearchPage>(session,'context_search_originals',{role:'user',query:'云舟'});
  assert.deepEqual(result.evidence.find(e => e.seq===anchor)?.ambiguities?.[0]?.candidates,
    [{eventId:'a',expectedRevision:5},{eventId:'b',expectedRevision:2}]);
});

test('unverified names cannot consume a pending question or silently narrow a search', async t => {
  const host = await boot(), session = host.open(SessionId('fictional-unverified'));
  t.after(() => host.ctx.fiber.dispose());
  const anchor = await host.turn(session,1,'木星课和星环课都是周三。',[
    create('planet','课程','周三'),create('ring','课程','周三'),
  ]);
  const search = () => host.call<SearchPage>(session,'context_search_originals',{role:'user',query:'星环'});
  const issue = (await search()).evidence[0]!.ambiguities![0]!;
  assert.equal(issue.originalHints,undefined);
  assert.ok(!issue.question.includes('周三'));
  await host.turn(session,2,'有一节要取消。',[{kind:'ambiguous',candidates:issue.candidates,
    intent:{kind:'cancel'},question:issue.question}]);
  const waiting = await host.state(session);
  const pendingId = waiting.pending[0]!.pendingId;
  const answer = '星环课。';
  await host.turn(session,3,answer,[]);
  const select = (identityQuote: string, extra: object[]) => host.call(session,update,{
    decision:{...resolve(pendingId,'ring'),identityQuote},evidence:[{quote:answer},...extra],
  });
  await assert.rejects(select('木星课',[{seq:anchor,quote:'木星课'}]),/identity/);
  await assert.rejects(select('星环课',[]),/identity/);
  assert.deepEqual(await host.state(session),waiting);
  assert.ok((await search()).evidence[0]!.ambiguities);
  await select('星环课',[{seq:anchor,quote:'星环课'}]);
  const final = await host.state(session);
  assert.deepEqual(final.events.map(e => [e.eventId,e.status]),[['planet','active'],['ring','cancelled']]);
  assert.equal(final.pending.length,0);
});

test('citing a shared place during clarification does not turn that place into an event name', async t => {
  const h = await boot(), s = h.open(SessionId('fictional-venue'));
  t.after(() => h.ctx.fiber.dispose());
  const anchor = await h.turn(s,1,'北廊有两节课程，蓝染周三，装裱周五。',[
    create('dye','课程','周三'),create('frame','课程','周五'),
  ]);
  for(let n=2;n<=5;n++) await h.turn(s,n,'散步。',[]);
  const other = await h.turn(s,6,'后面那节改到周一。',[set('frame',2,'周一')]);
  await h.turn(s,7,'有一节改周四。',[ambiguous([['dye',1],['frame',3]],'周四')]);
  const reply = '北廊原定周三的那一节。';
  const clarified = await h.turn(s,8,reply,[{decision:resolve('clarification-4','dye'),
    evidence:[{quote:reply},{seq:anchor,quote:'北廊'}]}]);
  const page = await h.call<SearchPage>(s,'context_search_originals',{role:'user',query:'北廊'});
  assert.ok(page.evidence.some(e => e.seq===other));
  assert.ok(page.evidence.some(e => e.seq===clarified));
  assert.equal(page.evidence.find(e => e.seq===anchor)!.links,undefined);
});

test('a shared cancellation or independently quoted creations never imply a single target', async t => {
  const h = await boot(), s = h.open(SessionId('fictional-collective'));
  t.after(() => h.ctx.fiber.dispose());
  await h.turn(s,1,'芦笙课周一，铜管课周二。',[
    {decision:create('a','课程','周一'),evidence:[{quote:'芦笙课周一'}]},
    {decision:create('b','课程','周二'),evidence:[{quote:'铜管课周二'}]},
  ]);
  const both = await h.turn(s,2,'两门课程一起取消。',[cancel('a',1),cancel('b',2)]);
  for (const query of ['一起','芦笙','课程']) {
    const page = await h.call<SearchPage>(s,'context_search_originals',{role:'user',query});
    assert.ok(!page.evidence.some(e => e.ambiguities));
    assert.equal(page.evidence.find(e => e.seq === both)!.links,undefined);
  }
});

test('a user search includes a follow-up across one interlude without treating it as a match', async t => {
  const host = await boot(), session = host.open(SessionId('fictional-interlude'));
  t.after(() => host.ctx.fiber.dispose());
  const seqs: number[] = [];
  const lines = ['藤篮展台排在周二。', '喝了一杯茶。', '刚才那场取消了。', '准备回家。'];
  for (const line of lines) seqs.push(await host.turn(session, seqs.length + 1, line, []));
  const result = await host.call<SearchPage>(session, 'context_search_originals', {query:'藤篮', role:'user'});
  assert.deepEqual(result.candidates.map(c => c.seq), [seqs[0]]);
  assert.equal(result.hasMoreCandidates, false);
  assert.deepEqual(result.evidence.map(e => e.text), lines.slice(0,3));
  assert.deepEqual(await host.state(session), {events:[], pending:[]});
});

test('following user pages skip assistant replies and summaries and resume after the same anchor', async t => {
  const host = await boot(), session = host.open(SessionId('fictional-user-pages'));
  t.after(() => host.ctx.fiber.dispose());
  const anchor = await host.turn(session, 1, '藤篮展台周二。', []);
  const seqs: number[] = [];
  for (let i = 0; i < 12; i++) seqs.push(await host.turn(session, i + 2, '散步记录 ' + i, []));
  const nodes = [...session.surface.nodes];
  const summary = session.append('user/message', createUserMessage({source:{kind:'plugin',plugin:'fixture',form:'recall'},
    content:[{type:'text',text:'展台摘要'}]}),
    {surfaceOp:{op:'replace',start:nodes[0]!,end:nodes.at(-1)!},sourceEventSeqs:nodes});
  seqs.push(await host.turn(session, 14, '刚才那场不去了。', []));
  const page = (args: object) => host.call<ReadPage>(session, read, args);
  const first = await page({afterUserSeq:anchor});
  assert.deepEqual(first.events.map(e => e.seq), seqs.slice(0,5));
  assert.equal(first.nextOffset, 5);
  const rest = await page({afterUserSeq:anchor, offset:first.nextOffset, limit:20});
  assert.deepEqual(rest.events.map(e => e.seq), seqs.slice(5));
  assert.equal(rest.nextOffset, null);
  assert.deepEqual(await page({afterUserSeq:seqs.at(-1)}), {events:[],hasMoreOriginals:false,nextOffset:null});
  for (const args of [{afterUserSeq:anchor,fromEnd:true}, {afterUserSeq:anchor,limit:21},
    {afterUserSeq:summary.seq}, {afterUserSeq:nodes[1]}, {afterUserSeq:session.seq}]) await assert.rejects(page(args));
});

test('search reconnects current evidence across distant turns, compression and cold recovery', async t => {
  let host = await boot(), session = host.open(SessionId('fictional-revisions'));
  t.after(() => host.ctx.fiber.dispose());
  let turn = 0;
  const say = (text: string, ...decisions: object[]) => host.turn(session, ++turn, text, decisions);
  const anchor = await say('琥珀周二，白鲸周三。', create('a','琥珀','周二'), create('b','白鲸','周三'));
  for (let i = 0; i < 12; i++) await say('路边的树长高了。');
  const obsolete = await say('第一场改周四。', set('a',1,'周四'));
  const place = await say('第一场改到西厅。', {kind:'set',eventId:'a',expectedRevision:3,changes:{place:'西厅'}});
  const proposal = await say('有一场改到周五。', ambiguous([['a',4],['b',2]],'周五'));
  const choice = await say('说的是第一场。', resolve('clarification-5','a'));
  const cancelled = await say('第二场取消。', cancel('b',2));
  await say('无关的放映会在下周。', create('other','放映会','下周'));
  async function check() {
    const page = await host.call<SearchPage>(session, 'context_search_originals', {role:'user',query:'琥珀'});
    assert.deepEqual(page.candidates.map(c => c.seq), [anchor]);
    assert.deepEqual(page.evidence.filter(e => e.seq >= obsolete).map(e => e.seq), [place,proposal,choice]);
    assert.equal(new Set(page.evidence.map(e => e.seq)).size, page.evidence.length);
    const second = await host.call<SearchPage>(session, 'context_search_originals', {role:'user',query:'白鲸'});
    assert.deepEqual(second.evidence.filter(e => e.seq >= obsolete).map(e => e.seq), [cancelled]);
    const both = await host.call<SearchPage>(session, 'context_search_originals', {role:'user',queries:['琥珀','白鲸']});
    assert.deepEqual(both.evidence.filter(e => e.seq >= obsolete).map(e => e.seq), [place,proposal,choice,cancelled]);
    const assistant = await host.call<SearchPage>(session, 'context_search_originals', {role:'assistant',query:'回执'});
    assert.ok(assistant.evidence.every(e => e.text.startsWith('虚构回执')));
  }
  await check();
  const nodes = [...session.surface.nodes];
  session.append('user/message', createUserMessage({source:{kind:'plugin',plugin:'fixture',form:'recall'},
    content:[{type:'text',text:'琥珀摘要'}]}),
    {surfaceOp:{op:'replace',start:nodes[0]!,end:nodes.at(-1)!},sourceEventSeqs:nodes});
  const seed = JSON.parse(JSON.stringify(session.events)) as SessionEvent[];
  await host.ctx.fiber.dispose();
  host = await boot();
  session = host.open(session.id,seed);
  await check();
});

test('shared source quotes scope each clue and keep all matches on a common clue', async t => {
  const host = await boot(), session = host.open(SessionId('fictional-attribution'));
  t.after(() => host.ctx.fiber.dispose());
  const names = ['岩茶', '青瓷', '藤篮'];
  const clauses = names.map(name => name + '展台周二');
  const original = clauses.join('，') + '。';
  await host.turn(session, 1, original, clauses.map((quote, i) => ({
    decision:create('item' + i, '展台', '周二'), evidence:[{quote}],
  })));
  for (let n = 2; n <= 6; n++) await host.turn(session, n, '散步记录。', []);
  const moved = await host.turn(session, 7, '第一场改周六。', [set('item0',1,'周六')]);
  const retired = await host.turn(session, 8, '第二场取消。', [cancel('item1',2)]);
  const kept = await host.turn(session, 9, '第三场改周日。', [set('item2',3,'周日')]);
  const check = async (queries: string[], expected: number[]) => {
    const page = await host.call<SearchPage>(session, 'context_search_originals', {role:'user',queries});
    assert.equal(page.evidence[0]!.text, original);
    assert.deepEqual(page.evidence.filter(e => e.seq >= moved).map(e => e.seq), expected);
  };
  await check(['青瓷展台'], [retired]);
  await check(['岩茶','藤篮'], [moved,kept]);
  await check(['展台'], [moved,retired,kept]);
});

test('a second joint message uses the original labels and shared words keep both histories', async t => {
  const host = await boot(), session = host.open(SessionId('fictional-repeated-pair'));
  t.after(() => host.ctx.fiber.dispose());
  let turn = 0;
  const say = (text: string, ...decisions: object[]) => host.turn(session, ++turn, text, decisions);
  await say('琥珀展台周二，白鲸展台周三。',create('a','琥珀展台','周二'),create('b','白鲸','周三'));
  for (let i=0; i<3; i++) await say('散步。');
  await say('琥珀展台改周四，白鲸展台改周五。',set('a',1,'周四'),set('b',2,'周五'));
  for (let i=0; i<3; i++) await say('看云。');
  const cancelled = await say('第二场取消。',cancel('b',4));
  const moved = await say('第一场改到西厅。',{kind:'set',eventId:'a',expectedRevision:3,changes:{place:'西厅'}});
  for (const [query, expected] of [['琥珀',[moved]],['白鲸展台',[cancelled]],['展台',[cancelled,moved]]] as const) {
    const page = await host.call<SearchPage>(session,'context_search_originals',{role:'user',query});
    assert.deepEqual(page.evidence.filter(e => e.seq >= cancelled).map(e => e.seq),expected);
    assert.ok(page.evidence.every(e => !e.links));
  }
});

test('a shared revision keeps the full original and links only the exact registered clause', async t => {
  const host = await boot(), session = host.open(SessionId('fictional-joint-revision'));
  t.after(() => host.ctx.fiber.dispose());
  await host.turn(session, 1, '青瓷展台周二，白鲸展台周三。', [
    create('a','青瓷展台','周二'), create('b','白鲸展台','周三'),
  ]);
  for (let n = 2; n <= 5; n++) await host.turn(session, n, '天气晴朗。', []);
  const text = '第二场取消，第一场改到周六。';
  const seq = await host.turn(session, 6, text, [
    {decision:cancel('b',2), evidence:[{quote:'第二场取消'}]},
    {decision:set('a',1,'周六'), evidence:[{quote:'第一场改到周六'}]},
  ]);
  for (const [query,eventId,quote] of [['青瓷展台','a','第一场改到周六'],['白鲸展台','b','第二场取消']]) {
    const page = await host.call<SearchPage>(session, 'context_search_originals', {role:'user',query});
    const row = page.evidence.find(e => e.seq === seq)!;
    assert.equal(row.text, text);
    assert.deepEqual(row.links,[{eventId,quote}]);
  }
});

test('overlapping evidence and identical labels never manufacture exclusive ownership', async t => {
  const host = await boot(), session = host.open(SessionId('fictional-overlapping'));
  t.after(() => host.ctx.fiber.dispose());
  await host.turn(session, 1, '青瓷展台周二，白鲸展台周三。', [
    create('a','展台','周二'), create('b','展台','周三'),
  ]);
  for (let n = 2; n <= 5; n++) await host.turn(session, n, '天气晴朗。', []);
  const shared = '第一场改周六，第二场改周日。';
  const changed = await host.turn(session, 6, shared, [
    {decision:set('a',1,'周六'), evidence:[{quote:shared}]},
    {decision:set('b',2,'周日'), evidence:[{quote:'第二场改周日'}]},
  ]);
  const page = await host.call<SearchPage>(session, 'context_search_originals', {role:'user',query:'白鲸'});
  assert.equal(page.evidence.find(e => e.seq === changed)?.text, shared);
  assert.ok(page.evidence.every(e => !e.links));
  const cancelled = await host.turn(session, 7, '第一场取消。', [cancel('a',3)]);
  const uncertain = await host.call<SearchPage>(session, 'context_search_originals', {role:'user',query:'白鲸'});
  assert.deepEqual(uncertain.evidence.filter(e => e.seq >= changed).map(e => e.seq), [changed,cancelled]);
});

test('explicit clauses survive shared background, cold replay and a neighboring sibling change', async t => {
  let host = await boot(), session = host.open(SessionId('fictional-clauses'));
  t.after(() => host.ctx.fiber.dispose());
  const left = '绿洲组排练周三', right = '海盐组排练周五', text = left + '；' + right + '。';
  const source = await host.turn(session, 1, text, [
    {decision:create('oasis','排练','周三'),evidence:[{quote:text},{quote:left}]},
    {decision:create('sea','排练','周五'),evidence:[{quote:right},{quote:text}]},
  ]);
  const retired = await host.turn(session, 2, '后一个组不参加了。', [cancel('sea',2)]);
  for (let n=3; n<=7; n++) await host.turn(session,n,'今天看了云。',[]);
  const moved = await host.turn(session, 8, '前一个组改周日。', [set('oasis',1,'周日')]);
  async function check() {
    const find = (query: string) => host.call<SearchPage>(session,'context_search_originals',{role:'user',query});
    const one = await find('绿洲');
    assert.deepEqual(one.evidence.map(row => row.seq), [source,moved]);
    assert.equal(one.evidence[0]!.text,text);
    assert.deepEqual(one.evidence[0]!.links,[{eventId:'oasis',quote:left}]);
    const other = await find('海盐');
    assert.deepEqual(other.evidence.map(row => row.seq), [source,retired]);
    assert.deepEqual(other.evidence[0]!.links,[{eventId:'sea',quote:right}]);
    assert.deepEqual((await find('排练')).evidence.map(row => row.seq), [source,retired,moved]);
    const both = await host.call<SearchPage>(session,'context_search_originals',{role:'user',queries:['绿洲','不参加']});
    assert.ok(both.candidates.some(c => c.seq === retired));
    assert.ok(both.evidence.some(e => e.seq === retired));
    const originals = await host.call<ReadPage>(session,read,{seqs:[source,retired]});
    assert.deepEqual(originals.events.map(e => e.blocks[0]!.text), [text,'后一个组不参加了。']);
  }
  await check();
  const seed = JSON.parse(JSON.stringify(session.events)) as SessionEvent[];
  await host.ctx.fiber.dispose();
  host = await boot();
  session = host.open(session.id,seed);
  await check();
});

test('a separate clause cannot outrank a shared clue on two other events', async t => {
  const host = await boot(), session = host.open(SessionId('fictional-common'));
  t.after(() => host.ctx.fiber.dispose());
  const pair = '红队和蓝队周三去西馆', single = '金队周五也去西馆';
  await host.turn(session, 1, pair + '，' + single + '。', [
    {decision:create('red','红队','周三'),evidence:[{quote:pair}]},
    {decision:create('blue','蓝队','周三'),evidence:[{quote:pair}]},
    {decision:create('gold','金队','周五'),evidence:[{quote:single}]},
  ]);
  for (let n=2; n<=5; n++) await host.turn(session,n,'又下雨了。',[]);
  const a = await host.turn(session,6,'第一队改周一。',[set('red',1,'周一')]);
  const b = await host.turn(session,7,'第二队不来了。',[cancel('blue',2)]);
  const c = await host.turn(session,8,'第三队改周六。',[set('gold',3,'周六')]);
  const result = await host.call<SearchPage>(session,'context_search_originals',{role:'user',query:'西馆'});
  assert.deepEqual(result.evidence.filter(row => row.seq >= a).map(row => row.seq),[a,b,c]);
  assert.deepEqual(result.evidence[0]!.links,[{eventId:'gold',quote:single}]);
});

test('a location outside individual subquotes is still shared when another clause repeats it', async t => {
  const host = await boot(), session = host.open(SessionId('fictional-shared-location'));
  t.after(() => host.ctx.fiber.dispose());
  const first = '梅花周一', second = '杜鹃周三', pair = '北馆安排：' + first + '、' + second;
  const third = '荷花周四在北馆', text = pair + '。' + third + '。';
  await host.turn(session,1,text,[
    {decision:create('m','花展','周一'),evidence:[{quote:pair},{quote:first},{quote:text}]},
    {decision:create('d','花展','周三'),evidence:[{quote:text},{quote:pair},{quote:second}]},
    {decision:create('h','花展','周四'),evidence:[{quote:third},{quote:text}]},
  ]);
  for (let n=2; n<=5; n++) await host.turn(session,n,'看了看窗外。',[]);
  const a = await host.turn(session,6,'第一项改周日。',[set('m',1,'周日')]);
  const b = await host.turn(session,7,'第二项取消。',[cancel('d',2)]);
  const c = await host.turn(session,8,'第三项取消。',[cancel('h',3)]);
  for (const [query,expected] of [['北馆',[a,b,c]],['安排',[a,b]],['梅花',[a]],['荷花',[c]]] as const) {
    const page = await host.call<SearchPage>(session,'context_search_originals',{role:'user',query});
    assert.deepEqual(page.evidence.filter(row => row.seq >= a).map(row => row.seq),expected);
  }
});

test('a sibling follow-up stays visible when cited by the selected event', async t => {
  const host = await boot(), session = host.open(SessionId('fictional-cited-neighbor'));
  t.after(() => host.ctx.fiber.dispose());
  const anchor = await host.turn(session, 1, '云舟组周五，溪谷组周六。', [
    create('boat','云舟组','周五'),create('brook','溪谷组','周六'),
  ]);
  const interlude = await host.turn(session, 2, '看了一会儿窗外。', []);
  const quote = '第二组改到周日。';
  const next = await host.turn(session, 3, quote, [set('brook',2,'周日')]);
  const find = () => host.call<SearchPage>(session,'context_search_originals',{role:'user',query:'云舟'});
  assert.deepEqual((await find()).evidence.map(row => row.seq),[anchor,interlude]);
  const later = '第一组也改到那天。';
  const last = await host.turn(session,4,later,[{
    decision:set('boat',1,'周日'),evidence:[{seq:next,quote},{quote:later}],
  }]);
  const result = await find();
  assert.deepEqual(result.evidence.map(row => row.seq),[anchor,interlude,next,last]);
  assert.ok(result.evidence.every(row => !row.links));
});

test('a partially quoted sibling message keeps the unassigned context intact', async t => {
  const host = await boot(), session = host.open(SessionId('fictional-neighbor'));
  t.after(() => host.ctx.fiber.dispose());
  await host.turn(session, 1, '绿洲组周三，海盐组周五。', [
    {decision:create('oasis','排练','周三'),evidence:[{quote:'绿洲组周三'}]},
    {decision:create('sea','排练','周五'),evidence:[{quote:'海盐组周五'}]},
  ]);
  const text = '后一个组取消。前一个组还要带相机。';
  const seq = await host.turn(session, 2, text, [{decision:cancel('sea',2),evidence:[{quote:'后一个组取消'}]}]);
  const page = await host.call<SearchPage>(session, 'context_search_originals', {role:'user',query:'绿洲'});
  assert.equal(page.evidence.find(row => row.seq === seq)?.text,text);
});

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
