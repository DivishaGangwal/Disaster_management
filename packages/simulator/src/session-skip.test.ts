/**
 * SESSION SKIP -- not reconnecting when there is nothing to exchange.
 *
 * A skipped contact costs nothing: the relay loop breaks before openSession,
 * so no connectGatt, no service discovery, no MTU negotiation. On real hardware
 * that setup is ~1-2s of radio time, so whether this test passes is the
 * difference between a mesh that hums and one that spends its battery
 * re-handshaking to exchange nothing.
 *
 * Two defects kept it from ever firing in an active mesh:
 *
 *  1. `lastReconciled.ours` was recorded in the MIDDLE of absorbInventory --
 *     before the packets the peer was about to push had arrived. Every session
 *     that actually moved a packet left its own skip immediately invalid.
 *  2. the test consulted queue epochs only, and LINK_RECEIPT is stored and
 *     relayed like any other packet, so both epochs move constantly. The
 *     inventory hint is what survives that churn: when two nodes store the same
 *     thing, both epochs move but both hints move identically.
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
  const scenario = new Scenario(REGION, { latencyMs: 10, seed: 33 });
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

function countEvents(scenario: Scenario, nodeName: string, name: string) {
  return scenario.node(nodeName).engine.events.recent(10_000).filter((event) => event.name === name).length;
}

test('once two peers have converged they stop opening sessions', async () => {
  const scenario = twoLinkedNodes();
  await scenario.startAll();
  const sos = sosOn(scenario, 'a', 'INC-S1');
  await scenario.node('a').engine.createLocal(sos, 'INC-S1');

  // Converge: the SOS crosses, b receipts it, a stores the receipt.
  await scenario.gossip(6, 200);
  assert.ok(await scenario.node('b').engine.packets.get(sos.packetId), 'b must hold the SOS before we measure');

  const sessionsAfterConvergence = countEvents(scenario, 'a', 'closed');

  // Nothing new happens. Every one of these advertisements should be skipped.
  await scenario.gossip(8, 200);

  const extraSessions = countEvents(scenario, 'a', 'closed') - sessionsAfterConvergence;
  assert.equal(
    extraSessions,
    0,
    `a converged mesh opened ${extraSessions} further sessions; each one is a full GATT handshake for nothing`,
  );
  assert.ok(countEvents(scenario, 'a', 'session-skipped') > 0, 'the skip must actually be firing');
  await scenario.stopAll();
});

test('a skipped peer is picked up again as soon as there IS something to send', async () => {
  const scenario = twoLinkedNodes();
  await scenario.startAll();
  await scenario.node('a').engine.createLocal(sosOn(scenario, 'a', 'INC-S2'), 'INC-S2');
  await scenario.gossip(6, 200);
  assert.ok(countEvents(scenario, 'a', 'session-skipped') > 0, 'precondition: the pair has converged');

  // A second, genuinely new SOS must break the skip and reach b.
  const second = sosOn(scenario, 'a', 'INC-S3');
  await scenario.node('a').engine.createLocal(second, 'INC-S3');
  await scenario.gossip(6, 200);

  assert.ok(
    await scenario.node('b').engine.packets.get(second.packetId),
    'the skip must never outlive a real change: b must receive the second SOS',
  );
  await scenario.stopAll();
});

test('a peer that truncated its inventory is never skipped', async () => {
  const scenario = twoLinkedNodes();
  await scenario.startAll();
  // Far more packets than one INVENTORY record can name, so b's announcement
  // truncates and a must keep reconciling with it.
  for (let i = 0; i < 30; i += 1) {
    await scenario.node('b').engine.createLocal(sosOn(scenario, 'b', `INC-T${i}`), `INC-T${i}`);
  }
  await scenario.gossip(10, 200);

  const truncated = scenario
    .node('a')
    .engine.events.recent(10_000)
    .filter((event) => event.name === 'received' && Number(event.metrics?.['truncated'] ?? 0) === 1);
  if (truncated.length > 0) {
    const skipped = scenario
      .node('a')
      .engine.events.recent(10_000)
      .filter((event) => event.name === 'session-skipped' && event.peerToken === 'bbbb0002');
    assert.equal(skipped.length, 0, 'a truncated peer never finished naming its queue and must not be skipped');
  }
  await scenario.stopAll();
});

test('two peers that received the SAME packets skip via the inventory hint', async () => {
  // The case queue epochs structurally cannot cover. b and c reconcile while
  // both are empty, then BOTH receive the same SOS (and the same relayed
  // receipts) from a. Both their epochs have moved since that reconciliation,
  // so the epoch test fails -- but they now hold identical sets, which is
  // precisely what the XOR-folded hint is comparable across nodes to detect.
  const scenario = new Scenario(REGION, { latencyMs: 10, seed: 41 });
  scenario.addNode({ name: 'a', nodeToken: 'aaaa0001', sourceId: '1111111111111111', role: 'general-public', latE7: 285355000, lonE7: 771234000 });
  scenario.addNode({ name: 'b', nodeToken: 'bbbb0002', sourceId: '2222222222222222', role: 'general-public', latE7: 285360000, lonE7: 771240000 });
  scenario.addNode({ name: 'c', nodeToken: 'cccc0003', sourceId: '3333333333333333', role: 'general-public', latE7: 285365000, lonE7: 771245000 });
  scenario.link('b', 'c');
  await scenario.startAll();
  await scenario.gossip(4, 200);

  scenario.link('a', 'b');
  scenario.link('a', 'c');
  await scenario.node('a').engine.createLocal(sosOn(scenario, 'a', 'INC-S4'), 'INC-S4');
  await scenario.gossip(8, 200);

  assert.equal(
    scenario.node('b').engine.currentInventoryHint,
    scenario.node('c').engine.currentInventoryHint,
    'two nodes holding the same packets must fold to the same hint',
  );

  for (const name of ['b', 'c']) {
    const reasons = scenario
      .node(name)
      .engine.events.recent(10_000)
      .filter((event) => event.name === 'session-skipped')
      .map((event) => event.reason);
    assert.ok(
      reasons.some((reason) => String(reason).includes('inventory hints agree')),
      `${name} must skip on the hint, which is the only signal that survives both epochs moving`,
    );
  }
  await scenario.stopAll();
});
