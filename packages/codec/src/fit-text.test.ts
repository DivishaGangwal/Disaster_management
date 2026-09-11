/**
 * FITTING FREE TEXT -- and the SOS that used to be lost because of it.
 *
 * The composer capped its note with maxLength={64}, which counts UTF-16 units.
 * Devanagari costs THREE bytes per character in UTF-8, so 64 "characters" of
 * Hindi or Marathi is up to 192 bytes against a 180-byte payload budget. The
 * encoder threw a RangeError, and in the SOS path that throw happened inside
 * the builder -- before validation, before custody, before anything -- so the
 * user got "SOS not saved" and the message was never created at all.
 *
 * Two of the three languages that screen offers are written in Devanagari.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { Severity, SourceClass } from '@dsm/contracts';

import { buildSosCreate } from './builders.js';
import { fitText, utf8Length } from './fit-text.js';
import { toEpochS } from './packet-codec.js';

const ctx = {
  sourceId: 'a1b2c3d4e5f60718',
  sourceClass: SourceClass.GENERAL_PUBLIC,
  nowS: toEpochS(Date.UTC(2025, 5, 1)),
};

/** A realistic full SOS: location, all the counts, a language tag. */
function sosWithNote(note: string) {
  return buildSosCreate(ctx, {
    incidentId: 'INC-M9XY12Z-1a2b3c4d',
    category: 1,
    severity: Severity.LIFE_CRITICAL,
    peopleTotal: 4,
    injured: 2,
    children: 1,
    mobility: 2,
    location: { source: 1, latE7: 190760000, lonE7: 728777000, accuracyM: 25, ageS: 8 },
    replyCapabilities: 1,
    language: 'hi',
    ...(note ? { shortNote: note } : {}),
  });
}

test('a note that fits is passed through untouched', () => {
  const fitted = fitText('Trapped on 2nd floor', sosWithNote);
  assert.equal(fitted.truncated, false);
  assert.equal(fitted.text, 'Trapped on 2nd floor');
});

test('a Devanagari note that used to destroy the SOS now merely shortens it', () => {
  const hindi = 'हम दूसरी मंजिल पर फंसे हैं मदद चाहिए जल्दी आइए पानी बढ़ रहा है';
  // It is not the note ALONE that overflows -- it is the note plus the rest of
  // the payload. That is exactly why a fixed character cap cannot be right.
  assert.ok(utf8Length(hindi) > hindi.length * 2, 'precondition: Devanagari costs ~3 bytes a character');
  assert.ok(hindi.length < 64, 'precondition: the old maxLength={64} would have ALLOWED this note');
  assert.throws(() => sosWithNote(hindi), 'precondition: the raw builder still refuses it');

  const fitted = fitText(hindi, sosWithNote);
  assert.equal(fitted.truncated, true);
  assert.ok(fitted.text.length > 0, 'some of the note must survive');
  assert.ok(hindi.startsWith(fitted.text.replace(/\s+$/, '')), 'what survives must be a prefix of what was typed');
  assert.ok(fitted.value.totalBytes > 0, 'and a packet must actually be produced');
});

test('Marathi behaves the same way', () => {
  const marathi = 'आम्ही दुसऱ्या मजल्यावर अडकलो आहोत कृपया लवकर मदत पाठवा पाणी वाढत आहे';
  const fitted = fitText(marathi, sosWithNote);
  assert.equal(fitted.truncated, true);
  assert.ok(fitted.value.totalBytes > 0);
});

test('the fitted note is always the largest one that encodes', () => {
  const fitted = fitText('x'.repeat(400), sosWithNote);
  assert.equal(fitted.truncated, true);
  // One more character must not fit, or the search stopped early.
  assert.throws(() => sosWithNote(`${fitted.text}x`), 'the search must find the LARGEST fitting prefix');
});

test('a surrogate pair is never split', () => {
  // Each emoji is one code point stored as two UTF-16 units and 4 UTF-8 bytes.
  const fitted = fitText('🚨'.repeat(200), sosWithNote);
  assert.equal(fitted.truncated, true);
  assert.ok(!/[\uD800-\uDBFF]$/.test(fitted.text), 'must not end on a lone high surrogate');
  assert.equal([...fitted.text].every((ch) => ch === '🚨'), true, 'every survivor must be a whole code point');
});

test('a trailing combining mark is trimmed rather than left dangling', () => {
  // U+0947 DEVANAGARI VOWEL SIGN E is a combining mark; cutting before its
  // consonant would render as a broken cluster.
  const text = `${'क'.repeat(80)}\u0947`;
  const fitted = fitText(text, sosWithNote);
  assert.ok(!/\p{M}$/u.test(fitted.text), 'the fitted text must not end on a combining mark');
});

test('an over-budget payload with NO note still raises, rather than failing silently', () => {
  // Nothing to trim: the rest of the payload is what does not fit. That is a
  // real fault and must not be hidden by dropping the note.
  assert.throws(() => fitText('anything', () => {
    throw new RangeError('encoded payload 999B exceeds limit 180B');
  }));
});
