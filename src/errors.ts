/**
 * Why a call ended with the fallback.
 *
 * - `breaker_open`: the circuit breaker is open, so nothing was sent.
 * - `invalid_input`: the client would not send the request, so nothing was sent. JSON
 *   cannot carry a value in `facts` or `contexts` as written, or the value nests too deep,
 *   or the idempotency key is empty or cannot go in a header. `cause` holds the `TypeError`
 *   that says which.
 * - `deadline`: the call's deadline ran out before LexQ's whole answer arrived.
 * - `timeout`: the last attempt did not get LexQ's whole answer within its own timeout,
 *   which ended before the call's deadline, and no retry followed.
 * - `connection`: the last attempt failed before LexQ's whole answer arrived, other than by
 *   running out of time or by getting a body larger than the client will read. For example,
 *   it could not connect, the connection broke, or what came back was not an HTTP response
 *   the client can read, such as a `101` it did not ask for.
 * - `response`: an answer came back that is not a decision. `status` holds the HTTP
 *   status, `errorCode` holds LexQ's code when the body carried one, and `traceId` holds the
 *   trace ID of the failed execution when LexQ recorded one.
 */
export type LexqErrorReason = "breaker_open" | "invalid_input" | "deadline" | "timeout" | "connection" | "response";

/** One attempt that did not return a decision. */
export interface Attempt {
  /**
   * Whether the attempt ran out of time (`timeout`), got an answer that is not a decision or
   * whose body is past the client's limits on size, nesting, or number length (`response`),
   * or failed in another way before the whole answer arrived (`connection`).
   */
  readonly outcome: "timeout" | "connection" | "response";
  /** The HTTP status, when an answer came back. */
  readonly status: number | undefined;
  /** LexQ's `errorCode`, when the answer carried one. */
  readonly errorCode: string | undefined;
  /** How long the attempt took, in milliseconds. */
  readonly durationMs: number;
}

/**
 * What the fallback receives when a call could not get LexQ's decision.
 *
 * It never carries the API key, a value from the facts or contexts, or a raw response
 * body. Keep `idempotencyKey` to repeat the call: if LexQ finished the decision and it
 * succeeded, a repeat with that key within 24 hours returns it instead of running it
 * again, unless a fault on LexQ's side keeps LexQ from finding it. What a repeat gets
 * otherwise: https://docs.lexq.io/api/execution#retrying-a-failed-call
 */
export class LexqError extends Error {
  override readonly name = "LexqError";
  readonly reason: LexqErrorReason;
  /** The HTTP status of the answer that ended the call, when `reason` is `response`. */
  readonly status: number | undefined;
  /** LexQ's `errorCode`, for example `P-015` or `I-001`, when the answer carried one. Branch on this, not on the message. */
  readonly errorCode: string | undefined;
  /**
   * The trace ID LexQ gave the failed execution, when the answer that ended the call reports
   * one LexQ recorded in its execution history, such as a `P-015` for a missing fact. Store it
   * as you would a decision's `traceId`. An ID that is not 1 to 64 ASCII letters, digits,
   * hyphens, or underscores is not kept.
   */
  readonly traceId: string | undefined;
  /** Every attempt, in order. Empty when the call made no attempt. */
  readonly attempts: readonly Attempt[];
  /**
   * The `Idempotency-Key` the call used, whether you passed it or the client generated it.
   * `undefined` when the key itself is why the request was not sent: a key that cannot go in
   * a header could also break a log line.
   */
  readonly idempotencyKey: string | undefined;

  constructor(
    message: string,
    fields: {
      readonly reason: LexqErrorReason;
      readonly status?: number | undefined;
      readonly errorCode?: string | undefined;
      readonly traceId?: string | undefined;
      readonly attempts: readonly Attempt[];
      readonly idempotencyKey: string | undefined;
      readonly cause?: unknown;
    },
  ) {
    super(message, fields.cause === undefined ? undefined : { cause: fields.cause });
    this.reason = fields.reason;
    this.status = fields.status;
    this.errorCode = fields.errorCode;
    this.traceId = fields.traceId;
    this.attempts = Object.freeze([...fields.attempts]);
    this.idempotencyKey = fields.idempotencyKey;
  }
}
