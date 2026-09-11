/**
 * EAGER PUSH -- life-critical traffic must not wait for reconciliation.
 *
 * The reconciled push cannot run until the peer's INVENTORY arrives, which is
 * two more round trips on top of a connect that already paid discovery, MTU
 * negotiation and a CCCD write. That wait is worth it for bulk traffic: it is
 * what stops us re-sending what the peer already holds. It is not worth it for
 * an SOS, which must never sit behind a bookkeeping exchange.
 *
 * Also covers the close grace: the initiator used to tear the link down the
 * instant its push loop returned, so the peer's receipts died in flight and
 * knownHolders was never populated -- which made it re-offer the same packets
 * to the same peer on every later contact.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  EmergencyCategory,
  HazardType,
  LocationSource,
  Mobility,
  ReplyCapability,
  Severity,
  SourceClass,
} from '@dsm/contracts';
import { buildHazard, buildSosCreate, toEpochS } from '@dsm/codec';
import { Scenario } from './scenario.js';

const REGION = 'IN-DEMO-01';

function twoLinkedNodes(seed: number) {
  const scenario = new Scenario(REGION, { latencyMs: 10, seed });
  scenario.addNode({ name: 'a', nodeToken: 'aaaa0001', sourceId: '1111111111111111', role: 'general-public', latE7: 190760000, lonE7: 728777000 });
  scenario.addNode({ name: 'b', nodeToken: 'bbbb0002', sourceId: '2222222222222222', role: 'general-public', latE7: 190761000, lonE7: 728778000 });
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
      location: { source: LocationSource.FRESH_GNSS, latE7: 190760000, lonE7: 728777000, accuracyM: 10, ageS: 5 },
      replyCapabilities: ReplyCapability.TIER1_BLE,
    },
  );
}

/** Event names on one node, oldest first. */
function timeline(scenario: Scenario, nodeName: string, names: ReadonlySet<string>) {
  return scenario
    .node(nodeName)
    .engine.events.recent(500)
    .filter((event) => names.has(event.name))
    .map((event) => event.name)
    .reverse();
}

test('an SOS is written to the link BEFORE the peer inventory arrives', async () => {
  const scenario = twoLinkedNodes(9);
  await scenario.startAll();
  const sos = sosOn(scenario, 'a', 'INC-E1');
  await scenario.node('a').engine.createLocal(sos, 'INC-E1');
  await scenario.gossip(6, 200);

  const order = timeline(scenario, 'a', new Set(['eager-push', 'received']));
  const eagerAt = order.indexOf('eager-push');
  const inventoryAt = order.indexOf('received');

  assert.notEqual(eagerAt, -1, 'the initiator must make an eager push');
  assert.notEqual(inventoryAt, -1, 'the peer inventory must still arrive');
  assert.ok(
    eagerAt < inventoryAt,
    'life-critical traffic must not wait for the peer inventory to be reconciled',
  );
  assert.ok(await scenario.node('b').engine.packets.get(sos.packetId), 'b must hold the SOS');
  await scenario.stopAll();
});

test('the eager push carries ONLY life-critical traffic', async () => {
  const scenario = twoLinkedNodes(11);
  await scenario.startAll();

  // A hazard is OPERATIONAL (priority 3). It must travel, but on the reconciled
  // push, so it can still be filtered against what the peer already holds.
  const hazard = buildHazard(
    { sourceId: '1111111111111111', sourceClass: SourceClass.GENERAL_PUBLIC, nowS: toEpochS(scenario.medium.clockMs) },
    'HAZ-E2',
    1,
    Severity.URGENT,
    {
      // HAZARD carries its geometry as flat latE7/lonE7, not a location object.
      hazardType: HazardType.FLOOD,
      geometryKind: 0,
      latE7: 190760000,
      lonE7: 728777000,
      radiusM: 250,
    },
  );
  await scenario.node('a').engine.createLocal(hazard, 'HAZ-E2');
  await scenario.gossip(6, 200);

  const eager = scenario
    .node('a')
    .engine.events.recent(500)
    .filter((event) => event.name === 'eager-push');
  assert.equal(eager.length, 0, 'nothing below RESPONSE_CONTROL may be pushed unreconciled');
  assert.ok(await scenario.node('b').engine.packets.get(hazard.packetId), 'the hazard must still arrive');
  await scenario.stopAll();
});

test('the receipt lands before the link closes, so the peer is never re-offered', async () => {
  const scenario = twoLinkedNodes(13);
  await scenario.startAll();
  const sos = sosOn(scenario, 'a', 'INC-E3');
  await scenario.node('a').engine.createLocal(sos, 'INC-E3');
  await scenario.gossip(8, 200);

  const custody = await scenario.node('a').engine.packets.getCustody(sos.packetId);
  assert.ok(custody, 'the sender keeps custody of its own SOS');
  assert.ok(custody!.linkReceiptCount > 0, 'the receipt must arrive before the close, not die with the link');
  assert.ok(custody!.knownHolders.includes('bbbb0002'), 'and must confirm the peer as a holder');
  assert.equal(
    custody!.copiesMade,
    1,
    `the peer must be sent the packet exactly once, not ${custody!.copiesMade} times`,
  );
  await scenario.stopAll();
});
