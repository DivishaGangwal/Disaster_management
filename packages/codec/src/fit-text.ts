/**
 * FITTING FREE TEXT INTO A PAYLOAD BUDGET.
 *
 * The usable length of a text field is NOT a fixed number of characters. A
 * payload has one budget (MAX_PAYLOAD_BY_CLASS, 180 bytes for an SOS) shared by
 * every field in it, so how much note fits depends on whether a location is
 * attached, how many counts are set, whether a language tag is present, and how
 * many bytes each character costs in UTF-8:
 *
 *   ASCII        1 byte per character
 *   Devanagari   3 bytes per character   (Hindi, Marathi)
 *
 * A fixed `maxLength` in the UI therefore cannot be correct for both. A cap of
 * 64 "characters" is 64 bytes of English and 192 bytes of Hindi -- and the
 * encoder throws a RangeError over budget, which in the SOS path happened
 * BEFORE validation, so the packet was never built and the SOS was never
 * created. Losing a life-critical message because the note was in Hindi is the
 * worst possible failure mode for this field.
 *
 * So: ask the encoder. `fitText` finds the longest prefix that actually
 * encodes, by binary search over CODE POINTS (never splitting a surrogate
 * pair), and trims a trailing combining mark so a Devanagari cluster is not cut
 * between a consonant and its matra.
 */

export interface FittedText<T> {
  /** What the builder produced for `text`. */
  readonly value: T;
  /** The text that actually fitted. */
  readonly text: string;
  /** True when `text` is shorter than what was asked for. */
  readonly truncated: boolean;
}

/** UTF-8 length without allocating a full encoder per call. */
const encoder = new TextEncoder();
export function utf8Length(text: string): number {
  return encoder.encode(text).length;
}

/**
 * Drops trailing combining marks.
 *
 * Cutting Devanagari between a consonant and its matra leaves a cluster that
 * renders as a broken glyph. Unicode property escapes are used where the engine
 * supports them and skipped where it does not -- a slightly ugly cut is a far
 * smaller problem than throwing.
 */
function trimTrailingMarks(text: string): string {
  try {
    return text.replace(/\p{M}+$/u, '');
  } catch {
    return text;
  }
}

/**
 * Longest prefix of `text` for which `build` succeeds.
 *
 * `build` is called with candidate text and may throw to signal "does not fit".
 * If it throws even for the empty string the error propagates: that means the
 * REST of the payload is over budget, which is a real fault and not something
 * to paper over by silently dropping the note.
 */
export function fitText<T>(text: string, build: (candidate: string) => T): FittedText<T> {
  try {
    return { value: build(text), text, truncated: false };
  } catch {
    // Over budget. Fall through and find how much does fit.
  }

  // Array.from iterates CODE POINTS, so a surrogate pair is never split.
  const points = Array.from(text);
  let low = 0;
  let high = points.length - 1; // the full length already failed
  let best: { value: T; text: string } | undefined;

  while (low <= high) {
    const mid = (low + high) >> 1;
    const candidate = trimTrailingMarks(points.slice(0, mid).join(''));
    try {
      best = { value: build(candidate), text: candidate };
      low = mid + 1;
    } catch {
      high = mid - 1;
    }
  }

  if (!best) return { value: build(''), text: '', truncated: true };
  return { value: best.value, text: best.text, truncated: true };
}
