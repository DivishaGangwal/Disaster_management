/**
 * PREPARED PHRASES -- the low-bandwidth answer to a multilingual note.
 *
 * WHY AN ID AND NOT TEXT: `preparedPhraseId` is wire field 10 of SOS_CREATE and
 * costs TWO BYTES. The same sentence as `shortNote` costs roughly 20 bytes in
 * English and 60 in Devanagari, against a 180-byte payload shared with the
 * location, the counts and the language tag. On a link where every record must
 * fit one 244-byte GATT write, that difference is the difference between a note
 * surviving and a note being trimmed away.
 *
 * AND IT TRAVELS BETTER THAN TEXT: the id is language-neutral. A responder whose
 * phone is set to Marathi reads a phrase raised on an English handset in
 * MARATHI, because each device renders the id from its own copy of this table.
 * Free text can only ever arrive in the language it was typed in.
 *
 * IDS ARE PROTOCOL VOCABULARY. They go out on the air and other devices resolve
 * them locally, so an id's MEANING MUST NEVER CHANGE once shipped -- a handset
 * running an older build would render the old sentence for the new id. Add new
 * phrases at the end; never renumber, never repurpose.
 *
 * TRANSLATION PROVENANCE: the Hindi and Marathi strings below were authored
 * alongside the feature and have NOT been reviewed by a native speaker. They are
 * short, standard emergency phrasings, but they are going in front of people in
 * an emergency -- have them checked before any real deployment.
 *
 * This table belongs with the app for now because the mobile client is the only
 * thing that renders phrases. When the authority console needs to show them too
 * it should move into a content pack, beside the other region vocabulary.
 */

/** Language tags this table carries. Falls back to `en` for anything else. */
export type PhraseLanguage = 'en' | 'hi' | 'mr';

export interface PreparedPhrase {
  /** Wire value. Frozen once shipped. */
  readonly id: number;
  readonly text: Readonly<Record<PhraseLanguage, string>>;
}

export const preparedPhrases: readonly PreparedPhrase[] = [
  { id: 0, text: { en: 'Need immediate rescue', hi: 'तुरंत बचाव चाहिए', mr: 'तातडीने मदत हवी' } },
  { id: 1, text: { en: 'Trapped under debris', hi: 'मलबे में दबे हैं', mr: 'ढिगाऱ्याखाली अडकलो आहोत' } },
  { id: 2, text: { en: 'Need medical help', hi: 'चिकित्सा सहायता चाहिए', mr: 'वैद्यकीय मदत हवी' } },
  { id: 3, text: { en: 'Water rising fast', hi: 'पानी तेजी से बढ़ रहा है', mr: 'पाणी झपाट्याने वाढत आहे' } },
  { id: 4, text: { en: 'Building unstable', hi: 'इमारत असुरक्षित है', mr: 'इमारत असुरक्षित आहे' } },
  { id: 5, text: { en: 'Fire spreading', hi: 'आग फैल रही है', mr: 'आग पसरत आहे' } },
  { id: 6, text: { en: 'Children with us', hi: 'हमारे साथ बच्चे हैं', mr: 'आमच्यासोबत मुले आहेत' } },
  { id: 7, text: { en: 'Cannot move', hi: 'हिल नहीं सकते', mr: 'हलू शकत नाही' } },
  { id: 8, text: { en: 'Gas leak detected', hi: 'गैस रिसाव है', mr: 'गॅस गळती आहे' } },
  { id: 9, text: { en: 'Safe but need supplies', hi: 'सुरक्षित हैं, सामान चाहिए', mr: 'सुरक्षित आहोत, सामान हवे' } },
];

/** Highest id in this table. The schema bound is deliberately wider (see PREPARED_PHRASE_MAX_ID). */
export const PREPARED_PHRASE_COUNT = preparedPhrases.length;

const BY_ID = new Map(preparedPhrases.map((phrase) => [phrase.id, phrase]));

function normalise(language: string | undefined): PhraseLanguage {
  return language === 'hi' || language === 'mr' ? language : 'en';
}

/**
 * Renders a phrase id in the READER's language.
 *
 * Returns undefined for an id this build does not know, which is the expected
 * outcome when a newer handset raises a phrase added after this one shipped --
 * the caller should fall back to the free-text note rather than invent a label.
 */
export function preparedPhraseText(id: number | undefined, language: string | undefined): string | undefined {
  if (id === undefined) return undefined;
  const phrase = BY_ID.get(id);
  if (!phrase) return undefined;
  const tag = normalise(language);
  return phrase.text[tag] || phrase.text.en;
}
