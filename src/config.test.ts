import { describe, expect, test } from "bun:test";
import {
  BACKENDS,
  boolEnv,
  describeConfig,
  durationEnv,
  expandHome,
  intEnv,
  isBackend,
  normaliseBasePath,
} from "./config.js";
import { evalWithEnv } from "./test-eval.js";

// These guards exist to stop a systemd typo becoming a silent misbehaviour, so
// the garbage cases matter more here than the happy paths.

describe("intEnv", () => {
  test("parses a valid integer", () => {
    expect(intEnv("8", 4, 1)).toBe(8);
  });

  test("treats unset and blank alike as unset", () => {
    // A bare `Environment=RW_LLM_CONCURRENCY=` must not read as a deliberate 0:
    // Number("") is 0, and 0 concurrency would stall every poll cycle.
    expect(intEnv(undefined, 4, 1)).toBe(4);
    expect(intEnv("", 4, 1)).toBe(4);
    expect(intEnv("   ", 4, 1)).toBe(4);
  });

  test("falls back rather than propagating NaN", () => {
    // NaN reaching p-limit throws on every cycle; the fallback keeps it running.
    expect(intEnv("four", 4, 1)).toBe(4);
    expect(intEnv("1e999", 4, 1)).toBe(4); // Infinity is not finite
  });

  test("enforces the minimum", () => {
    expect(intEnv("0", 4, 1)).toBe(4);
    expect(intEnv("-3", 4, 1)).toBe(4);
    expect(intEnv("0", 4, 0)).toBe(0); // 0 is legitimate where min allows it
  });

  test("floors a fractional value", () => {
    expect(intEnv("4.9", 1, 1)).toBe(4);
  });
});

describe("durationEnv", () => {
  test("reads the unit suffixes", () => {
    expect(durationEnv("90s", 1)).toBe(90_000);
    expect(durationEnv("2m", 1)).toBe(120_000);
    expect(durationEnv("1h", 1)).toBe(3_600_000);
    expect(durationEnv("500ms", 1)).toBe(500);
  });

  test("treats a bare number as milliseconds", () => {
    expect(durationEnv("250", 1)).toBe(250);
  });

  test("tolerates whitespace and case", () => {
    expect(durationEnv(" 90 S ", 1)).toBe(90_000);
  });

  test("falls back on garbage rather than yielding NaN", () => {
    // AbortSignal.timeout(NaN) aborts immediately, which would turn every LLM
    // call into an instant failure — the worst possible reading of a typo.
    expect(durationEnv("ninety seconds", 90_000)).toBe(90_000);
    expect(durationEnv("90x", 90_000)).toBe(90_000);
    expect(durationEnv("", 90_000)).toBe(90_000);
    expect(durationEnv(undefined, 90_000)).toBe(90_000);
  });

  test("rejects a non-positive duration", () => {
    expect(durationEnv("0", 90_000)).toBe(90_000);
    expect(durationEnv("0s", 90_000)).toBe(90_000);
  });

  test("accepts a fractional value", () => {
    expect(durationEnv("1.5s", 1)).toBe(1_500);
  });
});

describe("boolEnv", () => {
  test("reads the usual spellings both ways", () => {
    for (const t of ["1", "true", "TRUE", "yes"]) expect(boolEnv(t, false)).toBe(true);
    for (const f of ["0", "false", "No"]) expect(boolEnv(f, true)).toBe(false);
  });

  test("falls back when unset or unrecognised", () => {
    expect(boolEnv(undefined, true)).toBe(true);
    expect(boolEnv("", true)).toBe(true);
    expect(boolEnv("maybe", false)).toBe(false);
  });
});

describe("expandHome", () => {
  test("expands a leading ~/", () => {
    expect(expandHome("~/x/y")).toStartWith("/");
    expect(expandHome("~/x/y")).toEndWith("/x/y");
  });

  test("leaves absolute and relative paths alone", () => {
    expect(expandHome("/abs/path")).toBe("/abs/path");
    expect(expandHome("rel/path")).toBe("rel/path");
    // Only "~/" expands — a literal "~foo" is not a home reference.
    expect(expandHome("~foo")).toBe("~foo");
  });
});

describe("normaliseBasePath", () => {
  test("keeps a well-formed prefix", () => {
    expect(normaliseBasePath("/analytics")).toBe("/analytics");
  });

  test("adds the leading slash and strips trailing ones", () => {
    expect(normaliseBasePath("analytics")).toBe("/analytics");
    expect(normaliseBasePath("/analytics/")).toBe("/analytics");
    expect(normaliseBasePath("/analytics///")).toBe("/analytics");
  });

  test("normalises root to the empty string", () => {
    // So BASE_PATH + "/app/1" is "/app/1", not "//app/1".
    expect(normaliseBasePath("/")).toBe("");
    expect(normaliseBasePath("")).toBe("");
    expect(normaliseBasePath("   ")).toBe("");
  });

  test("supports a nested prefix", () => {
    expect(normaliseBasePath("/tools/analytics/")).toBe("/tools/analytics");
  });
});

describe("isBackend", () => {
  test("accepts the two known backends and nothing else", () => {
    for (const b of BACKENDS) expect(isBackend(b)).toBe(true);
    expect(isBackend("gemini")).toBe(false);
    expect(isBackend("")).toBe(false);
  });
});

describe("the environment", () => {
  /** Every setting: a value for its variable, and what the export of config.ts then is. */
  const SETTINGS: [variable: string, raw: string, name: string, value: unknown][] = [
    ["RW_DB", "/srv/r.db", "DB_PATH", "/srv/r.db"],
    ["RW_PORT", "9000", "PORT", 9000],
    ["RW_HOST", " 127.0.0.1 ", "HOST", "127.0.0.1"],
    ["RW_BASE_PATH", "releases/", "BASE_PATH", "/releases"],
    ["RW_ADMIN_EMAILS", " A@Example.com, ,b@example.com,", "ADMIN_EMAILS", ["a@example.com", "b@example.com"]],
    ["RW_DASHBOARD_URL", "https://r.example//", "DASHBOARD_URL", "https://r.example"],
    ["RW_TZ", "Pacific/Auckland", "TZ", "Pacific/Auckland"],
    ["RW_POLL_CRON", "1 * * * *", "POLL_CRON", "1 * * * *"],
    ["RW_DIGEST_CRON", "2 9 * * *", "DIGEST_CRON", "2 9 * * *"],
    ["RW_BACKEND", "anthropic", "BACKEND", "anthropic"],
    ["RW_OPENAI_BASE", "https://o.example/v1", "OPENAI_BASE", "https://o.example/v1"],
    ["RW_OPENAI_MODEL", "o-1", "OPENAI_MODEL", "o-1"],
    ["RW_ANTHROPIC_BASE", "https://a.example/v1", "ANTHROPIC_BASE", "https://a.example/v1"],
    ["RW_ANTHROPIC_MODEL", "a-1", "ANTHROPIC_MODEL", "a-1"],
    ["RW_ANTHROPIC_API_KEY", " test-key ", "ANTHROPIC_API_KEY", "test-key"],
    ["RW_LLM_CONCURRENCY", "7", "LLM_CONCURRENCY", 7],
    ["RW_TIMEOUT", "5s", "LLM_TIMEOUT_MS", 5_000],
    ["RW_RETRY_ATTEMPTS", "9", "RETRY_ATTEMPTS", 9],
    ["RW_RETRY_BASE_DELAY_MS", "0", "RETRY_BASE_DELAY_MS", 0],
    ["RW_GITHUB_TOKEN_FILE", "/srv/token", "GITHUB_TOKEN_FILE", "/srv/token"],
    ["RW_GITHUB_PER_PAGE", "11", "GITHUB_PER_PAGE", 11],
    ["RW_BACKFILL_DEPTH", "0", "BACKFILL_DEPTH", 0],
    ["RW_SOURCE_TIMEOUT", "6s", "SOURCE_TIMEOUT_MS", 6_000],
    ["RW_USER_AGENT", "test/1", "USER_AGENT", "test/1"],
    ["RW_HUBBUB_BASE", "https://h.example/", "HUBBUB_BASE", "https://h.example"],
    ["RW_HUBBUB_KEY_FILE", "/srv/key", "HUBBUB_KEY_FILE", "/srv/key"],
    ["RW_MAX_HTML_BYTES", "2048", "MAX_HTML_BYTES", 2_048],
    ["RW_DRY_RUN", "1", "DRY_RUN", true],
  ];

  test("reaches every setting under the name the README gives it", async () => {
    const env = Object.fromEntries(SETTINGS.map(([variable, raw]) => [variable, raw]));
    const printed = evalWithEnv(
      env,
      `import * as config from "./config.ts";
       console.log(JSON.stringify({ ...config, line: config.describeConfig() }));`,
    );
    const expected = Object.fromEntries(SETTINGS.map(([, , name, value]) => [name, value]));
    expect(JSON.parse(printed)).toMatchObject(expected);
    expect(printed).toContain("dry-run=on");

    const readme = await Bun.file(`${import.meta.dir}/../README.md`).text();
    const rows = [...readme.matchAll(/^\| `(RW_\w+)` \|/gm)].map(([, variable]) => variable);
    expect(new Set(rows)).toEqual(new Set(Object.keys(env)));
  });
});

describe("describeConfig", () => {
  test("names the backend, model and store in one line", () => {
    const line = describeConfig();
    expect(line).toContain("backend=");
    expect(line).toContain("model=");
    expect(line).toContain("db=");
    expect(line).toContain("tz=");
    expect(line).not.toContain("\n");
  });
});
