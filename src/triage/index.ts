// The provider seam and the triage sweep that drives it.
//
// One LLM call per release, at ingest, verdict stored forever. Batching was tried
// first and abandoned: asked to triage 108 releases in one call, both of the
// frontier models measured dropped ~2% of the ids outright, which needs
// chunk/merge/assert machinery to detect and repair. With no batch there are no
// ids to drop, so the failure mode is structurally impossible instead.
import pLimit from "p-limit";
import { LLM_CONCURRENCY, LLM_TIMEOUT_MS, RETRY_ATTEMPTS, RETRY_BASE_DELAY_MS } from "../config.js";
import type { ReleaseWithApp, Store } from "../db.js";
import { counted } from "../text.js";
import type { ReleaseInput, Triage } from "./schema.js";

export interface Provider {
  readonly name: string;
  triage(release: ReleaseInput, signal: AbortSignal): Promise<Triage>;
}

/** The 4xx that are about the moment rather than the request: timeout, conflict, rate limit. */
const RETRYABLE_4XX: ReadonlySet<number> = new Set([408, 409, 429]);

/**
 * The longest Retry-After worth waiting out. It bounds one wait, not a sweep,
 * which can still pay it on every retry of every release. A longer one is not
 * clipped to this, which would only retry too early, once per release: it ends
 * the sweep, and the next sweep picks up what is left.
 */
const MAX_RETRY_AFTER_MS = 60_000;

/** Carries the HTTP status so the retry policy can tell 429 from 400. */
export class ProviderError extends Error {
  readonly status: number | undefined;
  readonly retryable: boolean;
  /** How long the server asked us to wait, when it said. */
  readonly retryAfterMs: number | undefined;

  constructor(
    message: string,
    status?: number,
    opts: { retryable?: boolean | undefined; retryAfterMs?: number | undefined } = {},
  ) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
    this.retryAfterMs = opts.retryAfterMs;
    // Any other 4xx is our bug — retrying burns quota and delays the honest
    // failure. No status usually means a transport error, which is worth
    // another go; a caller that knows it was something else has to say so. A
    // 2xx on a call that failed is the same thing seen later: the server
    // answered, and the body was cut off or garbled on the way here.
    this.retryable =
      opts.retryable ??
      (status === undefined ||
        (status >= 200 && status < 300) ||
        status >= 500 ||
        RETRYABLE_4XX.has(status));
  }

  /** The server wants longer than we will wait, so no call made now will help. */
  get heldOff(): boolean {
    return this.retryable && (this.retryAfterMs ?? 0) > MAX_RETRY_AFTER_MS;
  }
}

interface TriageSummary {
  triaged: number;
  failed: number;
}

export function toInput(r: ReleaseWithApp): ReleaseInput {
  return {
    app: r.app_name,
    tag: r.tag,
    title: r.title,
    notes: r.notes,
    url: r.url,
  };
}

/**
 * Triage the untriaged releases in the store, up to the store's limit for one sweep.
 *
 * A failure is recorded against the release and never propagates: the release
 * renders untriaged ("Not triaged" in the email, a badge on the dashboard)
 * rather than being dropped, and `triaged_at` stays NULL so a later sweep can
 * pick it up again.
 *
 * A gateway that holds us off ends the sweep. Releases not yet attempted are
 * left as they were: they have not failed, so they get no `triage_error`. Those,
 * and any the limit left out, are counted in the log.
 */
export async function triagePending(
  store: Store,
  provider: Provider,
  opts: { retry?: RetryOptions } = {},
): Promise<TriageSummary> {
  const pending = store.untriagedReleases();
  if (pending.length === 0) return { triaged: 0, failed: 0 };

  const limit = pLimit(LLM_CONCURRENCY);
  const summary: TriageSummary = { triaged: 0, failed: 0 };
  let heldOff = false;

  await Promise.all(
    pending.map((release) =>
      limit(async () => {
        if (heldOff) return;
        try {
          const result = await callWithRetry(provider, toInput(release), opts.retry);
          store.saveTriage(release.id, result);
          summary.triaged++;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          store.saveTriageError(release.id, message);
          summary.failed++;
          if (err instanceof ProviderError && err.heldOff) heldOff = true;
          console.error(`[triage] release ${release.id} (${release.app_name}): ${message}`);
        }
      }),
    ),
  );

  // What failed is still untriaged too, but it was tried and has its own line.
  const left = store.countUntriaged() - summary.failed;
  if (left > 0) {
    const why = heldOff
      ? `gateway asked for more than ${MAX_RETRY_AFTER_MS / 1000}s`
      : `a sweep takes ${pending.length} at most`;
    console.warn(`[triage] ${why}; ${counted(left, "release")} left for the next sweep`);
  }
  console.log(
    `[triage] ${summary.triaged} triaged, ${summary.failed} failed via ${provider.name}`,
  );
  return summary;
}

export interface RetryOptions {
  /** Caller's signal — a shutdown or a cancelled job stops the retries. */
  signal?: AbortSignal;
  attempts?: number;
  /** Exponential base. Tests set 0 so they aren't waiting out real backoff. */
  baseDelayMs?: number;
  /** Per-attempt limit. Tests shorten it so they aren't waiting out the real one. */
  timeoutMs?: number;
}

/**
 * One release, with backoff on retryable failures.
 *
 * Every attempt gets its own timeout: no job may hang the service, and a single
 * spike request once hung past 110 s where every other run took 3-4 s.
 */
export async function callWithRetry(
  provider: Provider,
  input: ReleaseInput,
  opts: RetryOptions = {},
): Promise<Triage> {
  const outer = opts.signal;
  const attempts = opts.attempts ?? RETRY_ATTEMPTS;
  const baseDelay = opts.baseDelayMs ?? RETRY_BASE_DELAY_MS;
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? LLM_TIMEOUT_MS);
    const signal = outer ? AbortSignal.any([outer, timeout]) : timeout;
    try {
      // oxlint-disable-next-line no-await-in-loop -- retries are sequential by nature
      return await settleBy(provider.triage(input, signal), signal);
    } catch (err) {
      lastError = err;
      // The caller gave up (shutdown, cancelled job) — stop immediately rather
      // than burning the remaining attempts against a signal that stays aborted.
      if (outer?.aborted) throw err;
      if (err instanceof ProviderError && (!err.retryable || err.heldOff)) throw err;
      if (attempt === attempts) break;

      // The larger of the two: a `Retry-After: 0` taken at its word would spend
      // every attempt within milliseconds.
      const retryAfter = err instanceof ProviderError ? (err.retryAfterMs ?? 0) : 0;
      const delay = Math.max(retryAfter, baseDelay * 2 ** (attempt - 1));
      // The SDK's own error log is replaced by the provider's `onError`, so
      // this is the only trace of an attempt that failed and was retried: a
      // gateway flapping 5xx behind eventual successes would otherwise be
      // invisible.
      const reason = err instanceof Error ? err.message : String(err);
      const status = err instanceof ProviderError && err.status !== undefined ? ` (${err.status})` : "";
      console.warn(
        `[triage] ${input.app} ${input.tag}: attempt ${attempt}/${attempts} failed${status}: ${reason}; retrying in ${delay}ms`,
      );
      const wait = Bun.sleep(delay);
      // oxlint-disable-next-line no-await-in-loop -- backoff is sequential by nature
      await (outer ? settleBy(wait, outer).catch(() => undefined) : wait);
      // Given up on mid-wait: report what failed, not that we stopped waiting.
      if (outer?.aborted) throw err;
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * Reject when `signal` aborts, whether or not `work` noticed.
 *
 * Passing the signal down is not enough: it only helps while something is
 * still listening to it. The SDK once swallowed a refused request and left its
 * result pending after the request was over, and the sweep, the poll job and
 * every later poll behind croner's `protect` waited on it for 42h.
 */
function settleBy<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    if (signal.aborted) onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
