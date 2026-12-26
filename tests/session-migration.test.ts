import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import type { Session } from '@deepseek-ai/dsh-session';
import { createSessionLedger } from '../src/session-ledger.ts';

// Minimal V4 replay fixture. Native references moved by one, plugin arguments and metadata did not.
function restart(explicit = false, earlier = '青灯移到西廊。') {
  const id = 'fictional-restart', quote = '青灯移到西廊。';
  const user = (id: string, text: string) => ({id, role: 'user', source: {kind: 'user'}, content: [{type: 'text', text}]});
  const old = user('old', '青灯在东廊。'), queued = user('queued', earlier), current = user('current', quote);
  const decision = {kind: 'create', eventId: 'lamp', label: '青灯', attributes: {place: '西廊'}};
  const evidence = [{seq: 2, quote: '青灯在东廊'}, {seq: 7, quote}];
  const args = {decision, evidence, ...(explicit && {sourceSeq: 7})};
  const spans = evidence.map(item => ({...item, sessionId: id, blockIndex: 0, start: 0, end: item.quote.length}));
  const meta = {kind: 'context-memory/entry-v1', sourceSeq: 7, proposal: {decision, evidence: spans}};
  const call = {turn: 2, step: 1, callId: 'c', name: 'context_update_event', arguments: JSON.stringify(args)};
  const message = {role: 'tool', id: 'result', source: {kind: 'tool', callId: 'c'}, toolCallId: 'c', content: []};
  const events = [
    {type: 'turn/start', data: {turn: 1}},
    {type: 'step/start', data: {turn: 1, step: 1}},
    {type: 'user/message', data: old},
    {type: 'step/end', data: {turn: 1, step: 1}},
    {type: 'agent/inbox/spliced', data: {target: 'next-turn', start: 0, inserted: [queued, current]}},
    {type: 'turn/end', data: {turn: 1, reason: {kind: 'interrupted'}}},
    {type: 'turn/start', data: {turn: 2}},
    {type: 'user/message', data: queued},
    {type: 'user/message', data: current},
    {type: 'step/start', data: {turn: 2, step: 1}},
    {type: 'tool/call', data: call},
    {type: 'tool/result', sourceEventSeqs: [10], data: {turn: 2, step: 1, message, meta}},
  ].map((event, seq) => ({...event, seq, time: seq === 5 ? 6 : seq}));
  const session = {
    id, header: {version: 4}, seq: events.length, isOwnSeq: () => true,
    eventAt: (n: number) => events[n], snapshotEvents: () => events.slice(),
  } as unknown as Session;
  return {session, events, current};
}

test('V4 replay uses the last user before the call and preserves evidence preceding the inserted end', t => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const ledger = createSessionLedger(ctx);
  for (const {session, events} of [restart(), restart(true, '另一场。')]) {
    const original = structuredClone(events);
    const entry = ledger.getLedger(session).history()[0]!;
    assert.equal(entry.sourceSeq, 8);
    assert.deepEqual(entry.evidence.map(span => span.seq), [2, 8]);
    assert.deepEqual(events, original);
  }
  assert.throws(() => ledger.getLedger(restart(true).session), /no unique source/);
  const changed = restart();
  changed.current.content[0]!.text = '被改过的原话。';
  assert.throws(() => ledger.getLedger(changed.session), /unique exact quote/);
  const wrongTime = restart(false, '另一场。');
  wrongTime.events[5]!.time++;
  assert.throws(() => ledger.getLedger(wrongTime.session), /unique exact quote/);
});
