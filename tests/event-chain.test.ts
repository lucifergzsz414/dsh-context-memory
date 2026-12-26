import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Session, SessionId } from '@deepseek-ai/dsh-session';
import { EventLedger, processEventMessage } from '../src/memory.ts';
import type { EventProposal, SemanticPorts, SourceSpan } from '../src/memory-contracts.ts';

function fixture(id = 'fictional-chain') {
  const session = Session.create(SessionId(id));
  const ledger = new EventLedger(session);
  function say(text: string) {
    const event = session.append('user/message', {
      id: `fictional-message-${session.seq}` as never, role: 'user', source: {kind: 'user'},
      content: [{type: 'text', text}],
    }, {surfaceOp: 'append'});
    const span: SourceSpan = {sessionId: session.id, seq: event.seq, blockIndex: 0, start: 0, end: text.length, quote: text};
    return {event, span};
  }
  const create = (eventId: string, label: string, when: string, span: SourceSpan) => ledger.apply(span.seq, {
    decision: {kind: 'create', eventId, label, attributes: {when, place: '虚构东馆'}}, evidence: [span],
  });
  return {session, ledger, say, create};
}

test('corrections append a chain without overwriting original claims or the DSH log', () => {
  const {session, ledger, say, create} = fixture();
  const first = say('虚构：折纸课定在周二。');
  const initial = create('origami', '折纸课', '周二', first.span);
  const correction = say('折纸课改成周五，地点不变。');
  const native = session.events;
  const changed = ledger.apply(correction.event.seq, {
    decision: {kind: 'set', eventId: 'origami', expectedRevision: initial.revision, changes: {when: '周五'}},
    evidence: [correction.span],
  });
  assert.deepEqual(ledger.currentEvents()[0]!.attributes, {when: '周五', place: '虚构东馆'});
  assert.ok(initial.proposal.decision.kind === 'create');
  assert.equal(initial.proposal.decision.attributes.when, '周二');
  assert.deepEqual(ledger.currentEvents()[0]!.history, [initial.revision, changed.revision]);
  assert.deepEqual(session.events, native);
});

test('same-source ownership is derived from exact spans without changing the stored proposals', () => {
  const {ledger, say} = fixture();
  const first = '🧵绣花周二', second = '装裱周三';
  const {span} = say(first + '，' + second + '。');
  function add(eventId: string, when: string, quotes: string[]) {
    const evidence = quotes.map(quote => {
      const start = span.quote.indexOf(quote);
      return {...span, quote, start, end: start + quote.length};
    });
    return ledger.apply(span.seq, {decision:{kind:'create',eventId,label:'课程',attributes:{when}},evidence},
      'complete',undefined,{allowSameSourceSeq:true});
  }
  const a = add('a','周二',[span.quote,first]);
  const b = add('b','周三',[second,span.quote]);
  const owners = ledger.sourceOwners(span.seq);
  assert.deepEqual(owners.map(o => o.links),[[a.evidence[1]],[b.evidence[0]]]);
  assert.ok(Object.isFrozen(owners) && Object.isFrozen(owners[0]!.links));
  assert.deepEqual(ledger.history().map(e => e.proposal.evidence.map(s => s.quote)),
    [[span.quote,first],[second,span.quote]]);
  // A third decision relying on the entire passage makes the previous split unsafe.
  add('c','未定',[span.quote]);
  assert.ok(ledger.sourceOwners(span.seq).every(o => !o.links.length));
});

test('projected revisions keep distinct attribute order, special keys and immutable history', () => {
  const {ledger, say, create} = fixture();
  create('class', '折纸课', '周二', say('虚构：折纸课周二在东馆。').span);
  const moved = say('周五上课，标记为蓝色。').span;
  ledger.apply(moved.seq, {decision: {kind: 'set', eventId: 'class', expectedRevision: 1,
    changes: {when: '周五', ['__proto__']: '蓝色'}}, evidence: [moved]});
  const previous = ledger.effectiveEvents()[0]!;
  const kept = say('仍按这个安排。').span;
  ledger.apply(kept.seq, {decision: {kind: 'unchanged', eventId: 'class', expectedRevision: 2}, evidence: [kept]});
  const effective = ledger.effectiveEvents()[0]!, current = ledger.currentEvents()[0]!;
  assert.deepEqual(Object.keys(current.attributes), ['when', 'place', '__proto__']);
  assert.deepEqual(Object.keys(effective.attributes), ['place', 'when', '__proto__']);
  assert.deepEqual(previous.history, [1, 2]);
  for (const state of [effective, current]) {
    assert.deepEqual(state.attributes, {place: '虚构东馆', when: '周五', ['__proto__']: '蓝色'});
    assert.equal(state.revision, 2);
    assert.deepEqual(state.history, [1, 2, 3]);
    assert.ok(Object.isFrozen(state.history) && Object.isFrozen(state.attributes) && Object.isFrozen(state));
  }
});

test('exact replay verifies registered sources without pinning the dialogue again', async t => {
  const {ledger, say, create} = fixture();
  const source = say('虚构：折纸课周二。');
  create('fold', '折纸课', '周二', source.span);
  const capture = t.mock.method(ledger, 'pinSourcesThrough');
  const result = await processEventMessage(ledger, source.span.seq, {
    retrieval: {async retrieve() {throw Error('unexpected retrieval');}},
    interpretation: {async interpret() {throw Error('unexpected interpretation');}},
  });
  assert.equal(result.kind, 'already_processed');
  assert.equal(capture.mock.callCount(), 0);
});

test('recent sources walk back only to the sixth dialogue and preserve the requested cutoff', () => {
  const {session, say} = fixture();
  const messages = Array.from({length: 12}, (_, i) => {
    session.append('turn/start', {turn: i + 1});
    return say('虚构消息 ' + i).event;
  });
  const reads: number[] = [];
  const ledger = new EventLedger({id: session.id, seq: session.seq, eventAt(seq: number) {
    reads.push(seq);
    return session.events[seq];
  }} as unknown as Session);
  const recent = ledger.recentSources(messages[9]!.seq);
  assert.deepEqual(recent, messages.slice(4, 10));
  assert.ok(Object.isFrozen(recent));
  assert.deepEqual(reads, Array.from({length: 11}, (_, i) => messages[9]!.seq - i));
});

test('cancellation and unchanged are distinct, and cancelled events are not silently revived', () => {
  const {ledger, say, create} = fixture();
  const first = say('虚构：陶艺课先安排周六。');
  create('pottery', '陶艺课', '周六', first.span);
  const stable = say('陶艺课保持不变。');
  ledger.apply(stable.event.seq, {decision: {kind: 'unchanged', eventId: 'pottery', expectedRevision: 1}, evidence: [stable.span]});
  assert.equal(ledger.currentEvents()[0]!.revision, 1);
  assert.equal(ledger.currentEvents()[0]!.status, 'active');
  const cancelled = say('陶艺课不去了，已经退费。');
  ledger.apply(cancelled.event.seq, {decision: {kind: 'cancel', eventId: 'pottery', expectedRevision: 1}, evidence: [cancelled.span]});
  assert.equal(ledger.currentEvents()[0]!.status, 'cancelled');
  const later = say('虚构：下次再说。');
  assert.throws(() => ledger.apply(later.event.seq, {
    decision: {kind: 'set', eventId: 'pottery', expectedRevision: 3, changes: {when: '周一'}}, evidence: [later.span],
  }), /cancelled/);
  assert.equal(ledger.history().length, 3);
});

test('ambiguity preserves both candidates and resolves only the selected event after a later user source', () => {
  const {ledger, say, create} = fixture();
  create('photo', '摄影课', '周三', say('虚构：摄影课周三。').span);
  create('flower', '花艺课', '周四', say('虚构：花艺课周四。').span);
  const ambiguous = say('那个改成周日。');
  const waiting = ledger.apply(ambiguous.event.seq, {
    decision: {kind: 'ambiguous', candidates: [{eventId: 'photo', expectedRevision: 1}, {eventId: 'flower', expectedRevision: 2}],
      intent: {kind: 'set', changes: {when: '周日'}}, question: '指摄影课还是花艺课？'}, evidence: [ambiguous.span],
  });
  assert.equal(ledger.pending().length, 1);
  assert.deepEqual(ledger.currentEvents().map(e => e.attributes.when), ['周三', '周四']);
  assert.throws(() => ledger.apply(ambiguous.event.seq, {
    decision: {kind: 'resolve', pendingId: waiting.pending!.id, eventId: 'flower'}, evidence: [ambiguous.span],
  }, 'complete', undefined, {allowSameSourceSeq: true}), /later user source/);
  assert.equal(ledger.pending().length, 1);
  const answer = say('我指花艺课，摄影课不变。');
  const resolved = ledger.apply(answer.event.seq, {
    decision: {kind: 'resolve', pendingId: waiting.pending!.id, eventId: 'flower'}, evidence: [answer.span],
  });
  assert.deepEqual(ledger.currentEvents().map(e => e.attributes.when), ['周三', '周日']);
  assert.equal(ledger.pending().length, 0);
  assert.deepEqual(resolved.evidence.map(e => e.seq), [ambiguous.event.seq, answer.event.seq]);
  assert.equal(ledger.history()[2], waiting, 'original pending record stays in the audit chain');
});

test('preset adapters exercise the workflow only, not genuine semantic interpretation', async () => {
  const {ledger, say} = fixture();
  const source = say('虚构：护腕放在书桌右边。');
  const proposal: EventProposal = {decision: {kind: 'create', eventId: 'wristband', label: '护腕', attributes: {location: '书桌右边'}}, evidence: [source.span]};
  const ports: SemanticPorts = {
    retrieval: {async retrieve(request) {return {snapshot: request.snapshot, targets: [], hasMore: false};}},
    interpretation: {async interpret(request) {
      assert.equal(request.source.seq, source.event.seq);
      assert.equal(request.recentSources.at(-1)!.seq, source.event.seq);
      return proposal; // Intentionally supplied in advance; no parser, embedding or model.
    }},
  };
  const result = await processEventMessage(ledger, source.event.seq, ports);
  assert.equal(result.kind, 'recorded');
  assert.equal(ledger.currentEvents()[0]!.attributes.location, '书桌右边');
});

test('duplicate proposals are idempotent, contradictory replays fail and exposed history is immutable', () => {
  const {ledger, say} = fixture();
  const source = say('虚构：皮影课周二。');
  const proposal: EventProposal = {decision: {kind: 'create', eventId: 'shadow', label: '皮影课', attributes: {when: '周二'}}, evidence: [source.span]};
  const first = ledger.apply(source.event.seq, proposal);
  assert.equal(ledger.apply(source.event.seq, proposal), first);
  assert.throws(() => ledger.apply(source.event.seq, {...proposal, decision: {kind: 'create', eventId: 'other', label: '别的课', attributes: {when: '周四'}}}), /different decision/);
  assert.throws(() => { (first.evidence as SourceSpan[]).push(source.span); }, TypeError);
  assert.throws(() => { (ledger.currentEvents()[0]!.attributes as Record<string, string>).when = '篡改'; }, TypeError);
  source.span.quote = '外部对象后来被修改';
  assert.equal(first.evidence[0]!.quote, '虚构：皮影课周二。');
  assert.equal(ledger.revision, 1);
});

test('same-source opt-in writes multiple valid decisions and finds exact retries of any entry', () => {
  const {ledger, say, create} = fixture();
  const first = create('a', '甲灯', '周一', say('虚构：甲灯定在周一。').span);
  const second = create('b', '乙灯', '周二', say('虚构：乙灯定在周二。').span);
  const change = say('虚构：甲灯改到周三，乙灯取消。');
  const move: EventProposal = {
    decision: {kind: 'set', eventId: 'a', expectedRevision: first.revision, changes: {when: '周三'}},
    evidence: [change.span],
  };
  const cancel: EventProposal = {
    decision: {kind: 'cancel', eventId: 'b', expectedRevision: second.revision}, evidence: [change.span],
  };
  const apply = (proposal: EventProposal, seq = change.event.seq) =>
    ledger.apply(seq, proposal, 'complete', undefined, {allowSameSourceSeq: true});

  const moved = apply(move);
  assert.throws(() => ledger.apply(change.event.seq, cancel), /different decision/);
  const cancelled = apply(cancel);
  assert.equal(apply(move), moved);
  assert.equal(apply(cancel), cancelled);
  assert.throws(() => apply({
    decision: {kind: 'set', eventId: 'a', expectedRevision: first.revision, changes: {when: '周四'}},
    evidence: [change.span],
  }), /stale/);
  assert.throws(() => apply({
    decision: {kind: 'set', eventId: 'b', expectedRevision: cancelled.revision, changes: {when: '周四'}},
    evidence: [change.span],
  }), /cancelled/);

  const later = say('虚构：今天的记录到此为止。');
  apply({decision: {kind: 'no_event'}, evidence: [later.span]}, later.event.seq);
  assert.equal(ledger.recordForSource(change.event.seq), moved);
  assert.equal(ledger.recordForSource(first.sourceSeq), first);
  assert.equal(ledger.recordForSource(later.event.seq + 1), undefined);
  assert.equal(apply(move), moved);
  assert.equal(apply(cancel), cancelled, 'an exact historical retry remains idempotent');
  assert.throws(() => apply({decision: {kind: 'no_event'}, evidence: [change.span]}), /source order/);
  assert.deepEqual(ledger.history().map(entry => entry.sourceSeq), [
    first.sourceSeq, second.sourceSeq, change.event.seq, change.event.seq, later.event.seq,
  ]);
  assert.deepEqual(ledger.effectiveEvents().map(event => [event.eventId, event.status, event.attributes.when]), [
    ['a', 'active', '周三'], ['b', 'cancelled', undefined],
  ]);
});

test('scope, future, fabricated and empty evidence are rejected without partial writes', () => {
  const {ledger, say} = fixture();
  const first = say('虚构：银色盒子在门边。');
  const future = say('虚构：这是未来消息。');
  const base: EventProposal = {decision: {kind: 'create', eventId: 'box', label: '盒子', attributes: {location: '门边'}}, evidence: [first.span]};
  for (const evidence of [[], [{...first.span, sessionId: 'different-session'}], [first.span, future.span],
    [{...first.span, quote: '不存在的原话'}], [{...first.span, start: -1}], [{...first.span, blockIndex: 99}]]) {
    assert.throws(() => ledger.apply(first.event.seq, {...base, evidence}));
    assert.equal(ledger.revision, 0);
  }
  assert.throws(() => ledger.apply(999, base), /existing dialogue/);
  assert.throws(() => ledger.apply(-1, base), /existing dialogue/);
});

test('a cancelled alternative can identify the subject but cannot take a mutation', () => {
  const {ledger,say,create} = fixture();
  const both = say('雨燕展台周三，白鹭展台周四。').span;
  create('a','展台','周三',both);
  ledger.apply(both.seq,{decision:{kind:'create',eventId:'b',label:'展台',attributes:{when:'周四'}},
    evidence:[both]},'complete',undefined,{allowSameSourceSeq:true});
  const apply = (text: string, decision: EventProposal['decision']) => {
    const {span} = say(text);
    return ledger.apply(span.seq,{decision,evidence:[span]});
  };
  apply('第一场不去了。',{kind:'cancel',eventId:'a',expectedRevision:1});
  const before = ledger.factView().facts;
  const candidates = [{eventId:'a',expectedRevision:3},{eventId:'b',expectedRevision:2}];
  const request = {kind:'ambiguous' as const,candidates,intent:{kind:'set' as const,changes:{when:'周一'}},question:'原来哪一场？'};
  const waiting = apply('那场改周一。',request);
  assert.deepEqual(waiting.pending!.candidates,candidates);
  const result = apply('原定周三的那一场。',{kind:'resolve',pendingId:waiting.pending!.id,eventId:'a'});
  assert.equal(result.effect?.kind,'unchanged');
  assert.deepEqual(ledger.pending(),[]);
  assert.deepEqual(ledger.factView().facts,before);
  assert.throws(() => apply('复活。',{kind:'set',eventId:'a',expectedRevision:3,changes:{when:'周一'}}),/cancelled/);
  apply('第二场也取消。',{kind:'cancel',eventId:'b',expectedRevision:2});
  assert.throws(() => apply('那场改周一。',request),/stale/);
  assert.throws(() => apply('那场改周一。',{...request,candidates:[candidates[0]!,{eventId:'b',expectedRevision:6}]}),/cancelled/);
});

test('stale event revisions and pending clarification changes do not overwrite newer claims', () => {
  const {ledger, say, create} = fixture();
  create('bird', '观鸟', '周四', say('虚构：观鸟约在周四。').span);
  create('walk', '徒步', '周六', say('虚构：徒步约在周六。').span);
  const ambiguous = say('那个取消吧。');
  const pending = ledger.apply(ambiguous.event.seq, {decision: {kind: 'ambiguous', candidates: [
    {eventId: 'bird', expectedRevision: 1}, {eventId: 'walk', expectedRevision: 2},
  ], intent: {kind: 'cancel'}, question: '取消观鸟还是徒步？'}, evidence: [ambiguous.span]});
  const update = say('观鸟改成周五。');
  ledger.apply(update.event.seq, {decision: {kind: 'set', eventId: 'bird', expectedRevision: 1, changes: {when: '周五'}}, evidence: [update.span]});
  const answer = say('我指观鸟。');
  assert.throws(() => ledger.apply(answer.event.seq, {decision: {kind: 'resolve', pendingId: pending.pending!.id, eventId: 'bird'}, evidence: [answer.span]}), /stale/);
  assert.equal(ledger.pending().length, 1);
  assert.equal(ledger.currentEvents()[0]!.status, 'active');
  assert.equal(ledger.currentEvents()[0]!.attributes.when, '周五');
});

test('a resolved clarification is not asked again when its original message is retried', async () => {
  const {ledger, say, create} = fixture();
  create('a', '虚构甲', '周一', say('虚构甲在周一。').span);
  create('b', '虚构乙', '周二', say('虚构乙在周二。').span);
  const ambiguous = say('那个取消。');
  const pending = ledger.apply(ambiguous.event.seq, {decision: {kind: 'ambiguous', candidates: [
    {eventId: 'a', expectedRevision: 1}, {eventId: 'b', expectedRevision: 2},
  ], intent: {kind: 'cancel'}, question: '取消甲还是乙？'}, evidence: [ambiguous.span]});
  const answer = say('我指乙。');
  ledger.apply(answer.event.seq, {decision: {kind: 'resolve', pendingId: pending.pending!.id, eventId: 'b'}, evidence: [answer.span]});
  const ports: SemanticPorts = {retrieval: {async retrieve() {throw new Error('must not run');}},
    interpretation: {async interpret() {throw new Error('must not run');}}};
  const result = await processEventMessage(ledger, ambiguous.event.seq, ports);
  assert.equal(result.kind, 'already_processed');
  assert.equal(ledger.pending().length, 0);
});

test('incomplete or missing retrieval candidates cause more lookup, not guessed association', async () => {
  const {ledger, say, create} = fixture();
  create('sailing', '帆船体验', '周三', say('虚构：帆船体验周三。').span);
  const changed = say('帆船体验改成周日。');
  const proposal: EventProposal = {decision: {kind: 'set', eventId: 'sailing', expectedRevision: 1, changes: {when: '周日'}}, evidence: [changed.span]};
  let interpretationCalls = 0;
  const ports: SemanticPorts = {
    retrieval: {async retrieve(request) {return {snapshot: request.snapshot, targets: [], hasMore: true};}},
    interpretation: {async interpret() {interpretationCalls++; return proposal;}},
  };
  assert.equal((await processEventMessage(ledger, changed.event.seq, ports)).kind, 'needs_more_candidates');
  assert.equal(interpretationCalls, 0);
  ports.retrieval.retrieve = async request => ({snapshot: request.snapshot, targets: [], hasMore: false});
  assert.equal((await processEventMessage(ledger, changed.event.seq, ports)).kind, 'needs_more_candidates');
  assert.equal(ledger.revision, 1);
});

test('a completed page marked partial still asks before cancellation and changes only the confirmed event', async () => {
  const {session, ledger, say} = fixture('fictional-preset-event-flow');
  const text = ['虚构：拼布课周二，在东馆。', '虚构：木工课周三，在西馆。',
    '拼布课改成周五，地点不变。', '那个不去了。', '我说的是木工课，拼布课继续。', '拼布课其他安排保持不变。'];
  const spans = text.map(line => say(line).span);
  const original = structuredClone(session.events);
  const proposals: EventProposal[] = [
    {decision: {kind: 'create', eventId: 'quilt', label: '拼布课', attributes: {when: '周二', place: '东馆'}}, evidence: [spans[0]!]},
    {decision: {kind: 'create', eventId: 'wood', label: '木工课', attributes: {when: '周三', place: '西馆'}}, evidence: [spans[1]!]},
    {decision: {kind: 'set', eventId: 'quilt', expectedRevision: 1, changes: {when: '周五'}}, evidence: [spans[2]!]},
    {decision: {kind: 'ambiguous', candidates: [{eventId: 'quilt', expectedRevision: 3}, {eventId: 'wood', expectedRevision: 2}],
      intent: {kind: 'cancel'}, question: '你要取消拼布课还是木工课？'}, evidence: [spans[3]!]},
    {decision: {kind: 'resolve', pendingId: 'clarification-4', eventId: 'wood'}, evidence: [spans[4]!]},
    {decision: {kind: 'unchanged', eventId: 'quilt', expectedRevision: 3}, evidence: [spans[5]!] },
  ];
  let retrievalCalls = 0, interpretationCalls = 0;
  const ports: SemanticPorts = {
    retrieval: {async retrieve(request) {
      retrievalCalls++;
      const targets = request.availableEvents.map(e => ({eventId: e.eventId, expectedRevision: e.revision}));
      return {snapshot: request.snapshot, targets, hasMore: false,
        ...(request.source.seq === 3 ? {completeness: 'partial'} : {})};
    }},
    interpretation: {async interpret(request) {
      interpretationCalls++;
      assert.ok(request.recentSources.every(e => e.seq <= request.snapshot.throughSeq));
      return proposals[request.source.seq]!;
    }},
  };
  for (let seq = 0; seq < proposals.length; seq++) {
    const result = await processEventMessage(ledger, seq, ports);
    if (seq === 3) {
      assert.equal(result.kind, 'needs_clarification');
      assert.deepEqual(ledger.pending()[0]!.candidates.map(c => c.eventId), ['quilt', 'wood']);
      assert.deepEqual(ledger.currentEvents().map(e => e.status), ['active', 'active']);
    }
  }
  const events = ledger.currentEvents();
  assert.deepEqual(events.map(e => [e.eventId, e.attributes.when, e.status]), [['quilt', '周五', 'active'], ['wood', '周三', 'cancelled']]);
  assert.equal(events[0]!.attributes.place, '东馆');
  assert.equal(events[0]!.revision, 3, 'unchanged must not create a new event revision');
  assert.equal(ledger.pending().length, 0);
  assert.equal((await processEventMessage(ledger, 3, ports)).kind, 'already_processed');
  assert.equal(retrievalCalls, 6);
  assert.equal(interpretationCalls, 6);
  assert.deepEqual(session.events, original);
});

test('out-of-order source processing is rejected before adapters can see later ledger claims', async () => {
  const {ledger, say, create} = fixture();
  const old = say('虚构：这是较早消息。');
  create('later', '后来记录', '周一', say('虚构：这是后来消息。').span);
  const ports: SemanticPorts = {retrieval: {async retrieve() {throw new Error('must not run');}},
    interpretation: {async interpret() {throw new Error('must not run');}}};
  await assert.rejects(processEventMessage(ledger, old.event.seq, ports), /source order/);
});

test('wrong snapshot, duplicated candidates and stale candidate versions do not mutate the ledger', async () => {
  const {ledger, say, create} = fixture();
  create('stamp', '篆刻课', '周二', say('虚构：篆刻课周二。').span);
  const current = say('篆刻课改到周日。');
  const proposal: EventProposal = {decision: {kind: 'set', eventId: 'stamp', expectedRevision: 1, changes: {when: '周日'}}, evidence: [current.span]};
  const ports: SemanticPorts = {retrieval: {async retrieve(request) {
    return {snapshot: {...request.snapshot, sessionId: 'other-session'}, targets: [], hasMore: false};
  }}, interpretation: {async interpret() {throw new Error('must not run');}}};
  await assert.rejects(processEventMessage(ledger, current.event.seq, ports), /snapshot/);
  for (const targets of [[{eventId: 'missing', expectedRevision: 1}], [{eventId: 'stamp', expectedRevision: 9}],
    [{eventId: 'stamp', expectedRevision: 1}, {eventId: 'stamp', expectedRevision: 1}]]) {
    ports.retrieval.retrieve = async request => ({snapshot: request.snapshot, targets, hasMore: false});
    await assert.rejects(processEventMessage(ledger, current.event.seq, ports), /candidate/);
  }
  assert.equal(ledger.revision, 1);
  ports.interpretation.interpret = async () => proposal;
  ports.retrieval.retrieve = async request => ({snapshot: request.snapshot, targets: [{eventId: 'stamp', expectedRevision: 1}], hasMore: false});
  assert.equal((await processEventMessage(ledger, current.event.seq, ports)).kind, 'recorded');
});

test('ledger changes across either async adapter boundary return stale without applying the old proposal', async () => {
  for (const phase of ['retrieval', 'interpretation']) {
    const {ledger, say, create} = fixture(`fictional-race-${phase}`);
    create('kite', '纸鸢课', '周二', say('虚构：纸鸢课周二。').span);
    const changing = say('纸鸢课改到周日。');
    const later = say('虚构：另有油画课周三。');
    const proposal: EventProposal = {decision: {kind: 'set', eventId: 'kite', expectedRevision: 1, changes: {when: '周日'}}, evidence: [changing.span]};
    let interpretationCalls = 0;
    const ports: SemanticPorts = {retrieval: {async retrieve(request) {
      if (phase === 'retrieval') create('paint', '油画课', '周三', later.span);
      return {snapshot: request.snapshot, targets: [{eventId: 'kite', expectedRevision: 1}], hasMore: false};
    }}, interpretation: {async interpret(request) {
      interpretationCalls++;
      assert.ok(request.recentSources.every(e => e.seq <= changing.event.seq));
      create('paint', '油画课', '周三', later.span);
      return proposal;
    }}};
    assert.equal((await processEventMessage(ledger, changing.event.seq, ports)).kind, 'stale');
    assert.equal(interpretationCalls, phase === 'retrieval' ? 0 : 1);
    assert.equal(ledger.currentEvents()[0]!.attributes.when, '周二');
    assert.equal(ledger.revision, 2);
  }
});

test('invalid intents and assistant-only clarification do not consume pending decisions', () => {
  const {session, ledger, say, create} = fixture();
  create('a', '虚构活动甲', '周一', say('活动甲周一。').span);
  create('b', '虚构活动乙', '周二', say('活动乙周二。').span);
  const current = say('那个改成周三。');
  const targets = [{eventId: 'a', expectedRevision: 1}, {eventId: 'b', expectedRevision: 2}];
  const base = {kind: 'ambiguous' as const, candidates: targets, intent: {kind: 'set' as const, changes: {when: '周三'}}, question: '甲还是乙？'};
  const invalid = [
    {kind: 'create', eventId: 'a', label: '重复', attributes: {when: '周二'}},
    {kind: 'set', eventId: 'a', expectedRevision: 1, changes: {}},
    {...base, candidates: [targets[0]!, targets[0]!] }, {...base, candidates: [targets[0]!] },
    {...base, question: ''}, {...base, intent: {kind: 'unknown'}}, {kind: 'unknown'},
    {kind: 'resolve', pendingId: 'missing', eventId: 'a'},
  ];
  for (const decision of invalid) {
    assert.throws(() => ledger.apply(current.event.seq, {decision: decision as never, evidence: [current.span]}));
    assert.equal(ledger.revision, 2);
  }
  const pending = ledger.apply(current.event.seq, {decision: base, evidence: [current.span]});
  const text = '你指的是活动乙。';
  const assistant = session.append('assistant/message', {turn: 1, step: 1, message: {
    id: 'fictional-assistant-confirmation' as never, role: 'assistant',
    source: {kind: 'model', provider: 'fictional', model: 'not-called'}, content: [{type: 'text', text}],
  }}, {surfaceOp: 'append'});
  const span: SourceSpan = {sessionId: session.id, seq: assistant.seq, blockIndex: 0, start: 0, end: text.length, quote: text};
  assert.throws(() => ledger.apply(assistant.seq, {decision: {kind: 'resolve', pendingId: pending.pending!.id, eventId: 'b'}, evidence: [span]}), /user source/);
  assert.equal(ledger.pending().length, 1);
});
