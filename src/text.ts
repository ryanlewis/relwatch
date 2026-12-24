// Making upstream text safe to cut and to put on one line, and counts readable.
//
// JavaScript strings are UTF-16, so slice() will cut an emoji in half and leave
// a lone surrogate. Nothing throws: it turns into U+FFFD on the way out, or an
// API rejects the request that carries it.

const utf8 = new TextEncoder();

export function byteLength(s: string): number {
  return utf8.encode(s).length;
}

/** "1 app", "2 apps". For nouns that only take an s. */
export function counted(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** Truncate to a UTF-8 byte budget. */
export function clampBytes(s: string, max: number): string {
  if (byteLength(s) <= max) return s;
  // encodeInto stops before a code point that doesn't fit whole, and reports
  // how much of the source it consumed.
  return s.slice(0, utf8.encodeInto(s, new Uint8Array(max)).read);
}

/** Truncate to a length in UTF-16 code units, which is what `.length` counts. */
export function clampChars(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

// Everything Unicode says renders as nothing: bidi controls, zero-width
// characters, fillers, tags. They reorder what a person sees, or carry text only
// a model reads. The joiners and the emoji selectors stay, because emoji and
// some scripts are spelled with them, but no more than two in a row: a longer
// run spells nothing, and is somewhere to hide a message.
const INVISIBLE =
  /(?![\uFE0E\uFE0F\u200C\u200D])[\p{Default_Ignorable_Code_Point}\uFFF9-\uFFFB]/gu;
const JOINER_RUN = /(?<=[\uFE0E\uFE0F\u200C\u200D]{2})[\uFE0E\uFE0F\u200C\u200D]+/g;

/**
 * Upstream text for a line-based format: one line, and nothing in it that a
 * reader cannot see. A newline would let it write lines of its own.
 *
 * Control characters collapse to a space along with the whitespace. A terminal
 * obeys an ESC or a C1 byte wherever it finds one, and several of the others,
 * U+0085 among them, are line breaks to some readers though \s leaves them out.
 */
export function oneLine(s: string): string {
  return s
    .replaceAll(INVISIBLE, "")
    .replaceAll(JOINER_RUN, "")
    .replaceAll(/[\s\p{Cc}]+/gu, " ")
    .trim();
}
