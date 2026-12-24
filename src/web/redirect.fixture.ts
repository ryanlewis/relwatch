// A seeded dashboard on a free port, for the tests that need a mount prefix.
//
// config.ts reads RW_BASE_PATH once at import and the suite has already imported
// it at the root, so a prefixed deployment can only be tested from a second
// process. redirect.test.ts spawns this one and reads the URL it prints.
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
