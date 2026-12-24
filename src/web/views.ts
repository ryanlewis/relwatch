// Dashboard views. The default is an inbox of news awaiting acknowledgement —
// neither dismissed nor backfilled. Both stay browsable through per-app history
// and the "all" filter, because nothing here ever deletes.
import { Cron } from "croner";
import { DEFAULT_DIGEST_CRON, DEFAULT_POLL_CRON, DIGEST_CRON, POLL_CRON } from "../config.js";
import {
  inInbox,
  type App,
  type AppTallies,
  type InboxScope,
  type ReleaseWithApp,
  type Store,
  type Verdict,
} from "../db.js";
import { counted } from "../text.js";
import { url } from "./auth.js";
import {
  dayKey,
  dayLabel,
  h,
  html,
  layout,
  safeUrl,
  timeAgo,
  type SafeHtml,
} from "./html.js";

const VERDICTS: Verdict[] = ["major", "interesting", "maintenance"];

// Row caps, named rather than left to the store's defaults, because a renderer
// has to be able to say when a list hit one — a caller that got exactly `limit`
// rows cannot otherwise tell a full page from a complete answer.
export const INBOX_LIMIT = 300;
export const APP_HISTORY_LIMIT = 200;

/**
 * Whether the list ran into its cap. The exact overflow isn't known without a
 * second count, so this says "there may be more" rather than inventing a
 * number — but it does say it, because a caller seeing exactly `limit` rows
 * has no other way to tell a full page from a complete answer.
 */
export function limitReached(count: number, limit: number | undefined): boolean {
  return limit !== undefined && count >= limit;
}

export interface InboxView {
  releases: ReleaseWithApp[];
  apps: App[];
  isAdmin: boolean;
  /** Active verdict filter, if any. */
  verdict?: Verdict | undefined;
  /** Active app filter, if any. Reported by the machine renderings; the page
   * itself has no chip for it. */
  appId?: number | undefined;
  /** Showing dismissed releases too. */
  all: boolean;
  counts: { apps: number; releases: number; inbox: number; pendingDigest: number };
  /** The inbox under these filters, which is what "Dismiss all" dismisses. From
   * the store, not `releases`, which stops at the row cap while that doesn't. */
  inboxCount: number;
  /** The row cap the list was fetched under, so a renderer can say it hit it. */
  limit?: number | undefined;
  now?: number;
}

export function renderInbox(view: InboxView): string {
  const { releases, isAdmin, verdict, appId, all, inboxCount } = view;

  const body = html`
    ${header(view.counts, isAdmin)}
    ${filters(verdict, all, appId)}
    ${limitReached(releases.length, view.limit)
      ? capNotice(
          releases.length,
          "list",
          html` Narrow with <code>?app=</code> or <code>?verdict=</code>.`,
        )
      : ""}
    ${releases.length === 0
      ? empty(
          all ? "Nothing here yet" : "Inbox zero",
          all ? "No releases match this filter." : "No news waiting.",
        )
      : byDay(releases).map(({ key, items }) =>
          daySection(key, items, isAdmin, view.now),
        )}
    ${isAdmin && inboxCount > 0 && !all
      ? html`<form
          class="inline"
          method="post"
          action="${url("/api/releases/dismiss-all")}"
          data-dismiss-all="1"
        >
          ${scopeFields({ verdict, appId })}
          <button class="danger" type="submit">
            Dismiss all <span data-dismiss-all-count>${inboxCount}</span>
          </button>
        </form>`
      : ""}
    ${footer()}
  `;

  return layout({ title: "relwatch", body, showsDismissed: all });
}

export interface AppView {
  app: App;
  releases: ReleaseWithApp[];
  isAdmin: boolean;
  counts: InboxView["counts"];
  /** From the store, not `releases`, which stops at the row cap. */
  tallies: AppTallies;
  /** Hide dismissed releases on this page. */
  hideDismissed?: boolean;
  /** The row cap the history was fetched under. */
  limit?: number | undefined;
  now?: number;
}

export function renderApp(view: AppView): string {
  const { app, isAdmin, hideDismissed } = view;
  const home = safeUrl(app.homepage);

  // Two independent axes, which is why both get their own label on each card:
  // dismissed-or-not (was it acknowledged) and backfilled-or-not (is it history
  // that will never be emailed). The inbox is what neither applies to — the
  // tallies overlap by design, so each is counted directly rather than derived.
  const { total, inbox, dismissed, history } = view.tallies;
  const shown = shownHistory(view);

  const appUrl = url(`/app/${app.id}`);

  const body = html`
    ${header(view.counts, isAdmin)}
    <h2 class="page">
      ${app.name}${app.active ? "" : html` <span class="badge untriaged">removed</span>`}
    </h2>
    <p class="meta">
      ${app.kind} · <code>${app.ref}</code>${home ? html` · <a href="${home}">homepage</a>` : ""}
    </p>
    <p class="label tally">
      ${counted(total, "release")} ·
      <strong data-count="app-inbox">${inbox}</strong> in inbox ·
      <span data-count="app-dismissed">${dismissed}</span> dismissed ·
      ${history} history
    </p>
    <nav class="filters">
      <span class="chips">
        ${filterLink("Show all", appUrl, hideDismissed !== true)}
        ${filterLink("Inbox only", `${appUrl}?hide=1`, hideDismissed === true)}
      </span>
      ${isAdmin && inbox > 0
        ? html`<form
            class="inline"
            method="post"
            action="${url(`/api/apps/${app.id}/dismiss-all`)}"
            data-dismiss-all="1"
          >
            ${scopeFields({ appId: app.id })}
            <button class="danger" type="submit">
              Dismiss all <span data-dismiss-all-count>${inbox}</span> in ${app.name}
            </button>
          </form>`
        : ""}
    </nav>
    ${historyCapped(view) ? capNotice(shown.length, "history") : ""}
    ${shown.length === 0
      ? total === 0
        ? empty("No releases", "Nothing recorded for this app yet.")
        : inbox > 0
          ? empty("Not listed", olderInInbox(view))
          : empty("Inbox zero", "Nothing left in the inbox for this app.")
      : byDay(shown).map(({ key, items }) =>
          daySection(key, items, isAdmin, view.now, { showApp: false }),
        )}
    ${history > 0
      ? html`<p class="legend">
          <strong>history</strong> — published before this app was seeded, so it stays
          out of the inbox, was never triaged and will never be emailed.
          <strong>dismissed</strong> — acknowledged; hidden from the inbox, never deleted.
        </p>`
      : ""}
    ${footer()}
  `;

  return layout({ title: `${app.name} — relwatch`, body, showsDismissed: !hideDismissed });
}

/** The rows the app page lists, out of those it read. */
export function shownHistory({ releases, hideDismissed }: AppView): ReleaseWithApp[] {
  return hideDismissed ? releases.filter(inInbox) : releases;
}

/**
 * Whether the app page has to say its list was cut short. Under `?hide=1` the
 * cap may only have cost releases the page wasn't going to list, and an empty
 * list has its own message: `olderInInbox`, or a true inbox zero.
 */
export function historyCapped(view: AppView): boolean {
  if (!limitReached(view.releases.length, view.limit)) return false;
  if (!view.hideDismissed) return true;
  const shown = shownHistory(view).length;
  return shown > 0 && shown < view.tallies.inbox;
}

/** For `?hide=1` when the whole inbox is older than the rows the page reads:
 * an empty list there is not an empty inbox. */
export function olderInInbox({ tallies, releases }: AppView): string {
  return `${tallies.inbox} in the inbox, older than the ${releases.length} releases this page reads.`;
}

export interface RosterView {
  apps: App[];
  isAdmin: boolean;
  counts: InboxView["counts"];
}

export function renderRoster(view: RosterView): string {
  const { apps, isAdmin } = view;

  const body = html`
    ${header(view.counts, isAdmin)}
    <h2 class="section">Roster · ${apps.length} tracked</h2>
    ${isAdmin
      ? html`<form class="add" method="post" action="${url("/api/apps")}">
          <select name="kind">
            <option value="github">GitHub</option>
            <option value="rss">RSS / Atom</option>
          </select>
          <input name="ref" placeholder="owner/repo or feed URL" required />
          <input name="name" placeholder="display name (optional)" />
          <button type="submit">Add</button>
        </form>`
      : ""}
    <table class="roster">
      <thead>
        <tr><th>Name</th><th>Kind</th><th>Reference</th><th>State</th>${isAdmin ? html`<th></th>` : ""}</tr>
      </thead>
      <tbody>
        ${apps.map(
          (app) => html`
            <tr>
              <td><a href="${url(`/app/${app.id}`)}">${app.name}</a></td>
              <td class="off">${app.kind}</td>
              <td><code>${app.ref}</code></td>
              <td class="${app.active ? "" : "off"}">${app.active ? "active" : "removed"}</td>
              ${isAdmin
                ? html`<td>
                    ${app.active
                      ? html`<form class="inline" method="post" action="${url(`/api/apps/${app.id}/delete`)}">
                          <button class="danger" type="submit">Remove</button>
                        </form>`
                      : html`<form class="inline" method="post" action="${url("/api/apps")}">
                          <input type="hidden" name="kind" value="${app.kind}" />
                          <input type="hidden" name="ref" value="${app.ref}" />
                          <input type="hidden" name="name" value="${app.name}" />
                          <button type="submit">Restore</button>
                        </form>`}
                  </td>`
                : ""}
            </tr>
          `,
        )}
      </tbody>
    </table>
    ${footer()}
  `;

  return layout({ title: "Roster — relwatch", body });
}

// --- reading a view out of the store ---------------------------------------
//
// Every surface goes through these: the routes, and the CLI. Which rows a view
// contains — which exclusions, which cap — is decided once here, so `relwatch
// inbox` and the dashboard cannot answer the same question differently.

export interface InboxQuery {
  verdict?: Verdict | undefined;
  appId?: number | undefined;
  all?: boolean;
  isAdmin?: boolean;
  now?: number | undefined;
}

export function buildInboxView(store: Store, q: InboxQuery = {}): InboxView {
  const all = q.all === true;
  return {
    releases: store.listReleases({
      // "All" means all: dismissed rows and backfilled history alike. Both are
      // hidden from the default view, for different reasons (see listReleases).
      includeDismissed: all,
      includeBackfilled: all,
      ...(q.verdict ? { verdict: q.verdict } : {}),
      ...(q.appId ? { appId: q.appId } : {}),
      limit: INBOX_LIMIT,
    }),
    apps: store.listApps(),
    isAdmin: q.isAdmin === true,
    verdict: q.verdict,
    appId: q.appId,
    all,
    counts: store.counts(),
    inboxCount: store.countInbox({ verdict: q.verdict, appId: q.appId }),
    limit: INBOX_LIMIT,
    ...(q.now === undefined ? {} : { now: q.now }),
  };
}

/** Null when there is no such app, which every surface renders as a 404. */
export function buildAppView(
  store: Store,
  id: number,
  q: { hideDismissed?: boolean; isAdmin?: boolean; now?: number | undefined } = {},
): AppView | null {
  const app = store.getApp(id);
  if (!app) return null;
  return {
    app,
    // Read across all three states: `hideDismissed` only decides what is
    // rendered.
    releases: store.listAppHistory(id, APP_HISTORY_LIMIT),
    isAdmin: q.isAdmin === true,
    counts: store.counts(),
    tallies: store.appTallies(id),
    hideDismissed: q.hideDismissed === true,
    limit: APP_HISTORY_LIMIT,
    ...(q.now === undefined ? {} : { now: q.now }),
  };
}

export function buildRosterView(store: Store, q: { isAdmin?: boolean } = {}): RosterView {
  return {
    // Removed apps stay listed: soft delete keeps the history, and a roster
    // that hid them would make a deactivated app look deleted.
    apps: store.listApps({ includeInactive: true }),
    isAdmin: q.isAdmin === true,
    counts: store.counts(),
  };
}

// --- fragments -------------------------------------------------------------

function header(counts: InboxView["counts"], isAdmin: boolean): SafeHtml {
  return html`
    <header class="top">
      <h1><a href="${url("/")}">relwatch</a></h1>
      <span class="rule"></span>
      <span class="label">
        <span data-count="inbox">${counts.inbox}</span> unread · ${counted(counts.apps, "app")} ·
        <a href="${url("/roster")}">roster</a>
        ${isAdmin ? "" : html` · <a href="/__exe.dev/login">sign in</a>`}
      </span>
    </header>
  `;
}

/**
 * The page's filter, carried by its dismiss-all form. Without it the POST says
 * only "everything", whatever the page was showing. The script sends the same
 * fields with a single dismissal, to be told what the button should now say.
 */
function scopeFields({ verdict, appId }: InboxScope): SafeHtml {
  return html`${verdict ? html`<input type="hidden" name="verdict" value="${verdict}" />` : ""}
    ${appId ? html`<input type="hidden" name="app" value="${appId}" />` : ""}`;
}

function filterLink(label: string, href: string, on: boolean): SafeHtml {
  return html`<a class="${on ? "on" : ""}" href="${href}">${label}</a>`;
}

/**
 * Above the list, where it is read before the list is. The number carries a
 * `data-count` because the script takes cards off the page.
 */
function capNotice(shown: number, list: "list" | "history", advice: SafeHtml | "" = ""): SafeHtml {
  return html`<p class="meta">
    <strong><span data-count="shown">${shown}</span> shown, and the ${list} limit was reached — there may be more.</strong>${advice}
  </p>`;
}

/**
 * Two chip groups, not one. Verdict and dismissed-or-not are independent axes,
 * and running them together in a single strip reads as a single choice.
 *
 * Each chip changes its own axis and keeps the rest of the filter, `?app=`
 * included: the lit chip describes this page, so it has to link to it.
 */
function filters(verdict: Verdict | undefined, all: boolean, appId?: number): SafeHtml {
  const link = filterLink;
  const href = (v: Verdict | undefined, everything: boolean): string => {
    const query = new URLSearchParams();
    if (everything) query.set("all", "1");
    if (v) query.set("verdict", v);
    if (appId) query.set("app", String(appId));
    return query.size > 0 ? `${url("/")}?${query.toString()}` : url("/");
  };

  return html`
    <nav class="filters">
      <span class="chips">
        ${link("All", href(undefined, all), verdict === undefined)}
        ${VERDICTS.map((v) => link(v, href(v, all), verdict === v))}
      </span>
      <span class="chips">
        ${link("Inbox", href(verdict, false), !all)}
        ${link("All time", href(verdict, true), all)}
      </span>
    </nav>
  `;
}

/** Bucket a newest-first list into contiguous days, preserving that order.
 * Shared with the markdown rendering so the two agree on where a day ends. */
export function byDay(releases: readonly ReleaseWithApp[]): { key: string; items: ReleaseWithApp[] }[] {
  const groups: { key: string; items: ReleaseWithApp[] }[] = [];
  for (const r of releases) {
    const key = dayKey(r.published_at, r.fetched_at);
    const last = groups.at(-1);
    if (last && last.key === key) last.items.push(r);
    else groups.push({ key, items: [r] });
  }
  return groups;
}

function daySection(
  key: string,
  items: readonly ReleaseWithApp[],
  isAdmin: boolean,
  now?: number,
  opts: { showApp?: boolean } = {},
): SafeHtml {
  return html`
    <section class="day">
      <h2>${dayLabel(key, now)}</h2>
      ${items.map((r) => releaseCard(r, isAdmin, now, opts))}
    </section>
  `;
}

function empty(headline: string, detail: string): SafeHtml {
  return html`<p class="empty"><b>${headline}</b><span>${detail}</span></p>`;
}

function releaseCard(
  r: ReleaseWithApp,
  isAdmin: boolean,
  now?: number,
  opts: { showApp?: boolean } = {},
): SafeHtml {
  const link = safeUrl(r.url);
  const title = r.tag ?? r.title ?? "(untitled)";
  const dismissed = r.dismissed_at !== null;

  return html`
    <article
      class="release ${dismissed ? "dismissed" : ""}"
      id="release-${r.id}"
      data-verdict="${r.verdict ?? ""}"
      data-breaking="${r.breaking ? "1" : ""}"
      data-inbox="${inInbox(r) ? "1" : ""}"
    >
      <div class="rhead">
        ${opts.showApp === false
          ? ""
          : html`<span class="app"><a href="${url(`/app/${r.app_id}`)}">${r.app_name}</a></span>`}
        <span class="tag">${link ? html`<a href="${link}">${title}</a>` : title}</span>
        ${verdictBadge(r)}
        ${r.breaking ? html`<span class="badge breaking">breaking</span>` : ""}
        ${r.backfilled ? html`<span class="badge history">history</span>` : ""}
        ${dismissed ? html`<span class="badge dismissed-tag">dismissed</span>` : ""}
        <span class="when">${timeAgo(r.published_at ?? r.fetched_at, now)}</span>
      </div>
      ${r.summary ? html`<p class="summary">${r.summary}</p>` : ""}
      ${r.highlights.length > 0
        ? html`<ul class="highlights">
            ${r.highlights.map((item) => html`<li>${item}</li>`)}
          </ul>`
        : ""}
      ${isAdmin && !dismissed
        ? html`<div class="actions">
            <form
              class="inline"
              method="post"
              action="${url(`/api/releases/${r.id}/dismiss`)}"
              data-dismiss="${r.id}"
            >
              <button type="submit">Dismiss</button>
            </form>
          </div>`
        : ""}
    </article>
  `;
}

/**
 * A release with no verdict is shown as "not triaged" rather than hidden — a
 * triage failure must never make a release disappear.
 */
function verdictBadge(r: ReleaseWithApp): SafeHtml {
  if (r.verdict === null) {
    // Backfilled history is deliberately untriaged, so it isn't a failure.
    return r.backfilled ? html`` : html`<span class="badge untriaged">not triaged</span>`;
  }
  return html`<span class="badge ${h(r.verdict)}">${r.verdict}</span>`;
}

function footer(): SafeHtml {
  return html`<footer class="foot">
    relwatch · ${runs("polls", POLL_CRON, DEFAULT_POLL_CRON, "every 6h")} ·
    ${runs("digest", DIGEST_CRON, DEFAULT_DIGEST_CRON, "daily 08:00")}
  </footer>`;
}

/**
 * When a job runs, in words for the default and as the pattern for anything
 * else. A pattern croner refuses gets the words: the scheduler runs the default
 * in its place.
 */
function runs(job: string, pattern: string, standard: string, words: string): string {
  let inForce = pattern;
  try {
    new Cron(pattern, { paused: true }).stop();
  } catch {
    inForce = standard;
  }
  return `${job} ${inForce === standard ? words : `on cron ${pattern}`}`;
}
