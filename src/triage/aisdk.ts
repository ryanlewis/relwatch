// Vercel AI SDK provider. Two backends, one interface.
//
// They need genuinely different call shapes, which is the whole reason the seam
// exists: the Responses backend requires store:false *and* stream:true, so it
// must go through streamObject; the Anthropic backend is a plain generateObject.
// Same schema, same return type.
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { APICallError, generateObject, NoObjectGeneratedError, streamObject } from "ai";
import { z } from "zod";
import {
  ANTHROPIC_API_KEY,
  ANTHROPIC_BASE,
  ANTHROPIC_MODEL,
  BACKEND,
  OPENAI_BASE,
  OPENAI_MODEL,
  type Backend,
} from "../config.js";
import { ProviderError, type Provider } from "./index.js";
import {
  buildPrompt,
  buildRepairPrompt,
  SYSTEM_PROMPT,
  TriageSchema,
  type ReleaseInput,
  type Triage,
} from "./schema.js";

/**
 * One generation attempt. Returns the parsed object, or throws — the caller
 * turns a throw into the repair retry.
 */
export type Generate = (prompt: string, signal: AbortSignal) => Promise<Triage>;

export class AiSdkProvider implements Provider {
  readonly name: string;
  private readonly generate: Generate;

  /**
   * `generate` is injectable so the validate/repair path — the part with real
   * branching, and the part most likely to be wrong — can be exercised without
   * a live model behind internal-only DNS. Production always takes the default.
   */
  constructor(backend: Backend = BACKEND, generate?: Generate) {
    if (backend === "anthropic") {
      this.name = `anthropic:${ANTHROPIC_MODEL}`;
      this.generate = generate ?? anthropicGenerate;
    } else {
      this.name = `openai-responses:${OPENAI_MODEL}`;
      this.generate = generate ?? openaiGenerate;
    }
  }

  /**
   * Validate/repair. The SDK enforces the schema on the wire, but
   * adherence is a property of the model rather than the provider — a model
   * that answers in prose fails identically on both wire shapes — so a failed
   * parse gets exactly one repair attempt with its own output fed back.
   */
  async triage(release: ReleaseInput, signal: AbortSignal): Promise<Triage> {
    try {
      return await this.generate(buildPrompt(release), signal);
    } catch (err) {
      if (!isRepairable(err)) throw asProviderError(err);

      const reason = err.message;
      console.warn(`[triage] repairing unusable output for ${release.app}: ${reason}`);

      try {
        return await this.generate(buildRepairPrompt(release, err.text ?? "", reason), signal);
      } catch (repairErr) {
        // Second failure: the caller records triage_error and the release
        // renders untriaged. It is never dropped.
        throw asProviderError(repairErr);
      }
    }
  }
}

const openai = createOpenAI({
  baseURL: OPENAI_BASE,
  // The exe.dev integration authenticates the VM itself; the SDK still insists
  // on a non-empty key, so this placeholder is what "no keys on disk" looks like.
  apiKey: "unused",
});

const anthropic = createAnthropic({
  baseURL: ANTHROPIC_BASE,
  apiKey: ANTHROPIC_API_KEY,
});

/**
 * The SDK's own retries, off. `callWithRetry` owns the attempt budget; left at
 * its default of 2, the SDK makes three requests inside each of our attempts,
 * then throws a RetryError that has dropped the HTTP status the policy reads.
 */
const SDK_MAX_RETRIES = 0;

const openaiGenerate: Generate = async (prompt, abortSignal) => {
  let failure: unknown;
  const stream = streamObject({
    model: openai.responses(OPENAI_MODEL),
    schema: TriageSchema,
    system: SYSTEM_PROMPT,
    prompt,
    abortSignal,
    maxRetries: SDK_MAX_RETRIES,
    // store:false is mandatory on this tier, and streaming is why it must be
    // streamObject rather than generateObject. max_output_tokens is rejected
    // outright, so it is deliberately not set anywhere.
    providerOptions: { openai: { store: false } },
    // A failed request arrives only here. The SDK logs it, ends the partial
    // stream cleanly and never settles `.object`, so a refused call (a 401
    // from the gateway, seen for real) hung the sweep forever: the request was
    // already over, so the timeout signal had nothing left to abort, and
    // croner's `protect` then skipped every later poll for 42h.
    onError: ({ error }) => {
      failure ??= error;
    },
  });

  // The stream MUST be drained before awaiting `.object`.
  //
  // `streamObject` is lazy: nothing is pulled from the underlying response
  // until something consumes it, so `await stream.object` on its own never
  // settles. Verified against the live gateway — draining first yields the
  // object in ~6 s, while awaiting `.object` alone sat there until the 90 s
  // abort fired and then failed. Every triage call would have done that.
  //
  // It fails silently, too: no error, no log line, just a pinned core, so it
  // presents as unexplained CPU rather than as a stuck job. Do not "simplify"
  // this loop away.
  //
  // Partials are discarded deliberately — the dashboard has no use for a
  // half-formed triage; draining is the point.
  for await (const partial of stream.partialObjectStream) void partial;

  if (failure !== undefined) throw failure;
  try {
    return await stream.object;
  } catch (err) {
    // A stream that ends without its closing event is still reported as
    // finished, with reason "other" ("error" if the server failed part-way),
    // and its half an answer then fails to parse like a bad one. There is
    // nothing complete to repair, so it goes to the backoff loop instead. Only
    // here: without a stream, "other" is just a stop reason the SDK can't map.
    if (
      NoObjectGeneratedError.isInstance(err) &&
      (err.finishReason === "other" || err.finishReason === "error")
    ) {
      throw new ProviderError(`reply cut off in transit: ${err.message}`);
    }
    throw err;
  }
};

const anthropicGenerate: Generate = async (prompt, abortSignal) => {
  const { object } = await generateObject({
    model: anthropic(ANTHROPIC_MODEL),
    schema: TriageSchema,
    system: SYSTEM_PROMPT,
    prompt,
    abortSignal,
    maxRetries: SDK_MAX_RETRIES,
  });
  return object;
};

/**
 * A repairable failure is one where the model answered but the answer didn't
 * fit the schema. A transport failure, a 429 or a timeout is not repairable by
 * re-prompting — the retry/backoff layer above owns those.
 *
 * An answer stopped at the token limit counts as answered: the same prompt meets
 * the same limit however long we back off, while the repair at least asks
 * differently.
 *
 * A bare JSONParseError or TypeValidationError is a garbled event on the wire;
 * the SDK wraps the ones that are about the answer.
 */
export function isRepairable(err: unknown): err is NoObjectGeneratedError {
  return NoObjectGeneratedError.isInstance(err);
}

/** Normalise an SDK error into one carrying what the retry policy reads. */
export function asProviderError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err;

  const event = err instanceof Error ? undefined : StreamErrorEvent.safeParse(err).data;
  const message = err instanceof Error ? err.message : (event?.message ?? describe(err));
  const status = extractStatus(err) ?? (event ? statusFromCode(event) : undefined);
  const wrapped = new ProviderError(message, status, {
    // A complete answer that doesn't fit the schema has no status either, but
    // it is not a transport error. Read as one, a failed repair sends the
    // backoff loop round to buy the call and its repair again: six calls for
    // one bad release.
    retryable: isRepairable(err) ? false : undefined,
    retryAfterMs: APICallError.isInstance(err) ? parseRetryAfter(err.responseHeaders) : undefined,
  });
  if (err instanceof Error) wrapped.stack = err.stack;
  return wrapped;
}

const ServerError = z.object({
  message: z.string(),
  code: z.unknown().optional(),
  type: z.unknown().optional(),
});

/**
 * A Responses stream that fails once output has started. The SDK turns an
 * earlier failure into an APICallError, but hands these over as the raw event,
 * whose error sits in one of three places.
 */
const StreamErrorEvent = z.union([
  z.object({ response: z.object({ error: ServerError }) }).transform((e) => e.response.error),
  z.object({ error: ServerError }).transform((e) => e.error),
  ServerError,
]);

/** What a code or type has to mention to mean a status. The first match wins. */
const STATUS_TERMS: readonly [RegExp, number][] = [
  [/rate_limit|insufficient_quota/, 429],
  [/authentication/, 401],
  [/permission/, 403],
  [/not_found/, 404],
  [/invalid|bad_request|context_length/, 400],
];

/**
 * The HTTP status a stream error amounts to. The response has already said 200,
 * so the code is all there is.
 *
 * The terms and their order are the ones @ai-sdk/openai applies to the same
 * event before any output, so a refusal costs one call whenever it arrives. The
 * SDK doesn't export them. Its remaining terms are all 5xx: here those have no
 * status, which is retried just the same.
 */
function statusFromCode({ code, type }: z.infer<typeof ServerError>): number | undefined {
  if (/^[45]\d\d$/.test(String(code))) return Number(code);
  const words = `${String(code)} ${String(type)}`.toLowerCase();
  return STATUS_TERMS.find(([term]) => term.test(words))?.[1];
}

/** Any other thrown value. `String()` would store an object as "[object Object]". */
function describe(value: unknown): string {
  return typeof value === "string" ? value : Bun.inspect(value, { compact: true });
}

function extractStatus(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const record: Record<string, unknown> = { ...err };
  for (const key of ["statusCode", "status"]) {
    const value = record[key];
    if (typeof value === "number") return value;
  }
  return undefined;
}

/**
 * The wait a response asked for, or undefined if it named none we can read.
 *
 * The SDK only honours these headers inside the retry loop we turned off.
 * `retry-after-ms` is OpenAI's finer-grained variant, so it goes first.
 */
function parseRetryAfter(headers: Record<string, string> | undefined): number | undefined {
  const ms = parseDecimal(headers?.["retry-after-ms"]);
  if (ms !== undefined) return ms;

  const value = headers?.["retry-after"];
  const seconds = parseDecimal(value);
  if (seconds !== undefined) return seconds * 1000;

  // Otherwise it is an HTTP date. One already past says nothing about how long
  // to wait, and an unparseable one is NaN, which fails the comparison too.
  const untilDate = Date.parse(value ?? "") - Date.now();
  return untilDate > 0 ? untilDate : undefined;
}

/** Strict, because `Number("")` is 0: a blank header would mean "retry now". */
function parseDecimal(value: string | undefined): number | undefined {
  return value !== undefined && /^\d+(\.\d+)?$/.test(value) ? Number(value) : undefined;
}
