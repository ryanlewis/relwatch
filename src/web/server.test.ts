// The listener itself: what a request gets when the code behind it throws. The
// routes are tested through handle(), which never meets this file.
import { afterEach, expect, spyOn, test } from "bun:test";
import { HOST, PORT } from "../config.js";
import { Store } from "../db.js";
import { startServer } from "./server.js";

const realServe = Bun.serve;
const restore: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of restore.splice(0).toReversed()) await undo();
});

/**
 * startServer on a free loopback port. HOST and PORT were read when the suite
 * started and are the defaults, where a real relwatch may be listening, and
 * RW_PORT cannot ask for a free one: 0 falls back to 8000.
 */
function listen(store: Store) {
  const serve = spyOn(Bun, "serve").mockImplementation((options) =>
    realServe(Object.assign({}, options, { hostname: "127.0.0.1", port: 0 })),
  );
  restore.push(() => serve.mockRestore());
  const log = spyOn(console, "log").mockImplementation(() => {});
  restore.push(() => log.mockRestore());

  const server = startServer(store);
  restore.push(() => server.stop(true));
  return { url: server.url, serve };
}

test("listens where the configuration says", () => {
  const store = new Store(":memory:");
  restore.push(() => store.close());
  expect(listen(store).serve.mock.calls[0]?.[0]).toMatchObject({ hostname: HOST, port: PORT });
});

test("a request that throws gets a bare 500, and the next one is answered", async () => {
  const store = new Store(":memory:");
  restore.push(() => store.close());
  const { url } = listen(store);

  const failure = new Error("no such table: /srv/private/relwatch.db");
  const broken = spyOn(store, "listReleases").mockImplementationOnce(() => {
    throw failure;
  });
  restore.push(() => broken.mockRestore());
  const errors = spyOn(console, "error").mockImplementation(() => {});
  restore.push(() => errors.mockRestore());

  const refused = await fetch(url);
  expect(refused.status).toBe(500);
  // The whole body, because Bun's own error page carries the message, the stack
  // and the source around it.
  expect(await refused.text()).toBe("internal error\n");
  expect(JSON.stringify([...refused.headers])).not.toContain("private");
  // The journal is then the only place the cause is written down.
  expect(errors.mock.calls).toEqual([["[web] unhandled:", failure]]);

  expect((await fetch(url)).status).toBe(200);
});
