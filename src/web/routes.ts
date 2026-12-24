// Route table. Public read; every mutation gated by requireAdmin.
//
// Mutations are plain form POSTs rather than fetch() calls, so the dashboard
// needs no client JavaScript and no build step. That includes app removal:
// HTML forms can't issue DELETE, so it is POST /api/apps/:id/delete.
import { type AppKind, type InboxScope, type Store, type Verdict } from "../db.js";
import { repoName } from "../ref.js";
import { deriveAppName } from "../source/index.js";
import { identify, refuseCrossSite, requireAdmin, returnPath, stripBase, url } from "./auth.js";
import {
  appJson,
  appMarkdown,
  inboxJson,
  inboxMarkdown,
  negotiate,
  rosterJson,
  rosterMarkdown,
  type Format,
} from "./formats.js";
import {
  buildAppView,
  buildInboxView,
  buildRosterView,
  renderApp,
  renderInbox,
  renderRoster,
} from "./views.js";

const VERDICTS: readonly Verdict[] = ["major", "interesting", "maintenance"];

function isVerdict(value: unknown): value is Verdict {
  return VERDICTS.some((v) => v === value);
}

export interface RouteContext {
  store: Store;
  /** Injected in tests so rendered relative times are stable. */
  now?: number;
}

/**
 * Every page goes out through here, so none can be missing the header.
 *
 * A click on the dashboard inside another site's frame is the dashboard's own
 * request, so refuseCrossSite lets it through; the page has to refuse the frame
 * instead. There is no X-Frame-Options beside it: a browser that knows
 * `frame-ancestors` ignores the older header, and those that don't are a decade
 * out of date.
 */
function htmlResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "frame-ancestors 'none'",
    },
  });
}

/**
 * Render one view in whichever format the caller negotiated.
 *
 * Every read route goes through here, so the content type is decided in one
 * place — a renderer cannot be added and then served in HTML's clothing — and
 * all three formats are handed the same view object rather than each building
 * its own idea of what the page contains.
 */
function render<V>(
  format: Format,
  view: V,
  renderers: { html: (v: V) => string; json: (v: V) => unknown; md: (v: V) => string },
): Response {
  if (format === "json") return Response.json(renderers.json(view));
  if (format === "md") {
    return new Response(renderers.md(view), {
      headers: { "content-type": "text/markdown; charset=utf-8" },
    });
  }
  return htmlResponse(renderers.html(view));
}

/**
 * A caller that asked for JSON gets JSON; a plain form POST gets a redirect.
 *
 * This is what keeps the dashboard working with JavaScript disabled: the forms
 * are real forms, and the fetch path is an enhancement layered over them rather
 * than a replacement for them.
 */
function wantsJson(req: Request): boolean {
  return (req.headers.get("accept") ?? "").includes("application/json");
}

/**
 * Result of a dismissal, for the fetch path. Counts come back with it so the
 * page can update its tallies without a second request.
 *
 * `scope` is what is left under the filter the request carried, which is the
 * number that page's dismiss-all button has to show.
 */
function dismissResult(
  store: Store,
  dismissed: number,
  scope: InboxScope | null,
  appId?: number,
): Response {
  const body: Record<string, unknown> = { ok: true, dismissed, counts: store.counts() };
  if (scope) body["scope"] = { inbox: store.countInbox(scope) };
  if (appId !== undefined) {
    // The tallies the app page renders, from the same query.
    body["app"] = { id: appId, ...store.appTallies(appId) };
  }
  return Response.json(body);
}

/** After a mutation, bounce back where the user came from. */
function redirectBack(req: Request, fallback = url("/")): Response {
  return new Response(null, { status: 303, headers: { location: returnPath(req, fallback) } });
}

export async function handle(req: Request, ctx: RouteContext): Promise<Response> {
  const method = req.method.toUpperCase();
  // A link checker or uptime probe sends HEAD, and a 404 there reads as the page
  // being gone. The server drops the body, so the answer is GET's.
  const isRead = method === "GET" || method === "HEAD";

  // Ahead of the route table rather than in each mutation, so a route added below
  // can't be missing it. Ahead of requireAdmin too, or another site's form would
  // start a login for a signed-out visitor.
  if (!isRead) {
    const refused = refuseCrossSite(req);
    if (refused) return refused;
  }

  const requestUrl = new URL(req.url);
  const path = stripBase(requestUrl.pathname);

  // /healthz stays outside the mount prefix so an uptime check doesn't need to
  // know where the dashboard is mounted.
  if (requestUrl.pathname === "/healthz" || path === "/healthz") {
    return healthz(ctx.store);
  }
  if (path === null) return new Response("not found\n", { status: 404 });

  const { store } = ctx;

  // A page added here needs adding to PAGE in auth.ts, or a form on it returns
  // to the inbox.
  if (isRead && path === "/") return inbox(req, ctx, requestUrl);
  if (isRead && path === "/roster") return roster(req, ctx, requestUrl);

  const appMatch = /^\/app\/(\d+)$/.exec(path);
  if (isRead && appMatch) {
    return appPage(req, ctx, Number(appMatch[1]), requestUrl);
  }

  if (method === "POST") {
    const denied = requireAdmin(req);
    if (denied) return denied;

    const dismissMatch = /^\/api\/releases\/(\d+)\/dismiss$/.exec(path);
    if (dismissMatch) {
      const id = Number(dismissMatch[1]);
      const changed = store.dismiss(id);
      if (wantsJson(req)) {
        const release = store.getRelease(id);
        // The scope only picks a count here, so an unreadable one costs the
        // caller that count rather than the dismissal.
        const scope = await readScope(req, requestUrl.searchParams);
        return dismissResult(store, changed ? 1 : 0, scope, release?.app_id);
      }
      return redirectBack(req);
    }

    if (path === "/api/releases/dismiss-all") {
      const scope = await readScope(req, requestUrl.searchParams);
      if (!scope) return badScope();
      const n = store.dismissAll(scope);
      console.log(`[web] dismissed ${n} releases`);
      return wantsJson(req) ? dismissResult(store, n, scope) : redirectBack(req);
    }

    const appDismissMatch = /^\/api\/apps\/(\d+)\/dismiss-all$/.exec(path);
    if (appDismissMatch) {
      const appId = Number(appDismissMatch[1]);
      const sent = await readScope(req, requestUrl.searchParams);
      if (!sent) return badScope();
      const scope = { ...sent, appId };
      const n = store.dismissAll(scope);
      console.log(`[web] dismissed ${n} releases for app ${appId}`);
      return wantsJson(req)
        ? dismissResult(store, n, scope, appId)
        : redirectBack(req, url(`/app/${appId}`));
    }

    if (path === "/api/apps") return addApp(req, store);

    const deleteMatch = /^\/api\/apps\/(\d+)\/delete$/.exec(path);
    if (deleteMatch) {
      store.deactivateApp(Number(deleteMatch[1]));
      return redirectBack(req, url("/roster"));
    }
  }

  // DELETE is accepted alongside the form POST so the REST-shaped route works
  // for a curl caller.
  const deleteMatch = /^\/api\/apps\/(\d+)$/.exec(path);
  if (method === "DELETE" && deleteMatch) {
    const denied = requireAdmin(req);
    if (denied) return denied;
    const removed = store.deactivateApp(Number(deleteMatch[1]));
    return Response.json({ ok: removed }, { status: removed ? 200 : 404 });
  }

  return new Response("not found\n", { status: 404 });
}

function healthz(store: Store): Response {
  try {
    const counts = store.counts();
    // last_fetch is activity (moves when a release lands); last_poll is
    // liveness (moves when a poll cycle gets an answer). A monitor wanting
    // "is it alive" reads last_poll — a release-free day makes last_fetch
    // look stale while nothing is wrong.
    return Response.json({
      ok: true,
      ...counts,
      last_fetch: store.lastFetchedAt(),
      last_poll: store.lastPolledAt(),
    });
  } catch (err) {
    // "Process up" and "store readable" are different facts, and an uptime
    // check wants to be able to tell them apart.
    console.error("[web] healthz: store unreadable:", err);
    return Response.json({ ok: false, error: "store unreadable" }, { status: 503 });
  }
}

function inbox(req: Request, ctx: RouteContext, requestUrl: URL): Response {
  const { store } = ctx;
  // A bogus ?verdict= falls back to "no filter" rather than erroring.
  const rawVerdict = requestUrl.searchParams.get("verdict");
  const verdict = isVerdict(rawVerdict) ? rawVerdict : undefined;
  const all = requestUrl.searchParams.get("all") === "1";
  const appId = Number(requestUrl.searchParams.get("app")) || undefined;

  const view = buildInboxView(store, {
    verdict,
    appId,
    all,
    isAdmin: identify(req).isAdmin,
    now: ctx.now,
  });

  return render(negotiate(requestUrl.searchParams, req), view, {
    html: renderInbox,
    json: inboxJson,
    md: inboxMarkdown,
  });
}

function appPage(req: Request, ctx: RouteContext, id: number, requestUrl: URL): Response {
  const view = buildAppView(ctx.store, id, {
    hideDismissed: requestUrl.searchParams.get("hide") === "1",
    isAdmin: identify(req).isAdmin,
    now: ctx.now,
  });
  if (!view) return new Response("no such app\n", { status: 404 });

  return render(negotiate(requestUrl.searchParams, req), view, {
    html: renderApp,
    json: appJson,
    md: appMarkdown,
  });
}

function roster(req: Request, ctx: RouteContext, requestUrl: URL): Response {
  const view = buildRosterView(ctx.store, { isAdmin: identify(req).isAdmin });

  return render(negotiate(requestUrl.searchParams, req), view, {
    html: renderRoster,
    json: rosterJson,
    md: rosterMarkdown,
  });
}

function notAdded(reason: string): Response {
  return new Response(`not added: ${reason}\n`, { status: 400 });
}

/** The ref to store for a new app, or null when the poller could never use it. */
function cleanRef(kind: AppKind, ref: string): string | null {
  if (kind === "github") return repoName(ref);
  return URL.canParse(ref) && /^https?:$/.test(new URL(ref).protocol) ? ref : null;
}

async function addApp(req: Request, store: Store): Promise<Response> {
  // Whatever the parsers throw on is the caller's body, not a fault of ours.
  const form = await readForm(req).catch(() => null);
  if (!form) {
    return notAdded("the body must be a form or valid JSON, with the content-type to match");
  }
  const kind = form.get("kind");
  const ref = form.get("ref")?.trim();

  if (!ref || (kind !== "github" && kind !== "rss")) {
    return new Response("kind must be github or rss, and ref is required\n", { status: 400 });
  }

  // Looked for before the ref is checked: Restore has to work on a row that was
  // stored before there was a check, whatever its ref.
  const existing = store.findApp(kind, ref);
  const stored = existing?.ref ?? cleanRef(kind, ref);
  if (stored === null) {
    return notAdded(
      kind === "github"
        ? "a GitHub ref must be owner/repo, or the repository's github.com URL"
        : "a feed ref must be a URL starting http:// or https://",
    );
  }

  // Without a name, an app already there keeps the one it was given.
  const name = form.get("name")?.trim() || existing?.name || defaultName(kind, stored);
  const app = store.upsertApp({ name, kind, ref: stored });
  console.log(`[web] roster: added ${kind}:${app.ref} as #${app.id}`);

  // A JSON caller gets the row back; a browser gets sent to the roster page.
  if (req.headers.get("accept")?.includes("application/json")) {
    return Response.json(app, { status: 201 });
  }
  return redirectBack(req, url("/roster"));
}

/**
 * The filter a dismissal was sent with, or null if it can't be read.
 *
 * Stricter than the `?verdict=` on a page, which falls back to no filter: there
 * the cost is a longer list, here it is the whole inbox dismissed on a typo. So
 * a filter that is present but unusable is refused, never dropped, as is a field
 * of any other name: `appId` for `app` would otherwise read as no filter at all.
 * The query string counts too. Nothing sent is still "everything".
 */
async function readScope(req: Request, params: URLSearchParams): Promise<InboxScope | null> {
  const fields = new Map<string, unknown>(params);
  try {
    if ((await req.clone().text()) !== "") {
      const isJson = (req.headers.get("content-type") ?? "").includes("application/json");
      const body: unknown = isJson ? await req.json() : Object.fromEntries(await req.formData());
      if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
      for (const [k, v] of Object.entries(body)) fields.set(k, v);
    }
  } catch {
    return null;
  }

  for (const name of fields.keys()) if (name !== "verdict" && name !== "app") return null;

  const scope: InboxScope = {};
  if (fields.has("verdict")) {
    const verdict = fields.get("verdict");
    if (!isVerdict(verdict)) return null;
    scope.verdict = verdict;
  }
  if (fields.has("app")) {
    const app = String(fields.get("app"));
    if (!/^[1-9]\d*$/.test(app)) return null;
    scope.appId = Number(app);
  }
  return scope;
}

function badScope(): Response {
  return new Response(
    `nothing dismissed: the only filters are verdict (${VERDICTS.join(", ")}) and app (an app id)\n`,
    { status: 400 },
  );
}

/** Accept both a form POST from the dashboard and a JSON POST from curl. */
async function readForm(req: Request): Promise<Map<string, string>> {
  const contentType = req.headers.get("content-type") ?? "";
  const entries = new Map<string, string>();

  if (contentType.includes("application/json")) {
    const body: unknown = await req.json();
    if (typeof body === "object" && body !== null) {
      for (const [k, v] of Object.entries(body)) {
        if (typeof v === "string") entries.set(k, v);
      }
    }
    return entries;
  }

  const form = await req.formData();
  for (const [k, v] of form.entries()) {
    if (typeof v === "string") entries.set(k, v);
  }
  return entries;
}

/**
 * A sensible display name so the roster form's name field can stay optional.
 * Shares its rule with the roster import, so an app added through the dashboard
 * is named the same way as one that came from Miniflux.
 */
export function defaultName(kind: AppKind, ref: string): string {
  return deriveAppName(kind, ref);
}
