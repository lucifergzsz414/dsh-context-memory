import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import Commands from '@deepseek-ai/dsh-commands';
import Sessions, { Session, SessionId } from '@deepseek-ai/dsh-session';
// Self-reference resolves the package export (dist), never the TypeScript source.
import * as plugin from '@lucifergzsz/dsh-context-memory';
import manifest from '@lucifergzsz/dsh-context-memory/package.json' with { type: 'json' };
import { AdapterResponseError, EventLedger, parseCandidateResponse, parseEventResponse, processEventMessage } from '@lucifergzsz/dsh-context-memory/events';

test('host peers keep their compatibility ranges without npm installing them into the profile', () => {
  for (const name of ['@deepseek-ai/cordis', '@deepseek-ai/dsh-session', '@deepseek-ai/dsh-commands']) {
    assert.ok(manifest.peerDependencies[name], name);
    assert.equal(manifest.peerDependenciesMeta?.[name]?.optional, true, name);
  }
});

test('built package mounts and returns an exact fictional source through the command runtime', async (t) => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const sessions = ctx.plugin(Sessions);
  const commands = ctx.plugin(Commands);
  await Promise.all([sessions.inertia, commands.inertia]);
  const fiber = ctx.plugin(plugin);
  await fiber.inertia;
  assert.equal(fiber.state, 2);
  const session = ctx.sessions.create(SessionId('fictional-built-smoke'));
  const source = session.append('user/message', {
    id: 'fictional-built-message', role: 'user', source: { kind: 'user' },
    content: [
      { type: 'text', text: '虚构安装包测试：明天去北桥。\n' },
      { type: 'text', text: '  保留第二个内容块。 ' },
    ],
  }, { surfaceOp: 'append' });
  // Minimal command-path Agent stand-in, not a model-running Agent instance.
  const execution = await ctx.commands.execute(
    { session }, '/context-history 0', [], new AbortController().signal,
  );
  assert.equal(execution.result.kind, 'success');
  assert.deepEqual(JSON.parse(execution.result.text).event, source);
  assert.deepEqual(session.deriveMessages(), [source.data]);
  const search = await ctx.commands.execute(
    { session }, '/context-search 北桥', [], new AbortController().signal,
  );
  assert.equal(search.result.kind, 'success');
  const found = JSON.parse(search.result.text);
  assert.equal(found.candidates[0].seq, source.seq);
  assert.deepEqual(found.evidence, [source]);
  const review = await ctx.commands.execute(
    { session }, found.originalReview.startCommand, [], new AbortController().signal,
  );
  assert.equal(review.result.kind, 'success');
  const originalPage = JSON.parse(review.result.text);
  assert.deepEqual(originalPage.events, [source]);
  assert.deepEqual(session.deriveMessages(), [source.data]);
  await fiber.dispose();
  assert.equal(ctx.commands.find({ session }, 'context-history'), undefined);
  assert.equal(ctx.commands.find({ session }, 'context-search'), undefined);
  assert.equal(ctx.commands.find({ session }, 'context-review'), undefined);
});

test('built events subpath supports an explicit preset-only creation and cancellation workflow', async () => {
  const session = Session.create(SessionId('fictional-built-event-chain'));
  const ledger = new EventLedger(session);
  let proposal;
  const ports = {
    retrieval: {async retrieve(request) {
      return JSON.stringify({snapshot: request.snapshot, targets: request.availableEvents.map(e => ({eventId: e.eventId, expectedRevision: e.revision})), hasMore: false});
    }},
    interpretation: {async interpret() {return JSON.stringify(proposal);}},
  };
  function message(text) {
    const event = session.append('user/message', {id: `built-event-${session.seq}`, role: 'user', source: {kind: 'user'},
      content: [{type: 'text', text}]}, {surfaceOp: 'append'});
    return {sessionId: session.id, seq: event.seq, blockIndex: 0, start: 0, end: text.length, quote: text};
  }
  const start = message('虚构：扎染课周三。');
  proposal = {decision: {kind: 'create', eventId: 'dye', label: '扎染课', attributes: {when: '周三'}}, evidence: [start]};
  assert.equal((await processEventMessage(ledger, start.seq, ports)).kind, 'recorded');
  const cancel = message('扎染课取消。');
  proposal = {decision: {kind: 'cancel', eventId: 'dye', expectedRevision: 1}, evidence: [cancel]};
  const result = await processEventMessage(ledger, cancel.seq, ports);
  assert.equal(ledger.currentEvents()[0].status, 'cancelled');
  assert.equal(session.events.length, 2, 'derived workflow never appends native events');
});

test('built schema exports reject invalid raw responses with stage-specific errors', () => {
  assert.throws(() => parseCandidateResponse('{'), error => error instanceof AdapterResponseError && error.stage === 'retrieval');
  assert.throws(() => parseEventResponse({decision: {kind: 'invent'}, evidence: []}), error => error instanceof AdapterResponseError && error.stage === 'interpretation');
});

test('built effective facts expose source versions and explicit history without promoting cancelled arrangements', () => {
  const session = Session.create(SessionId('fictional-built-facts'));
  const ledger = new EventLedger(session);
  for (const [i, text] of ['虚构：月灯周三展出。', '月灯展出取消了。'].entries()) {
    const source = session.append('user/message', {id: `built-facts-${i}`, role: 'user', source: {kind: 'user'},
      content: [{type: 'text', text}]}, {surfaceOp: 'append'});
    ledger.apply(source.seq, {decision: i === 0
      ? {kind: 'create', eventId: 'lamp', label: '月灯', attributes: {when: '周三'}}
      : {kind: 'cancel', eventId: 'lamp', expectedRevision: 1},
      evidence: [{sessionId: session.id, seq: source.seq, blockIndex: 0, start: 0, end: text.length, quote: text}]});
  }
  assert.deepEqual(ledger.factView().facts.map(f => f.value), ['cancelled']);
  assert.equal(ledger.factView('history').facts.find(f => f.kind === 'attribute').validity.state, 'cancelled');
  assert.match(ledger.history()[0].sourceVersions[0].sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(ledger.effectiveEvents()[0].attributes, {});
});

test('built workflow preserves no_event and insufficient_evidence without mutating native history', async () => {
  const session = Session.create(SessionId('fictional-built-non-events'));
  const ledger = new EventLedger(session);
  for (const decision of [{kind: 'no_event'}, {kind: 'insufficient_evidence', reason: '缺少对象', question: '是哪件？'}]) {
    const text = '虚构构建检查：先等等。';
    const source = session.append('user/message', {id: `built-non-${session.seq}`, role: 'user', source: {kind: 'user'}, content: [{type: 'text', text}]}, {surfaceOp: 'append'});
    const evidence = [{sessionId: session.id, seq: source.seq, blockIndex: 0, start: 0, end: text.length, quote: text}];
    const result = await processEventMessage(ledger, source.seq, {
      retrieval: {async retrieve(request) { return {snapshot: request.snapshot, targets: [], hasMore: false}; }},
      interpretation: {async interpret() { return JSON.stringify({decision, evidence}); }},
    });
    assert.equal(result.kind, decision.kind);
    assert.equal(result.record.effect, null);
  }
  assert.deepEqual(ledger.currentEvents(), []);
  assert.equal(session.seq, 2);
});
