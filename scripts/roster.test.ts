// The two scripts an operator sets the service up with. Each `main` runs as a
// subprocess, because what is promised there is the exit code, which stream a
// line goes to, and what is on disk afterwards.
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db.js";
import { classify, cleanName, toRoster, type RosterEntry } from "./import-roster.js";
import { parseRoster } from "./seed-roster.js";

const UV: RosterEntry = {
  name: "uv",
  kind: "github",
  ref: "astral-sh/uv",
  homepage: "https://docs.astral.sh/uv",
};
const BUN: RosterEntry = { name: "Bun", kind: "github", ref: "oven-sh/bun", homepage: null };

// --- seed-roster: parsing --------------------------------------------------

describe("parseRoster", () => {
  test("reads name, kind, ref and homepage, with no homepage as null", () => {
    const { homepage: _, ...bare } = BUN;
    const feed = { name: "Forgejo", kind: "rss" as const, ref: "https://f.example/rss", homepage: null };
    expect(parseRoster(JSON.stringify([UV, bare, feed]))).toEqual([UV, BUN, feed]);
  });

  test("a blank homepage is no homepage", () => {
    const blanks = ["", "  "].map((homepage) => ({ ...BUN, homepage }));
    expect(parseRoster(JSON.stringify(blanks))).toEqual([BUN, BUN]);
  });

  test("refuses a file that is not a JSON array", () => {
    expect(() => parseRoster(JSON.stringify({ apps: [UV] }))).toThrow(
      "roster file must contain a JSON array",
    );
    expect(() => parseRoster("[{")).toThrow(SyntaxError);
  });

  // The bad entry sits between two good ones, so its number has to be its own
  // and not the first, the last or the count.
  test.each([
    ["null", null, "entry 1 is not an object"],
    ["a string", "astral-sh/uv", "entry 1 is not an object"],
    ["no name", { kind: "github", ref: "a/b" }, "entry 1 needs string name and ref"],
    ["no ref", { name: "b", kind: "github" }, "entry 1 needs string name and ref"],
    ["a numeric ref", { name: "b", kind: "github", ref: 7 }, "entry 1 needs string name and ref"],
    ["a blank name", { name: " ", kind: "github", ref: "a/b" }, "entry 1 has a blank name"],
    ["a blank ref", { name: "b", kind: "github", ref: " " }, "entry 1 has a blank ref"],
    [
      "a numeric homepage",
      { name: "b", kind: "github", ref: "a/b", homepage: 42 },
      "entry 1 has homepage 42; expected a string or null",
    ],
    ["no kind", { name: "b", ref: "a/b" }, "entry 1 has kind undefined; expected github or rss"],
    [
      "an unknown kind",
      { name: "b", kind: "gitlab", ref: "a/b" },
      "entry 1 has kind gitlab; expected github or rss",
    ],
  ])("refuses %s and says which entry", (_label, bad, message) => {
    expect(() => parseRoster(JSON.stringify([UV, bad, BUN]))).toThrow(message);
  });
});

// --- import-roster: feeds to entries ---------------------------------------

describe("classify", () => {
  test("a releases.atom URL is a github app, however it is written", () => {
    const uv = { kind: "github" as const, ref: "astral-sh/uv" };
    expect(classify("https://github.com/astral-sh/uv/releases.atom")).toEqual(uv);
    expect(classify("http://www.GitHub.com/astral-sh/uv/releases.atom")).toEqual(uv);
  });

  test("a feed on any other host is rss, and keeps its URL", () => {
    for (const url of [
      "https://codeberg.org/forgejo/forgejo/releases.rss",
      "https://github.example.com/a/b/releases.atom",
      "https://example.com/?from=https://github.com/a/b",
    ]) {
      expect(classify(url)).toEqual({ kind: "rss", ref: url });
    }
  });

  test("a github.com URL with no repo in it throws", () => {
    expect(() => classify("https://github.com/neovim")).toThrow("not an owner/repo reference");
  });
});

describe("cleanName", () => {
  test("a github app is named from its ref, not its title", () => {
    expect(cleanName("Release notes from cli", "github", "httpie/cli")).toBe("httpie");
    expect(cleanName("Something else", "github", "astral-sh/uv")).toBe("uv");
  });

  test("a feed keeps its title, less the boilerplate in front", () => {
    const ref = "https://www.obsidian.example/changelog.xml";
    expect(cleanName("Obsidian Changelog", "rss", ref)).toBe("Obsidian Changelog");
    for (const prefix of ["Release notes from", "release notes from", "Releases for", "releases for"]) {
      expect(cleanName(`${prefix} Forgejo `, "rss", ref)).toBe("Forgejo");
      expect(cleanName(`News: ${prefix} all`, "rss", ref)).toBe(`News: ${prefix} all`);
    }
  });

  test("a feed with no usable title is named after its host", () => {
    const ref = "https://www.obsidian.example/changelog.xml";
    expect(cleanName(undefined, "rss", ref)).toBe("obsidian.example");
    expect(cleanName("  ", "rss", ref)).toBe("obsidian.example");
  });
});

describe("toRoster", () => {
  const errors = spyOn(console, "error");
  beforeEach(() => {
    errors.mockReset();
    errors.mockImplementation(() => {});
  });
  afterAll(() => errors.mockRestore());

  test("two feeds for one repo make one entry, and the first is kept", () => {
    const roster = toRoster([
      { feed_url: "https://github.com/astral-sh/uv/releases.atom", site_url: "https://first.example" },
      { feed_url: "https://www.github.com/astral-sh/uv/releases", site_url: "https://second.example" },
      { feed_url: "https://github.com/astral-sh/ruff/releases.atom" },
    ]);
    expect(roster).toEqual([
      { name: "ruff", kind: "github", ref: "astral-sh/ruff", homepage: null },
      { name: "uv", kind: "github", ref: "astral-sh/uv", homepage: "https://first.example" },
    ]);
  });

  test("one repo in two spellings is one entry, but a feed URL keeps its case", () => {
    const roster = toRoster([
      { title: "a", feed_url: "https://feeds.example/A" },
      { title: "b", feed_url: "https://feeds.example/a" },
      { feed_url: "https://github.com/Astral-sh/uv/releases.atom" },
      { feed_url: "https://github.com/astral-sh/UV/releases.atom" },
    ]);
    expect(roster.map((r) => r.ref)).toEqual([
      "https://feeds.example/A",
      "https://feeds.example/a",
      "Astral-sh/uv",
    ]);
  });

  test("a blank site_url is no homepage", () => {
    const roster = toRoster([{ feed_url: "https://github.com/oven-sh/bun/releases", site_url: "" }]);
    expect(roster).toEqual([{ ...BUN, name: "bun" }]);
  });

  test("a feed with no URL, or that is no feed at all, is reported by position", () => {
    const uv = { feed_url: "https://github.com/astral-sh/uv/releases.atom" };
    const roster = toRoster([{ title: "Lost" }, uv, { feed_url: " " }, null, { feed_url: 7 }]);
    expect(roster.map((r) => r.ref)).toEqual(["astral-sh/uv"]);
    expect(errors.mock.calls.flat()).toEqual([
      "[import] skipping feed 0 (Lost): no feed_url",
      "[import] skipping feed 2 (untitled): no feed_url",
      "[import] skipping feed 3: not an object",
      "[import] skipping feed 4 (untitled): no feed_url",
    ]);
  });

  test("a feed it cannot classify is reported by URL, and the rest survive", () => {
    const roster = toRoster([
      { feed_url: "https://github.com/neovim" },
      { feed_url: "https://github.com/astral-sh/uv/releases.atom" },
    ]);
    expect(roster.map((r) => r.ref)).toEqual(["astral-sh/uv"]);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]?.[0])).toStartWith(
      "[import] skipping https://github.com/neovim: ",
    );
  });

  test("entries are sorted by name, whatever the case", () => {
    const roster = toRoster(
      ["gamma", "Beta", "alpha"].map((title) => ({ title, feed_url: `https://${title}.example/rss` })),
    );
    expect(roster.map((r) => r.name)).toEqual(["alpha", "Beta", "gamma"]);
  });
});

// --- both mains, as an operator runs them ----------------------------------

let dir = "";
const dbPath = () => join(dir, "data", "relwatch.db");

function write(name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, body);
  return path;
}

/**
 * Only this environment reaches the child, with every path in it under `dir`:
 * the defaults it would otherwise fall back to are the operator's real database
 * and tokens. Async, because the child talks to a server in this process.
 */
async function run(script: string, args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", join(import.meta.dir, script), ...args],
    {
      cwd: dir,
      env: {
        HOME: dir,
        RW_DB: dbPath(),
        RW_GITHUB_TOKEN_FILE: "/dev/null/github-token",
        MF_TOKEN_FILE: join(dir, "miniflux-token"),
        ...env,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

interface Seen {
  url: string;
  token: string | null;
}

/** A loopback server for the length of `use`, with the requests it was sent. */
async function serving(
  respond: (req: Request) => Response,
  use: (base: string, seen: Seen[]) => Promise<void>,
): Promise<void> {
  const seen: Seen[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      // Copied out now: Bun empties a Request once it has been answered.
      seen.push({ url: req.url, token: req.headers.get("x-auth-token") });
      return respond(req);
    },
  });
  try {
    await use(`http://127.0.0.1:${server.port}`, seen);
  } finally {
    await server.stop(true);
  }
}

function readStore<T>(read: (store: Store) => T): T {
  const store = new Store(dbPath(), { readonly: true });
  try {
    return read(store);
  } finally {
    store.close();
  }
}

describe("run as a script", () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "relwatch-roster-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  describe("seed-roster", () => {
    const seed = (args: string[], env?: Record<string, string>) => run("seed-roster.ts", args, env);

    test("no file is a usage error, and opens no store", async () => {
      const { code, stdout, stderr } = await seed([]);
      expect(code).toBe(2);
      expect(stderr).toContain("usage: bun scripts/seed-roster.ts <roster.json> [--backfill]");
      expect(stdout).toBe("");
      expect(existsSync(dbPath())).toBe(false);
    });

    test("a bad entry after a good one leaves no store behind", async () => {
      const roster = write("roster.json", JSON.stringify([UV, { ...BUN, kind: "gitlab" }]));
      const { code, stderr } = await seed([roster]);
      expect(code).toBe(1);
      expect(stderr).toContain("entry 1 has kind gitlab");
      expect(existsSync(dbPath())).toBe(false);
    });

    test("a re-run takes up an edited name, and adds no app and blanks no homepage", async () => {
      const first = await seed([write("roster.json", JSON.stringify([UV, BUN]))]);
      expect(first.code).toBe(0);
      expect(first.stdout).toContain(`[seed] 2 apps into ${dbPath()}`);

      const edited = [{ ...UV, name: "uv!", homepage: "" }, BUN];
      const second = await seed([write("roster.json", JSON.stringify(edited))]);
      expect(second.code).toBe(0);
      expect(second.stdout).toContain('[seed] {"apps":2,');
      expect(readStore((s) => s.listApps())).toMatchObject([BUN, { ...UV, name: "uv!" }]);
    });

    // Only feeds can be backfilled here: the script has no way to point the
    // GitHub source anywhere but api.github.com.
    test("--backfill files history, and names an app that failed", async () => {
      const items = [3, 2, 1].map(
        (n) => `<item><guid>r${n}</guid><title>v${n}</title>` +
          `<pubDate>0${n} Jul 2026 10:00:00 GMT</pubDate></item>`,
      );
      await serving(
        (req) =>
          req.url.endsWith("/good")
            ? new Response(`<rss><channel>${items.join("")}</channel></rss>`)
            : new Response("gone", { status: 500 }),
        async (base, seen) => {
          const roster = write(
            "roster.json",
            JSON.stringify([
              { name: "a-broken", kind: "rss", ref: `${base}/broken` },
              { name: "b-good", kind: "rss", ref: `${base}/good` },
            ]),
          );

          await seed([roster]);
          expect(seen).toHaveLength(0); // the network is opt-in

          // The exit code is not asserted: it is 0 although an app failed.
          const { stdout, stderr } = await seed([roster, "--backfill"], { RW_BACKFILL_DEPTH: "2" });
          expect(stdout).toContain("[seed] backfill: 2 rows, 1 apps failed, 0 not polled");
          expect(stderr).toContain(`  rss:${base}/broken: feed 500`);
          expect(readStore((s) => s.counts())).toEqual({
            apps: 2,
            releases: 2,
            inbox: 0,
            pendingDigest: 0,
          });
        },
      );
    });
  });

  describe("import-roster", () => {
    const importRoster = (env: Record<string, string>) => run("import-roster.ts", [], env);
    beforeEach(() => {
      write("miniflux-token", "s3cret\n");
    });

    test("stdout is the roster and nothing else, and the seed script accepts it", async () => {
      const feeds = [
        { title: "Release notes from uv", feed_url: "https://github.com/astral-sh/uv/releases.atom" },
        { title: "Not a repo", feed_url: "https://github.com/neovim" },
        { title: "Lost" },
        null,
        { title: "Notes", feed_url: "https://n.example/rss", site_url: "https://n.example" },
      ];
      await serving(
        () => Response.json(feeds),
        async (base, seen) => {
          const { code, stdout, stderr } = await importRoster({ MF_URL: base, MF_CAT: "6" });
          expect(code).toBe(0);
          expect(parseRoster(stdout)).toEqual([
            { name: "Notes", kind: "rss", ref: "https://n.example/rss", homepage: "https://n.example" },
            { name: "uv", kind: "github", ref: "astral-sh/uv", homepage: null },
          ]);
          expect(stderr).toContain("[import] skipping https://github.com/neovim: ");
          expect(stderr).toContain("[import] skipping feed 2 (Lost): no feed_url");
          expect(stderr).toContain("[import] skipping feed 3: not an object");
          expect(stderr).toContain("[import] 2 apps (1 github, 1 rss)");

          expect(seen).toEqual([{ url: `${base}/v1/categories/6/feeds`, token: "s3cret" }]);
        },
      );
    });

    test("a missing MF_URL or MF_CAT stops it before any request", async () => {
      await serving(
        () => Response.json([]),
        async (base, seen) => {
          const missing: Record<string, string>[] = [{ MF_CAT: "6" }, { MF_URL: base }];
          for (const env of missing) {
            const { code, stdout, stderr } = await importRoster(env);
            expect(code).toBe(1);
            expect(stderr).toContain("MF_URL and MF_CAT are required");
            expect(stdout).toBe("");
          }
          expect(seen).toHaveLength(0);
        },
      );
    });

    test("an empty token file stops it before any request", async () => {
      write("miniflux-token", "\n");
      await serving(
        () => Response.json([]),
        async (base, seen) => {
          const { code, stderr } = await importRoster({ MF_URL: base, MF_CAT: "6" });
          expect(code).toBe(1);
          expect(stderr).toContain(`empty Miniflux token at ${join(dir, "miniflux-token")}`);
          expect(seen).toHaveLength(0);
        },
      );
    });

    // Its stdout is usually redirected into roster.json, so an answer it cannot
    // use has to fail there rather than write an empty roster. The refusal
    // carries an array, so that only its status can give it away.
    test.each([
      ["a refusal", () => Response.json([], { status: 401 }), "Miniflux 401 listing category 6"],
      ["a non-array", () => Response.json({ feeds: [] }), "Miniflux returned a non-array feed list"],
    ])("%s from Miniflux fails and prints no roster", async (_label, respond, message) => {
      await serving(respond, async (base) => {
        const { code, stdout, stderr } = await importRoster({ MF_URL: base, MF_CAT: "6" });
        expect(code).toBe(1);
        expect(stderr).toContain(message);
        expect(stdout).toBe("");
      });
    });
  });
});
