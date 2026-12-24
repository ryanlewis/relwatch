// The source seam. Two implementations (GitHub Releases, RSS/Atom) behind one
// interface, so the poller neither knows nor cares which an app uses.
import type { App, NewRelease } from "../db.js";
import { clampChars } from "../text.js";

/** What a source hands back for one upstream release. */
export interface FetchedRelease {
  /** Upstream's stable identifier — GitHub release id, or feed guid/link. */
  ext_id: string;
  tag: string | null;
  title: string | null;
  url: string | null;
  notes: string | null;
  published_at: string | null;
}

export interface FetchResult {
  /** Newest first. Empty on a 304, which is the steady-state case. */
  releases: FetchedRelease[];
  /** Server's ETag, to send back as If-None-Match next cycle. */
  etag: string | null;
  /** True when the server said 304 — nothing changed, nothing to do. */
  notModified: boolean;
}

export interface FetchOptions {
  /** Stored ETag, sent as If-None-Match. */
  etag?: string | null;
  /** How many to ask for. Backfill wants more than a routine poll. */
  limit?: number;
  signal?: AbortSignal;
}

export interface Source {
  readonly kind: "github" | "rss";
  fetch(ref: string, opts: FetchOptions): Promise<FetchResult>;
}

/** Raised for a non-2xx, so the poller can log status without parsing a string. */
export class SourceError extends Error {
  readonly status: number | undefined;
  /**
   * Distinguishes "this app is broken" from "this whole source is blocked".
   * A rate limit will hit every remaining app of the same kind identically, so
   * the poller skips those rather than spending 37 more requests learning the
   * same thing.
   */
  readonly rateLimited: boolean;

  constructor(message: string, status?: number, rateLimited = false) {
    super(message);
    this.name = "SourceError";
    this.status = status;
    this.rateLimited = rateLimited;
  }
}

/** For a request that got no answer: only a SourceError may leave a source. */
export function rethrow(err: unknown): never {
  throw new SourceError(err instanceof Error ? err.message : String(err));
}

/** Shape a fetched release for the store. */
export function toNewRelease(
  app: Pick<App, "id">,
  r: FetchedRelease,
  backfilled: boolean,
): NewRelease {
  return {
    app_id: app.id,
    ext_id: r.ext_id,
    tag: r.tag,
    title: r.title,
    url: r.url,
    notes: r.notes,
    published_at: r.published_at,
    backfilled,
  };
}

/**
 * Normalise an upstream date to ISO-8601 UTC, or null.
 *
 * Feeds carry RFC-822 (`Mon, 06 Jul 2026 10:00:00 GMT`) as often as ISO, and a
 * date we can't read must not become "1970" — the store orders by this column,
 * and a bogus epoch would pin a release to the bottom of the inbox forever.
 * Null is honest and sorts by fetched_at instead.
 *
 * The same goes for a year outside 0000-9999. It is as likely to be a stray
 * number as a date, and ISO writes it with a sign, which does not sort.
 */
export function normaliseDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) return null;
  const iso = new Date(ms).toISOString();
  return /^\d/.test(iso) ? iso : null;
}

/**
 * Repo names that say nothing about the project, because half of GitHub uses
 * them. `httpie/cli` and `cli/cli` both reduce to "cli" otherwise, which is
 * exactly the collision this exists to prevent.
 */
const GENERIC_REPO_NAMES = new Set([
  "action",
  "api",
  "app",
  "cli",
  "client",
  "core",
  "desktop",
  "docs",
  "engine",
  "lib",
  "main",
  "mobile",
  "releases",
  "sdk",
  "server",
  "tools",
  "ui",
  "web",
  "www",
]);

/**
 * Refs whose good name simply isn't in the ref.
 *
 * `cli/cli` is the GitHub CLI, but nothing about "cli/cli" says so — the owner
 * is as generic as the repo, so falling back to the owner doesn't help either.
 * That is knowledge about the project, not a pattern, so it is curated here
 * rather than bolted onto the heuristic. Add to this as the roster grows.
 */
const NAME_OVERRIDES = new Map<string, string>([["cli/cli", "github-cli"]]);

/**
 * Split a GitHub reference into owner and repo, tolerating the shapes that
 * actually turn up: a bare `owner/repo`, a repo URL, and the `releases.atom`
 * feed URLs the Miniflux roster holds.
 *
 * Whatever follows the repo is dropped by position, not by name, so that the
 * result parses to itself: stripping a trailing `/releases` also strips the
 * name of a repo called that.
 *
 * Shared with `parseRepoRef` so the add form and the poller agree on what a ref
 * means — they diverged once, and a name derived from a URL came out as
 * "releases.atom".
 */
export function repoParts(ref: string): string[] {
  const [owner = "", repo = ""] = ref
    .replace(/^[\s/]*(?:(?:https?:\/\/)?(?:www\.)?github\.com(?:[\s/]+|$))+/i, "")
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "");
  return [owner, repo.replace(/(?:\s*\.git)+$/i, "")].filter((segment) => segment !== "");
}

/**
 * `owner/repo` for a ref that could name a GitHub repository, or null.
 *
 * Stricter than `repoParts`, which only splits: that finds two parts in
 * `https://gitlab.com/a/b` too, and the same two in every other gitlab.com URL.
 */
export function repoName(ref: string): string | null {
  const name = repoParts(ref).join("/");
  return /^[\w-]+\/(?!\.\.?$)[\w.-]+$/.test(name) ? name : null;
}

/**
 * A display name for an app, derived from its ref.
 *
 * Three rules, in order:
 *   1. a curated override, for refs whose name isn't recoverable from the ref;
 *   2. the owner, when the repo name is generic — `httpie/cli` is "httpie";
 *   3. otherwise the repo name — `astral-sh/uv` is "uv".
 *
 * For a feed it is the hostname. This is only ever a *default*: the name is a
 * stored column, and an explicit one always wins.
 */
export function deriveAppName(kind: "github" | "rss", ref: string): string {
  if (kind === "github") {
    const parts = repoParts(ref);
    const repo = parts.at(-1);
    const owner = parts.at(-2);
    if (!repo) return ref;

    if (owner) {
      const override = NAME_OVERRIDES.get(`${owner}/${repo}`.toLowerCase());
      if (override) return override;
      if (owner !== repo && GENERIC_REPO_NAMES.has(repo.toLowerCase())) return owner;
    }
    return repo;
  }

  try {
    // A URL such as file:///x has no host, and an empty name shows as nothing.
    return new URL(ref).hostname.replace(/^www\./, "") || ref;
  } catch {
    return ref;
  }
}

/**
 * Truncate release notes before they reach the LLM.
 *
 * Some projects paste an entire changelog into one release body. Triage only
 * needs the top of it, and an unbounded body is both a cost and a timeout risk.
 */
export function clampNotes(raw: string | null | undefined, max = 12_000): string | null {
  if (!raw) return null;
  const text = raw.trim();
  if (text.length === 0) return null;
  return text.length <= max ? text : `${clampChars(text, max)}\n\n[… truncated]`;
}
