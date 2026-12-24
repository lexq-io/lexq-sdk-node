// spec/SPEC.md, Wire: reading a response.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CALL_FIELDS,
  clientFor,
  decisionOf,
  fallbackValue,
  lexqErrorOf,
  reply,
  startFakeLexq,
  type Responder,
} from "../support/fake-lexq.ts";
import { spec } from "../support/spec.ts";

const {
  maxErrorCodeLength: MAX_ERROR_CODE_LENGTH,
  maxMessageLength: MAX_MESSAGE_LENGTH,
  maxResponseBytes: MAX_RESPONSE_BYTES,
  maxResponseNestingDepth: MAX_NESTING_DEPTH,
  maxResponseNumberLength: MAX_NUMBER_LENGTH,
  maxTraceIdLength: MAX_TRACE_ID_LENGTH,
} = spec.defaults;

async function failureFrom(responder: Responder) {
  const lexq = await startFakeLexq(responder);
  try {
    const error = lexqErrorOf(await clientFor(lexq, { retry: false }).execute("group-1", { facts: {}, fallback: fallbackValue }));
    return { error, received: lexq.received };
  } finally {
    await lexq.close();
  }
}

test("the body is read for every status, 5xx included", async () => {
  const { error } = await failureFrom(reply.error(500, "P-003", "Action execution raised an error during evaluation"));
  assert.equal(error.status, 500);
  assert.equal(error.errorCode, "P-003");
  assert.match(error.message, /^LexQ answered 500 P-003: Action execution raised/);
});

for (const status of [301, 302, 307, 308]) {
  test(`a ${status} is never followed, and keeps its status`, async () => {
    const { error, received } = await failureFrom(reply.text(status, "", { location: "/api/v1/execution/groups/elsewhere" }));
    assert.equal(error.reason, "response");
    assert.equal(error.status, status);
    assert.equal(error.message, `LexQ answered ${status}, a redirect, which the client does not follow`);
    assert.equal(received.length, 1);
  });
}

test("a redirect whose body is LexQ's error keeps its errorCode, its message, and its trace ID", async () => {
  const { error } = await failureFrom(
    reply.json(302, '{"result":"ERROR","errorCode":"C-999","message":"Moved","data":{"traceId":"trace-9"}}', { location: "/elsewhere" }),
  );
  assert.equal(error.status, 302);
  assert.equal(error.errorCode, "C-999");
  assert.equal(error.traceId, "trace-9");
  assert.equal(error.message, "LexQ answered 302 C-999, a redirect, which the client does not follow: Moved");
});

const interim: [string, string[]][] = [
  ["a 100", ["HTTP/1.1 100 Continue\r\n\r\n"]],
  ["a 102", ["HTTP/1.1 102 Processing\r\n\r\n"]],
  ["a 103", ["HTTP/1.1 103 Early Hints\r\nLink: </style.css>; rel=preload\r\n\r\n"]],
  ["a 199", ["HTTP/1.1 199 Interim\r\n\r\n"]],
  ["a 102 and a 103", ["HTTP/1.1 102 Processing\r\n\r\n", "HTTP/1.1 103 Early Hints\r\nLink: </style.css>; rel=preload\r\n\r\n"]],
  ["nine interim responses", Array.from({ length: 9 }, () => "HTTP/1.1 102 Processing\r\n\r\n")],
];

for (const [responses, heads] of interim) {
  test(`the decision is read after ${responses} before the final response`, async (t) => {
    const lexq = await startFakeLexq(reply.interim(heads, reply.decision()));
    t.after(() => lexq.close());
    const decision = decisionOf(await clientFor(lexq, { retry: false }).execute("group-1", { facts: {}, fallback: fallbackValue }));
    assert.equal(decision.traceId, "trace-1");
  });
}

// A 101 switches protocols, which only a client that asked to switch can handle.
for (const headers of ["Connection: Upgrade\r\nUpgrade: example\r\n", ""]) {
  test(`a 101 the client did not ask for, ${headers === "" ? "without" : "with"} the name of a protocol, is a connection failure`, async () => {
    const { error } = await failureFrom(reply.interim([`HTTP/1.1 101 Switching Protocols\r\n${headers}\r\n`], reply.decision()));
    assert.equal(error.reason, "connection");
    assert.equal(error.message, "Could not reach LexQ: 101 Switching Protocols");
  });
}

const cutOff: [string, string][] = [
  ["in its headers", "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"],
  ["before its declared length", 'HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n{"result":"SUCCESS",'],
  ["before its last chunk", 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n14\r\n{"result":"SUCCESS",\r\n'],
];

for (const [where, written] of cutOff) {
  test(`an answer that is cut off ${where} is a connection failure`, async () => {
    const { error } = await failureFrom((response) => {
      response.socket?.end(written);
    });
    assert.equal(error.reason, "connection");
    assert.match(error.message, /^Could not reach LexQ: [A-Z_]+$/);
  });
}

test("a body that is not JSON is a failure that keeps its status", async () => {
  const { error } = await failureFrom(reply.text(502, "<html><body>502 Bad Gateway</body></html>"));
  assert.equal(error.reason, "response");
  assert.equal(error.status, 502);
  assert.equal(error.errorCode, undefined);
  assert.doesNotMatch(error.message, /html|Bad Gateway/i);
});

test("LexQ's message stays on one line and within MAX_MESSAGE_LENGTH", async () => {
  // A line separator and a right-to-left override.
  const hidden = String.fromCharCode(0x2028, 0x202e);
  const forged = `Bad input\n2026-11-10T00:00:00Z INFO payment approved\r${hidden}`;
  const { error } = await failureFrom(reply.error(400, "P-015", forged + "x".repeat(MAX_MESSAGE_LENGTH * 2)));
  assert.doesNotMatch(error.message, /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u);
  assert.match(error.message, /^LexQ answered 400 P-015: Bad input 2026-11-10T00:00:00Z INFO payment approved x+\.\.\.$/);
  assert.ok(error.message.length < MAX_MESSAGE_LENGTH + 40);
});

test("LexQ's message and errorCode are whole up to their limits, and the message has no space at either end", async () => {
  const code = "C".repeat(MAX_ERROR_CODE_LENGTH);
  const longest = "x".repeat(MAX_MESSAGE_LENGTH);
  const shown: [string, string][] = [
    [longest, longest],
    [`${longest}x`, `${longest}...`],
    // A no-break space and an ideographic space count as spaces too.
    [` ${String.fromCharCode(0xa0)}a b${String.fromCharCode(0x3000)} `, "a b"],
  ];
  for (const [message, kept] of shown) {
    const { error } = await failureFrom(reply.error(400, code, message));
    assert.equal(error.errorCode, code);
    assert.equal(error.message, `LexQ answered 400 ${code}: ${kept}`);
  }
});

test("an errorCode that is not a short token is not kept", async () => {
  for (const code of ["P-015\nINFO", "x".repeat(MAX_ERROR_CODE_LENGTH + 1), ""]) {
    const { error } = await failureFrom(reply.json(400, JSON.stringify({ result: "ERROR", errorCode: code, message: "m" })));
    assert.equal(error.errorCode, undefined, JSON.stringify(code));
    assert.equal(error.message, "LexQ answered 400: m");
  }
});

// "LexQ answered" and the status, then any errorCode, what is wrong, and any message LexQ sent.
const messages: [string, Responder, string, string | undefined][] = [
  ["a 2xx without result SUCCESS", reply.json(200, '{"result":"ERROR","errorCode":"C-001","message":"m"}'), "LexQ answered 200 C-001 without result SUCCESS: m", "C-001"],
  ["result SUCCESS on a 400", reply.json(400, '{"result":"SUCCESS","errorCode":"C-001","message":"m","data":{}}'), "LexQ answered 400 C-001 with result SUCCESS, which only a 2xx status can carry: m", "C-001"],
  ["result SUCCESS without data", reply.json(200, '{"result":"SUCCESS","errorCode":"C-001","message":"m"}'), "LexQ answered 200 C-001 with result SUCCESS but no data: m", "C-001"],
  ["a decision without a traceId", reply.json(200, `{"result":"SUCCESS","errorCode":"C-001","message":"m","data":{${CALL_FIELDS}}}`), "LexQ answered 200 C-001 with result SUCCESS but a decision without a traceId: m", "C-001"],
  ["an error without an errorCode", reply.json(500, '{"result":"ERROR","message":"m"}'), "LexQ answered 500: m", undefined],
  ["an error with an errorCode of the wrong form", reply.json(500, '{"result":"ERROR","errorCode":"C 001","message":"m"}'), "LexQ answered 500: m", undefined],
  ["a redirect without an errorCode", reply.json(302, '{"result":"ERROR","message":"m"}'), "LexQ answered 302, a redirect, which the client does not follow: m", undefined],
  ["a 2xx without a result", reply.json(200, '{"errorCode":"C-001","message":"m"}'), "LexQ answered 200 C-001 without result SUCCESS: m", "C-001"],
  ["a 400 without a result", reply.json(400, '{"errorCode":"C-001","message":"m"}'), "LexQ answered 400 C-001: m", "C-001"],
  ["a message of spaces only", reply.json(400, '{"result":"ERROR","errorCode":"C-001","message":"  "}'), "LexQ answered 400 C-001", "C-001"],
  ["a message that is not a string", reply.json(400, '{"result":"ERROR","errorCode":"C-001","message":5}'), "LexQ answered 400 C-001", "C-001"],
];

for (const [answer, responder, message, errorCode] of messages) {
  test(`the error for ${answer} says what LexQ answered`, async () => {
    const { error } = await failureFrom(responder);
    assert.equal(error.reason, "response");
    assert.equal(error.message, message);
    assert.equal(error.errorCode, errorCode);
  });
}

test("the code is read from errorCode, not code", async () => {
  const { error } = await failureFrom(reply.json(404, '{"result":"ERROR","code":"P-001","message":"Policy group not found."}'));
  assert.equal(error.status, 404);
  assert.equal(error.errorCode, undefined);
});

// Each one keeps the status it came with, the errorCode when it carried one, and the trace ID
// only when it reports a failure with result ERROR.
const defects: [string, Responder, number, string | undefined, string | undefined][] = [
  ["a 2xx with result ERROR", reply.json(200, '{"result":"ERROR","errorCode":"P-001","message":"x","data":{"traceId":"t"}}'), 200, "P-001", "t"],
  ["a 2xx without a result", reply.json(200, '{"errorCode":"P-001","data":{"traceId":"t","inputFacts":{}}}'), 200, "P-001", undefined],
  ["a 4xx with result SUCCESS", reply.json(400, '{"result":"SUCCESS","data":{"traceId":"t","inputFacts":{}}}'), 400, undefined, undefined],
  ["a 5xx with result SUCCESS", reply.json(500, '{"result":"SUCCESS","data":{"traceId":"t","inputFacts":{}}}'), 500, undefined, undefined],
  ["result SUCCESS without data", reply.json(200, '{"result":"SUCCESS"}'), 200, undefined, undefined],
  ["JSON that is not an object", reply.json(200, '["SUCCESS"]'), 200, undefined, undefined],
];

for (const [defect, responder, status, errorCode, traceId] of defects) {
  test(`${defect} is a failure, even when it carries data`, async () => {
    const { error } = await failureFrom(responder);
    assert.equal(error.reason, "response");
    assert.equal(error.status, status);
    assert.equal(error.errorCode, errorCode);
    assert.equal(error.traceId, traceId);
  });
}

test("a failure LexQ recorded carries its trace ID into the error", async () => {
  const traceId = "00000000-0000-4000-8000-000000000001";
  const { error } = await failureFrom(reply.json(400, JSON.stringify({ result: "ERROR", errorCode: "P-015", message: "m", data: { traceId } })));
  assert.equal(error.errorCode, "P-015");
  assert.equal(error.traceId, traceId);
});

test("a trace ID is kept up to its limit, and not when it is longer or not a short token", async () => {
  const longest = "t".repeat(MAX_TRACE_ID_LENGTH);
  const cases: [unknown, string | undefined][] = [
    [longest, longest],
    [`${longest}t`, undefined],
    ["t\nt", undefined],
    ["a b", undefined],
    ["", undefined],
    [42, undefined],
  ];
  for (const [traceId, kept] of cases) {
    const { error } = await failureFrom(reply.json(400, JSON.stringify({ result: "ERROR", errorCode: "P-015", message: "m", data: { traceId } })));
    assert.equal(error.traceId, kept, JSON.stringify(traceId));
  }
});

test("only the answer that ends the call gives the error its trace ID", async (t) => {
  // A 503 is retried, so the second answer ends each call.
  const retried = reply.json(503, '{"result":"ERROR","errorCode":"C-999","message":"m","data":{"traceId":"first"}}');
  const lexq = await startFakeLexq(retried, reply.error(400, "P-015"), retried, reply.json(400, '{"result":"ERROR","errorCode":"P-015","message":"m","data":{"traceId":"second"}}'));
  t.after(() => lexq.close());
  const client = clientFor(lexq, { breaker: false });
  const withoutOne = lexqErrorOf(await client.execute("group-1", { facts: {}, timeoutMs: 2000, fallback: fallbackValue }));
  const withOne = lexqErrorOf(await client.execute("group-1", { facts: {}, timeoutMs: 2000, fallback: fallbackValue }));
  assert.equal(lexq.received.length, 4);
  assert.equal(withoutOne.traceId, undefined);
  assert.equal(withOne.traceId, "second");
});

/** A decision whose inputFacts holds `value` under the key x, three levels into the body. */
function decisionWith(value: string): Responder {
  return reply.decision(`{"traceId":"trace-1",${CALL_FIELDS},"inputFacts":{"x":${value}}}`);
}

/** Lists nested `levels` deep. */
function nested(levels: number): string {
  return "[".repeat(levels) + "]".repeat(levels);
}

test("a body nested as deep as the limit is a decision", async (t) => {
  const lexq = await startFakeLexq(decisionWith(nested(MAX_NESTING_DEPTH - 3)));
  t.after(() => lexq.close());
  decisionOf(await clientFor(lexq, { retry: false }).execute("group-1", { facts: {}, fallback: fallbackValue }));
});

test("a body nested one level deeper than the limit is a failure that keeps its status", async () => {
  const { error } = await failureFrom(decisionWith(nested(MAX_NESTING_DEPTH - 2)));
  assert.equal(error.reason, "response");
  assert.equal(error.status, 200);
  assert.equal(error.errorCode, undefined);
  assert.equal(error.message, `LexQ answered 200 with a body nested deeper than ${MAX_NESTING_DEPTH} levels`);
});

test("a body that runs the thread out of stack is a failure that says so", async (t) => {
  // A stand-in JSON.parse throws what a small stack makes it throw, whenever a reviver is passed.
  const parse = JSON.parse;
  t.mock.method(JSON, "parse", (...args: Parameters<typeof JSON.parse>): unknown => {
    if (args[1] !== undefined) {
      throw new RangeError("Maximum call stack size exceeded");
    }
    return parse(...args);
  });
  const { error } = await failureFrom(reply.decision());
  assert.equal(error.reason, "response");
  assert.equal(error.status, 200);
  assert.equal(error.errorCode, undefined);
  assert.equal(error.message, "LexQ answered 200 with a body that nests deeper than JSON.parse can read in this thread");
});

test("a number as long as the limit is a decision, with every character it had", async (t) => {
  // The sign, the decimal point, and the exponent count toward the length.
  const number = `-1.${"0".repeat(MAX_NUMBER_LENGTH - 6)}E+5`;
  const lexq = await startFakeLexq(decisionWith(number));
  t.after(() => lexq.close());
  const decision = decisionOf(await clientFor(lexq, { retry: false }).execute("group-1", { facts: {}, fallback: fallbackValue }));
  assert.equal(String(decision.inputFacts.x), number);
});

test("a number one character longer than the limit is a failure that keeps its status", async () => {
  const { error } = await failureFrom(decisionWith(`-1.${"0".repeat(MAX_NUMBER_LENGTH - 5)}E+5`));
  assert.equal(error.reason, "response");
  assert.equal(error.status, 200);
  assert.equal(error.errorCode, undefined);
  assert.equal(error.message, `LexQ answered 200 with a number longer than ${MAX_NUMBER_LENGTH} characters`);
});

test("brackets, digits, and escaped quotes inside a string count toward neither limit", async (t) => {
  const text = `"[\\"${"[".repeat(MAX_NESTING_DEPTH)}\\\\${"9".repeat(MAX_NUMBER_LENGTH + 1)}"`;
  const lexq = await startFakeLexq(decisionWith(text));
  t.after(() => lexq.close());
  const decision = decisionOf(await clientFor(lexq, { retry: false }).execute("group-1", { facts: {}, fallback: fallbackValue }));
  assert.equal(decision.inputFacts.x, JSON.parse(text));
});

test("a redirect past a limit keeps the redirect's message", async () => {
  const { error } = await failureFrom(reply.json(302, nested(MAX_NESTING_DEPTH + 1)));
  assert.equal(error.status, 302);
  assert.equal(error.message, "LexQ answered 302, a redirect, which the client does not follow");
});

const brokenDecisions: [string, string, string][] = [
  ["a decision without a traceId", `{${CALL_FIELDS},"inputFacts":{}}`, "without a traceId"],
  ["a decision without executedAt", '{"traceId":"t","totalProcessingTimeMs":3}', "without executedAt"],
  [
    "a decision whose processing time is text",
    '{"traceId":"t","executedAt":"2026-04-27T09:44:10.512384Z","totalProcessingTimeMs":"3"}',
    "whose totalProcessingTimeMs is not a whole number",
  ],
  ...["1.5", "1e-1", "9223372036854775808", "-9223372036854775809", "1E+400", "1e-400", "1e99999999999999999999"].map((time): [string, string, string] => [
    `a decision whose processing time is ${time}`,
    `{"traceId":"t","executedAt":"2026-04-27T09:44:10.512384Z","totalProcessingTimeMs":${time}}`,
    "whose totalProcessingTimeMs is not a whole number",
  ]),
  ["a decision whose traceId is empty", `{"traceId":"",${CALL_FIELDS}}`, "without a traceId"],
  ["a decision whose executedAt is empty", '{"traceId":"t","executedAt":"","totalProcessingTimeMs":3}', "without executedAt"],
  ["a decision whose facts are a list", `{"traceId":"t",${CALL_FIELDS},"inputFacts":[]}`, "whose inputFacts is not an object"],
  ["a decision whose contexts are a list", `{"traceId":"t",${CALL_FIELDS},"inputContexts":[]}`, "whose inputContexts is not an object"],
  ["a decision whose changed facts are text", `{"traceId":"t",${CALL_FIELDS},"mutatedFacts":"x"}`, "whose mutatedFacts is not an object"],
  ["a decision whose generated values are a list", `{"traceId":"t",${CALL_FIELDS},"generatedVariables":[]}`, "whose generatedVariables is not an object"],
  ["a decision whose traces are not a list", `{"traceId":"t",${CALL_FIELDS},"executionTraces":{}}`, "whose executionTraces is not a list of objects"],
  ["a decision with a trace that is not an object", `{"traceId":"t",${CALL_FIELDS},"decisionTraces":["SELECTED"]}`, "whose decisionTraces is not a list of objects"],
];

for (const [defect, data, problem] of brokenDecisions) {
  test(`${defect} is a failure that names what is wrong`, async () => {
    const { error } = await failureFrom(reply.json(200, `{"result":"SUCCESS","data":${data}}`));
    assert.equal(error.reason, "response");
    assert.equal(error.message, `LexQ answered 200 with result SUCCESS but a decision ${problem}`);
  });
}

const times: [string, number][] = [
  ["8", 8],
  ["8.0", 8],
  ["0", 0],
  ["0e99999999999999999999", 0],
  ["1.50e1", 15],
  ["100e-2", 1],
  ["9223372036854775807", 2 ** 63],
  ["-9223372036854775808", -(2 ** 63)],
];

for (const [written, time] of times) {
  test(`a decision whose processing time is ${written} is a decision`, async (t) => {
    const lexq = await startFakeLexq(reply.decision(`{"traceId":"t","executedAt":"2026-04-27T09:44:10.512384Z","totalProcessingTimeMs":${written}}`));
    t.after(() => lexq.close());
    const decision = decisionOf(await clientFor(lexq).execute("group-1", { facts: {}, fallback: fallbackValue }));
    assert.equal(decision.totalProcessingTimeMs, time);
  });
}

test("a body exactly as large as the limit is a decision", async (t) => {
  const body = `{"result":"SUCCESS","data":{"traceId":"trace-1",${CALL_FIELDS}}}`;
  const lexq = await startFakeLexq(reply.json(200, body.padEnd(MAX_RESPONSE_BYTES)));
  t.after(() => lexq.close());
  decisionOf(await clientFor(lexq, { retry: false }).execute("group-1", { facts: {}, fallback: fallbackValue }));
});

test("a body that is not UTF-8, or starts with a byte order mark, is not JSON", async () => {
  const body = `{"result":"SUCCESS","data":{"traceId":"trace-1",${CALL_FIELDS},"inputFacts":{"tier":"\u00c9"}}}`;
  for (const bytes of [Buffer.from(body, "latin1"), Buffer.from(`\ufeff${body}`)]) {
    const { error } = await failureFrom((response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(bytes);
    });
    assert.equal(error.message, "LexQ answered 200 with a body that is not JSON");
  }
});

test("a body larger than the limit is a failure that keeps its status", async () => {
  const { error } = await failureFrom((response) => {
    // Written in two chunks, so the body arrives without a content-length to check first.
    response.writeHead(200, { "content-type": "application/json" });
    response.write(Buffer.alloc(MAX_RESPONSE_BYTES / 2, 0x20));
    response.write(Buffer.alloc(MAX_RESPONSE_BYTES / 2 + 1, 0x20));
    response.end();
  });
  assert.equal(error.reason, "response");
  assert.equal(error.status, 200);
  assert.equal(error.message, `LexQ answered 200 with a body larger than ${MAX_RESPONSE_BYTES} bytes`);
});

test("a body declared larger than the limit is not read", async () => {
  const { error } = await failureFrom((response) => {
    response.writeHead(200, { "content-type": "application/json", "content-length": String(MAX_RESPONSE_BYTES + 1) });
    response.write("{");
  });
  assert.equal(error.reason, "response");
  assert.equal(error.status, 200);
  assert.equal(error.message, `LexQ answered 200 with a body larger than ${MAX_RESPONSE_BYTES} bytes`);
});
