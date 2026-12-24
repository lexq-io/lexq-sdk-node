// spec/SPEC.md, Cancellation: a canceled call rejects with the signal's reason, without the fallback,
// and leaves the breaker alone.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import https from "node:https";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { LexqClient, type ExecuteOptions } from "../../src/index.ts";
import { TEST_API_KEY, clientFor, decisionOf, fallbackValue, lexqErrorOf, reply, startFakeLexq } from "../support/fake-lexq.ts";
import { identityFor, listen, startRelay, trust } from "../support/network.ts";

const REASON = new Error("the customer left");
const failing = { facts: {}, retry: false, fallback: fallbackValue } as const;

/** Makes the call, aborts its signal after `ms`, and returns how long the call then took to reject. */
async function cancelAfter(client: LexqClient, ms: number, options: Partial<ExecuteOptions<string>> = {}): Promise<number> {
  const controller = new AbortController();
  let canceledAt = 0;
  setTimeout(() => {
    canceledAt = performance.now();
    controller.abort(REASON);
  }, ms);
  const fallback = (): string => assert.fail("the fallback ran");
  await assert.rejects(client.execute("group-1", { facts: {}, ...options, fallback, signal: controller.signal }), (error) => error === REASON);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  return performance.now() - canceledAt;
}

test("a call whose signal has already aborted sends nothing and rejects with the signal's reason", async (t) => {
  const lexq = await startFakeLexq(reply.decision());
  t.after(() => lexq.close());
  const fallback = (): string => assert.fail("the fallback ran");
  const signal = AbortSignal.abort(REASON);
  await assert.rejects(clientFor(lexq).execute("group-1", { facts: {}, fallback, signal }), (error) => error === REASON);
  await assert.rejects(clientFor(lexq).execute("group-1", { facts: { amount: Number.NaN }, fallback, signal }), (error) => error === REASON);
  assert.equal(lexq.received.length, 0);
});

test("a call whose signal aborts while the facts are written sends nothing", async (t) => {
  const lexq = await startFakeLexq(reply.decision());
  t.after(() => lexq.close());
  const controller = new AbortController();
  const facts = {
    get amount() {
      controller.abort(REASON);
      return 1;
    },
  };
  const fallback = (): string => assert.fail("the fallback ran");
  await assert.rejects(clientFor(lexq).execute("group-1", { facts, fallback, signal: controller.signal }), (error) => error === REASON);
  assert.equal(lexq.received.length, 0);
});

test("a call canceled while it waits for the answer rejects at once and closes its connection", async (t) => {
  const closed = Promise.withResolvers<void>();
  const lexq = await startFakeLexq((response) => {
    response.socket?.on("close", () => closed.resolve());
  });
  t.after(() => lexq.close());
  assert.ok((await cancelAfter(clientFor(lexq), 100)) < 100);
  await closed.promise;
  assert.equal(lexq.received.length, 1);
});

test("a call canceled while the answer arrives rejects at once", async (t) => {
  const lexq = await startFakeLexq((response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.write('{"result":');
  });
  t.after(() => lexq.close());
  assert.ok((await cancelAfter(clientFor(lexq), 100)) < 100);
});

test("a call canceled while its connection opens rejects at once", async (t) => {
  const identity = identityFor("127.0.0.1");
  trust(t, identity.cert);
  const relay = await startRelay(t, await listen(t, https.createServer(identity)), 2000);
  const client = new LexqClient({ apiKey: TEST_API_KEY, baseUrl: `https://127.0.0.1:${relay.port}` });
  assert.ok((await cancelAfter(client, 100)) < 100);
});

test("a call canceled between two attempts rejects at once and sends no other", async (t) => {
  const lexq = await startFakeLexq(reply.error(429, "C-007", "Too many requests", { "retry-after": "1" }));
  t.after(() => lexq.close());
  assert.ok((await cancelAfter(clientFor(lexq), 200)) < 100);
  await sleep(1000);
  assert.equal(lexq.received.length, 1);
});

test("canceling leaves the breaker's count alone", async (t) => {
  const lexq = await startFakeLexq(reply.unavailable(), reply.hang(), reply.unavailable());
  t.after(() => lexq.close());
  const client = clientFor(lexq, { breaker: { threshold: 2 } });
  await client.execute("group-1", failing);
  await cancelAfter(client, 50);
  assert.equal(lexqErrorOf(await client.execute("group-1", failing)).reason, "response");
  assert.equal(lexqErrorOf(await client.execute("group-1", failing)).reason, "breaker_open");
});

test("canceling the breaker's trial call frees the trial for the next call", async (t) => {
  const lexq = await startFakeLexq(reply.unavailable(), reply.hang(), reply.decision());
  t.after(() => lexq.close());
  const client = clientFor(lexq, { breaker: { threshold: 1, cooldownMs: 150 } });
  await client.execute("group-1", failing);
  await sleep(200);
  await cancelAfter(client, 50);
  decisionOf(await client.execute("group-1", failing));
  assert.equal(lexq.received.length, 3);
});

test("a call that ends before its signal aborts returns its result, and leaves nothing on the signal", async (t) => {
  const lexq = await startFakeLexq(reply.unavailable(), reply.decision());
  t.after(() => lexq.close());
  const controller = new AbortController();
  decisionOf(await clientFor(lexq).execute("group-1", { facts: {}, fallback: fallbackValue, signal: controller.signal }));
  assert.equal(lexq.received.length, 2);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("many calls at once can share one signal", async (t) => {
  const lexq = await startFakeLexq(reply.hang());
  t.after(() => lexq.close());
  const controller = new AbortController();
  const client = clientFor(lexq);
  const calls = Array.from({ length: 50 }, () => client.execute("group-1", { facts: {}, fallback: fallbackValue, signal: controller.signal }));
  setTimeout(() => controller.abort(REASON), 200);
  const results = await Promise.allSettled(calls);
  assert.ok(results.every((result) => result.status === "rejected" && result.reason === REASON));
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});
