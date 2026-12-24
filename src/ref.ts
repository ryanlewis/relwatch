// What a GitHub ref means. A leaf, because the store matches refs as well as the
// sources and the add form, and the store must not depend on any of them.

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
