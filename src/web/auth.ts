// Admin auth via the exe.dev proxy.
//
// The proxy injects X-ExeDev-Email / X-ExeDev-UserID for authenticated users
// and strips any client-supplied X-ExeDev-* headers. That stripping is the
// entire basis for trusting them — the header is only trustworthy *behind* the
// proxy. Reached directly (a local run, a bypassed port) it is whatever the
// client says it is, which is why local dev fakes it deliberately rather than
// falling back to an implicit "allow".
//
// The deployment target adds a hop: Caddy sits between the proxy and this
// process, so Caddy must forward the header and must not accept a client's own.
import { ADMIN_EMAILS, BASE_PATH, DASHBOARD_URL } from "../config.js";

export const EMAIL_HEADER = "x-exedev-email";
export const USER_ID_HEADER = "x-exedev-userid";

export interface Identity {
  email: string | null;
  userId: string | null;
  isAdmin: boolean;
}

export function identify(req: Request): Identity {
  const email = req.headers.get(EMAIL_HEADER)?.trim().toLowerCase() || null;
  const userId = req.headers.get(USER_ID_HEADER)?.trim() || null;
  return {
    email,
    userId,
    isAdmin: email !== null && ADMIN_EMAILS.includes(email),
  };
}

/**
 * Where to send an anonymous visitor who reached for an admin affordance.
 * The login route is served by the proxy, not by this process.
 */
export function loginUrl(req: Request): string {
  // The page the form was on, never the path it posted to: login comes back with
  // a GET, and a mutation's path has nothing to answer one with.
  return `/__exe.dev/login?redirect=${encodeURIComponent(returnPath(req))}`;
}

/**
 * Gate a mutation. Returns a Response to send when the caller isn't an admin,
 * or null when they are.
 *
 * Anonymous callers get a redirect to login; a signed-in non-admin gets a plain
 * 403, because bouncing them to login would loop them straight back here.
 */
export function requireAdmin(req: Request): Response | null {
  const identity = identify(req);
  if (identity.isAdmin) return null;

  if (identity.email === null) {
    return new Response(null, { status: 302, headers: { location: loginUrl(req) } });
  }
  return new Response("forbidden\n", { status: 403 });
}

/**
 * Refuse a request that another website made the browser send, or return null to
 * let it through.
 *
 * The proxy vouches for whoever is at the browser, not for the page that sent the
 * request, so a form on any site the admin has open arrives here as the admin.
 *
 * `Sec-Fetch-Site` is the browser's own answer, and no page can set it.
 * `same-site` is refused with `cross-site`: a sibling subdomain is not this app.
 * Browsers leave the header off plain http to anything but localhost, and there
 * `Origin` has to name us. A caller that sends neither is not a browser acting
 * for some page, which is what keeps curl working.
 */
export function refuseCrossSite(req: Request, dashboardUrl = DASHBOARD_URL): Response | null {
  const site = req.headers.get("sec-fetch-site");
  if (site !== null) {
    if (site === "same-origin" || site === "none") return null;
    return new Response("refused: a page on another site sent this request\n", { status: 403 });
  }

  const origin = req.headers.get("origin");
  if (origin === null || isOwnOrigin(origin, req, dashboardUrl)) return null;
  return new Response(
    "refused: this request's Origin is not an address relwatch knows as its own\n\n" +
      "If you sent it from the dashboard, a proxy is probably hiding the address you used.\n" +
      "Set RW_DASHBOARD_URL to that address, or have the proxy pass on the browser's Host,\n" +
      "port included, or X-Forwarded-Host, and X-Forwarded-Proto if you use https.\n",
    { status: 403 },
  );
}

/**
 * Whether `origin` is an address the dashboard is reached at: the Host we were
 * sent, the one a proxy says it replaced, or the one the operator configured.
 *
 * The forwarded headers and Host can be believed for this question only. A page
 * can't set Host, and the others need a CORS preflight, which nothing here
 * grants. Anyone who can forge them can as easily leave Origin off.
 *
 * The scheme counts: another app may hold the same hostname on the other one.
 * Unless a proxy says otherwise it is http, because over https a current browser
 * sends `Sec-Fetch-Site` and never gets this far.
 *
 * `null` is never ours. It is what a sandboxed frame sends, and any site can put
 * its form in one.
 */
function isOwnOrigin(origin: string, req: Request, dashboardUrl: string): boolean {
  // An address with no web origin, such as a mistyped setting, also reads "null".
  if (origin === "null") return false;
  // Each proxy in a chain appends, so what the browser used comes first.
  const first = (name: string): string => req.headers.get(name)?.split(",")[0]?.trim() ?? "";
  const scheme = first("x-forwarded-proto") || "http";
  return [
    `${scheme}://${first("host")}`,
    `${scheme}://${first("x-forwarded-host")}`,
    dashboardUrl,
  ].some((own) => URL.canParse(own) && new URL(own).origin === origin);
}

/** Absolute path within this app, honouring the sub-path it is mounted at. */
export function url(path = "/"): string {
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${BASE_PATH}${suffix === "/" ? "/" : suffix}`;
}

/**
 * Strip the mount prefix so route matching is written against clean paths.
 * Returns null when the request is outside this app's sub-path.
 */
export function stripBase(pathname: string): string | null {
  if (BASE_PATH === "") return pathname;
  if (pathname === BASE_PATH) return "/";
  if (pathname.startsWith(`${BASE_PATH}/`)) return pathname.slice(BASE_PATH.length);
  return null;
}

/** The pages: every path, below the mount prefix, that a browser can GET as HTML. */
const PAGE = /^\/(?:roster|app\/\d+)?$/;

/**
 * The page this request came from, as a path to send the browser back to, or
 * `fallback` when the Referer doesn't name one of ours.
 *
 * The path has to match a page we serve. Dropping the Referer's origin is not
 * enough: the path of `https://evil.example//evil.example/x` is itself a
 * protocol-relative URL, and a browser follows it off-site. Matching also leaves
 * no list of slash, backslash and encoding tricks to keep up with.
 *
 * The Referer's origin is not compared with the request's. Behind a proxy that
 * terminates TLS or rewrites Host the two differ on every ordinary form POST, and
 * nothing but a path of ours survives the match anyway.
 */
export function returnPath(req: Request, fallback = url("/")): string {
  const referer = req.headers.get("referer") ?? "";
  if (!URL.canParse(referer)) return fallback;
  const { pathname, search } = new URL(referer);
  const path = stripBase(pathname);
  return path !== null && PAGE.test(path) ? url(path) + search : fallback;
}
