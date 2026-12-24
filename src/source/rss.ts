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

// Each feed is parsed twice, because an item's id and its text need different
// decoding. ext_id is what the store dedupes on, and every one already stored
// was read by a parser that leaves `&#38;` and `&nbsp;` alone: decode them and
// the whole feed comes back as news. So this parser's options do not change.
const idParser = new XMLParser(OPTIONS);

// What is displayed gets numeric and HTML entities decoded, in the parser's own
// single pass and under its default expansion limits. A second pass of ours
// would turn the `&lt;` of someone's example into a tag. A div is kept as raw
// markup: it is how Atom wraps xhtml, and as a tree its children come back
// grouped by tag name, which files every heading apart from its list.
const displayParser = new XMLParser({ ...OPTIONS, htmlEntities: true, stopNodes: ["..div"] });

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

/** Like `text`, but reads the markup of an xhtml body too. */
function body(v: unknown): string | null {
  return text(v) ?? (isNode(v) ? text(v["div"]) : null);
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

interface ParsedFeed {
  /** Outermost first, for the xml:base each may carry. */
  parents: XmlNode[];
  items: unknown[];
}

function readFeed(parser: XMLParser, xml: string, ref: string): ParsedFeed {
  let doc: unknown;
  try {
    doc = parser.parse(xml);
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

  return { parents: [rss, feed ?? channel].filter(isNode), items: rawItems };
}

/**
 * The same feed, decoded for display. Falls back to `raw` when the two parses
 * disagree on the items: an unclosed div swallows whatever follows it, and
 * undecoded text is a smaller loss than the feed, or than one release's notes
 * under another's id.
 */
function readForDisplay(raw: ParsedFeed, xml: string, ref: string): ParsedFeed {
  try {
    const shown = readFeed(displayParser, xml, ref);
    return shown.items.length === raw.items.length ? shown : raw;
  } catch {
    return raw;
  }
}

/** Exported for tests: parse a feed body into releases, newest first. */
export function parseFeed(xml: string, ref: string, url = ref): FetchedRelease[] {
  const raw = readFeed(idParser, xml, ref);
  const shown = readForDisplay(raw, xml, ref);
  const base = baseOf(url, ...shown.parents);

  const items = raw.items.map((item, i) => toFetched(item, shown.items[i], base)).filter(isFetched);

  const skipped = raw.items.length - items.length;
  if (skipped > 0) {
    console.warn(`[source] ${ref}: skipped ${skipped} of ${raw.items.length} items with no id or link`);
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

/** `raw` gives the id and nothing else; everything displayed is from `shown`. */
function toFetched(raw: unknown, shown: unknown, base: string | undefined): FetchedRelease | null {
  if (!isNode(raw) || !isNode(shown)) return null;
  // guid/id is the stable identifier; the link is the only fallback that stays
  // constant across re-fetches. A title would change when upstream edits it.
  // As written, unresolved: resolving it would change the id.
  const extId = text(pick(raw, "guid", "id")) ?? linkOf(raw);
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
  const notes = clampNotes(
    firstOf(shown, body, "content", "content:encoded", "description", "summary"),
  );

  return {
    ext_id: extId,
    // Feeds have no tag field; the title is the version string in practice
    // ("v1.2.3", "Forgejo v13.0.1"), which is what the dashboard shows.
    tag: title,
    title,
    url: resolveLink(linkOf(shown), baseOf(base ?? "", shown)),
    notes,
    published_at: published,
  };
}
