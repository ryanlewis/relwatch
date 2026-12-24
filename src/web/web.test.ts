import { describe, expect, test } from "bun:test";
import { BASE_PATH } from "../config.js";
import { Store } from "../db.js";
import { evalWithEnv } from "../test-eval.js";
import { identify, loginUrl, requireAdmin, stripBase, url } from "./auth.js";
import { dayKey, dayLabel, h, html, layout, raw, safeUrl, timeAgo } from "./html.js";
import { defaultName, handle } from "./routes.js";

// Matches src/test-env.ts, which puts this address in RW_ADMIN_EMAILS.
const ADMIN = "admin@example.com";

function req(
  path: string,
  init: { method?: string; email?: string; headers?: Record<string, string>; body?: string } = {},
): Request {
  const headers: Record<string, string> = { ...init.headers };
  if (init.email) headers["x-exedev-email"] = init.email;
  return new Request(`http://localhost${url(path)}`, {
    method: init.method ?? "GET",
    headers,
    ...(init.body === undefined ? {} : { body: init.body }),
  });
}

function form(fields: Record<string, string>): { body: string; headers: Record<string, string> } {
  const data = new URLSearchParams(fields);
  return {
    body: data.toString(),
    headers: { "content-type": "application/x-www-form-urlencoded" },
  };
}

/** Read a JSON body as a record without asserting a shape that isn't checked. */
async function jsonBody(res: Response): Promise<Record<string, unknown>> {
  const body: unknown = await res.json();
  if (typeof body !== "object" || body === null) throw new Error("expected a JSON object");
  return { ...body };
}

function seeded(): { store: Store; appId: number; releaseId: number } {
  const store = new Store(":memory:");
  const app = store.upsertApp({
    name: "Neovim",
    kind: "github",
    ref: "neovim/neovim",
    homepage: "https://neovim.io",
  });
  const release = store.insertRelease({
    app_id: app.id,
    ext_id: "r1",
    tag: "v0.12.0",
    title: "v0.12.0",
    url: "https://github.com/neovim/neovim/releases/tag/v0.12.0",
    published_at: "2026-07-06T10:00:00.000Z",
  })!;
  store.saveTriage(release.id, {
    verdict: "major",
    summary: "A big release.",
    breaking: true,
    highlights: ["First thing", "Second thing"],
  });
  return { store, appId: app.id, releaseId: release.id };
}

// --- escaping --------------------------------------------------------------

describe("h", () => {
  test("escapes the characters that break out of text and attributes", () => {
    expect(h(`<script>&"'`)).toBe("&lt;script&gt;&amp;&quot;&#39;");
  });

  test("renders null and undefined as nothing", () => {
    expect(h(null)).toBe("");
    expect(h(undefined)).toBe("");
  });

  test("stringifies non-strings", () => {
    expect(h(42)).toBe("42");
    expect(h(true)).toBe("true");
  });
});

describe("html tag", () => {
  test("escapes interpolations by default", () => {
    const evil = '<img src=x onerror="alert(1)">';
    expect(html`<p>${evil}</p>`.value).not.toContain("<img");
    expect(html`<p>${evil}</p>`.value).toContain("&lt;img");
  });

  test("does not double-escape nested SafeHtml", () => {
    const inner = html`<b>bold</b>`;
    expect(html`<p>${inner}</p>`.value).toBe("<p><b>bold</b></p>");
  });

  test("joins arrays so map() composes without a manual join", () => {
    expect(html`${[1, 2, 3].map((n) => html`<li>${n}</li>`)}`.value).toBe(
      "<li>1</li><li>2</li><li>3</li>",
    );
  });

  test("renders null, undefined and false as nothing, so `cond && x` works", () => {
    expect(html`<p>${null}${undefined}${false}</p>`.value).toBe("<p></p>");
  });

  test("raw() opts out deliberately", () => {
    expect(html`${raw("<b>x</b>")}`.value).toBe("<b>x</b>");
  });
});

describe("safeUrl", () => {
  test("allows http, https and site-relative links", () => {
    expect(safeUrl("https://example.com")).toBe("https://example.com");
    expect(safeUrl("http://example.com")).toBe("http://example.com");
    expect(safeUrl("/app/1")).toBe("/app/1");
  });

  test("drops javascript: and data: URLs from upstream feeds", () => {
    // Release payloads are upstream data; a javascript: link in a feed would
    // otherwise be a working XSS vector on the dashboard.
    expect(safeUrl("javascript:alert(1)")).toBeNull();
    expect(safeUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(safeUrl("  JaVaScRiPt:alert(1)")).toBeNull();
    expect(safeUrl(null)).toBeNull();
    expect(safeUrl("")).toBeNull();
  });

  test("drops a URL with whitespace, control or invisible characters inside it", () => {
    for (const c of ["\n", "\r", "\t", "\x00", "\x1b", "\x7f", "\x85", "\u2028", "\u202e", "\u200b", "\u3164", "\u{e0100}"]) {
      expect(safeUrl(`https://example.com/a${c}b`)).toBeNull();
      expect(safeUrl(`/a${c}b`)).toBeNull();
    }
    // Feeds pad and wrap <link>; that is not part of the URL.
    expect(safeUrl("\n  https://example.com/a\n")).toBe("https://example.com/a");
  });

  test("percent-encodes a space or a joiner, which a browser would follow", () => {
    expect(safeUrl("https://example.com/downloads/Release Notes 1.2.html")).toBe(
      "https://example.com/downloads/Release%20Notes%201.2.html",
    );
    expect(safeUrl("https://example.com/می\u200cخواهم")).toBe("https://example.com/می%E2%80%8Cخواهم");
    expect(safeUrl("https://example.com/👩\u200d💻❤\ufe0f")).toBe(
      "https://example.com/👩%E2%80%8D💻❤%EF%B8%8F",
    );
    expect(safeUrl("https://exa mple.com/")).toBeNull();
    expect(safeUrl("/a b")).toBeNull();
  });

  test("drops a path that a browser would take to another origin", () => {
    expect(safeUrl("//evil.example/x")).toBeNull();
    expect(safeUrl("/\\evil.example/x")).toBeNull();
    expect(safeUrl("https://good.example\\@evil.example/")).toBeNull();
  });

  test("drops an http URL that does not parse", () => {
    expect(safeUrl("https://")).toBeNull();
    expect(safeUrl("https:///path")).toBeNull();
    expect(safeUrl("https://example.com:99999/")).toBeNull();
  });

  test("returns an ordinary URL byte-identical, not normalised", () => {
    for (const link of [
      "https://example.com",
      "HTTPS://Example.com/A_(b)?q=a_b&c=%20#x",
      "https://user@example.com:443/é",
      "http://[::1]:8000/",
    ]) {
      expect(safeUrl(link)).toBe(link);
    }
  });
});

describe("layout", () => {
  test("emits a complete document with an escaped title", () => {
    const out = layout({ title: "<hack>", body: html`<p>hi</p>` });
    expect(out).toStartWith("<!doctype html>");
    expect(out).toContain("&lt;hack&gt;");
    expect(out).toContain("<p>hi</p>");
    expect(out).toContain('<meta name="robots" content="noindex">');
  });

  test("keeps the Origin on its own forms, whatever policy a proxy adds", () => {
    // Under `no-referrer` a form posts `Origin: null`, which refuseCrossSite
    // can't tell from a sandboxed frame on another site.
    const out = layout({ title: "x", body: html`` });
    expect(out).toContain('<meta name="referrer" content="same-origin">');
  });
});

describe("timeAgo", () => {
  const now = Date.parse("2026-07-26T12:00:00Z");

  test("uses relative time while it is useful", () => {
    expect(timeAgo("2026-07-26T11:59:30Z", now)).toBe("just now");
    expect(timeAgo("2026-07-26T11:30:00Z", now)).toBe("30m ago");
    expect(timeAgo("2026-07-26T09:00:00Z", now)).toBe("3h ago");
    expect(timeAgo("2026-07-24T12:00:00Z", now)).toBe("2d ago");
  });

  test("falls back to a date once relative stops helping", () => {
    expect(timeAgo("2026-01-01T12:00:00Z", now)).toBe("2026-01-01");
  });

  test("renders nothing for a missing or unparseable date", () => {
    expect(timeAgo(null, now)).toBe("");
    expect(timeAgo("not a date", now)).toBe("");
  });
});

// --- auth ------------------------------------------------------------------

/** The day a release this many hours old is filed under. RW_TZ is Europe/London here. */
function filed(now: string, hoursAgo: number): string {
  const ms = Date.parse(now);
  return dayLabel(dayKey(new Date(ms - hoursAgo * 3_600_000).toISOString(), ""), ms);
}

describe("the days on a page", () => {
  test.each([
    ["Pacific/Auckland", ["2026-07-26", "2026-07-25"]],
    ["America/Los_Angeles", ["2026-07-25", "2026-07-24"]],
  ])("follow RW_TZ: %s", (zone, expected) => {
    // Both came out on the 25th in UTC, so one section would mean RW_TZ is ignored.
    const code = `
      import { Store } from "./db.ts";
      import { handle } from "./web/routes.ts";
      const store = new Store(":memory:");
      const app = store.upsertApp({ name: "A", kind: "github", ref: "a/a" });
      for (const at of ["2026-07-25T12:30:00.000Z", "2026-07-25T06:30:00.000Z"]) {
        store.insertRelease({ app_id: app.id, ext_id: at, tag: at, published_at: at });
      }
      const now = Date.parse("2026-08-30T09:00:00Z");
      const res = await handle(new Request("http://localhost/?format=md"), { store, now });
      console.log((await res.text()).match(/\\b\\d{4}-\\d\\d-\\d\\d\\b/g).join());
    `;
    // Each day twice: the section's heading, then the date on its one release.
    expect(evalWithEnv({ RW_TZ: zone }, code)).toBe(expected.flatMap((d) => [d, d]).join());
  });
});

describe("dayLabel", () => {
  test("names today and yesterday, and dates the rest", () => {
    expect(filed("2026-07-26T09:00:00Z", 1)).toBe("today");
    expect(filed("2026-07-26T09:00:00Z", 24)).toBe("yesterday");
    expect(filed("2026-07-26T09:00:00Z", 48)).toBe("2026-07-24");
    expect(filed("2026-01-01T09:00:00Z", 24)).toBe("yesterday");
    expect(dayLabel("")).toBe("undated");
  });

  test("late on a 25-hour day, 24 hours ago is still today", () => {
    // 25 October 2026 ends at 24:00 GMT, having begun at 00:00 BST.
    expect(filed("2026-10-25T23:30:00Z", 24)).toBe("today");
    expect(filed("2026-10-25T23:30:00Z", 25)).toBe("yesterday");
  });

  test("early after a 23-hour day, 24 hours ago is the day before yesterday", () => {
    // 00:30 BST on 30 March 2026.
    expect(filed("2026-03-29T23:30:00Z", 23)).toBe("yesterday");
    expect(filed("2026-03-29T23:30:00Z", 24)).toBe("2026-03-28");
  });

  test("holds where the clocks change at midnight", () => {
    // Havana skips 00:00 to 01:00 on 8 March 2026, and has it twice on 1 November.
    const code = `
      import { dayLabel } from "./web/html.ts";
      const spring = Date.parse("2026-03-09T04:30:00Z"), autumn = Date.parse("2026-11-02T04:30:00Z");
      console.log([
        dayLabel("2026-03-08", spring), dayLabel("2026-03-07", spring),
        dayLabel("2026-11-01", autumn), dayLabel("2026-10-31", autumn),
      ].join());
    `;
    expect(evalWithEnv({ RW_TZ: "America/Havana" }, code)).toBe(
      "yesterday,2026-03-07,today,yesterday",
    );
  });
});

describe("identify", () => {
  test("reads the proxy-injected email, case-insensitively", () => {
    expect(identify(req("/", { email: "Admin@EXAMPLE.com" })).isAdmin).toBe(true);
    expect(identify(req("/", { email: ADMIN })).email).toBe(ADMIN);
  });

  test("treats a non-admin email as signed in but not privileged", () => {
    // On the admin's own domain, so only the whole address can tell them apart.
    const identity = identify(req("/", { email: "someone@example.com" }));
    expect(identity.email).toBe("someone@example.com");
    expect(identity.isAdmin).toBe(false);
  });

  test("treats a missing header as anonymous", () => {
    const identity = identify(req("/"));
    expect(identity.email).toBeNull();
    expect(identity.isAdmin).toBe(false);
    expect(identify(req("/", { email: " " })).email).toBeNull();
  });

  test("makes nobody an admin when RW_ADMIN_EMAILS is unset or blank", () => {
    const code = `
      import { identify } from "./web/auth.ts";
      const as = (email) =>
        identify(new Request("http://localhost/", { headers: { "x-exedev-email": email } })).isAdmin;
      console.log([as("someone@example.com"), as(""), as(",")].join());
    `;
    expect(evalWithEnv({}, code)).toBe("false,false,false");
    expect(evalWithEnv({ RW_ADMIN_EMAILS: " , " }, code)).toBe("false,false,false");
  });

  test("reads the user id header when present", () => {
    expect(identify(req("/", { headers: { "x-exedev-userid": "u123" } })).userId).toBe("u123");
  });
});

describe("requireAdmin", () => {
  test("lets an admin through", () => {
    expect(requireAdmin(req("/", { email: ADMIN }))).toBeNull();
  });

  test("bounces an anonymous caller to the proxy's login", () => {
    const res = requireAdmin(req("/"))!;
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toStartWith("/__exe.dev/login?redirect=");
  });

  test("403s a signed-in non-admin instead of looping them through login", () => {
    const res = requireAdmin(req("/", { email: "someone@else.com" }))!;
    expect(res.status).toBe(403);
  });
});

describe("loginUrl", () => {
  test("round-trips the page the form was on so login returns the user there", () => {
    const referer = `http://localhost${url("/roster")}`;
    const target = loginUrl(req("/api/apps", { method: "POST", headers: { referer } }));
    expect(target).toEndWith(`?redirect=${encodeURIComponent(url("/roster"))}`);
  });
});

describe("url and stripBase", () => {
  test("url prefixes the mount path", () => {
    expect(url("/roster")).toBe(`${BASE_PATH}/roster`);
    expect(url("/")).toBe(`${BASE_PATH}/`);
    // Tolerates a missing leading slash rather than emitting a broken link.
    expect(url("roster")).toBe(`${BASE_PATH}/roster`);
  });

  test("stripBase is url's inverse for in-app paths", () => {
    expect(stripBase(url("/roster"))).toBe("/roster");
    expect(stripBase(BASE_PATH === "" ? "/" : BASE_PATH)).toBe("/");
  });
});

describe("defaultName", () => {
  test("uses the repo name for GitHub apps", () => {
    expect(defaultName("github", "neovim/neovim")).toBe("neovim");
    expect(defaultName("github", "sharkdp/bat.git")).toBe("bat");
  });

  test("prefers the owner when the repo name is generic", () => {
    // `cli/cli` and `httpie/cli` both reducing to "cli" is the collision this
    // rule exists to prevent — it was live on the real roster.
    expect(defaultName("github", "httpie/cli")).toBe("httpie");
    expect(defaultName("github", "someorg/core")).toBe("someorg");
    expect(defaultName("github", "someorg/docs")).toBe("someorg");
    expect(defaultName("github", "someorg/API")).toBe("someorg"); // case-insensitive
  });

  test("uses a curated override where the ref carries no usable name", () => {
    // Neither half of `cli/cli` says "GitHub", so no heuristic recovers it.
    expect(defaultName("github", "cli/cli")).toBe("github-cli");
    expect(defaultName("github", "CLI/CLI")).toBe("github-cli");
    expect(defaultName("github", "https://github.com/cli/cli/releases.atom")).toBe("github-cli");
  });

  test("an override does not leak onto a same-named repo under another owner", () => {
    expect(defaultName("github", "someoneelse/cli")).toBe("someoneelse");
  });

  test("keeps a distinctive repo name even under a well-known owner", () => {
    expect(defaultName("github", "astral-sh/uv")).toBe("uv");
    expect(defaultName("github", "anthropics/claude-code")).toBe("claude-code");
  });

  test("uses the hostname for feeds", () => {
    expect(defaultName("rss", "https://www.obsidian.md/changelog.xml")).toBe("obsidian.md");
  });

  test("falls back to the raw ref when it isn't a URL", () => {
    expect(defaultName("rss", "not a url")).toBe("not a url");
    expect(defaultName("github", "")).toBe("");
  });
});

// --- routes ----------------------------------------------------------------

describe("GET /healthz", () => {
  test("reports counts and is reachable outside the mount prefix", async () => {
    const { store } = seeded();
    const res = await handle(new Request("http://localhost/healthz"), { store });
    expect(res.status).toBe(200);
    const body = await jsonBody(res);
    expect(body["ok"]).toBe(true);
    expect(body).toMatchObject({ apps: 1, releases: 1, inbox: 1, pendingDigest: 1 });
    store.close();
  });

  test("reports activity and liveness as separate timestamps", async () => {
    const { store } = seeded();
    store.markPolled("2026-08-24T17:00:00.000Z");
    const res = await handle(new Request("http://localhost/healthz"), { store });
    const body = await jsonBody(res);

    // last_fetch moves when a release lands; last_poll when a cycle completes.
    // A monitor reading last_fetch as liveness pages on every quiet day.
    expect(body["last_poll"]).toBe("2026-08-24T17:00:00.000Z");
    expect(body["last_fetch"]).not.toBeNull();
    store.close();
  });

  test("503s when the store is unreadable, so uptime can tell it apart", async () => {
    const { store } = seeded();
    store.close(); // simulate a broken store
    const res = await handle(new Request("http://localhost/healthz"), { store });
    expect(res.status).toBe(503);
  });
});

describe("the footer", () => {
  test.each([
    [{}, "polls every 6h · digest daily 08:00"],
    [
      { RW_POLL_CRON: "0 */2 * * *", RW_DIGEST_CRON: "30 7 * * 1-5" },
      "polls on cron 0 */2 * * * · digest on cron 30 7 * * 1-5",
    ],
    // What an unquoted value in a systemd unit arrives as. The scheduler runs
    // the default in its place.
    [{ RW_POLL_CRON: "0", RW_DIGEST_CRON: "30 7 * * *" }, "polls every 6h · digest on cron 30 7 * * *"],
  ])("says what the scheduler runs on: %o", (env: Record<string, string>, expected) => {
    const code = `
      import { Store } from "./db.ts";
      import { handle } from "./web/routes.ts";
      const res = await handle(new Request("http://localhost/"), { store: new Store(":memory:") });
      console.log((await res.text()).match(/<footer[^>]*>([^<]*)/)[1].trim().replace(/\\s+/g, " "));
    `;
    expect(evalWithEnv(env, code)).toBe(`relwatch · ${expected}`);
  });
});

describe("GET /", () => {
  test("renders the inbox with verdict, breaking flag and highlights", async () => {
    const { store, appId } = seeded();
    store.insertRelease({ app_id: appId, ext_id: "r2", title: "Only a title" });
    const res = await handle(req("/"), { store });
    const body = await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(body).toContain("Neovim");
    expect(body).toContain("v0.12.0");
    expect(body).toContain("A big release.");
    // Matched as markup: the stylesheet has every badge and data attribute too.
    expect(body).toContain(">major</span>");
    expect(body).toContain(">breaking</span>");
    expect(body).toMatch(/<article[^>]* data-verdict="major"\s+data-breaking="1"/);
    expect(body).toContain("First thing");
    expect(body).toContain("Only a title");
    expect(body).toContain('data-count="inbox">2</span> unread · 1 app ·');
    expect(body).toContain('releases/tag/v0.12.0">v0.12.0</a>');
    // Both cards link to the app, not to a page named after the release's id.
    expect(body.split(`href="${url(`/app/${appId}`)}"`)).toHaveLength(3);
    store.close();
  });

  test("hides dismissed releases by default and shows them with ?all=1", async () => {
    const { store, releaseId } = seeded();
    store.dismiss(releaseId);

    expect(await (await handle(req("/"), { store })).text()).toContain("Inbox zero");
    expect(await (await handle(req("/?all=1"), { store })).text()).toContain("v0.12.0");
    store.close();
  });

  test("?all=1 offers a dismissal only on what is not yet dismissed", async () => {
    const { store, appId, releaseId } = seeded();
    store.dismiss(releaseId);
    const live = store.insertRelease({ app_id: appId, ext_id: "live" })!;

    const body = await (await handle(req("/?all=1", { email: ADMIN }), { store })).text();
    expect([...body.matchAll(/data-dismiss="(\d+)"/g)].map((m) => m[1])).toEqual([String(live.id)]);
    // This list is not the inbox, so there is no button for "all" of it.
    expect(body).not.toContain('data-dismiss-all="1"');
    store.close();
  });

  test("filters by verdict and ignores a bogus one", async () => {
    const { store } = seeded();
    expect(await (await handle(req("/?verdict=maintenance"), { store })).text()).toContain(
      "Inbox zero",
    );
    expect(await (await handle(req("/?verdict=major"), { store })).text()).toContain("v0.12.0");
    // A junk filter falls back to "no filter" rather than erroring.
    expect(await (await handle(req("/?verdict=nonsense"), { store })).text()).toContain("v0.12.0");
    store.close();
  });

  test("shows admin affordances only to an admin", async () => {
    const { store, appId } = seeded();

    const anon = await (await handle(req("/"), { store })).text();
    expect(anon).toContain("sign in");
    // Every affordance is a form, so a page for anyone else has none.
    for (const path of ["/", `/app/${appId}`, "/roster"]) {
      for (const who of [{}, { email: "someone@else.com" }]) {
        expect(await (await handle(req(path, who), { store })).text()).not.toContain("<form");
      }
    }

    const admin = await (await handle(req("/", { email: ADMIN }), { store })).text();
    expect(admin).toContain("Dismiss all");
    expect(admin).not.toContain("sign in");
    store.close();
  });

  test("escapes upstream content rather than rendering it", async () => {
    const store = new Store(":memory:");
    const app = store.upsertApp({
      name: "<script>alert(1)</script>",
      kind: "github",
      ref: "a/b",
      homepage: "javascript:alert(1)",
    });
    const rel = store.insertRelease({
      app_id: app.id,
      ext_id: "x",
      tag: "<img src=x onerror=alert(1)>",
      url: "javascript:alert(1)",
    })!;
    store.saveTriage(rel.id, {
      verdict: "major",
      summary: "</p><script>alert(1)</script>",
      breaking: false,
      highlights: ["<b>not bold</b>"],
    });

    for (const path of ["/", `/app/${app.id}`]) {
      const body = await (await handle(req(path), { store })).text();
      expect(body).not.toContain("<script>alert(1)</script>");
      expect(body).not.toContain("<img src=x");
      expect(body).not.toContain("javascript:alert(1)");
      expect(body).toContain("&lt;script&gt;");
    }
    // JSON is not markup, but whoever renders it next may put a URL in an href.
    const data = await (await handle(req(`/app/${app.id}?format=json`), { store })).text();
    expect(data).not.toContain("javascript:alert(1)");
    store.close();
  });

  test("shows an untriaged release as not triaged rather than hiding it", async () => {
    const store = new Store(":memory:");
    const app = store.upsertApp({ name: "A", kind: "github", ref: "a/b" });
    store.insertRelease({ app_id: app.id, ext_id: "x", tag: "v1" });

    const body = await (await handle(req("/"), { store })).text();
    expect(body).toContain("not triaged");
    expect(body).toContain("v1");
    store.close();
  });

  test("marks backfilled history as history, not as a triage failure", async () => {
    const store = new Store(":memory:");
    const app = store.upsertApp({ name: "A", kind: "github", ref: "a/b" });
    store.insertRelease({ app_id: app.id, ext_id: "x", tag: "v1", backfilled: true });

    // Out of the inbox, so it takes ?all=1 to have a card to look at.
    const body = await (await handle(req("/?all=1"), { store })).text();
    expect(body).toContain(">history</span>");
    expect(body).not.toContain("not triaged");
    store.close();
  });
});

describe("GET /app/:id", () => {
  test("renders per-app history including dismissed releases", async () => {
    const { store, appId, releaseId } = seeded();
    store.dismiss(releaseId);

    const now = Date.parse("2026-07-08T10:00:00Z");
    const body = await (await handle(req(`/app/${appId}`), { store, now })).text();
    expect(body).toContain("Neovim");
    expect(body).toContain(">2d ago</span>"); // since it came out, not since we saw it
    expect(body).toContain("v0.12.0"); // dismissal hides from the inbox, not here
    expect(body).toContain('href="https://neovim.io"');
    // The app is the page, so its cards don't repeat it.
    expect(body).not.toContain('class="app"');
    store.close();
  });

  test("404s an unknown app", async () => {
    const { store } = seeded();
    expect((await handle(req("/app/999"), { store })).status).toBe(404);
    store.close();
  });

  test("labels each release as history and/or dismissed", async () => {
    // Two independent axes — a release can be neither, either, or both — so
    // opacity alone can't convey the state.
    const { store, appId, releaseId } = seeded();
    store.insertRelease({ app_id: appId, ext_id: "old", tag: "v0.1.0", backfilled: true });
    store.dismiss(releaseId);

    const body = await (await handle(req(`/app/${appId}`), { store })).text();
    // The closing tag again: the legend below the list has both words too.
    expect(body).toContain(">history</span>");
    expect(body).toContain(">dismissed</span>");
    store.close();
  });

  test("tallies inbox, dismissed and history counts", async () => {
    const { store, appId, releaseId } = seeded();
    const old = store.insertRelease({ app_id: appId, ext_id: "h1", backfilled: true })!;
    store.insertRelease({ app_id: appId, ext_id: "h2", backfilled: true });
    store.dismiss(releaseId);
    store.dismiss(old.id); // history can be dismissed as well, and counts as both

    const body = await (await handle(req(`/app/${appId}`), { store })).text();
    expect(body).toContain("3 releases");
    // Inbox counts news awaiting acknowledgement: the two history rows aren't
    // in it, and the only real release was just dismissed.
    expect(body).toContain('data-count="app-inbox">0<');
    expect(body).toContain('data-count="app-dismissed">2<');
    expect(body).toContain("2 history");
    store.close();
  });

  test("?hide=1 renders only the inbox but still counts everything", async () => {
    const { store, appId, releaseId } = seeded();
    store.insertRelease({ app_id: appId, ext_id: "live", tag: "v9.9.9" });
    store.dismiss(releaseId);

    const all = await (await handle(req(`/app/${appId}`), { store })).text();
    expect(all).toContain("v0.12.0");
    expect(all).toContain("v9.9.9");

    const hidden = await (await handle(req(`/app/${appId}?hide=1`), { store })).text();
    expect(hidden).not.toContain("v0.12.0"); // the dismissed one
    expect(hidden).toContain("v9.9.9");
    expect(hidden).toContain(`class="on" href="${url(`/app/${appId}?hide=1`)}"`);
    // Counts still describe the whole app, not just what is rendered.
    expect(hidden).toContain('data-count="app-dismissed">1<');
    store.close();
  });

  test("explains the badges only when there is history to explain", async () => {
    const { store, appId } = seeded();
    expect(await (await handle(req(`/app/${appId}`), { store })).text()).not.toContain(
      "never be emailed",
    );

    store.insertRelease({ app_id: appId, ext_id: "h", backfilled: true });
    expect(await (await handle(req(`/app/${appId}`), { store })).text()).toContain(
      "never be emailed",
    );
    store.close();
  });
});

describe("dismissal — the fetch path", () => {
  const JSON_ACCEPT = { accept: "application/json" };

  test("returns JSON with fresh counts instead of a redirect", async () => {
    const { store, releaseId } = seeded();
    const res = await handle(
      req(`/api/releases/${releaseId}/dismiss`, {
        method: "POST",
        email: ADMIN,
        headers: JSON_ACCEPT,
      }),
      { store },
    );

    expect(res.status).toBe(200);
    const body = await jsonBody(res);
    expect(body["ok"]).toBe(true);
    expect(body["dismissed"]).toBe(1);
    // Counts ride along so the page updates its tallies without a second request.
    expect(body["counts"]).toMatchObject({ inbox: 0 });
    store.close();
  });

  test("carries per-app counts so the app page tally can update", async () => {
    const { store, appId, releaseId } = seeded();
    store.insertRelease({ app_id: appId, ext_id: "h", backfilled: true });

    const res = await handle(
      req(`/api/releases/${releaseId}/dismiss`, {
        method: "POST",
        email: ADMIN,
        headers: JSON_ACCEPT,
      }),
      { store },
    );

    expect(await jsonBody(res)).toMatchObject({
      app: { id: appId, total: 2, inbox: 0, dismissed: 1, history: 1 },
    });
    store.close();
  });

  test("reports 0 dismissed when the release was already dismissed", async () => {
    const { store, releaseId } = seeded();
    store.dismiss(releaseId);

    const res = await handle(
      req(`/api/releases/${releaseId}/dismiss`, {
        method: "POST",
        email: ADMIN,
        headers: JSON_ACCEPT,
      }),
      { store },
    );
    expect((await jsonBody(res))["dismissed"]).toBe(0);
    store.close();
  });

  test("dismiss-all returns how many it actually hid", async () => {
    const { store, appId } = seeded();
    store.insertRelease({ app_id: appId, ext_id: "b" });

    const res = await handle(
      req("/api/releases/dismiss-all", { method: "POST", email: ADMIN, headers: JSON_ACCEPT }),
      { store },
    );
    const body = await jsonBody(res);
    expect(body["dismissed"]).toBe(2);
    expect(body["counts"]).toMatchObject({ inbox: 0 });
    store.close();
  });

  test("app-scoped dismiss-all returns that app's counts", async () => {
    const { store, appId } = seeded();
    const res = await handle(
      req(`/api/apps/${appId}/dismiss-all`, { method: "POST", email: ADMIN, headers: JSON_ACCEPT }),
      { store },
    );
    expect(await jsonBody(res)).toMatchObject({
      dismissed: 1,
      app: { id: appId, inbox: 0, dismissed: 1 },
    });
    store.close();
  });

  test("still 303s a plain form post, so the no-JS path is untouched", async () => {
    // The forms are real forms; the fetch layer is an enhancement over them.
    const { store, releaseId } = seeded();
    const res = await handle(
      req(`/api/releases/${releaseId}/dismiss`, { method: "POST", email: ADMIN }),
      { store },
    );
    expect(res.status).toBe(303);
    store.close();
  });

  test("an unauthorised fetch still gets the gate, not JSON", async () => {
    const { store, releaseId } = seeded();
    const res = await handle(
      req(`/api/releases/${releaseId}/dismiss`, { method: "POST", headers: JSON_ACCEPT }),
      { store },
    );
    // 302 to login — the script falls back to a form submit on a non-2xx,
    // which lands the browser on the login page rather than failing silently.
    expect(res.status).toBe(302);
    expect(store.listReleases()).toHaveLength(1);
    store.close();
  });
});

describe("progressive enhancement markup", () => {
  test("dismiss forms are real forms, annotated for the script", async () => {
    const { store, releaseId } = seeded();
    const body = await (await handle(req("/", { email: ADMIN }), { store })).text();

    // Real method and action, so it works with the script absent.
    expect(body).toContain('method="post"');
    expect(body).toContain(`action="${url(`/api/releases/${releaseId}/dismiss`)}"`);
    expect(body).toContain(`data-dismiss="${releaseId}"`);
    expect(body).toContain(`id="release-${releaseId}"`);
    expect(body).toContain("data-dismiss-all");
    store.close();
  });

  test("counts are addressable so they can update in place", async () => {
    const { store, appId } = seeded();
    const inbox = await (await handle(req("/"), { store })).text();
    expect(inbox).toContain('data-count="inbox"');

    const appPage = await (await handle(req(`/app/${appId}`), { store })).text();
    expect(appPage).toContain('data-count="app-inbox"');
    expect(appPage).toContain('data-count="app-dismissed"');
    store.close();
  });

  test("tells the script whether dismissed rows stay on screen", async () => {
    const { store, appId } = seeded();

    // Inbox hides them, so a dismissed card is removed…
    expect(await (await handle(req("/"), { store })).text()).toContain(
      'data-shows-dismissed="0"',
    );
    // …but the "all" view and app history keep them, so it relabels instead.
    expect(await (await handle(req("/?all=1"), { store })).text()).toContain(
      'data-shows-dismissed="1"',
    );
    expect(await (await handle(req(`/app/${appId}`), { store })).text()).toContain(
      'data-shows-dismissed="1"',
    );
    expect(await (await handle(req(`/app/${appId}?hide=1`), { store })).text()).toContain(
      'data-shows-dismissed="0"',
    );
    store.close();
  });
});

describe("POST /api/apps/:id/dismiss-all", () => {
  test("dismisses only that app's releases", async () => {
    const store = new Store(":memory:");
    const a = store.upsertApp({ name: "A", kind: "github", ref: "a/a" });
    const b = store.upsertApp({ name: "B", kind: "github", ref: "b/b" });
    store.insertRelease({ app_id: a.id, ext_id: "a1" });
    store.insertRelease({ app_id: a.id, ext_id: "a2" });
    store.insertRelease({ app_id: b.id, ext_id: "b1" });

    const res = await handle(
      req(`/api/apps/${a.id}/dismiss-all`, { method: "POST", email: ADMIN }),
      { store },
    );

    expect(res.status).toBe(303);
    // Clearing one noisy project must not clear everything else with it.
    expect(store.listReleases().map((r) => r.ext_id)).toEqual(["b1"]);
    store.close();
  });

  test("redirects back to the app page", async () => {
    const { store, appId } = seeded();
    const res = await handle(
      req(`/api/apps/${appId}/dismiss-all`, { method: "POST", email: ADMIN }),
      { store },
    );
    expect(res.headers.get("location")).toBe(url(`/app/${appId}`));
    store.close();
  });

  test("is gated like every other mutation", async () => {
    const { store, appId } = seeded();
    const res = await handle(req(`/api/apps/${appId}/dismiss-all`, { method: "POST" }), { store });
    expect(res.status).toBe(302);
    expect(store.listReleases()).toHaveLength(1);
    store.close();
  });

  test("shows the button only to an admin, and only with something to dismiss", async () => {
    const { store, appId, releaseId } = seeded();

    expect(await (await handle(req(`/app/${appId}`), { store })).text()).not.toContain(
      "Dismiss all",
    );
    const admin = await (await handle(req(`/app/${appId}`, { email: ADMIN }), { store })).text();
    expect(admin).toContain("Dismiss all");
    expect(admin).toContain("data-dismiss-all-count>1<");
    expect(admin).toContain("in Neovim");

    store.dismiss(releaseId);
    expect(
      await (await handle(req(`/app/${appId}`, { email: ADMIN }), { store })).text(),
    ).not.toContain("Dismiss all");
    store.close();
  });
});

describe("GET /roster", () => {
  test("lists apps, with the add form for admins only", async () => {
    const { store } = seeded();

    const anon = await (await handle(req("/roster"), { store })).text();
    expect(anon).toContain("neovim/neovim");
    expect(anon).toContain("1 tracked");
    expect(anon).not.toContain("Add");

    const admin = await (await handle(req("/roster", { email: ADMIN }), { store })).text();
    expect(admin).toContain("owner/repo or feed URL");
    expect(admin).toContain("Remove");
    store.close();
  });

  test("shows removed apps as restorable, by the form it gives them", async () => {
    const { store, appId } = seeded();
    store.deactivateApp(appId);
    const body = await (await handle(req("/roster", { email: ADMIN }), { store })).text();
    expect(body).toContain(">removed</td>");
    expect(await (await handle(req(`/app/${appId}`), { store })).text()).toContain(
      ">removed</span>",
    );

    const fields = body.matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)"/g);
    const sent = Object.fromEntries([...fields].map(([, name, value]) => [name, value]));
    await handle(req("/api/apps", { method: "POST", email: ADMIN, ...form(sent) }), { store });
    expect(store.listApps()).toMatchObject([{ id: appId, name: "Neovim" }]);
    store.close();
  });
});

describe("mutations require admin", () => {
  test("dismiss redirects an anonymous caller to login and changes nothing", async () => {
    const { store, releaseId } = seeded();
    const res = await handle(req(`/api/releases/${releaseId}/dismiss`, { method: "POST" }), {
      store,
    });

    expect(res.status).toBe(302);
    expect(store.listReleases()).toHaveLength(1); // untouched
    store.close();
  });

  test("dismiss 403s a signed-in non-admin", async () => {
    const { store, releaseId } = seeded();
    const res = await handle(
      req(`/api/releases/${releaseId}/dismiss`, { method: "POST", email: "someone@else.com" }),
      { store },
    );
    expect(res.status).toBe(403);
    expect(store.listReleases()).toHaveLength(1);
    store.close();
  });

  test("dismiss-all is gated too", async () => {
    const { store } = seeded();
    const res = await handle(req("/api/releases/dismiss-all", { method: "POST" }), { store });
    expect(res.status).toBe(302);
    expect(store.listReleases()).toHaveLength(1);
    store.close();
  });

  test("adding an app is gated", async () => {
    const { store } = seeded();
    const res = await handle(
      req("/api/apps", { method: "POST", ...form({ kind: "github", ref: "x/y" }) }),
      { store },
    );
    expect(res.status).toBe(302);
    expect(store.listApps()).toHaveLength(1);
    store.close();
  });

  test("removing an app is gated", async () => {
    const { store, appId } = seeded();
    const res = await handle(req(`/api/apps/${appId}/delete`, { method: "POST" }), { store });
    expect(res.status).toBe(302);
    expect(store.listApps()).toHaveLength(1);
    store.close();
  });
});

describe("POST /api/releases/:id/dismiss", () => {
  test("dismisses and redirects back", async () => {
    const { store, releaseId } = seeded();
    const res = await handle(
      req(`/api/releases/${releaseId}/dismiss`, {
        method: "POST",
        email: ADMIN,
        headers: { referer: `http://localhost${url("/")}?all=1` },
      }),
      { store },
    );

    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`${url("/")}?all=1`);
    expect(store.listReleases()).toHaveLength(0);
    // Dismissal also pulls it from a digest that hasn't gone out.
    expect(store.digestSet()).toHaveLength(0);
    store.close();
  });

  test("does not turn an off-origin Referer into an open redirect", async () => {
    const { store, releaseId } = seeded();
    const res = await handle(
      req(`/api/releases/${releaseId}/dismiss`, {
        method: "POST",
        email: ADMIN,
        headers: { referer: "https://evil.example.com/phish" },
      }),
      { store },
    );
    expect(res.headers.get("location")).toBe(url("/"));
    store.close();
  });

  test("falls back to the inbox when the Referer is unusable", async () => {
    const { store, releaseId } = seeded();
    const res = await handle(
      req(`/api/releases/${releaseId}/dismiss`, {
        method: "POST",
        email: ADMIN,
        headers: { referer: "::: not a url :::" },
      }),
      { store },
    );
    expect(res.headers.get("location")).toBe(url("/"));
    store.close();
  });
});

describe("POST /api/releases/dismiss-all", () => {
  test("clears the decks without deleting anything", async () => {
    const { store } = seeded();
    const res = await handle(
      req("/api/releases/dismiss-all", { method: "POST", email: ADMIN }),
      { store },
    );

    expect(res.status).toBe(303);
    expect(store.listReleases()).toHaveLength(0);
    expect(store.counts().releases).toBe(1); // hidden, not deleted
    store.close();
  });
});

describe("POST /api/apps", () => {
  test("adds an app from a form post", async () => {
    const { store } = seeded();
    const res = await handle(
      req("/api/apps", {
        method: "POST",
        email: ADMIN,
        ...form({ kind: "github", ref: "cli/cli" }),
      }),
      { store },
    );

    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(url("/roster"));
    const added = store.listApps().find((a) => a.ref === "cli/cli");
    expect(added?.name).toBe("github-cli"); // name defaulted from the ref
    store.close();
  });

  test("accepts JSON and returns the row for a curl caller", async () => {
    const { store } = seeded();
    const res = await handle(
      req("/api/apps", {
        method: "POST",
        email: ADMIN,
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ kind: "rss", ref: "https://example.com/feed", name: "Example" }),
      }),
      { store },
    );

    expect(res.status).toBe(201);
    expect((await jsonBody(res))["name"]).toBe("Example");
    store.close();
  });

  test("rejects a missing ref or an unknown kind", async () => {
    const { store } = seeded();

    const noRef = await handle(
      req("/api/apps", { method: "POST", email: ADMIN, ...form({ kind: "github", ref: "  " }) }),
      { store },
    );
    expect(noRef.status).toBe(400);

    const badKind = await handle(
      req("/api/apps", { method: "POST", email: ADMIN, ...form({ kind: "gopher", ref: "x" }) }),
      { store },
    );
    expect(badKind.status).toBe(400);
    expect(store.listApps()).toHaveLength(1);
    store.close();
  });

  test("re-adding a removed app restores it with its history", async () => {
    const { store, appId } = seeded();
    store.deactivateApp(appId);

    await handle(
      req("/api/apps", {
        method: "POST",
        email: ADMIN,
        ...form({ kind: "github", ref: "neovim/neovim", name: "Neovim" }),
      }),
      { store },
    );

    expect(store.listApps()).toHaveLength(1);
    expect(store.listAppHistory(appId)).toHaveLength(1);
    store.close();
  });
});

describe("app removal", () => {
  test("POST .../delete soft-removes and keeps the history", async () => {
    const { store, appId } = seeded();
    const res = await handle(
      req(`/api/apps/${appId}/delete`, { method: "POST", email: ADMIN }),
      { store },
    );

    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(url("/roster"));
    expect(store.listApps()).toHaveLength(0);
    // The archive the dashboard exists to show is still there.
    expect(store.listAppHistory(appId)).toHaveLength(1);
    store.close();
  });

  test("DELETE /api/apps/:id works for a curl caller", async () => {
    const { store, appId } = seeded();
    const res = await handle(
      req(`/api/apps/${appId}`, { method: "DELETE", email: ADMIN }),
      { store },
    );

    expect(res.status).toBe(200);
    expect(store.listApps()).toHaveLength(0);
    store.close();
  });

  test("DELETE of an unknown app is a 404", async () => {
    const { store } = seeded();
    const res = await handle(req("/api/apps/999", { method: "DELETE", email: ADMIN }), { store });
    expect(res.status).toBe(404);
    store.close();
  });

  test("DELETE is gated like every other mutation", async () => {
    const { store, appId } = seeded();
    const res = await handle(req(`/api/apps/${appId}`, { method: "DELETE" }), { store });
    expect(res.status).toBe(302);
    expect(store.listApps()).toHaveLength(1);
    store.close();
  });
});

describe("unknown routes", () => {
  test("404 inside the mount", async () => {
    const { store } = seeded();
    expect((await handle(req("/nope"), { store })).status).toBe(404);
    store.close();
  });

  test("404 outside the mount", async () => {
    const { store } = seeded();
    const res = await handle(new Request("http://localhost/elsewhere"), { store });
    expect(res.status).toBe(404);
    store.close();
  });

  test("404 for a POST to an unrouted admin path", async () => {
    const { store } = seeded();
    const res = await handle(req("/api/nope", { method: "POST", email: ADMIN }), { store });
    expect(res.status).toBe(404);
    store.close();
  });
});
