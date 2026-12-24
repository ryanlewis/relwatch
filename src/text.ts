// Making upstream text safe to cut and to put on one line.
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

/**
 * Collapse every run of whitespace to one space, for upstream text going into a
 * line-based format, where a newline would let it write lines of its own.
 *
 * U+0085 is named because \s leaves it out, and it is a line break to some
 * readers. U+2028 and U+2029 are already in \s.
 */
export function oneLine(s: string): string {
  return s.replaceAll(/[\s\u0085]+/g, " ").trim();
}
