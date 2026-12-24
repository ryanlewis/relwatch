// Adding an app stores one clean entry, or says why it won't.
import { describe, expect, test } from "bun:test";
import { Store, type App } from "../db.js";
import { handle } from "./routes.js";

// Matches src/test-env.ts, which puts this address in RW_ADMIN_EMAILS.
const ADMIN = { "x-exedev-email": "admin@example.com" };
const JSON_TYPE = { "content-type": "application/json" };

function post(store: Store, body: string | URLSearchParams | Uint8Array, headers: Record<string, string> = {}): Promise<Response> {
  return handle(
    new Request("http://localhost/api/apps", {
      method: "POST",
      headers: { ...ADMIN, ...headers },
      body,
    }),
    { store },
  );
}

type Fields = Record<string, string>;

/** The same fields as the dashboard's form sends them, and as curl sends JSON. */
const WAYS: [string, (store: Store, fields: Fields) => Promise<Response>, number][] = [
  ["a form", (store, fields) => post(store, new URLSearchParams(fields)), 303],
  [
    "JSON",
    (store, fields) =>
      post(store, JSON.stringify(fields), { ...JSON_TYPE, accept: "application/json" }),
    201,
  ],
];

const everyApp = (store: Store): App[] => store.listApps({ includeInactive: true });

describe.each(WAYS)("adding by %s", (_way, add, added) => {
  test("stores one ref however the repo is written", async () => {
    const store = new Store(":memory:");
    for (const ref of [
      " https://github.com/neovim/neovim/ ",
      "neovim/neovim",
      "neovim/neovim/",
      "github.com/neovim/neovim.git",
      "https://github.com/neovim/neovim/releases.atom",
      "Neovim/NeoVim",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- each add has to see the last
      expect((await add(store, { kind: "github", ref })).status).toBe(added);
    }
    expect(everyApp(store)).toMatchObject([{ ref: "neovim/neovim", name: "neovim" }]);
    store.close();
  });

  test.each([
    "nonsense",
    "https://github.com/",
    "https://github.com/neovim",
    "https://gitlab.com/owner/repo",
    "git@github.com:neovim/neovim.git",
    "neovim/neo vim",
    "neovim/..",
    "neovim/neovim?tab=readme",
    "/etc/hostname?",
  ])("refuses %j as a GitHub repo", async (ref) => {
    const store = new Store(":memory:");
    const res = await add(store, { kind: "github", ref });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("owner/repo");
    expect(everyApp(store)).toEqual([]);
    store.close();
  });

  test.each(["file:///etc/hostname", "javascript:alert(1)", "example.com/feed", "neovim/neovim", "http://"])(
    "refuses %j as a feed",
    async (ref) => {
      const store = new Store(":memory:");
      const res = await add(store, { kind: "rss", ref });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("http://");
      expect(everyApp(store)).toEqual([]);
      store.close();
    },
  );

  test("stores a feed URL as it was given, case and all", async () => {
    const store = new Store(":memory:");
    await add(store, { kind: "rss", ref: " https://example.com/Feed.xml " });
    await add(store, { kind: "rss", ref: "https://example.com/feed.xml" });
    await add(store, { kind: "rss", ref: "HTTP://example.com" });
    expect(everyApp(store).map((a) => a.ref).toSorted()).toEqual([
      "HTTP://example.com",
      "https://example.com/Feed.xml",
      "https://example.com/feed.xml",
    ]);
    store.close();
  });

  test("keeps a custom name unless given another", async () => {
    const store = new Store(":memory:");
    const fields = { kind: "github", ref: "astral-sh/uv" };
    const names = async (more: Fields): Promise<string[]> => {
      await add(store, { ...fields, ...more });
      return everyApp(store).map((a) => a.name);
    };
    expect(await names({ name: "uv (python)" })).toEqual(["uv (python)"]);
    expect(await names({})).toEqual(["uv (python)"]);
    expect(await names({ name: "  " })).toEqual(["uv (python)"]);
    expect(await names({ ref: "Astral-sh/uv" })).toEqual(["uv (python)"]);
    expect(await names({ name: "uv" })).toEqual(["uv"]);
    store.close();
  });

  test("restores a removed app with its name", async () => {
    const store = new Store(":memory:");
    const { id } = store.upsertApp({ name: "Nvim", kind: "github", ref: "neovim/neovim" });
    store.deactivateApp(id);
    expect((await add(store, { kind: "github", ref: "neovim/neovim" })).status).toBe(added);
    expect(store.listApps()).toMatchObject([{ id, name: "Nvim" }]);
    store.close();
  });

  // What the form accepted before it checked. The rows stay as they are.
  test.each<[App["kind"], string]>([
    ["github", "https://github.com/neovim/neovim"],
    ["github", "nonsense"],
    ["rss", "file:///etc/hostname"],
  ])("restores a %s app stored as %j", async (kind, ref) => {
    const store = new Store(":memory:");
    const { id } = store.upsertApp({ name: "Old", kind, ref });
    store.deactivateApp(id);
    expect((await add(store, { kind, ref, name: "Old" })).status).toBe(added);
    expect(everyApp(store)).toMatchObject([{ id, name: "Old", ref, active: true }]);
    store.close();
  });

  test("finds a repo stored under an old spelling", async () => {
    const store = new Store(":memory:");
    const ref = "https://github.com/Neovim/neovim/";
    const { id } = store.upsertApp({ name: "Nvim", kind: "github", ref });
    await add(store, { kind: "github", ref: "neovim/neovim" });
    expect(everyApp(store)).toMatchObject([{ id, name: "Nvim", ref }]);
    store.close();
  });
});

describe("a body that can't be read", () => {
  const FORM = "kind=github&ref=neovim/neovim";
  test.each<[string, string | Uint8Array, Record<string, string>]>([
    ["truncated JSON", '{"kind":"github",', JSON_TYPE],
    ["an empty JSON body", "", JSON_TYPE],
    ["no content type", new TextEncoder().encode(FORM), {}],
    ["a content type that is neither", FORM, { "content-type": "text/plain" }],
    ["multipart without its boundary", FORM, { "content-type": "multipart/form-data" }],
  ])("is refused with a reason: %s", async (_what, body, headers) => {
    const store = new Store(":memory:");
    const res = await post(store, body, headers);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("content-type");
    expect(everyApp(store)).toEqual([]);
    store.close();
  });

  test.each(["null", "[]", "3", '"neovim/neovim"', '{"kind":"github","ref":5}'])(
    "JSON that isn't an object with a ref is refused: %s",
    async (body) => {
      const store = new Store(":memory:");
      expect((await post(store, body, JSON_TYPE)).status).toBe(400);
      expect(everyApp(store)).toEqual([]);
      store.close();
    },
  );
});
