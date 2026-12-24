// Where a mutation sends the browser afterwards, and which paths are pages.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Store } from "../db.js";
import { handle } from "./routes.js";

// Matches src/test-env.ts, which puts this address in RW_ADMIN_EMAILS.
const ADMIN = "admin@example.com";
const ORIGIN = "http://relwatch.test";

type Send = (path: string, init?: RequestInit) => Promise<Response>;

function seeded(): { store: Store; send: Send } {
  const store = new Store(":memory:");
  const app = store.upsertApp({ name: "Neovim", kind: "github", ref: "neovim/neovim" });
  store.insertRelease({ app_id: app.id, ext_id: "r1", tag: "v1" });
  return { store, send: (path, init) => handle(new Request(ORIGIN + path, init), { store }) };
}

async function locationAfter(
  send: Send,
  path: string,
  headers: Record<string, string>,
): Promise<string> {
  const res = await send(path, { method: "POST", headers, redirect: "manual" });
  return res.headers.get("location") ?? `no Location, status ${res.status}`;
}

const dismissFrom = (send: Send, referer: string, base = ""): Promise<string> =>
  locationAfter(send, `${base}/api/releases/1/dismiss`, { "x-exedev-email": ADMIN, referer });

async function loginReturnFrom(
  send: Send,
  headers: Record<string, string>,
  base = "",
): Promise<string | null> {
  const location = await locationAfter(send, `${base}/api/releases/1/dismiss`, headers);
  const login = new URL(location, ORIGIN);
  expect(login.origin + login.pathname).toBe(`${ORIGIN}/__exe.dev/login`);
  return login.searchParams.get("redirect");
}

// --- seeded Referers -------------------------------------------------------

/** mulberry32: small, and the same sequence on every run. */
function prng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Pieces that matter to a URL parser, joined at random. */
function* referers(count: number, base: string): Generator<string> {
  const next = prng(20261224);
  const pick = (from: readonly string[]): string => from[Math.floor(next() * from.length)] ?? "";
  const starts = [ORIGIN, "https://evil.example", "http://u:p@evil.example", "//evil.example", "x:", ""];
  const parts = [
    "/", "//", "\\", "/\\", "\t", ".", "..", "/./", "/../", "%2F", "%5C", "%09", "%0d%0a", "@", ":",
    "?", "#", " ", "evil.example", "javascript:", "/roster", "/app/1", "?all=1", "&verdict=major",
    base, `${base}/`, `${base}-evil`,
  ];
  for (let i = 0; i < count; i++) {
    let out = pick(starts) + (next() < 0.5 ? base : "");
    for (let n = Math.floor(next() * 6); n > 0; n--) out += pick(parts);
    yield out;
  }
}

/** Every redirect from every generated Referer is a route of this dashboard. */
async function expectAllStayHome(send: Send, base: string): Promise<void> {
  const expectHome = async (referer: string, target: string): Promise<void> => {
    const landed = new URL(target, `${ORIGIN}${base}/api/releases/1/dismiss`);
    const where = `${JSON.stringify(referer)} -> ${target}`;
    expect(landed.origin, where).toBe(ORIGIN);
    expect(landed.pathname.startsWith(`${base}/`), where).toBe(true);
    // The router's own 404, as opposed to an app that doesn't exist.
    const page = await send(landed.pathname + landed.search);
    expect(await page.text(), where).not.toBe("not found\n");
  };
  await Promise.all(
    [...referers(500, base)].map(async (referer) => {
      await expectHome(referer, await dismissFrom(send, referer, base));
      await expectHome(referer, (await loginReturnFrom(send, { referer }, base)) ?? "");
    }),
  );
}

// --- tests -----------------------------------------------------------------

describe("redirect after a mutation", () => {
  const HOSTILE = [
    "https://evil.example//evil.example/x",
    "https://evil.example/\\evil.example/x",
    "https://evil.example/\\/evil.example/x",
    "https://evil.example/\t/evil.example/x",
    "https://evil.example/.//evil.example/x",
    "https://evil.example/%2F%2Fevil.example/x",
    "https://evil.example/%5Cevil.example/x",
    "https://user:pass@evil.example//evil.example",
    "x://evil.example//evil.example/x",
    "https://evil.example/phish",
    // On our own origin, but not a page a browser can GET.
    `${ORIGIN}/api/releases/1/dismiss`,
    `${ORIGIN}/healthz`,
    `${ORIGIN}/app/1/../../api/apps`,
  ];

  test.each(HOSTILE)("%j falls back to the inbox", async (referer) => {
    const { store, send } = seeded();
    expect(await dismissFrom(send, referer)).toBe("/");
    store.close();
  });

  test.each([
    ["/", "/"],
    ["/?verdict=major&all=1", "/?verdict=major&all=1"],
    ["/?app=1#release-1", "/?app=1"],
    ["/app/1?hide=1", "/app/1?hide=1"],
    ["/roster", "/roster"],
  ])("returns to %j with its filters", async (from, to) => {
    const { store, send } = seeded();
    // The second is what a TLS-terminating proxy produces: the browser's origin
    // shares neither scheme nor host with the request that reaches us.
    expect(await dismissFrom(send, `${ORIGIN}${from}`)).toBe(to);
    expect(await dismissFrom(send, `https://public.example${from}`)).toBe(to);
    store.close();
  });

  test("stays on this dashboard for any Referer", async () => {
    const { store, send } = seeded();
    await expectAllStayHome(send, "");
    store.close();
  });
});

describe("redirect to login", () => {
  test("comes back to the page the form was on, not to the POST-only path", async () => {
    const { store, send } = seeded();
    const referer = "https://public.example/app/1?hide=1";
    expect(await loginReturnFrom(send, { referer })).toBe("/app/1?hide=1");
    store.close();
  });

  test("comes back to the inbox when the page is unknown or not ours", async () => {
    const { store, send } = seeded();
    expect(await loginReturnFrom(send, {})).toBe("/");
    const referer = "https://evil.example//evil.example/";
    expect(await loginReturnFrom(send, { referer })).toBe("/");
    store.close();
  });
});

describe("HEAD", () => {
  test.each(["/", "/?verdict=major", "/roster", "/app/1", "/healthz", "/app/999", "/nope"])(
    "%s answers as GET does, without a body",
    async (path) => {
      const { store } = seeded();
      // Through a real listener, because dropping the body is the server's job.
      const server = Bun.serve({ port: 0, fetch: (req) => handle(req, { store }) });
      try {
        const get = await fetch(new URL(path, server.url));
        const head = await fetch(new URL(path, server.url), { method: "HEAD" });
        expect(head.status).toBe(get.status);
        if (get.ok) {
          expect(head.headers.get("content-type")).toBe(get.headers.get("content-type"));
        }
        expect(await head.text()).toBe("");
      } finally {
        await server.stop(true);
        store.close();
      }
    },
  );
});

describe("mounted under a prefix", () => {
  const BASE = "/releases";
  let child: Bun.Subprocess<"ignore", "pipe", "inherit">;
  let send: Send;

  beforeAll(async () => {
    // Only what is named here reaches the child: no inherited RW_*, no .env.
    child = Bun.spawn(
      [process.execPath, "--no-env-file", `${import.meta.dir}/redirect.fixture.ts`],
      {
        env: { RW_BASE_PATH: BASE, RW_ADMIN_EMAILS: ADMIN },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "inherit",
      },
    );
    const { value } = await child.stdout.getReader().read();
    const server = new TextDecoder().decode(value).trim();
    send = (path, init) => fetch(new URL(path, server), init);
  });

  afterAll(async () => {
    child.kill();
    await child.exited;
  });

  const page = async (path: string): Promise<string> =>
    (await send(path, { headers: { "x-exedev-email": ADMIN } })).text();

  /** The paths that didn't answer 200, each with the status it gave instead. */
  const failing = async (paths: readonly string[]): Promise<string[]> => {
    const answers = await Promise.all(
      paths.map(async (path) => `${(await send(path)).status} ${path}`),
    );
    return answers.filter((answer) => !answer.startsWith("200 "));
  };

  test("answers under the prefix, and nowhere else", async () => {
    const ours = [BASE, `${BASE}/`, `${BASE}/roster`, `${BASE}/app/1`, "/healthz"];
    expect(await failing(ours)).toEqual([]);
    const others = ["/", "/roster", `${BASE}-evil/roster`, `/x${BASE}/roster`];
    expect(await failing(others)).toEqual(others.map((path) => `404 ${path}`));
  });

  test.each(["/", "/app/1", "/roster"])("every link on %s works", async (path) => {
    const links = [...(await page(BASE + path)).matchAll(/href="(\/[^"]*)"/g)]
      .map((m) => (m[1] ?? "").replaceAll("&amp;", "&"))
      .filter((href) => !href.startsWith("/__exe.dev/"));
    expect(links.length).toBeGreaterThan(1);
    expect(await failing(links)).toEqual([]);
  });

  test("every form posts below the prefix", async () => {
    const pages = await Promise.all(["/", "/app/1", "/roster"].map((path) => page(BASE + path)));
    const actions = pages.flatMap((body) => [...body.matchAll(/action="([^"]*)"/g)].map((m) => m[1]));
    expect(new Set(actions)).toEqual(
      new Set([
        `${BASE}/api/releases/dismiss-all`,
        `${BASE}/api/releases/1/dismiss`,
        `${BASE}/api/apps/1/dismiss-all`,
        `${BASE}/api/apps`,
        `${BASE}/api/apps/1/delete`,
      ]),
    );
  });

  test("redirects return below the prefix", async () => {
    const from = (path: string): Promise<string> => dismissFrom(send, ORIGIN + path, BASE);
    expect(await from(`${BASE}/app/1?hide=1`)).toBe(`${BASE}/app/1?hide=1`);
    expect(await from(BASE)).toBe(`${BASE}/`);
    // Another app on the same host is not ours to send anyone to.
    expect(await from("/roster")).toBe(`${BASE}/`);
    expect(await from(`${BASE}-evil/roster`)).toBe(`${BASE}/`);
    expect(await from(`${BASE}//evil.example/x`)).toBe(`${BASE}/`);

    const admin = { "x-exedev-email": ADMIN };
    expect(await locationAfter(send, `${BASE}/api/apps/1/dismiss-all`, admin)).toBe(`${BASE}/app/1`);
    const referer = `${ORIGIN}${BASE}/roster`;
    expect(await loginReturnFrom(send, { referer }, BASE)).toBe(`${BASE}/roster`);
  });

  test("stays below the prefix for any Referer", () => expectAllStayHome(send, BASE));
});
