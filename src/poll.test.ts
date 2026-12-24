import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { BACKFILL_DEPTH, GITHUB_PER_PAGE } from "./config.js";
import { Store } from "./db.js";
import { defaultSources, poll, type PollOptions, type SourceRegistry } from "./poll.js";
import { SourceError, type FetchOptions, type FetchResult, type Source } from "./source/index.js";

/** A source that replays scripted results and records what it was asked for. */
class FakeSource implements Source {
  readonly calls: { ref: string; opts: FetchOptions }[] = [];

  constructor(
    readonly kind: "github" | "rss",
    readonly answer: (ref: string, opts: FetchOptions) => FetchResult,
  ) {}

  fetch(ref: string, opts: FetchOptions): Promise<FetchResult> {
    this.calls.push({ ref, opts });
    return Promise.resolve(this.answer(ref, opts));
  }
}

function ok(
  releases: { ext_id: string; tag?: string; published_at?: string | null | undefined }[],
  etag: string | null = null,
): FetchResult {
  return {
    releases: releases.map((r) => ({
      ext_id: r.ext_id,
      tag: r.tag ?? r.ext_id,
      title: r.tag ?? r.ext_id,
      url: `https://example.com/${r.ext_id}`,
      notes: "notes",
      published_at: r.published_at === undefined ? "2026-07-06T10:00:00.000Z" : r.published_at,
    })),
    etag,
    notModified: false,
  };
}

const NOT_MODIFIED: FetchResult = { releases: [], etag: null, notModified: true };

function registry(github: Source, rss?: Source): SourceRegistry {
  return {
    github,
    rss: rss ?? new FakeSource("rss", () => ok([])),
  };
}

/**
 * A store with one app. `seeded` marks it as already watched, which is the
 * steady state most of these tests are about — an unseeded app's first poll is
 * its seeding poll, and everything it returns is history by design.
 */
function storeWithApp(ref = "o/r", opts: { seeded?: boolean } = {}) {
  const store = new Store(":memory:");
  const app = store.upsertApp({ name: "R", kind: "github", ref });
  if (opts.seeded !== false) store.markSeeded(app.id, "2020-01-01T00:00:00.000Z");
  return { store, app: store.getApp(app.id)! };
}

describe("defaultSources", () => {
  test("registers a source for every app kind the schema allows", () => {
    // A kind with no source would fail at runtime for that app only, which is
    // exactly the sort of thing that hides until a roster edit trips it.
    const sources = defaultSources();
    expect(sources.github.kind).toBe("github");
    expect(sources.rss.kind).toBe("rss");
  });
});

describe("poll", () => {
  test("inserts new releases and reports them as the triage worklist", async () => {
    const { store } = storeWithApp();
    const gh = new FakeSource("github", () => ok([{ ext_id: "1" }, { ext_id: "2" }], 'W/"e"'));

    const summary = await poll(store, registry(gh));

    expect(summary.inserted).toBe(2);
    expect(summary.skipped).toBe(0);
    expect(summary.newReleases).toHaveLength(2);
    expect(store.counts().releases).toBe(2);
    store.close();
  });

  test("stores the ETag and sends it back on the next cycle", async () => {
    const { store, app } = storeWithApp();
    const gh = new FakeSource("github", (_ref, opts) =>
      opts.etag === 'W/"e"' ? NOT_MODIFIED : ok([{ ext_id: "1" }], 'W/"e"'),
    );

    await poll(store, registry(gh));
    expect(store.getApp(app.id)!.etag).toBe('W/"e"');

    const second = await poll(store, registry(gh));
    expect(gh.calls[1]?.opts.etag).toBe('W/"e"');
    expect(second.notModified).toBe(1);
    expect(second.inserted).toBe(0);
    store.close();
  });

  test("a second poll of unchanged content inserts nothing", async () => {
    const { store } = storeWithApp();
    // No ETag from this server at all — the dedupe has to carry it alone.
    const gh = new FakeSource("github", () => ok([{ ext_id: "1" }]));

    await poll(store, registry(gh));
    const second = await poll(store, registry(gh));

    expect(second.inserted).toBe(0);
    expect(second.skipped).toBe(1);
    expect(store.counts().releases).toBe(1);
    store.close();
  });

  test("one app failing never stops the cycle", async () => {
    const store = new Store(":memory:");
    for (const ref of ["bad/repo", "good/repo"]) {
      store.markSeeded(store.upsertApp({ name: ref, kind: "github", ref }).id, "2020-01-01T00:00:00.000Z");
    }

    const gh = new FakeSource("github", (ref) => {
      if (ref === "bad/repo") throw new SourceError("GitHub 404 for bad/repo", 404);
      return ok([{ ext_id: "1" }]);
    });

    const summary = await poll(store, registry(gh));

    expect(summary.failed).toHaveLength(1);
    expect(summary.failed[0]?.app).toBe("github:bad/repo");
    expect(summary.inserted).toBe(1); // the healthy app still got polled
    store.close();
  });

  test("a failed app keeps its old ETag rather than losing it", async () => {
    const { store, app } = storeWithApp();
    store.setEtag(app.id, 'W/"kept"');
    const gh = new FakeSource("github", () => {
      throw new SourceError("GitHub 500", 500);
    });

    await poll(store, registry(gh));
    expect(store.getApp(app.id)!.etag).toBe('W/"kept"');
    store.close();
  });

  test("skips inactive apps", async () => {
    const { store, app } = storeWithApp();
    store.deactivateApp(app.id);
    const gh = new FakeSource("github", () => ok([{ ext_id: "1" }]));

    const summary = await poll(store, registry(gh));
    expect(summary.apps).toBe(0);
    expect(gh.calls).toHaveLength(0);
    store.close();
  });

  test("routes each app to the source for its kind", async () => {
    const store = new Store(":memory:");
    store.markSeeded(store.upsertApp({ name: "G", kind: "github", ref: "o/r" }).id, "2020-01-01T00:00:00.000Z");
    store.markSeeded(
      store.upsertApp({ name: "F", kind: "rss", ref: "https://example.com/feed" }).id,
      "2020-01-01T00:00:00.000Z",
    );

    const gh = new FakeSource("github", () => ok([{ ext_id: "g" }]));
    const rss = new FakeSource("rss", () => ok([{ ext_id: "f" }]));

    await poll(store, registry(gh, rss));

    expect(gh.calls.map((c) => c.ref)).toEqual(["o/r"]);
    expect(rss.calls.map((c) => c.ref)).toEqual(["https://example.com/feed"]);
    store.close();
  });

  test("appId restricts the cycle to one app", async () => {
    const store = new Store(":memory:");
    const a = store.upsertApp({ name: "A", kind: "github", ref: "a/a" });
    store.upsertApp({ name: "B", kind: "github", ref: "b/b" });
    const gh = new FakeSource("github", () => ok([{ ext_id: "1" }]));

    const summary = await poll(store, registry(gh), { appId: a.id });
    expect(summary.apps).toBe(1);
    expect(gh.calls.map((c) => c.ref)).toEqual(["a/a"]);
    store.close();
  });

  test("appId for an unknown or inactive app polls nothing", async () => {
    const { store, app } = storeWithApp();
    const gh = new FakeSource("github", () => ok([{ ext_id: "1" }]));

    expect((await poll(store, registry(gh), { appId: 999 })).apps).toBe(0);
    store.deactivateApp(app.id);
    expect((await poll(store, registry(gh), { appId: app.id })).apps).toBe(0);
    store.close();
  });
});

describe("poll — the seed watermark", () => {
  // Restored here rather than at the end of the test that moves it: a failed
  // expectation would otherwise leave every later test on a stopped clock.
  afterEach(() => {
    setSystemTime();
  });

  test("stamps seeded_at on the first successful poll and never moves it", async () => {
    const { store, app } = storeWithApp("o/r", { seeded: false });
    const gh = new FakeSource("github", () => ok([{ ext_id: "1" }]));

    expect(store.getApp(app.id)!.seeded_at).toBeNull();
    setSystemTime(new Date("2026-07-26T06:00:00.000Z"));
    await poll(store, registry(gh));
    expect(store.getApp(app.id)!.seeded_at).toBe("2026-07-26T06:00:00.000Z");

    // The clock has to move between the two: back to back they share a
    // millisecond, and a watermark that moved would look like one that hadn't.
    setSystemTime(new Date("2026-07-26T12:00:00.000Z"));
    await poll(store, registry(gh));
    // Moving the line later would bury whatever shipped in between.
    expect(store.getApp(app.id)!.seeded_at).toBe("2026-07-26T06:00:00.000Z");
    store.close();
  });

  test("treats a release published before seeding as history, not news", async () => {
    const { store } = storeWithApp("o/r", { seeded: false });
    // Backfill takes the newest 5; the next poll's wider page reaches further
    // back. Those extra releases are old, and must not be emailed.
    const gh = new FakeSource("github", (_ref, opts) =>
      opts.limit === 5
        ? ok([{ ext_id: "new", published_at: "2026-07-26T10:00:00.000Z" }])
        : ok([
            { ext_id: "new", published_at: "2026-07-26T10:00:00.000Z" },
            { ext_id: "older", published_at: "2026-01-01T00:00:00.000Z" },
          ]),
    );

    await poll(store, registry(gh), { backfill: true });
    const summary = await poll(store, registry(gh));

    expect(summary.inserted).toBe(1);
    expect(summary.backfilled).toBe(1);
    expect(summary.newReleases).toEqual([]);
    // This is the whole point: the first digest stays empty of old history.
    expect(store.digestSet()).toEqual([]);
    store.close();
  });

  test("an app whose backfill failed does not email its back catalogue", async () => {
    const { store } = storeWithApp("o/r", { seeded: false });
    // Forgejo did exactly this: its backfill timed out, so it had no
    // watermark, and the next poll queued 10 releases going back to April.
    const failing = new FakeSource("github", () => {
      throw new SourceError("The operation timed out.");
    });
    await poll(store, registry(failing), { backfill: true });

    const working = new FakeSource("github", () =>
      ok([
        { ext_id: "a", published_at: "2026-07-21T08:00:00.000Z" },
        { ext_id: "b", published_at: "2026-04-29T13:00:00.000Z" },
      ]),
    );
    const summary = await poll(store, registry(working));

    expect(summary.inserted).toBe(2);
    expect(summary.backfilled).toBe(2);
    expect(store.digestSet()).toEqual([]);
    store.close();
  });

  test("an app added to the roster later starts from history, not its back catalogue", async () => {
    const store = new Store(":memory:");
    // An app can be added through the dashboard at any time. Its first poll
    // must not treat years of releases as today's news.
    const app = store.upsertApp({ name: "Late", kind: "github", ref: "late/app" });
    const gh = new FakeSource("github", () =>
      ok([
        { ext_id: "1", published_at: "2025-01-01T00:00:00.000Z" },
        { ext_id: "2", published_at: "2024-01-01T00:00:00.000Z" },
      ]),
    );

    const first = await poll(store, registry(gh));
    expect(first.newReleases).toEqual([]);
    expect(first.backfilled).toBe(2);
    expect(store.digestSet()).toEqual([]);
    expect(store.getApp(app.id)!.seeded_at).not.toBeNull();

    // Its history is browsable straight away, which is the point.
    expect(store.listAppHistory(app.id)).toHaveLength(2);
    store.close();
  });

  test("a genuinely new release after seeding is news and gets emailed", async () => {
    const { store } = storeWithApp("o/r", { seeded: false });
    const future = new Date(Date.now() + 60_000).toISOString();
    const gh = new FakeSource("github", (_ref, opts) =>
      opts.limit === 5
        ? ok([{ ext_id: "old", published_at: "2026-01-01T00:00:00.000Z" }])
        : ok([
            { ext_id: "fresh", published_at: future },
            { ext_id: "old", published_at: "2026-01-01T00:00:00.000Z" },
          ]),
    );

    await poll(store, registry(gh), { backfill: true });
    const summary = await poll(store, registry(gh));

    expect(summary.newReleases.map((r) => r.ext_id)).toEqual(["fresh"]);
    expect(store.digestSet().map((r) => r.ext_id)).toEqual(["fresh"]);
    store.close();
  });

  test("a watched app's first undated releases are history while it has none stored", async () => {
    // Seeded by a poll that returned nothing: an app with no releases yet, or a
    // feed whose items could not be read until an upgrade. With nothing stored
    // and no dates, a back catalogue looks the same as news.
    const { store } = storeWithApp();
    await poll(store, registry(new FakeSource("github", () => ok([]))));

    const releases = ["2", "1"].map((ext_id) => ({ ...ok([{ ext_id }]).releases[0]!, published_at: null }));
    const undated = new FakeSource("github", () => ({ releases, etag: null, notModified: false }));
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const summary = await poll(store, registry(undated));
      expect(summary.newReleases).toEqual([]);
      expect(summary.backfilled).toBe(2);
      expect(String(log.mock.calls.at(-1)?.[0])).toContain("2 undated filed as history");
    } finally {
      log.mockRestore();
    }
    store.close();
  });

  test("a watched app's first ever dated release is news", async () => {
    // Watched from before it had released anything. The poll that first stores
    // a row must not be taken for the seeding one.
    const { store } = storeWithApp();
    await poll(store, registry(new FakeSource("github", () => ok([]))));

    const summary = await poll(store, registry(new FakeSource("github", () => ok([{ ext_id: "1" }]))));
    expect(summary.newReleases.map((r) => r.ext_id)).toEqual(["1"]);
    expect(store.digestSet().map((r) => r.ext_id)).toEqual(["1"]);
    store.close();
  });

  test("an undated release after seeding is treated as news, not silently buried", async () => {
    const { store } = storeWithApp();
    const gh = new FakeSource("github", () => ok([{ ext_id: "1" }]));
    await poll(store, registry(gh));

    const undated = new FakeSource("github", () => ({
      releases: [
        { ext_id: "2", tag: "v2", title: "v2", url: null, notes: null, published_at: null },
      ],
      etag: null,
      notModified: false,
    }));
    const summary = await poll(store, registry(undated));
    expect(summary.newReleases.map((r) => r.ext_id)).toEqual(["2"]);
    expect(summary.backfilled).toBe(0);
    // All the way through, not just on the worklist: with no date to compare
    // against the watermark, showing it is the error that can be noticed.
    expect(store.listReleases().map((r) => r.ext_id)).toContain("2");
    expect(store.digestSet().map((r) => r.ext_id)).toContain("2");
    store.close();
  });
});

/** Has the store refuse one release, as it would on a full disk. */
function refuse(store: Store, ext_id: string): void {
  const insert = store.insertRelease.bind(store);
  spyOn(store, "insertRelease").mockImplementation((rel) => {
    if (rel.ext_id === ext_id) throw new Error("disk full");
    return insert(rel);
  });
}

describe("poll — an app that fails part-way through its releases", () => {
  test("still counts what landed before it failed", async () => {
    // Those rows are stored, and no later poll will find them new. Left out
    // here, they would be in no cycle's log line.
    const { store, app } = storeWithApp();
    store.insertRelease({ app_id: app.id, ext_id: "known" });
    refuse(store, "refused");
    const gh = new FakeSource("github", () =>
      ok([
        { ext_id: "known" },
        { ext_id: "news" },
        { ext_id: "old", published_at: "2019-01-01T00:00:00.000Z" },
        { ext_id: "undated", published_at: null },
        { ext_id: "refused" },
      ]),
    );

    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      // A backfill, because only then is an undated release filed as history
      // beside one that is already stored.
      const summary = await poll(store, registry(gh), { backfill: true });
      expect(summary.failed).toEqual([{ app: "github:o/r", error: "disk full" }]);
      expect(summary.newReleases.map((r) => r.ext_id)).toEqual(["news"]);
      expect(log.mock.calls.map(([line]) => String(line))).toEqual([
        "[poll] 1 apps: 1 new, 2 history, 1 seen, 0 unchanged, 1 failed, 1 undated filed as history (backfill)",
      ]);
      expect(summary.inserted).toBe(3);
    } finally {
      log.mockRestore();
    }
    store.close();
  });

  test("is left as it was, so that the next poll asks for all of it again", async () => {
    const { store, app } = storeWithApp("o/r", { seeded: false });
    refuse(store, "refused");
    const gh = new FakeSource("github", () => ok([{ ext_id: "landed" }, { ext_id: "refused" }], 'W/"e"'));

    await poll(store, registry(gh));

    expect(store.counts().releases).toBe(1);
    // With an ETag the next poll would be told that nothing had changed. With a
    // watermark it would take any undated releases still to come for news.
    expect(store.getApp(app.id)).toMatchObject({ etag: null, seeded_at: null });
    // Nor does it vouch for the cycle: a poller that cannot store what it
    // fetched must not look alive to the watchdog.
    expect(store.lastPolledAt()).toBeNull();
    store.close();
  });
});

describe("poll — rate limiting", () => {
  test("skips the kind's remaining apps instead of burning a request on each", async () => {
    const store = new Store(":memory:");
    for (const ref of ["a/a", "b/b", "c/c"]) {
      store.upsertApp({ name: ref, kind: "github", ref });
    }
    const gh = new FakeSource("github", () => {
      throw new SourceError("GitHub rate limit exhausted", 403, true);
    });

    const summary = await poll(store, registry(gh));

    expect(summary.rateLimited).toBe(true);
    // One failure, not three: every remaining app would get the same 403.
    expect(summary.failed).toHaveLength(1);
    expect(gh.calls).toHaveLength(1);
    // Named, not merely absent: an app nobody asked about is not a quiet one.
    expect(summary.notPolled).toEqual([
      { app: "github:b/b", reason: "github rate limited" },
      { app: "github:c/c", reason: "github rate limited" },
    ]);
    store.close();
  });

  test("one kind's rate limit leaves the others polled", async () => {
    const store = new Store(":memory:");
    // The roster is walked by name, so the feed sits behind the limit.
    store.upsertApp({ name: "a", kind: "github", ref: "a/a" });
    store.upsertApp({ name: "b", kind: "github", ref: "b/b" });
    const feed = store.upsertApp({ name: "c", kind: "rss", ref: "https://example.com/feed" });
    store.markSeeded(feed.id, "2020-01-01T00:00:00.000Z");
    const gh = new FakeSource("github", () => {
      throw new SourceError("GitHub rate limit exhausted", 403, true);
    });
    const rss = new FakeSource("rss", () => ok([{ ext_id: "f" }]));

    const summary = await poll(store, registry(gh, rss));

    expect(summary.newReleases.map((r) => r.ext_id)).toEqual(["f"]);
    expect(gh.calls).toHaveLength(1);
    expect(summary.rateLimited).toBe(true);
    expect(summary.notPolled.map((n) => n.app)).toEqual(["github:b/b"]);
    store.close();
  });

  test("a 429 from one feed leaves the other feeds polled", async () => {
    const store = new Store(":memory:");
    const feeds = ["https://a.test/feed", "https://b.test/feed"];
    for (const ref of feeds) store.upsertApp({ name: ref, kind: "rss", ref });
    const realFetch = globalThis.fetch;
    const handler = (input: string | Request | URL) =>
      Promise.resolve(
        (input instanceof Request ? input.url : String(input)) === feeds[0]
          ? new Response("", { status: 429 })
          : new Response("<rss><channel><item><guid>b</guid></item></channel></rss>"),
      );
    globalThis.fetch = Object.assign(handler, { preconnect: realFetch.preconnect });
    try {
      // The real source: whether it raises the flag is the thing under test.
      const summary = await poll(store, defaultSources());
      expect(summary.failed.map((f) => f.app)).toEqual(["rss:https://a.test/feed"]);
      expect(summary.inserted).toBe(1);
      expect(summary.notPolled).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
    }
    store.close();
  });

  test("the log names the kind that was limited, and counts the apps it skipped", async () => {
    const store = new Store(":memory:");
    for (const ref of ["a/a", "b/b", "c/c"]) store.upsertApp({ name: ref, kind: "github", ref });
    const gh = new FakeSource("github", () => {
      throw new SourceError("GitHub rate limit exhausted", 403, true);
    });

    const log = spyOn(console, "log").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      await poll(store, registry(gh));
      // One app's failure reads like any other: the second line is what says
      // the rest of its kind went unasked.
      expect(error.mock.calls.map(([line]) => String(line))).toEqual([
        "[poll] github:a/a failed: GitHub rate limit exhausted",
        expect.stringContaining("[poll] github rate limited"),
      ]);
      expect(String(log.mock.calls.at(-1)?.[0])).toContain("2 not polled (github rate limited)");
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
    store.close();
  });

  test("an ordinary per-app failure still only skips that app", async () => {
    const store = new Store(":memory:");
    for (const ref of ["a/a", "b/b"]) store.upsertApp({ name: ref, kind: "github", ref });
    const gh = new FakeSource("github", (ref) => {
      if (ref === "a/a") throw new SourceError("GitHub 404", 404);
      return ok([{ ext_id: "1" }]);
    });

    const summary = await poll(store, registry(gh));
    expect(summary.rateLimited).toBe(false);
    expect(summary.failed).toHaveLength(1);
    expect(summary.inserted).toBe(1);
    store.close();
  });
});

/** `count` releases, newest first: v14, v13, … */
function versions(count: number, published_at?: string | null) {
  return Array.from({ length: count }, (_, i) => ({ ext_id: `v${count - i}`, published_at }));
}

describe("poll — more releases than a page holds", () => {
  const PAGE = GITHUB_PER_PAGE;

  /** An upstream holding `all`, which gives a poll the page it asks for. */
  function upstream(all: Parameters<typeof ok>[0], full: "limit" | "source" = "limit") {
    return new FakeSource("github", (_ref, opts) => {
      if (opts.etag) return NOT_MODIFIED;
      const page = ok(all.slice(0, opts.limit), 'W/"e"');
      return all.length >= (opts.limit ?? 0) ? { ...page, full } : page;
    });
  }

  /** Poll once, and return what was warned about. */
  async function warningsFrom(store: Store, source: Source, opts?: PollOptions): Promise<string[]> {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await poll(store, registry(source), opts);
      return warn.mock.calls.map(([line]) => String(line));
    } finally {
      warn.mockRestore();
    }
  }

  test("those beyond it never arrive, and the log says so", async () => {
    const { store, app } = storeWithApp();
    store.insertRelease({ app_id: app.id, ext_id: "v1" });
    // v2 to v4 are what the page has no room for.
    const source = upstream(versions(PAGE + 4));

    const [line, ...more] = await warningsFrom(store, source);
    expect(line).toContain("github:o/r");
    expect(line).toContain(`raise RW_GITHUB_PER_PAGE (now ${PAGE})`);
    expect(more).toEqual([]);

    // The ETag is stored by now, so no later poll goes back for them.
    expect(await warningsFrom(store, source)).toEqual([]);
    const held = store.listAppHistory(app.id).map((r) => r.ext_id);
    expect(held).toHaveLength(PAGE + 1);
    for (const missed of ["v2", "v3", "v4"]) expect(held).not.toContain(missed);
    store.close();
  });

  test("does not advise raising the setting when the source gives no more", async () => {
    const { store } = storeWithApp();
    const [line] = await warningsFrom(store, upstream(versions(PAGE), "source"));
    expect(line).toContain("may have been missed");
    expect(line).not.toContain("RW_GITHUB_PER_PAGE");
    store.close();
  });

  test("a known `nightly` at the top does not hide the gap behind it", async () => {
    const { store, app } = storeWithApp();
    store.insertRelease({ app_id: app.id, ext_id: "nightly" });
    const all = [{ ext_id: "nightly" }, ...versions(PAGE + 4)];
    expect(await warningsFrom(store, upstream(all))).toHaveLength(1);
    store.close();
  });

  test("nor does what a backfill has just added", async () => {
    const { store } = storeWithApp();
    const source = upstream(versions(PAGE + 4));
    // Short on purpose, so quiet itself, though everything it returns is new.
    expect(await warningsFrom(store, source, { backfill: true })).toEqual([]);
    expect(store.counts().inbox).toBe(BACKFILL_DEPTH);

    expect(await warningsFrom(store, source)).toHaveLength(1);
    store.close();
  });

  test("a page that reaches something already stored has missed nothing", async () => {
    const { store, app } = storeWithApp();
    store.insertRelease({ app_id: app.id, ext_id: "v5" });
    // An app polled earlier in the cycle, for which that same id is news.
    store.markSeeded(store.upsertApp({ name: "A", kind: "github", ref: "a/a" }).id, "2020-01-01T00:00:00.000Z");
    const page = upstream(versions(PAGE + 4));
    const source = new FakeSource("github", (ref, opts) => (ref === "a/a" ? ok([{ ext_id: "v5" }]) : page.answer(ref, opts)));
    expect(await warningsFrom(store, source)).toEqual([]);
    expect(store.counts().inbox).toBe(PAGE + 1);
    store.close();
  });

  test("nor has one with room to spare", async () => {
    const { store } = storeWithApp();
    expect(await warningsFrom(store, upstream(versions(PAGE - 1)))).toEqual([]);
    store.close();
  });

  test("a page that reaches back before the watermark has only history behind it", async () => {
    // What raising the setting on an app watched for years looks like.
    const { store } = storeWithApp();
    const all = [...versions(3), ...versions(PAGE, "2019-01-01T00:00:00.000Z").map((r) => ({ ...r, ext_id: `old-${r.ext_id}` }))];
    expect(await warningsFrom(store, upstream(all))).toEqual([]);
    expect(store.counts().inbox).toBe(3);
    store.close();
  });

  test("a seeding poll stops short on purpose", async () => {
    const { store } = storeWithApp("o/r", { seeded: false });
    expect(await warningsFrom(store, upstream(versions(PAGE + 4)))).toEqual([]);
    store.close();
  });

  test("an undated oldest entry counts only when the whole page is news", async () => {
    // The poll after an undated feed was seeded: its older half is unseen and
    // filed as news, with nothing to say that it is old.
    const { store: seeded, app } = storeWithApp();
    seeded.insertRelease({ app_id: app.id, ext_id: `v${PAGE + 4}` });
    expect(await warningsFrom(seeded, upstream(versions(PAGE + 4, null)))).toEqual([]);
    seeded.close();

    const { store, app: other } = storeWithApp();
    store.insertRelease({ app_id: other.id, ext_id: "v1" });
    expect(await warningsFrom(store, upstream(versions(PAGE + 4, null)))).toHaveLength(1);
    store.close();
  });

  test("a feed is held to the same page, and its lost entries are reported too", async () => {
    const store = new Store(":memory:");
    const ref = "https://x.test/feed";
    store.markSeeded(store.upsertApp({ name: "R", kind: "rss", ref }).id, "2020-01-01T00:00:00.000Z");
    const items = versions(PAGE + 4).map((r) => `<item><guid>${r.ext_id}</guid><pubDate>Mon, 06 Jul 2026 10:00:00 GMT</pubDate></item>`);
    const realFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(
      () => Promise.resolve(new Response(`<rss><channel>${items.join("")}</channel></rss>`)),
      { preconnect: realFetch.preconnect },
    );
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await poll(store, defaultSources());
      expect(warn.mock.calls.map(([line]) => String(line))).toEqual([expect.stringContaining(`rss:${ref}`)]);
    } finally {
      warn.mockRestore();
      globalThis.fetch = realFetch;
    }
    store.close();
  });
});

describe("poll — the liveness stamp", () => {
  test("a cycle that ingested stamps the watermark", async () => {
    const { store } = storeWithApp();
    const gh = new FakeSource("github", () => ok([{ ext_id: "1" }]));

    expect(store.lastPolledAt()).toBeNull();
    await poll(store, registry(gh));
    expect(store.lastPolledAt()).not.toBeNull();
    store.close();
  });

  test("a cycle of pure 304s still stamps — quiet is not dead", async () => {
    // The case the stamp exists for: every poll runs to time, nothing has
    // shipped, and lastFetchedAt() alone would call the poller stale.
    const { store } = storeWithApp();
    const gh = new FakeSource("github", () => NOT_MODIFIED);

    await poll(store, registry(gh));
    expect(store.lastPolledAt()).not.toBeNull();
    expect(store.lastFetchedAt()).toBeNull();
    store.close();
  });

  test("a cycle where every app failed leaves the stamp alone", async () => {
    const { store } = storeWithApp();
    const gh = new FakeSource("github", () => {
      throw new SourceError("GitHub 500", 500);
    });

    await poll(store, registry(gh));
    expect(store.lastPolledAt()).toBeNull();
    store.close();
  });

  test("rate limited before anything answered leaves the stamp alone", async () => {
    const { store } = storeWithApp();
    const gh = new FakeSource("github", () => {
      throw new SourceError("GitHub rate limit exhausted", 403, true);
    });

    await poll(store, registry(gh));
    expect(store.lastPolledAt()).toBeNull();
    store.close();
  });

  test("a kind rate limited before it answered withholds the stamp, whatever the others say", async () => {
    const store = new Store(":memory:");
    store.upsertApp({ name: "a", kind: "github", ref: "a/a" });
    store.upsertApp({ name: "b", kind: "rss", ref: "https://example.com/feed" });
    const gh = new FakeSource("github", () => {
      throw new SourceError("GitHub rate limit exhausted", 403, true);
    });

    // One feed answering must not vouch for a GitHub roster nothing reached,
    // or the watchdog stays quiet for as long as the block lasts.
    await poll(store, registry(gh, new FakeSource("rss", () => NOT_MODIFIED)));
    expect(store.lastPolledAt()).toBeNull();
    store.close();
  });

  test("a rate limit partway through a kind still stamps", async () => {
    const store = new Store(":memory:");
    for (const ref of ["a/a", "b/b"]) store.upsertApp({ name: ref, kind: "github", ref });
    const gh = new FakeSource("github", (ref) => {
      if (ref === "b/b") throw new SourceError("GitHub rate limit exhausted", 403, true);
      return NOT_MODIFIED;
    });

    await poll(store, registry(gh));
    expect(store.lastPolledAt()).not.toBeNull();
    store.close();
  });

  test("one healthy app among failures is enough to stamp", async () => {
    const store = new Store(":memory:");
    for (const ref of ["bad/repo", "good/repo"]) {
      store.markSeeded(store.upsertApp({ name: ref, kind: "github", ref }).id, "2020-01-01T00:00:00.000Z");
    }
    const gh = new FakeSource("github", (ref) => {
      if (ref === "bad/repo") throw new SourceError("GitHub 404", 404);
      return NOT_MODIFIED;
    });

    await poll(store, registry(gh));
    expect(store.lastPolledAt()).not.toBeNull();
    store.close();
  });
});

describe("poll — backfill", () => {
  test("marks rows backfilled and keeps them off the triage worklist", async () => {
    const { store } = storeWithApp("o/r", { seeded: false });
    const gh = new FakeSource("github", () => ok([{ ext_id: "1" }, { ext_id: "2" }]));

    const summary = await poll(store, registry(gh), { backfill: true });

    expect(summary.inserted).toBe(2);
    // Backfilled rows are history, not news: never triaged, never emailed.
    expect(summary.newReleases).toEqual([]);
    expect(store.untriagedReleases()).toEqual([]);
    expect(store.digestSet()).toEqual([]);
    store.close();
  });

  test("backfilled history is browsable but stays out of the inbox", async () => {
    const { store, app } = storeWithApp("o/r", { seeded: false });
    const gh = new FakeSource("github", () => ok([{ ext_id: "1" }]));
    await poll(store, registry(gh), { backfill: true });

    // The inbox is a queue of news to acknowledge — history was never news,
    // so it must not arrive there asking to be dismissed.
    expect(store.listReleases()).toHaveLength(0);
    expect(store.listReleases({ includeBackfilled: true })).toHaveLength(1);
    expect(store.listAppHistory(app.id)).toHaveLength(1);
    store.close();
  });

  test("asks for BACKFILL_DEPTH and ignores the stored ETag", async () => {
    const { store, app } = storeWithApp("o/r", { seeded: false });
    store.setEtag(app.id, 'W/"stale"');
    const gh = new FakeSource("github", () => ok([{ ext_id: "1" }]));

    await poll(store, registry(gh), { backfill: true });

    // Sending If-None-Match here would 304 past exactly the history we want.
    expect(gh.calls[0]?.opts.etag).toBeNull();
    expect(gh.calls[0]?.opts.limit).toBe(5);
    store.close();
  });

  test("a later real poll still triages a release first seen as backfill", async () => {
    const { store } = storeWithApp("o/r", { seeded: false });
    const gh = new FakeSource("github", () => ok([{ ext_id: "1" }]));

    await poll(store, registry(gh), { backfill: true });
    const second = await poll(store, registry(gh));

    // Deliberate: the row is already there, so it stays backfilled and unemailed.
    // This is what stops the old 108-entry backlog transferring on day one.
    expect(second.inserted).toBe(0);
    expect(second.skipped).toBe(1);
    expect(store.digestSet()).toEqual([]);
    store.close();
  });

  test("re-running a backfill on a seeded app leaves news as news", async () => {
    const { store } = storeWithApp();
    const gh = new FakeSource("github", () =>
      ok([
        { ext_id: "fresh", published_at: "2026-07-26T10:00:00.000Z" },
        { ext_id: "old", published_at: "2019-01-01T00:00:00.000Z" },
      ]),
    );

    const summary = await poll(store, registry(gh), { backfill: true });

    // The watermark decides, as in any other poll. Marking the lot as history
    // buried whatever had shipped since the last cycle.
    expect(summary.newReleases.map((r) => r.ext_id)).toEqual(["fresh"]);
    expect(summary.backfilled).toBe(1);
    expect(store.digestSet().map((r) => r.ext_id)).toEqual(["fresh"]);
    store.close();
  });

  test("re-running a backfill files unseen undated releases as history, and counts them", async () => {
    const { store } = storeWithApp();
    const page = (...ids: string[]) =>
      new FakeSource("github", () => ({
        releases: ids.map((ext_id) => ({
          ext_id, tag: ext_id, title: ext_id, url: null, notes: null, published_at: null,
        })),
        etag: null,
        notModified: false,
      }));

    // The routine poll has no date to go on and errs towards showing it.
    await poll(store, registry(new FakeSource("github", () => ok([{ ext_id: "dated" }]))));
    await poll(store, registry(page("seen")));

    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const summary = await poll(store, registry(page("seen", "old-1", "old-2")), { backfill: true });
      expect(summary.newReleases).toEqual([]);
      expect(summary.backfilled).toBe(2);
      // Two, not three: the row already stored was not filed as anything.
      expect(String(log.mock.calls.at(-1)?.[0])).toContain("2 undated filed as history");
    } finally {
      log.mockRestore();
    }

    // What the routine poll called news is still news.
    expect(store.digestSet().map((r) => r.ext_id).toSorted()).toEqual(["dated", "seen"]);
    store.close();
  });

  test("a backfill that seeds an app stores the ETag", async () => {
    // What lies beyond its depth is history, so there is nothing to go back for.
    const { store, app } = storeWithApp("o/r", { seeded: false });
    await poll(store, registry(new FakeSource("github", () => ok([{ ext_id: "1" }], 'W/"e"'))), { backfill: true });
    expect(store.getApp(app.id)!.etag).toBe('W/"e"');
    store.close();
  });

  test("a backfill of a seeded app does not claim releases beyond its depth", async () => {
    const { store, app } = storeWithApp();
    store.setEtag(app.id, 'W/"before"');
    // Seven new releases against a depth of five, on a feed whose ETag does
    // not vary with how many we keep.
    const seven = Array.from({ length: 7 }, (_, i) => ({ ext_id: String(i) }));
    const gh = new FakeSource("github", (_ref, opts) =>
      opts.etag === 'W/"after"' ? NOT_MODIFIED : ok(seven.slice(0, opts.limit), 'W/"after"'),
    );

    await poll(store, registry(gh), { backfill: true });
    await poll(store, registry(gh));

    expect(store.digestSet()).toHaveLength(7);
    store.close();
  });
});
