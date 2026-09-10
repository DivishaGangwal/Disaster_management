/**
 * LINK_RECEIPT, END TO END.
 *
 * The receipt was already being built, sent, ingested, stored and relayed
 * onward -- and read by nothing. `linkReceiptCount` was initialised to zero and
 * incremented nowhere, and no caller consumed `forPacketId`, so the sender was
 * handed the one fact that could correct its custody and discarded it. It then
 * credited the peer as a holder purely on write success, which a rejection
 * could never undo.
 *
 * These assert the loop is closed: the receipt arrives, moves custody, and is
 * what makes a holder.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  EmergencyCategory,
  LocationSource,
  Mobility,
  ReplyCapability,
  Severity,
  SourceClass,
} from '@dsm/contracts';
import { buildSosCreate, toEpochS } from '@dsm/codec';
import { Scenario } from './scenario.js';

const REGION = 'IN-DEMO-01';

function twoLinkedNodes() {
  const scenario = new Scenario(REGION, { latencyMs: 10, seed: 21 });
  scenario.addNode({ name: 'a', nodeToken: 'aaaa0001', sourceId: '1111111111111111', role: 'general-public', latE7: 285355000, lonE7: 771234000 });
  scenario.addNode({ name: 'b', nodeToken: 'bbbb0002', sourceId: '2222222222222222', role: 'general-public', latE7: 285360000, lonE7: 771240000 });
  scenario.link('a', 'b');
  return scenario;
}

function sosOn(scenario: Scenario, nodeName: string, incidentId: string) {
  const node = scenario.node(nodeName);
  return buildSosCreate(
    { sourceId: node.spec.sourceId, sourceClass: SourceClass.GENERAL_PUBLIC, nowS: toEpochS(scenario.medium.clockMs) },
    {
      incidentId,
      category: EmergencyCategory.TRAPPED,
      severity: Severity.LIFE_CRITICAL,
      peopleTotal: 2,
      mobility: Mobility.IMMOBILE,
      location: { source: LocationSource.FRESH_GNSS, latE7: 285355000, lonE7: 771234000, accuracyM: 10, ageS: 5 },
      replyCapabilities: ReplyCapability.TIER1_BLE,
    },
  );
}

test("a peer's LINK_RECEIPT reaches the sender's custody record", async () => {
  const scenario = twoLinkedNodes();
  await scenario.startAll();
  const sos = sosOn(scenario, 'a', 'INC-R1');
  await scenario.node('a').engine.createLocal(sos, 'INC-R1');
  await scenario.gossip(5, 300);

  const custody = await scenario.node('a').engine.packets.getCustody(sos.packetId);
  assert.ok(custody, 'the sender must still hold custody of its own SOS');
  assert.ok(custody!.linkReceiptCount > 0, 'the receipt must be counted, not discarded');
  assert.ok(
    custody!.knownHolders.includes('bbbb0002'),
    'the receipt is what confirms the peer as a holder',
  );
  await scenario.stopAll();
});

test('the receipt is applied by the sender, and the packet still reaches the peer', async () => {
  const scenario = twoLinkedNodes();
  await scenario.startAll();
  const sos = sosOn(scenario, 'a', 'INC-R2');
  await scenario.node('a').engine.createLocal(sos, 'INC-R2');
  await scenario.gossip(5, 300);

  const applied = scenario
    .node('a')
    .engine.events.recent(5000)
    .filter((event) => event.name === 'receipt-applied');
  assert.ok(applied.length > 0, 'the sender must emit receipt-applied at least once');

  assert.ok(await scenario.node('b').engine.packets.get(sos.packetId), 'b must actually hold the SOS');
  await scenario.stopAll();
});

test('an offer is recorded as an offer, not as a delivery', async () => {
  const scenario = twoLinkedNodes();
  await scenario.startAll();
  const sos = sosOn(scenario, 'a', 'INC-R3');
  await scenario.node('a').engine.createLocal(sos, 'INC-R3');
  await scenario.gossip(5, 300);

  const offered = scenario
    .node('a')
    .engine.events.recent(5000)
    .filter((event) => event.name === 'record-offered');
  assert.ok(offered.length > 0, 'writing a record must be logged as an offer');
  await scenario.stopAll();
});
