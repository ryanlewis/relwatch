// "Dismiss all N" has to dismiss the N it names, and go on naming the right N
// as single dismissals change it. Both halves are driven from the rendered page
// — its own forms and its own inline script — because the bugs here were in the
// hand-off between page and route, where each side looked right alone.
import { describe, expect, test } from "bun:test";
import { Store, type Verdict } from "../db.js";
import { url } from "./auth.js";
import { handle } from "./routes.js";
import { APP_HISTORY_LIMIT, INBOX_LIMIT } from "./views.js";

const ADMIN = { "x-exedev-email": "admin@example.com" };
const FORM = { "content-type": "application/x-www-form-urlencoded" };

/** App A has one release, app B three; verdicts cut across the two. */
function fourReleases(): { store: Store; a: number; b: number } {
  const store = new Store(":memory:");
  const a = store.upsertApp({ name: "A", kind: "github", ref: "a/a" }).id;
  const b = store.upsertApp({ name: "B", kind: "github", ref: "b/b" }).id;
  const add = (appId: number, extId: string, verdict: Verdict): void => {
    const release = store.insertRelease({ app_id: appId, ext_id: extId, tag: extId })!;
    store.saveTriage(release.id, { verdict, summary: "", breaking: false, highlights: [] });
  };
  add(a, "a1", "maintenance");
  add(b, "b1", "maintenance");
  add(b, "b2", "major");
  add(b, "b3", "interesting");
  return { store, a, b };
}

function idOf(store: Store, extId: string): number {
  return store.listReleases().find((r) => r.ext_id === extId)!.id;
}

const inboxIds = (store: Store): string[] => store.listReleases().map((r) => r.ext_id).toSorted();
const pendingIds = (store: Store): string[] => store.digestSet().map((r) => r.ext_id).toSorted();

interface PageForm {
  action: string;
  dataset: Record<string, string>;
  fields: [string, string][];
}

async function loadPage(
  store: Store,
  path: string,
): Promise<{ text: string; forms: PageForm[]; count: string | null }> {
  const res = await handle(new Request(`http://localhost${url(path)}`, { headers: ADMIN }), {
    store,
  });
  const text = await res.text();
  const forms = [...text.matchAll(/<form([^>]*)>([\s\S]*?)<\/form>/g)].map(
    ([, attrs = "", inner = ""]) => {
      const attr = (name: string): string | undefined =>
        new RegExp(`\\s${name}="([^"]*)"`).exec(attrs)?.[1];
      const dataset: Record<string, string> = {};
      const single = attr("data-dismiss");
      const all = attr("data-dismiss-all");
      if (single !== undefined) dataset["dismiss"] = single;
      if (all !== undefined) dataset["dismissAll"] = all;
      const fields = [...inner.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)"/g)].map(
        ([, name = "", value = ""]): [string, string] => [name, value],
      );
      return { action: attr("action") ?? "", dataset, fields };
    },
  );
  return { text, forms, count: /data-dismiss-all-count>(\d+)</.exec(text)?.[1] ?? null };
}

/** Click "Dismiss all" with JavaScript off: what the browser itself would send. */
async function clickDismissAll(store: Store, path: string): Promise<Response> {
  const form = (await loadPage(store, path)).forms.find((f) => f.dataset["dismissAll"]);
  if (!form) throw new Error(`no dismiss-all button on ${path}`);
  return post(store, form.action, new URLSearchParams(form.fields).toString(), FORM);
}

function post(
  store: Store,
  action: string,
  body?: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return handle(
    new Request(`http://localhost${action}`, {
      method: "POST",
      headers: { ...ADMIN, ...headers },
      ...(body === undefined ? {} : { body }),
    }),
    { store },
  );
}

/** Stands in for FormData: `new` on this yields the pairs URLSearchParams takes. */
function FakeFormData(form: PageForm): [string, string][] {
  return form.fields;
}

/**
 * Run the page's inline script against the least DOM it needs, submit single
 * dismissals through it, and report the button after each: its number, or null
 * once the script has removed it.
 */
async function buttonAfter(
  store: Store,
  path: string,
  dismissals: readonly number[],
): Promise<(string | null)[]> {
  const { text, forms, count } = await loadPage(store, path);
  const script = /<script>([\s\S]*?)<\/script>/.exec(text)?.[1] ?? "";

  class FakeForm {
    submitted = false;
    constructor(
      readonly action: string,
      readonly dataset: Record<string, string>,
      readonly fields: [string, string][],
    ) {}
    querySelector(): null {
      return null;
    }
    submit(): void {
      this.submitted = true;
    }
    remove(): void {
      bulk = null;
    }
  }
  const fakes = forms.map((f) => new FakeForm(f.action, f.dataset, f.fields));
  let bulk = fakes.find((f) => f.dataset["dismissAll"] !== undefined) ?? null;
  const button = { textContent: count, closest: () => bulk };

  let onSubmit: ((ev: unknown) => void) | undefined;
  const main = {
    dataset: { showsDismissed: "0" },
    addEventListener: (_: string, fn: (ev: unknown) => void) => {
      onSubmit = fn;
    },
    querySelector: (sel: string) => (sel === "form[data-dismiss-all]" ? bulk : null),
    querySelectorAll: () => [],
  };
  const document = {
    querySelector: () => main,
    querySelectorAll: (sel: string) =>
      sel === "[data-dismiss-all-count]" && bulk ? [button] : [],
    getElementById: () => null,
  };
  const fetchPage = (
    action: string,
    init: { headers: Record<string, string>; body?: URLSearchParams },
  ): Promise<Response> =>
    init.body
      ? post(store, action, init.body.toString(), { ...FORM, ...init.headers })
      : post(store, action, undefined, init.headers);
  // oxlint-disable-next-line no-implied-eval -- our own script, from our own page
  new Function("document", "window", "HTMLFormElement", "FormData", "fetch", script)(
    document,
    { fetch: fetchPage },
    FakeForm,
    FakeFormData,
    fetchPage,
  );

  const seen: (string | null)[] = [];
  for (const id of dismissals) {
    const target = fakes.find((f) => f.dataset["dismiss"] === String(id));
    if (!target) throw new Error(`no dismiss form for ${id} on ${path}`);
    onSubmit?.({ target, preventDefault: () => {} });
    await Bun.sleep(5);
    // The script's fallback for a failed fetch; here it would hide the failure.
    expect(target.submitted).toBe(false);
    seen.push(bulk ? button.textContent : null);
  }
  return seen;
}

describe("dismiss-all on a filtered inbox", () => {
  test("a verdict filter dismisses only that verdict", async () => {
    const { store } = fourReleases();
    expect((await loadPage(store, "/?verdict=maintenance")).count).toBe("2");

    expect((await clickDismissAll(store, "/?verdict=maintenance")).status).toBe(303);

    expect(inboxIds(store)).toEqual(["b2", "b3"]);
    expect(pendingIds(store)).toEqual(["b2", "b3"]); // still due in the digest
    store.close();
  });

  test("an app filter dismisses only that app", async () => {
    const { store, b } = fourReleases();
    await clickDismissAll(store, `/?app=${b}`);
    expect(inboxIds(store)).toEqual(["a1"]);
    expect(pendingIds(store)).toEqual(["a1"]);
    store.close();
  });

  test("both filters at once narrow, rather than one winning", async () => {
    const { store, b } = fourReleases();
    await clickDismissAll(store, `/?verdict=maintenance&app=${b}`);
    expect(inboxIds(store)).toEqual(["a1", "b2", "b3"]);
    store.close();
  });

  test("an unfiltered inbox still clears everything", async () => {
    const { store } = fourReleases();
    await clickDismissAll(store, "/");
    expect(inboxIds(store)).toEqual([]);
    expect(store.counts().releases).toBe(4);
    store.close();
  });

  test("past the row cap, the button names every release it will dismiss", async () => {
    const store = new Store(":memory:");
    const app = store.upsertApp({ name: "A", kind: "github", ref: "a/a" }).id;
    const total = INBOX_LIMIT + 1;
    for (let i = 0; i < total; i++) store.insertRelease({ app_id: app, ext_id: `r${i}` });

    expect((await loadPage(store, "/")).count).toBe(String(total));
    expect((await loadPage(store, `/app/${app}`)).count).toBe(String(total));

    const res = await post(store, url("/api/releases/dismiss-all"), undefined, {
      accept: "application/json",
    });
    expect(await res.json()).toMatchObject({ dismissed: total });
    store.close();
  });
});

describe("a dismiss-all scope that can't be read", () => {
  const JSON_TYPE = { "content-type": "application/json" };

  test.each<[string, string, Record<string, string>]>([
    ["an unknown verdict", "verdict=majr", FORM],
    ["an empty verdict", "verdict=", FORM],
    ["a non-numeric app", "app=neovim", FORM],
    ["app zero", "app=0", FORM],
    ["a JSON app of the wrong type", '{"app":true}', JSON_TYPE],
    ["one good filter and one bad", "verdict=major&app=x", FORM],
    ["a JSON verdict of the wrong type", '{"verdict":null}', JSON_TYPE],
    ["a misspelt JSON filter name", '{"appId":3}', JSON_TYPE],
    ["a misspelt form field", "verdcit=major", FORM],
    ["a good filter beside an unknown one", "verdict=major&aap=1", FORM],
    ["JSON that isn't an object", '"major"', JSON_TYPE],
    ["malformed JSON", "{", JSON_TYPE],
    ["a body of no declared type", "verdict=major", { "content-type": "text/plain" }],
  ])("%s is refused, and dismisses nothing", async (_, body, headers) => {
    const { store } = fourReleases();
    const res = await post(store, url("/api/releases/dismiss-all"), body, headers);
    expect(res.status).toBe(400);
    expect(inboxIds(store)).toHaveLength(4);
    store.close();
  });

  test("a misspelt filter name in the query string is refused too", async () => {
    const { store } = fourReleases();
    const res = await post(store, `${url("/api/releases/dismiss-all")}?appId=1`);
    expect(res.status).toBe(400);
    expect(inboxIds(store)).toHaveLength(4);
    store.close();
  });

  test("the app route refuses an unknown field as well", async () => {
    const { store, b } = fourReleases();
    const res = await post(store, url(`/api/apps/${b}/dismiss-all`), "verdcit=major", FORM);
    expect(res.status).toBe(400);
    expect(inboxIds(store)).toHaveLength(4);
    store.close();
  });

  test("a single dismissal still lands, whatever else was sent with it", async () => {
    const { store } = fourReleases();
    const id = idOf(store, "b2");
    const res = await post(store, url(`/api/releases/${id}/dismiss`), "appId=1", {
      ...FORM,
      accept: "application/json",
    });
    expect(res.status).toBe(200);
    expect(inboxIds(store)).toEqual(["a1", "b1", "b3"]);
    store.close();
  });

  test("a filter in the query string is honoured, not ignored", async () => {
    const { store } = fourReleases();
    await post(store, `${url("/api/releases/dismiss-all")}?verdict=major`);
    expect(inboxIds(store)).toEqual(["a1", "b1", "b3"]);
    store.close();
  });

  test("a JSON caller can scope by numeric app id", async () => {
    const { store, a } = fourReleases();
    await post(store, url("/api/releases/dismiss-all"), JSON.stringify({ app: a }), JSON_TYPE);
    expect(inboxIds(store)).toEqual(["b1", "b2", "b3"]);
    store.close();
  });

  test("an app that doesn't exist matches nothing", async () => {
    const { store } = fourReleases();
    await post(store, url("/api/releases/dismiss-all"), "app=999", FORM);
    expect(inboxIds(store)).toHaveLength(4);
    store.close();
  });
});

describe("the dismiss-all count after single dismissals", () => {
  test("on the inbox it counts the inbox, not the dismissed release's app", async () => {
    const { store } = fourReleases();
    const ids = ["b1", "a1", "b2", "b3"].map((e) => idOf(store, e));
    expect(await buttonAfter(store, "/", ids)).toEqual(["3", "2", "1", null]);
    store.close();
  });

  test("on a filtered inbox it counts what the filter matches", async () => {
    const { store } = fourReleases();
    const ids = ["b1", "a1"].map((e) => idOf(store, e));
    expect(await buttonAfter(store, "/?verdict=maintenance", ids)).toEqual(["1", null]);
    expect(inboxIds(store)).toEqual(["b2", "b3"]);
    store.close();
  });

  test("on an app page it counts that app", async () => {
    const { store, b } = fourReleases();
    const ids = ["b1", "b2", "b3"].map((e) => idOf(store, e));
    expect(await buttonAfter(store, `/app/${b}`, ids)).toEqual(["2", "1", null]);
    store.close();
  });
});

describe("an app with more in its inbox than its page lists", () => {
  const read = async (store: Store, path: string): Promise<string> =>
    (await handle(new Request(`http://localhost${url(path)}`, { headers: ADMIN }), { store })).text();

  test("every surface gives the count the button gives", async () => {
    const store = new Store(":memory:");
    const app = store.upsertApp({ name: "A", kind: "github", ref: "a/a" }).id;
    const total = APP_HISTORY_LIMIT + 2;
    for (let i = 0; i < total; i++) store.insertRelease({ app_id: app, ext_id: `r${i}` });

    const page = await loadPage(store, `/app/${app}`);
    expect(page.count).toBe(String(total));
    expect(page.text).toContain(`data-count="app-inbox">${total}<`);
    expect(JSON.parse(await read(store, `/app/${app}?format=json`))).toMatchObject({
      tallies: { inbox: total },
    });
    expect(await read(store, `/app/${app}?format=md`)).toContain(`${total} in inbox`);

    const res = await post(
      store,
      url(`/api/releases/${idOf(store, "r0")}/dismiss`),
      `app=${app}`,
      { ...FORM, accept: "application/json" },
    );
    expect(await res.json()).toMatchObject({
      app: { inbox: total - 1 },
      scope: { inbox: total - 1 },
    });
    store.close();
  });

  test("?hide=1 does not call the inbox empty when its releases are past the cap", async () => {
    const store = new Store(":memory:");
    const app = store.upsertApp({ name: "A", kind: "github", ref: "a/a" }).id;
    store.insertRelease({ app_id: app, ext_id: "old", published_at: "2026-01-01T00:00:00.000Z" });
    for (let i = 0; i < APP_HISTORY_LIMIT; i++) {
      const at = "2026-02-01T00:00:00.000Z";
      store.dismiss(store.insertRelease({ app_id: app, ext_id: `r${i}`, published_at: at })!.id);
    }

    const page = await loadPage(store, `/app/${app}?hide=1`);
    expect(page.count).toBe("1");
    expect(page.text).not.toContain("Nothing left in the inbox");
    expect(await read(store, `/app/${app}?hide=1&format=md`)).not.toContain(
      "Nothing left in the inbox",
    );
    store.close();
  });
});
