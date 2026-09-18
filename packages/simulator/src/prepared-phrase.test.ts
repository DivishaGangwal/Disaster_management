/**
 * PREPARED PHRASES ACROSS THE MESH.
 *
 * `preparedPhraseId` is two bytes of wire and is LANGUAGE-NEUTRAL: each device
 * renders it from its own table, so a phrase raised on a Hindi handset reads in
 * Marathi on a Marathi one. Free text can only ever arrive in the language it
 * was typed in, and costs 20-60 bytes of a 180-byte payload to do it.
 *
 * It had a wire key (SOS_CREATE field 10) and a payload type, and was sent by
 * nothing, validated by nothing and rendered by nothing.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { EmergencyCategory, LocationSource, Mobility, ReplyCapability, Severity, SourceClass } from '@dsm/contracts';
import { buildSosCreate, toEpochS } from '@dsm/codec';
import { Scenario } from './scenario.js';

const REGION = 'IN-DEMO-01';

function victimAndResponder() {
  const scenario = new Scenario(REGION, { latencyMs: 10, seed: 3 });
  scenario.addNode({ name: 'victim', nodeToken: 'aaaa0001', sourceId: '1111111111111111', role: 'general-public', latE7: 190760000, lonE7: 728777000 });
  scenario.addNode({ name: 'responder', nodeToken: 'bbbb0002', sourceId: '2222222222222222', role: 'responder', latE7: 190761000, lonE7: 728778000 });
  scenario.link('victim', 'responder');
  return scenario;
}

function sos(scenario: Scenario, incidentId: string, extra: Record<string, unknown>) {
  return buildSosCreate(
    { sourceId: '1111111111111111', sourceClass: SourceClass.GENERAL_PUBLIC, nowS: toEpochS(scenario.medium.clockMs) },
    {
      incidentId,
      category: EmergencyCategory.TRAPPED,
      severity: Severity.LIFE_CRITICAL,
      peopleTotal: 3,
      injured: 1,
      mobility: Mobility.IMMOBILE,
      location: { source: LocationSource.FRESH_GNSS, latE7: 190760000, lonE7: 728777000, accuracyM: 15, ageS: 6 },
      replyCapabilities: ReplyCapability.TIER1_BLE,
      language: 'hi',
      ...extra,
    },
  );
}

test('a prepared phrase reaches the responder incident view', async () => {
  const scenario = victimAndResponder();
  await scenario.startAll();
  const packet = sos(scenario, 'INC-P1', { preparedPhraseId: 1 });
  await scenario.node('victim').engine.createLocal(packet, 'INC-P1');
  await scenario.gossip(6, 200);

  const view = scenario.node('responder').engine.incidents.view('INC-P1');
  assert.ok(view, 'the responder must see the incident');
  assert.equal(view!.preparedPhraseId, 1, 'the phrase id must survive the mesh intact');
  await scenario.stopAll();
});

test('the phrase id costs far less payload than the sentence it stands for', async () => {
  const scenario = victimAndResponder();
  const byId = sos(scenario, 'INC-P2', { preparedPhraseId: 1 });
  const byText = sos(scenario, 'INC-P2', { shortNote: 'मलबे में दबे हैं' });

  assert.ok(
    byId.payloadBytes < byText.payloadBytes - 30,
    `a phrase id (${byId.payloadBytes}B) must be far cheaper than the Devanagari sentence (${byText.payloadBytes}B)`,
  );
});

test('a phrase id this build cannot render is still ACCEPTED and relayed', async () => {
  // Forward compatibility: a newer handset may raise an id we have no label
  // for. Rejecting a life-critical packet over an unknown label would be the
  // wrong trade -- store it, relay it, and fall back to the free-text note for
  // display.
  const scenario = victimAndResponder();
  await scenario.startAll();
  const packet = sos(scenario, 'INC-P3', { preparedPhraseId: 200, shortNote: 'fallback text' });
  const result = await scenario.node('victim').engine.createLocal(packet, 'INC-P3');
  assert.equal(result.accepted, true, 'an unknown phrase id must not fail validation');

  await scenario.gossip(6, 200);
  assert.ok(
    await scenario.node('responder').engine.packets.get(packet.packetId),
    'and the packet must still cross the mesh',
  );
  const view = scenario.node('responder').engine.incidents.view('INC-P3');
  assert.equal(view!.preparedPhraseId, 200, 'the unrenderable id is preserved, not dropped');
  assert.equal(view!.shortNote, 'fallback text', 'the free-text note remains as the display fallback');
  await scenario.stopAll();
});

test('a phrase id outside the accepted range is rejected', async () => {
  const scenario = victimAndResponder();
  await scenario.startAll();
  const packet = sos(scenario, 'INC-P4', { preparedPhraseId: 9999 });
  const result = await scenario.node('victim').engine.createLocal(packet, 'INC-P4');
  assert.equal(result.accepted, false, 'an out-of-range id must fail the schema gate');
  await scenario.stopAll();
});
