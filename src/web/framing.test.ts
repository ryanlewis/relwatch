// No other site may show the dashboard inside one of its own pages.
import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { Store } from "../db.js";
import { handle } from "./routes.js";

// Matches src/test-env.ts, which puts this address in RW_ADMIN_EMAILS.
const ADMIN = { "x-exedev-email": "admin@example.com" };

const PAGES = ["/", "/?all=1", "/?verdict=major", "/?format=nonsense", "/roster", "/app/1"];

describe.each([
  ["an admin", ADMIN],
  ["an anonymous visitor", undefined],
])("for %s", (_who, headers) => {
  test.each(PAGES)("%s refuses to be framed", async (path) => {
    const store = new Store(":memory:");
    const app = store.upsertApp({ name: "Neovim", kind: "github", ref: "neovim/neovim" });
    store.insertRelease({ app_id: app.id, ext_id: "r1", tag: "v1" });

    const res = await handle(new Request(`http://localhost${path}`, { headers }), { store });
    expect(res.headers.get("content-type")).toStartWith("text/html");
    expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
    store.close();
  });
});

test("HTML is only ever sent through htmlResponse, which adds the header", async () => {
  // A string body goes out as text/plain, so a new page has to name its type, and
  // naming it anywhere but in htmlResponse fails here.
  const files = [...new Glob("*.ts").scanSync(import.meta.dir)].filter((f) => !f.endsWith(".test.ts"));
  const sources = await Promise.all(
    files.map(async (file) => ({ file, text: await Bun.file(`${import.meta.dir}/${file}`).text() })),
  );
  const named = sources.flatMap(({ file, text }) =>
    [...text.matchAll(/text\/html/gi)].map((m) => {
      const enclosing = [...text.slice(0, m.index).matchAll(/^(?:export )?(?:async )?function (\w+)/gm)];
      return `${file} ${enclosing.at(-1)?.[1] ?? "top level"}`;
    }),
  );
  expect(named).toEqual(["routes.ts htmlResponse"]);
});
