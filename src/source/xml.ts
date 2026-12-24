// Cutting a feed into its items, ahead of the XML parser.
//
// Real feeds leave tags unclosed. In one tree that puts a release's title or
// notes under its neighbour's id, where they stay, since a row is never
// updated. So items are cut out as source and parsed one at a time.
//
// The parser's own stop nodes could cut them, but on an unclosed tag they go on
// to the next one and search the rest of the feed again, which made 200 KB of
// `<` take half a minute. Here a token that never ends is an error at once, so
// everything is read once, and nothing the parser gets has one in it.
// Tags that would slow the parser itself are refused here too.

// The parser goes over an element's attributes again for each run of text in
// it, and over its name for each child, so either in bulk multiplies the cost of
// the rest. Real feeds stay under 10 attributes and 20 characters.
const MAX_ATTRIBUTES = 100;
const MAX_NAME_CHARS = 200;

export interface Token {
  kind: "text" | "cdata" | "open" | "close" | "empty" | "pi" | "doctype" | "comment";
  source: string;
  /** Element name, for the three kinds of tag. */
  name: string;
}

/** Index just past the next `mark`. */
function past(xml: string, mark: string, from: number): number {
  const at = xml.indexOf(mark, from);
  if (at === -1) throw new Error(`"${mark}" expected after character ${from}`);
  return at + mark.length;
}

/** Index just past a tag, whose attributes may quote a `>`. */
function pastTag(xml: string, from: number): number {
  for (let i = from; i < xml.length; i++) {
    const c = xml[i]!;
    if (c === ">") return i + 1;
    if (c === '"' || c === "'") i = past(xml, c, i + 1) - 1;
  }
  throw new Error(`tag at character ${from} never ends`);
}

/** Index just past a DOCTYPE, which nests declarations and comments. */
function pastDoctype(xml: string, from: number): number {
  let depth = 0;
  for (let i = from; i < xml.length; i++) {
    const c = xml[i]!;
    if (xml.startsWith("<!--", i)) i = past(xml, "-->", i + 4) - 1;
    else if (c === '"' || c === "'") i = past(xml, c, i + 1) - 1;
    else if (c === "<") depth++;
    else if (c === ">" && --depth === 0) return i + 1;
  }
  throw new Error("DOCTYPE never ends");
}

function checkTag(source: string, name: string): void {
  if (name.length > MAX_NAME_CHARS) {
    throw new Error(`element name too long: ${name.length} characters, limit ${MAX_NAME_CHARS}`);
  }
  // Counted by what the parser looks for, quoted or not: it finds attributes
  // inside a quoted string that has no name of its own.
  const attributes = source.match(/=\s*["']/g)?.length ?? 0;
  if (attributes > MAX_ATTRIBUTES) {
    throw new Error(`too many attributes on <${name}>: ${attributes}, limit ${MAX_ATTRIBUTES}`);
  }
}

/**
 * Split XML the way the parser does. Throws on a token that never ends, and on
 * a tag that would make the parser slow.
 */
export function* tokens(xml: string): Generator<Token> {
  let i = 0;
  while (i < xml.length) {
    const start = i;
    let kind: Token["kind"];
    let name = "";
    if (xml[i] !== "<") {
      kind = "text";
      const next = xml.indexOf("<", i);
      i = next === -1 ? xml.length : next;
    } else if (xml.startsWith("<!--", i)) {
      kind = "comment";
      i = past(xml, "-->", i + 4);
    } else if (xml.startsWith("<![", i)) {
      kind = "cdata";
      i = past(xml, "]]>", i);
    } else if (xml.startsWith("<!D", i)) {
      kind = "doctype";
      i = pastDoctype(xml, i);
    } else if (xml[i + 1] === "?") {
      kind = "pi";
      i = past(xml, "?>", i);
    } else if (xml[i + 1] === "/") {
      kind = "close";
      i = past(xml, ">", i);
      name = xml.slice(start + 2, i - 1).trim();
    } else {
      i = pastTag(xml, i + 1);
      const inner = xml.slice(start + 1, i - 1);
      kind = inner.endsWith("/") ? "empty" : "open";
      name = /^\S*/.exec(kind === "empty" ? inner.slice(0, -1) : inner)![0];
      checkTag(inner, name);
    }
    yield { kind, source: xml.slice(start, i), name };
  }
}

export interface CutFeed {
  /** The feed with each item's content replaced by its index in `items`. */
  head: string;
  items: string[];
  /** The DOCTYPE, if it declares entities that items may use. */
  doctype: string;
  /** Whether the root element was closed. */
  complete: boolean;
}

/** Throws on an item that never closes: where it was meant to end is a guess. */
export function cutItems(xml: string): CutFeed {
  const head: string[] = [];
  const items: string[] = [];
  let doctype = "";
  let root = "";
  let complete = false;
  // The item being read: its element name, content so far, and how many
  // elements of that name are open.
  let item: { name: string; source: string[]; depth: number } | null = null;

  for (const { kind, source, name } of tokens(xml)) {
    if (kind === "doctype" && !item) doctype ||= source;
    if (kind === "comment" || kind === "doctype") continue;
    // The parser ends one of these elsewhere if it holds a quote, and would
    // then read what follows as something else. An element parts text the same.
    const kept = kind === "pi" ? "<pi/>" : source;

    if (item) {
      if (name === item.name && kind === "open") item.depth++;
      if (name === item.name && kind === "close" && --item.depth === 0) {
        head.push(String(items.length), kept);
        items.push(item.source.join(""));
        item = null;
      } else {
        item.source.push(kept);
      }
      continue;
    }

    head.push(kept);
    if (kind === "open" && (name === "item" || name === "entry")) item = { name, source: [], depth: 1 };
    else if (kind === "open") root ||= name;
    if (kind === "close" ? name === root : kind === "empty" && !root) complete = true;
  }
  if (item) throw new Error(`<${item.name}> never closes`);
  return {
    head: head.join(""),
    items,
    doctype: doctype.includes("<!ENTITY") ? doctype : "",
    complete,
  };
}
