// GitHub Releases source — the common case, since most projects worth watching
// cut releases on GitHub.
//
// Unauthenticated by default: a few dozen calls per 6-hourly cycle sits under the
// 60/hr anonymous limit, and conditional requests that come back 304 don't count
// against it at all. A fine-grained read-only PAT at RW_GITHUB_TOKEN_FILE drops
// in without a code change if that ever bites.
import { readFileSync } from "node:fs";
import { GITHUB_PER_PAGE, GITHUB_TOKEN_FILE, SOURCE_TIMEOUT_MS, USER_AGENT } from "../config.js";
import { repoParts } from "../ref.js";
import {
  clampNotes,
  normaliseDate,
  rethrow,
  SourceError,
  type FetchOptions,
  type FetchResult,
  type FetchedRelease,
  type Source,
} from "./index.js";

/**
 * The subset of GitHub's release object we use. Unknown rather than typed: it
 * is whatever the response held, and one odd field must not cost the app its
 * whole poll.
 */
type GitHubRelease = Partial<
  Record<
    "id" | "tag_name" | "name" | "html_url" | "body" | "draft" | "published_at" | "created_at",
    unknown
  >
>;

/** A non-blank string, or null for anything else. */
function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

/** GitHub answers a larger `per_page` with this many, and no error. */
const MAX_PER_PAGE = 100;

/**
 * Read the PAT if one exists. Cached after the first read including the "no
 * token" answer, so a poll cycle isn't 38 stat() calls on a file that is
 * normally absent.
 */
let tokenCache: { value: string | null } | null = null;

export function readGitHubToken(): string | null {
  if (tokenCache) return tokenCache.value;
  let value: string | null = null;
  try {
    const raw = readFileSync(GITHUB_TOKEN_FILE, "utf8").trim();
    value = raw.length > 0 ? raw : null;
  } catch {
    value = null; // absent is the normal, documented state
  }
  tokenCache = { value };
  return value;
}

/** Tests only — drops the memoised token so a fixture can change it. */
export function resetGitHubTokenCache(): void {
  tokenCache = null;
}

/** `owner/repo`, tolerating a full GitHub URL or a releases.atom feed URL. */
export function parseRepoRef(ref: string): string {
  const parts = repoParts(ref);
  if (parts.length < 2 || !parts[0] || !parts[1]) {
    throw new SourceError(`not an owner/repo reference: ${ref}`);
  }
  return `${parts[0]}/${parts[1]}`;
}

export class GitHubSource implements Source {
  readonly kind = "github" as const;

  constructor(private readonly apiBase = "https://api.github.com") {}

  async fetch(ref: string, opts: FetchOptions = {}): Promise<FetchResult> {
    const repo = parseRepoRef(ref);
    const perPage = opts.limit ?? GITHUB_PER_PAGE;
    const url = `${this.apiBase}/repos/${repo}/releases?per_page=${perPage}`;

    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": USER_AGENT,
    };
    if (opts.etag) headers["if-none-match"] = opts.etag;
    const token = readGitHubToken();
    if (token) headers["authorization"] = `Bearer ${token}`;

    const res = await fetch(url, {
      headers,
      signal: opts.signal ?? AbortSignal.timeout(SOURCE_TIMEOUT_MS),
    }).catch(rethrow);

    // The steady state: nothing changed, and this one is free.
    if (res.status === 304) {
      return { releases: [], etag: opts.etag ?? null, notModified: true };
    }
    if (!res.ok) {
      // GitHub signals an exhausted quota as 403 (or 429) with the remaining
      // count at zero — not as a distinct status. Without reading the header
      // it is indistinguishable from "this repo is private".
      const remaining = res.headers.get("x-ratelimit-remaining");
      const rateLimited =
        (res.status === 403 || res.status === 429) && (remaining === "0" || remaining === null);

      if (rateLimited) {
        const reset = res.headers.get("x-ratelimit-reset");
        // Checked before formatting: toISOString throws on an unusable date,
        // and a RangeError here would cost the poller the rateLimited flag.
        const at = new Date(reset ? Number(reset) * 1000 : Number.NaN);
        const resetsAt = Number.isNaN(at.getTime()) ? "unknown" : at.toISOString();
        throw new SourceError(
          `GitHub rate limit exhausted (resets ${resetsAt})`,
          res.status,
          true,
        );
      }
      throw new SourceError(`GitHub ${res.status} for ${repo}`, res.status);
    }

    const body: unknown = await res.json().catch((err: unknown) => {
      throw new SourceError(`unreadable response from GitHub for ${repo}: ${String(err)}`, res.status);
    });
    if (!Array.isArray(body)) {
      throw new SourceError(`GitHub returned a non-array body for ${repo}`, res.status);
    }

    const releases = body
      .filter((r): r is GitHubRelease => typeof r === "object" && r !== null)
      // Drafts are unpublished by definition; prereleases are real releases and
      // stay in — triage is what decides whether an RC matters.
      .filter((r) => r.draft !== true)
      .map((r) => toFetched(r, repo))
      .filter((r): r is FetchedRelease => r !== null);

    const result: FetchResult = { releases, etag: res.headers.get("etag"), notModified: false };
    if (body.length >= Math.min(perPage, MAX_PER_PAGE)) {
      result.full = perPage < MAX_PER_PAGE ? "limit" : "source";
    }
    return result;
  }
}

function toFetched(r: GitHubRelease, repo: string): FetchedRelease | null {
  const tag = str(r.tag_name);
  // ext_id is the release id — deliberately not the tag, which repos re-point.
  // Without an id there's nothing stable to dedupe on, so fall back to the tag
  // rather than inventing one and risking a duplicate every cycle.
  const extId = typeof r.id === "number" ? String(r.id) : (str(r.id) ?? tag);
  if (!extId) return null;

  return {
    ext_id: extId,
    tag,
    // Plenty of releases have an empty name; the tag is the better title then.
    title: str(r.name)?.trim() ?? tag,
    url: str(r.html_url) ?? (tag ? `https://github.com/${repo}/releases/tag/${tag}` : null),
    notes: clampNotes(str(r.body)),
    published_at: normaliseDate(str(r.published_at) ?? str(r.created_at)),
  };
}
