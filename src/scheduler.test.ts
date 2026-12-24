import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import type { Cron } from "croner";
import { DIGEST_CRON, POLL_CRON, TZ } from "./config.js";
import { Store } from "./db.js";
import { guard, pollAndTriage, safeCron, startScheduler, type SchedulerDeps } from "./scheduler.js";
import type { SourceRegistry } from "./poll.js";
import type { FetchOptions, FetchResult, Source } from "./source/index.js";
import { ProviderError, type Provider } from "./triage/index.js";
import { evalWithEnv } from "./test-eval.js";
import type { ReleaseInput, Triage } from "./triage/schema.js";
import { AiSdkProvider } from "./triage/aisdk.js";
import { StubProvider } from "./triage/stub.js";

// Restored after every test rather than at the end of the ones that stub it: a
// failed expectation would skip that last line and leave every later test in
// the process talking to a stub.
afterEach(restoreFetch);

const OK: Triage = { verdict: "major", summary: "s", breaking: false, highlights: [] };

class FakeSource implements Source {
  constructor(
    readonly kind: "github" | "rss",
    private readonly result: () => FetchResult,
  ) {}
  fetch(_ref: string, _opts: FetchOptions): Promise<FetchResult> {
    return Promise.resolve(this.result());
  }
}

function sourcesReturning(extIds: string[]): SourceRegistry {
  const make = (kind: "github" | "rss") =>
    new FakeSource(kind, () => ({
      releases: extIds.map((ext_id) => ({
        ext_id,
        tag: ext_id,
        title: ext_id,
        url: null,
        notes: null,
        published_at: "2026-07-26T09:00:00.000Z",
      })),
      etag: null,
      notModified: false,
    }));
  return { github: make("github"), rss: make("rss") };
}

function deps(over: Partial<SchedulerDeps> = {}): SchedulerDeps {
  const store = over.store ?? new Store(":memory:");
  if (!over.store) {
    // Seeded, so these tests exercise steady state rather than an app's
    // seeding poll (where every release is history by design).
    store.markSeeded(store.upsertApp({ name: "N", kind: "github", ref: "n/n" }).id, "2020-01-01T00:00:00.000Z");
  }
  return {
    store,
    provider: over.provider ?? new StubProvider(),
    ...(over.sources ? { sources: over.sources } : { sources: sourcesReturning(["r1"]) }),
  };
}

describe("guard", () => {
  test("reports success for a job that completes", async () => {
    expect(await guard("ok", () => Promise.resolve())).toBe(true);
  });

  test("swallows a throw so a crashed job can't take the service down", async () => {
    // A cron callback that throws would silently drop that schedule until the
    // next restart — "the digest quietly stopped" is the exact failure this
    // project exists to notice.
    expect(
      await guard("bad", () => Promise.reject(new Error("boom"))),
    ).toBe(false);
  });

  test("keeps running jobs after one has failed", async () => {
    await guard("bad", () => Promise.reject(new Error("boom")));
    expect(await guard("good", () => Promise.resolve())).toBe(true);
  });
});

describe("pollAndTriage", () => {
  test("polls, then triages what it brought in", async () => {
    const d = deps();
    await pollAndTriage(d);

    expect(d.store.counts().releases).toBe(1);
    expect(d.store.untriagedReleases()).toEqual([]);
    expect(d.store.listReleases()[0]?.verdict).not.toBeNull();
    d.store.close();
  });

  test("skips the triage sweep entirely when nothing is pending", async () => {
    let calls = 0;
    const counting: Provider = {
      name: "counting",
      triage: (_r: ReleaseInput) => {
        calls++;
        return Promise.resolve(OK);
      },
    };
    const d = deps({ provider: counting });

    await pollAndTriage(d);
    expect(calls).toBe(1);

    // Second cycle sees the same release, inserts nothing, and must not
    // re-triage it — triage is once per release, forever.
    await pollAndTriage(d);
    expect(calls).toBe(1);
    d.store.close();
  });

  test("retries a release an earlier cycle failed to triage", async () => {
    let attempt = 0;
    const flaky: Provider = {
      name: "flaky",
      triage: () => {
        attempt++;
        // A 400 so the first failure is terminal rather than retried — this
        // test is about the *next cycle* picking it up, not about backoff.
        return attempt === 1
          ? Promise.reject(new ProviderError("nope", 400))
          : Promise.resolve(OK);
      },
    };
    const d = deps({ provider: flaky });

    await pollAndTriage(d);
    expect(d.store.listReleases()[0]?.triage_error).toBe("nope");

    // The sweep works off the store's pending set, not the poll's return
    // value, so a previous failure gets another go with no extra schedule.
    await pollAndTriage(d);
    expect(d.store.listReleases()[0]?.verdict).toBe("major");
    expect(d.store.untriagedReleases()).toEqual([]);
    d.store.close();
  });

  test("a source failure does not stop the cycle", async () => {
    const exploding: SourceRegistry = {
      github: new FakeSource("github", () => {
        throw new Error("GitHub 500");
      }),
      rss: new FakeSource("rss", () => ({ releases: [], etag: null, notModified: true })),
    };
    const d = deps({ sources: exploding });

    // poll() logs and skips per app, so this resolves rather than rejecting.
    await pollAndTriage(d);
    expect(d.store.counts().releases).toBe(0);
    d.store.close();
  });

  test("a store failure part-way leaves the app as if it had not been polled", async () => {
    const store = new Store(":memory:");
    const app = store.upsertApp({ name: "N", kind: "github", ref: "n/n" });
    const result = await sourcesReturning(["r1", "r2"]).github.fetch("n/n", { limit: 10 });
    const github = new FakeSource("github", () => ({ ...result, etag: 'W/"new"' }));
    const insert = store.insertRelease.bind(store);
    const broken = spyOn(store, "insertRelease").mockImplementation((release) => {
      if (release.ext_id === "r2") throw new Error("disk full");
      return insert(release);
    });
    const d = deps({ store, sources: { github, rss: github } });

    // An ETag saved now would claim r2 is held, and a watermark would turn it
    // into news when it does land.
    await pollAndTriage(d);
    expect(store.getApp(app.id)).toMatchObject({ etag: null, seeded_at: null });

    broken.mockRestore();
    await pollAndTriage(d);
    expect(store.getApp(app.id)?.etag).toBe('W/"new"');
    expect(store.counts()).toMatchObject({ releases: 2, inbox: 0 });
    store.close();
  });
});

describe("startScheduler", () => {
  test("registers both jobs with a next run in the configured zone", () => {
    const d = deps();
    const scheduler = startScheduler(d);

    expect(scheduler.jobs).toHaveLength(2);
    for (const job of scheduler.jobs) {
      expect(job.nextRun()).not.toBeNull();
    }

    scheduler.stop();
    d.store.close();
  });

  test("stop() halts every job", () => {
    const d = deps();
    const scheduler = startScheduler(d);
    scheduler.stop();

    for (const job of scheduler.jobs) {
      expect(job.nextRun()).toBeNull();
    }
    d.store.close();
  });

  test("the configured crons parse and schedule as expected", () => {
    const d = deps();
    const scheduler = startScheduler(d);
    const [pollJob, digestJob] = scheduler.jobs;

    // Guards against a typo'd RW_POLL_CRON silently never firing.
    expect(pollJob!.getPattern()).toBe(POLL_CRON);
    expect(digestJob!.getPattern()).toBe(DIGEST_CRON);
    expect(TZ).toBeTruthy();

    scheduler.stop();
    d.store.close();
  });

  // From fixed dates, never from now: a gap measured from today is an hour out
  // in the weeks the clocks change. RW_TZ is Europe/London here.
  test("the digest fires at the same local time daily, across a clock change", () => {
    const d = deps();
    const scheduler = startScheduler(d);
    const digestJob = scheduler.jobs[1]!;

    expect(runsAfter(digestJob, "2027-03-26T12:00:00Z", 3)).toEqual([
      "2027-03-27T08:00:00.000Z",
      "2027-03-28T07:00:00.000Z",
      "2027-03-29T07:00:00.000Z",
    ]);

    scheduler.stop();
    d.store.close();
  });

  test("the poll fires every six hours", () => {
    const d = deps();
    const scheduler = startScheduler(d);

    expect(runsAfter(scheduler.jobs[0]!, "2027-01-10T01:00:00Z", 4)).toEqual([
      "2027-01-10T06:00:00.000Z",
      "2027-01-10T12:00:00.000Z",
      "2027-01-10T18:00:00.000Z",
      "2027-01-11T00:00:00.000Z",
    ]);

    scheduler.stop();
    d.store.close();
  });
});

describe("safeCron", () => {
  test("passes a valid pattern straight through", () => {
    expect(safeCron("0 */6 * * *", "0 8 * * *", "RW_POLL_CRON")).toBe("0 */6 * * *");
  });

  test("falls back on the exact shape an unquoted systemd Environment= produces", () => {
    // systemd splits Environment= on whitespace, so `RW_POLL_CRON=0 */6 * * *`
    // arrives as "0". This crash-looped the real service under
    // Restart=on-failure until it was caught.
    expect(safeCron("0", "0 */6 * * *", "RW_POLL_CRON")).toBe("0 */6 * * *");
  });

  test("falls back on other malformed patterns rather than throwing", () => {
    expect(safeCron("", "0 8 * * *", "RW_DIGEST_CRON")).toBe("0 8 * * *");
    expect(safeCron("not a cron", "0 8 * * *", "RW_DIGEST_CRON")).toBe("0 8 * * *");
    expect(safeCron("99 99 99 99 99", "0 8 * * *", "RW_DIGEST_CRON")).toBe("0 8 * * *");
  });

  test("a service with broken patterns still schedules on the fallbacks", () => {
    // No dashboard is worse than a wrong schedule.
    const code = `
      import { Store } from "./db.ts";
      import { startScheduler } from "./scheduler.ts";
      const scheduler = startScheduler({ store: new Store(":memory:") });
      console.log(scheduler.jobs.map((job) => job.getPattern()).join());
      scheduler.stop();
    `;
    const logged = evalWithEnv({ RW_POLL_CRON: "0", RW_DIGEST_CRON: "0" }, code).split("\n");
    expect(logged.at(-1)).toBe("0 */6 * * *,0 8 * * *");
  });
});

describe("scheduled jobs, triggered manually", () => {
  test("the poll job ingests and triages without throwing", async () => {
    const d = deps();
    const scheduler = startScheduler(d);

    await scheduler.jobs[0]!.trigger();

    expect(d.store.counts().releases).toBe(1);
    expect(d.store.untriagedReleases()).toEqual([]);
    scheduler.stop();
    d.store.close();
  });

  test("the digest job sends and marks, then runs the watchdog", async () => {
    const d = deps();
    await pollAndTriage(d);
    expect(d.store.digestSet()).toHaveLength(1);

    d.store.markPolled("2020-01-01T00:00:00.000Z");
    const calls = stubFetch(202);
    const scheduler = startScheduler({ ...d, digest: { key: "k", base: "https://notify.test" } });

    await scheduler.jobs[1]!.trigger();

    // The digest, then the alert.
    expect(calls).toHaveLength(2);
    expect(d.store.digestSet()).toHaveLength(0);
    scheduler.stop();
    d.store.close();
  });

  test("a failing job is swallowed rather than escaping the cron callback", async () => {
    const d = deps();
    const scheduler = startScheduler(d);
    // poll() isolates per-app failures, so it takes a broken store to reach the
    // guard: triggering must resolve, never reject.
    d.store.close();
    const error = spyOn(console, "error");
    try {
      for (const job of scheduler.jobs) await job.trigger();
      const failed = error.mock.calls.map(([line]) => line);
      expect(failed).toEqual(["[job] poll failed:", "[job] digest failed:"]);
    } finally {
      error.mockRestore();
      scheduler.stop();
    }
  });

  test("a poll that outruns its slot is not started again over itself", async () => {
    let fetches = 0;
    const hung: Source = {
      kind: "github",
      fetch: () => {
        fetches++;
        return new Promise<FetchResult>(() => undefined);
      },
    };
    // By the clock, because a manual trigger ignores croner's `protect`.
    jest.useFakeTimers({ now: new Date("2026-07-26T01:00:00Z") });
    const d = deps({ sources: { github: hung, rss: hung } });
    const scheduler = startScheduler(d);
    try {
      jest.advanceTimersByTime(13 * 60 * 60 * 1000);
      expect(fetches).toBe(1);
    } finally {
      scheduler.stop();
      jest.useRealTimers();
      d.store.close();
    }
  });
});

describe("a triage call that fails or hangs", () => {
  // croner's `protect` skips a tick while the previous run is still going, so
  // a poll whose triage never settles silences every poll after it. Seen for
  // real: a 401 from the LLM gateway left the SDK's result pending and no
  // poll ran for 42h while the digest cron kept firing. Each case triggers
  // the real job twice and requires the second to reach triage again.

  test("a refused request still lets the next poll run", async () => {
    const calls = stubFetch(401, INVALID_API_KEY);
    const d = deps({ provider: new AiSdkProvider("openai-responses") });
    const scheduler = startScheduler({ ...d, retry: { attempts: 1, baseDelayMs: 0 } });
    const pollJob = scheduler.jobs[0]!;

    await pollJob.trigger();
    expect(pollJob.isBusy()).toBe(false);
    expect(d.store.listReleases()[0]?.triage_error).toBe("Incorrect API key provided");

    await pollJob.trigger();
    expect(calls).toHaveLength(2);

    scheduler.stop();
    d.store.close();
  });

  test("a call that never settles still lets the next poll run", async () => {
    let calls = 0;
    const wedged: Provider = {
      name: "wedged",
      triage: () => {
        calls++;
        return new Promise<Triage>(() => undefined);
      },
    };
    const d = deps({ provider: wedged });
    const scheduler = startScheduler({ ...d, retry: { attempts: 1, baseDelayMs: 0, timeoutMs: 10 } });
    const pollJob = scheduler.jobs[0]!;

    await pollJob.trigger();
    expect(pollJob.isBusy()).toBe(false);
    expect(d.store.counts().releases).toBe(1);
    expect(d.store.untriagedReleases()).toHaveLength(1);

    await pollJob.trigger();
    expect(calls).toBe(2);

    scheduler.stop();
    d.store.close();
  });
});

describe("the digest job", () => {
  test("names a poll that is still running, which the stale stamp alone cannot", async () => {
    let release!: () => void;
    let entered!: () => void;
    const inTriage = new Promise<void>((resolve) => (entered = resolve));
    const held: Provider = {
      name: "held",
      triage: () => {
        entered();
        return new Promise<Triage>((resolve) => (release = () => resolve(OK)));
      },
    };
    const d = deps({ provider: held });
    const scheduler = startScheduler(d);
    const [pollJob, digestJob] = scheduler.jobs;
    const warn = spyOn(console, "warn");

    try {
      const polling = pollJob!.trigger();
      await inTriage;
      await digestJob!.trigger();
      expect(warn.mock.calls.some(([line]) => String(line).startsWith("[scheduler] poll still running since 20"))).toBe(true);

      release();
      await polling;
      warn.mockClear();
      await digestJob!.trigger();
      expect(warn.mock.calls.some(([line]) => String(line).startsWith("[scheduler] poll still running"))).toBe(false);
    } finally {
      warn.mockRestore();
      scheduler.stop();
      d.store.close();
    }
  });
});

/** The body the OpenAI-shaped gateway sends with a 401 for a rejected credential. */
const INVALID_API_KEY = JSON.stringify({
  error: {
    message: "Incorrect API key provided",
    type: "invalid_request_error",
    code: "invalid_api_key",
    param: null,
  },
});

const realFetch = globalThis.fetch;

function stubFetch(status: number, body = "{}"): string[] {
  const calls: string[] = [];
  const handler: (input: string | Request | URL, init?: RequestInit) => Promise<Response> = (
    input,
  ) => {
    calls.push(typeof input === "string" ? input : input instanceof Request ? input.url : input.href);
    return Promise.resolve(
      new Response(body, { status, headers: { "content-type": "application/json" } }),
    );
  };
  globalThis.fetch = Object.assign(handler, { preconnect: realFetch.preconnect });
  return calls;
}

function restoreFetch(): void {
  globalThis.fetch = realFetch;
}

function runsAfter(job: Cron, from: string, count: number): string[] {
  return job.nextRuns(count, new Date(from)).map((run) => run.toISOString());
}
