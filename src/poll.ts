// The poll cycle. Walks the active roster, fetches each app through its source,
// inserts what's new.
//
// The governing rule: a failure for one app is logged and skipped, never fatal
// to the cycle. A roster of healthy feeds must not go unpolled because one
// repo 404s.
import { BACKFILL_DEPTH, GITHUB_PER_PAGE } from "./config.js";
import type { App, Release, Store } from "./db.js";
import { GitHubSource } from "./source/github.js";
import { RssSource } from "./source/rss.js";
import { SourceError, toNewRelease, type FetchResult, type Source } from "./source/index.js";

export interface PollSummary {
  apps: number;
  /** Apps whose source said 304 — the cheap, common outcome. */
  notModified: number;
  inserted: number;
  /** Of `inserted`, how many landed as history rather than news. */
  backfilled: number;
  /** Rows already present; expected to dominate on a 200 with no new release. */
  skipped: number;
  failed: { app: string; error: string }[];
  /** Newly inserted, non-backfilled releases — the triage worklist. */
  newReleases: Release[];
  /** True when a source rate-limited us and its remaining apps were skipped. */
  rateLimited: boolean;
  /**
   * Apps the cycle never asked about, and why. Apart from `failed` because
   * nothing is wrong with them, and stated at all because an app that quietly
   * went unpolled looks exactly like one with nothing new.
   */
  notPolled: { app: string; reason: string }[];
}

/**
 * Was this release published before we started watching the app?
 *
 * Anything older than the seed watermark is history however late we see it.
 * Without this, the first normal poll after a shallower backfill treats the
 * releases the backfill's page didn't reach as news and emails them.
 */
function isPreSeed(app: App, publishedAt: string | null): boolean {
  if (app.seeded_at === null || publishedAt === null) return false;
  return publishedAt < app.seeded_at;
}

/**
 * Warn when releases may lie beyond the page a poll fetched. The ETag stored
 * with that page means no later poll goes back for them.
 *
 * The last entry decides, as the oldest. If it was already stored, or is
 * history, so should be what lies behind it. Asking that nothing on the page be
 * stored would miss the page with one known entry near the top: a `nightly`
 * that stays there, or whatever a backfill has just added. An undated entry
 * says nothing about its place, so then the whole page has to be news.
 *
 * GitHub orders by day but not within one, so a release can be lost behind an
 * entry already known from the same day, and nothing here sees it. Warning on
 * any news from the last entry's day would, but it also warns on ordinary days.
 *
 * A feed that is itself shorter than a page can lose releases too, but looks
 * the same as one with few to offer.
 */
function warnIfMissed(app: App, { releases, full }: FetchResult, news: Release[]): void {
  const oldest = releases.at(-1);
  if (!full || !oldest || !news.some((r) => r.ext_id === oldest.ext_id)) return;
  if (oldest.published_at === null && news.length < releases.length) return;

  console.warn(
    `[poll] ${app.kind}:${app.ref}: the oldest of the ${releases.length} releases fetched is new, ` +
      "so older ones may have been missed — " +
      (full === "limit"
        ? `raise RW_GITHUB_PER_PAGE (now ${GITHUB_PER_PAGE}) to fetch them`
        : "the source gives no more at once, so look for them upstream"),
  );
}

export interface PollOptions {
  /**
   * Backfill mode: take the last BACKFILL_DEPTH per app, whatever the ETag
   * says. An unseeded app's are all marked `backfilled = 1`, never triaged or
   * emailed. This is how the dashboard opens with context rather than with a
   * queue — history was never news, so it is browsable without ever having been
   * unread. On a seeded app the watermark decides, as in any other poll:
   * marking the lot would bury whatever shipped since the last cycle. Undated
   * releases are the exception, and stay history; see the loop below.
   */
  backfill?: boolean;
  /** Restrict to one app — used when the roster gains an app mid-cycle. */
  appId?: number;
  signal?: AbortSignal;
}

export type SourceRegistry = Record<App["kind"], Source>;

export function defaultSources(): SourceRegistry {
  return { github: new GitHubSource(), rss: new RssSource() };
}

export async function poll(
  store: Store,
  sources: SourceRegistry = defaultSources(),
  opts: PollOptions = {},
): Promise<PollSummary> {
  const apps = opts.appId === undefined
    ? store.listApps()
    : [store.getApp(opts.appId)].filter((a): a is App => a !== null && a.active);

  const summary: PollSummary = {
    apps: apps.length,
    notModified: 0,
    inserted: 0,
    backfilled: 0,
    skipped: 0,
    failed: [],
    newReleases: [],
    rateLimited: false,
    notPolled: [],
  };

  const limit = opts.backfill ? BACKFILL_DEPTH : GITHUB_PER_PAGE;
  if (opts.backfill && BACKFILL_DEPTH === 0) return summary;

  // Kinds whose source gave any answer at all — a 304 counts, a failure
  // doesn't. Feeds the liveness stamp below; the summary's counters can't
  // reconstruct it because a 200 with zero releases moves none of them.
  const answered = new Set<App["kind"]>();
  const limited = new Set<App["kind"]>();
  let undatedAsHistory = 0;

  for (const app of apps) {
    if (limited.has(app.kind)) {
      summary.notPolled.push({
        app: `${app.kind}:${app.ref}`,
        reason: `${app.kind} rate limited`,
      });
      continue;
    }

    try {
      const source = sources[app.kind];
      if (!source) throw new Error(`no source for kind ${app.kind}`);

      // Sequential on purpose. 38 apps at a few hundred ms each is ~10 s once
      // every 6 hours, and firing them in parallel would burst against
      // GitHub's 60/hr anonymous limit for no useful gain.
      // oxlint-disable-next-line no-await-in-loop
      const result = await source.fetch(app.ref, {
        // A backfill must not be short-circuited by a 304 from the last poll —
        // that's precisely the case where we want the full list back.
        etag: opts.backfill ? null : app.etag,
        limit,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });

      if (result.notModified) {
        summary.notModified++;
        answered.add(app.kind);
        continue;
      }

      // No watermark yet means this poll *is* the app's seeding poll, so
      // everything it returns is history by definition. Covers two cases the
      // timestamp comparison alone misses: an app whose backfill failed (seen
      // for real — Forgejo timed out, and its next poll queued 10 releases
      // going back to April for the digest), and an app added through the
      // dashboard later, whose first poll must not email its back catalogue.
      const seeding = app.seeded_at === null;
      // Read before the loop, which would otherwise answer it after one row.
      const hasHistory = store.listAppHistory(app.id, 1).length > 0;
      const newsBefore = summary.newReleases.length;

      for (const fetched of result.releases) {
        // With no date, nothing tells an old entry from a new one. A routine
        // poll calls it news: its page is short and mostly known, so an unseen
        // entry is probably new. That does not hold for a backfill, which can
        // reach far deeper, nor while nothing is stored, when all of it is
        // unseen: news would queue the back catalogue in either case. Counted
        // in the log, because a new one can be among them.
        const undatedHistory =
          !seeding && fetched.published_at === null && (opts.backfill === true || !hasHistory);
        const asHistory = seeding || undatedHistory || isPreSeed(app, fetched.published_at);
        const row = store.insertRelease(toNewRelease(app, fetched, asHistory));
        if (row) {
          summary.inserted++;
          if (undatedHistory) undatedAsHistory++;
          if (row.backfilled) summary.backfilled++;
          else summary.newReleases.push(row);
        } else {
          summary.skipped++;
        }
      }

      if (!opts.backfill) warnIfMissed(app, result, summary.newReleases.slice(newsBefore));

      // Only store the ETag once the rows are safely in. Storing it first means
      // a crash mid-insert leaves us with an ETag claiming we have releases we
      // never wrote, and the next poll 304s straight past them. A backfill of a
      // seeded app makes that same claim about anything new beyond its depth,
      // so it leaves the ETag for the next routine poll to settle.
      if (!opts.backfill || seeding) store.setEtag(app.id, result.etag);
      store.markSeeded(app.id);
      answered.add(app.kind);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      summary.failed.push({ app: `${app.kind}:${app.ref}`, error: message });
      console.error(`[poll] ${app.kind}:${app.ref} failed: ${message}`);

      // A rate limit is not a per-app problem — every remaining app of this
      // kind would get the same 403. Skip them rather than burning 37 more
      // requests, and leave them to the next scheduled run. Only this kind,
      // though: GitHub's quota says nothing about a feed on another host.
      if (err instanceof SourceError && err.rateLimited) {
        summary.rateLimited = true;
        limited.add(app.kind);
        console.error(`[poll] ${app.kind} rate limited — skipping its remaining apps this cycle`);
      }
    }
  }

  // The liveness stamp, only when at least one source actually answered. An
  // all-fail cycle — network down, rate limited at the first app — must read
  // as stale so the watchdog still fires on a poller that runs but reaches
  // nothing; a cycle of pure 304s is exactly the quiet stretch the stamp
  // exists to vouch for. A kind rate limited before it answered anything
  // withholds the stamp too: otherwise one healthy feed would vouch, for as
  // long as the block lasts, for a GitHub roster that nothing is reaching.
  const blocked = [...limited].some((kind) => !answered.has(kind));
  if (answered.size > 0 && !blocked) store.markPolled();

  console.log(
    `[poll] ${summary.apps} apps: ${summary.newReleases.length} new, ` +
      `${summary.backfilled} history, ${summary.skipped} seen, ` +
      `${summary.notModified} unchanged, ${summary.failed.length} failed` +
      (summary.rateLimited
        ? `, ${summary.notPolled.length} not polled (${[...limited].join(", ")} rate limited)`
        : "") +
      (undatedAsHistory > 0 ? `, ${undatedAsHistory} undated filed as history` : "") +
      (opts.backfill ? " (backfill)" : ""),
  );
  return summary;
}
