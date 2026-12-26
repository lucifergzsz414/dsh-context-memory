import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Session, SessionId } from '@deepseek-ai/dsh-session';
import { EventLedger, processEventMessage } from '../src/memory.ts';
import { AdapterResponseError, parseCandidateResponse, parseEventResponse } from '../src/adapter-response.ts';
import { text } from '../src/experiment-validation.ts';
import type { SemanticPorts } from '../src/memory-contracts.ts';

const snapshot = {sessionId: 'fictional-schema', throughSeq: 0, ledgerRevision: 0};
const candidates = () => ({snapshot: {...snapshot}, targets: [{eventId: 'class-a', expectedRevision: 1}], hasMore: false});
const span = () => ({sessionId: snapshot.sessionId, seq: 0, blockIndex: 0, start: 0, end: 2, quote: '虚构'});
const proposal = () => ({decision: {kind: 'create', eventId: 'class-a', label: '虚构活动', attributes: {when: '周二'}}, evidence: [span()]});

function invalid(stage: 'retrieval' | 'interpretation', value: unknown) {
  assert.throws(() => stage === 'retrieval' ? parseCandidateResponse(value) : parseEventResponse(value), error => {
    assert.ok(error instanceof AdapterResponseError);
    assert.equal(error.code, 'INVALID_ADAPTER_RESPONSE');
    assert.equal(error.stage, stage);
    assert.match(error.path, /^\$/);
    return true;
  });
}

test('valid objects and strict JSON strings are accepted without aliasing input objects', () => {
  const original = candidates();
  const parsed = parseCandidateResponse(original);
  assert.deepEqual(parsed, original);
  assert.deepEqual(parseCandidateResponse(JSON.stringify(original)), parsed);
  original.snapshot.sessionId = 'mutated'; original.targets[0]!.eventId = 'mutated';
  assert.equal(parsed.snapshot.sessionId, snapshot.sessionId);
  assert.equal(parsed.targets[0]!.eventId, 'class-a');
  const raw = proposal();
  const event = parseEventResponse(raw);
  raw.decision.attributes.when = 'changed'; raw.evidence[0]!.quote = '改变';
  assert.ok(event.decision.kind === 'create');
  assert.equal(event.decision.attributes.when, '周二');
  assert.equal(event.evidence[0]!.quote, '虚构');
});

test('all existing decisions have strict schemas, including clarification intent and unchanged', () => {
  const decisions = [proposal().decision,
    {kind: 'set', eventId: 'class-a', expectedRevision: 1, changes: {when: '周五'}},
    {kind: 'cancel', eventId: 'class-a', expectedRevision: 1},
    {kind: 'unchanged', eventId: 'class-a', expectedRevision: 1},
    {kind: 'ambiguous', candidates: [{eventId: 'class-a', expectedRevision: 1}, {eventId: 'class-b', expectedRevision: 2}], intent: {kind: 'cancel'}, question: '甲还是乙？'},
    {kind: 'ambiguous', candidates: [{eventId: 'class-a', expectedRevision: 1}, {eventId: 'class-b', expectedRevision: 2}], intent: {kind: 'set', changes: {when: '周日'}}, question: '甲还是乙？'},
    {kind: 'resolve', pendingId: 'clarification-3', eventId: 'class-b'},
    {kind: 'resolve', pendingId: 'clarification-3', eventId: 'class-b', identityQuote: '花艺课'},
  ];
  for (const decision of decisions) {
    const raw = {decision, evidence: [span()]};
    assert.deepEqual(parseEventResponse(JSON.stringify(raw)), raw);
  }
});

test('invalid JSON, non-object roots and non-data objects are not repaired or coerced', () => {
  for (const bad of [null, undefined, true, 3, [], new Date(), new String('{}'),
    'null', '[]', 'false', '"text"', '{', '```json\n{}\n```', '{} trailing', '{/*comment*/}']) {
    invalid('retrieval', bad); invalid('interpretation', bad);
  }
  let reads = 0;
  const accessor = Object.defineProperty(candidates(), 'hasMore', {get() {reads++; return false;}, enumerable: true});
  invalid('retrieval', accessor);
  assert.equal(reads, 0, 'validation does not run accessor fields');
});

test('missing, extra and cross-variant fields are rejected at every closed object level', () => {
  for (const bad of [
    {targets: [], hasMore: false}, {...candidates(), ignored: 'do not silently drop'},
    {...candidates(), snapshot: {...snapshot, extra: 1}},
    {...candidates(), targets: [{eventId: 'class-a'}]},
    {...candidates(), targets: [{eventId: 'class-a', expectedRevision: 1, score: 1}]},
  ]) invalid('retrieval', bad);
  for (const bad of [
    {decision: proposal().decision}, {...proposal(), semanticVerified: true},
    {...proposal(), decision: {...proposal().decision, extra: 'reject'}},
    {...proposal(), decision: {kind: 'cancel', eventId: 'class-a', expectedRevision: 1, changes: {when: '周五'}}},
    {...proposal(), evidence: [{...span(), extra: 1}]},
  ]) invalid('interpretation', bad);
});

test('numeric identifiers, booleans, spans and arrays must have their exact declared types', () => {
  for (const value of [-1, 0.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '0']) {
    invalid('retrieval', {...candidates(), snapshot: {...snapshot, throughSeq: value}});
    invalid('interpretation', {...proposal(), evidence: [{...span(), seq: value}]});
  }
  for (const hasMore of ['false', 0, null, undefined]) invalid('retrieval', {...candidates(), hasMore});
  for (const revision of [0, -1, '1', 1.5]) invalid('retrieval', {...candidates(), targets: [{eventId: 'class-a', expectedRevision: revision}]});
  for (const bad of [{...span(), end: 0}, {...span(), end: 3}, {...span(), start: -1}, {...span(), blockIndex: 0.5}]) {
    invalid('interpretation', {...proposal(), evidence: [bad]});
  }
  invalid('retrieval', {...candidates(), targets: new Array(1)});
  invalid('retrieval', {...candidates(), targets: Object.assign([], {extra: true})});
  invalid('retrieval', {...candidates(), targets: Object.assign(new Array(1), {extra: true})});
});

test('unknown decisions, malformed maps, empty evidence and invalid ambiguous intent are rejected', () => {
  for (const decision of [
    {kind: 'invent'}, {...proposal().decision, eventId: '  '}, {...proposal().decision, attributes: {}},
    {...proposal().decision, attributes: {when: 2}}, {...proposal().decision, attributes: []},
    {kind: 'ambiguous', candidates: [], intent: {kind: 'cancel'}, question: '哪个？'},
    {kind:'resolve', pendingId:'clarification-3', eventId:'class-a', identityQuote:'  '},
    {kind: 'ambiguous', candidates: candidates().targets, intent: {kind: 'cancel'}, question: '哪个？'},
    {kind: 'ambiguous', candidates: [...candidates().targets, {eventId: 'b', expectedRevision: 1}], intent: {kind: 'unknown'}, question: '哪个？'},
    {kind: 'ambiguous', candidates: [...candidates().targets, {eventId: 'b', expectedRevision: 1}], intent: {kind: 'cancel', changes: {}}, question: '哪个？'},
  ]) invalid('interpretation', {decision, evidence: [span()]});
  invalid('interpretation', {...proposal(), evidence: []});
});

test('pipeline rejects invalid raw retrieval before interpretation and invalid interpretation before ledger writes', async () => {
  const session = Session.create(SessionId(snapshot.sessionId));
  session.append('user/message', {id: 'fictional-adapter-source' as never, role: 'user', source: {kind: 'user'}, content: [{type: 'text', text: '虚构'}]}, {surfaceOp: 'append'});
  const ledger = new EventLedger(session);
  const original = session.events;
  let interpretationCalls = 0;
  const ports: SemanticPorts = {retrieval: {async retrieve() {return {...candidates(), hasMore: 'false'};}},
    interpretation: {async interpret() {interpretationCalls++; return proposal();}}};
  await assert.rejects(processEventMessage(ledger, 0, ports), AdapterResponseError);
  assert.equal(interpretationCalls, 0);
  ports.retrieval.retrieve = async request => JSON.stringify({snapshot: request.snapshot, targets: [], hasMore: false});
  ports.interpretation.interpret = async () => ({...proposal(), evidence: []});
  await assert.rejects(processEventMessage(ledger, 0, ports), AdapterResponseError);
  assert.equal(ledger.revision, 0);
  ports.interpretation.interpret = async () => JSON.stringify(proposal());
  const result = await processEventMessage(ledger, 0, ports);
  assert.equal(result.kind, 'recorded');
  assert.deepEqual(session.events, original);
});

test('error paths are stable and do not echo invalid response values or extra field names', () => {
  const marker = 'FICTIONAL_PRIVATE_VALUE';
  try {
    parseCandidateResponse({...candidates(), snapshot: {...snapshot, throughSeq: marker}});
    assert.fail('must reject');
  } catch (error) {
    assert.ok(error instanceof AdapterResponseError);
    assert.equal(error.path, '$.snapshot.throughSeq');
    assert.doesNotMatch(error.message, new RegExp(marker));
  }
  try {
    parseEventResponse({...proposal(), [marker]: true});
    assert.fail('must reject');
  } catch (error) {
    assert.ok(error instanceof AdapterResponseError);
    assert.equal(error.path, '$');
    assert.doesNotMatch(error.message, new RegExp(marker));
  }
});

test('dynamic attribute names remain data and normal null-prototype objects are accepted', () => {
  const attributes = JSON.parse('{"__proto__":"fictional text","constructor":"fictional label","status":"active","empty":""}');
  const raw = Object.assign(Object.create(null), proposal(), {decision: {...proposal().decision, attributes}});
  const parsed = parseEventResponse(raw);
  assert.ok(parsed.decision.kind === 'create');
  assert.equal(Object.getPrototypeOf(parsed.decision.attributes), Object.prototype);
  assert.equal(Object.hasOwn(parsed.decision.attributes, '__proto__'), true);
  assert.equal(parsed.decision.attributes['__proto__'], 'fictional text');
  assert.equal(parsed.decision.attributes.empty, '');
  invalid('interpretation', {...proposal(), decision: {...proposal().decision, attributes: {'  ': 'bad key'}}});
});

test('source authenticity and stale targets are still checked after valid structural parsing', async () => {
  const session = Session.create(SessionId(snapshot.sessionId));
  const emit = (text: string) => session.append('user/message', {id: `schema-${session.seq}` as never,
    role: 'user', source: {kind: 'user'}, content: [{type: 'text', text}]}, {surfaceOp: 'append'});
  emit('虚构');
  const ledger = new EventLedger(session);
  const ports: SemanticPorts = {retrieval: {async retrieve(request) {return JSON.stringify({snapshot: request.snapshot, targets: [], hasMore: false});}},
    interpretation: {async interpret() {return JSON.stringify(proposal());}}};
  await processEventMessage(ledger, 0, ports);
  emit('更正');
  ports.retrieval.retrieve = async request => ({snapshot: request.snapshot, targets: [{eventId: 'class-a', expectedRevision: 1}], hasMore: false});
  const update = {decision: {kind: 'set', eventId: 'class-a', expectedRevision: 99, changes: {when: '周五'}}, evidence: [{...span(), seq: 1, quote: '更正'}]};
  ports.interpretation.interpret = async () => update;
  await assert.rejects(processEventMessage(ledger, 1, ports), /stale event target/);
  ports.interpretation.interpret = async () => ({...update, decision: {...update.decision, expectedRevision: 1}, evidence: [{...span(), seq: 1, quote: '伪造'}]});
  await assert.rejects(processEventMessage(ledger, 1, ports), /exact original text span/);
  assert.equal(ledger.revision, 1);
});

test('symbol, non-enumerable and array accessor fields are rejected without getter execution', () => {
  invalid('retrieval', Object.assign(candidates(), {[Symbol('fixture')]: true}));
  invalid('interpretation', Object.defineProperty(proposal(), 'hidden', {value: true}));
  let reads = 0;
  const array = Object.defineProperty(new Array(1), '0', {get() {reads++; return candidates().targets[0];}, enumerable: true});
  invalid('retrieval', {...candidates(), targets: array});
  assert.equal(reads, 0);
});

test('source span lengths use UTF-16 units and preserve astral Unicode without normalization', () => {
  const evidence = [{...span(), quote: '虚构🌙', end: 4}];
  assert.deepEqual(parseEventResponse({...proposal(), evidence}).evidence, evidence);
  invalid('interpretation', {...proposal(), evidence: [{...evidence[0]!, end: 3}]});
});

test('experiment text validation rejects blank entries when used as a mapping callback', () => {
  assert.deepEqual(['虚构'].map(text), ['虚构']);
  assert.throws(() => [' ', '虚构'].map(text), /required content/);
});
