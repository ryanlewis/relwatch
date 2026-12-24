// A seeded dashboard on a free port, for tests that need other settings.
//
// config.ts reads the environment once at import and the suite has already
// imported it, so RW_BASE_PATH or RW_DASHBOARD_URL can only be tested from a
// second process. dashboard.spawn.ts starts this one and reads the URL it prints.
import { Store } from "../db.js";
import { handle } from "./routes.js";

const store = new Store(":memory:");
const app = store.upsertApp({ name: "Neovim", kind: "github", ref: "neovim/neovim" });
store.insertRelease({ app_id: app.id, ext_id: "r1", tag: "v1" });
const removed = store.upsertApp({ name: "Vim", kind: "github", ref: "vim/vim" });
store.deactivateApp(removed.id);

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (req) => handle(req, { store }),
});
console.log(server.url.href);
