import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Session, SessionId } from '@deepseek-ai/dsh-session';
import { EventLedger, processEventMessage } from '../src/memory.ts';
import type { DialogueEvent } from '../src/originals.ts';
import type { EventDecision, SemanticPorts, SourceSpan } from '../src/memory-contracts.ts';

// Mutable fictional log stand-in lets us test source drift without touching a real session.
function fixture() {
  const events: DialogueEvent[] = [];
  const session = {id: 'fictional-source-versions', events} as unknown as Session;
  const ledger = new EventLedger(session);
  function say(text: string) {
    const seq = events.length;
    events.push({type: 'user/message', seq, time: seq + 100, data: {
      id: `fiction-${seq}`, role: 'user', source: {kind: 'user'}, content: [{type: 'text', text}],
    }} as DialogueEvent);
    const span: SourceSpan = {sessionId: session.id, seq, blockIndex: 0, start: 0, end: text.length, quote: text};
    return span;
  }
  const apply = (span: SourceSpan, decision: EventDecision) => ledger.apply(span.seq, {decision, evidence: [span]});
  const create = () => apply(say('虚构：蓝陶杯放东柜，留给阿遥。'), {kind: 'create', eventId: 'cup', label: '蓝陶杯', attributes: {place: '东柜', owner: '阿遥'}});
  return {events, session, ledger, say, apply, create};
}

test('source versions are locally derived, immutable and survive multi-step correction history', () => {
  const {ledger, say, apply, create} = fixture();
  create();
  apply(say('蓝陶杯挪到西柜，主人不变。'), {kind: 'set', eventId: 'cup', expectedRevision: 1, changes: {place: '西柜'}});
  apply(say('再更正，蓝陶杯在南架。'), {kind: 'set', eventId: 'cup', expectedRevision: 2, changes: {place: '南架'}});
  const view = ledger.factView();
  assert.equal(view.completeness.status, 'complete');
  assert.equal(view.completeness.scope, 'registered_sources');
  assert.equal(view.facts.find(f => f.key === 'place')!.value, '南架');
  assert.equal(view.facts.find(f => f.key === 'owner')!.recordRevision, 1, 'unchanged field keeps its own provenance');
  const history = ledger.factView('history');
  assert.deepEqual(history.facts.filter(f => f.key === 'place').map(f => [f.value, f.validity.state]),
    [['东柜', 'superseded'], ['西柜', 'superseded'], ['南架', 'current']]);
  const version = ledger.history()[0]!.sourceVersions[0]!;
  assert.match(version.sha256, /^[a-f0-9]{64}$/);
  assert.equal(version.sessionId, ledger.sessionId);
  assert.throws(() => { version.sha256 = 'changed'; }, TypeError);
});

test('cancellation retires arrangement attributes but preserves the current cancellation fact and full history', () => {
  const {ledger, say, apply, create} = fixture(); create();
  apply(say('蓝陶杯的赠送取消了。'), {kind: 'cancel', eventId: 'cup', expectedRevision: 1});
  assert.deepEqual(ledger.factView().facts.map(f => [f.kind, f.value]), [['status', 'cancelled']]);
  assert.deepEqual(ledger.effectiveEvents()[0]!.attributes, {}, 'retrieval cannot expose cancelled attributes as current facts');
  assert.equal(ledger.currentEvents()[0]!.attributes.place, '东柜', 'operational/history compatibility is explicit');
  assert.ok(ledger.factView('history').facts.filter(f => f.kind === 'attribute').every(f => f.validity.state === 'cancelled'));
  const before = JSON.stringify(ledger.history());
  const later = say('改为周五送。');
  assert.throws(() => apply(later, {kind: 'set', eventId: 'cup', expectedRevision: 2, changes: {when: '周五'}}), /cancelled/);
  assert.equal(JSON.stringify(ledger.history()), before, 'failed mutation is atomic');
});

test('source drift is visible, excludes current facts and blocks replay and new writes', async () => {
  const {events, ledger, say, apply, create} = fixture(); create();
  const original = events[0]!;
  events[0] = {...original, time: original.time + 1}; // Same quote, different source version.
  assert.equal(ledger.factView().completeness.status, 'partial');
  assert.equal(ledger.factView().facts.length, 0);
  assert.ok(ledger.factView('history').facts.every(f => f.validity.state === 'source_changed'));
  const later = say('位置保持不变。');
  assert.throws(() => apply(later, {kind: 'unchanged', eventId: 'cup', expectedRevision: 1}), /source version/);
  await assert.rejects(processEventMessage(ledger, 0, {retrieval: {async retrieve() {throw Error('must not run');}},
    interpretation: {async interpret() {throw Error('must not run');}}}), /source version/);
  assert.equal(ledger.revision, 1);
});

test('source changes across an adapter await return stale without committing a proposal', async () => {
  for (const phase of ['retrieval', 'interpretation']) {
    const {events, ledger, say} = fixture();
    const span = say('虚构：月灯周三展出。');
    const change = () => { events[0] = {...events[0]!, time: 999}; };
    const result = await processEventMessage(ledger, span.seq, {
      retrieval: {async retrieve(request) {
        if (phase === 'retrieval') change();
        return {snapshot: request.snapshot, targets: [], hasMore: false};
      }}, interpretation: {async interpret() {
        if (phase === 'interpretation') change();
        return {decision: {kind: 'create', eventId: 'lamp', label: '月灯', attributes: {when: '周三'}}, evidence: [span]};
      }},
    });
    assert.equal(result.kind, 'stale');
    assert.equal(ledger.revision, 0);
  }
});

test('a frozen event still has to be present at its original seq with the registered digest', () => {
  const {events, ledger, say, apply} = fixture();
  const span = say('虚构：雨伞在西柜。');
  const native = Session.create(SessionId('fictional-frozen-source'));
  const first = events[0]!;
  assert.equal(first.type, 'user/message');
  const original = native.append('user/message', first.data, {surfaceOp: 'append'});
  events[0] = original;
  const version = apply(span, {kind: 'no_event'}).sourceVersions[0]!;
  assert.deepEqual(Object.keys(version), ['sessionId', 'seq', 'sha256']);
  assert.equal(ledger.sourceMatches({...version, sha256: 'different'}), false);
  assert.equal(ledger.sourceMatches({...version, sessionId: 'other'}), false);
  events[0] = structuredClone(original);
  assert.equal(ledger.sourceMatches(version), true, 'an equivalent replacement has the same content');
  events[0] = Object.freeze({...original, time: original.time + 1});
  assert.equal(ledger.sourceMatches(version), false);
  assert.throws(() => ledger.assertSourcesCurrent(), /source version/);
  events[0] = original;
  ledger.assertSourcesCurrent();
  events.length = 0;
  assert.equal(ledger.sourceMatches(version), false);
});

test('shallow freezing or a frozen accessor does not hide in-place source drift', () => {
  for (const accessor of [false, true]) {
    const {events, ledger, say, apply} = fixture();
    const span = say('虚构：蓝灯改期。');
    const event = events[0]!;
    assert.equal(event.type, 'user/message');
    let text = span.quote;
    const block = event.data.content[0]!;
    assert.equal(block.type, 'text');
    if (accessor) {
      Object.defineProperty(block, 'text', {get: () => text});
      Object.freeze(block);
    }
    Object.freeze(event.data.source);
    Object.freeze(event.data.content);
    Object.freeze(event.data);
    Object.freeze(event);
    const version = apply(span, {kind: 'no_event'}).sourceVersions[0]!;
    text += '改写';
    if (!accessor) block.text = text;
    assert.equal(ledger.sourceMatches(version), false);
    assert.throws(() => ledger.assertSourcesCurrent(), /source version/);
  }
});

test('an older unregistered source cannot change during an await and acquire a fresh trusted version', async () => {
  const {events, ledger, say} = fixture();
  const older = say('虚构：星砂盒原在东架。');
  const now = say('它改放西架了。');
  const result = await processEventMessage(ledger, now.seq, {
    retrieval: {async retrieve(request) {return {snapshot: request.snapshot, targets: [], hasMore: false};}},
    interpretation: {async interpret(request) {
      assert.equal(request.recentSources[0]!.time, 100);
      events[0] = {...events[0]!, time: 999};
      return {decision: {kind: 'create', eventId: 'box', label: '星砂盒', attributes: {place: '西架'}}, evidence: [older, now]};
    }},
  });
  assert.equal(result.kind, 'stale');
  assert.equal(ledger.revision, 0);
});

test('an unregistered frozen original is checked in place even when the proposal does not cite it', async () => {
  for (const change of ['replace', 'delete', 'equivalent']) {
    const {events, ledger, say} = fixture();
    say('虚构：星砂盒在东架。');
    const original = events[0]!;
    assert.equal(original.type, 'user/message');
    const native = Session.create(SessionId('fictional-pinned-source'));
    const frozen = native.append('user/message', original.data, {surfaceOp: 'append'});
    events[0] = frozen;
    const now = say('今天先这样。');
    const result = await processEventMessage(ledger, now.seq, {
      retrieval: {async retrieve({snapshot}) {
        if (change === 'delete') delete events[0];
        else events[0] = {...frozen, time: frozen.time + (change === 'replace' ? 1 : 0)};
        return {snapshot, targets: [], hasMore: false};
      }},
      interpretation: {async interpret() {
        assert.equal(change, 'equivalent');
        return {decision: {kind: 'no_event'}, evidence: [now]};
      }},
    });
    assert.equal(result.kind, change === 'equivalent' ? 'no_event' : 'stale');
    assert.equal(ledger.revision, change === 'equivalent' ? 1 : 0);
  }
});

test('pinning preserves the original digest through commit for immutable and mutable evidence', () => {
  const {events, ledger, say, apply} = fixture();
  const old = say('虚构：书签在北柜。');
  const original = events[0]!;
  assert.equal(original.type, 'user/message');
  const native = Session.create(SessionId('fictional-pin-commit'));
  events[0] = native.append('user/message', original.data, {surfaceOp: 'append'});
  const other = say('花在窗边。');
  apply(other, {kind: 'no_event'});
  const now = say('书签移到南柜。');
  const pins = ledger.pinSourcesThrough(now.seq);
  const expected = ledger.sourceVersionsThrough(now.seq);
  assert.ok(pins.intact());
  const evidence = [old, other, now, old];
  const exposed = pins.versionsFor(evidence);
  assert.ok(Object.isFrozen(exposed));
  assert.throws(() => { exposed[2]!.sha256 = 'changed'; }, TypeError);
  events[0] = {...events[0]!, time: 42};
  events[2]!.time++;
  assert.equal(pins.intact(), false);
  const versions = pins.versionsFor(evidence);
  assert.deepEqual(versions, expected);
  assert.throws(() => ledger.apply(now.seq, {decision: {kind: 'no_event'}, evidence}, 'complete', versions), /source version/);
  assert.equal(ledger.revision, 1);
});

test('exhausted candidate pagination does not prevent an insufficient evidence decision', async () => {
  const {ledger, say} = fixture(); const span = say('虚构：等我想想。');
  const decision = {kind: 'insufficient_evidence', reason: '未说明事项', question: '你指哪件事？'};
  const result = await processEventMessage(ledger, span.seq, {
    retrieval: {async retrieve(request) {return {snapshot: request.snapshot, targets: [], hasMore: false, completeness: 'partial'};}},
    interpretation: {async interpret() {return {decision, evidence: [span]};}},
  });
  assert.equal(result.kind, 'insufficient_evidence');
  assert.deepEqual(result.completeness, {status: 'complete', scope: 'adapter_candidates'});
  assert.deepEqual(ledger.history()[0]!.proposal.decision, decision);
});

test('unchanged, ambiguity and rejected stale correction leave current fact provenance intact', () => {
  const {ledger, say, apply, create} = fixture(); create();
  const initial = ledger.factView();
  apply(say('蓝陶杯的安排保持不变。'), {kind: 'unchanged', eventId: 'cup', expectedRevision: 1});
  assert.deepEqual(ledger.factView().facts, initial.facts);
  apply(say('虚构：红陶杯在北柜。'), {kind: 'create', eventId: 'red', label: '红陶杯', attributes: {place: '北柜'}});
  apply(say('那个换到西架。'), {kind: 'ambiguous', candidates: [{eventId: 'cup', expectedRevision: 1}, {eventId: 'red', expectedRevision: 3}],
    intent: {kind: 'set', changes: {place: '西架'}}, question: '蓝陶杯还是红陶杯？'});
  assert.equal(ledger.factView().facts.find(f => f.eventId === 'cup' && f.key === 'place')!.value, '东柜');
  const clarifying = say('红陶杯。');
  apply(clarifying, {kind: 'resolve', pendingId: 'clarification-4', eventId: 'red'});
  const corrected = ledger.factView().facts.find(f => f.eventId === 'red' && f.key === 'place')!;
  assert.deepEqual(corrected.evidence.map(e => e.seq), [3, 4]);
  const before = JSON.stringify(ledger.history());
  assert.throws(() => apply(say('又改。'), {kind: 'set', eventId: 'red', expectedRevision: 3, changes: {place: '错误'}}), /stale/);
  assert.equal(JSON.stringify(ledger.history()), before);
});

test('retrieval and interpretation share the effective-fact selection, including cancellation status', async () => {
  const {ledger, say, apply, create} = fixture(); create();
  apply(say('赠送取消。'), {kind: 'cancel', eventId: 'cup', expectedRevision: 1});
  const span = say('虚构：只是看看。');
  await processEventMessage(ledger, span.seq, {
    retrieval: {async retrieve(request) {
      assert.deepEqual(request.availableEvents[0]!.attributes, {});
      assert.equal(request.availableEvents[0]!.status, 'cancelled');
      return {snapshot: request.snapshot, targets: [{eventId: 'cup', expectedRevision: 2}], hasMore: false, completeness: 'complete'};
    }}, interpretation: {async interpret(request) {
      assert.deepEqual(request.candidates[0]!.attributes, {});
      assert.equal(request.candidates[0]!.status, 'cancelled');
      return {decision: {kind: 'no_event'}, evidence: [span]};
    }},
  });
});

test('unknown completeness values and contradictory hasMore declarations cannot become complete', async () => {
  const {ledger, say} = fixture(); const span = say('虚构：等一下。');
  const interpretation = {async interpret() {throw Error('must not run');}};
  for (const completeness of ['finished', true, null]) {
    await assert.rejects(processEventMessage(ledger, span.seq, {
      retrieval: {async retrieve(request) {return {snapshot: request.snapshot, targets: [], hasMore: false, completeness};}}, interpretation,
    }), /completeness/);
  }
  const result = await processEventMessage(ledger, span.seq, {
    retrieval: {async retrieve(request) {return {snapshot: request.snapshot, targets: [], hasMore: true, completeness: 'complete'};}}, interpretation,
  });
  assert.equal(result.completeness.status, 'partial');
  assert.equal(ledger.revision, 0);
});

test('new ten-turn fictional workflow preserves provenance and historical corrections without model calls', async () => {
  const session = Session.create(SessionId('fictional-source-validity-flow-v1'));
  const text = [
    '虚构：周四看灯塔摄影展，北馆碰头。',
    '虚构：周六给岚溪捐旧书，在南站取件。',
    '虚构：贝壳手作课安排周五，在东馆。',
    '摄影展改到周一，还是在原来的馆碰头。',
    '旧书捐赠取消了，取件也已经撤销。',
    '那个改到周日吧。',
    '我是说贝壳手作课，摄影展不动。',
    '摄影展的其他安排也保持不变。',
    '摄影展再改一次，最终定在下周二。',
    '虚构：先聊到这里，晚安。',
  ];
  const spans: SourceSpan[] = text.map((quote, seq) => {
    session.append('user/message', {id: `validity-${seq}` as never, role: 'user', source: {kind: 'user'},
      content: [{type: 'text', text: quote}]}, {surfaceOp: 'append'});
    return {sessionId: session.id, seq, blockIndex: 0, start: 0, end: quote.length, quote};
  });
  const native = structuredClone(session.events);
  const ledger = new EventLedger(session);
  const decisions: EventDecision[] = [
    {kind: 'create', eventId: 'exhibit', label: '灯塔摄影展', attributes: {when: '周四', place: '北馆'}},
    {kind: 'create', eventId: 'books', label: '旧书捐赠', attributes: {when: '周六', place: '南站', recipient: '岚溪'}},
    {kind: 'create', eventId: 'shell', label: '贝壳手作课', attributes: {when: '周五', place: '东馆'}},
    {kind: 'set', eventId: 'exhibit', expectedRevision: 1, changes: {when: '周一'}},
    {kind: 'cancel', eventId: 'books', expectedRevision: 2},
    {kind: 'ambiguous', candidates: [{eventId: 'exhibit', expectedRevision: 4}, {eventId: 'shell', expectedRevision: 3}],
      intent: {kind: 'set', changes: {when: '周日'}}, question: '指摄影展还是贝壳手作课？'},
    {kind: 'resolve', pendingId: 'clarification-6', eventId: 'shell'},
    {kind: 'unchanged', eventId: 'exhibit', expectedRevision: 4},
    {kind: 'set', eventId: 'exhibit', expectedRevision: 4, changes: {when: '下周二'}},
    {kind: 'no_event'},
  ];
  let retrievalCalls = 0, interpretationCalls = 0;
  const ports: SemanticPorts = {
    retrieval: {async retrieve(request) {
      retrievalCalls++;
      return {snapshot: request.snapshot, targets: request.availableEvents.map(e => ({eventId: e.eventId, expectedRevision: e.revision})), hasMore: false};
    }},
    interpretation: {async interpret(request) {
      interpretationCalls++;
      const seq = request.source.seq;
      assert.ok(request.recentSources.every(e => e.seq <= seq));
      return {decision: decisions[seq]!, evidence: [spans[seq]!]};
    }},
  };
  for (let seq = 0; seq < decisions.length; seq++) {
    const result = await processEventMessage(ledger, seq, ports);
    assert.equal(result.completeness.status, 'complete');
    if (seq === 5) assert.equal(result.kind, 'needs_clarification');
  }
  const current = ledger.factView();
  assert.equal(current.facts.find(f => f.eventId === 'exhibit' && f.key === 'when')!.value, '下周二');
  assert.equal(current.facts.find(f => f.eventId === 'exhibit' && f.key === 'place')!.recordRevision, 1);
  assert.equal(current.facts.find(f => f.eventId === 'shell' && f.key === 'when')!.value, '周日');
  assert.deepEqual(current.facts.filter(f => f.eventId === 'books').map(f => f.value), ['cancelled']);
  assert.equal(ledger.pending().length, 0);
  assert.deepEqual(ledger.factView('history').facts.filter(f => f.eventId === 'exhibit' && f.key === 'when')
    .map(f => [f.value, f.validity.state]), [['周四', 'superseded'], ['周一', 'superseded'], ['下周二', 'current']]);
  assert.deepEqual(session.events, native);
  assert.equal(ledger.history().length, 10);
  assert.equal(retrievalCalls, 10);
  assert.equal(interpretationCalls, 10);
});

test('empty views, append-only originals and deleted registered originals have explicit completeness', () => {
  const {events, ledger, say, create} = fixture();
  assert.deepEqual(ledger.factView().facts, []);
  assert.equal(ledger.factView().completeness.status, 'complete');
  create();
  say('虚构：后来又闲聊了一句。');
  assert.equal(ledger.factView().completeness.status, 'complete', 'appending later originals is not version drift');
  events.length = 0;
  assert.equal(ledger.factView().completeness.status, 'partial');
  assert.equal(ledger.factView().facts.length, 0);
  assert.ok(ledger.factView('history').facts.every(f => f.validity.state === 'source_changed'));
});

test('captured source versions are checked before commit even when an old exact quotation still matches', () => {
  const {events, ledger, say} = fixture(); const span = say('虚构：云纸留在西阁。');
  const versions = ledger.sourceVersionsThrough(span.seq);
  events[0] = {...events[0]!, time: 999};
  assert.throws(() => ledger.apply(span.seq, {decision: {kind: 'create', eventId: 'paper', label: '云纸', attributes: {place: '西阁'}},
    evidence: [span]}, 'complete', versions), /source version/);
  assert.equal(ledger.revision, 0);
});
