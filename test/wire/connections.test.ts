// spec/SPEC.md, Wire: connections. The client keeps connections open for later calls, and a call
// must still get its decision when the network loses them.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import http2 from "node:http2";
import https from "node:https";
import net, { type Socket } from "node:net";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import tls from "node:tls";
import { promisify } from "node:util";
import { LexqClient, type ClientOptions, type ExecuteOptions, type ExecuteResult } from "../../src/index.ts";
import {
  CALL_FIELDS,
  TEST_API_KEY,
  decisionOf,
  fallbackValue,
  lexqErrorOf,
  reply,
  startFakeLexq,
  type FakeLexq,
  type Responder,
} from "../support/fake-lexq.ts";
import { identityFor, listen, onRequests, startRelay, trust, type Relay } from "../support/network.ts";

const SLACK_MS = 500;

/** A call whose only fact is its name. */
function call(client: LexqClient, name = "a", options: Partial<ExecuteOptions<string>> = {}): Promise<ExecuteResult<string>> {
  return client.execute("group-1", { facts: { name }, fallback: fallbackValue, ...options });
}

/** The body of a decision with this trace ID. */
function decided(traceId: string): string {
  return `{"result":"SUCCESS","data":{"traceId":${JSON.stringify(traceId)},${CALL_FIELDS}}}`;
}

/** A whole answer with that decision, as the text that goes over the connection. */
function answer(traceId: string): string {
  const body = decided(traceId);
  return `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
}

function nameIn(body: string): string {
  return (JSON.parse(body) as { facts: { name: string } }).facts.name;
}

/** A decision whose trace ID is the name in the request. */
const own: Responder = (response, request) => {
  reply.json(200, decided(nameIn(request.body)))(response, request);
};

async function setUp(
  t: TestContext,
  responders: [Responder, ...Responder[]],
  options: Omit<ClientOptions, "apiKey" | "baseUrl"> = {},
): Promise<{ client: LexqClient; relay: Relay; lexq: FakeLexq }> {
  const lexq = await startFakeLexq(...responders);
  t.after(() => lexq.close());
  const relay = await startRelay(t, Number(new URL(lexq.baseUrl).port));
  const client = new LexqClient({ apiKey: TEST_API_KEY, baseUrl: `http://127.0.0.1:${relay.port}`, ...options });
  return { client, relay, lexq };
}

/** A client without retries, and the server it calls, which treats each connection like this. */
async function against(t: TestContext, secured: boolean, serve: (socket: Socket) => void): Promise<LexqClient> {
  const identity = identityFor("127.0.0.1");
  if (secured) {
    trust(t, identity.cert);
  }
  const port = await listen(t, secured ? tls.createServer(identity, serve) : net.createServer(serve));
  return new LexqClient({ apiKey: TEST_API_KEY, baseUrl: `http${secured ? "s" : ""}://127.0.0.1:${port}`, retry: false, breaker: false });
}

const framings: [string, Responder][] = [
  ["an answer with a Content-Length", reply.json(200, decided("trace-1"), { "content-length": String(decided("trace-1").length) })],
  ["an answer in chunks", reply.json(200, decided("trace-1"), { "transfer-encoding": "chunked" })],
  ["an answer without a body", reply.text(503, "", { "content-length": "0" })],
];

for (const [framing, responder] of framings) {
  test(`after ${framing}, the next call uses the same connection`, async (t) => {
    const { client, relay, lexq } = await setUp(t, [responder], { retry: false, breaker: false });
    for (let n = 0; n < 5; n += 1) {
      await call(client);
    }
    assert.equal(lexq.received.length, 5);
    assert.equal(relay.opened, 1);
  });
}

test("calls at the same time each get their own answer, and 64 of their connections stay open", async (t) => {
  const { client, relay } = await setUp(t, [reply.after(50, own)], { retry: false });
  const names = Array.from({ length: 100 }, (_, n) => `call-${n}`);
  for (const opened of [100, 136]) {
    const results = await Promise.all(names.map((name) => call(client, name)));
    assert.deepEqual(results.map((result) => decisionOf(result).traceId), names);
    assert.equal(relay.opened, opened);
  }
});

test("two clients for the same host share the connections", async (t) => {
  const { client, relay } = await setUp(t, [own]);
  decisionOf(await call(client));
  decisionOf(await call(new LexqClient({ apiKey: "another_key", baseUrl: `http://127.0.0.1:${relay.port}` })));
  assert.equal(relay.opened, 1);
});

test("after the network loses the open connections, the next call gets its decision from its retry, and later ones at once", async (t) => {
  const { client, relay, lexq } = await setUp(t, [reply.after(30, own)], { attemptTimeoutMs: 300 });
  await Promise.all([call(client), call(client), call(client)]);
  assert.equal(relay.opened, 3);
  relay.lose();
  assert.equal(decisionOf(await call(client, "first")).traceId, "first");
  assert.equal(relay.opened, 4);
  const startedAt = performance.now();
  await Promise.all(["second", "third"].map(async (name) => assert.equal(decisionOf(await call(client, name, { retry: false })).traceId, name)));
  assert.ok(performance.now() - startedAt < 250, "a later call waited on a lost connection");
  // The three calls before the loss, the first call's retry, and the two calls after it.
  assert.equal(lexq.received.length, 6);
});

test("a retry after a timeout on a new connection takes no connection that was open before", async (t) => {
  // The first call keeps its connection, which the network then loses, while the second one waits.
  const { client, relay } = await setUp(t, [reply.after(100, own), reply.hang(), own], { attemptTimeoutMs: 300 });
  const first = call(client, "first");
  const second = call(client, "second");
  decisionOf(await first);
  relay.lose();
  assert.equal(decisionOf(await second).traceId, "second");
  assert.equal(relay.opened, 3);
});

for (const status of [502, 504]) {
  test(`a retry after a ${status} uses a new connection, and other calls keep the open ones`, async (t) => {
    const { client, relay } = await setUp(t, [reply.text(status, ""), own]);
    assert.equal(decisionOf(await call(client, "first")).traceId, "first");
    assert.equal(relay.opened, 2);
    await Promise.all([call(client), call(client)]);
    assert.equal(relay.opened, 2);
  });
}

test("a retry that fails on a new connection says nothing about the open ones", async (t) => {
  const { client, relay } = await setUp(t, [reply.after(50, own), reply.after(50, own), reply.text(502, ""), reply.drop(), own]);
  await Promise.all([call(client), call(client)]);
  assert.equal(lexqErrorOf(await call(client)).reason, "connection");
  assert.equal(relay.opened, 3);
  decisionOf(await call(client));
  assert.equal(relay.opened, 3);
});

test("a retry after an attempt that could not connect can use an open connection", async (t) => {
  // The retry comes after its longest wait, 100 ms. By then the first call has its answer.
  t.mock.method(Math, "random", () => 1);
  const { client, relay } = await setUp(t, [own]);
  decisionOf(await call(client));
  relay.refuse();
  // The first call takes the open connection, so the second one tries to open another.
  const results = await Promise.all([call(client, "first"), call(client, "second")]);
  assert.deepEqual(results.map((result) => decisionOf(result).traceId), ["first", "second"]);
  assert.equal(relay.opened, 1);
});

test("a retry after a 503 can use the same connection", async (t) => {
  const { client, relay } = await setUp(t, [reply.unavailable(), own]);
  decisionOf(await call(client));
  assert.equal(relay.opened, 1);
});

test("a call that is canceled says nothing about the other connections", async (t) => {
  const { client, relay } = await setUp(t, [reply.after(50, own), reply.after(50, own), reply.hang(), own], { retry: false });
  await Promise.all([call(client), call(client)]);
  await assert.rejects(call(client, "canceled", { signal: AbortSignal.timeout(50) }), { name: "TimeoutError" });
  decisionOf(await call(client));
  assert.equal(relay.opened, 2);
});

test("the open connection that a canceled call was about to use is closed", async (t) => {
  const { client, relay, lexq } = await setUp(t, [own], { retry: false });
  decisionOf(await call(client));
  const controller = new AbortController();
  const canceled = call(client, "canceled", { signal: controller.signal });
  controller.abort();
  await assert.rejects(canceled, { name: "AbortError" });
  decisionOf(await call(client));
  assert.equal(relay.opened, 2);
  assert.equal(lexq.received.length, 2);
});

test("a connection that LexQ closed is not used again", async (t) => {
  const { client, relay } = await setUp(
    t,
    [
      (response, request) => {
        const { socket } = response;
        own(response, request);
        setTimeout(() => socket?.end(), 20);
      },
    ],
    { retry: false },
  );
  decisionOf(await call(client));
  await sleep(100);
  decisionOf(await call(client));
  assert.equal(relay.opened, 2);
});

test("a connection stays open for the time that it can be unused, and longer while a call uses it", async (t) => {
  const kept = reply.json(200, decided("trace-1"), { "keep-alive": "timeout=1" });
  const closed = Promise.withResolvers<number>();
  const { client, relay } = await setUp(
    t,
    [
      (response, request) => {
        response.socket?.on("close", () => closed.resolve(performance.now()));
        kept(response, request);
      },
      reply.after(800, kept),
    ],
    { retry: false },
  );
  decisionOf(await call(client));
  decisionOf(await call(client));
  assert.equal(relay.opened, 1);
  const from = performance.now();
  const after = (await closed.promise) - from;
  assert.ok(after > 400 && after < 500 + SLACK_MS, `closed after ${after} ms`);
});

test("64 connections that LexQ closed leave room for another", async (t) => {
  const closing: Responder = (response, request) => {
    const { socket } = response;
    setTimeout(() => own(response, request), 50);
    setTimeout(() => socket?.end(), 70);
  };
  // The 65th call gets its answer once the other connections are closed.
  const { client, relay } = await setUp(t, [closing, ...Array.from({ length: 63 }, () => closing), reply.after(300, own), own], { retry: false });
  await Promise.all(Array.from({ length: 65 }, () => call(client)));
  decisionOf(await call(client));
  assert.equal(relay.opened, 65);
});

const unused: [string, Record<string, string>, number, number][] = [
  ["half the time of the Keep-Alive header has not passed", { "keep-alive": "timeout=1" }, 300, 1],
  ["half the time of the Keep-Alive header has passed", { "keep-alive": "max=100, timeout=1" }, 700, 2],
  ["the Keep-Alive header gives no time", { "keep-alive": "timeout=0" }, 0, 2],
  ["LexQ said that it closes the connection", { connection: "close" }, 0, 2],
];

for (const [when, headers, waitMs, opened] of unused) {
  test(`when ${when}, the next call uses connection ${opened}`, async (t) => {
    const { client, relay } = await setUp(t, [reply.json(200, decided("trace-1"), headers)], { retry: false });
    decisionOf(await call(client));
    await sleep(waitMs);
    decisionOf(await call(client));
    assert.equal(relay.opened, opened);
  });
}

test("a connection is not used after 30 seconds, even when the machine was suspended meanwhile", async (t) => {
  const { client, relay } = await setUp(t, [own], { retry: false });
  decisionOf(await call(client));
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 31_000);
  decisionOf(await call(client));
  assert.equal(relay.opened, 2);
});

// What a server sends that no request asked for: a part of it in the same write as its answer to
// a request, and a part a moment later. The rest comes with the next request on the connection.
const unasked: [string, string, string][] = [
  ["a second answer right behind the first", answer("unasked"), ""],
  ["a second answer a moment later", "", answer("unasked")],
  ["the first bytes of a second answer right behind the first", answer("unasked").slice(0, 9), ""],
  ["the first bytes of a second answer a moment later", "", answer("unasked").slice(0, 9)],
];

for (const [what, behind, later] of unasked) {
  for (const secured of [false, true]) {
    test(`${what}${secured ? ", over TLS," : ""} does not reach the next call`, async (t) => {
      let written = Promise.withResolvers<void>();
      const rest = answer("unasked").slice((behind + later).length);
      const client = await against(t, secured, (socket) => {
        let owed = "";
        onRequests(socket, (body) => {
          socket.write(owed + answer(nameIn(body)) + behind);
          owed = rest;
          setTimeout(() => socket.write(later, () => written.resolve()), 5);
        });
      });
      for (let n = 0; n < 10; n += 1) {
        const name = `call-${n}`;
        assert.equal(decisionOf(await call(client, name)).traceId, name);
        if (later !== "") {
          await written.promise;
          await sleep(10);
        }
        written = Promise.withResolvers();
      }
    });
  }
}

// What arrives while this process is busy, so that it has not read it when the next call starts.
const unread: [string, (socket: Socket) => unknown][] = [
  ["an answer that nobody asked for", (socket) => socket.write(answer("unasked"))],
  ["the end of the connection", (socket) => socket.destroy()],
];

for (const [what, bring] of unread) {
  for (const secured of [false, true]) {
    test(`${what} that comes${secured ? " over TLS" : ""} while the process is busy does not reach the next call`, async (t) => {
      let last: Socket | undefined;
      const client = await against(t, secured, (socket) => {
        last = socket;
        onRequests(socket, (body) => socket.write(answer(nameIn(body))));
      });
      for (let n = 0; n < 5; n += 1) {
        const name = `call-${n}`;
        assert.equal(decisionOf(await call(client, name)).traceId, name);
        bring(last as Socket);
        for (const until = performance.now() + 20; performance.now() < until; );
      }
    });
  }
}

test("a connection that brings something nobody asked for is closed at once", async (t) => {
  const closed = Promise.withResolvers<void>();
  const port = await listen(t, net.createServer((socket) => {
    socket.on("close", () => closed.resolve());
    onRequests(socket, (body) => {
      socket.write(answer(nameIn(body)));
      setTimeout(() => socket.write("?"), 5);
    });
  }));
  decisionOf(await call(new LexqClient({ apiKey: TEST_API_KEY, baseUrl: `http://127.0.0.1:${port}` })));
  await closed.promise;
});

test("a part of a TLS record that no request asked for does not reach the next call", async (t) => {
  const identity = identityFor("127.0.0.1");
  trust(t, identity.cert);
  let unaskedNow = false;
  let halved = Promise.withResolvers<void>();
  const lexq = await listen(t, tls.createServer(identity, (socket) => onRequests(socket, (body) => {
    socket.write(answer(nameIn(body)));
    setTimeout(() => {
      unaskedNow = true;
      socket.write(answer("unasked"));
    }, 20);
  })));
  // Passes the second answer on in two parts: half of it at once, and the rest with the next request.
  const port = await listen(t, net.createServer((near) => {
    const far = net.connect({ port: lexq, host: "127.0.0.1" });
    far.on("error", () => {});
    let held = Buffer.alloc(0);
    near.on("data", (chunk) => {
      near.write(held);
      held = Buffer.alloc(0);
      far.write(chunk);
    });
    far.on("data", (chunk: Buffer) => {
      const half = unaskedNow ? chunk.length >> 1 : chunk.length;
      held = Buffer.from(chunk.subarray(half));
      near.write(chunk.subarray(0, half), () => {
        if (held.length > 0) {
          halved.resolve();
        }
      });
    });
    near.on("close", () => far.destroy());
  }));
  const client = new LexqClient({ apiKey: TEST_API_KEY, baseUrl: `https://127.0.0.1:${port}`, retry: false, breaker: false });
  for (const name of ["first", "second", "third"]) {
    assert.equal(decisionOf(await call(client, name)).traceId, name);
    await halved.promise;
    await sleep(10);
    unaskedNow = false;
    halved = Promise.withResolvers();
  }
});

for (const secured of [false, true]) {
  test(`an answer that comes before the whole request${secured ? ", over TLS," : ""} is the attempt's answer`, async (t) => {
    const body = '{"result":"ERROR","errorCode":"C-011","message":"Request body too large."}';
    const client = await against(t, secured, (socket) => {
      socket.once("data", () => socket.end(`HTTP/1.1 413 Payload Too Large\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`, () => socket.destroy()));
    });
    for (let n = 0; n < 10; n += 1) {
      const error = lexqErrorOf(await call(client, "x".repeat(3_000_000)));
      assert.equal(error.errorCode, "C-011", error.message);
    }
  });
}

test("an answer is read although LexQ reads no more of the request and leaves the connection open", async (t) => {
  const body = '{"result":"ERROR","errorCode":"C-011","message":"Request body too large."}';
  const port = await listen(t, net.createServer((socket) => {
    socket.once("data", () => {
      socket.pause();
      socket.write(`HTTP/1.1 413 Payload Too Large\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    });
  }));
  const client = new LexqClient({ apiKey: TEST_API_KEY, baseUrl: `http://127.0.0.1:${port}`, retry: false, timeoutMs: 5000 });
  assert.equal(lexqErrorOf(await call(client, "x".repeat(20_000_000))).errorCode, "C-011");
});

test("a request that cannot go out for another reason fails at once", async (t) => {
  const { client } = await setUp(t, [own], { retry: false });
  const { connect } = net;
  t.mock.method(net, "connect", (options: net.NetConnectOpts) => {
    const socket = connect(options);
    const fail = (done: (error: Error) => void): void => done(Object.assign(new Error("no buffer"), { code: "ENO\nBUFS" }));
    socket._write = (_chunk, _encoding, done) => fail(done);
    socket._writev = (_chunks, done) => fail(done);
    return socket;
  });
  const error = lexqErrorOf(await call(client));
  // The code is not one that Node.js gives, so that the message shows how the client writes it.
  assert.equal(error.message, "Could not reach LexQ: ENO BUFS");
});

test("a large body arrives whole", async (t) => {
  const { client, lexq } = await setUp(t, [reply.decision()]);
  const name = "0123456789".repeat(90_000);
  decisionOf(await call(client, name));
  assert.equal(lexq.received[0]?.body, `{"facts":{"name":"${name}"}}`);
});

/** A fake LexQ over TLS, with a certificate that this process trusts. */
async function overTls(t: TestContext, options: tls.SecureContextOptions = {}): Promise<number> {
  const identity = identityFor("127.0.0.1");
  trust(t, identity.cert);
  return listen(t, https.createServer({ ...identity, ...options }, (request, response) => {
    request.resume().on("end", () => reply.decision()(response, undefined as never));
  }));
}

test("a connection that opens too slowly for its attempt serves a later call", async (t) => {
  const relay = await startRelay(t, await overTls(t), 200);
  const client = new LexqClient({ apiKey: TEST_API_KEY, baseUrl: `https://127.0.0.1:${relay.port}`, timeoutMs: 100 });
  const error = lexqErrorOf(await call(client));
  assert.equal(error.reason, "deadline");
  await sleep(250);
  decisionOf(await call(client));
  assert.equal(relay.opened, 1);
});

test("over TLS, the next call uses the same connection", async (t) => {
  const relay = await startRelay(t, await overTls(t));
  const client = new LexqClient({ apiKey: TEST_API_KEY, baseUrl: `https://127.0.0.1:${relay.port}`, retry: false });
  for (let n = 0; n < 5; n += 1) {
    decisionOf(await call(client));
    await sleep(10);
  }
  assert.equal(relay.opened, 1);
});

for (const [host, sent] of [["localhost", "localhost"], ["127.0.0.1", false]] as const) {
  test(`TLS sends ${sent === false ? "no name for the IP address" : "the name"} ${host}`, async (t) => {
    const identity = identityFor(host);
    trust(t, identity.cert);
    const names: unknown[] = [];
    const warnings: Error[] = [];
    const note = (warning: Error): unknown => warnings.push(warning);
    process.on("warning", note);
    t.after(() => process.off("warning", note));
    const port = await listen(t, https.createServer(identity, (request, response) => {
      names.push((request.socket as tls.TLSSocket).servername);
      reply.decision()(response, undefined as never);
    }));
    decisionOf(await call(new LexqClient({ apiKey: TEST_API_KEY, baseUrl: `https://${host}:${port}` })));
    await sleep(0);
    assert.deepEqual(names, [sent]);
    assert.deepEqual(warnings, []);
  });
}

test("the client speaks HTTP/1.1 over TLS 1.3 to a server that also offers HTTP/2", async (t) => {
  const identity = identityFor("127.0.0.1");
  trust(t, identity.cert);
  const spoken: unknown[] = [];
  const port = await listen(t, http2.createSecureServer({ ...identity, allowHTTP1: true }, (request, response) => {
    spoken.push(request.httpVersion, (request.socket as tls.TLSSocket).getProtocol());
    response.writeHead(200, { "content-type": "application/json" });
    response.end(decided("trace-1"));
  }));
  decisionOf(await call(new LexqClient({ apiKey: TEST_API_KEY, baseUrl: `https://127.0.0.1:${port}` })));
  assert.deepEqual(spoken, ["1.1", "TLSv1.3"]);
});

for (const floor of ["TLSv1.2", "TLSv1.3"] as const) {
  test(`in a process that takes ${floor} or later, the client ${floor === "TLSv1.2" ? "calls" : "refuses"} a server that has only TLS 1.2`, async (t) => {
    const port = await overTls(t, { minVersion: "TLSv1.2", maxVersion: "TLSv1.2" });
    // --tls-min-v1.2 and --tls-min-v1.3 set this when the process starts.
    const before = tls.DEFAULT_MIN_VERSION;
    t.after(() => Object.assign(tls, { DEFAULT_MIN_VERSION: before }));
    Object.assign(tls, { DEFAULT_MIN_VERSION: floor });
    const result = await call(new LexqClient({ apiKey: TEST_API_KEY, baseUrl: `https://127.0.0.1:${port}`, retry: false }));
    if (floor === "TLSv1.2") {
      decisionOf(result);
    } else {
      assert.equal(lexqErrorOf(result).message, "Could not reach LexQ: ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION");
    }
  });
}

test("the client refuses a server that has no TLS 1.2", async (t) => {
  const identity = identityFor("127.0.0.1");
  trust(t, identity.cert);
  const port = await listen(t, tls.createServer({ ...identity, minVersion: "TLSv1", maxVersion: "TLSv1.1", ciphers: "DEFAULT@SECLEVEL=0" }));
  const error = lexqErrorOf(await call(new LexqClient({ apiKey: TEST_API_KEY, baseUrl: `https://127.0.0.1:${port}`, retry: false })));
  assert.equal(error.reason, "connection");
  assert.match(error.message, /^Could not reach LexQ: ERR_SSL_/);
});

test("the client refuses a certificate it does not trust, or one for another host", async (t) => {
  const identity = identityFor("other.example");
  const port = await listen(t, tls.createServer(identity));
  const client = new LexqClient({ apiKey: TEST_API_KEY, baseUrl: `https://127.0.0.1:${port}`, retry: false });
  assert.equal(lexqErrorOf(await call(client)).message, "Could not reach LexQ: DEPTH_ZERO_SELF_SIGNED_CERT");
  trust(t, identity.cert);
  assert.equal(lexqErrorOf(await call(client)).message, "Could not reach LexQ: ERR_TLS_CERT_ALTNAME_INVALID");
});

test("an unused connection does not keep the process running", async (t) => {
  const { relay } = await setUp(t, [own]);
  // Where localhost is also ::1, that address refuses the connection, and the next one takes it.
  const script = [
    `import { LexqClient } from ${JSON.stringify(new URL("../../src/index.ts", import.meta.url).href)};`,
    `const lexq = new LexqClient({ apiKey: "key", baseUrl: "http://localhost:${relay.port}" });`,
    'const result = await lexq.execute("group-1", { facts: { name: "a" }, fallback: () => 0 });',
    "const endedAt = performance.now();",
    'process.on("exit", () => console.log(result.source, performance.now() - endedAt < 1000));',
  ].join("\n");
  const { stdout } = await promisify(execFile)(process.execPath, [...process.execArgv, "--input-type=module", "-e", script]);
  assert.equal(stdout, "lexq true\n", "the process waited for the connection");
});
