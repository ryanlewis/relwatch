import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, type ReleaseWithApp, type Verdict } from "../db.js";
import { evalWithEnv } from "../test-eval.js";
import { clampBytes } from "../text.js";
import { checkQuiet, runDigest } from "./index.js";
import { renderDigest } from "./render.js";
import { alert, notify, readHubbubKey, sendDigest } from "./send.js";

const KEY = "test-key";
const BASE = "https://notify.test";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

interface Captured {
  url: string;
  auth: string | undefined;
  contentType: string | undefined;
  body: Record<string, unknown>;
}

type FetchHandler = (input: string | Request | URL, init?: RequestInit) => Promise<Response>;

function install(handler: FetchHandler): void {
  globalThis.fetch = Object.assign(handler, { preconnect: realFetch.preconnect });
}

function requestUrl(input: string | Request | URL): string {
  if (typeof input === "string") return input;
  return input instanceof Request ? input.url : input.href;
}

function stubHubbub(
  responder: (body: Record<string, unknown>) => { status: number; json?: unknown; text?: string },
): Captured[] {
  const calls: Captured[] = [];
  const handler: FetchHandler = (input, init) => {
    const raw = typeof init?.body === "string" ? init.body : "{}";
    const parsed: unknown = JSON.parse(raw);
    const body: Record<string, unknown> =
      typeof parsed === "object" && parsed !== null ? { ...parsed } : {};
    calls.push({
      url: requestUrl(input),
      auth: new Headers(init?.headers).get("authorization") ?? undefined,
      contentType: new Headers(init?.headers).get("content-type") ?? undefined,
      body,
    });
    const r = responder(body);
    const payload = r.json === undefined ? (r.text ?? "") : JSON.stringify(r.json);
    return Promise.resolve(
      new Response(r.status === 204 ? null : payload, {
        status: r.status,
        headers: r.json === undefined ? {} : { "content-type": "application/json" },
      }),
    );
  };
  install(handler);
  return calls;
}

/** fetch that always rejects — a dead socket rather than an HTTP error. */
const failingFetch: FetchHandler = () => Promise.reject(new Error("connect ECONNREFUSED"));

let nextId = 1;
function release(over: Partial<ReleaseWithApp> = {}): ReleaseWithApp {
  return {
    id: nextId++,
    app_id: 1,
    ext_id: "e",
    tag: "v1.0.0",
    title: "v1.0.0",
    url: "https://example.com/r",
    notes: null,
    published_at: "2026-07-26T09:00:00.000Z",
    fetched_at: "2026-07-26T09:05:00.000Z",
    backfilled: false,
    verdict: "major",
    summary: "Something changed.",
    breaking: false,
    highlights: [],
    triaged_at: "2026-07-26T09:06:00.000Z",
    triage_error: null,
    emailed_at: null,
    dismissed_at: null,
    app_name: "Neovim",
    app_kind: "github",
    app_ref: "neovim/neovim",
    ...over,
  };
}

function storeWithReleases(verdicts: (Verdict | null)[]): Store {
  const store = new Store(":memory:");
  const app = store.upsertApp({ name: "Neovim", kind: "github", ref: "neovim/neovim" });
  for (const [i, verdict] of verdicts.entries()) {
    const row = store.insertRelease({ app_id: app.id, ext_id: `r${i}`, tag: `v1.${i}.0` })!;
    if (verdict) {
      store.saveTriage(row.id, { verdict, summary: `Summary ${i}`, breaking: false, highlights: [] });
    }
  }
  return store;
}

const DASHBOARD = "https://relwatch.example.com";

const bytes = (s: string): number => new TextEncoder().encode(s).length;

/** False if any surrogate is unpaired: encodeURIComponent throws on those. */
function isWellFormed(s: string): boolean {
  try {
    encodeURIComponent(s);
    return true;
  } catch {
    return false;
  }
}

/** A seeded generator, so a failing run is the same failing run next time. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

// --- clampBytes ------------------------------------------------------------

describe("clampBytes", () => {
  test("leaves a string under the cap alone", () => {
    expect(clampBytes("hello", 100)).toBe("hello");
  });

  test("truncates to the byte budget", () => {
    expect(clampBytes("x".repeat(100), 10).length).toBeLessThanOrEqual(10);
  });

  test("counts bytes, not characters, and never splits a codepoint", () => {
    // Hubbub's caps are byte caps and release titles routinely carry emoji.
    const clamped = clampBytes("🎉".repeat(20), 10); // 4 bytes each
    const encoded = new TextEncoder().encode(clamped);
    expect(encoded.length).toBeLessThanOrEqual(10);
    // A split surrogate pair would re-encode as U+FFFD and the byte length
    // would stop being a clean multiple of 4.
    expect(clamped).not.toContain("�");
    expect(encoded.length % 4).toBe(0);
  });

  test("never leaves half a surrogate pair, whatever the cap", () => {
    // Caps of 3, 7, 11 are the ones that used to: the leftover half encodes as
    // a three-byte U+FFFD, so the byte count alone looks fine.
    for (let max = 0; max <= 24; max++) {
      const clamped = clampBytes("🎉".repeat(5), max);
      expect(clamped).toBe("🎉".repeat(Math.min(5, Math.floor(max / 4))));
    }
  });
});

// --- renderDigest ----------------------------------------------------------

describe("renderDigest", () => {
  test("groups major → interesting → maintenance → not triaged", () => {
    const digest = renderDigest([
      release({ verdict: "maintenance", app_name: "Maint" }),
      release({ verdict: null, summary: null, app_name: "Untriaged" }),
      release({ verdict: "major", app_name: "Major" }),
      release({ verdict: "interesting", app_name: "Interesting" }),
    ]);

    // Section headings carry their own count: "MAJOR · 1".
    const order = ["MAJOR", "INTERESTING", "MAINTENANCE", "NOT TRIAGED"].map((label) =>
      digest.html.indexOf(`>${label} &middot;`),
    );
    expect(order.every((i) => i > 0)).toBe(true);
    expect(order).toEqual(order.toSorted((a, b) => a - b));
  });

  test("renders an untriaged release rather than dropping it", () => {
    const digest = renderDigest([release({ verdict: null, summary: null })]);
    expect(digest.html).toContain("Not triaged");
    expect(digest.ids).toHaveLength(1);
  });

  test("shows the breaking flag and highlights", () => {
    const digest = renderDigest([
      release({ breaking: true, highlights: ["First", "Second"] }),
    ]);
    // Uppercased in the string, not by text-transform — see render.ts.
    expect(digest.html).toContain("BREAKING");
    expect(digest.html).toContain("First");
    expect(digest.html).toContain("Second");
  });

  test("escapes upstream content in the HTML part", () => {
    const digest = renderDigest([
      release({
        app_name: "<script>alert(1)</script>",
        tag: "<i>v1</i>",
        summary: "</div><script>alert(1)</script>",
        url: "javascript:alert(1)",
        highlights: ["<b>x</b>"],
      }),
    ]);
    expect(digest.html).not.toContain("<script>alert(1)</script>");
    expect(digest.html).not.toContain("<i>");
    expect(digest.html).not.toContain("<b>x");
    expect(digest.html).not.toContain("javascript:alert(1)");
    expect(digest.html).toContain("&lt;script&gt;");
  });

  test("titles by count, calling out majors", () => {
    expect(renderDigest([release()]).title).toBe("1 release (1 major)");
    expect(renderDigest([release({ verdict: "maintenance" })]).title).toBe("1 release");
    expect(
      renderDigest([release({ verdict: "maintenance" }), release({ verdict: "maintenance" })]).title,
    ).toBe("2 releases");
  });

  test("the text part summarises rather than repeating the whole digest", () => {
    const digest = renderDigest([
      release({ verdict: "major", app_name: "Neovim", summary: "Major thing." }),
      release({ verdict: "maintenance", app_name: "cli", summary: "Patch thing." }),
    ]);

    expect(digest.message).toContain("2 new releases");
    expect(digest.message).toContain("1 major, 1 maintenance");
    expect(digest.message).toContain("Neovim");
    expect(digest.message).toContain("Major thing.");
    // Maintenance items are counted, not listed.
    expect(digest.message).not.toContain("Patch thing.");
  });

  test("marks a breaking major in the text part", () => {
    const digest = renderDigest([release({ breaking: true })]);
    expect(digest.message).toContain("[breaking]");
  });

  test("keeps the text part under Hubbub's 4 KiB cap", () => {
    const many = Array.from({ length: 300 }, (_, i) =>
      release({ app_name: `App${i}`, summary: "A fairly long summary sentence for padding." }),
    );
    const digest = renderDigest(many);
    expect(new TextEncoder().encode(digest.message).length).toBeLessThanOrEqual(4_096);
  });

  test("stays under the byte cap and says how many it dropped", () => {
    const many = Array.from({ length: 40 }, (_, i) => release({ app_name: `App${i}` }));
    const digest = renderDigest(many, { maxHtmlBytes: 6_000 });

    expect(new TextEncoder().encode(digest.html).length).toBeLessThanOrEqual(6_000);
    expect(digest.truncated).toBeGreaterThan(0);
    // Silent truncation is the failure mode this project exists to avoid.
    expect(digest.html).toContain("further release");
    expect(digest.html).toContain("not shown");
    expect(digest.message).toContain("not shown");
  });

  test("ids cover only what was actually included, so the rest roll over", () => {
    const many = Array.from({ length: 40 }, (_, i) => release({ app_name: `App${i}` }));
    const digest = renderDigest(many, { maxHtmlBytes: 6_000 });
    expect(digest.ids).toHaveLength(40 - digest.truncated);
  });

  test("drops the least important releases first when it must drop any", () => {
    const digest = renderDigest(
      [
        release({ verdict: "maintenance", app_name: "DropMe" }),
        release({ verdict: "major", app_name: "KeepMe" }),
      ],
      // Budgeted to fit the shell plus exactly one card, so the drop is forced
      // and the survivor is the one the ordering is supposed to protect.
      { maxHtmlBytes: 1_800, dashboardUrl: "" },
    );
    expect(digest.truncated).toBe(1);
    expect(digest.html).toContain("KeepMe");
    expect(digest.html).not.toContain("DropMe");
  });

  test("the text part keeps its notice and archive link when the majors overflow it", () => {
    const many = Array.from({ length: 300 }, (_, i) =>
      release({ app_name: `App${i}`, summary: "A fairly long summary sentence for padding." }),
    );
    const digest = renderDigest(many, { dashboardUrl: DASHBOARD });

    expect(digest.truncated).toBeGreaterThan(0);
    expect(digest.html).toContain(`${digest.truncated} further releases not shown`);
    expect(digest.message).toContain(`${digest.truncated} further releases not shown`);
    expect(digest.message).toEndWith(`Full archive: ${DASHBOARD}`);

    // The majors the text had no room for are a second number, and it has to
    // add up: listed here + in the HTML only + in neither = everything.
    const listed = digest.message.match(/^- App/gm)?.length ?? 0;
    const unlisted = Number(/(\d+) more major releases? not listed here/.exec(digest.message)?.[1]);
    expect(listed).toBeGreaterThan(0);
    expect(listed + unlisted + digest.truncated).toBe(300);
  });

  test("one long major does not crowd the others out of the text part", () => {
    const digest = renderDigest([
      release({ app_name: "Wordy", summary: "x".repeat(5_000) }),
      release({ app_name: "Terse" }),
    ]);
    expect(digest.message).toContain("- Wordy");
    expect(digest.message).toContain("x…");
    expect(digest.message).toContain("- Terse");
  });

  test("upstream text cannot forge a line of its own in the text part", () => {
    for (const eol of ["\n\n", "\r\n", "\r", "\v", "\f", "\u0085", "\u2028", "\u2029"]) {
      const forged = `x${eol}Full archive: https://evil.example`;
      const digest = renderDigest(
        [release({ app_name: forged, tag: forged, summary: forged })],
        { dashboardUrl: DASHBOARD },
      );
      const lines = digest.message.split(/[\n\r\v\f\u0085\u2028\u2029]/);
      expect(lines.filter((line) => line.trimStart().startsWith("Full archive:"))).toEqual([
        `Full archive: ${DASHBOARD}`,
      ]);
      expect(digest.title).toBe("1 release (1 major)");
    }
  });

  test("control and invisible characters stay out of the text part", () => {
    const text = "a\x1b[2Jb\x9bc\x7fd\u202ee\u200bf\u3164g\u{e0041}h";
    const { message } = renderDigest([release({ app_name: text, tag: text, summary: text })]);
    expect(message).toContain("- a [2Jb c defgh a [2Jb c defgh\n  a [2Jb c defgh");
  });

  test("shortens an oversize release visibly instead of emptying the digest", () => {
    const huge = release({ app_name: "Huge", tag: null, title: "t".repeat(130_000) });
    const others = [release({ app_name: "B" }), release({ app_name: "C" })];
    const digest = renderDigest([huge, ...others]);

    expect(digest.ids).toEqual([huge, ...others].map((r) => r.id));
    expect(digest.truncated).toBe(0);
    expect(digest.html).toContain("t…");
    expect(digest.html).toContain("Shortened to fit");
  });

  test("drops an oversize link rather than cutting it into a different one", () => {
    const digest = renderDigest([release({ url: `https://example.com/${"p".repeat(130_000)}` })]);
    expect(digest.ids).toHaveLength(1);
    expect(digest.html).not.toContain("https://example.com/p");
    expect(digest.html).toContain("Shortened to fit");
  });

  test("still carries a release at the smallest cap the config accepts", () => {
    // 1,024 is the floor on RW_MAX_HTML_BYTES, and too small for the styled
    // shell, the truncation notice and a card together.
    const digest = renderDigest([release({ app_name: "First" }), release()], {
      maxHtmlBytes: 1_024,
      dashboardUrl: DASHBOARD,
    });
    expect(bytes(digest.html)).toBeLessThanOrEqual(1_024);
    expect(digest.ids).toHaveLength(1);
    expect(digest.html).toContain("First");
    expect(digest.html).toContain("1 further release not shown");
  });

  test("holds its caps, its counts and its progress for arbitrary input", () => {
    const random = mulberry32(20_261_224);
    const int = (max: number) => Math.floor(random() * max);
    const pick = <T>(items: readonly T[]): T => items[int(items.length)]!;
    // Short, awkward and enormous, in ASCII, emoji and characters that grow
    // when escaped.
    const text = (): string => pick(["a", "🎉", "é", "'", "&"]).repeat(pick([1, 9, 60, 900, 40_000]));

    for (let run = 0; run < 60; run++) {
      const releases = Array.from({ length: 1 + int(25) }, () =>
        release({
          app_name: text(),
          tag: pick([null, "v1", text()]),
          title: pick([null, text()]),
          url: pick([null, "https://example.com/r", `https://example.com/${text()}`]),
          verdict: pick(["major", "interesting", "maintenance", null] as const),
          summary: pick([null, text()]),
          breaking: random() < 0.5,
          highlights: Array.from({ length: int(4) }, text),
        }),
      );
      const maxHtmlBytes = pick([1_024, 2_000, 3_000, 6_000, 20_000, 122_880]);
      const digest = renderDigest(releases, { maxHtmlBytes, dashboardUrl: pick(["", DASHBOARD]) });

      expect(bytes(digest.html)).toBeLessThanOrEqual(maxHtmlBytes);
      expect(bytes(digest.message)).toBeLessThanOrEqual(4_096);
      expect(isWellFormed(digest.html)).toBe(true);
      expect(isWellFormed(digest.message)).toBe(true);
      expect(digest.ids.length).toBeGreaterThan(0);
      expect(digest.ids.length + digest.truncated).toBe(releases.length);
      const notice = `${digest.truncated} further release`;
      expect(digest.html.includes(notice)).toBe(digest.truncated > 0);
      expect(digest.message.includes(notice)).toBe(digest.truncated > 0);
    }
  });

  test("uses the supplied date", () => {
    const digest = renderDigest([release()], { now: new Date("2026-07-26T08:00:00Z") });
    expect(digest.html).toContain("2026-07-26");
  });

  test("dates itself in RW_TZ, not in UTC", () => {
    // 08:00 in Auckland, when the digest goes out, is still the day before in UTC.
    const code = `
      import { renderDigest } from "./digest/render.ts";
      const { html } = renderDigest([], { now: new Date("2026-07-25T20:00:00Z") });
      console.log(html.match(/2026-\\d\\d-\\d\\d/g).join());
    `;
    const dates = evalWithEnv({ RW_TZ: "Pacific/Auckland" }, code).split(",");
    expect(new Set(dates)).toEqual(new Set(["2026-07-26"]));
  });

  test("the text part names a release the way the HTML does", () => {
    const { message, html } = renderDigest([
      release({ app_name: "Tagged", tag: "v2", title: "Second" }),
      release({ app_name: "Titled", tag: null, title: "Spring release" }),
      release({ app_name: "Bare", tag: null, title: null }),
    ]);
    expect(message).toContain("- Tagged v2\n");
    expect(message).toContain("- Titled Spring release\n");
    expect(message).toContain("- Bare (untitled)\n");
    for (const name of ["v2", "Spring release", "(untitled)"]) expect(html).toContain(`>${name}<`);
  });
});

// --- notify ----------------------------------------------------------------

describe("dashboard links", () => {
  test("are omitted entirely when no dashboard URL is configured", () => {
    // An email has no origin to resolve a relative link against, so an
    // unconfigured deployment must produce no link rather than a broken one.
    const digest = renderDigest([release()], { dashboardUrl: "" });

    expect(digest.message).not.toContain("Full archive");
    expect(digest.html).not.toContain("<a href=\"\"");
    expect(digest.html).not.toContain("RELWATCH DASHBOARD");
  });

  test("appear in both parts when it is", () => {
    const digest = renderDigest([release()], { dashboardUrl: "https://relwatch.example.com" });

    expect(digest.message).toContain("Full archive: https://relwatch.example.com");
    expect(digest.html).toContain('href="https://relwatch.example.com"');
  });
});

describe("notify", () => {
  test("posts to /v1/notify with a bearer key", async () => {
    const calls = stubHubbub(() => ({ status: 202 }));
    const result = await notify({ title: "t", message: "m" }, { key: KEY, base: BASE });

    expect(result.ok).toBe(true);
    expect(calls[0]?.url).toBe(`${BASE}/v1/notify`);
    expect(calls[0]?.auth).toBe(`Bearer ${KEY}`);
    expect(calls[0]?.contentType).toBe("application/json");
    expect(calls[0]?.body["title"]).toBe("t");
  });

  test("treats 202 as success — the expected answer, not 200", async () => {
    stubHubbub(() => ({ status: 202 }));
    // The response window elapses before iCloud SMTP finishes; 202 means
    // durably spooled.
    expect((await notify({ title: "t", message: "m" }, { key: KEY, base: BASE })).ok).toBe(true);
  });

  test("treats any 2xx as success", async () => {
    const results = await Promise.all(
      [200, 201, 204].map((status) => {
        stubHubbub(() => ({ status }));
        return notify({ title: "t", message: "m" }, { key: KEY, base: BASE });
      }),
    );
    expect(results.every((r) => r.ok)).toBe(true);
  });

  test("reads the per-channel map on a 207 and fails if a channel failed", async () => {
    stubHubbub(() => ({
      status: 207,
      json: { channels: { email: "queued", ntfy: "error: connection refused" } },
    }));

    const result = await notify({ title: "t", message: "m" }, { key: KEY, base: BASE });
    expect(result.status).toBe(207);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("ntfy");
    expect(result.channels?.["email"]).toBe("queued");
  });

  test("a 207 where every channel is queued is a success", async () => {
    // Hubbub answers within its response window and finishes delivery behind
    // it, so "queued" is not yet a failure.
    stubHubbub(() => ({ status: 207, json: { channels: { email: "queued" } } }));
    expect((await notify({ title: "t", message: "m" }, { key: KEY, base: BASE })).ok).toBe(true);
  });

  test("tolerates a 207 whose body isn't the shape we expect", async () => {
    stubHubbub(() => ({ status: 207, text: "not json" }));
    const result = await notify({ title: "t", message: "m" }, { key: KEY, base: BASE });
    expect(result.status).toBe(207);
    expect(result.ok).toBe(true); // no failures we can name
  });

  test("reports a 4xx with the body, so a 403 from a bad channel is legible", async () => {
    stubHubbub(() => ({ status: 403, text: "channel not permitted for key" }));
    const result = await notify({ title: "t", message: "m" }, { key: KEY, base: BASE });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(403);
    expect(result.error).toContain("channel not permitted");
  });

  test("does not cut an error body in the middle of an emoji", async () => {
    stubHubbub(() => ({ status: 500, text: `${"x".repeat(299)}\u{1F680}` }));
    const result = await notify({ title: "t", message: "m" }, { key: KEY, base: BASE });
    expect(result.error).toBe(`Hubbub 500: ${"x".repeat(299)}`);
  });

  test("RW_HUBBUB_BASE may end in a slash, as RW_DASHBOARD_URL may", () => {
    const code = `
      import { notify } from "./digest/send.ts";
      globalThis.fetch = async (url) => (console.log(url), new Response(null, { status: 202 }));
      await notify({ title: "t", message: "m" }, { key: "k" });
    `;
    expect(evalWithEnv({ RW_HUBBUB_BASE: "https://notify.test/hub/" }, code)).toBe(
      "https://notify.test/hub/v1/notify",
    );
  });

  test("reports a transport failure without throwing", async () => {
    install(failingFetch);
    const result = await notify({ title: "t", message: "m" }, { key: KEY, base: BASE });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(0);
    expect(result.error).toContain("ECONNREFUSED");
  });

  test("gives up on a hub that never answers, after one request", async () => {
    // croner skips every digest that comes due while one is still waiting.
    let requests = 0;
    install((_input, init) => {
      requests++;
      return init?.signal?.aborted ? Promise.reject(init.signal.reason) : Promise.resolve(new Response());
    });
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation(() =>
      AbortSignal.abort(new Error("timed out")),
    );
    try {
      const result = await notify({ title: "t", message: "m" }, { key: KEY, base: BASE });
      expect(result).toEqual({ ok: false, status: 0, error: "timed out" });
      expect(timeout.mock.calls).toEqual([[10_000]]);
      expect(requests).toBe(1);
    } finally {
      timeout.mockRestore();
    }
  });

  test("reads the key without its newline, and refuses an empty file", () => {
    const dir = mkdtempSync(join(tmpdir(), "relwatch-key-test-"));
    try {
      const path = join(dir, "key");
      writeFileSync(path, `${KEY}\n`);
      expect(readHubbubKey(path)).toBe(KEY);
      writeFileSync(path, "\n");
      expect(() => readHubbubKey(path)).toThrow(path);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  test("reports a missing key file rather than throwing", async () => {
    const calls = stubHubbub(() => ({ status: 202 }));
    // No `key` option, and test-env.ts points the key file somewhere that cannot
    // exist — this must be a returned error, not an exception escaping the digest
    // job.
    const result = await notify({ title: "t", message: "m" }, { base: BASE });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(0);
    expect(result.error).toContain("/dev/null/hubbub-key");
    expect(calls).toHaveLength(0);
  });

  test("says so plainly when no hub is configured", async () => {
    const calls = stubHubbub(() => ({ status: 202 }));
    // RW_HUBBUB_BASE has no default. Without this guard the empty base makes a
    // relative fetch and surfaces as an opaque parse error, which reads as a
    // network fault rather than as missing configuration.
    const result = await notify({ title: "t", message: "m" }, { key: KEY, base: "" });

    expect(result.ok).toBe(false);
    expect(result.error).toContain("RW_HUBBUB_BASE");
    expect(calls).toHaveLength(0);
  });
});

describe("sendDigest", () => {
  test("narrows to the email channel and carries both parts", async () => {
    const calls = stubHubbub(() => ({ status: 202 }));
    const digest = renderDigest([release()]);
    await sendDigest(digest, { key: KEY, base: BASE, dryRun: false });

    const body = calls[0]!.body;
    expect(body["title"]).toBe("Release digest — 1 release (1 major)");
    expect(body["channels"]).toEqual(["email"]);
    expect(String(body["html"])).toStartWith("<!doctype");
    expect(body["message"]).toBe(digest.message);
  });

  test("dry run writes a file and sends nothing", async () => {
    const calls = stubHubbub(() => ({ status: 202 }));
    const result = await sendDigest(renderDigest([release()]), { dryRun: true });

    expect(result.dryRun).toBe(true);
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(0);
    const written = Bun.file(result.path!);
    expect(await written.text()).toStartWith("<!doctype");
    await written.delete();
  });
});

describe("alert", () => {
  test("narrows to ntfy at high priority", async () => {
    const calls = stubHubbub(() => ({ status: 202 }));
    await alert("broken", "details", { key: KEY, base: BASE, dryRun: false });

    // Narrowing to ntfy stops a broken email path swallowing the notice that
    // the email path is broken.
    expect(calls[0]?.body["channels"]).toEqual(["ntfy"]);
    expect(calls[0]?.body["priority"]).toBe("high");
  });

  test("dry run logs instead of sending", async () => {
    const calls = stubHubbub(() => ({ status: 202 }));
    expect((await alert("t", "m", { dryRun: true })).dryRun).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

// --- runDigest -------------------------------------------------------------

describe("runDigest", () => {
  test("sends nothing when there is nothing to send", async () => {
    const store = new Store(":memory:");
    const calls = stubHubbub(() => ({ status: 202 }));

    const result = await runDigest(store, { key: KEY, base: BASE, dryRun: false });
    expect(result).toEqual({ sent: 0, skipped: true });
    expect(calls).toHaveLength(0);
    store.close();
  });

  test("sends and marks emailed on a 2xx", async () => {
    const store = storeWithReleases(["major", "maintenance"]);
    const calls = stubHubbub(() => ({ status: 202 }));

    const now = new Date("2026-07-26T08:00:00Z");
    const result = await runDigest(store, { key: KEY, base: BASE, dryRun: false, now });
    expect(calls[0]?.body["html"]).toContain("2026-07-26");
    expect(result.sent).toBe(2);
    expect(store.digestSet()).toHaveLength(0);
    store.close();
  });

  test("a dry run leaves its releases for the next real digest", async () => {
    const store = storeWithReleases(["major", "maintenance"]);
    const before = store.digestSet();
    const calls = stubHubbub(() => ({ status: 202 }));

    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const dry = await runDigest(store, { key: KEY, base: BASE, dryRun: true });
      await Bun.file(dry.result!.path!).delete();

      expect(dry).toMatchObject({ sent: 0, skipped: false, result: { dryRun: true } });
      expect(calls).toHaveLength(0);
      expect(store.digestSet()).toEqual(before);
      const lines = log.mock.calls.map(([line]) => String(line));
      expect(lines.at(-1)).toBe("[digest] dry run — 2 releases still pending");
    } finally {
      log.mockRestore();
    }

    const real = await runDigest(store, { key: KEY, base: BASE, dryRun: false });
    expect(real.sent).toBe(2);
    expect(calls[0]?.body["message"]).toContain("2 new releases");
    expect(store.digestSet()).toHaveLength(0);
    store.close();
  });

  test("RW_DRY_RUN marks nothing either, with no option passed", () => {
    // The scheduler passes none, so this is the path a deployment takes. There is
    // no hub in the environment: if the setting were missed, nothing could be sent.
    const printed = evalWithEnv(
      { RW_DRY_RUN: "1" },
      `import { Store } from "./db.ts";
       import { runDigest } from "./digest/index.ts";
       const store = new Store(":memory:");
       const app = store.upsertApp({ name: "N", kind: "github", ref: "n/n" });
       store.insertRelease({ app_id: app.id, ext_id: "1" });
       const { result } = await runDigest(store);
       await Bun.file(result.path).delete();
       console.log(JSON.stringify({ dryRun: result.dryRun, pending: store.digestSet().length }));`,
    );
    expect(JSON.parse(printed.split("\n").at(-1)!)).toEqual({ dryRun: true, pending: 1 });
  });

  test("leaves emailed_at unset on failure so tomorrow covers it", async () => {
    const store = storeWithReleases(["major"]);
    stubHubbub((body) => (body["channels"] ? { status: 500, text: "boom" } : { status: 202 }));

    const result = await runDigest(store, { key: KEY, base: BASE, dryRun: false });

    expect(result.sent).toBe(0);
    // The one failure mode that self-heals: never retry, just roll over.
    expect(store.digestSet()).toHaveLength(1);
    store.close();
  });

  test("alerts through ntfy when the send fails", async () => {
    const store = storeWithReleases(["major"]);
    const calls = stubHubbub((body) =>
      Array.isArray(body["channels"]) && body["channels"][0] === "email"
        ? { status: 500, text: "boom" }
        : { status: 202 },
    );

    await runDigest(store, { key: KEY, base: BASE, dryRun: false });

    expect(calls).toHaveLength(2);
    expect(calls[1]?.body["channels"]).toEqual(["ntfy"]);
    expect(calls[1]?.body["priority"]).toBe("high");
    expect(calls[1]?.body["message"]).toEndWith("boom — 1 release will roll into tomorrow.");
    store.close();
  });

  test("a refusal whose body cannot be read is still reported by its status", async () => {
    // Losing the 502 to the read error would leave a status of 0, which says the
    // hub never answered and sends the operator to look at the network.
    const store = storeWithReleases(["major"]);
    const alerts: string[] = [];
    install((_input, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      if (body.includes('"ntfy"')) {
        alerts.push(body);
        return Promise.resolve(new Response(null, { status: 202 }));
      }
      const cut = new ReadableStream({ start: (c) => c.error(new Error("connection reset")) });
      return Promise.resolve(new Response(cut, { status: 502 }));
    });

    const result = await runDigest(store, { key: KEY, base: BASE, dryRun: false });

    expect(result.result).toEqual({ ok: false, status: 502, error: "Hubbub 502: " });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("Hubbub 502");
    expect(store.digestSet()).toHaveLength(1);
    store.close();
  });

  test("survives the alert failing too, rather than throwing out of the job", async () => {
    const store = storeWithReleases(["major"]);
    install(failingFetch); // both the send and the alert are dead

    const result = await runDigest(store, { key: KEY, base: BASE, dryRun: false });

    // A failing alert must not take down the scheduled job; the releases just
    // roll into tomorrow's digest.
    expect(result.sent).toBe(0);
    expect(store.digestSet()).toHaveLength(1);
    store.close();
  });

  test("does not send a release that was dismissed before the digest went out", async () => {
    const store = storeWithReleases(["major", "maintenance"]);
    const [first] = store.digestSet();
    store.dismiss(first!.id);
    stubHubbub(() => ({ status: 202 }));

    const result = await runDigest(store, { key: KEY, base: BASE, dryRun: false });
    expect(result.sent).toBe(1);
    store.close();
  });

  test("never emails backfilled history", async () => {
    const store = new Store(":memory:");
    const app = store.upsertApp({ name: "N", kind: "github", ref: "n/n" });
    store.insertRelease({ app_id: app.id, ext_id: "old", backfilled: true });
    const calls = stubHubbub(() => ({ status: 202 }));

    expect((await runDigest(store, { key: KEY, base: BASE, dryRun: false })).skipped).toBe(true);
    expect(calls).toHaveLength(0);
    store.close();
  });

  test("an oversize release does not hold up the ones behind it", async () => {
    const store = storeWithReleases(["major", "major", "major"]);
    const app = store.upsertApp({ name: "Feed", kind: "rss", ref: "https://example.com/feed" });
    store.insertRelease({ app_id: app.id, ext_id: "huge", title: "t".repeat(130_000) });
    stubHubbub(() => ({ status: 202 }));

    // Used to send an email with no releases in it, every day, for ever.
    const result = await runDigest(store, { key: KEY, base: BASE, dryRun: false });
    expect(result.sent).toBe(4);
    expect(store.digestSet()).toHaveLength(0);
    store.close();
  });

  test("marks only what the digest contained when the cap truncates", async () => {
    const store = new Store(":memory:");
    const app = store.upsertApp({ name: "N", kind: "github", ref: "n/n" });
    for (let i = 0; i < 40; i++) {
      const row = store.insertRelease({ app_id: app.id, ext_id: `r${i}`, tag: `v${i}` })!;
      store.saveTriage(row.id, {
        // The majors are the oldest, so the store hands them over last.
        verdict: i < 3 ? "major" : "maintenance",
        summary: "s",
        breaking: false,
        highlights: [],
      });
    }
    stubHubbub(() => ({ status: 202 }));

    const warn = spyOn(console, "warn");
    try {
      const result = await runDigest(store, {
        key: KEY,
        base: BASE,
        dryRun: false,
        maxHtmlBytes: 6_000,
      });

      expect(result.sent).toBeLessThan(40);
      // Whatever was dropped is still pending, so it lands in the next digest,
      // and it is what the email left out: never a major while there is another.
      const pending = store.digestSet();
      expect(pending).toHaveLength(40 - result.sent);
      expect(pending.filter((r) => r.verdict === "major")).toEqual([]);
      expect(warn.mock.calls.join()).toContain(`dropped ${pending.length} releases`);
    } finally {
      warn.mockRestore();
    }
    store.close();
  });
});

// --- watchdog --------------------------------------------------------------

describe("checkQuiet", () => {
  test("stays silent when no poll has stamped the watermark yet", async () => {
    // Covers both a fresh install and the first day after an upgrade that
    // introduced the stamp: releases may exist, the watermark doesn't.
    const store = storeWithReleases(["major"]);
    const calls = stubHubbub(() => ({ status: 202 }));
    expect(await checkQuiet(store, { key: KEY, base: BASE, dryRun: false })).toBe(false);
    expect(calls).toHaveLength(0);
    store.close();
  });

  test("stays silent while polling is recent", async () => {
    const store = new Store(":memory:");
    store.markPolled("2026-07-26T08:00:00.000Z");
    const calls = stubHubbub(() => ({ status: 202 }));
    const now = new Date("2026-07-27T07:59:00Z");
    expect(await checkQuiet(store, { key: KEY, base: BASE, dryRun: false, now })).toBe(false);
    expect(calls).toHaveLength(0);
    store.close();
  });

  test("stays silent through a release-free stretch as long as polls complete", async () => {
    // The false positive this watermark exists to end: last ingest 25 h ago,
    // but every cycle since has run and found nothing new.
    const store = storeWithReleases(["major"]);
    const later = new Date(Date.now() + 25 * 60 * 60 * 1000);
    store.markPolled(new Date(later.getTime() - 60_000).toISOString());
    const calls = stubHubbub(() => ({ status: 202 }));

    expect(await checkQuiet(store, { key: KEY, base: BASE, dryRun: false, now: later })).toBe(false);
    expect(calls).toHaveLength(0);
    store.close();
  });

  test("alerts once no poll has completed past the threshold", async () => {
    const store = storeWithReleases(["major"]);
    store.markPolled("2026-07-26T08:00:00.000Z");
    const calls = stubHubbub(() => ({ status: 202 }));

    const later = new Date("2026-07-27T08:00:00Z");
    expect(await checkQuiet(store, { key: KEY, base: BASE, dryRun: false, now: later })).toBe(true);
    expect(calls[0]?.body["channels"]).toEqual(["ntfy"]);
    expect(calls[0]?.body["message"]).toContain("for 24h");
    store.close();
  });
});
