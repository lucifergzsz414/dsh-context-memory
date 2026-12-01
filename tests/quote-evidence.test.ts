import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Session } from '@deepseek-ai/dsh-session';
import { EventLedger } from '../src/memory.ts';
import type { DialogueEvent } from '../src/originals.ts';
import { materialBundle, originalMaterials, proposalFromMaterial } from '../src/minimal-material.ts';
import { locateQuotedProposal } from '../src/quote-evidence.ts';

function fixture(blocks = ['虚构：🪁青瓷灯留在南阁。']) {
  const events: DialogueEvent[] = [{type: 'user/message', seq: 0, time: 100, data: {
    id: 'fiction-0', role: 'user', source: {kind: 'user'}, content: blocks.map(text => ({type: 'text', text})),
  }} as DialogueEvent];
  const ledger = new EventLedger({id: 'fictional-quote-location', events} as unknown as Session);
  const bundle = materialBundle(ledger, 0, []);
  const raw = {decision: {kind: 'create', eventId: 'lamp', label: '青瓷灯', attributes: {place: '南阁'}},
    evidence: [{sessionId: ledger.sessionId, seq: 0, blockIndex: 0, quote: '青瓷灯留在南阁。'}]};
  return {events, ledger, bundle, raw};
}

test('unique exact quote gets locally computed UTF-16 bounds and existing strict ledger validation', () => {
  const f = fixture(); const before = structuredClone(f.raw);
  const located = locateQuotedProposal(f.raw, f.bundle, f.ledger);
  assert.deepEqual(located.proposal.evidence[0], {...f.raw.evidence[0], start: 5, end: 13});
  assert.equal(located.locations[0]!.method, 'locally_located_exact_quote');
  assert.equal(located.locations[0]!.sourceVersion.sha256, f.bundle.current.version.sha256);
  assert.deepEqual(f.raw, before, 'provider output is never rewritten');
  assert.equal(f.ledger.revision, 0, 'location alone does not apply a proposal');
  f.ledger.apply(0, located.proposal);
  assert.equal(f.ledger.factView().facts.find(f => f.key === 'place')!.value, '南阁');
});

test('missing, normalized, whitespace-changed and repeated/overlapping quotes are rejected', () => {
  for (const [source, quote] of [['甲乙', '甲丙'], ['e\u0301', '\u00e9'], ['甲 乙', '甲乙'], ['aaa', 'aa'], ['甲甲', '甲']]) {
    const f = fixture([source!]); f.raw.evidence[0]!.quote = quote!;
    assert.throws(() => locateQuotedProposal(f.raw, f.bundle, f.ledger), /unique exact quote/);
    assert.equal(f.ledger.revision, 0);
  }
});

test('explicit block identity disambiguates identical text; cross-block joining is forbidden', () => {
  const f = fixture(['青瓷灯留在南阁。', '青瓷灯留在南阁。']);
  f.raw.evidence[0]!.blockIndex = 1;
  assert.equal(locateQuotedProposal(f.raw, f.bundle, f.ledger).proposal.evidence[0]!.blockIndex, 1);
  const g = fixture(['青瓷灯', '留在南阁。']);
  assert.throws(() => locateQuotedProposal(g.raw, g.bundle, g.ledger), /unique exact quote/);
});

test('quote protocol rejects coordinate fields, invalid decisions and invalid source identities', () => {
  for (const patch of [{start: 0, end: 8}, {sessionId: 'other'}, {seq: 1}, {blockIndex: 9}, {blockIndex: -1}, {quote: ''}]) {
    const f = fixture(); Object.assign(f.raw.evidence[0]!, patch);
    assert.throws(() => locateQuotedProposal(f.raw, f.bundle, f.ledger));
  }
  const f = fixture(); Object.assign(f.raw.decision, {unexpected: true});
  assert.throws(() => locateQuotedProposal(f.raw, f.bundle, f.ledger));
});

test('in-place source drift fails even when the original quote remains unchanged', () => {
  const f = fixture();
  f.events[0]!.time++;
  assert.throws(() => locateQuotedProposal(f.raw, f.bundle, f.ledger), /stale source material/);
});

test('a changed supplied block cannot turn a repeated original quote into a unique one', () => {
  const f = fixture(['青瓷灯留在南阁。青瓷灯留在南阁。']);
  const block = f.bundle.current.event.data.content[0]!;
  assert.equal(block.type, 'text');
  block.text = '青瓷灯留在南阁。';
  assert.throws(() => locateQuotedProposal(f.raw, f.bundle, f.ledger), /supplied quote block differs/);
});

test('unsupplied older sources and supplied future sources cannot be quoted', () => {
  const f = fixture();
  f.events.push({...structuredClone(f.events[0]!), seq: 1});
  const now = materialBundle(f.ledger, 1, []);
  assert.throws(() => locateQuotedProposal(f.raw, now, f.ledger), /not supplied/);
  const selected = materialBundle(f.ledger, 1, originalMaterials(f.ledger, 0));
  assert.equal(locateQuotedProposal(f.raw, selected, f.ledger).proposal.evidence[0]!.seq, 0);
  const future = materialBundle(f.ledger, 0, originalMaterials(f.ledger, 1).filter(o => o.seq === 1));
  const rawFuture = {...f.raw, evidence: f.raw.evidence.map(e => ({...e, seq: 1}))};
  assert.throws(() => locateQuotedProposal(rawFuture, future, f.ledger), /not supplied/);
});

test('bad later evidence rejects the whole proposal without partial ledger writes', () => {
  const f = fixture(); f.raw.evidence.push({...f.raw.evidence[0]!, quote: '不存在'});
  assert.throws(() => locateQuotedProposal(f.raw, f.bundle, f.ledger));
  assert.equal(f.ledger.history().length, 0);
});

test('legacy invalid offsets still fail; explicit quote-only diagnostic projection locates archived wording', () => {
  const source = '这次都是虚构练习。我叫栖禾，你叫大肥鱼，咱们是平等的普通朋友。替晚舟约的八音盒调音在周三下午两点，桥西工坊见。';
  const f = fixture([source]); const quote = '替晚舟约的八音盒调音在周三下午两点，桥西工坊见。';
  const legacy = {decision: f.raw.decision, evidence: [{sessionId: f.ledger.sessionId, seq: 0, blockIndex: 0, quote, start: 37, end: 62}]};
  assert.throws(() => proposalFromMaterial(legacy, f.bundle));
  assert.throws(() => locateQuotedProposal(legacy, f.bundle, f.ledger), /field/);
  const projected = {decision: legacy.decision, evidence: legacy.evidence.map(({start, end, ...e}) => e)};
  const located = locateQuotedProposal(projected, f.bundle, f.ledger);
  assert.deepEqual(located.proposal.evidence.map(e => [e.start, e.end]), [[31, 55]]);
  assert.equal(f.ledger.revision, 0, 'this is a diagnostic, not acceptance of the old live run');
});
