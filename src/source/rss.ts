// RSS/Atom source — the two roster stragglers (Forgejo via Codeberg, Obsidian's
// changelog.xml) that the GitHub API doesn't cover.
//
// Both Atom and RSS 2.0 are handled: they name everything differently, so each
// field is read through a small list of aliases rather than a per-format parser.
import { XMLParser } from "fast-xml-parser";
import { SOURCE_TIMEOUT_MS, USER_AGENT } from "../config.js";
import {
  clampNotes,
  normaliseDate,
  SourceError,
  type FetchOptions,
  type FetchResult,
  type FetchedRelease,
  type Source,
} from "./index.js";

// Attributes are kept (Atom's <link href="…"> carries the URL in one) and text
// is left unparsed, so a tag like "1.10" never becomes the number 1.1.
const OPTIONS = {
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
};

// A feed is cut into items first, each kept as source, and every item is then
// parsed on its own. Real feeds leave tags unclosed, and in one tree that puts
// a release's title or notes under its neighbour's id, where they stay: a row
// is never updated. The library's stop nodes do the cutting because they know
// that a closing tag inside CDATA or a comment is not one.
const feedParser = new XMLParser({
  ...OPTIONS,
  stopNodes: ["feed.entry", "rss.channel.item", "channel.item"],
  captureMetaData: true,
});

// An item is parsed twice, because its id and its text need different decoding.
// ext_id is what the store dedupes on, and every one already stored was read by
// a parser that leaves `&#38;` and `&nbsp;` alone: decode them and the whole
// feed comes back as news. So this parser's options do not change.
const idParser = new XMLParser(OPTIONS);

const WRAPPERS = 8;
const NOTES = ["content", "content:encoded", "description", "summary"];

// What is displayed gets numeric and HTML entities decoded, in the parser's own
// single pass and under its default expansion limits. A second pass of ours
// would turn the `&lt;` of someone's example into a tag. Notes are kept as
// source for `notesOf` to read.
const displayParser = new XMLParser({
  ...OPTIONS,
  htmlEntities: true,
  stopNodes: NOTES.map((name) => `..item.${name}`),
});

type XmlNode = Record<string, unknown>;

function isNode(v: unknown): v is XmlNode {
  return typeof v === "object" && v !== null;
}

/** A repeated element parses to an array, a lone one doesn't. Normalise. */
function asArray(v: unknown): unknown[] {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

/**
 * Flatten a node to text. Handles the three shapes fast-xml-parser produces:
 * a bare string, `{ "#text": … }` for an element with attributes, and Atom's
 * `{ "@_type": "html", "#text": … }` content elements.
 */
function text(v: unknown): string | null {
  if (typeof v === "string") return v.trim() || null;
  if (typeof v === "number") return String(v);
  if (Array.isArray(v)) return text(v[0]);
  if (isNode(v)) return text(v["#text"]);
  return null;
}

/**
 * Parse one item's source. Null when it is too malformed to read.
 *
 * The parser closes whatever is open on any closing tag, and throws once
 * nothing is. The wrappers are there for stray ones to close instead.
 */
function parseItem(parser: XMLParser, prolog: string, source: string): unknown {
  try {
    let node: unknown = parser.parse(`${prolog}${"<wrap>".repeat(WRAPPERS)}<item>${source}</item>`);
    for (let i = 0; i < WRAPPERS; i++) node = isNode(node) ? node["wrap"] : null;
    // The first: a stray <item> can follow, once ours has been closed early.
    return isNode(node) ? asArray(node["item"])[0] : null;
  } catch {
    return null;
  }
}

/**
 * Read notes from their source. Text is decoded; markup, as Atom's xhtml is and
 * as RSS sometimes leaves unescaped, is kept as written. Read as a tree it
 * loses words: the text around a `<b>` comes back without what was in it.
 */
function notesOf(v: unknown, prolog: string): string | null {
  const source = text(v);
  if (source === null) return null;
  const outsideCdata = source.replaceAll(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/g, "");
  if (!outsideCdata.includes("<")) return text(parseItem(displayParser, prolog, source));
  return source.replaceAll(/<[^<>]*>/g, "").trim() === "" ? null : source;
}

/** The first of several elements that `read` can make something of. */
function firstOf(
  node: XmlNode,
  read: (v: unknown) => string | null,
  ...keys: string[]
): string | null {
  for (const k of keys) {
    const value = read(node[k]);
    if (value !== null) return value;
  }
  return null;
}

/** First non-null value among several possible element names. */
function pick(node: XmlNode, ...keys: string[]): unknown {
  for (const k of keys) {
    if (node[k] !== undefined && node[k] !== null) return node[k];
  }
  return undefined;
}

/**
 * Extract a link. Atom puts it in `href`, preferring rel="alternate"; RSS puts
 * it in the element text.
 *
 * This is also an item's id when it has no other, so a new shape is read last:
 * ahead of the others, it would change the id of an item that already had one.
 */
function linkOf(node: XmlNode): string | null {
  const raw = pick(node, "link");
  for (const candidate of asArray(raw)) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
    if (isNode(candidate)) {
      const rel = candidate["@_rel"];
      const href = candidate["@_href"];
      if (typeof href === "string" && href.trim() && (rel === undefined || rel === "alternate")) {
        return href.trim();
      }
    }
  }
  // Fall back to any href at all, even a rel we skipped above.
  for (const candidate of asArray(raw)) {
    if (isNode(candidate)) {
      const href = candidate["@_href"];
      if (typeof href === "string" && href.trim()) return href.trim();
    }
  }
  // Last, an RSS link that carries an attribute and so parses to a node.
  for (const candidate of asArray(raw)) {
    const inner = text(candidate);
    if (inner !== null) return inner;
  }
  return null;
}

/** The URL an item's links are relative to: each xml:base builds on the last. */
function baseOf(ref: string, ...nodes: XmlNode[]): string | undefined {
  let base = URL.parse(ref)?.href;
  for (const node of nodes) {
    const own = node["@_xml:base"];
    if (typeof own === "string") base = URL.parse(own, base)?.href ?? base;
  }
  return base;
}

/**
 * Resolve a feed's link, or null if it is not a web page. Stored relative, it
 * would point at whatever host serves the dashboard.
 */
function resolveLink(href: string | null, base: string | undefined): string | null {
  const url = href === null ? null : URL.parse(href, base);
  return url?.protocol === "https:" || url?.protocol === "http:" ? url.href : null;
}

export class RssSource implements Source {
  readonly kind = "rss" as const;

  async fetch(ref: string, opts: FetchOptions = {}): Promise<FetchResult> {
    const headers: Record<string, string> = {
      accept: "application/atom+xml, application/rss+xml, application/xml;q=0.9, */*;q=0.8",
      "user-agent": USER_AGENT,
    };
    if (opts.etag) headers["if-none-match"] = opts.etag;

    const res = await fetch(ref, {
      headers,
      signal: opts.signal ?? AbortSignal.timeout(SOURCE_TIMEOUT_MS),
    });

    if (res.status === 304) {
      return { releases: [], etag: opts.etag ?? null, notModified: true };
    }
    if (!res.ok) throw new SourceError(`feed ${res.status} for ${ref}`, res.status);

    // Relative links are relative to where a redirect ended up.
    const releases = parseFeed(await res.text(), ref, res.url || ref);
    const limited = opts.limit === undefined ? releases : releases.slice(0, opts.limit);
    return { releases: limited, etag: res.headers.get("etag"), notModified: false };
  }
}

/** Exported for tests: parse a feed body into releases, newest first. */
export function parseFeed(body: string, ref: string, url = ref): FetchedRelease[] {
  // The parser does this too, before counting the offset used below.
  const xml = body.replaceAll(/\r\n?/g, "\n");
  let doc: unknown;
  try {
    // Entities the feed declares are the ones that can expand without end. The
    // limit on that is per parse, so hold the feed as a whole to it once.
    if (xml.includes("<!DOCTYPE")) idParser.parse(xml);
    doc = feedParser.parse(xml);
  } catch (err) {
    throw new SourceError(`unparseable feed at ${ref}: ${String(err)}`);
  }
  if (!isNode(doc)) throw new SourceError(`empty feed at ${ref}`);

  // Atom: <feed><entry>. RSS: <rss><channel><item>, or a bare <channel>.
  const feed = isNode(doc["feed"]) ? doc["feed"] : null;
  const rss = isNode(doc["rss"]) ? doc["rss"] : null;
  const channelRaw = (rss ?? doc)["channel"];
  const channel = isNode(channelRaw) ? channelRaw : null;

  const rawItems = feed ? asArray(feed["entry"]) : channel ? asArray(channel["item"]) : [];
  if (!feed && !channel) throw new SourceError(`not an RSS or Atom feed: ${ref}`);

  const prolog = prologOf(xml, feed ?? rss ?? channel);
  const base = baseOf(url, ...[rss, feed ?? channel].filter(isNode));
  const items = rawItems.map((item) => toFetched(item, prolog, base)).filter(isFetched);

  const skipped = rawItems.length - items.length;
  if (skipped > 0) {
    console.warn(`[source] ${ref}: skipped ${skipped} of ${rawItems.length} items it could not identify`);
  }

  // Feeds are conventionally newest-first but not required to be. Sort so
  // backfill's "last N" takes the newest N, not whatever happened to be on top.
  return items.toSorted((a, b) => {
    if (a.published_at === b.published_at) return 0;
    if (a.published_at === null) return 1;
    if (b.published_at === null) return -1;
    return a.published_at < b.published_at ? 1 : -1;
  });
}

function isFetched(r: FetchedRelease | null): r is FetchedRelease {
  return r !== null;
}

/** What precedes the root element, if it declares entities the items may use. */
function prologOf(xml: string, root: XmlNode | null): string {
  const meta: unknown = root && Reflect.get(root, XMLParser.getMetaDataSymbol().valueOf());
  const start = isNode(meta) ? meta["startIndex"] : 0;
  const prolog = typeof start === "number" ? xml.slice(0, start) : "";
  return prolog.includes("<!DOCTYPE") ? prolog : "";
}

/**
 * guid/id is the stable identifier; the link is the only fallback that stays
 * constant across re-fetches. A title would change when upstream edits it.
 * The link is as written: resolving it would change the id.
 */
function idOf(item: XmlNode): string | null {
  return text(pick(item, "guid", "id")) ?? linkOf(item);
}

function toFetched(item: unknown, prolog: string, base: string | undefined): FetchedRelease | null {
  const source = text(item);
  if (source === null) return null;
  const raw = parseItem(idParser, prolog, source);
  const display = parseItem(displayParser, prolog, source);
  // Stray tags in the notes can defeat the first, and notes that never close
  // the second. What the first makes of notes has words missing, so when it
  // stands in for the second the notes are left out.
  const shown = isNode(display) ? display : raw;
  if (!isNode(shown)) return null;

  // `shown` only for an item whose id `raw` cannot reach past a stray tag.
  const extId = (isNode(raw) ? idOf(raw) : null) ?? idOf(shown);
  if (!extId) return null;

  const title = text(shown["title"]);
  const published = firstOf(
    shown,
    (v) => normaliseDate(text(v)),
    "published",
    "pubDate",
    "updated",
    "dc:date",
  );
  const notes = isNode(display) ? firstOf(display, (v) => notesOf(v, prolog), ...NOTES) : null;

  return {
    ext_id: extId,
    // Feeds have no tag field; the title is the version string in practice
    // ("v1.2.3", "Forgejo v13.0.1"), which is what the dashboard shows.
    tag: title,
    title,
    url: resolveLink(linkOf(shown), baseOf(base ?? "", ...[item].filter(isNode))),
    notes: clampNotes(notes),
    published_at: published,
  };
}
