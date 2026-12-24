// The way to LexQ through a proxy that the environment names, as Node.js finds it for its own requests.
import assert from "node:assert/strict";
import type { IncomingHttpHeaders } from "node:http";
import https from "node:https";
import net from "node:net";
import { test, type TestContext } from "node:test";
import { LexqClient } from "../../src/index.ts";
import { proxyFor } from "../../src/proxy.ts";
import { TEST_API_KEY, clientFor, closedPort, decisionOf, fallbackValue, lexqErrorOf, reply, startFakeLexq } from "../support/fake-lexq.ts";
import { identityFor, listen, setEnvironment, startProxy, trust } from "../support/network.ts";

const NO_PROXY_YET = { HTTPS_PROXY: "", https_proxy: "", HTTP_PROXY: "", http_proxy: "", NO_PROXY: "", no_proxy: "", NODE_OPTIONS: "" };
const call = { facts: {}, retry: false, fallback: fallbackValue } as const;

/** A fake LexQ over TLS for the host, which only the proxy can reach. */
async function behindProxy(t: TestContext, host: string): Promise<{ port: number; cert: string; seen: IncomingHttpHeaders[] }> {
  const seen: IncomingHttpHeaders[] = [];
  const identity = identityFor(host);
  const port = await listen(t, https.createServer(identity, (request, response) => {
    seen.push(request.headers);
    request.resume().on("end", () => reply.decision()(response, undefined as never));
  }));
  return { port, cert: identity.cert, seen };
}

for (const scheme of ["http", "https"]) {
  test(`with NODE_USE_ENV_PROXY=1, calls go through the ${scheme} proxy in HTTPS_PROXY, and share its tunnel`, async (t) => {
    const lexq = await behindProxy(t, `${scheme}.lexq.example`);
    const own = identityFor("127.0.0.1");
    trust(t, lexq.cert, own.cert);
    const proxy = await startProxy(t, lexq.port, 200, scheme === "https" ? own : undefined);
    setEnvironment(t, { ...NO_PROXY_YET, HTTPS_PROXY: `${scheme}://user:p%40ss@127.0.0.1:${proxy.port}`, NODE_USE_ENV_PROXY: "1" });
    const client = new LexqClient({ apiKey: TEST_API_KEY, baseUrl: `https://${scheme}.lexq.example` });
    for (let n = 0; n < 3; n += 1) {
      decisionOf(await client.execute("group-1", call));
    }
    const target = `${scheme}.lexq.example:443`;
    assert.deepEqual(proxy.asked, [[target, target, `Basic ${Buffer.from("user:p@ss").toString("base64")}`]]);
    assert.equal(lexq.seen.length, 3);
    assert.equal(lexq.seen[0]?.host, `${scheme}.lexq.example`);
    assert.equal(lexq.seen[0]?.["proxy-authorization"], undefined);
  });
}

test("without NODE_USE_ENV_PROXY=1, calls go straight to LexQ", async (t) => {
  const lexq = await behindProxy(t, "127.0.0.1");
  trust(t, lexq.cert);
  const proxy = await startProxy(t, lexq.port);
  setEnvironment(t, { ...NO_PROXY_YET, HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`, NODE_USE_ENV_PROXY: "" });
  decisionOf(await new LexqClient({ apiKey: TEST_API_KEY, baseUrl: `https://127.0.0.1:${lexq.port}` }).execute("group-1", call));
  assert.deepEqual(proxy.asked, []);
});

test("a call over plain http never goes through a proxy, which could read its API key", async (t) => {
  const lexq = await startFakeLexq(reply.decision());
  t.after(() => lexq.close());
  const proxy = await startProxy(t, 0);
  const url = `http://127.0.0.1:${proxy.port}`;
  setEnvironment(t, { ...NO_PROXY_YET, HTTP_PROXY: url, http_proxy: url, HTTPS_PROXY: url, NODE_USE_ENV_PROXY: "1" });
  decisionOf(await clientFor(lexq).execute("group-1", call));
  assert.deepEqual(proxy.asked, []);
});

const failures: [string, (t: TestContext) => Promise<string>, string][] = [
  ["refuses the tunnel", async (t) => `http://127.0.0.1:${(await startProxy(t, 0, 407)).port}`, "the proxy answered 407"],
  ["cannot be reached", async () => `http://127.0.0.1:${await closedPort()}`, "the connection to the proxy failed: ECONNREFUSED"],
  ["has a URL that is neither http nor https", async () => "socks5://user:secret@127.0.0.1:1080", "the proxy that HTTPS_PROXY or HTTP_PROXY names must have an http or https URL"],
  ["has no scheme", async () => "user:secret@127.0.0.1:8080", "the proxy that HTTPS_PROXY or HTTP_PROXY names must have an http or https URL"],
  ["has a password with a bare %", async () => "http://user:50%@127.0.0.1:8080", "the user name and password in the proxy's URL must be percent-encoded"],
];

for (const [problem, proxyUrl, failure] of failures) {
  test(`when the proxy ${problem}, the call fails as connection and says so`, async (t) => {
    setEnvironment(t, { ...NO_PROXY_YET, HTTPS_PROXY: await proxyUrl(t), NODE_USE_ENV_PROXY: "1" });
    const client = new LexqClient({ apiKey: TEST_API_KEY, baseUrl: "https://refused.lexq.example" });
    const error = lexqErrorOf(await client.execute("group-1", call));
    assert.equal(error.reason, "connection");
    assert.equal(error.message, `Could not reach LexQ: ${failure}`);
  });
}

test("a proxy that does not answer ends the attempt at its timeout", async (t) => {
  const port = await listen(t, net.createServer());
  setEnvironment(t, { ...NO_PROXY_YET, HTTPS_PROXY: `http://127.0.0.1:${port}`, NODE_USE_ENV_PROXY: "1" });
  const client = new LexqClient({ apiKey: TEST_API_KEY, baseUrl: "https://silent.lexq.example", timeoutMs: 200 });
  assert.equal(lexqErrorOf(await client.execute("group-1", call)).reason, "deadline");
});

const lists: [string, boolean][] = [
  ["", false],
  ["*", true],
  ["api.lexq.io", true],
  ["API.LexQ.io", true],
  ["example.com, api.lexq.io", true],
  ["example.com api.lexq.io", true],
  ["api.lexq.io:443", true],
  ["api.lexq.io:8443", false],
  [".lexq.io", true],
  [".lexq.io:443", true],
  ["*.lexq.io", true],
  [".api.lexq.io", true],
  ["*.api.lexq.io", false],
  ["lexq.io", true],
  ["lexq.io:443", true],
  ["lexq.io:8443", false],
  ["*lexq.io", false],
  ["xq.io", false],
  [".xq.io", false],
  ["pi.lexq.io", false],
];

for (const [list, straight] of lists) {
  test(`with NO_PROXY=${JSON.stringify(list)}, a connection to api.lexq.io goes ${straight ? "straight there" : "through the proxy"}`, (t) => {
    setEnvironment(t, { ...NO_PROXY_YET, HTTPS_PROXY: "http://proxy.example:3128", NO_PROXY: list, NODE_USE_ENV_PROXY: "1" });
    assert.equal(proxyFor("api.lexq.io", "443")?.href, straight ? undefined : "http://proxy.example:3128/");
  });
}

test("without NO_PROXY, a host that is written with a dot at its end goes through the proxy too", (t) => {
  setEnvironment(t, { ...NO_PROXY_YET, HTTPS_PROXY: "http://proxy.example:3128", NODE_USE_ENV_PROXY: "1" });
  assert.equal(proxyFor("api.lexq.io.", "443")?.host, "proxy.example:3128");
});

test("without HTTPS_PROXY, the proxy in HTTP_PROXY counts", (t) => {
  setEnvironment(t, { ...NO_PROXY_YET, HTTP_PROXY: "http://upper.example", NODE_USE_ENV_PROXY: "1" });
  assert.equal(proxyFor("api.lexq.io", "443")?.host, "upper.example");
  setEnvironment(t, { http_proxy: "http://lower.example" });
  assert.equal(proxyFor("api.lexq.io", "443")?.host, "lower.example");
  setEnvironment(t, { HTTPS_PROXY: "http://https.example" });
  assert.equal(proxyFor("api.lexq.io", "443")?.host, "https.example");
});

test("--use-env-proxy on the command line counts too", (t) => {
  setEnvironment(t, { ...NO_PROXY_YET, HTTPS_PROXY: "http://proxy.example:3128", NODE_USE_ENV_PROXY: "" });
  assert.equal(proxyFor("api.lexq.io", "443"), undefined);
  process.execArgv.push("--use-env-proxy");
  t.after(() => process.execArgv.pop());
  assert.equal(proxyFor("api.lexq.io", "443")?.host, "proxy.example:3128");
});

test("the lower-case names win, and --use-env-proxy in NODE_OPTIONS counts too", (t) => {
  setEnvironment(t, {
    ...NO_PROXY_YET,
    HTTPS_PROXY: "http://upper.example",
    https_proxy: "http://lower.example",
    NO_PROXY: "*",
    no_proxy: "example.com",
    NODE_USE_ENV_PROXY: "",
    NODE_OPTIONS: "--no-warnings --use-env-proxy",
  });
  assert.equal(proxyFor("api.lexq.io", "443")?.host, "lower.example");
});
