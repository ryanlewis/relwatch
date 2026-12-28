// Digest rendering. Two parts from one release set:
//
//   html    — the newsletter, transmitted verbatim by hubbub as the
//             multipart/alternative HTML part.
//   message — a *summary* (counts plus the major items) under 4 KiB, not a
//             parallel rendering of the same content.
//
// The renderer self-limits below hubbub's 128 KiB cap and says so in the output
// when it does. Silent truncation is the failure mode this project exists to
// avoid, so a dropped release is always visible in the email itself.
import { DASHBOARD_URL, MAX_HTML_BYTES } from "../config.js";
import type { ReleaseWithApp, Verdict } from "../db.js";
import { byteLength, clampBytes, oneLine } from "../text.js";
import { h, safeUrl, todayKey } from "../web/html.js";

/** Rendered in this order; "untriaged" is a real group, never a silent drop. */
const GROUPS: { key: Verdict | "untriaged"; label: string }[] = [
  { key: "major", label: "Major" },
  { key: "interesting", label: "Interesting" },
  { key: "maintenance", label: "Maintenance" },
  { key: "untriaged", label: "Not triaged" },
];

export interface Digest {
  title: string;
  /** text/plain part — a summary, capped at 4 KiB. */
  message: string;
  /** text/html part — capped at RW_MAX_HTML_BYTES. */
  html: string;
  /** Ids covered by this digest — exactly what gets marked emailed on success. */
  ids: number[];
  /** How many releases were dropped by the byte cap, if any. */
  truncated: number;
}

type Grouped = Map<Verdict | "untriaged", ReleaseWithApp[]>;

function group(releases: readonly ReleaseWithApp[]): Grouped {
  const grouped: Grouped = new Map();
  for (const { key } of GROUPS) grouped.set(key, []);
  for (const release of releases) {
    grouped.get(release.verdict ?? "untriaged")?.push(release);
  }
  return grouped;
}

const MESSAGE_MAX_BYTES = 4_096;
/** Per field in the text part, so one long summary can't use up the 4 KiB. */
const MESSAGE_FIELD_BYTES = 500;

/**
 * The most one release may take of the HTML part. An ordinary card is under
 * 2 KiB. A feed can hand over a title of any length, and without a limit of its
 * own that release takes the space of everything behind it, or fits in no
 * digest at all and blocks every one from then on.
 */
const CARD_MAX_BYTES = 8_192;

/** Field limits to try, in order, on a release that is over the limit. */
const SHORTENED_FIELD_BYTES = [2_000, 500, 100, 40] as const;

type Card = ReleaseWithApp & { shortened?: true };

/** Cut a field to a byte budget, visibly. */
function shortenText(s: string, max: number): string {
  return byteLength(s) <= max ? s : `${clampBytes(s, max - byteLength("…"))}…`;
}

function shorten(r: ReleaseWithApp, max: number): Card {
  return {
    ...r,
    app_name: shortenText(r.app_name, max),
    tag: r.tag === null ? null : shortenText(r.tag, max),
    title: r.title === null ? null : shortenText(r.title, max),
    summary: r.summary === null ? null : shortenText(r.summary, max),
    highlights: r.highlights.slice(0, 3).map((item) => shortenText(item, max)),
    // Half a URL is a link to somewhere else, so it goes whole or not at all.
    url: r.url !== null && byteLength(r.url) <= max ? r.url : null,
    shortened: true,
  };
}

/** The release as it is if it fits, otherwise the least shortened form that does. */
function toCard(r: ReleaseWithApp, fits: (card: Card) => boolean): Card {
  if (fits(r)) return r;
  let card: Card = r;
  for (const max of SHORTENED_FIELD_BYTES) {
    card = shorten(r, max);
    if (fits(card)) break;
  }
  return card;
}

/**
 * How many leading items can be rendered within a byte budget, out of `total`.
 *
 * All of them is tried first because it is the one case with no truncation
 * notice, so it can fit when one fewer does not. Below that, size only grows
 * with the count and a binary search is safe.
 */
function countThatFits(total: number, max: number, render: (count: number) => string): number {
  const fits = (count: number): boolean => byteLength(render(count)) <= max;
  if (fits(total)) return total;
  let low = 0;
  let high = total - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  return low;
}

export function renderDigest(
  releases: readonly ReleaseWithApp[],
  opts: { maxHtmlBytes?: number; now?: Date; dashboardUrl?: string } = {},
): Digest {
  const maxBytes = opts.maxHtmlBytes ?? MAX_HTML_BYTES;
  const date = todayKey(opts.now?.getTime());
  const dashboard = opts.dashboardUrl ?? DASHBOARD_URL;

  // Render in group order, adding releases until the budget is spent. The
  // ordering matters: if anything has to go, it should be maintenance, not a
  // major release.
  const ordered: ReleaseWithApp[] = [];
  const grouped = group(releases);
  for (const { key } of GROUPS) ordered.push(...(grouped.get(key) ?? []));

  const total = ordered.length;
  const cards = ordered.map((r) =>
    toCard(
      r,
      (card) =>
        byteLength(renderRelease(card)) <= CARD_MAX_BYTES &&
        byteLength(buildHtml([card], date, total - 1, dashboard)) <= maxBytes,
    ),
  );

  // Drop from the end — the least important group. Digests are ~10-20 releases
  // in normal operation, so this effectively never drops any; it exists so an
  // anomalous day degrades visibly instead of failing.
  const render = (count: number): string =>
    buildHtml(cards.slice(0, count), date, total - count, dashboard);
  let count = countThatFits(total, maxBytes, render);
  let html = render(count);

  // An email with no releases in it marks nothing as emailed, so tomorrow's
  // would be the same email. Give up the styling before giving up the content.
  const [first] = cards;
  if (count === 0 && first) {
    count = 1;
    html = buildPlainHtml(first, date, total - 1, dashboard, maxBytes);
  }

  const included = ordered.slice(0, count);
  const truncated = total - count;

  const counts = countByGroup(ordered);
  const title = buildTitle(counts, total);

  return {
    title,
    message: buildMessage(included, counts, truncated, dashboard),
    html,
    ids: included.map((r) => r.id),
    truncated,
  };
}

function countByGroup(releases: readonly ReleaseWithApp[]): Map<Verdict | "untriaged", number> {
  const counts = new Map<Verdict | "untriaged", number>();
  for (const { key } of GROUPS) counts.set(key, 0);
  for (const r of releases) {
    const key = r.verdict ?? "untriaged";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function buildTitle(counts: Map<Verdict | "untriaged", number>, total: number): string {
  const major = counts.get("major") ?? 0;
  const noun = total === 1 ? "release" : "releases";
  return major > 0 ? `${total} ${noun} (${major} major)` : `${total} ${noun}`;
}

/**
 * An upstream string for the text part. Flattened first: a summary with a
 * newline in it could otherwise print an archive line that nobody can tell from
 * ours.
 */
function field(s: string): string {
  return shortenText(oneLine(s), MESSAGE_FIELD_BYTES);
}

/**
 * The text/plain part: counts and the major items, not the whole digest again.
 *
 * It has its own cap, so it can run out of room for majors the HTML part does
 * show. Those are counted apart from `truncated`, which is releases in neither
 * part. The list gives way to the notices and the archive link, never the
 * other way round.
 */
function buildMessage(
  included: readonly ReleaseWithApp[],
  counts: Map<Verdict | "untriaged", number>,
  truncated: number,
  dashboard: string,
): string {
  const parts = GROUPS.filter(({ key }) => (counts.get(key) ?? 0) > 0).map(
    ({ key, label }) => `${counts.get(key)} ${label.toLowerCase()}`,
  );
  const total = included.length + truncated;
  const heading = `${total} new release${total === 1 ? "" : "s"}: ${parts.join(", ")}.`;

  const major = included
    .filter((r) => r.verdict === "major")
    .map((r) => {
      const name = field(r.app_name);
      const tag = field(r.tag ?? r.title ?? "(untitled)");
      const line = `- ${name} ${tag}${r.breaking ? " [breaking]" : ""}`.trimEnd();
      return r.summary ? `${line}\n  ${field(r.summary)}` : line;
    });

  const render = (listed: number): string => {
    const lines = [heading];
    if (listed > 0) lines.push("", "Major:", ...major.slice(0, listed));
    const unlisted = major.length - listed;
    if (unlisted > 0) {
      lines.push(
        "",
        `${unlisted} more major release${unlisted === 1 ? "" : "s"} not listed here; see the HTML part.`,
      );
    }
    if (truncated > 0) {
      lines.push("", `${truncated} further release${truncated === 1 ? "" : "s"} not shown.`);
    }
    if (dashboard) lines.push("", `Full archive: ${dashboard}`);
    return lines.join("\n");
  };
  return render(countThatFits(major.length, MESSAGE_MAX_BYTES, render));
}

// The digest carries the dashboard's visual system (src/web/html.ts): one mono
// face, square corners, dashed rules, uppercase tracked section labels, and a
// verdict-coloured left rail on each card.
//
// Two deliberate differences, both forced by email:
//
//   - It stays on paper. The dashboard's dark variant would be re-inverted by
//     Gmail's dark-mode filter and ignored outright by Outlook's Word engine,
//     which is how a "dark theme" email ends up as grey-on-grey.
//   - Labels are uppercased in the string rather than by `text-transform`,
//     which Outlook on Windows does not implement.
const C = {
  bg: "#fbfbfa",
  card: "#ffffff",
  fg: "#1a1a18",
  fg1: "#45453d",
  fg2: "#6b6b64",
  fg3: "#9c9c92",
  rule: "#d9d9d0",
  ruleStrong: "#b0b0a5",
  accent: "#7a4b2a",
  major: "#8f3a1f",
  interesting: "#2f5d3f",
  maintenance: "#6b6b64",
  breaking: "#a11b2b",
} as const;

// Short on purpose: this stack is repeated on every text element (mail clients
// cannot be trusted to inherit font-family), so each character is paid for once
// per release against Hubbub's byte cap.
const MONO = "Menlo,Consolas,monospace";

/** The rail colour is the verdict; breaking outranks it, as on the dashboard. */
function rail(r: ReleaseWithApp): string {
  if (r.breaking) return C.breaking;
  if (r.verdict === "major") return C.major;
  if (r.verdict === "interesting") return C.interesting;
  if (r.verdict === "maintenance") return C.maintenance;
  return C.fg3;
}

function buildHtml(
  releases: readonly ReleaseWithApp[],
  date: string,
  truncated: number,
  dashboard: string,
): string {
  const grouped = group(releases);

  const sections = GROUPS.filter(({ key }) => (grouped.get(key) ?? []).length > 0)
    .map(({ key, label }) => {
      const items = (grouped.get(key) ?? []).map(renderRelease).join("\n");
      const n = (grouped.get(key) ?? []).length;
      return `
      <h2 style="font:500 11px/1.4 ${MONO};letter-spacing:.08em;color:${C.fg2};margin:26px 0 10px;border-bottom:1px dashed ${C.rule};padding-bottom:6px;">${h(label.toUpperCase())} &middot; ${n}</h2>
      ${items}`;
    })
    .join("\n");

  // Truncation is stated in the body, not just implied by a short list.
  const footer =
    truncated > 0
      ? `<p style="font:13px/1.5 ${MONO};color:${C.breaking};margin:22px 0 0;
                   border-left:2px solid ${C.breaking};padding-left:10px;">
           ${truncated} further release${truncated === 1 ? "" : "s"} not shown — the digest hit its size limit.
           ${
             dashboard
               ? `See the <a href="${h(dashboard)}" style="color:${C.breaking};">dashboard</a> for the rest.`
               : "They are still in the dashboard."
           }
         </p>`
      : "";

  return `<!doctype html>
<html><head><meta charset="utf-8"><title>relwatch ${h(date)}</title></head>
<body style="margin:0;padding:24px 16px;background:${C.bg};">
<div style="max-width:640px;margin:0 auto;">
  <div style="border-bottom:1px solid ${C.ruleStrong};padding-bottom:8px;">
    <span style="font:700 15px/1.4 ${MONO};letter-spacing:.16em;color:${C.fg};">RELWATCH</span>
    <span style="font:400 11px/1.4 ${MONO};letter-spacing:.08em;color:${C.fg2};">&nbsp;&middot;&nbsp;${h(date)}</span>
  </div>
  ${sections}
  ${footer}
  ${
    dashboard
      ? `<p style="font:400 11px/1.5 ${MONO};letter-spacing:.08em;color:${C.fg3};margin:30px 0 0;
            border-top:1px dashed ${C.rule};padding-top:10px;">
    <a href="${h(dashboard)}" style="color:${C.fg3};">RELWATCH DASHBOARD</a>
  </p>`
      : ""
  }
</div>
</body></html>`;
}

/**
 * One release with no styling, for a cap too small to hold the shell, the
 * truncation notice and a card. RW_MAX_HTML_BYTES may be set as low as 1,024,
 * which is.
 */
function buildPlainHtml(
  r: Card,
  date: string,
  truncated: number,
  dashboard: string,
  maxBytes: number,
): string {
  const lines = [
    `<!doctype html><meta charset="utf-8"><title>relwatch ${h(date)}</title>`,
    `<p>${h(r.app_name)} ${h(r.tag ?? r.title ?? "(untitled)")}${r.breaking ? " BREAKING" : ""}</p>`,
    "<p>Shortened to fit: RW_MAX_HTML_BYTES is too small for the full layout.</p>",
  ];
  if (truncated > 0) {
    lines.push(`<p>${truncated} further release${truncated === 1 ? "" : "s"} not shown.</p>`);
  }
  const html = lines.join("\n");
  const linked = `${html}\n<p><a href="${h(dashboard)}">Dashboard</a></p>`;
  return dashboard && byteLength(linked) <= maxBytes ? linked : html;
}

function renderRelease(r: Card): string {
  const link = safeUrl(r.url);
  const title = h(r.tag ?? r.title ?? "(untitled)");
  const titleHtml = link
    ? `<a href="${h(link)}" style="color:${C.accent};text-decoration:none;">${title}</a>`
    : title;

  // The one loud element on a card: filled, where every other badge is a rule.
  const breaking = r.breaking
    ? `<span style="font:700 10px/1.6 ${MONO};color:${C.bg};background:${C.breaking};
         padding:1px 5px;letter-spacing:.1em;">BREAKING</span>`
    : "";

  const summary = r.summary
    ? `<p style="font:400 13px/1.55 ${MONO};color:${C.fg1};margin:6px 0 0;">${h(r.summary)}</p>`
    : `<p style="font:400 13px/1.55 ${MONO};color:${C.fg3};margin:6px 0 0;">Not triaged.</p>`;

  // list-style is dropped for a literal "·" — bullet rendering is one of the
  // least consistent things across mail clients.
  const highlights =
    r.highlights.length > 0
      ? `<ul style="font:400 12px/1.55 ${MONO};color:${C.fg2};margin:6px 0 0;padding:0;list-style:none;">
           ${r.highlights
             .map(
               (item) =>
                 `<li style="margin:1px 0;"><span style="color:${C.fg3};">&middot;</span> ${h(item)}</li>`,
             )
             .join("")}
         </ul>`
      : "";

  const shortened = r.shortened
    ? `<p style="font:400 12px/1.55 ${MONO};color:${C.breaking};margin:6px 0 0;">Shortened to fit this email.</p>`
    : "";

  return `
  <div style="background:${C.card};border:1px solid ${C.rule};border-left:2px solid ${rail(r)};
              padding:11px 13px 12px;margin-bottom:7px;">
    <div style="font:400 13px/1.5 ${MONO};">
      <strong style="color:${C.fg};font-weight:700;">${h(r.app_name)}</strong>
      <span style="color:${C.fg2};">&nbsp;&nbsp;${titleHtml}</span>
      ${breaking}
    </div>
    ${summary}
    ${highlights}
    ${shortened}
  </div>`;
}
