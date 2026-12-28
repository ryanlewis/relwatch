import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { type FinishReason, JSONParseError, NoObjectGeneratedError } from "ai";
import {
  type Backend,
  LLM_CONCURRENCY,
  LLM_TIMEOUT_MS,
  RETRY_ATTEMPTS,
  RETRY_BASE_DELAY_MS,
} from "../config.js";
import { Store } from "../db.js";
import { evalWithEnv } from "../test-eval.js";
import { AiSdkProvider, asProviderError, isRepairable } from "./aisdk.js";
import { callWithRetry, ProviderError, toInput, triagePending, type Provider } from "./index.js";
import { buildPrompt, buildRepairPrompt, TriageSchema, type ReleaseInput, type Triage } from "./schema.js";
import { StubProvider } from "./stub.js";

const OK: Triage = { verdict: "major", summary: "Big.", breaking: false, highlights: ["a"] };

/** Retries without the real 2s/4s backoff, so tests aren't waiting it out. */
const NO_BACKOFF = { attempts: 3, baseDelayMs: 0 } as const;

/**
 * Resolve to whatever a promise rejected with.
 *
 * Bun types `expect(p).rejects.toThrow()` as returning void, so awaiting it is
 * a lint error and *not* awaiting it lets a failure escape the test. Capturing
 * the error and asserting on it directly avoids both, and lets the assertions
 * reach fields like `status` that `toThrow` can't see.
 */
async function catchError(promise: Promise<unknown>): Promise<Error> {
  let caught: unknown;
  let rejected = false;
  try {
    await promise;
  } catch (err) {
    rejected = true;
    caught = err;
  }
  if (!rejected) throw new Error("expected the promise to reject, but it resolved");
  if (caught instanceof Error) return caught;
  throw new Error(`rejected with a non-Error value: ${String(caught)}`);
}

const INPUT: ReleaseInput = {
  app: "Neovim",
  tag: "v0.12.0",
  title: "v0.12.0",
  notes: "- Added a thing\n- Fixed another",
  url: "https://example.com/r",
};

/** What the SDK throws when the reply it assembled doesn't parse or validate. */
function unusable(finishReason: FinishReason, text = "prose"): NoObjectGeneratedError {
  return new NoObjectGeneratedError({
    message: "No object generated: response did not match schema.",
    text,
    finishReason,
    response: { id: "r", timestamp: new Date(0), modelId: "stub" },
    usage: {
      inputTokens: 1,
      inputTokenDetails: { noCacheTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      outputTokens: 1,
      outputTokenDetails: { textTokens: 1, reasoningTokens: 0 },
      totalTokens: 2,
    },
  });
}

/** Run `work` with every backoff recorded instead of waited out. */
async function recordDelays(work: () => Promise<unknown>): Promise<unknown[]> {
  const sleep = spyOn(Bun, "sleep").mockResolvedValue(undefined);
  try {
    await work();
    return sleep.mock.calls.map(([delay]) => delay);
  } finally {
    sleep.mockRestore();
  }
}

/** Provider that replays a scripted sequence of outcomes and counts calls. */
class ScriptedProvider implements Provider {
  readonly name = "scripted";
  calls = 0;

  constructor(private readonly script: (call: number) => Triage | Error) {}

  triage(_release: ReleaseInput, _signal: AbortSignal): Promise<Triage> {
    this.calls++;
    const outcome = this.script(this.calls);
    return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
  }
}

function storeWithPending(count = 1): Store {
  const store = new Store(":memory:");
  const app = store.upsertApp({ name: "Neovim", kind: "github", ref: "neovim/neovim" });
  for (let i = 0; i < count; i++) {
    store.insertRelease({ app_id: app.id, ext_id: `r${i}`, tag: `v0.${i}.0`, notes: "notes" });
  }
  return store;
}

describe("TriageSchema", () => {
  test("accepts a well-formed triage", () => {
    expect(TriageSchema.parse(OK)).toEqual(OK);
  });

  test("rejects a verdict outside the three", () => {
    expect(() => TriageSchema.parse({ ...OK, verdict: "critical" })).toThrow();
  });

  test("caps highlights at three", () => {
    expect(() => TriageSchema.parse({ ...OK, highlights: ["a", "b", "c", "d"] })).toThrow();
    expect(TriageSchema.parse({ ...OK, highlights: [] }).highlights).toEqual([]);
  });

  test("requires breaking to be a boolean, not a truthy string", () => {
    expect(() => TriageSchema.parse({ ...OK, breaking: "yes" })).toThrow();
  });
});

describe("prompts", () => {
  test("name the project and carry the notes", () => {
    const prompt = buildPrompt(INPUT);
    expect(prompt).toContain("Neovim");
    expect(prompt).toContain("v0.12.0");
    expect(prompt).toContain("Added a thing");
  });

  test("say so plainly when a release has no notes", () => {
    const prompt = buildPrompt({ ...INPUT, notes: null });
    expect(prompt).toContain("(no release notes provided)");
  });

  test("fall back to the title when there is no tag", () => {
    expect(buildPrompt({ ...INPUT, tag: null, title: "Some Release" })).toContain("Some Release");
  });

  test("the repair prompt feeds back the raw output and the error", () => {
    const repair = buildRepairPrompt(INPUT, "I think this release is nice!", "expected object");
    expect(repair).toContain("I think this release is nice!");
    expect(repair).toContain("expected object");
    expect(repair).toContain("Neovim"); // still contains the original ask
  });

  test("the repair prompt truncates a runaway previous response", () => {
    const repair = buildRepairPrompt(INPUT, "x".repeat(10_000), "nope");
    expect(repair.length).toBeLessThan(5_000);
  });

  test("the repair prompt does not cut an emoji in half", () => {
    const repair = buildRepairPrompt(INPUT, `x${"🎉".repeat(2_000)}`, "nope");
    expect(() => encodeURIComponent(repair)).not.toThrow();
  });
});

describe("ProviderError", () => {
  test("marks 5xx, 429, 408 and 409 retryable", () => {
    expect(new ProviderError("too slow", 408).retryable).toBe(true);
    expect(new ProviderError("conflict", 409).retryable).toBe(true);
    expect(new ProviderError("boom", 500).retryable).toBe(true);
    expect(new ProviderError("boom", 503).retryable).toBe(true);
    expect(new ProviderError("slow down", 429).retryable).toBe(true);
  });

  test("marks other 4xx not retryable", () => {
    // Retrying our own bad request burns quota and delays the honest failure.
    expect(new ProviderError("bad request", 400).retryable).toBe(false);
    expect(new ProviderError("nope", 403).retryable).toBe(false);
    expect(new ProviderError("gone", 404).retryable).toBe(false);
  });

  test("treats a success status on a failed call as retryable", () => {
    // The server did its part; the reply was lost on the way back.
    expect(new ProviderError("Invalid JSON response", 200).retryable).toBe(true);
  });

  test("treats a status-less transport error as retryable", () => {
    expect(new ProviderError("socket hang up").retryable).toBe(true);
  });
});

describe("callWithRetry", () => {
  test("returns the first success without retrying", async () => {
    const provider = new ScriptedProvider(() => OK);
    expect(await callWithRetry(provider, INPUT)).toEqual(OK);
    expect(provider.calls).toBe(1);
  });

  test("retries a 5xx after the configured delay and succeeds", async () => {
    const provider = new ScriptedProvider((n) => (n === 1 ? new ProviderError("boom", 500) : OK));
    // No options, so the delay is the real default.
    const delays = await recordDelays(async () => {
      expect(await callWithRetry(provider, INPUT)).toEqual(OK);
    });
    expect(delays).toEqual([RETRY_BASE_DELAY_MS]);
    expect(provider.calls).toBe(2);
  });

  test("gives up after the attempt budget and rethrows the last error", async () => {
    const provider = new ScriptedProvider(() => new ProviderError("still down", 503));
    const err = await catchError(callWithRetry(provider, INPUT, NO_BACKOFF));
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.message).toBe("still down");
    expect(provider.calls).toBe(3);
  });

  test("backs off exponentially between attempts", async () => {
    const provider = new ScriptedProvider((n) => (n < 4 ? new ProviderError("down", 500) : OK));
    const sleep = spyOn(Bun, "sleep");
    const start = performance.now();
    try {
      await callWithRetry(provider, INPUT, { attempts: 4, baseDelayMs: 10 });
      // Three delays, because two cannot tell doubling from adding.
      expect(sleep.mock.calls).toEqual([[10], [20], [40]]);
    } finally {
      sleep.mockRestore();
    }
    // The delays are waited out, not just computed; assert the shape, not the
    // exact figure.
    expect(performance.now() - start).toBeGreaterThanOrEqual(65);
  });

  test("an abort during the backoff ends the wait", async () => {
    // A Retry-After can hold this for a minute; a shutdown must not.
    const provider = new ScriptedProvider(() => new ProviderError("slow down", 429));
    const controller = new AbortController();
    const pending = catchError(
      callWithRetry(provider, INPUT, { baseDelayMs: 60_000, signal: controller.signal }),
    );
    setTimeout(() => controller.abort(), 5);

    expect((await pending).message).toBe("slow down");
    expect(provider.calls).toBe(1);
  });

  test("does not retry a 4xx", async () => {
    const provider = new ScriptedProvider(() => new ProviderError("bad request", 400));
    const err = await catchError(callWithRetry(provider, INPUT, NO_BACKOFF));
    expect(err.message).toBe("bad request");
    expect(provider.calls).toBe(1);
  });

  test("stops immediately when the caller's signal is already aborted", async () => {
    const provider = new ScriptedProvider(() => new ProviderError("transport", 500));
    const controller = new AbortController();
    controller.abort();

    await catchError(callWithRetry(provider, INPUT, { ...NO_BACKOFF, signal: controller.signal }));
    // Without the aborted-signal check this would burn all three attempts
    // against a signal that can never succeed.
    expect(provider.calls).toBe(1);
  });

  test("rethrows a non-Error rejection as an Error", async () => {
    const provider: Provider = {
      name: "rude",
      // oxlint-disable-next-line prefer-promise-reject-errors -- the rudeness is the point
      triage: () => Promise.reject("just a string"),
    };
    const err = await catchError(callWithRetry(provider, INPUT, NO_BACKOFF));
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe("just a string");
  });

  test("gives up on an attempt that never settles, whatever it does with the signal", async () => {
    // Passing the signal down only helps while something still listens to it.
    // A call that ignores it must still end, or the sweep and every poll
    // queued behind it wait forever.
    let calls = 0;
    const provider: Provider = {
      name: "wedged",
      triage: () => {
        calls++;
        return new Promise<Triage>(() => undefined);
      },
    };
    const err = await catchError(callWithRetry(provider, INPUT, { ...NO_BACKOFF, timeoutMs: 10 }));
    expect(err.name).toBe("TimeoutError");
    expect(calls).toBe(3);
  });

  test("passes a signal that is already timing out", async () => {
    let seen: AbortSignal | null = null;
    const provider: Provider = {
      name: "capture",
      triage(_r, signal) {
        seen = signal;
        return Promise.resolve(OK);
      },
    };
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      await callWithRetry(provider, INPUT);
      expect(timeout.mock.calls).toEqual([[LLM_TIMEOUT_MS]]);
    } finally {
      timeout.mockRestore();
    }
    expect(seen).not.toBeNull();
    expect(seen!.aborted).toBe(false);
  });
});

describe("triagePending", () => {
  test("triages every pending release and stores the verdict", async () => {
    const store = storeWithPending(3);
    const summary = await triagePending(store, new ScriptedProvider(() => OK));

    expect(summary).toEqual({ triaged: 3, failed: 0 });
    expect(store.untriagedReleases()).toEqual([]);
    expect(store.listReleases()[0]?.verdict).toBe("major");
    store.close();
  });

  test("does nothing when there is nothing pending", async () => {
    const store = new Store(":memory:");
    const provider = new ScriptedProvider(() => OK);
    expect(await triagePending(store, provider)).toEqual({ triaged: 0, failed: 0 });
    expect(provider.calls).toBe(0);
    store.close();
  });

  test("records a failure without dropping the release", async () => {
    const store = storeWithPending(1);
    const summary = await triagePending(
      store,
      new ScriptedProvider(() => new ProviderError("model returned prose", 400)),
      { retry: NO_BACKOFF },
    );

    expect(summary).toEqual({ triaged: 0, failed: 1 });
    const [release] = store.listReleases();
    // Still there, still visible, just unbadged — never dropped.
    expect(release).toBeDefined();
    expect(release!.verdict).toBeNull();
    expect(release!.triage_error).toBe("model returned prose");
    // triaged_at stays NULL so a later sweep retries it.
    expect(store.untriagedReleases()).toHaveLength(1);
    store.close();
  });

  test("a call that never settles is recorded as a failure, not waited on", async () => {
    const store = storeWithPending(2);
    const wedged: Provider = { name: "wedged", triage: () => new Promise<Triage>(() => undefined) };

    const summary = await triagePending(store, wedged, {
      retry: { ...NO_BACKOFF, attempts: 1, timeoutMs: 10 },
    });

    expect(summary).toEqual({ triaged: 0, failed: 2 });
    expect(store.listReleases().every((r) => r.triage_error !== null)).toBe(true);
    expect(store.untriagedReleases()).toHaveLength(2);
    store.close();
  });

  test("one failure does not stop the rest of the batch", async () => {
    const store = storeWithPending(3);
    let failures = 0;
    const provider = new ScriptedProvider(() => {
      if (failures === 0) {
        failures++;
        return new ProviderError("bad", 400);
      }
      return OK;
    });

    const summary = await triagePending(store, provider, { retry: NO_BACKOFF });
    expect(summary.triaged).toBe(2);
    expect(summary.failed).toBe(1);
    store.close();
  });

  test("says how many releases a sweep had no room for", async () => {
    const store = storeWithPending(202);
    const warn = spyOn(console, "warn");
    try {
      // One fails. It was tried and has its own line, so it is not among those left.
      const provider = new ScriptedProvider((n) => (n === 1 ? new ProviderError("bad", 400) : OK));
      expect(await triagePending(store, provider)).toEqual({ triaged: 199, failed: 1 });
      expect(warn.mock.calls).toEqual([
        ["[triage] this sweep took 200; 2 releases left for the next sweep"],
      ]);

      warn.mockClear();
      expect(await triagePending(store, provider)).toEqual({ triaged: 3, failed: 0 });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      store.close();
    }
  });

  test("releases that always fail do not keep a newer one from being tried", async () => {
    const store = storeWithPending(200);
    const provider: Provider = {
      name: "picky",
      triage: ({ tag }) =>
        tag === "good" ? Promise.resolve(OK) : Promise.reject(new ProviderError("bad", 400)),
    };
    expect(await triagePending(store, provider)).toEqual({ triaged: 0, failed: 200 });

    // Oldest first alone would give the 200 every place in this sweep, and in
    // every one after it.
    const app = store.listApps()[0]!;
    for (const ext_id of ["new1", "new2"]) {
      store.insertRelease({ app_id: app.id, ext_id, tag: "good" });
    }
    expect(await triagePending(store, provider)).toEqual({ triaged: 2, failed: 198 });
    const done = store.listReleases().filter((r) => r.verdict !== null);
    expect(done.map((r) => r.ext_id).toSorted()).toEqual(["new1", "new2"]);
    store.close();
  });

  test("never triages backfilled history", async () => {
    const store = new Store(":memory:");
    const app = store.upsertApp({ name: "N", kind: "github", ref: "n/n" });
    store.insertRelease({ app_id: app.id, ext_id: "old", backfilled: true });

    const provider = new ScriptedProvider(() => OK);
    expect(await triagePending(store, provider)).toEqual({ triaged: 0, failed: 0 });
    expect(provider.calls).toBe(0);
    store.close();
  });
});

describe("toInput", () => {
  test("maps a stored release onto the provider's input", () => {
    const store = storeWithPending(1);
    const input = toInput(store.listReleases()[0]!);
    expect(input.app).toBe("Neovim");
    expect(input.tag).toBe("v0.0.0");
    store.close();
  });
});

describe("isRepairable", () => {
  test("treats a finished answer that doesn't fit as repairable", () => {
    expect(isRepairable(unusable("stop"))).toBe(true);
    // Stopped at the token limit or by a filter: the model's answer all the
    // same, and one that the same prompt would get again.
    expect(isRepairable(unusable("length"))).toBe(true);
    expect(isRepairable(unusable("content-filter"))).toBe(true);
  });

  test("does not treat a garbled event as repairable", () => {
    // Bare, this is an SSE event that didn't parse, not the model's answer:
    // the SDK wraps that in NoObjectGeneratedError.
    expect(isRepairable(new JSONParseError({ text: "{oops", cause: null }))).toBe(false);
  });

  test("does not treat transport failures as repairable", () => {
    // Re-prompting cannot fix a 429 or a dead socket; backoff owns those.
    expect(isRepairable(new Error("fetch failed"))).toBe(false);
    expect(isRepairable(new ProviderError("rate limited", 429))).toBe(false);
    expect(isRepairable("a string")).toBe(false);
    expect(isRepairable(null)).toBe(false);
  });
});

describe("asProviderError", () => {
  test("passes a ProviderError through untouched", () => {
    const original = new ProviderError("x", 500);
    expect(asProviderError(original)).toBe(original);
  });

  test("lifts a status off an SDK error so the retry policy can read it", () => {
    const err = Object.assign(new Error("rate limited"), { statusCode: 429 });
    const wrapped = asProviderError(err);
    expect(wrapped.status).toBe(429);
    expect(wrapped.retryable).toBe(true);
  });

  test("reads a plain `status` property too", () => {
    const wrapped = asProviderError(Object.assign(new Error("bad"), { status: 400 }));
    expect(wrapped.status).toBe(400);
    expect(wrapped.retryable).toBe(false);
  });

  test("treats a status-less error as retryable transport trouble", () => {
    expect(asProviderError(new Error("socket hang up")).retryable).toBe(true);
    expect(asProviderError("just a string").message).toBe("just a string");
  });
});

describe("asProviderError — values that are not Errors", () => {
  test("never stores an object as [object Object]", () => {
    expect(asProviderError({ reason: "quota" }).message).toContain("quota");
    expect(asProviderError({ error: { detail: "no message here" } }).message).toContain("detail");
    expect(asProviderError(null).message).toBe("null");
    const loop: Record<string, unknown> = { name: "loop" };
    loop.self = loop;
    expect(asProviderError(loop).message).toContain("loop");
  });
});

describe("AiSdkProvider — validate/repair", () => {
  test("names the backend and model it is configured for", () => {
    expect(new AiSdkProvider("openai-responses").name).toStartWith("openai-responses:");
    expect(new AiSdkProvider("anthropic").name).toStartWith("anthropic:");
  });

  test("returns a first-attempt success without a repair call", async () => {
    let calls = 0;
    const provider = new AiSdkProvider("anthropic", () => {
      calls++;
      return Promise.resolve(OK);
    });
    expect(await provider.triage(INPUT, AbortSignal.timeout(1_000))).toEqual(OK);
    expect(calls).toBe(1);
  });

  test("repairs an unusable response by feeding the raw output back", async () => {
    const prompts: string[] = [];
    const provider = new AiSdkProvider("anthropic", (prompt) => {
      prompts.push(prompt);
      if (prompts.length === 1) return Promise.reject(unusable("stop", "I like it!"));
      return Promise.resolve(OK);
    });

    expect(await provider.triage(INPUT, AbortSignal.timeout(1_000))).toEqual(OK);
    expect(prompts).toHaveLength(2);
    // The second prompt is the repair one: it carries the failure back.
    expect(prompts[1]).toContain("could not be used");
    expect(prompts[1]).toContain("did not match schema");
    expect(prompts[1]).toContain("I like it!");
  });

  test("gives up after one repair, so a structurally broken model can't loop", async () => {
    let calls = 0;
    const provider = new AiSdkProvider("anthropic", () => {
      calls++;
      return Promise.reject(unusable("stop"));
    });

    expect(await catchError(provider.triage(INPUT, AbortSignal.timeout(1_000)))).toBeInstanceOf(
      ProviderError,
    );
    expect(calls).toBe(2); // the attempt and exactly one repair
  });

  test("does not attempt a repair for a transport failure", async () => {
    let calls = 0;
    const provider = new AiSdkProvider("anthropic", () => {
      calls++;
      return Promise.reject(Object.assign(new Error("rate limited"), { statusCode: 429 }));
    });

    // Re-prompting cannot fix a 429; the retry/backoff layer above owns it.
    const err: unknown = await provider.triage(INPUT, AbortSignal.timeout(1_000)).catch((e: unknown) => e);
    expect(calls).toBe(1);
    expect(err).toBeInstanceOf(ProviderError);
    if (err instanceof ProviderError) expect(err.status).toBe(429);
  });

  test("surfaces a repair failure as a ProviderError carrying its status", async () => {
    let calls = 0;
    const provider = new AiSdkProvider("anthropic", () => {
      calls++;
      if (calls === 1) return Promise.reject(unusable("stop"));
      return Promise.reject(Object.assign(new Error("boom"), { statusCode: 500 }));
    });

    const err: unknown = await provider.triage(INPUT, AbortSignal.timeout(1_000)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    if (err instanceof ProviderError) {
      expect(err.status).toBe(500);
      expect(err.retryable).toBe(true);
    }
  });

  test("a repaired provider drives a full sweep, error recorded on failure", async () => {
    const store = storeWithPending(2);
    let calls = 0;
    const provider = new AiSdkProvider("anthropic", () => {
      calls++;
      // First release fails outright; second succeeds.
      return calls === 1
        ? Promise.reject(Object.assign(new Error("nope"), { statusCode: 400 }))
        : Promise.resolve(OK);
    });

    const summary = await triagePending(store, provider, { retry: NO_BACKOFF });
    expect(summary.triaged + summary.failed).toBe(2);
    store.close();
  });
});

describe("AiSdkProvider — over HTTP", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  /** Answer every request with `respond`, and keep the bodies that were sent. */
  function stubFetch(respond: () => Response): string[] {
    const bodies: string[] = [];
    const handler = (_url: unknown, init?: RequestInit): Promise<Response> => {
      bodies.push(typeof init?.body === "string" ? init.body : "");
      return Promise.resolve(respond());
    };
    globalThis.fetch = Object.assign(handler, { preconnect: realFetch.preconnect });
    return bodies;
  }

  const BACKENDS = [
    {
      backend: "openai-responses",
      answer: (text: string) => openaiStream(openaiEvents(text)),
    },
    { backend: "anthropic", answer: anthropicAnswer },
  ] as const;

  for (const { backend, answer } of BACKENDS) {
    test(`${backend}: returns the triage from a single request`, async () => {
      const bodies = stubFetch(() => answer(JSON.stringify(OK)));

      expect(await callWithRetry(new AiSdkProvider(backend), INPUT, NO_BACKOFF)).toEqual(OK);
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toContain("Added a thing");
    });

    test(`${backend}: output that never fits the schema costs the call and one repair`, async () => {
      const bodies = stubFetch(() => answer(JSON.stringify({ ...OK, verdict: "critical" })));

      const err = await catchError(callWithRetry(new AiSdkProvider(backend), INPUT, NO_BACKOFF));

      expect(bodies).toHaveLength(2);
      expect(bodies[1]).toContain("could not be used");
      expect(err).toBeInstanceOf(ProviderError);
      if (err instanceof ProviderError) expect(err.retryable).toBe(false);
    });

    test(`${backend}: a repeated 529 costs one request per attempt and keeps its status`, async () => {
      const bodies = stubFetch(() => overloaded());

      // Default attempts on purpose: this is the budget the README promises.
      const err = await catchError(
        callWithRetry(new AiSdkProvider(backend), INPUT, { baseDelayMs: 0 }),
      );

      expect(bodies).toHaveLength(RETRY_ATTEMPTS);
      expect(err).toBeInstanceOf(ProviderError);
      if (err instanceof ProviderError) expect(err.status).toBe(529);
    });
  }

  const CUT_OFF = [
    ["cut off mid-answer", () => openaiStream(openaiEvents('{"verdict": "ma').slice(0, -2))],
    ["cut off before it answered", () => openaiStream([])],
    [
      "the server failed part-way",
      () =>
        openaiStream([
          ...openaiEvents('{"verdict": "ma').slice(0, -2),
          { type: "response.failed", sequence_number: 1, response: { error: null } },
        ]),
    ],
    [
      "garbled in transit",
      () => new Response(`data: {oops\n\n`, { headers: { "content-type": "text/event-stream" } }),
    ],
  ] as const;

  for (const [what, respond] of CUT_OFF) {
    test(`openai-responses: a stream ${what} is retried, not repaired`, async () => {
      let calls = 0;
      const bodies = stubFetch(() =>
        ++calls < 3 ? respond() : openaiStream(openaiEvents(JSON.stringify(OK))),
      );

      const provider = new AiSdkProvider("openai-responses");
      expect(await callWithRetry(provider, INPUT, NO_BACKOFF)).toEqual(OK);
      expect(bodies).toHaveLength(3);
      // There is no complete answer to repair, so each go is the original ask.
      expect(bodies[1]).toBe(bodies[0]);
      expect(bodies[2]).toBe(bodies[0]);
    });
  }

  const LOST_REPLIES = [
    ["cut off", () => new Response('{"type": "mess', { headers: { "content-type": "application/json" } })],
    ["the wrong shape", () => Response.json({ hello: 1 })],
    ["dropped while being read", () => new Response(brokenBody())],
  ] as const;

  for (const [what, respond] of LOST_REPLIES) {
    test(`anthropic: a 200 whose body is ${what} is retried, not repaired`, async () => {
      let calls = 0;
      const bodies = stubFetch(() => (++calls < 3 ? respond() : anthropicAnswer(JSON.stringify(OK))));

      expect(await callWithRetry(new AiSdkProvider("anthropic"), INPUT, NO_BACKOFF)).toEqual(OK);
      expect(bodies).toHaveLength(3);
      expect(bodies[2]).toBe(bodies[0]);
    });

    test(`anthropic: a 200 whose body is always ${what} stops at the attempt budget`, async () => {
      const bodies = stubFetch(respond);
      await catchError(callWithRetry(new AiSdkProvider("anthropic"), INPUT, NO_BACKOFF));
      expect(bodies).toHaveLength(NO_BACKOFF.attempts);
    });
  }

  /** The three shapes the SDK hands over once output has started. */
  const LATE_ERRORS: [string, (code: string) => object][] = [
    [
      "nested error",
      (code) => ({ type: "error", sequence_number: 1, error: { type: "x", code, message: "it broke" } }),
    ],
    ["flat error", (code) => ({ type: "error", sequence_number: 1, code, message: "it broke" })],
    [
      "response.failed",
      (code) => ({
        type: "response.failed",
        sequence_number: 1,
        response: { error: { code, message: "it broke" } },
      }),
    ],
  ];

  for (const [shape, event] of LATE_ERRORS) {
    test(`openai-responses: a ${shape} event after output keeps its message and code`, async () => {
      const failWith = async (code: string) => {
        const bodies = stubFetch(() => openaiStream([...openaiEvents("{").slice(0, -2), event(code)]));
        const err = await catchError(
          callWithRetry(new AiSdkProvider("openai-responses"), INPUT, NO_BACKOFF),
        );
        expect(err.message).toBe("it broke");
        return { requests: bodies.length, status: err instanceof ProviderError ? err.status : null };
      };

      // The SDK's status for a code that names none; a 5xx is retried.
      expect(await failWith("server_error")).toEqual({ requests: 3, status: 500 });
      expect(await failWith("503")).toEqual({ requests: 3, status: 503 });
      expect(await failWith("rate_limit_exceeded")).toEqual({ requests: 3, status: 429 });
      // Our own bad request: the same answer every time.
      expect(await failWith("invalid_prompt")).toEqual({ requests: 1, status: 400 });
    });
  }

  /** One code of each kind the SDK tells apart when no output has started. */
  const CODES: [type: string, code: string, status: number][] = [
    ["requests", "rate_limit_exceeded", 429],
    ["insufficient_quota", "insufficient_quota", 429],
    ["authentication_error", "bad_key", 401],
    ["permission_error", "permission_denied", 403],
    ["x", "model_not_found", 404],
    ["invalid_request_error", "x", 400],
    ["x", "bad_request", 400],
    ["x", "context_length_exceeded", 400],
    ["Permission_Error", "DENIED", 403],
  ];

  for (const [type, code, status] of CODES) {
    test(`openai-responses: ${type}/${code} is a ${status} before and after output`, async () => {
      const event = { type: "error", sequence_number: 1, error: { type, code, message: "no" } };
      for (const sent of [[], openaiEvents("{").slice(0, -2)]) {
        const bodies = stubFetch(() => openaiStream([...sent, event]));
        const err = await catchError(
          callWithRetry(new AiSdkProvider("openai-responses"), INPUT, NO_BACKOFF),
        );
        expect(err).toMatchObject({ message: "no", status });
        expect(bodies).toHaveLength(status === 429 ? 3 : 1);
      }
    });
  }

  test("anthropic: a whole answer with no usable stop reason is repaired, not retried", async () => {
    // The SDK calls this "other" too, but nothing here streams: the reply
    // arrived complete, so it is an answer that doesn't fit.
    for (const reason of [null, "something_new"]) {
      const bodies = stubFetch(() => anthropicAnswer("I like this release!", reason));
      await catchError(callWithRetry(new AiSdkProvider("anthropic"), INPUT, NO_BACKOFF));
      expect(bodies).toHaveLength(2);
      expect(bodies[1]).toContain("I like this release!");
    }
  });

  const LENGTH_LIMITED = [
    {
      backend: "openai-responses",
      respond: () =>
        openaiStream([
          ...openaiEvents('{"verdict": "ma').slice(0, -1),
          {
            type: "response.incomplete",
            response: {
              incomplete_details: { reason: "max_output_tokens" },
              usage: { input_tokens: 1, output_tokens: 1 },
            },
          },
        ]),
    },
    { backend: "anthropic", respond: () => anthropicAnswer('{"verdict": "ma', "max_tokens") },
  ] as const;

  for (const { backend, respond } of LENGTH_LIMITED) {
    test(`${backend}: an answer stopped at the token limit gets the repair and no retry`, async () => {
      const bodies = stubFetch(respond);
      await catchError(callWithRetry(new AiSdkProvider(backend), INPUT, NO_BACKOFF));
      expect(bodies).toHaveLength(2);
    });
  }

  test("openai-responses: asks for a stream and for nothing to be stored", async () => {
    // The tier refuses a request without both, and only a live call would say so.
    const bodies = stubFetch(() => openaiStream(openaiEvents(JSON.stringify(OK))));
    await callWithRetry(new AiSdkProvider("openai-responses"), INPUT, NO_BACKOFF);
    expect(JSON.parse(bodies[0]!)).toMatchObject({ store: false, stream: true });
  });

  /** The waits between attempts when every reply is a 429 with `headers`. */
  function delaysFor(headers: Record<string, string>, backend: Backend = "anthropic") {
    stubFetch(() => overloaded(429, headers));
    return recordDelays(() =>
      catchError(callWithRetry(new AiSdkProvider(backend), INPUT, { attempts: 3, baseDelayMs: 7 })),
    );
  }

  test("waits as long as Retry-After asks, on both backends", async () => {
    expect(await delaysFor({ "retry-after": "20" })).toEqual([20_000, 20_000]);
    expect(await delaysFor({ "retry-after": "20" }, "openai-responses")).toEqual([20_000, 20_000]);
  });

  test("prefers the finer retry-after-ms", async () => {
    const headers = { "retry-after-ms": "1500", "retry-after": "20" };
    expect(await delaysFor(headers)).toEqual([1_500, 1_500]);
    expect(await delaysFor({ ...headers, "retry-after-ms": "soon" })).toEqual([20_000, 20_000]);
  });

  test("reads a Retry-After given as an HTTP date", async () => {
    const at = new Date(Date.now() + 30_000).toUTCString();
    for (const delay of await delaysFor({ "retry-after": at })) {
      // The date has whole seconds, so up to one of them is lost.
      expect(delay).toBeGreaterThan(25_000);
      expect(delay).toBeLessThanOrEqual(30_000);
    }
  });

  test("a Retry-After never shortens the exponential backoff", async () => {
    // Zero would otherwise spend every attempt within milliseconds.
    expect(await delaysFor({ "retry-after": "0" })).toEqual([7, 14]);
    expect(await delaysFor({ "retry-after-ms": "10" })).toEqual([10, 14]);
  });

  test("gives up on the release when asked to wait more than a minute", async () => {
    expect(await delaysFor({ "retry-after": "60" })).toEqual([60_000, 60_000]);
    expect(await delaysFor({ "retry-after": "61" })).toEqual([]);
  });

  test("a gateway asking for an hour ends the sweep, leaving the rest untouched", async () => {
    const store = storeWithPending(LLM_CONCURRENCY + 3);
    const bodies = stubFetch(() => overloaded(429, { "retry-after": "3600" }));
    const log = spyOn(console, "warn");
    try {
      const summary = await triagePending(store, new AiSdkProvider("anthropic"));

      // Only the calls already under way when the first answer came back.
      expect(bodies).toHaveLength(LLM_CONCURRENCY);
      expect(summary).toEqual({ triaged: 0, failed: LLM_CONCURRENCY });
      const untouched = store.listReleases().filter((r) => r.triage_error === null);
      expect(untouched).toHaveLength(3);
      expect(store.untriagedReleases()).toHaveLength(LLM_CONCURRENCY + 3);
      expect(log.mock.calls.flat().join("\n")).toContain("3 releases left for the next sweep");
    } finally {
      log.mockRestore();
      store.close();
    }
  });

  test("falls back to exponential backoff on an unusable Retry-After", async () => {
    const past = new Date(Date.now() - 30_000).toUTCString();
    for (const value of ["soon", "-5", "", "20 minutes", past]) {
      expect(await delaysFor({ "retry-after": value })).toEqual([7, 14]);
    }
  });

  test("anthropic: sends the key it is configured with", () => {
    const code = `
      import { AiSdkProvider } from "./triage/aisdk.ts";
      globalThis.fetch = async (_url, init) => {
        console.log(new Headers(init.headers).get("x-api-key"));
        return new Response("{}", { status: 400 });
      };
      const input = { app: "a", tag: "v1", title: null, notes: null, url: null };
      await new AiSdkProvider("anthropic").triage(input, AbortSignal.timeout(1_000)).catch(() => {});
    `;
    expect(evalWithEnv({ RW_ANTHROPIC_API_KEY: "test-key" }, code)).toBe("test-key");
  });

  test("rejects with the gateway's status instead of never settling", async () => {
    // The exact shape seen in production: the SDK logged a 401 and left
    // `.object` pending forever, and the timeout had nothing left to abort.
    const bodies = stubFetch(refusal);

    const provider = new AiSdkProvider("openai-responses");
    const err = await catchError(provider.triage(INPUT, AbortSignal.timeout(1_000)));

    expect(bodies).toHaveLength(1);
    expect(err).toBeInstanceOf(ProviderError);
    if (err instanceof ProviderError) {
      expect(err.status).toBe(401);
      expect(err.retryable).toBe(false);
    }
  });
});

/** Both SDK providers read the message from this shape; 529 is Anthropic's overload. */
function overloaded(status = 529, headers: Record<string, string> = {}): Response {
  const body = { type: "error", error: { type: "overloaded_error", message: "Overloaded" } };
  return Response.json(body, { status, headers });
}

/** A non-streaming Messages reply whose one text block is `text`. */
function anthropicAnswer(text: string, stopReason: string | null = "end_turn"): Response {
  return Response.json({
    type: "message",
    id: "msg_1",
    model: "stub",
    role: "assistant",
    content: [{ type: "text", text }],
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  });
}

/** The Responses events for a reply whose one output item is `text`. */
function openaiEvents(text: string): object[] {
  const item = { type: "message", id: "item_1" };
  const usage = { input_tokens: 1, output_tokens: 1 };
  return [
    { type: "response.created", response: { id: "resp_1", created_at: 0, model: "stub" } },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_text.delta", item_id: item.id, delta: text },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { usage } },
  ];
}

function openaiStream(events: object[]): Response {
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

/** A body whose connection drops before it is complete. */
function brokenBody(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    pull(controller) {
      controller.error(Object.assign(new Error("socket closed"), { code: "ECONNRESET" }));
    },
  });
}

/** What the OpenAI-shaped gateway answers when it rejects the VM's credential. */
function refusal(): Response {
  const body = {
    error: {
      message: "Incorrect API key provided",
      type: "invalid_request_error",
      code: "invalid_api_key",
      param: null,
    },
  };
  return new Response(JSON.stringify(body), {
    status: 401,
    headers: { "content-type": "application/json" },
  });
}

describe("StubProvider", () => {
  test("produces schema-valid output for anything", async () => {
    const stub = new StubProvider();
    const result = await stub.triage(INPUT);
    expect(() => TriageSchema.parse(result)).not.toThrow();
  });

  test("reads a .0.0 tag as major", async () => {
    const stub = new StubProvider();
    expect((await stub.triage({ ...INPUT, tag: "v1.0.0", notes: null })).verdict).toBe("major");
  });

  test("reads a patch changelog as maintenance", async () => {
    const stub = new StubProvider();
    const result = await stub.triage({
      ...INPUT,
      tag: "v0.1.3",
      title: null,
      notes: "- bugfix: crash on start\n- bump dependency",
    });
    expect(result.verdict).toBe("maintenance");
  });

  test("flags a breaking change from the notes", async () => {
    const stub = new StubProvider();
    const result = await stub.triage({ ...INPUT, notes: "This is a breaking change." });
    expect(result.breaking).toBe(true);
  });

  test("lifts up to three bullets out of the notes", async () => {
    const stub = new StubProvider();
    const result = await stub.triage({
      ...INPUT,
      notes: "- one\n- two\n- three\n- four\nnot a bullet",
    });
    expect(result.highlights).toEqual(["one", "two", "three"]);
  });

  test("cuts a long bullet without splitting an emoji", async () => {
    const notes = `- ${"a".repeat(119)}\u{1F680} and more`;
    const { highlights } = await new StubProvider().triage({ ...INPUT, notes });
    expect(highlights).toEqual(["a".repeat(119)]);
  });

  test("returns no highlights when the notes are not a list", async () => {
    const stub = new StubProvider();
    expect((await stub.triage({ ...INPUT, notes: "Just prose." })).highlights).toEqual([]);
    expect((await stub.triage({ ...INPUT, notes: null })).highlights).toEqual([]);
  });

  test("drives a full sweep offline", async () => {
    const store = storeWithPending(3);
    const summary = await triagePending(store, new StubProvider());
    expect(summary.triaged).toBe(3);
    expect(store.untriagedReleases()).toEqual([]);
    store.close();
  });
});
