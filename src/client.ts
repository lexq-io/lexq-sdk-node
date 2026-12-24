import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { answered, isRecord, sendAttempt, type AttemptOutcome, type PreparedRequest } from "./attempt.ts";
import { CircuitBreaker } from "./breaker.ts";
import { Connections } from "./connections.ts";
import {
  ATTEMPT_TIMEOUT_MS,
  BASE_URL,
  BREAKER_COOLDOWN_MS,
  BREAKER_THRESHOLD,
  DEADLINE_MS,
  MAX_ATTEMPTS,
  MAX_MESSAGE_LENGTH,
  USER_AGENT,
} from "./contract.ts";
import { Decimal } from "./decimal.ts";
import { LexqError, type Attempt } from "./errors.ts";
import { encodeBody } from "./json.ts";
import { backoff, keyInUseWait, rateLimitWait } from "./retry.ts";
import { cut, spaced } from "./text.ts";
import type {
  ClientOptions,
  DecisionResult,
  DecisionTrace,
  ExecuteOptions,
  ExecuteResult,
  ExecutionTrace,
  Facts,
  FallbackResult,
} from "./types.ts";

// The longest delay a Node.js timer accepts. A longer one fires after 1 ms instead.
const MAX_TIMER_MS = 2_147_483_647;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
// Printable ASCII with no spaces, which is what a LexQ API key is.
const API_KEY = /^[\x21-\x7E]+$/;
// Printable ASCII with no space at either end. A space there would not reach LexQ, and the key
// LexQ stored would no longer be the one the error carries.
const HEADER_SAFE = /^[\x21-\x7E](?:[\x20-\x7E]*[\x21-\x7E])?$/;
const encoder = new TextEncoder();

/**
 * Calls LexQ's execution API with a deadline, retries, a circuit breaker, and a fallback.
 *
 * Create one client and reuse it: the circuit breaker belongs to the instance.
 *
 * @example
 * const lexq = new LexqClient({ apiKey: process.env.LEXQ_API_KEY! });
 * const result = await lexq.execute(groupId, {
 *   facts: { paymentAmount: 150000, customerTier: "VIP" },
 *   fallback: () => ({ discount: 0 }),
 * });
 */
export class LexqClient {
  readonly #apiKey: string;
  readonly #endpoint: string;
  readonly #connections: Connections;
  readonly #timeoutMs: number;
  readonly #attemptTimeoutMs: number;
  readonly #retry: boolean;
  readonly #breaker: CircuitBreaker | undefined;

  /**
   * @throws {Error} In a web page, in a worker that a web page starts, and in a mobile app that
   * the client recognizes, where the API key would reach everyone who uses the page or the app.
   * @throws {TypeError} When an option has the wrong type or range.
   */
  constructor(options: ClientOptions) {
    const exposure = keyExposure();
    if (exposure !== undefined) {
      throw new Error(`LexqClient runs on a server only: ${exposure}`);
    }
    if (typeof options !== "object" || options === null) {
      throw new TypeError("LexqClient needs an options object with an apiKey");
    }
    if (typeof options.apiKey !== "string" || !API_KEY.test(options.apiKey)) {
      throw new TypeError("apiKey must be a LexQ API key: printable ASCII with no spaces");
    }
    this.#apiKey = options.apiKey;
    this.#endpoint = endpoint(options.baseUrl ?? BASE_URL);
    this.#connections = Connections.to(new URL(this.#endpoint));
    this.#timeoutMs = milliseconds("timeoutMs", options.timeoutMs) ?? DEADLINE_MS;
    this.#attemptTimeoutMs = milliseconds("attemptTimeoutMs", options.attemptTimeoutMs) ?? ATTEMPT_TIMEOUT_MS;
    this.#retry = flag("retry", options.retry) ?? true;
    this.#breaker = breaker(options.breaker);
  }

  /**
   * Runs the deployed version of a policy group against the facts, with
   * `POST /api/v1/execution/groups/{groupId}`.
   *
   * Resolves with LexQ's decision, or with the fallback's value and the reason it was
   * needed. It rejects in four cases: the fallback throws; the fallback is missing or an
   * argument or option has the wrong type or range, which it reports before sending
   * anything; `signal` aborts; or a getter, a `toJSON` method, or a proxy in the facts or
   * contexts throws something other than a `TypeError`.
   */
  async execute<T>(groupId: string, options: ExecuteOptions<T>): Promise<ExecuteResult<T>> {
    if (typeof groupId !== "string" || groupId === "") {
      throw new TypeError("groupId must be a non-empty string");
    }
    if (groupId === "." || groupId === "..") {
      throw new TypeError(`groupId cannot be "${groupId}": in a URL it moves the request to another path`);
    }
    if (!groupId.isWellFormed()) {
      throw new TypeError("groupId holds an unpaired surrogate, which a URL cannot carry");
    }
    if (typeof options !== "object" || options === null) {
      throw new TypeError("execute needs an options object with facts and a fallback");
    }
    const { fallback, signal } = options;
    if (typeof fallback !== "function") {
      throw new TypeError("fallback is required: the value your service uses when the call fails");
    }
    if (!isPlainObject(options.facts)) {
      throw new TypeError("facts must be a plain object");
    }
    if (options.contexts !== undefined && !isPlainObject(options.contexts)) {
      throw new TypeError("contexts must be a plain object");
    }
    if (options.idempotencyKey !== undefined && typeof options.idempotencyKey !== "string") {
      throw new TypeError("idempotencyKey must be a string");
    }
    if (signal !== undefined && !isAbortSignal(signal)) {
      throw new TypeError("signal must be an AbortSignal");
    }
    const timeoutMs = milliseconds("timeoutMs", options.timeoutMs) ?? this.#timeoutMs;
    const retry = flag("retry", options.retry) ?? this.#retry;
    if (signal?.aborted) {
      throw signal.reason;
    }

    const idempotencyKey = options.idempotencyKey ?? randomUUID();
    if (!HEADER_SAFE.test(idempotencyKey)) {
      const problem = new TypeError(
        idempotencyKey === ""
          ? "idempotencyKey is empty"
          : "idempotencyKey must be printable ASCII with no space at either end, so a header carries it unchanged. Hash an ID that is not ASCII first",
      );
      // The error leaves the key out: a key that cannot go in a header can also break a log line.
      return settle(fallback, invalidInput(problem, undefined));
    }
    let body: Uint8Array;
    try {
      body = encoder.encode(encodeBody(options.facts, options.contexts));
    } catch (error) {
      if (error instanceof TypeError) {
        return settle(fallback, invalidInput(error, idempotencyKey));
      }
      throw error;
    }

    const permit = this.#breaker === undefined ? "closed" : this.#breaker.admit(performance.now());
    if (permit === undefined) {
      return settle(
        fallback,
        new LexqError("The circuit breaker is open, so the call did not reach LexQ", {
          reason: "breaker_open",
          attempts: [],
          idempotencyKey,
        }),
      );
    }
    let ending: DecisionResult | LexqError;
    try {
      ending = await this.#send(groupId, body, idempotencyKey, timeoutMs, retry, signal);
    } catch (error) {
      this.#breaker?.release(permit);
      throw error;
    }
    if (ending instanceof LexqError && ending.attempts.length === 0) {
      // The deadline ran out before the first attempt. A call that made no attempt leaves the
      // count as it was, and the trial to the next call.
      this.#breaker?.release(permit);
    } else {
      this.#breaker?.record(permit, ending instanceof LexqError && countsAgainstBreaker(ending), performance.now());
    }
    return ending instanceof LexqError ? settle(fallback, ending) : ending;
  }

  async #send(
    groupId: string,
    body: Uint8Array,
    idempotencyKey: string,
    timeoutMs: number,
    retry: boolean,
    signal: AbortSignal | undefined,
  ): Promise<DecisionResult | LexqError> {
    const request: PreparedRequest = {
      connections: this.#connections,
      url: new URL(this.#endpoint + encodeURIComponent(groupId)),
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "idempotency-key": idempotencyKey,
        "user-agent": USER_AGENT,
        "x-api-key": this.#apiKey,
      },
      body,
    };
    const deadlineAt = performance.now() + timeoutMs;
    const attempts: Attempt[] = [];
    // Whether the call has made its one retry after an attempt LexQ may have run.
    let retriedOnce = false;
    // Whether the connection of an earlier attempt may be lost. The next attempts then use a new one.
    let fresh = false;
    for (;;) {
      if (signal?.aborted) {
        throw signal.reason;
      }
      const left = deadlineAt - performance.now();
      if (left <= 0) {
        return deadline(timeoutMs, attempts, idempotencyKey);
      }
      // With retries off, the one attempt has the whole deadline.
      const limit = retry ? Math.min(this.#attemptTimeoutMs, left) : left;
      const startedAt = performance.now();
      let outcome: AttemptOutcome = await sendAttempt(request, limit, fresh, signal);
      const durationMs = Math.round(performance.now() - startedAt);
      if (outcome.kind === "decision") {
        const decision = toDecision(outcome.data);
        if (typeof decision !== "string") {
          return decision;
        }
        outcome = {
          kind: "response",
          status: outcome.status,
          errorCode: outcome.errorCode,
          message: answered(outcome.status, outcome.errorCode, ` with result SUCCESS but a decision ${decision}`, outcome.said),
          retryAfter: null,
          traceId: undefined,
        };
      }
      attempts.push({
        outcome: outcome.kind,
        status: outcome.kind === "response" ? outcome.status : undefined,
        errorCode: outcome.kind === "response" ? outcome.errorCode : undefined,
        durationMs,
      });
      if (outcome.kind === "timeout" && limit === left) {
        return deadline(timeoutMs, attempts, idempotencyKey);
      }
      const next = retry && attempts.length < MAX_ATTEMPTS ? nextRetry(outcome, attempts.length) : undefined;
      if (next === undefined || (next.once && retriedOnce) || performance.now() + next.waitMs >= deadlineAt) {
        return failure(outcome, limit, attempts, idempotencyKey);
      }
      retriedOnce ||= next.once;
      fresh ||= next.once && (outcome.kind === "response" || outcome.opened);
      await wait(next.waitMs, signal);
    }
  }
}

/** Waits, or throws the signal's reason when the caller cancels first. */
async function wait(ms: number, signal: AbortSignal | undefined): Promise<void> {
  const until = performance.now() + ms;
  // A Node.js timer counts from when the event loop last looked at the clock, so in a busy process it
  // can fire early.
  for (let left = ms; left > 0; left = until - performance.now()) {
    try {
      await sleep(left, undefined, { signal });
    } catch {
      throw signal?.reason;
    }
  }
}

/** How a failed attempt is sent again. */
interface Retry {
  /** How long to wait first, in milliseconds. */
  readonly waitMs: number;
  /**
   * Whether LexQ may have run the decision: the attempt timed out, its connection failed, or
   * it got a 502 or 504. A call sends such an attempt again only once, and after that retry,
   * the next attempt that fails in one of those ways ends the call.
   */
  readonly once: boolean;
}

/**
 * How the next attempt follows `outcome`, or undefined when the outcome is not retried. A code
 * decides before the status does, because LexQ may move a code to another status.
 */
function nextRetry(outcome: AttemptOutcome, failedAttempts: number): Retry | undefined {
  if (outcome.kind === "timeout" || outcome.kind === "connection") {
    // A connection that failed before the request went out counts the same.
    return { waitMs: backoff(failedAttempts), once: true };
  }
  if (outcome.kind !== "response") {
    return undefined;
  }
  switch (outcome.errorCode) {
    case "I-002":
      // Another request with this key started less than a minute ago, and it is still running
      // or failed without freeing the key. Once a running request succeeds, a retry gets its
      // decision.
      return { waitMs: keyInUseWait(), once: false };
    case "I-001":
      // LexQ holds a successful decision for this key, made for a different request.
    case "B-008":
      // The monthly execution quota cannot cover the call.
    case "P-003":
      // An action of a matched rule failed, and running the request again fails the same way.
      return undefined;
  }
  switch (outcome.status) {
    case 502:
    case 504:
      return { waitMs: backoff(failedAttempts), once: true };
    case 503:
      return { waitMs: backoff(failedAttempts), once: false };
    case 429:
      // A request rejected with 429 did not use its key.
      return { waitMs: rateLimitWait(outcome.retryAfter, Date.now()), once: false };
    default:
      return undefined;
  }
}

/**
 * A call that made an attempt adds one to the breaker when it ends with `deadline`,
 * `timeout`, or `connection`, or with a 5xx. A 5xx that carries `P-003` does not add one:
 * LexQ answered, and one rule's action failed.
 */
function countsAgainstBreaker(error: LexqError): boolean {
  if (error.reason !== "response") {
    return true;
  }
  return error.status !== undefined && error.status >= 500 && error.errorCode !== "P-003";
}

/**
 * A request the client would not send. The TypeError that stopped it says what to change, so
 * it is the error's cause and its message. A getter or a toJSON method can have thrown it, so
 * the message goes on one line and is cut.
 */
function invalidInput(cause: TypeError, idempotencyKey: string | undefined): LexqError {
  return new LexqError(oneLine(cause.message), { reason: "invalid_input", attempts: [], idempotencyKey, cause });
}

function oneLine(text: string): string {
  return cut(spaced(text), MAX_MESSAGE_LENGTH);
}

function deadline(timeoutMs: number, attempts: readonly Attempt[], idempotencyKey: string): LexqError {
  return new LexqError(`LexQ did not answer within the ${timeoutMs} ms deadline`, {
    reason: "deadline",
    attempts,
    idempotencyKey,
  });
}

function failure(
  outcome: AttemptOutcome,
  limit: number,
  attempts: readonly Attempt[],
  idempotencyKey: string,
): LexqError {
  switch (outcome.kind) {
    case "timeout":
      return new LexqError(`LexQ did not answer within the ${Math.round(limit)} ms attempt timeout`, {
        reason: "timeout",
        attempts,
        idempotencyKey,
      });
    case "connection":
      // The error that ended the attempt is not kept as `cause`: when what came back is not
      // valid HTTP, that error holds the bytes, which a `LexqError` never carries.
      return new LexqError(`Could not reach LexQ: ${oneLine(outcome.failure)}`, {
        reason: "connection",
        attempts,
        idempotencyKey,
      });
    case "response":
      return new LexqError(outcome.message, {
        reason: "response",
        status: outcome.status,
        errorCode: outcome.errorCode,
        traceId: outcome.traceId,
        attempts,
        idempotencyKey,
      });
    case "decision":
      throw new Error("a decision is not a failure");
  }
}

/**
 * LexQ's decision with every field LexQ returned, or what is wrong with it. The trace entries
 * are passed on as LexQ wrote them: the client computes nothing from them, so it checks only
 * that each list holds objects.
 */
function toDecision(data: Readonly<Record<string, unknown>>): DecisionResult | string {
  const { traceId, executedAt, totalProcessingTimeMs } = data;
  if (typeof traceId !== "string" || traceId === "") {
    return "without a traceId";
  }
  if (typeof executedAt !== "string" || executedAt === "") {
    return "without executedAt";
  }
  const processingTime = totalProcessingTimeMs instanceof Decimal ? wholeNumber(totalProcessingTimeMs) : undefined;
  if (processingTime === undefined) {
    return "whose totalProcessingTimeMs is not a whole number";
  }
  const inputFacts = layer(data.inputFacts);
  if (!inputFacts) {
    return "whose inputFacts is not an object";
  }
  const inputContexts = layer(data.inputContexts);
  if (!inputContexts) {
    return "whose inputContexts is not an object";
  }
  const mutatedFacts = layer(data.mutatedFacts);
  if (!mutatedFacts) {
    return "whose mutatedFacts is not an object";
  }
  const generatedVariables = layer(data.generatedVariables);
  if (!generatedVariables) {
    return "whose generatedVariables is not an object";
  }
  const executionTraces = traces<ExecutionTrace>(data.executionTraces);
  if (!executionTraces) {
    return "whose executionTraces is not a list of objects";
  }
  const decisionTraces = traces<DecisionTrace>(data.decisionTraces);
  if (!decisionTraces) {
    return "whose decisionTraces is not a list of objects";
  }
  return {
    // Every field LexQ sent, so one it adds later reaches the caller before the types name
    // it. The client merges nothing, and `source` is the only field of its own. The fields
    // below come after it, so `source` and the checked values win over a field of the same
    // name in `data`. A layer or a list that LexQ left out is empty.
    ...data,
    source: "lexq",
    traceId,
    executedAt,
    totalProcessingTimeMs: processingTime,
    inputFacts,
    inputContexts,
    mutatedFacts,
    generatedVariables,
    executionTraces,
    decisionTraces,
  };
}

/** The number when it is whole and a signed 64-bit integer can hold it, such as 8 or 8.0, or undefined. */
function wholeNumber({ text }: Decimal): number | undefined {
  const [number = "", exponent = "0"] = text.toLowerCase().split("e");
  const [whole = "", fraction = ""] = number.replace("-", "").split(".");
  const digits = whole + fraction;
  let end = digits.length;
  while (end > 0 && digits[end - 1] === "0") {
    end -= 1;
  }
  // How many zeros follow the digits before `end` when the number is written in full.
  const zeros = Number(exponent) - fraction.length + digits.length - end;
  if (end === 0) {
    return 0;
  }
  if (zeros < 0 || zeros > 18) {
    return undefined;
  }
  const value = BigInt(digits.slice(0, end)) * 10n ** BigInt(zeros) * (text.startsWith("-") ? -1n : 1n);
  return BigInt.asIntN(64, value) === value ? Number(value) : undefined;
}

/** A fact layer or the contexts, or undefined when it is not an object. A missing one is empty. */
function layer(value: unknown): Facts | undefined {
  if (value === undefined || value === null) {
    return {};
  }
  return isRecord(value) ? (value as Facts) : undefined;
}

/** A trace list, or undefined when it is not a list of objects. A missing list is empty. */
function traces<T>(value: unknown): readonly T[] | undefined {
  if (value === undefined || value === null) {
    return [];
  }
  return Array.isArray(value) && value.every(isRecord) ? (value as readonly T[]) : undefined;
}

async function settle<T>(fallback: ExecuteOptions<T>["fallback"], error: LexqError): Promise<FallbackResult<T>> {
  // The deadline covers the attempts to reach LexQ, not the fallback.
  return { source: "fallback", value: await fallback(error), error };
}

/**
 * Why the client refuses to start here, or undefined. Each reason names a place where the
 * API key would reach the people who use the page or the app.
 */
function keyExposure(): string | undefined {
  const scope = globalThis as Record<string, unknown>;
  const runtime = scope.process as
    | { readonly getBuiltinModule?: unknown; readonly platform?: unknown; readonly versions?: { readonly electron?: unknown } }
    | null
    | undefined;
  // Code can define window and document on a server to render pages, and a worker that the
  // web-worker package starts in Node.js has importScripts. A page can have a process object too,
  // but none that gives out Node.js's own modules, except in some desktop apps, such as Electron's.
  const server = typeof runtime?.getBuiltinModule === "function" && typeof runtime.versions?.electron !== "string";
  if (!server && "window" in scope && "document" in scope) {
    return "in a web page, the API key would reach every visitor";
  }
  // Every worker that a web page starts has importScripts, module workers included. This check
  // does not look at the global object's class, because some server runtimes use the class names
  // that browsers use: that of a Deno worker's global object is DedicatedWorkerGlobalScope.
  if (!server && typeof scope.importScripts === "function") {
    return "in a worker that a web page starts, the API key would reach every visitor to the page";
  }
  // React Native sets navigator.product when the app starts. An app that runs Node.js itself on a
  // phone has the phone's platform.
  const product = (scope.navigator as { readonly product?: unknown } | null | undefined)?.product;
  if (product === "ReactNative" || runtime?.platform === "android" || runtime?.platform === "ios") {
    return "in a mobile app, the API key would reach every user of the app";
  }
  return undefined;
}

function endpoint(baseUrl: unknown): string {
  if (typeof baseUrl !== "string") {
    throw new TypeError("baseUrl must be a string");
  }
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new TypeError("baseUrl must be an absolute URL, such as https://api.lexq.io");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new TypeError("baseUrl must use https. Plain http is accepted only for localhost, 127.0.0.1, and [::1]");
  }
  if (url.username !== "" || url.password !== "") {
    throw new TypeError("baseUrl must not carry credentials. Pass the API key as apiKey");
  }
  if (url.search !== "" || url.hash !== "") {
    throw new TypeError("baseUrl must not have a query or a fragment");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}/api/v1/execution/groups/`;
}

function breaker(option: ClientOptions["breaker"]): CircuitBreaker | undefined {
  if (option === false) {
    return undefined;
  }
  if (option === undefined) {
    return new CircuitBreaker(BREAKER_THRESHOLD, BREAKER_COOLDOWN_MS);
  }
  if (typeof option !== "object" || option === null) {
    throw new TypeError("breaker must be false, or an object with threshold and cooldownMs");
  }
  const { threshold } = option;
  if (threshold !== undefined && (!Number.isSafeInteger(threshold) || threshold < 1)) {
    throw new TypeError("breaker.threshold must be a whole number of calls, 1 or more");
  }
  return new CircuitBreaker(
    threshold ?? BREAKER_THRESHOLD,
    milliseconds("breaker.cooldownMs", option.cooldownMs) ?? BREAKER_COOLDOWN_MS,
  );
}

function milliseconds(name: string, value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > MAX_TIMER_MS) {
    throw new TypeError(`${name} must be a number of milliseconds above 0 and at most ${MAX_TIMER_MS}`);
  }
  return value;
}

function isAbortSignal(value: unknown): boolean {
  const signal = value as Partial<AbortSignal> | null;
  return typeof signal === "object" && typeof signal?.aborted === "boolean" && typeof signal.addEventListener === "function";
}

function flag(name: string, value: unknown): boolean | undefined {
  if (value === undefined || typeof value === "boolean") {
    return value;
  }
  throw new TypeError(`${name} must be true or false`);
}

function isPlainObject(value: unknown): value is object {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
