import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SOURCE_TIMEOUT_MS } from "../config.js";
import { evalWithEnv } from "../test-eval.js";
import { GitHubSource, parseRepoRef, readGitHubToken, resetGitHubTokenCache } from "./github.js";
import { parseFeed, RssSource } from "./rss.js";
import {
  clampNotes,
  deriveAppName,
  normaliseDate,
  SourceError,
  toNewRelease,
  type FetchedRelease,
} from "./index.js";

// --- fetch stubbing --------------------------------------------------------
// Sources call global fetch directly, so tests swap it out. Every test that
// does so restores it, otherwise a later test hits the network for real.
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  resetGitHubTokenCache();
});

/** What a promise rejected with. Bun types `.rejects` as sync, so it can't be awaited. */
function rejection(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => {
      throw new Error("expected a rejection");
    },
    (err: unknown) => err,
  );
}

interface StubCall {
  url: string;
  headers: Record<string, string>;
}

function stubFetch(
  responder: (url: string) => { status?: number; body?: string; headers?: Record<string, string> },
): StubCall[] {
  const calls: StubCall[] = [];
  // Explicitly typed so the parameters are contextually typed rather than cast.
  // Bun's `fetch` also carries a `preconnect` method, grafted back on below so
  // the stub satisfies `typeof fetch` without an assertion.
  const handler: (input: string | Request | URL, init?: RequestInit) => Promise<Response> = (
    input,
    init,
  ) => {
    const url = input instanceof Request ? input.url : String(input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    calls.push({ url, headers });
    const r = responder(url);
    return Promise.resolve(
      new Response(r.status === 304 ? null : (r.body ?? "[]"), {
        status: r.status ?? 200,
        headers: r.headers ?? {},
      }),
    );
  };
  globalThis.fetch = Object.assign(handler, { preconnect: realFetch.preconnect });
  return calls;
}

// --- helpers ---------------------------------------------------------------

describe("normaliseDate", () => {
  test("passes ISO through as UTC", () => {
    expect(normaliseDate("2026-07-06T10:00:00Z")).toBe("2026-07-06T10:00:00.000Z");
  });

  test("converts RFC-822, which RSS feeds use", () => {
    expect(normaliseDate("Mon, 06 Jul 2026 10:00:00 GMT")).toBe("2026-07-06T10:00:00.000Z");
  });

  test("returns null rather than an epoch for junk", () => {
    // A bogus 1970 would pin the release to the bottom of the inbox forever.
    expect(normaliseDate("not a date")).toBeNull();
    expect(normaliseDate(null)).toBeNull();
    expect(normaliseDate("")).toBeNull();
  });

  test("returns null for a year that would not sort", () => {
    // Date.parse reads "12345" as a year, and ISO writes that with a sign. The
    // store compares these as strings, where "+" comes before every digit.
    expect(normaliseDate("12345")).toBeNull();
    expect(normaliseDate("-000001-01-01T00:00:00Z")).toBeNull();
  });
});

describe("clampNotes", () => {
  test("returns null for empty or whitespace bodies", () => {
    expect(clampNotes(null)).toBeNull();
    expect(clampNotes("   \n ")).toBeNull();
  });

  test("keeps short notes verbatim and marks truncation on long ones", () => {
    expect(clampNotes("short")).toBe("short");
    const clamped = clampNotes("x".repeat(50), 10);
    expect(clamped).toStartWith("xxxxxxxxxx");
    expect(clamped).toEndWith("[… truncated]");
  });

  test("does not cut an emoji in half", () => {
    expect(clampNotes("🎉".repeat(10), 5)).toBe("🎉🎉\n\n[… truncated]");
  });
});

describe("toNewRelease", () => {
  test("carries the backfilled flag through", () => {
    const fetched = {
      ext_id: "1",
      tag: "v1",
      title: "v1",
      url: "u",
      notes: null,
      published_at: null,
    };
    expect(toNewRelease({ id: 7 }, fetched, true).backfilled).toBe(true);
    expect(toNewRelease({ id: 7 }, fetched, false).app_id).toBe(7);
  });
});

// --- GitHub ----------------------------------------------------------------

describe("parseRepoRef", () => {
  test("accepts a bare owner/repo", () => {
    expect(parseRepoRef("neovim/neovim")).toBe("neovim/neovim");
  });

  test("accepts the releases.atom URLs the Miniflux roster holds", () => {
    // This is the exact shape import-roster.ts will hand it.
    expect(parseRepoRef("https://github.com/neovim/neovim/releases.atom")).toBe("neovim/neovim");
  });

  test("accepts assorted GitHub URL shapes", () => {
    expect(parseRepoRef("https://github.com/cli/cli/releases")).toBe("cli/cli");
    expect(parseRepoRef("https://www.github.com/cli/cli.git")).toBe("cli/cli");
    expect(parseRepoRef("  /cli/cli/  ")).toBe("cli/cli");
  });

  test("rejects anything that isn't owner/repo", () => {
    expect(() => parseRepoRef("neovim")).toThrow(SourceError);
    expect(() => parseRepoRef("")).toThrow(SourceError);
    expect(() => parseRepoRef("https://github.com/")).toThrow(SourceError);
  });
});

describe("repo refs", () => {
  test.each([
    ["a/b.git/", "a/b"],
    ["a/b.git.git", "a/b"],
    ["a/b.git/releases", "a/b"],
    ["a/b /releases", "a/b"],
    ["a/releases/releases", "a/releases"],
    ["https://github.com/a/b/releases/tag/v1", "a/b"],
    ["github.com/a/b", "a/b"],
    ["a/github.com", "a/github.com"],
  ])("%s is %s, and stays so when parsed again", (ref, repo) => {
    expect(parseRepoRef(ref)).toBe(repo);
    expect(parseRepoRef(repo)).toBe(repo);
    expect(deriveAppName("github", ref)).toBe(deriveAppName("github", repo));
  });

  test("a name is never empty", () => {
    expect(deriveAppName("rss", "file:///etc/hostname")).toBe("file:///etc/hostname");
    expect(deriveAppName("github", "/ /")).toBe("/ /");
  });
});

const GH_RELEASE = {
  id: 12345,
  tag_name: "v1.2.3",
  name: "Version 1.2.3",
  html_url: "https://github.com/o/r/releases/tag/v1.2.3",
  body: "Fixed things.",
  draft: false,
  prerelease: false,
  published_at: "2026-07-06T10:00:00Z",
};

describe("GitHubSource", () => {
  test("maps a release onto ext_id = release id, not the tag", async () => {
    const source = new GitHubSource();
    stubFetch(() => ({ body: JSON.stringify([GH_RELEASE]), headers: { etag: 'W/"a"' } }));

    const result = await source.fetch("o/r", {});
    expect(result.notModified).toBe(false);
    expect(result.etag).toBe('W/"a"');
    expect(result.releases).toHaveLength(1);
    const r = result.releases[0]!;
    expect(r.ext_id).toBe("12345");
    expect(r.tag).toBe("v1.2.3");
    expect(r.title).toBe("Version 1.2.3");
    expect(r.notes).toBe("Fixed things.");
    expect(r.published_at).toBe("2026-07-06T10:00:00.000Z");
  });

  test("sends If-None-Match and reports a 304 without releases", async () => {
    const source = new GitHubSource();
    const calls = stubFetch(() => ({ status: 304 }));

    const result = await source.fetch("o/r", { etag: 'W/"cached"' });
    expect(calls[0]?.headers["if-none-match"]).toBe('W/"cached"');
    expect(result.notModified).toBe(true);
    expect(result.releases).toEqual([]);
    // The stored ETag survives a 304 — the server didn't send a new one.
    expect(result.etag).toBe('W/"cached"');
  });

  test("requests per_page and honours an explicit limit for backfill", async () => {
    const source = new GitHubSource();
    const calls = stubFetch(() => ({ body: "[]" }));
    await source.fetch("o/r", { limit: 5 });
    expect(calls[0]?.url).toContain("per_page=5");
  });

  test("drops drafts but keeps prereleases", async () => {
    const source = new GitHubSource();
    stubFetch(() => ({
      body: JSON.stringify([
        { ...GH_RELEASE, id: 1, draft: true },
        { ...GH_RELEASE, id: 2, prerelease: true },
      ]),
    }));
    const { releases } = await source.fetch("o/r", {});
    expect(releases.map((r) => r.ext_id)).toEqual(["2"]);
  });

  test("falls back to the tag for title and URL when name and html_url are absent", async () => {
    const source = new GitHubSource();
    stubFetch(() => ({ body: JSON.stringify([{ id: 9, tag_name: "v2", name: "  " }]) }));
    const { releases } = await source.fetch("o/r", {});
    expect(releases[0]?.title).toBe("v2");
    expect(releases[0]?.url).toBe("https://github.com/o/r/releases/tag/v2");
  });

  test("uses the tag as ext_id when a release somehow has no id", async () => {
    const source = new GitHubSource();
    stubFetch(() => ({ body: JSON.stringify([{ tag_name: "v3" }]) }));
    const { releases } = await source.fetch("o/r", {});
    expect(releases[0]?.ext_id).toBe("v3");
  });

  test("drops an entry with neither id nor tag rather than inventing one", async () => {
    const source = new GitHubSource();
    stubFetch(() => ({ body: JSON.stringify([{ name: "mystery" }, null, "junk"]) }));
    const { releases } = await source.fetch("o/r", {});
    expect(releases).toEqual([]);
  });

  test("falls back to created_at when a release was never published_at", async () => {
    const source = new GitHubSource();
    stubFetch(() => ({
      body: JSON.stringify([
        { id: 1, tag_name: "v1", published_at: null, created_at: "2026-01-01T00:00:00Z" },
      ]),
    }));
    const { releases } = await source.fetch("o/r", {});
    expect(releases[0]?.published_at).toBe("2026-01-01T00:00:00.000Z");
  });

  test("survives fields of the wrong type", async () => {
    stubFetch(() => ({
      body: JSON.stringify([
        { id: 1, tag_name: 7, name: 7, html_url: {}, body: [true], published_at: 12345 },
        { id: null, tag_name: "v2" },
        { id: {}, tag_name: 3 },
      ]),
    }));
    const { releases } = await new GitHubSource().fetch("o/r", {});
    expect(releases).toEqual([
      { ext_id: "1", tag: null, title: null, url: null, notes: null, published_at: null },
      {
        ext_id: "v2",
        tag: "v2",
        title: "v2",
        url: "https://github.com/o/r/releases/tag/v2",
        notes: null,
        published_at: null,
      },
    ]);
  });

  test.each(["", "<html>captive portal</html>", "[{"])("raises SourceError on a 200 that is not JSON (%j)", async (body) => {
    stubFetch(() => ({ body }));
    expect(await rejection(new GitHubSource().fetch("o/r", {}))).toBeInstanceOf(SourceError);
  });

  test("raises SourceError carrying the status on a non-2xx", async () => {
    const source = new GitHubSource();
    // A body that parses, so that only the status can be what raises.
    stubFetch(() => ({ status: 404, body: "[]" }));
    const missing = await rejection(source.fetch("o/r", {}));
    expect(missing).toBeInstanceOf(SourceError);
    expect(String(missing)).toContain("GitHub 404");

    // 403 is how the rate limit shows up; the poller logs the status.
    stubFetch(() => ({ status: 403, body: "{}" }));
    const err: unknown = await source.fetch("o/r", {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceError);
    if (err instanceof SourceError) expect(err.status).toBe(403);
  });

  test("recognises an exhausted rate limit, which arrives as a plain 403", async () => {
    const source = new GitHubSource();
    stubFetch(() => ({
      status: 403,
      body: "{}",
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1785087308" },
    }));

    const err: unknown = await source.fetch("o/r", {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceError);
    if (err instanceof SourceError) {
      // Without reading the header this is indistinguishable from a private repo.
      expect(err.rateLimited).toBe(true);
      expect(err.message).toContain("rate limit");
      expect(err.message).toContain("2026-07-26");
    }
  });

  test.each(["soon", "1e30"])("an unusable reset time (%s) keeps the rate-limit flag", async (reset) => {
    const source = new GitHubSource();
    stubFetch(() => ({
      status: 403,
      body: "{}",
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset },
    }));

    const err: unknown = await source.fetch("o/r", {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceError);
    if (err instanceof SourceError) {
      expect(err.rateLimited).toBe(true);
      expect(err.message).toContain("resets unknown");
    }
  });

  test("a 403 with quota remaining is an ordinary per-app failure", async () => {
    const source = new GitHubSource();
    stubFetch(() => ({ status: 403, body: "{}", headers: { "x-ratelimit-remaining": "42" } }));

    const err: unknown = await source.fetch("o/r", {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceError);
    if (err instanceof SourceError) expect(err.rateLimited).toBe(false);
  });

  test("treats a 429 as a rate limit too", async () => {
    const source = new GitHubSource();
    stubFetch(() => ({ status: 429, body: "{}" }));
    const err: unknown = await source.fetch("o/r", {}).catch((e: unknown) => e);
    expect(err instanceof SourceError && err.rateLimited).toBe(true);
  });

  test("raises when the body isn't an array (an error object, say)", async () => {
    stubFetch(() => ({ body: JSON.stringify({ message: "Not Found" }) }));
    expect(await rejection(new GitHubSource().fetch("o/r", {}))).toBeInstanceOf(SourceError);
  });

  test.each([
    { sent: 2, limit: 3, full: undefined },
    { sent: 3, limit: 3, full: "limit" },
    // GitHub's own maximum: asking for more gets no more.
    { sent: 100, limit: 100, full: "source" },
    { sent: 100, limit: 150, full: "source" },
    { sent: 99, limit: 150, full: undefined },
  ] as const)("says whether $sent sent for $limit asked is all there is", async ({ sent, limit, full }) => {
    // With a draft and an entry of no use among them, which GitHub counted.
    const page = Array.from({ length: sent }, (_, id) => (id === 0 ? null : { ...GH_RELEASE, id, draft: id === 1 }));
    stubFetch(() => ({ body: JSON.stringify(page) }));
    const result = await new GitHubSource().fetch("o/r", { limit });
    expect(result.releases.length).toBeLessThan(sent);
    expect(result.full).toBe(full);
  });

  test("sends no Authorization header when no token file exists", async () => {
    const calls = stubFetch(() => ({ body: "[]" }));
    await new GitHubSource().fetch("o/r", {});
    // The "no keys on disk" property: unauthenticated is the normal state.
    expect(calls[0]?.headers["authorization"]).toBeUndefined();
    expect(readGitHubToken()).toBeNull();
  });

  test("sends the token in the file", () => {
    // Dropped, nothing fails: the poller carries on at the anonymous quota.
    const dir = mkdtempSync(join(tmpdir(), "relwatch-token-test-"));
    try {
      const file = join(dir, "github-token");
      writeFileSync(file, "made-up-token\n");
      const sent = evalWithEnv(
        { RW_GITHUB_TOKEN_FILE: file },
        `import { GitHubSource } from "./source/github.ts";
         globalThis.fetch = (_url, init) => {
           console.log(new Headers(init.headers).get("authorization"));
           return Promise.resolve(new Response("[]"));
         };
         await new GitHubSource().fetch("o/r", {});`,
      );
      expect(sent).toBe("Bearer made-up-token");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- RSS / Atom ------------------------------------------------------------

const ATOM = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>codeberg.org/forgejo/forgejo releases</title>
  <entry>
    <id>https://codeberg.org/forgejo/forgejo/releases/tag/v13.0.1</id>
    <title>v13.0.1</title>
    <updated>2026-07-06T10:00:00Z</updated>
    <link rel="alternate" href="https://codeberg.org/forgejo/forgejo/releases/tag/v13.0.1"/>
    <content type="html">Bug fixes.</content>
  </entry>
  <entry>
    <id>https://codeberg.org/forgejo/forgejo/releases/tag/v13.0.0</id>
    <title>v13.0.0</title>
    <updated>2026-06-01T10:00:00Z</updated>
    <link rel="alternate" href="https://codeberg.org/forgejo/forgejo/releases/tag/v13.0.0"/>
    <content type="html">Big one.</content>
  </entry>
</feed>`;

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Obsidian Changelog</title>
    <item>
      <title>1.10.2</title>
      <guid>obsidian-1.10.2</guid>
      <link>https://obsidian.md/changelog/2026-07-06-desktop-v1.10.2/</link>
      <pubDate>Mon, 06 Jul 2026 10:00:00 GMT</pubDate>
      <description>Shiny.</description>
    </item>
  </channel>
</rss>`;

describe("parseFeed", () => {
  test("reads Atom entries", () => {
    const items = parseFeed(ATOM, "feed");
    expect(items).toHaveLength(2);
    const first = items[0]!;
    expect(first.ext_id).toBe("https://codeberg.org/forgejo/forgejo/releases/tag/v13.0.1");
    expect(first.title).toBe("v13.0.1");
    expect(first.tag).toBe("v13.0.1");
    expect(first.url).toBe("https://codeberg.org/forgejo/forgejo/releases/tag/v13.0.1");
    expect(first.notes).toBe("Bug fixes.");
    expect(first.published_at).toBe("2026-07-06T10:00:00.000Z");
  });

  test("reads RSS 2.0 items, including RFC-822 dates", () => {
    const items = parseFeed(RSS, "feed");
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.ext_id).toBe("obsidian-1.10.2");
    expect(item.url).toBe("https://obsidian.md/changelog/2026-07-06-desktop-v1.10.2/");
    expect(item.published_at).toBe("2026-07-06T10:00:00.000Z");
    expect(item.notes).toBe("Shiny.");
  });

  test("keeps a version-like title as a string, not a number", () => {
    // "1.10" parsed as a number becomes 1.1 — a wrong version on the dashboard.
    const xml = RSS.replace("<title>1.10.2</title>", "<title>1.10</title>");
    expect(parseFeed(xml, "feed")[0]?.title).toBe("1.10");
  });

  test("sorts newest first even when the feed is oldest-first", () => {
    const reversed = `<feed xmlns="http://www.w3.org/2005/Atom">
      <entry><id>old</id><title>old</title><updated>2020-01-01T00:00:00Z</updated></entry>
      <entry><id>new</id><title>new</title><updated>2026-01-01T00:00:00Z</updated></entry>
    </feed>`;
    expect(parseFeed(reversed, "feed").map((r) => r.ext_id)).toEqual(["new", "old"]);
  });

  test("sorts undated entries last rather than dropping them", () => {
    const mixed = `<feed xmlns="http://www.w3.org/2005/Atom">
      <entry><id>undated</id><title>undated</title></entry>
      <entry><id>dated</id><title>dated</title><updated>2026-01-01T00:00:00Z</updated></entry>
    </feed>`;
    expect(parseFeed(mixed, "feed").map((r) => r.ext_id)).toEqual(["dated", "undated"]);
  });

  test("falls back to the link when an item has no guid", () => {
    const noGuid = `<rss><channel><item>
      <title>x</title><link>https://example.com/x</link>
    </item></channel></rss>`;
    expect(parseFeed(noGuid, "feed")[0]?.ext_id).toBe("https://example.com/x");
  });

  test("drops an item with neither guid nor link", () => {
    const anonymous = `<rss><channel><item><title>x</title></item></channel></rss>`;
    expect(parseFeed(anonymous, "feed")).toEqual([]);
  });

  test("handles a single entry, which the parser gives as an object not an array", () => {
    const one = `<feed xmlns="http://www.w3.org/2005/Atom">
      <entry><id>a</id><title>a</title></entry></feed>`;
    expect(parseFeed(one, "feed")).toHaveLength(1);
  });

  test("reads a bare <channel> without an <rss> wrapper", () => {
    const bare = `<channel><item><guid>g</guid><title>t</title></item></channel>`;
    expect(parseFeed(bare, "feed")).toHaveLength(1);
  });

  test("prefers rel=alternate but accepts any href", () => {
    const selfOnly = `<feed xmlns="http://www.w3.org/2005/Atom"><entry>
      <id>a</id><title>a</title>
      <link rel="self" href="https://example.com/self"/>
    </entry></feed>`;
    expect(parseFeed(selfOnly, "feed")[0]?.url).toBe("https://example.com/self");

    const both = `<feed xmlns="http://www.w3.org/2005/Atom"><entry>
      <id>a</id><title>a</title>
      <link rel="self" href="https://example.com/self"/>
      <link rel="alternate" href="https://example.com/alt"/>
    </entry></feed>`;
    expect(parseFeed(both, "feed")[0]?.url).toBe("https://example.com/alt");
  });

  test("rejects XML that is neither RSS nor Atom", () => {
    expect(() => parseFeed("<html><body>nope</body></html>", "feed")).toThrow(SourceError);
  });

  test("rejects an empty body", () => {
    expect(() => parseFeed("", "feed")).toThrow(SourceError);
  });
});

const rss = (item: string) => `<rss><channel><item>${item}</item></channel></rss>`;
const atom = (entry: string, attrs = "") => `<feed ${attrs}><entry>${entry}</entry></feed>`;

describe("parseFeed — what real feeds contain", () => {
  const FEED = "https://x.test/blog/feed.xml";
  const only = (xml: string) => parseFeed(xml, FEED)[0];

  test("decodes numeric and HTML entities, once", () => {
    expect(only(rss("<guid>g</guid><title>It&#8217;s 1.0 &#x2014; new&hellip;</title>"))?.title).toBe("It’s 1.0 — new…");
    // Escaped twice upstream means the text shows an entity. Decoding twice
    // would turn someone's example markup into markup.
    expect(only(rss("<guid>g</guid><title>&amp;lt;b&amp;gt; &amp;#8217;</title>"))?.title).toBe("&lt;b&gt; &#8217;");
    // CDATA is literal by definition.
    expect(only(rss("<guid>g</guid><title><![CDATA[a &#8217; b]]></title>"))?.title).toBe("a &#8217; b");
  });

  test("still refuses a feed that expands entities without end", () => {
    const dtd = `<!DOCTYPE r [<!ENTITY big "${"z".repeat(9000)}">]>`;
    const item = `<item><guid>g</guid><title>${"&big;".repeat(2)}</title></item>`;
    // Spread over many items, since the limit has to hold for the feed.
    expect(() => parseFeed(`${dtd}<rss><channel>${item.repeat(20)}</channel></rss>`, FEED)).toThrow(SourceError);
  });

  test("keeps an item whose only identity is a link with an attribute", () => {
    const xml = `<rss><channel><item><title>t</title><link rel="x">https://x.test/a</link></item></channel></rss>`;
    expect(parseFeed(xml, FEED)[0]).toMatchObject({ ext_id: "https://x.test/a", url: "https://x.test/a" });
  });

  test("reads xhtml notes with their markup in order", () => {
    const markup = '<div xmlns="x"><h2>Fixes</h2><p>a &amp; <b>b</b></p><h2>New</h2></div>';
    expect(only(atom(`<id>i</id><content type="xhtml">${markup}</content>`))?.notes).toBe(markup);
  });

  test("notes with unescaped markup keep every word", () => {
    // Read as a tree, this is "This releasePython 3.8", which is what triage
    // would have judged the release on.
    const notes = "This release <b>drops</b> Python 3.8";
    expect(only(rss(`<guid>g</guid><description>${notes}</description>`))?.notes).toBe(notes);
    expect(only(atom(`<id>i</id><content><div>${notes}</content>`))?.notes).toBe(`<div>${notes}`);
  });

  test("tries the summary when the content is empty", () => {
    expect(only(atom('<id>i</id><content type="xhtml"><div/></content><summary>s</summary>'))?.notes).toBe("s");
    expect(only(atom("<id>i</id><content/><summary>s</summary>"))?.notes).toBe("s");
  });

  test("notes that never close lose the notes, not the release or the feed", () => {
    const xml = "<feed><entry><title>v1&#38;</title><id>1</id><content>a</entry><entry><id>2</id></entry></feed>";
    expect(parseFeed(xml, FEED)).toMatchObject([
      { ext_id: "1", title: "v1&#38;", notes: null },
      { ext_id: "2" },
    ]);
  });

  test("tags crossed between entries do not mix the entries up", () => {
    // Stored, this would stay: a row is never updated once it is in.
    const contents = ["<div>a", "x</p>", "b</div><p>"];
    const entries = contents.map(
      (c, i) => `<entry><id>${i + 1}</id><content>${c}</content><title>v${i + 1}</title></entry>`,
    );
    expect(parseFeed(`<feed>${entries.join("")}</feed>`, FEED)).toMatchObject([
      { ext_id: "1", title: "v1", notes: "<div>a" },
      { ext_id: "2", title: "v2", notes: "x</p>" },
      { ext_id: "3", title: "v3", notes: "b</div><p>" },
    ]);
  });

  test("finds an id that follows notes with an unclosed tag", () => {
    expect(only(atom("<content><div>a</content><id>1</id>"))?.ext_id).toBe("1");
    // With a link to go by it was stored under that, so it still is.
    expect(only(atom('<link href="/a"/><content><div>a</content><id>1</id>'))?.ext_id).toBe("/a");
  });

  test("reads entities the feed declares for itself", () => {
    const dtd = '<!DOCTYPE rss [<!ENTITY app "Forgejo">]>\r\n';
    const item = "<guid>&app;-1</guid><title>&app; 1</title><description>&app;</description>";
    expect(only(dtd + rss(item))).toMatchObject({ ext_id: "Forgejo-1", title: "Forgejo 1", notes: "Forgejo" });
  });

  test("a stray tag does not hand an item the id of one nested in it", () => {
    const nested = "<item><guid>2</guid></item>";
    expect(parseFeed(rss(`<guid>1</guid></p>${nested}`), FEED).map((r) => r.ext_id)).toEqual(["1"]);
  });

  test("several stray tags leave an id as it was stored", () => {
    const item = "<guid>a&#38;b</guid><description>x</p></p></p></description><title>t</title>";
    expect(only(rss(item))).toMatchObject({ ext_id: "a&#38;b", title: "t" });
  });

  test("deep nesting leaves an id as it was stored", () => {
    // The parser gives up past 100 levels, and ours must not count towards it.
    for (const depth of [90, 97]) {
      const deep = `${"<d>".repeat(depth)}x${"</d>".repeat(depth)}`;
      expect(only(rss(`<guid>a&#38;b</guid><description>${deep}</description>`))?.ext_id).toBe("a&#38;b");
      expect(only(rss(`<guid>a&#38;b</guid><title>t&#8217;</title>${deep}`))).toMatchObject({
        ext_id: "a&#38;b",
        title: "t’",
      });
    }
  });

  test("notes that mix CDATA with markup do not show the CDATA wrapper", () => {
    const item = "<guid>g</guid><description><![CDATA[<p>a</p>]]><br/><!-- c -->b</description>";
    expect(only(rss(item))?.notes).toBe("<p>a</p><br/>b");
  });

  // Parsing is synchronous, so a feed that takes seconds stops the dashboard
  // for as long, and no timeout can interrupt it. Each of these took between 5
  // and 30 seconds when some step went back over the rest of the feed for each
  // tag or item. The bound is loose: it tells seconds from milliseconds.
  const lt = "<".repeat(200_000);
  const manyAttrs = Array.from({ length: 40_000 }, (_, i) => `a${i}=""`).join(" ");
  const tiny = "<item><guid>a</guid></item>".repeat(9000);
  test.each([
    ["tags that never end", `<rss><channel><item><guid>g</guid>${lt}`],
    ["tags that end only inside quotes", rss(`<guid>g</guid><description>${lt}'>'"</description>`)],
    ["tags one parser sees and another does not", rss(`<guid>g</guid><?p '?><x a="' ?><description>${lt}'>'">`)],
    ["comments that never close, in an attribute", rss(`<guid>g</guid><description><a x="${"<!--".repeat(100_000)}">z</a></description>`)],
    ["CDATA that never closes, in an attribute", rss(`<guid>g</guid><description><a x="${"<![CDATA[".repeat(50_000)}">z</a></description>`)],
    ["a long comment beside a DOCTYPE", `<!DOCTYPE r [<!ENTITY a "b">]><!--${"x".repeat(1_000_000)}--><rss><channel>${tiny}</channel></rss>`],
    ["a long comment inside a DOCTYPE", `<!DOCTYPE r [<!ENTITY a "b"><!--${"x".repeat(1_000_000)}-->]><rss><channel>${tiny}</channel></rss>`],
    ["a long xml:base", `<feed xml:base="https://x.test/${"a".repeat(500_000)}/">${'<entry><id>1</id><link href="b"/></entry>'.repeat(5000)}</feed>`],
    // These two are quadratic inside the library, for each text or child of an
    // element. Attributes in another's quotes are ones it still finds.
    ...[
      ["an element with many attributes", `<d ${manyAttrs}>${"<b/>x".repeat(60_000)}</d>`],
      ["attributes hidden in quotes", `<d '${manyAttrs}'>${"<b/>x".repeat(60_000)}</d>`],
      ["a very long element name", `<d${"n".repeat(700_000)}>${"<b>x</b>".repeat(90_000)}</d>`],
    ].flatMap(([name, xml]) => [
      [`${name}, in an item`, rss(`<guid>g</guid>${xml}`)],
      [`${name}, around the items`, `<rss><channel>${xml}</channel></rss>`],
    ]),
    ["many attributes on the channel", `<rss><channel ${manyAttrs}>${"<b/>x".repeat(60_000)}</channel></rss>`],
  ])("is not stalled by %s", (_name, xml) => {
    const started = performance.now();
    try {
      parseFeed(xml, FEED);
    } catch (err) {
      expect(err).toBeInstanceOf(SourceError);
    }
    expect(performance.now() - started).toBeLessThan(5000);
  }, 60_000);

  test("refuses a tag no feed would have, and says so", () => {
    const attributes = (n: number) => rss(`<guid>g</guid><x ${'a="" '.repeat(n)}/>`);
    expect(parseFeed(attributes(100), FEED)).toHaveLength(1);
    expect(() => parseFeed(attributes(101), FEED)).toThrow("too many attributes");
    const name = (n: number) => rss(`<guid>g</guid><${"x".repeat(n)}/>`);
    expect(parseFeed(name(200), FEED)).toHaveLength(1);
    expect(() => parseFeed(name(201), FEED)).toThrow("name too long");
  });

  test("an item nested in another does not end it early", () => {
    const nested = "<x><item><title>inner</title></item></x>";
    expect(parseFeed(rss(`<guid>1</guid>${nested}<title>outer</title>`), FEED)).toMatchObject([
      { ext_id: "1", title: "outer" },
    ]);
  });

  test("a feed cut off partway is an error, not a shorter feed", () => {
    // Its ETag would otherwise be stored, and the missing half never asked for.
    expect(() => parseFeed("<feed><entry><id>1</id></entry><entry><id>2</id>", FEED)).toThrow(SourceError);
  });

  test("an empty or unreadable date does not hide the next one", () => {
    const updated = "<updated>2026-01-01T00:00:00Z</updated>";
    expect(only(atom(`<id>i</id><published/>${updated}`))?.published_at).toBe("2026-01-01T00:00:00.000Z");
    expect(only(atom(`<id>i</id><published>soon</published>${updated}`))?.published_at).toBe("2026-01-01T00:00:00.000Z");
  });

  test.each([
    ["/v1", "", "https://x.test/v1"],
    ["v1", "", "https://x.test/blog/v1"],
    ["//y.test/v1", "", "https://y.test/v1"],
    ["v1", 'xml:base="https://y.test/r/"', "https://y.test/r/v1"],
    ["v1", 'xml:base="/r/"', "https://x.test/r/v1"],
    ["v1", 'xml:base="https://["', "https://x.test/blog/v1"],
    ["https://z.test/?a=1&#38;b=2", 'xml:base="https://y.test/"', "https://z.test/?a=1&b=2"],
  ])("resolves the link %s against the feed (%s)", (href, attrs, expected) => {
    expect(only(atom(`<id>i</id><link href="${href}"/>`, attrs))?.url).toBe(expected);
  });

  test("an absurdly long xml:base is not copied into every link", () => {
    const base = `xml:base="https://y.test/${"a".repeat(5000)}/"`;
    expect(only(atom('<id>i</id><link href="v1"/>', base))?.url).toBeNull();
    expect(only(atom('<id>i</id><link href="https://x.test/v1"/>', base))?.url).toBe("https://x.test/v1");
  });

  test("an entry's xml:base builds on the feed's", () => {
    const xml = '<feed xml:base="https://y.test/a/"><entry xml:base="b/"><id>i</id><link href="v1"/></entry></feed>';
    expect(only(xml)?.url).toBe("https://y.test/a/b/v1");
  });

  test.each(["javascript:alert(1)", "mailto:a@x.test", "file:///etc/hostname", "https://["])(
    "leaves the url null for %s",
    (href) => {
      expect(only(atom(`<id>i</id><link href="${href}"/>`))?.url).toBeNull();
    },
  );

  test("says how many items it could not identify", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      parseFeed("<rss><channel><item><title>x</title></item><item/><item><guid>g</guid></item></channel></rss>", FEED);
      expect(warn.mock.calls).toEqual([[`[source] ${FEED}: skipped 2 of 3 items it could not identify`]]);
      warn.mockClear();
      parseFeed(ATOM, FEED);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

// ext_id is what the store dedupes on. If a parser change moves one, every
// release in that feed comes back as news, so these hold the derivation still,
// oddities included. Do not update an expectation here to make a fix pass.
describe("parseFeed — ext_id never moves", () => {
  test.each([
    ["guid over link", rss("<guid>g-1</guid><link>https://x.test/a</link>"), "g-1"],
    ["guid with an attribute", rss('<guid isPermaLink="false"> g-1 </guid>'), "g-1"],
    ["guid over id", rss("<guid>g</guid><id>i</id>"), "g"],
    ["empty guid falls to the link, not the id", rss("<guid/><id>i</id><link>https://x.test/a</link>"), "https://x.test/a"],
    ["id", atom('<id>tag:x.test,2026:1</id><link href="https://x.test/a"/>'), "tag:x.test,2026:1"],
    ["link only", rss("<link>https://x.test/a</link>"), "https://x.test/a"],
    ["relative link only", rss("<link>/a/b</link>"), "/a/b"],
    ["link normalisation would touch", rss("<link>HTTPS://X.test</link>"), "HTTPS://X.test"],
    ["non-http link only", rss("<link>mailto:a@x.test</link>"), "mailto:a@x.test"],
    ["alternate href only", atom('<link rel="self" href="/s"/><link rel="alternate" href="/a"/>'), "/a"],
    ["self href only", atom('<link rel="self" href="/s"/>'), "/s"],
    ["numeric entity in a guid", rss("<guid>https://x.test/?a=1&#38;b=2</guid>"), "https://x.test/?a=1&#38;b=2"],
    ["hex entity in an id", atom("<id>v1&#x2019;s</id>"), "v1&#x2019;s"],
    ["HTML entity in a guid", rss("<guid>a&nbsp;b&mdash;c</guid>"), "a&nbsp;b&mdash;c"],
    ["XML entity in a guid", rss("<guid>?a=1&amp;b=2</guid>"), "?a=1&b=2"],
    ["double-escaped guid", rss("<guid>a&amp;lt;b&amp;#38;c</guid>"), "a&lt;b&#38;c"],
    ["CDATA guid", rss("<guid><![CDATA[a&#38;b]]></guid>"), "a&#38;b"],
    ["numeric entity in a link", rss("<link>https://x.test/?a&#38;b</link>"), "https://x.test/?a&#38;b"],
    ["numeric entity in an href", atom('<link href="https://x.test/?a&#38;b"/>'), "https://x.test/?a&#38;b"],
  ])("%s", (_name, xml, expected) => {
    expect(parseFeed(xml, "https://x.test/feed").map((r) => r.ext_id)).toEqual([expected]);
  });
});

describe("RssSource", () => {
  test("fetches and parses, returning the ETag", async () => {
    stubFetch(() => ({ body: ATOM, headers: { etag: 'W/"f"' } }));
    const result = await new RssSource().fetch("https://example.com/feed", {});
    expect(result.releases).toHaveLength(2);
    expect(result.etag).toBe('W/"f"');
  });

  test("honours a 304 and sends If-None-Match", async () => {
    const calls = stubFetch(() => ({ status: 304 }));
    const result = await new RssSource().fetch("https://example.com/feed", { etag: "abc" });
    expect(calls[0]?.headers["if-none-match"]).toBe("abc");
    expect(result.notModified).toBe(true);
  });

  test("a feed cut off between items gives them, but not its ETag", async () => {
    // Stored, the ETag would have every later poll answered with a 304, and
    // the items after the cut never asked for.
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const whole = rss("<guid>1</guid>");
      stubFetch(() => ({ body: whole.replace("</channel></rss>", ""), headers: { etag: "e" } }));
      const cut = await new RssSource().fetch("https://x.test/feed", {});
      expect(cut.releases.map((r) => r.ext_id)).toEqual(["1"]);
      expect(cut.etag).toBeNull();
      expect(String(warn.mock.calls[0]?.[0])).toContain("cut off");

      stubFetch(() => ({ body: `${whole}<!-- generated -->\n`, headers: { etag: "e" } }));
      expect((await new RssSource().fetch("https://x.test/feed", {})).etag).toBe("e");
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  test("refuses a feed too large to parse without stalling", async () => {
    stubFetch(() => ({ body: `${rss("<guid>1</guid>")}${" ".repeat(5_000_000)}` }));
    const err = await rejection(new RssSource().fetch("https://x.test/feed", {}));
    expect(err).toBeInstanceOf(SourceError);
    expect(String(err)).toContain("too large");

    const items = "<item/>".repeat(10_001);
    expect(() => parseFeed(`<rss><channel>${items}</channel></rss>`, "https://x.test/feed")).toThrow("too many items");
  });

  test("refuses a DOCTYPE or comment that never ends", () => {
    for (const xml of ["<!DOCTYPE r [<!ENTITY a", "<rss><!-- ", '<!DOCTYPE r "', "<rss"]) {
      expect(() => parseFeed(xml, "https://x.test/feed")).toThrow(SourceError);
    }
  });

  test("applies the backfill limit", async () => {
    stubFetch(() => ({ body: ATOM }));
    const result = await new RssSource().fetch("https://example.com/feed", { limit: 1 });
    expect(result.releases).toHaveLength(1);
  });

  test.each([
    { limit: 5, full: undefined },
    // Nothing was cut off, so a longer page would hold no more.
    { limit: 4, full: "source" },
    { limit: 3, full: "source" },
    { limit: 2, full: "limit" },
  ] as const)("says whether a page of $limit holds all of a feed", async ({ limit, full }) => {
    // Three of use, and one with nothing to identify it.
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const items = ["<guid>1</guid>", "<guid>2</guid>", "<guid>3</guid>", ""].map((i) => `<item>${i}</item>`);
      stubFetch(() => ({ body: `<rss><channel>${items.join("")}</channel></rss>` }));
      expect((await new RssSource().fetch("https://x.test/feed", { limit })).full).toBe(full);
    } finally {
      warn.mockRestore();
    }
  });

  test("resolves relative links against where a redirect ended up", async () => {
    const moved = Object.defineProperty(new Response(rss("<link>/v1</link>")), "url", {
      value: "https://y.test/feed",
    });
    globalThis.fetch = Object.assign(() => Promise.resolve(moved), { preconnect: realFetch.preconnect });
    const { releases } = await new RssSource().fetch("https://x.test/feed", {});
    expect(releases[0]).toMatchObject({ ext_id: "/v1", url: "https://y.test/v1" });
  });

  test("raises SourceError on a non-2xx", async () => {
    // A body that parses, so that only the status can be what raises.
    stubFetch(() => ({ status: 500, body: ATOM }));
    const err = await rejection(new RssSource().fetch("https://example.com/feed", {}));
    expect(err).toBeInstanceOf(SourceError);
    expect(String(err)).toContain("feed 500");
  });

  test("a 429 is that feed's own trouble, not a rate limit on the kind", async () => {
    // Feeds are on different hosts and share no quota. Were this flagged, the
    // poller would skip every other feed on the roster.
    stubFetch(() => ({ status: 429, body: "" }));
    const err = await rejection(new RssSource().fetch("https://example.com/feed", {}));
    expect(err).toBeInstanceOf(SourceError);
    if (err instanceof SourceError) expect(err.rateLimited).toBe(false);
  });
});

function expectUsable(releases: FetchedRelease[]): void {
  for (const r of releases) {
    expect(r.ext_id.trim()).not.toBe("");
    if (r.published_at !== null) expect(r.published_at).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
    for (const v of [r.tag, r.title, r.url, r.notes]) expect(v === null || typeof v === "string").toBe(true);
  }
}

describe("a request that gets no answer", () => {
  test.each([new GitHubSource(), new RssSource()])("is a SourceError that keeps the message", async (source) => {
    globalThis.fetch = Object.assign(() => Promise.reject(new TypeError("Unable to connect")), {
      preconnect: realFetch.preconnect,
    });
    const err = await rejection(source.fetch(source.kind === "github" ? "o/r" : "https://x.test/feed", {}));
    expect(err).toBeInstanceOf(SourceError);
    expect(err).toHaveProperty("message", "Unable to connect");
  });

  test.each([new GitHubSource(), new RssSource()])("is given up on after the configured wait ($kind)", async (source) => {
    // The poll walks the roster one app at a time, so a host that accepts the
    // connection and says nothing would hold up every app behind it.
    globalThis.fetch = Object.assign(
      (_input: string | Request | URL, init?: RequestInit) =>
        init?.signal?.aborted ? Promise.reject(init.signal.reason) : Promise.resolve(new Response("[]")),
      { preconnect: realFetch.preconnect },
    );
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation(() =>
      AbortSignal.abort(new Error("timed out")),
    );
    try {
      const err = await rejection(source.fetch(source.kind === "github" ? "o/r" : "https://x.test/feed", {}));
      expect(err).toBeInstanceOf(SourceError);
      expect(err).toHaveProperty("message", "timed out");
      expect(timeout.mock.calls).toEqual([[SOURCE_TIMEOUT_MS]]);
    } finally {
      timeout.mockRestore();
    }
  });
});

// --- properties ------------------------------------------------------------
// A small, seeded sample of input nobody would write by hand. Fixed seed: a
// failure here has to be the change under test, not the day's luck.
describe("whatever upstream sends", () => {
  let state = 0;
  const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const oneOf = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
  const upTo = <T>(n: number, make: () => T): T[] => Array.from({ length: Math.floor(random() * (n + 1)) }, make);

  const TAGS = ["guid", "id", "link", "title", "published", "updated", "content", "summary", "div", "__proto__"];
  const VALUES = [
    "", "v1", "&#8217;", "&amp;lt;", "&#0;", "&#xD83C;", "&", "<b>x</b>", "<div>open", "</div>", "<![CDATA[&#38;]]>",
    "/a", "https://x.test/a", "javascript:x", "http://", "2026-01-01T00:00:00Z", "12345", "junk", "0",
  ];
  const ATTRS = ["", ' type="xhtml"', ' rel="self"', ' href="/a"', ' href=""', ' xml:base="https://["'];
  const JSON_VALUES = [null, 0, -1.5, true, "", " ", "v1", "12345", "2026-01-01T00:00:00Z", [], ["a"], {}];
  const FIELDS = ["id", "tag_name", "name", "html_url", "body", "draft", "published_at", "created_at"];

  const element = () => {
    const tag = oneOf(TAGS);
    return `<${tag}${oneOf(ATTRS)}>${oneOf(VALUES)}</${tag}>`;
  };
  const feed = () => {
    const xml = oneOf([rss, atom])(upTo(6, element).join(""));
    return random() < 0.3 ? xml.slice(0, Math.floor(random() * xml.length)) : xml;
  };

  test("a feed gives usable releases, newest first, or a SourceError", () => {
    state = 1;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let parsed = 0;
    try {
      for (let i = 0; i < 1000; i++) {
        let releases: FetchedRelease[];
        try {
          releases = parseFeed(feed(), "https://x.test/feed");
        } catch (err) {
          expect(err).toBeInstanceOf(SourceError);
          continue;
        }
        parsed += releases.length;
        expectUsable(releases);
        for (const r of releases) if (r.url !== null) expect(r.url).toMatch(/^https?:\/\//);
        const dates = releases.map((r) => r.published_at ?? "");
        expect(dates).toEqual(dates.toSorted().toReversed());
      }
    } finally {
      warn.mockRestore();
    }
    // Or the loop could pass by never getting past the errors.
    expect(parsed).toBeGreaterThan(100);
  });

  test("a GitHub payload gives usable releases or a SourceError", async () => {
    state = 2;
    const release = () => Object.fromEntries(FIELDS.map((f) => [f, oneOf(JSON_VALUES)]));
    stubFetch(() => ({ body: JSON.stringify(random() < 0.1 ? oneOf(JSON_VALUES) : upTo(4, release)) }));
    const results = await Promise.allSettled(
      Array.from({ length: 300 }, () => new GitHubSource().fetch("o/r", {})),
    );
    for (const r of results) {
      if (r.status === "fulfilled") expectUsable(r.value.releases);
      else expect(r.reason).toBeInstanceOf(SourceError);
    }
    expect(results.filter((r) => r.status === "fulfilled").length).toBeGreaterThan(200);
  });

  test("a repo ref parses to something that parses to itself", () => {
    state = 3;
    const parts = ["a", "b.git", ".git", "releases", "releases.atom", "", " ", "github.com", "https:", "tag"];
    let parsed = 0;
    for (let i = 0; i < 1000; i++) {
      const ref = oneOf(["", "/", "https://github.com/"]) + upTo(5, () => oneOf(parts)).join("/");
      let repo: string;
      try {
        repo = parseRepoRef(ref);
      } catch (err) {
        expect(err).toBeInstanceOf(SourceError);
        continue;
      }
      parsed++;
      expect(parseRepoRef(repo)).toBe(repo);
      expect(deriveAppName("github", ref)).toBe(deriveAppName("github", repo));
    }
    expect(parsed).toBeGreaterThan(100);
  });
});
