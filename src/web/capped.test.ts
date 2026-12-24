// A list that stops at its row cap has to say so, and the tallies beside it
// have to go on counting past it. A page of exactly the cap reads as a complete
// answer, which is how things quietly stop arriving.
import { describe, expect, test } from "bun:test";
import { Store } from "../db.js";
import { url } from "./auth.js";
import { handle } from "./routes.js";
import { APP_HISTORY_LIMIT, INBOX_LIMIT } from "./views.js";

const ADMIN = { "x-exedev-email": "admin@example.com" };
const NOTICE = "limit was reached";

function get(store: Store, path: string): Promise<string> {
  return handle(new Request(`http://localhost${url(path)}`, { headers: ADMIN }), { store }).then(
    (res) => res.text(),
  );
}

/** The page's words, without the markup between them. */
async function words(store: Store, path: string): Promise<string> {
  const page = (await get(store, path)).replace(/<(style|script)>[\s\S]*?<\/\1>/g, "");
  return page.replaceAll(/<[^>]*>/g, "").replaceAll(/\s+/g, " ");
}

function storeWithApp(): { store: Store; app: number } {
  const store = new Store(":memory:");
  return { store, app: store.upsertApp({ name: "A", kind: "github", ref: "a/a" }).id };
}

/** `n` releases on one day, so a later day sorts wholly above an earlier one. */
function add(store: Store, app: number, n: number, day: string, backfilled = false): number[] {
  return Array.from(
    { length: n },
    (_, i) =>
      store.insertRelease({
        app_id: app,
        ext_id: `${day}-${i}`,
        tag: `${day}-${i}`,
        published_at: `${day}T10:00:00.000Z`,
        backfilled,
      })!.id,
  );
}

describe("a list that hit its row cap", () => {
  test("the inbox page says so, and says nothing below the cap", async () => {
    const { store, app } = storeWithApp();
    add(store, app, INBOX_LIMIT - 1, "2026-01-01");
    expect(await words(store, "/")).not.toContain(NOTICE);

    add(store, app, 51, "2026-01-02");
    for (const path of ["/", "/?all=1"]) {
      expect(await words(store, path)).toContain(
        `${INBOX_LIMIT} shown, and the list limit was reached — there may be more.`,
      );
    }
    store.close();
  });

  test("the app page says so, and says nothing below the cap", async () => {
    const { store, app } = storeWithApp();
    add(store, app, APP_HISTORY_LIMIT - 1, "2026-01-01");
    expect(await words(store, `/app/${app}`)).not.toContain(NOTICE);

    add(store, app, 2, "2026-01-02");
    expect(await words(store, `/app/${app}`)).toContain(
      `${APP_HISTORY_LIMIT} shown, and the history limit was reached — there may be more.`,
    );
    store.close();
  });

  test("?hide=1 counts what it lists, and only warns when inbox releases are missing", async () => {
    const { store, app } = storeWithApp();
    const older = add(store, app, 1, "2026-01-01");
    for (const id of add(store, app, APP_HISTORY_LIMIT - 3, "2026-01-02")) store.dismiss(id);
    add(store, app, 3, "2026-01-03");

    const pages = [`/app/${app}?hide=1`, `/app/${app}?hide=1&format=md`];
    for (const path of pages) {
      expect(await words(store, path)).toContain("3 shown, and the history limit was reached");
    }

    // The same rows, but now the three listed are the whole inbox.
    for (const id of older) store.dismiss(id);
    for (const path of pages) expect(await words(store, path)).not.toContain(NOTICE);
    store.close();
  });
});

test("an app's tallies count past the rows its page reads, on every surface", async () => {
  const { store, app } = storeWithApp();
  // The newest fill the page, so every other state sits wholly beyond it.
  add(store, app, 5, "2026-01-01", true);
  for (const id of add(store, app, 3, "2026-01-02")) store.dismiss(id);
  const inbox = add(store, app, APP_HISTORY_LIMIT + 1, "2026-01-03");
  const total = APP_HISTORY_LIMIT + 9;
  // Another app's releases must not leak in.
  const other = store.upsertApp({ name: "B", kind: "github", ref: "b/b" }).id;
  add(store, other, 2, "2026-01-04");

  const line = `${total} releases · ${inbox.length} in inbox · 3 dismissed · 5 history`;
  expect(await words(store, `/app/${app}`)).toContain(line);
  expect(await get(store, `/app/${app}?format=md`)).toContain(line);
  expect(JSON.parse(await get(store, `/app/${app}?format=json`)).tallies).toEqual({
    total,
    inbox: inbox.length,
    dismissed: 3,
    history: 5,
  });

  const res = await handle(
    new Request(`http://localhost${url(`/api/releases/${inbox[0]}/dismiss`)}`, {
      method: "POST",
      headers: { ...ADMIN, accept: "application/json" },
    }),
    { store },
  );
  expect(await res.json()).toMatchObject({
    app: { id: app, total, inbox: inbox.length - 1, dismissed: 4, history: 5 },
  });
  store.close();
});

test("the filter chips change their own axis and keep the app", async () => {
  const { store, app } = storeWithApp();
  const page = await get(store, `/?app=${app}&verdict=major`);
  const chips = [...page.matchAll(/<a class="(?:on)?" href="([^"]*)">([^<]*)</g)].map(
    ([, href = "", label = ""]) => [label, href.replaceAll("&amp;", "&")],
  );
  expect(chips).toEqual([
    ["All", `${url("/")}?app=${app}`],
    ["major", `${url("/")}?verdict=major&app=${app}`],
    ["interesting", `${url("/")}?verdict=interesting&app=${app}`],
    ["maintenance", `${url("/")}?verdict=maintenance&app=${app}`],
    ["Inbox", `${url("/")}?verdict=major&app=${app}`],
    ["All time", `${url("/")}?all=1&verdict=major&app=${app}`],
  ]);
  store.close();
});
