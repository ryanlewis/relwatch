// Which requests may change something, judged by the page that sent them.
import { describe, expect, test } from "bun:test";
import { Store } from "../db.js";
import { refuseCrossSite } from "./auth.js";
import { spawnDashboard } from "./dashboard.spawn.js";
import { handle } from "./routes.js";

// Matches src/test-env.ts, which puts this address in RW_ADMIN_EMAILS.
const ADMIN = { "x-exedev-email": "admin@example.com" };
const FORM = { "content-type": "application/x-www-form-urlencoded" };
const HOST = "relwatch.test";

type Headers = Record<string, string>;

function seeded(): Store {
  const store = new Store(":memory:");
  const app = store.upsertApp({ name: "Neovim", kind: "github", ref: "neovim/neovim" });
  store.insertRelease({ app_id: app.id, ext_id: "r1", tag: "v1" });
  return store;
}

/** Every byte of the database, so "nothing changed" leaves nothing out. */
const contents = (store: Store): string => store.db.serialize().toString("base64");

function send(store: Store, method: string, path: string, headers: Headers): Promise<Response> {
  const body = path === "/api/apps" && method === "POST" ? "kind=github&ref=cli/cli" : undefined;
  return handle(
    new Request(`http://${HOST}${path}`, {
      method,
      headers: { host: HOST, ...(body === undefined ? {} : FORM), ...headers },
      ...(body === undefined ? {} : { body }),
    }),
    { store },
  );
}

const MUTATIONS: readonly (readonly [method: string, path: string])[] = [
  ["POST", "/api/releases/1/dismiss"],
  ["POST", "/api/releases/dismiss-all"],
  ["POST", "/api/apps/1/dismiss-all"],
  ["POST", "/api/apps"],
  ["POST", "/api/apps/1/delete"],
  ["DELETE", "/api/apps/1"],
];

const EVIL = "https://evil.example";

const REFUSED: readonly (readonly [why: string, headers: Headers])[] = [
  ["another site", { "sec-fetch-site": "cross-site", origin: EVIL }],
  ["another site, Origin withheld", { "sec-fetch-site": "cross-site" }],
  ["a sibling subdomain", { "sec-fetch-site": "same-site", origin: "https://blog.relwatch.test" }],
  // The browser's own verdict wins over an Origin that would have passed.
  ["another site, our Origin", { "sec-fetch-site": "cross-site", origin: `https://${HOST}` }],
  ["an unknown Sec-Fetch-Site", { "sec-fetch-site": "elsewhere" }],
  ["an empty Sec-Fetch-Site", { "sec-fetch-site": "" }],
  ["another site over plain http", { origin: "http://evil.example" }],
  ["a sibling over plain http", { origin: `http://blog.${HOST}` }],
  ["a host ours is a prefix of", { origin: `http://${HOST}.evil.example` }],
  ["another port on our host", { origin: `http://${HOST}:8080` }],
  // `Referrer-Policy: unsafe-url` keeps the Origin on a post from https to http.
  ["https on our host, when we are http", { origin: `https://${HOST}` }],
  ["http on our host, when we are https", {
    origin: `http://${HOST}`, "x-forwarded-proto": "https",
  }],
  ["a sandboxed frame", { origin: "null" }],
  ["an unreadable Origin", { origin: "relwatch.test" }],
  ["another site, behind a proxy", { origin: EVIL, "x-forwarded-host": HOST }],
];

const ALLOWED: readonly (readonly [why: string, headers: Headers])[] = [
  ["curl", {}],
  ["our own page", { "sec-fetch-site": "same-origin", origin: `https://${HOST}` }],
  // A proxy adding `Referrer-Policy: no-referrer` nulls the Origin of our own forms.
  ["our own page, Origin nulled", { "sec-fetch-site": "same-origin", origin: "null" }],
  ["the user, not a page", { "sec-fetch-site": "none" }],
  ["our own page, Host rewritten", {
    "sec-fetch-site": "same-origin", origin: `https://${HOST}`, host: "127.0.0.1:8000",
  }],
  ["our own page over plain http", { origin: `http://${HOST}` }],
  ["a Host in another case, default port spelt out", {
    origin: `http://${HOST}`, host: "Relwatch.Test:80",
  }],
  ["a Host with a port", { origin: `http://${HOST}:8000`, host: `${HOST}:8000` }],
  ["a rewritten Host, original forwarded", {
    origin: `http://${HOST}`, host: "127.0.0.1:8000", "x-forwarded-host": HOST,
  }],
  ["a chain of proxies", {
    origin: `https://${HOST}`,
    host: "127.0.0.1:8000",
    "x-forwarded-host": `${HOST}, inner.test`,
    "x-forwarded-proto": "https, http",
  }],
  ["https, from a browser too old for Sec-Fetch-Site", {
    origin: `https://${HOST}`, "x-forwarded-proto": "https",
  }],
];

describe.each([...MUTATIONS])("%s %s", (method, path) => {
  test.each([...REFUSED])("is refused from %s", async (_why, headers) => {
    const store = seeded();
    const before = contents(store);
    const res = await send(store, method, path, { ...ADMIN, ...headers });
    expect(res.status).toBe(403);
    expect(contents(store)).toBe(before);
    store.close();
  });

  test.each([...ALLOWED])("is allowed from %s", async (_why, headers) => {
    const store = seeded();
    const before = contents(store);
    const res = await send(store, method, path, { ...ADMIN, ...headers });
    expect(res.status).toBe(method === "DELETE" ? 200 : 303);
    expect(contents(store)).not.toBe(before);
    store.close();
  });

  test("refuses another site before offering a login", async () => {
    const store = seeded();
    expect((await send(store, method, path, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await send(store, method, path, {})).status).toBe(302);
    store.close();
  });
});

test.each<[string, Headers]>([
  ["https", { "sec-fetch-site": "same-origin" }],
  ["plain http", { origin: `http://${HOST}` }],
])("the inline script's fetch still gets its JSON over %s", async (_scheme, own) => {
  const store = seeded();
  const script = { ...ADMIN, accept: "application/json", ...own };
  const res = await send(store, "POST", "/api/releases/1/dismiss", script);
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ ok: true, dismissed: 1 });
  store.close();
});

/**
 * Every path routes.ts names, read from its source, so a route added there later
 * is tried without anyone having to remember this file. That means each regex
 * literal starting `^\/`, however it is used, and each double-quoted string
 * starting with a slash. A path built any other way, or in another file, is not
 * seen.
 */
async function paths(): Promise<string[]> {
  const source = await Bun.file(`${import.meta.dir}/routes.ts`).text();
  const literal = [...source.matchAll(/"(\/[^"\s]*)"/g)].map((m) => m[1] ?? "");
  const pattern = [...source.matchAll(/\/(\^\\\/(?:\\.|[^\\/\n])*)\//g)].map((m) => {
    const path = (m[1] ?? "")
      .replace(/^\^|\$$/g, "")
      .replaceAll("\\/", "/")
      .replaceAll("(\\d+)", "1");
    // A pattern this can't turn into a path needs teaching here, not skipping.
    expect(path).toMatch(new RegExp(m[1] ?? ""));
    return path;
  });
  return [...new Set([...literal, ...pattern])];
}

describe("every route in the table", () => {
  test("is found by reading the source", async () => {
    expect(await paths()).toEqual(expect.arrayContaining(MUTATIONS.map(([, path]) => path)));
  });

  test("refuses another site, whatever the method", async () => {
    const store = seeded();
    const before = contents(store);
    const tries = (await paths()).flatMap((path) =>
      ["POST", "PUT", "PATCH", "DELETE"].map((method) => [method, path] as const),
    );
    const accepted = await Promise.all(
      tries.map(async ([method, path]) => {
        const res = await send(store, method, path, { ...ADMIN, "sec-fetch-site": "cross-site" });
        return res.status === 403 ? [] : [`${method} ${path}`];
      }),
    );
    expect(accepted.flat()).toEqual([]);
    expect(contents(store)).toBe(before);
    store.close();
  });

  test("changes nothing on GET, which any site can send", async () => {
    const store = seeded();
    const before = contents(store);
    const all = await paths();
    await Promise.all(all.map((path) => send(store, "GET", path, ADMIN)));
    expect(contents(store)).toBe(before);
    store.close();
  });
});

/** Host rewritten and nothing forwarded: the setup only this setting can rescue. */
const rewritten = (origin: string): Request =>
  new Request("http://127.0.0.1:8000/api/apps", {
    method: "POST",
    headers: { host: "127.0.0.1:8000", origin },
  });

describe("RW_DASHBOARD_URL", () => {
  test("names an address of ours the proxy hides", () => {
    const own = "http://relwatch.test:8080/releases";
    expect(refuseCrossSite(rewritten("http://relwatch.test:8080"), own)).toBeNull();
    expect(refuseCrossSite(rewritten("https://relwatch.test:8080"), own)?.status).toBe(403);
    expect(refuseCrossSite(rewritten("http://evil.example"), own)?.status).toBe(403);
    expect(refuseCrossSite(rewritten("null"), own)?.status).toBe(403);
  });

  test.each(["", "relwatch.test", "relwatch.test:8080", "/releases"])(
    "%j, which is not an address, allows nothing",
    (own) => {
      expect(refuseCrossSite(rewritten("http://relwatch.test"), own)?.status).toBe(403);
      expect(refuseCrossSite(rewritten("null"), own)?.status).toBe(403);
      expect(refuseCrossSite(rewritten("x:y"), own)?.status).toBe(403);
    },
  );

  test("is read from the environment, and the 403 names it", async () => {
    const dashboard = await spawnDashboard({
      RW_DASHBOARD_URL: "http://relwatch.test",
      RW_ADMIN_EMAILS: ADMIN["x-exedev-email"],
    });
    const post = (origin: string): Promise<Response> =>
      fetch(new URL("/api/releases/1/dismiss", dashboard.url), {
        method: "POST",
        headers: { ...ADMIN, origin },
        redirect: "manual",
      });
    try {
      const refused = await post("http://evil.example");
      expect(refused.status).toBe(403);
      expect(await refused.text()).toContain("RW_DASHBOARD_URL");
      expect((await post("http://relwatch.test")).status).toBe(303);
    } finally {
      await dashboard.stop();
    }
  });
});
