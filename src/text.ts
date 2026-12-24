// Truncation that leaves a well-formed string behind.
//
// JavaScript strings are UTF-16, so slice() will cut an emoji in half and leave
// a lone surrogate. Nothing throws: it turns into U+FFFD on the way out, or an
// API rejects the request that carries it.

const utf8 = new TextEncoder();

export function byteLength(s: string): number {
  return utf8.encode(s).length;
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
