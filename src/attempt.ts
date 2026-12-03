import { MAX_ERROR_CODE_LENGTH, MAX_MESSAGE_LENGTH, MAX_RESPONSE_BYTES, MAX_TRACE_ID_LENGTH } from "./contract.ts";
import { Decimal } from "./decimal.ts";
import { decodeBody, responseLimitProblem } from "./json.ts";
import { cut, spaced } from "./text.ts";

// LexQ's codes look like P-015 or ACT-033. A value that is not a short token, such as
// text with a line break, is not kept as a code.
const ERROR_CODE = new RegExp(`^[A-Za-z0-9_-]{1,${MAX_ERROR_CODE_LENGTH}}$`);

// LexQ's trace IDs are UUIDs. A value that is not a short token is not kept either.
const TRACE_ID = new RegExp(`^[A-Za-z0-9_-]{1,${MAX_TRACE_ID_LENGTH}}$`);

/** What one attempt came back with. */
export type AttemptOutcome =
  | {
      readonly kind: "decision";
      readonly status: number;
      readonly data: Readonly<Record<string, unknown>>;
      /** The answer's errorCode and message, for the error when `data` is not a decision. */
      readonly errorCode: string | undefined;
      readonly said: string;
    }
  | { readonly kind: "timeout" }
  | { readonly kind: "connection"; readonly cause: unknown }
  | {
      readonly kind: "response";
      readonly status: number;
      readonly errorCode: string | undefined;
      readonly message: string;
      readonly retryAfter: string | null;
      /** The trace ID of the failed execution the answer reports, when it carries one. */
      readonly traceId: string | undefined;
    };

export interface PreparedRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  /** Serialized once per call, so every attempt sends the same bytes. */
  readonly body: Uint8Array;
}

/** Sends the request once and reads the whole answer within `timeoutMs`. */
export async function sendAttempt(request: PreparedRequest, timeoutMs: number): Promise<AttemptOutcome> {
  const controller = new AbortController();
  const timedOut = new Error("attempt timed out");
  const timer = setTimeout(() => controller.abort(timedOut), timeoutMs);
  let status: number;
  let retryAfter: string | null;
  let text: string | undefined;
  try {
    const response = await fetch(request.url, {
      method: "POST",
      headers: request.headers,
      body: request.body,
      // A followed redirect would carry x-api-key to the new address.
      redirect: "manual",
      signal: controller.signal,
    });
    status = response.status;
    retryAfter = response.headers.get("retry-after");
    // Read for every status: LexQ reports failures in the body, 5xx included.
    text = await readBody(response);
  } catch (error) {
    if (controller.signal.aborted && controller.signal.reason === timedOut) {
      return { kind: "timeout" };
    }
    return { kind: "connection", cause: error };
  } finally {
    clearTimeout(timer);
  }
  return classify(status, text, retryAfter);
}

/**
 * The body as text, or undefined when it is larger than MAX_RESPONSE_BYTES. A larger body
 * makes the attempt a failure that keeps its status, even when it carries a decision. The limit
 * bounds what the client reads, not what the values take once built, so classify also checks
 * the nesting and the length of each number before it parses the text.
 */
async function readBody(response: Response): Promise<string | undefined> {
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    return undefined;
  }
  if (response.body === null) {
    return "";
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) {
      return text + decoder.decode();
    }
    size += chunk.value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      return undefined;
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
}

function classify(status: number, text: string | undefined, retryAfter: string | null): AttemptOutcome {
  const failure = (errorCode: string | undefined, message: string, traceId?: string): AttemptOutcome => ({
    kind: "response",
    status,
    errorCode,
    message,
    retryAfter,
    traceId,
  });
  // A redirect's message says that the client does not follow it, whatever its body holds.
  const redirect = status >= 300 && status < 400;
  /** A failure whose body gave nothing to keep. */
  const unread = (problem: string): AttemptOutcome => failure(undefined, answered(status, undefined, redirect ? REDIRECT : ` ${problem}`, ""));
  if (text === undefined) {
    return unread(`with a body larger than ${MAX_RESPONSE_BYTES} bytes`);
  }
  const problem = responseLimitProblem(text);
  if (problem !== undefined) {
    return unread(problem);
  }
  let body: unknown;
  try {
    body = decodeBody(text);
  } catch (error) {
    if (error instanceof RangeError) {
      // JSON.parse uses stack space for each level when it calls a reviver, so a body within the
      // limit can still exhaust a small stack, such as that of a Worker started with a small
      // resourceLimits.stackSizeMb.
      return unread("with a body that nests deeper than JSON.parse can read in this thread");
    }
    // A load balancer's error page or a wrong host's 404 is HTML.
    return unread("with a body that is not JSON");
  }
  if (!isRecord(body)) {
    return unread("with JSON that is not an object");
  }
  const errorCode = typeof body.errorCode === "string" && ERROR_CODE.test(body.errorCode) ? body.errorCode : undefined;
  // An answer that reports a failed execution LexQ recorded carries its trace ID in data.
  const traceId = body.result === "ERROR" ? traceIdOf(body.data) : undefined;
  // LexQ's own message, kept whatever the result and whether or not the answer has a code.
  const said = typeof body.message === "string" ? clean(body.message) : "";
  if (redirect) {
    return failure(errorCode, answered(status, errorCode, REDIRECT, said), traceId);
  }
  const succeeded = status >= 200 && status < 300;
  if (body.result === "SUCCESS") {
    if (!succeeded) {
      return failure(errorCode, answered(status, errorCode, " with result SUCCESS, which only a 2xx status can carry", said));
    }
    if (!isRecord(body.data)) {
      return failure(errorCode, answered(status, errorCode, " with result SUCCESS but no data", said));
    }
    return { kind: "decision", status, data: body.data, errorCode, said };
  }
  return failure(errorCode, answered(status, errorCode, succeeded ? " without result SUCCESS" : "", said), traceId);
}

const REDIRECT = ", a redirect, which the client does not follow";

/**
 * An error message: "LexQ answered" and the status, then the errorCode, what is wrong, and LexQ's
 * own message, each when there is one.
 */
export function answered(status: number, errorCode: string | undefined, problem: string, said: string): string {
  const code = errorCode === undefined ? "" : ` ${errorCode}`;
  return `LexQ answered ${status}${code}${problem}${said === "" ? "" : `: ${said}`}`;
}

/** `data.traceId` when it is a short token, or undefined. */
function traceIdOf(data: unknown): string | undefined {
  if (!isRecord(data)) {
    return undefined;
  }
  const { traceId } = data;
  return typeof traceId === "string" && TRACE_ID.test(traceId) ? traceId : undefined;
}

function clean(message: string): string {
  return cut(spaced(message), MAX_MESSAGE_LENGTH);
}

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Decimal);
}
