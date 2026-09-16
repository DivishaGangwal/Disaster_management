/**
 * A RELAYING PHONE MUST ADVERTISE WHAT IT NOW CARRIES.
 *
 * Receiving a packet over the radio changed queueEpoch and inventoryHint in
 * memory and left the on-air advertisement untouched -- a controller repeats the
 * last bytes it was given. Neighbours saw the old epoch and hint and skipped the
 * contact. When the neighbour held the lower token, and so was the one expected
 * to dial, nobody dialled: the hop waited for SESSION.FORCED_RESYNC_MS (30s).
 * Tokens are random, so that was roughly half of all relay hops.
 *
 * Uses Scenario.beacon(), which advertises the way a handset does. gossip()
 * republishes every node on every step and hid this entirely.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { EmergencyCategory, LocationSource, Mobility, ReplyCapability, SESSION, Severity, SourceClass } from '@dsm/contracts';
import { buildSosCreate, toEpochS } from '@dsm/codec';
import { Scenario } from './scenario.js';

test('the second hop does not wait for the forced resync when the relay holds the higher token', async () => {
  const scenario = new Scenario('IN-DEMO-01', { latencyMs: 10, seed: 29 });
  // B is the relay and holds the HIGHEST token, so for the B-C pair C must dial.
  scenario.addNode({ name: 'a', nodeToken: 'aaaa0001', sourceId: '1111111111111111', role: 'general-public' });
  scenario.addNode({ name: 'b', nodeToken: 'cccc0003', sourceId: '2222222222222222', role: 'general-public' });
  scenario.addNode({ name: 'c', nodeToken: 'bbbb0002', sourceId: '3333333333333333', role: 'responder' });
  scenario.link('a', 'b');
  scenario.link('b', 'c');
  await scenario.startAll();
  await scenario.beacon(3, 1000); // first contact, so every pair has reconciled once

  const sos = buildSosCreate(
    { sourceId: '1111111111111111', sourceClass: SourceClass.GENERAL_PUBLIC, nowS: toEpochS(scenario.medium.clockMs) },
    {
      incidentId: 'INC-ADV',
      category: EmergencyCategory.TRAPPED,
      severity: Severity.LIFE_CRITICAL,
      peopleTotal: 2,
      mobility: Mobility.IMMOBILE,
      location: { source: LocationSource.FRESH_GNSS, latE7: 190760000, lonE7: 728777000, accuracyM: 10, ageS: 5 },
      replyCapabilities: ReplyCapability.TIER1_BLE,
    },
  );
  await scenario.node('a').engine.createLocal(sos, 'INC-ADV');
  await scenario.node('a').relay.refreshAdvertisement(); // what saveSos() does

  const budgetSeconds = 5;
  let deliveredAt: number | undefined;
  for (let second = 1; second <= budgetSeconds; second += 1) {
    await scenario.beacon(1, 1000);
    if (await scenario.node('c').engine.packets.get(sos.packetId)) {
      deliveredAt = second;
      break;
    }
  }

  assert.ok(
    deliveredAt !== undefined,
    `c did not receive the SOS within ${budgetSeconds}s; the relay is still advertising a stale queue ` +
      `and the hop is waiting for the ${SESSION.FORCED_RESYNC_MS / 1000}s forced resync`,
  );
  await scenario.stopAll();
});
