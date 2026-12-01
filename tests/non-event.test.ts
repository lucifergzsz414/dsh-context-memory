import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Session, SessionId } from '@deepseek-ai/dsh-session';
import { EventLedger, processEventMessage, parseEventResponse } from '../src/memory.ts';
import type { EventProposal, SemanticPorts } from '../src/memory-contracts.ts';

function fixture() {
  const session = Session.create(SessionId('fictional-non-event'));
  const ledger = new EventLedger(session);
  const say = (text: string) => {
    const seq = session.seq;
    session.append('user/message', {id: `m-${seq}` as never, role: 'user', source: {kind: 'user'},
      content: [{type: 'text', text}]}, {surfaceOp: 'append'});
    return {sessionId: session.id, seq, blockIndex: 0, start: 0, end: text.length, quote: text};
  };
  const run = (seq: number, proposal: unknown) => processEventMessage(ledger, seq, {
    retrieval: {async retrieve(r) { return {snapshot: r.snapshot, targets: r.availableEvents.map(e => ({eventId: e.eventId, expectedRevision: e.revision})), hasMore: false}; }},
    interpretation: {async interpret() { return proposal; }},
  });
  return {session, ledger, say, run};
}

test('no_event records source provenance without inventing an event or becoming answer-ready', async () => {
  const {session, ledger, say, run} = fixture();
  const span = say('虚构：今天的云像软面包。');
  const result = await run(span.seq, {decision: {kind: 'no_event'}, evidence: [span]});
  assert.equal(result.kind, 'no_event');
  assert.deepEqual(ledger.currentEvents(), []);
  assert.equal(ledger.history()[0]!.effect, null);
  assert.equal(session.seq, 1);
  const ports: SemanticPorts = {retrieval: {async retrieve() { throw Error('replay called adapter'); }}, interpretation: {async interpret() { throw Error('replay called adapter'); }}};
  assert.equal((await processEventMessage(ledger, span.seq, ports)).kind, 'already_processed');
});

test('insufficient evidence never attaches an update, later evidence can support a new proposal', async () => {
  const {ledger, say, run} = fixture();
  const first = say('虚构：小舟的陶杯放在柜子里。');
  await run(first.seq, {decision: {kind: 'create', eventId: 'cup', label: '小舟的陶杯', attributes: {place: '柜子'}}, evidence: [first]});
  const vague = say('把之前那个换个地方。');
  const result = await run(vague.seq, {decision: {kind: 'insufficient_evidence', reason: '对象及新位置都未确定', question: '你指什么物品，要放在哪里？'}, evidence: [vague]});
  assert.equal(result.kind, 'insufficient_evidence');
  assert.equal(ledger.currentEvents()[0]!.attributes.place, '柜子');
  assert.deepEqual(ledger.pending(), [], 'not a fabricated two-candidate ambiguity');
  const clarification = say('刚才指小舟的陶杯，改放蓝色架子。');
  await run(clarification.seq, {decision: {kind: 'set', eventId: 'cup', expectedRevision: 1, changes: {place: '蓝色架子'}}, evidence: [vague, clarification]});
  assert.equal(ledger.currentEvents()[0]!.attributes.place, '蓝色架子');
  assert.equal(ledger.history()[1]!.proposal.decision.kind, 'insufficient_evidence');
  assert.equal(ledger.history()[1]!.effect, null);
});

test('new decisions enforce closed schemas and exact nonempty current source evidence', async () => {
  const {ledger, say, run} = fixture();
  const span = say('虚构：先等等。');
  for (const decision of [
    {kind: 'no_event', eventId: 'invented'},
    {kind: 'insufficient_evidence', reason: '', question: '缺什么？'},
    {kind: 'insufficient_evidence', reason: '没有对象'},
    {kind: 'insufficient_evidence', reason: '未知', question: '哪个？', changes: {place: '猜的'}},
  ]) assert.throws(() => parseEventResponse({decision, evidence: [span]}));
  assert.throws(() => parseEventResponse({decision: {kind: 'no_event'}, evidence: []}));
  await assert.rejects(run(span.seq, {decision: {kind: 'no_event'}, evidence: [{...span, quote: '错'.repeat(span.quote.length)}]}), /exact original/);
  assert.equal(ledger.revision, 0);
  const proposal = parseEventResponse(JSON.stringify({decision: {kind: 'insufficient_evidence', reason: '不足', question: '可以补充吗？'}, evidence: [span]}));
  assert.equal(proposal.decision.kind, 'insufficient_evidence');
  assert.equal(ledger.apply(span.seq, proposal as EventProposal).effect, null);
});
