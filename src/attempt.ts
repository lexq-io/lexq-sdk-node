import { isUtf8 } from "node:buffer";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { UNUSED_LIMIT_MS, type Connection, type Connections } from "./connections.ts";
import { MAX_ERROR_CODE_LENGTH, MAX_MESSAGE_LENGTH, MAX_RESPONSE_BYTES, MAX_TRACE_ID_LENGTH } from "./contract.ts";
import { Decimal } from "./decimal.ts";
import { nameOf } from "./failure.ts";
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
  /** `opened` says that the attempt had an open connection. */
  | { readonly kind: "timeout"; readonly opened: boolean }
  | { readonly kind: "connection"; readonly opened: boolean; readonly failure: string }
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
  readonly connections: Connections;
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  /** Serialized once per call, so every attempt sends the same bytes. */
  readonly body: Uint8Array;
}

/** How an attempt ended. An answer's `body` is undefined when it is larger than the client reads. */
type Ending =
  | { readonly kind: "answer"; readonly status: number; readonly retryAfter: string | null; readonly body: Buffer | undefined }
  | { readonly kind: "timeout"; readonly opened: boolean }
  | { readonly kind: "connection"; readonly opened: boolean; readonly failure: string }
  | { readonly kind: "canceled" };

/**
 * Sends the request once and reads the whole answer within `timeoutMs`. A `fresh` attempt uses no
 * connection that was open before. Throws the signal's reason when the caller cancels.
 */
export async function sendAttempt(
  request: PreparedRequest,
  timeoutMs: number,
  fresh: boolean,
  signal: AbortSignal | undefined,
): Promise<AttemptOutcome> {
  const ending = await exchange(request, timeoutMs, fresh, signal);
  switch (ending.kind) {
    case "answer":
      return classify(ending.status, ending.body, ending.retryAfter);
    case "canceled":
      throw signal?.reason;
    default:
      return ending;
  }
}

function exchange(request: PreparedRequest, timeoutMs: number, fresh: boolean, signal: AbortSignal | undefined): Promise<Ending> {
  const { connections, url, body } = request;
  return new Promise((resolve) => {
    const began = performance.now();
    let connection: Connection | undefined;
    let ended = false;

    const outgoing = (url.protocol === "https:" ? https : http).request(url, {
      method: "POST",
      // Node.js closes a connection made by createConnection after one answer unless the request
      // asks to keep it. The Host header that Node.js makes then names port 80, even for https.
      headers: { ...request.headers, connection: "keep-alive", "content-length": body.length, host: url.host },
      createConnection: (_options, created) => {
        connections.connect(timeoutMs, fresh).then(
          (open) => {
            if (ended) {
              // One that opened too late for this attempt can serve a later one.
              if (open.kept) {
                open.close();
              } else {
                connections.keep(open);
              }
              return;
            }
            connection = open;
            created(null, open.socket);
          },
          (error: Error) => fail(nameOf(error)),
        );
        return undefined;
      },
    });

    /** Ends the attempt. The connection stays open for a later one for `keepMs`, or closes when that is 0. */
    const end = (ending: Ending, keepMs = 0): void => {
      if (ended) {
        return;
      }
      ended = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      if (connection !== undefined && keepMs > 0) {
        connections.keep(connection, keepMs);
      } else {
        connection?.close();
        outgoing.destroy();
        if (connection?.kept && (ending.kind === "timeout" || ending.kind === "connection")) {
          connections.lost(began);
        }
      }
      resolve(ending);
    };
    const fail = (failure: string): void => end({ kind: "connection", opened: connection !== undefined, failure });
    const cancel = (): void => end({ kind: "canceled" });
    const timer = setTimeout(() => end({ kind: "timeout", opened: connection !== undefined }), timeoutMs);
    signal?.addEventListener("abort", cancel);

    outgoing.on("response", (response) => {
      if (response.statusCode === 101) {
        fail(SWITCHED);
        return;
      }
      const status = response.statusCode ?? 0;
      const retryAfter = response.headers["retry-after"] ?? null;
      const tooLarge = (): void => end({ kind: "answer", status, retryAfter, body: undefined });
      if (Number(response.headers["content-length"]) > MAX_RESPONSE_BYTES) {
        tooLarge();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          tooLarge();
        } else {
          chunks.push(chunk);
        }
      });
      response.on("end", () => {
        const whole = Buffer.concat(chunks);
        const answer: Ending = { kind: "answer", status, retryAfter, body: whole };
        const keepMs = outgoing.writableFinished && connection !== undefined ? keepFor(connection, response, whole) : 0;
        if (keepMs > 0) {
          // By then, Node.js has let go of the socket.
          outgoing.on("close", () => end(answer, keepMs));
        } else {
          end(answer);
        }
      });
      response.on("error", (error) => fail(nameOf(error)));
    });
    // The client asks for no other protocol.
    outgoing.on("upgrade", () => fail(SWITCHED));
    outgoing.on("error", (error) => fail(nameOf(error)));
    outgoing.end(body);
  });
}

const SWITCHED = "101 Switching Protocols";

/**
 * How long a connection can stay unused after an answer, or 0 when it cannot carry another request.
 * When a Keep-Alive header says after how long LexQ closes it, that is at most half that time: a
 * request that goes out just as LexQ closes the connection is lost.
 */
function keepFor(connection: Connection, { headers }: IncomingMessage, body: Buffer): number {
  const end = headers["transfer-encoding"] !== undefined ? CHUNKS_END : body.length > 0 ? body : HEADERS_END;
  if (connection.socket.readyState !== "open" || !connection.endsWith(end)) {
    return 0;
  }
  const timeouts = String(headers["keep-alive"] ?? "").matchAll(/(?:^|[\s,;])timeout\s*=\s*"?([0-9]+)/gi);
  return Math.min(UNUSED_LIMIT_MS, ...Array.from(timeouts, ([, seconds]) => Number(seconds) * 500));
}

/** The last bytes of an answer that has no body, and of one that is sent in chunks. */
const HEADERS_END = Buffer.from("\r\n\r\n");
const CHUNKS_END = Buffer.from("0\r\n\r\n");

function classify(status: number, answer: Buffer | undefined, retryAfter: string | null): AttemptOutcome {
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
  if (answer === undefined) {
    return unread(`with a body larger than ${MAX_RESPONSE_BYTES} bytes`);
  }
  // JSON is UTF-8. A body in any other encoding is no more JSON than an empty one.
  const text = isUtf8(answer) ? answer.toString("utf8") : "";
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
