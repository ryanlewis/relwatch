#!/usr/bin/env bun
// One-off migration: a Miniflux category of release feeds → roster.json.
//
// relwatch was built to replace an RSS reader pressed into service as release
// infrastructure, so the first roster comes out of one. This runs wherever the
// Miniflux token already lives and writes a plain JSON file; the deployment then
// seeds from that file rather than reaching Miniflux itself, which keeps the
// running service's secrets down to a single hubbub key.
//
//   MF_URL=https://miniflux.example.com MF_CAT=6 \
//     bun scripts/import-roster.ts > roster.json
//
// Env:
//   MF_URL         Miniflux base URL (required)
//   MF_CAT         category id (required)
//   MF_TOKEN_FILE  API token path (default ~/.config/relwatch/miniflux-token)
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AppKind } from "../src/db.js";
import { parseRepoRef } from "../src/source/github.js";
import { deriveAppName } from "../src/source/index.js";

interface MinifluxFeed {
  title?: string;
  feed_url?: string;
  site_url?: string;
}

export interface RosterEntry {
  name: string;
  kind: AppKind;
  ref: string;
  homepage: string | null;
}

const MF_URL = process.env["MF_URL"] ?? "";
const MF_CAT = process.env["MF_CAT"] ?? "";
const TOKEN_FILE =
  process.env["MF_TOKEN_FILE"] ?? join(homedir(), ".config/relwatch/miniflux-token");

/**
 * Miniflux titles GitHub feeds "Release notes from uv"; the roster wants "uv".
 *
 * GitHub names are derived from the ref rather than the title, so they follow
 * the same rule as an app added through the dashboard — including the generic
 * repo-name case that would otherwise make `cli/cli` and `httpie/cli` both
 * "cli". Feeds keep their own title, which is usually the better label
 * ("Obsidian Changelog" beats "obsidian.md").
 */
export function cleanName(title: string | undefined, kind: AppKind, ref: string): string {
  if (kind === "github") return deriveAppName(kind, ref);

  const stripped = title
    ?.replace(/^Release notes from\s+/i, "")
    .replace(/^Releases for\s+/i, "")
    .trim();
  return stripped || deriveAppName(kind, ref);
}

/** A GitHub releases.atom URL becomes a `github` app; everything else is `rss`. */
export function classify(feedUrl: string): { kind: AppKind; ref: string } {
  if (/^https?:\/\/(www\.)?github\.com\//i.test(feedUrl)) {
    return { kind: "github", ref: parseRepoRef(feedUrl) };
  }
  return { kind: "rss", ref: feedUrl };
}

function isFeed(value: unknown): value is MinifluxFeed {
  return typeof value === "object" && value !== null;
}

export function toRoster(feeds: readonly unknown[]): RosterEntry[] {
  const entries: RosterEntry[] = [];
  const seen = new Set<string>();

  for (const [i, feed] of feeds.entries()) {
    if (!isFeed(feed)) {
      console.error(`[import] skipping feed ${i}: not an object`);
      continue;
    }
    if (typeof feed.feed_url !== "string" || !feed.feed_url.trim()) {
      console.error(`[import] skipping feed ${i} (${feed.title ?? "untitled"}): no feed_url`);
      continue;
    }
    try {
      const { kind, ref } = classify(feed.feed_url);
      // GitHub ignores case in a repo's name. A feed's URL can depend on it.
      const key = `${kind}:${kind === "github" ? ref.toLowerCase() : ref}`;
      if (seen.has(key)) continue; // two feeds pointing at one repo
      seen.add(key);

      entries.push({
        name: cleanName(feed.title, kind, ref),
        kind,
        ref,
        homepage: feed.site_url?.trim() ? feed.site_url : null,
      });
    } catch (err) {
      // A feed we can't classify is reported, never silently dropped.
      console.error(`[import] skipping ${feed.feed_url}: ${String(err)}`);
    }
  }

  return entries.toSorted((a, b) => a.name.localeCompare(b.name));
}

async function main(): Promise<void> {
  if (!MF_URL || !MF_CAT) {
    throw new Error("MF_URL and MF_CAT are required; see the header of this file");
  }

  const token = readFileSync(TOKEN_FILE, "utf8").trim();
  if (!token) throw new Error(`empty Miniflux token at ${TOKEN_FILE}`);

  const res = await fetch(`${MF_URL}/v1/categories/${MF_CAT}/feeds`, {
    headers: { "x-auth-token": token },
  });
  if (!res.ok) throw new Error(`Miniflux ${res.status} listing category ${MF_CAT}`);

  const body: unknown = await res.json();
  if (!Array.isArray(body)) throw new Error("Miniflux returned a non-array feed list");

  const roster = toRoster(body);
  const github = roster.filter((r) => r.kind === "github").length;
  console.error(`[import] ${roster.length} apps (${github} github, ${roster.length - github} rss)`);

  console.log(JSON.stringify(roster, null, 2));
}

if (import.meta.main) {
  await main();
}
