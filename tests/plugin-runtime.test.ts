import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import Commands from '@deepseek-ai/dsh-commands';
import { createToolResultMessage } from '@deepseek-ai/dsh-llm';
import Sessions, { Session, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session';
import SystemPrompt, { renderContextSections, renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt';
import type { FactView, PendingClarification } from '../src/memory-contracts.ts';
import type { PluginToolDefinition } from '../src/plugin-tools.ts';
import * as plugin from '../src/index.ts';

const SEARCH = 'context_search_originals';
const READ = 'context_read_originals';
const UPDATE = 'context_update_event';
const GUIDANCE = 'context-memory:guidance';
const FACTS = 'context-memory:facts';
const commands = ['context-history', 'context-search', 'context-review', 'context-events'];

type TestAgent = Parameters<Commands['execute']>[0];
type FactSummary = {
  events: {eventId: string; label: string; revision: number; status: 'active' | 'cancelled';
    attributes?: Record<string, string>; sourceSeqs: number[]}[];
  pending: {pendingId: string; candidates: {eventId: string; expectedRevision: number}[];
    intent: {kind: string; changes?: Record<string, string>}; question: string}[];
};
type EventView = {factView: FactView; pending: PendingClarification[]};
type SearchPage = {
  candidates: {seq: number; score: number; matchedFeatures: string[]}[];
  evidence: {seq: number; blockIndex: number; text: string}[];
  hasMoreCandidates: boolean;
  nextOffset: number | null;
};
type ReadPage = {
  events: {seq: number; role: 'user' | 'assistant'; blocks: {blockIndex: number; text: string}[]}[];
  hasMoreOriginals: boolean;
  nextOffset: number | null;
};

// Mirrors register/get, result snapshotting, and the presentation projection.
class FixtureTools {
  private definitions = new Map<string, PluginToolDefinition>();

  register(definition: PluginToolDefinition) {
    assert.ok(!this.definitions.has(definition.name), definition.name);
    this.definitions.set(definition.name, definition);
    return () => { this.definitions.delete(definition.name); };
  }

  get(name: string) { return this.definitions.get(name); }
  names() { return [...this.definitions.keys()].sort(); }
  schemas() {
    return [...this.definitions.values()].map(({name, description, parameters}) => ({name, description, parameters}));
  }

  async dispatch(name: string, args: unknown, agent?: TestAgent) {
    const definition = this.get(name);
    assert.ok(definition, name);
    const execution = {agent, signal: new AbortController().signal};
    const value = structuredClone(await definition.execute(args, execution));
    assert.notEqual(value, undefined);
    const content = definition.output.render(args, value);
    assert.equal(content.length, 1);
    assert.equal(content[0]?.type, 'text');
    return {value: JSON.parse(content[0]!.text) as unknown, content,
      meta: definition.output.presentationMeta?.(args, value)};
  }

  async call<T>(name: string, args: unknown, agent?: TestAgent): Promise<T> {
    return (await this.dispatch(name, args, agent)).value as T;
  }
}

function agentFor(session: Session): TestAgent {
  return {session} as TestAgent;
}

function say(session: Session, text: string) {
  return session.append('user/message', {
    id: ('fictional-' + session.seq) as never, role: 'user', source: {kind: 'user'},
    content: [{type: 'text', text}],
  }, {surfaceOp: 'append'});
}

function root(t: TestContext) {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  return ctx;
}

function mountTools(ctx: Context, tools: FixtureTools) {
  return ctx.plugin({
    apply(ctx: Context) {
      ctx.provide('tools', tools);
      ctx.inject(['systemPrompt'], scoped => {
        scoped.systemPrompt.tools(() => ({schemas: tools.schemas()}));
      });
    },
  });
}

async function settle() {
  await new Promise<void>(resolve => setImmediate(resolve));
}

async function slash<T>(ctx: Context, agent: TestAgent, command: string): Promise<T> {
  const execution = await ctx.commands.execute(agent, command, [], new AbortController().signal);
  assert.equal(execution?.result.kind, 'success');
  assert.ok(execution.result.text);
  return JSON.parse(execution.result.text) as T;
}

function eventView(ctx: Context, agent: TestAgent): Promise<EventView> {
  return slash<EventView>(ctx, agent, '/context-events');
}

async function assembly(ctx: Context, agent: TestAgent) {
  return ctx.systemPrompt.assemble({agent, scope: agent});
}

async function summary(ctx: Context, agent: TestAgent): Promise<FactSummary | undefined> {
  const context = renderContextSections(await assembly(ctx, agent)).find(entry => entry.name === FACTS);
  return context ? JSON.parse(context.text) as FactSummary : undefined;
}

async function host(t: TestContext) {
  const ctx = root(t);
  const tools = new FixtureTools();
  await Promise.all([
    ctx.plugin(Sessions).inertia,
    ctx.plugin(Commands).inertia,
    ctx.plugin(SystemPrompt, {includeHarnessIdentity: false}).inertia,
    mountTools(ctx, tools).inertia,
  ]);
  const fiber = ctx.plugin(plugin);
  await fiber.inertia;
  await settle();
  assert.equal(fiber.state, 2);
  return {ctx, tools, fiber};
}

function updateArgs(event: ReturnType<typeof say>, decision: object) {
  const block = event.data.content[0]!;
  assert.equal(block.type, 'text');
  return {decision, evidence: [{seq: event.seq, quote: block.text}]};
}

function update(tools: FixtureTools, agent: TestAgent, event: ReturnType<typeof say>, decision: object) {
  return tools.call<FactSummary>(UPDATE, updateArgs(event, decision), agent);
}

function create(tools: FixtureTools, agent: TestAgent, eventId: string, label: string, when: string, place: string) {
  return update(tools, agent, say(agent.session, '虚构：' + label + when + '在' + place + '。'),
    {kind: 'create', eventId, label, attributes: {when, place}});
}

test('the Sessions and Commands host activates all slash commands and returns an empty event view', async t => {
  const ctx = root(t);
  await Promise.all([ctx.plugin(Sessions).inertia, ctx.plugin(Commands).inertia]);
  const fiber = ctx.plugin(plugin);
  await fiber.inertia;
  await settle();
  assert.equal(fiber.state, 2);
  const agent = agentFor(ctx.sessions.create(SessionId('fictional-plugin-minimal')));
  for (const name of commands) assert.ok(ctx.commands.find(agent, name), name);
  const view = await eventView(ctx, agent);
  assert.equal(view.factView.mode, 'current');
  assert.equal(view.factView.ledgerRevision, 0);
  assert.deepEqual(view.factView.facts, []);
  assert.deepEqual(view.pending, []);
});

test('optional services attach in either order and guidance follows tool availability', async t => {
  for (const promptFirst of [true, false]) {
    await t.test(promptFirst ? 'prompt before tools' : 'tools before prompt', async t => {
      const ctx = root(t), tools = new FixtureTools();
      const fiber = ctx.plugin(plugin);
      await fiber.inertia;
      assert.equal(fiber.state, 2);
      await Promise.all([ctx.plugin(Sessions).inertia, ctx.plugin(Commands).inertia]);
      const agent = agentFor(ctx.sessions.create(SessionId('fictional-plugin-late')));
      assert.deepEqual((await eventView(ctx, agent)).factView.facts, []);

      const loadPrompt = () => ctx.plugin(SystemPrompt, {includeHarnessIdentity: false}).inertia;
      let toolFiber;
      if (promptFirst) {
        await loadPrompt();
        await settle();
        const empty = await assembly(ctx, agent);
        assert.ok(!empty.sections.some(entry => entry.name === GUIDANCE && entry.text));
        assert.ok(!empty.contexts.some(entry => entry.name === FACTS));
        toolFiber = mountTools(ctx, tools);
        await toolFiber.inertia;
      } else {
        toolFiber = mountTools(ctx, tools);
        await toolFiber.inertia;
        await settle();
        assert.deepEqual(tools.names(), [READ, SEARCH, UPDATE].sort());
        await loadPrompt();
      }
      await settle();
      assert.deepEqual(tools.names(), [READ, SEARCH, UPDATE].sort());
      const loaded = await assembly(ctx, agent);
      assert.deepEqual(loaded.tools.map(tool => tool.name).sort(), [READ, SEARCH, UPDATE].sort());
      const guidance = loaded.sections.find(entry => entry.name === GUIDANCE)?.text;
      assert.ok(guidance);
      const lines = guidance.split('\n');
      assert.equal(lines.length, 4);
      assert.match(lines[1]!, /本轮用户原话.*可省略 seq/u);
      assert.match(lines[2]!, /先用 context_update_event 登记 ambiguous.*再.*中立追问/u);
      assert.equal(lines[3], '只记录原话明确陈述的属性，不声称已执行工具未做的提醒或外部动作。按原话核对事实视图。');
      for (const name of [SEARCH, READ, UPDATE]) assert.ok(guidance.includes(name), name);
      assert.ok(!loaded.contexts.some(entry => entry.name === FACTS));
      assert.equal(renderContextSnapshot(loaded), '');
      for (const name of [SEARCH, READ, UPDATE]) {
        const definition = tools.get(name)!;
        assert.equal(definition.parameters.type, 'object');
        assert.equal(typeof definition.output.render, 'function');
        assert.equal(definition.isConcurrencySafe({}), name !== UPDATE);
        await assert.rejects(tools.call(name, {}), /session|会话/i);
      }

      await toolFiber.dispose();
      await settle();
      const withoutTools = await assembly(ctx, agent);
      assert.deepEqual(tools.names(), []);
      assert.deepEqual(withoutTools.tools, []);
      assert.ok(!withoutTools.sections.some(entry => entry.name === GUIDANCE && entry.text));
      assert.equal(fiber.state, 2);
    });
  }
});

test('native tools drive a quoted event lifecycle and synchronize prompt facts with the slash view', async t => {
  const {ctx, tools} = await host(t);
  const agent = agentFor(ctx.sessions.create(SessionId('fictional-plugin-events')));
  const session = agent.session;
  assert.ok(!(await assembly(ctx, agent)).contexts.some(entry => entry.name === FACTS));

  const a = '甲灯{{活动}}', b = '乙灯';
  const first = await create(tools, agent, 'alpha', a, '周二', '红廊');
  assert.equal(first.events[0]?.label, a);
  await create(tools, agent, 'beta', b, '周四', '白台');
  const correction = say(session, '虚构更正：甲灯改为周三。');
  await update(tools, agent, correction, {kind: 'set', eventId: 'alpha', expectedRevision: 1, changes: {when: '周三'}});
  const before = await summary(ctx, agent);
  assert.ok(before);
  assert.deepEqual(before.events.map(e => [e.eventId, e.revision, e.attributes]), [
    ['alpha', 3, {when: '周三', place: '红廊'}], ['beta', 2, {when: '周四', place: '白台'}],
  ]);
  assert.ok(before.events[0]?.sourceSeqs.includes(correction.seq));

  const targets = [{eventId: 'alpha', expectedRevision: 3}, {eventId: 'beta', expectedRevision: 2}];
  const intent = {kind: 'set', changes: {place: '蓝桥'}};
  const question = '你指甲灯还是乙灯？';
  const phrase = say(session, '虚构更正：有一盏灯的聚会地点改在蓝桥。');
  const raw = session.events;
  const asked = await update(tools, agent, phrase, {kind: 'ambiguous', candidates: targets, intent, question});
  assert.deepEqual(session.events, raw);
  assert.deepEqual(asked.events, before.events);
  assert.equal(asked.pending.length, 1);
  const pendingId = asked.pending[0]!.pendingId;
  assert.deepEqual(asked.pending, [{pendingId, candidates: targets, intent, question}]);
  assert.deepEqual(await summary(ctx, agent), asked);
  assert.equal((await eventView(ctx, agent)).pending[0]?.id, pendingId);

  const stale = say(session, '虚构更正：甲灯改回周二。');
  await assert.rejects(update(tools, agent, stale,
    {kind: 'set', eventId: 'alpha', expectedRevision: 1, changes: {when: '周二'}}), /stale|revision|过期/i);
  const clarify = say(session, '虚构澄清：说的是乙灯，甲灯照旧。');
  const resolved = await update(tools, agent, clarify, {kind: 'resolve', pendingId, eventId: 'beta'});
  assert.deepEqual(resolved.pending, []);
  assert.deepEqual(resolved.events[0], asked.events[0]);
  assert.deepEqual(resolved.events[1]?.attributes, {when: '周四', place: '蓝桥'});
  assert.ok(resolved.events[1]?.sourceSeqs.includes(phrase.seq));
  assert.ok(resolved.events[1]?.sourceSeqs.includes(clarify.seq));
  assert.deepEqual(await summary(ctx, agent), resolved);
  const view = await eventView(ctx, agent);
  assert.deepEqual(view.pending, []);
  assert.equal(view.factView.facts.find(fact => fact.eventId === 'beta' && fact.key === 'place')?.value, '蓝桥');

  const cancel = say(session, '虚构：取消甲灯的安排。');
  const retired = await update(tools, agent, cancel, {kind: 'cancel', eventId: 'alpha', expectedRevision: 3});
  const alpha = retired.events.find(event => event.eventId === 'alpha')!;
  assert.equal(alpha.status, 'cancelled');
  assert.ok(!Object.hasOwn(alpha, 'attributes'));
  assert.ok(alpha.sourceSeqs.includes(cancel.seq));
  assert.doesNotMatch(renderContextSnapshot(await assembly(ctx, agent)), /红廊|周三/);
  assert.deepEqual((await eventView(ctx, agent)).factView.facts.filter(fact => fact.eventId === 'alpha')
    .map(fact => [fact.kind, fact.value]), [['status', 'cancelled']]);
  const revive = say(session, '虚构：甲灯又改到周一。');
  await assert.rejects(update(tools, agent, revive,
    {kind: 'set', eventId: 'alpha', expectedRevision: alpha.revision, changes: {when: '周一'}}), /cancelled|取消/i);
  assert.deepEqual(await summary(ctx, agent), retired);
});

test('prompt facts retain all active and pending items and only the five most recent cancellations', async t => {
  const {ctx, tools} = await host(t);
  const agent = agentFor(ctx.sessions.create(SessionId('fictional-bounded-facts')));
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'];
  const revisions = new Map<string, number>();
  for (const id of ids) {
    const created = await create(tools, agent, id, '灯会' + id, '周二', '蓝桥');
    revisions.set(id, created.events.find(event => event.eventId === id)!.revision);
  }

  const cancelOrder = ['d', 'b', 'g', 'a', 'f', 'c', 'e'];
  for (const id of cancelOrder) {
    await update(tools, agent, say(agent.session, '虚构：取消灯会' + id + '。'),
      {kind: 'cancel', eventId: id, expectedRevision: revisions.get(id)});
  }
  const candidates = ['h', 'i'].map(eventId => ({eventId, expectedRevision: revisions.get(eventId)}));
  const full = await update(tools, agent, say(agent.session, '虚构：其中一场改到周五。'), {
    kind: 'ambiguous', candidates, intent: {kind: 'set', changes: {when: '周五'}}, question: '是哪场灯会？',
  });
  assert.equal(full.events.length, 9);
  assert.equal(full.pending.length, 1);
  assert.deepEqual(full.pending[0]?.candidates, candidates);

  const injected = await summary(ctx, agent);
  assert.ok(injected);
  assert.deepEqual(injected.events.filter(e => e.status === 'active'), full.events.filter(e => e.status === 'active'));
  assert.deepEqual(injected.events.filter(e => e.status === 'active').map(e => e.eventId), ['h', 'i']);
  assert.deepEqual(injected.events.filter(e => e.status === 'cancelled').map(e => e.eventId), cancelOrder.slice(-5));
  assert.deepEqual(injected.pending, full.pending);

  const view = await eventView(ctx, agent);
  assert.deepEqual(view.factView.facts.filter(f => f.kind === 'status' && f.value === 'cancelled')
    .map(f => f.eventId), cancelOrder);
  assert.deepEqual(view.pending.map(p => p.id), full.pending.map(p => p.pendingId));
  const retired = full.events.find(e => e.eventId === 'd')!;
  await assert.rejects(update(tools, agent, say(agent.session, '虚构：灯会d又改到周日。'),
    {kind: 'set', eventId: 'd', expectedRevision: retired.revision, changes: {when: '周日'}}), /cancelled|取消/i);
  assert.deepEqual(await eventView(ctx, agent), view);
});

test('update requires a unique current user quotation and rejects legacy coordinates and future evidence', async t => {
  const {ctx, tools} = await host(t);
  const agent = agentFor(ctx.sessions.create(SessionId('fictional-plugin-quotes')));
  const session = agent.session;
  const noEvent = {kind: 'no_event'};
  await assert.rejects(tools.call(UPDATE, {decision: noEvent, evidence: [{seq: 0, quote: '铜铃'}]}, agent), /user original|用户原话/i);
  const past = say(session, '虚构：纸灯🪁放在旧柜。');
  const latest = say(session, '虚构：铜铃与铜铃分开摆放。');
  const call = (evidence: object[], sourceSeq?: number) =>
    tools.call<FactSummary>(UPDATE, {decision: noEvent, evidence, ...(sourceSeq === undefined ? {} : {sourceSeq})}, agent);
  await assert.rejects(call([{quote: '铜铃'}]), /unique exact quote|唯一/i);
  await assert.rejects(call([{seq: latest.seq, quote: '木筝'}]), /unique exact quote|引文/i);
  await assert.rejects(call([{quote: '分开摆放', start: 0, end: 4}]), /field|字段/i);
  await assert.rejects(call([{seq: past.seq, quote: '纸灯🪁'}, {seq: latest.seq, quote: '分开摆放'}], past.seq), /supplied|future|未来/i);

  const assistant = session.append('assistant/message', {
    turn: 1, step: 1, message: {id: 'fictional-no-model' as never, role: 'assistant',
      source: {kind: 'model', provider: 'fictional', model: 'not-called'}, content: [{type: 'text', text: '好的。'}]},
  }, {surfaceOp: 'append'});
  await assert.rejects(call([{seq: assistant.seq, quote: '好的。'}], assistant.seq), /user original|用户原话/i);
  assert.equal((await eventView(ctx, agent)).factView.ledgerRevision, 0);
  assert.deepEqual(await call([{seq: latest.seq, blockIndex: 0, quote: '分开摆放'}]), {events: [], pending: []});
  assert.equal((await eventView(ctx, agent)).factView.ledgerRevision, 1);
  assert.ok(!(await assembly(ctx, agent)).contexts.some(entry => entry.name === FACTS));
});

test('model tools recover compact human dialogue after surface replacement and slash views keep raw events', async t => {
  const {ctx, tools} = await host(t);
  const agent = agentFor(ctx.sessions.create(SessionId('fictional-plugin-compression')));
  const session = agent.session;
  const firstText = '虚构：蓝漆风筝留在南台。 \n';
  const secondText = '虚构：旧记录已登记。';
  const first = say(session, firstText);
  const second = say(session, secondText);
  const replacement = session.append('user/message', {
    ...second.data, id: 'fictional-replacement' as never,
    source: {kind: 'plugin', plugin: 'fixture-compaction', form: 'recall'},
    content: [{type: 'text', text: '虚构压缩摘要：完成登记。'}],
  }, {surfaceOp: {op: 'replace', start: first.seq, end: second.seq}, sourceEventSeqs: [first.seq, second.seq]});
  assert.equal(session.deriveMessages().length, 1);

  const noise = 'FixtureSnapshotOnly';
  const snapshot = session.append('user/message', {
    ...second.data, id: 'fictional-snapshot' as never,
    source: {kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt', form: 'snapshot',
      sections: [{name: FACTS, text: noise}]},
    content: [{type: 'text', text: noise}],
  }, {surfaceOp: 'append'});
  const toolBlock = {type: 'tool-call' as const, id: 'fictional-tool-call' as ToolCallId, name: SEARCH,
    arguments: '{"query":"FixtureHiddenToolArguments"}'};
  const shell = session.append('assistant/message', {
    turn: 1, step: 1, message: {id: 'fictional-shell' as never, role: 'assistant',
      source: {kind: 'model', provider: 'fictional', model: 'not-called'}, content: [toolBlock]},
  }, {surfaceOp: 'append'});
  const assistantText = '  🧭助手确认。 \n';
  const assistant = session.append('assistant/message', {
    turn: 1, step: 2, message: {...shell.data.message, id: 'fictional-assistant-text' as never,
      content: [{...toolBlock, id: 'fictional-mixed-tool-call' as ToolCallId}, {type: 'text', text: ''},
        {type: 'text', text: assistantText}]},
  }, {surfaceOp: 'append'});

  const native = session.events;
  const found = await tools.call<SearchPage>(SEARCH, {query: '蓝漆风筝'}, agent);
  assert.deepEqual(found.candidates.map(candidate => candidate.seq), [first.seq]);
  assert.ok(found.candidates[0]!.score > 0);
  assert.ok(found.candidates[0]!.matchedFeatures.length > 0);
  assert.deepEqual(found.evidence, [
    {seq: first.seq, blockIndex: 0, text: firstText},
    {seq: second.seq, blockIndex: 0, text: secondText},
  ]);
  assert.equal(found.hasMoreCandidates, false);
  assert.equal(found.nextOffset, null);
  assert.deepEqual(await tools.call<SearchPage>(SEARCH, {query: noise}, agent),
    {candidates: [], evidence: [], hasMoreCandidates: false, nextOffset: null});
  const assistantMatch = await tools.call<SearchPage>(SEARCH, {query: '助手确认'}, agent);
  assert.deepEqual(assistantMatch.candidates.map(candidate => candidate.seq), [assistant.seq]);
  assert.deepEqual(assistantMatch.evidence.filter(block => block.seq === assistant.seq),
    [{seq: assistant.seq, blockIndex: 2, text: assistantText}]);
  assert.ok(assistantMatch.evidence.every(block => ![replacement.seq, snapshot.seq, shell.seq].includes(block.seq)));

  const firstRead = {seq: first.seq, role: 'user', blocks: [{blockIndex: 0, text: firstText}]};
  const secondRead = {seq: second.seq, role: 'user', blocks: [{blockIndex: 0, text: secondText}]};
  const assistantRead = {seq: assistant.seq, role: 'assistant', blocks: [{blockIndex: 2, text: assistantText}]};
  const picked = await tools.call<ReadPage>(READ, {seqs: [second.seq, first.seq, assistant.seq]}, agent);
  assert.deepEqual(picked, {events: [secondRead, firstRead, assistantRead], hasMoreOriginals: false, nextOffset: null});
  const page = await tools.call<ReadPage>(READ, {limit: 1}, agent);
  assert.deepEqual(page, {events: [firstRead], hasMoreOriginals: true, nextOffset: 1});
  assert.deepEqual(await tools.call<ReadPage>(READ, {offset: page.nextOffset, limit: 2}, agent),
    {events: [secondRead, assistantRead], hasMoreOriginals: false, nextOffset: null});
  for (const excludedSeq of [replacement.seq, snapshot.seq, shell.seq, session.seq + 10]) {
    await assert.rejects(tools.call(READ, {seqs: [excludedSeq]}, agent), new RegExp('seq=' + excludedSeq));
    await assert.rejects(tools.call(READ, {aroundSeq: excludedSeq}, agent), new RegExp('seq=' + excludedSeq));
  }
  assert.deepEqual((await tools.call<ReadPage>(READ, {aroundSeq: assistant.seq, window: 1}, agent)).events, [secondRead, assistantRead]);
  assert.deepEqual((await tools.call<ReadPage>(READ, {fromEnd: true}, agent)).events, [firstRead, secondRead, assistantRead]);
  await assert.rejects(tools.call(READ, {seqs: [first.seq], offset: 0}, agent));
  await assert.rejects(tools.call(READ, {limit: 21}, agent));
  assert.deepEqual(session.events, native);

  assert.deepEqual((await slash<{event: SessionEvent}>(ctx, agent, '/context-history ' + shell.seq)).event, shell);
  const legacySearch = await slash<{candidates: {seq: number}[]; evidence: SessionEvent[]}>(ctx, agent, '/context-search ' + noise);
  assert.deepEqual(legacySearch.candidates.map(candidate => candidate.seq), [snapshot.seq]);
  assert.ok(legacySearch.evidence.some(event => event.seq === snapshot.seq));
  const review = await slash<{events: SessionEvent[]; nextCommand: string}>(ctx, agent,
    '/context-review --at ' + assistant.seq + ' --offset 0');
  assert.deepEqual(review.events, [first, second, replacement, snapshot, shell]);
  assert.deepEqual((await slash<{events: SessionEvent[]}>(ctx, agent, review.nextCommand)).events, [assistant]);
});

test('55 fictional turns support multi-query ranking, role filtering, and chronological pages from the end', async t => {
  const {ctx, tools} = await host(t);
  const agent = agentFor(ctx.sessions.create(SessionId('fictional-long-retrieval')));
  const users: number[] = [], replies: number[] = [];
  for (let i = 0; i < 55; i++) {
    const marker = i === 1 ? 'azurite coral' : i % 6 === 0 ? 'coral' : 'slate';
    users.push(say(agent.session, '虚构材料 ' + i + ' ' + marker).seq);
    const reply = agent.session.append('assistant/message', {turn: i + 1, step: 1, message: {
      role: 'assistant', id: ('fictional-reply-' + i) as never,
      source: {kind: 'model', provider: 'fixture', model: 'offline'},
      content: [{type: 'text', text: '虚构回执 coral ' + i}],
    }}, {surfaceOp: 'append'});
    replies.push(reply.seq);
  }
  const args = {queries: ['azurite', 'coral'], role: 'user'};
  const ranked = await tools.call<SearchPage>(SEARCH, args, agent);
  assert.equal(ranked.candidates[0]?.seq, users[1]);
  assert.deepEqual(await tools.call(SEARCH, {...args, queries: ['coral', 'coral']}, agent),
    await tools.call(SEARCH, {query: 'coral', role: 'user'}, agent));
  const newest = await tools.call<SearchPage>(SEARCH, {...args, order: 'recent'}, agent);
  assert.deepEqual(newest.candidates.map(c => c.seq), [54, 48, 42, 36, 30].map(i => users[i]));
  assert.ok(newest.evidence.every(e => users.includes(e.seq)));
  const earlier = await tools.call<SearchPage>(SEARCH, {...args, order: 'recent', offset: newest.nextOffset}, agent);
  assert.deepEqual(earlier.candidates.map(c => c.seq), [24, 18, 12, 6, 1].map(i => users[i]));
  const assistants = await tools.call<SearchPage>(SEARCH, {query: 'coral', role: 'assistant', order: 'recent'}, agent);
  assert.deepEqual(assistants.candidates.map(c => c.seq), replies.slice(-5).reverse());

  const dialogue = users.flatMap((u, i) => [u, replies[i]!]);
  const latest = await tools.call<ReadPage>(READ, {fromEnd: true}, agent);
  assert.deepEqual(latest.events.map(e => e.seq), dialogue.slice(-5));
  assert.equal(latest.nextOffset, 5);
  const previous = await tools.call<ReadPage>(READ, {fromEnd: true, offset: latest.nextOffset, limit: 20}, agent);
  assert.deepEqual(previous.events.map(e => e.seq), dialogue.slice(-25, -5));
  assert.equal(previous.nextOffset, 25);
  const tail = await tools.call<ReadPage>(READ, {fromEnd: true, offset: 108, limit: 5}, agent);
  assert.deepEqual(tail.events.map(e => e.seq), dialogue.slice(0, 2));
  assert.equal(tail.nextOffset, null);
  const window = await tools.call<ReadPage>(READ, {aroundSeq: dialogue[55]}, agent);
  assert.deepEqual(window.events.map(e => e.seq), dialogue.slice(53, 58));
  for (const invalid of [{}, {queries: []}, {queries: [' ']}, {queries: Array(7).fill('x')},
    {queries: ['a'.repeat(2048), 'b']}, {query: 'x', role: 'plugin'}, {query: 'x', order: 'typo'}]) {
    await assert.rejects(tools.call(SEARCH, invalid, agent));
  }
  for (const invalid of [{window: 2}, {aroundSeq: users[1], window: 0}, {aroundSeq: users[1], window: 6},
    {aroundSeq: users[1], fromEnd: false}, {aroundSeq: users[1], offset: 0}, {aroundSeq: users[1], limit: 2},
    {seqs: [users[1]], aroundSeq: users[1]}, {seqs: [users[0]], fromEnd: true}, {fromEnd: 1}]) {
    await assert.rejects(tools.call(READ, invalid, agent));
  }
});

test('ledger and pending state stay session-local and release on session and plugin disposal', async t => {
  const {ctx, tools, fiber} = await host(t);
  const sessionA = ctx.sessions.prepare(SessionId('fictional-plugin-a'));
  const detachA = ctx.sessions.enter(sessionA);
  ctx.sessions.announce(sessionA);
  const agentA = agentFor(sessionA), agentB = agentFor(ctx.sessions.create(SessionId('fictional-plugin-b')));
  await create(tools, agentA, 'one', '虚构甲灯', '周二', '东柜');
  await create(tools, agentA, 'two', '虚构乙灯', '周四', '南台');
  await update(tools, agentA, say(sessionA, '虚构：选一盏灯取消。'), {
    kind: 'ambiguous', candidates: [{eventId: 'one', expectedRevision: 1}, {eventId: 'two', expectedRevision: 2}],
    intent: {kind: 'cancel'}, question: '取消哪一盏？',
  });
  await create(tools, agentB, 'one', '虚构丙灯', '周五', '西阁');
  const a = await summary(ctx, agentA), b = await summary(ctx, agentB);
  assert.equal(a?.events.length, 2);
  assert.equal(a?.pending.length, 1);
  assert.deepEqual(b?.events.map(event => event.label), ['虚构丙灯']);
  assert.deepEqual(b?.pending, []);
  assert.deepEqual((await eventView(ctx, agentB)).pending, []);

  detachA();
  assert.equal(await summary(ctx, agentA), undefined);
  assert.deepEqual(await summary(ctx, agentB), b);
  await fiber.dispose();
  await settle();
  assert.deepEqual(tools.names(), []);
  for (const name of commands) assert.equal(ctx.commands.find(agentB, name), undefined, name);
  const unloaded = await assembly(ctx, agentB);
  assert.deepEqual(unloaded.tools, []);
  assert.ok(!unloaded.sections.some(entry => entry.name === GUIDANCE));
  assert.ok(!unloaded.contexts.some(entry => entry.name === FACTS));

  const reloaded = ctx.plugin(plugin);
  await reloaded.inertia;
  await settle();
  assert.equal(reloaded.state, 2);
  assert.deepEqual(tools.names(), [READ, SEARCH, UPDATE].sort());
  assert.deepEqual((await eventView(ctx, agentB)).factView.facts, []);
  assert.equal(await summary(ctx, agentB), undefined);
});

type ToolCallId = SessionEvent<'tool/call'>['data']['callId'];
type ToolResultData = SessionEvent<'tool/result'>['data'];
type ToolResultMeta = NonNullable<ToolResultData['meta']>;

function beginLoggedUpdate(session: Session, turn: number, userText: string) {
  session.append('turn/start', {turn});
  const event = say(session, userText);
  session.append('step/start', {turn, step: 1});
  return event;
}

function appendUpdateCall(session: Session, turn: number, args: unknown, name = UPDATE) {
  const callId = ('fictional-memory-call-' + session.seq) as ToolCallId;
  return session.append('tool/call', {callId, turn, step: 1, name, arguments: JSON.stringify(args)});
}

function appendUpdateResult(session: Session, call: SessionEvent<'tool/call'>,
    content: {type: 'text'; text: string}[], meta: ToolResultMeta | undefined, error?: ToolResultData['error']) {
  const {callId, turn, step} = call.data;
  const message = createToolResultMessage({callId, content, isError: error !== undefined});
  session.append('tool/result', {turn, step, message, ...(meta !== undefined && {meta}), ...(error && {error})},
    {surfaceOp: 'append', sourceEventSeqs: [call.seq]});
}

function finishLoggedTurn(session: Session, turn: number) {
  session.append('step/end', {turn, step: 1});
  session.append('turn/end', {turn, reason: {kind: 'completed'}});
}

async function loggedUpdates(tools: FixtureTools, agent: TestAgent, turn: number, userText: string, ...decisions: object[]) {
  const session = agent.session;
  const event = beginLoggedUpdate(session, turn, userText);
  for (const decision of decisions) {
    const args = updateArgs(event, decision);
    const call = appendUpdateCall(session, turn, args);
    const result = await tools.dispatch(UPDATE, args, agent);
    assert.deepEqual(Object.keys(result.value as object).sort(), ['events', 'pending']);
    assert.ok(result.meta && typeof result.meta === 'object' && !Array.isArray(result.meta));
    const meta = result.meta as Record<string, ToolResultMeta>;
    assert.equal(meta.kind, 'context-memory/entry-v1');
    assert.equal(meta.sourceSeq, event.seq);
    assert.deepEqual((meta.proposal as {decision: object}).decision, decision);
    appendUpdateResult(session, call, result.content, meta);
  }
  finishLoggedTurn(session, turn);
}

test('omitted evidence seq binds to the update source and concrete spans survive rehydration', async t => {
  const {ctx, tools} = await host(t);
  const session = ctx.sessions.create(SessionId('fictional-memory-default-evidence'));
  const agent = agentFor(session);
  const oldText = '虚构旧消息：🧭甲灯在红廊。';
  const newText = '虚构新消息：🧭甲灯改到蓝桥。';
  const oldQuote = '甲灯在红廊';
  const newQuote = '甲灯改到蓝桥';
  const older = say(session, oldText);
  const current = beginLoggedUpdate(session, 1, newText);
  session.append('user/message', {
    ...current.data, id: 'fictional-later-plugin-message' as never,
    source: {kind: 'plugin', plugin: 'fixture-memory-context'},
    content: [{type: 'text', text: '虚构：插件通知。'}],
  }, {surfaceOp: 'append'});

  const span = (seq: number, text: string, quote: string) => {
    const start = text.indexOf(quote);
    return {sessionId: session.id, seq, blockIndex: 0, start, end: start + quote.length, quote};
  };
  const oldDecision = {kind: 'no_event'};
  const oldArgs = {sourceSeq: older.seq, decision: oldDecision, evidence: [{quote: oldQuote}]};
  const oldCall = appendUpdateCall(session, 1, oldArgs);
  const oldResult = await tools.dispatch(UPDATE, oldArgs, agent);
  assert.deepEqual(oldResult.meta, {kind: 'context-memory/entry-v1', sourceSeq: older.seq,
    proposal: {decision: oldDecision, evidence: [span(older.seq, oldText, oldQuote)]}});
  appendUpdateResult(session, oldCall, oldResult.content, oldResult.meta as ToolResultMeta);

  const decision = {kind: 'create', eventId: 'alpha', label: '甲灯', attributes: {place: '蓝桥'}};
  const args = {decision, evidence: [{quote: newQuote}, {seq: older.seq, quote: oldQuote}]};
  const call = appendUpdateCall(session, 1, args);
  const result = await tools.dispatch(UPDATE, args, agent);
  const evidence = [span(current.seq, newText, newQuote), span(older.seq, oldText, oldQuote)];
  assert.deepEqual(result.meta, {kind: 'context-memory/entry-v1', sourceSeq: current.seq, proposal: {decision, evidence}});
  appendUpdateResult(session, call, result.content, result.meta as ToolResultMeta);
  finishLoggedTurn(session, 1);
  assert.deepEqual((await eventView(ctx, agent)).factView.facts.find(fact => fact.key === 'place')?.evidence, evidence);

  const reopened = agentFor(Session.create(session.id, JSON.parse(JSON.stringify(session.events)) as SessionEvent[]));
  const restored = await eventView(ctx, reopened);
  assert.equal(restored.factView.ledgerRevision, 2);
  assert.deepEqual(restored.factView.facts.find(fact => fact.key === 'place')?.evidence, evidence);
});

test('multiple distinct updates share a user source, with idempotent repeats and no earlier writes', async t => {
  const {ctx, tools} = await host(t);
  const agent = agentFor(ctx.sessions.create(SessionId('fictional-memory-batch')));
  await create(tools, agent, 'alpha', '甲灯', '周二', '红廊');
  await create(tools, agent, 'beta', '乙灯', '周四', '白台');
  const event = say(agent.session, '虚构：甲灯改到周三，乙灯取消。');
  const set = {kind: 'set', eventId: 'alpha', expectedRevision: 1, changes: {when: '周三'}};
  const cancel = {kind: 'cancel', eventId: 'beta', expectedRevision: 2};
  assert.equal((await update(tools, agent, event, set)).events[0]?.attributes?.when, '周三');
  const completed = await update(tools, agent, event, cancel);
  assert.deepEqual(completed.events.map(item => [item.eventId, item.revision, item.status, item.attributes?.when]), [
    ['alpha', 3, 'active', '周三'], ['beta', 4, 'cancelled', undefined],
  ]);
  assert.deepEqual(await update(tools, agent, event, set), completed);
  assert.deepEqual(await update(tools, agent, event, cancel), completed);
  assert.equal((await eventView(ctx, agent)).factView.ledgerRevision, 4);

  const old = agent.session.events[0] as ReturnType<typeof say>;
  await assert.rejects(tools.call(UPDATE, {...updateArgs(old, {kind: 'no_event'}), sourceSeq: old.seq}, agent), /order|earlier/i);
  assert.deepEqual(await summary(ctx, agent), completed);
});

test('native result metadata restores the full ledger and a fork remaps provenance to the prefix session', async t => {
  const {ctx, tools, fiber} = await host(t);
  const agent = agentFor(ctx.sessions.create(SessionId('fictional-memory-origin')));
  await loggedUpdates(tools, agent, 1, '虚构：甲灯周二在红廊。', {
    kind: 'create', eventId: 'alpha', label: '甲灯', attributes: {when: '周二', place: '红廊'},
  });
  await loggedUpdates(tools, agent, 2, '虚构：乙灯周四在白台。', {
    kind: 'create', eventId: 'beta', label: '乙灯', attributes: {when: '周四', place: '白台'},
  });
  await loggedUpdates(tools, agent, 3, '虚构：有一盏灯换到蓝桥。', {
    kind: 'ambiguous', candidates: [{eventId: 'alpha', expectedRevision: 1}, {eventId: 'beta', expectedRevision: 2}],
    intent: {kind: 'set', changes: {place: '蓝桥'}}, question: '是哪一盏灯？',
  });
  const forkLength = agent.session.events.length;
  const before = await summary(ctx, agent);
  assert.ok(before);
  assert.equal(before.pending.length, 1);
  await loggedUpdates(tools, agent, 4, '虚构：说的是乙灯。', {
    kind: 'resolve', pendingId: before.pending[0]!.pendingId, eventId: 'beta',
  });
  await loggedUpdates(tools, agent, 5, '虚构：甲灯取消，乙灯改到周日。',
    {kind: 'cancel', eventId: 'alpha', expectedRevision: 1},
    {kind: 'set', eventId: 'beta', expectedRevision: 4, changes: {when: '周日'}},
  );
  const finalView = await eventView(ctx, agent);
  const finalSummary = await summary(ctx, agent);
  assert.ok(finalSummary);
  assert.deepEqual(finalSummary.events.map(e => [e.eventId, e.status, e.attributes?.place]).sort(), [
    ['alpha', 'cancelled', undefined], ['beta', 'active', '蓝桥'],
  ]);
  assert.equal(finalSummary.events.find(item => item.eventId === 'beta')?.attributes?.when, '周日');
  assert.deepEqual(finalSummary.pending, []);

  const seed = JSON.parse(JSON.stringify(agent.session.events)) as SessionEvent[];
  await fiber.dispose();
  const restored = Session.create(agent.session.id, seed);
  const fork = Session.create(SessionId('fictional-memory-fork'), seed.slice(0, forkLength));
  assert.deepEqual(restored.events.slice(0, seed.length), seed);
  assert.equal(fork.deriveMessages().filter(message => message.source.kind === 'tool').length, 3);
  assert.equal(restored.deriveMessages().filter(message => message.source.kind === 'tool').length, 6);
  assert.equal(restored.events.length, seed.length + 1);
  assert.equal(fork.events.length, forkLength + 1);

  const next = await host(t);
  const restoredAgent = agentFor(restored);
  const forkAgent = agentFor(fork);
  assert.deepEqual(await eventView(next.ctx, restoredAgent), finalView);
  assert.deepEqual(await summary(next.ctx, restoredAgent), finalSummary);
  assert.deepEqual(await summary(next.ctx, forkAgent), before);
  const forkView = await eventView(next.ctx, forkAgent);
  assert.equal(forkView.factView.ledgerRevision, 3);
  assert.deepEqual(forkView.pending[0]?.candidates, before.pending[0]?.candidates);
  assert.equal(forkView.factView.facts.find(fact => fact.eventId === 'alpha' && fact.key === 'place')?.value, '红廊');
  for (const record of [...forkView.factView.facts, ...forkView.pending]) {
    assert.ok(record.evidence.every(span => span.sessionId === fork.id));
  }
});

test('invalid recovery metadata fails closed, while errored tool results are excluded', async t => {
  const {ctx} = await host(t);
  const recovery = (name: string, buildMeta: (session: Session, sourceSeq: number) => ToolResultMeta,
    {error, toolName = UPDATE}: {error?: ToolResultData['error']; toolName?: string} = {}) => {
    const session = Session.create(SessionId('fictional-memory-' + name));
    const source = beginLoggedUpdate(session, 1, '虚构：甲灯留在甲灯活动室。');
    const call = appendUpdateCall(session, 1, {sourceSeq: source.seq}, toolName);
    appendUpdateResult(session, call, [{type: 'text', text: '{}'}], buildMeta(session, source.seq), error);
    finishLoggedTurn(session, 1);
    return agentFor(Session.create(session.id, session.events));
  };
  const malformed = () => ({kind: 'context-memory/entry-v1', sourceSeq: 'wrong'});
  const evidenceMeta = (quote: string, start: number) => (session: Session, sourceSeq: number) => ({
    kind: 'context-memory/entry-v1', sourceSeq, proposal: {decision: {kind: 'no_event'}, evidence: [
      {sessionId: session.id, seq: sourceSeq, blockIndex: 0, start, end: start + quote.length, quote},
    ]},
  });
  const invalidEntry = /invalid context-memory entry at tool\/result seq/;
  await assert.rejects(assembly(ctx, recovery('malformed', malformed)), invalidEntry);
  await assert.rejects(assembly(ctx, recovery('repeated-quote', evidenceMeta('甲灯', 3))), invalidEntry);
  await assert.rejects(assembly(ctx, recovery('wrong-offset', evidenceMeta('活动室', 0))), invalidEntry);
  await assert.rejects(assembly(ctx, recovery('wrong-producer', evidenceMeta('活动室', 9), {toolName: SEARCH})), invalidEntry);
  const ignored = recovery('failed', malformed, {error: {name: 'ToolError', code: 'FICTIONAL_INVALID_UPDATE'}});
  assert.deepEqual((await eventView(ctx, ignored)).factView.facts, []);
  assert.equal(await summary(ctx, ignored), undefined);
});

test('an errored native result discards the provisional in-memory write', async t => {
  const {ctx, tools} = await host(t);
  const session = ctx.sessions.create(SessionId('fictional-memory-failed-commit'));
  const agent = agentFor(session);
  await loggedUpdates(tools, agent, 1, '虚构：甲灯周二在红廊。', {
    kind: 'create', eventId: 'alpha', label: '甲灯', attributes: {when: '周二', place: '红廊'},
  });
  const durableView = await eventView(ctx, agent);
  const durableSummary = await summary(ctx, agent);
  const event = beginLoggedUpdate(session, 2, '虚构：甲灯改到周三。');
  const args = updateArgs(event, {kind: 'set', eventId: 'alpha', expectedRevision: 1, changes: {when: '周三'}});
  const call = appendUpdateCall(session, 2, args);
  const executed = await tools.call<FactSummary>(UPDATE, args, agent);
  assert.equal(executed.events[0]?.attributes?.when, '周三');
  appendUpdateResult(session, call, [{type: 'text', text: '虚构：结果未接受。'}], undefined,
    {name: 'ToolError', code: 'FICTIONAL_POST_EXECUTE_BLOCK'});
  finishLoggedTurn(session, 2);
  assert.deepEqual(await eventView(ctx, agent), durableView);
  assert.deepEqual(await summary(ctx, agent), durableSummary);
});
