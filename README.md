# LexQ Node.js SDK

The Node.js client for the [LexQ](https://lexq.io) execution API, published on npm as
`@lexq/sdk`.

Your backend sends facts, such as an order's amount, and LexQ evaluates your rules and
returns the decision. This package makes that call, with four safeguards:

- Every call has a deadline that covers its retries.
- An attempt that times out or hits a temporary error is sent again with the same
  `Idempotency-Key`. If LexQ has already finished an earlier attempt successfully, it
  returns that result instead of running the decision again, unless a fault on LexQ's
  side keeps it from finding that result. LexQ may have run the decision when an attempt
  timed out, its connection failed, or it got a `502` or `504`, so those four share one
  retry per call: once it is used, the next attempt that fails in one of those ways ends
  the call. A `503`, a `429`, and an `I-002` are retried without using that retry, until
  the attempt limit in [Defaults](spec/SPEC.md#defaults) or the deadline. In an
  organization that uses
  [Fail-open](https://docs.lexq.io/glossary#billing-and-infrastructure), LexQ keeps
  running calls through some outages in its own infrastructure. If the first attempt or
  a retry arrives during an outage that keeps LexQ from checking whether the key is
  already in use, a retry that arrives before LexQ has finished an earlier attempt may
  run the decision again and be billed as a new call.
- A circuit breaker stops calling LexQ for a while when calls keep failing.
- Every call requires a fallback, which returns the value your service uses when the call
  fails.

The LexQ SDK specification spells out each safeguard and how an SDK reads LexQ's
responses. [spec/SPEC.md](spec/SPEC.md) is a copy of the version this package follows.
[CONTRACT.md](CONTRACT.md) says which version that is, where the package does not yet do
what that version says, and how the specification maps onto Node.js.

## Usage

```sh
npm install @lexq/sdk
```

The package supports Node.js 22.12 or later. It is an ES module, and CommonJS code can
load it with `require()` as well.

Run the client on a server. It refuses to start in a web page, in a worker that a web
page starts, and in a mobile app that it recognizes, where the API key would reach everyone
who uses the page or the app. Keep it out of any other app that runs on its users' own
devices, such as a desktop app: the key would reach those users too, and the client cannot
always tell such an app from a server.

```ts
import { LexqClient } from "@lexq/sdk";

// Create one client and reuse it: the circuit breaker belongs to it.
const lexq = new LexqClient({ apiKey: process.env.LEXQ_API_KEY! });

const result = await lexq.execute(groupId, {
  facts: { paymentAmount: 150000, customerTier: "VIP" },
  // A/B routing reads trafficKey from contexts. In facts it is ignored.
  // Make it a surrogate key or a keyed hash, never an email address or a phone number.
  // Send it as a string: as JSON numbers, 109 and 109.0 can get different versions.
  contexts: { trafficKey: customerId },
  idempotencyKey: `checkout-${orderId}`,
  // What your service does when the call fails: here, no discount.
  fallback: () => ({ discount: 0 }),
});

if (result.source === "lexq") {
  // LexQ's data as it came back. Store result.traceId with the order.
  // A rule that changed paymentAmount put the new value in mutatedFacts.
  const amount = result.mutatedFacts.paymentAmount ?? result.inputFacts.paymentAmount;
  // A BLOCK action does not fail the call. It sets isBlocked: true in one of the layers.
  const blocked = [result.generatedVariables, result.mutatedFacts, result.inputFacts].some(
    (layer) => layer.isBlocked === true,
  );
  // result.decisionTraces says why each rule LexQ evaluated fired or did not.
} else {
  // result.value is what the fallback returned, and result.error says why. When LexQ
  // recorded the failed execution, store result.error.traceId with the order too.
}
```

A decision is LexQ's `data` as it came back, with `source` added. The facts come in three
layers: `inputFacts` as LexQ received them, `mutatedFacts` with the new value of each fact
the request sent that a rule changed, and `generatedVariables` with the keys the request
did not send, such as a `SET_FACT` target. A `MUTATE_FACT` that changes `paymentAmount`
also adds `paymentAmount__delta` to `generatedVariables`: how much it changed, not the new
value. A layer, the contexts, or a trace list that LexQ leaves out or sends as `null` is
empty, so you can read it without a check.

To send a decision's facts in a later call, take each value from `mutatedFacts` or
`generatedVariables` when it is there and from `inputFacts` otherwise, and leave out the
`__delta` keys and `isBlocked`. LexQ answers `400` (`P-068`) when a key that ends in
`__delta` is directly under `facts`, and the fallback runs. Send an earlier block under
another key, such as `previouslyBlocked`: a request that sends `isBlocked: true` looks
blocked whether or not a rule blocked it.

Every number in a decision's facts, contexts, and traces is a `Decimal`, because LexQ
calculates in decimal and an amount can have more digits than a JavaScript number
holds. Read it with `toString()`, for example to pass it to a decimal library, or with
`toNumber()` when the nearest JavaScript number is enough. Arithmetic on a `Decimal`
throws instead of rounding. To send an exact amount, pass `new Decimal("150000.50")` or
a bigint. A string such as `"150000"` stays a string, and when an enabled rule reads a
fact registered as NUMBER, LexQ can answer it with `400` (`P-060`).

To send a fact you have no value for, set it to `null`. LexQ keeps the key, but a
condition on a `null` value does not match, even in a rule that blocks. Make sure such a
request still gets a decision, as
[When an input is null](https://docs.lexq.io/guides/policy-rules#when-an-input-is-null)
shows. A fact whose value is `undefined` is left out of the request. If an enabled rule
reads it, LexQ answers `P-015` and the call uses the fallback.
[Required vs Optional Facts](https://docs.lexq.io/guides/fact-definitions#required-vs-optional-facts)
lists the keys a request must send, and what happens when a `MUTATE_FACT` target is
`null`.

The fallback receives a `LexqError`. `reason` says why the call ended without LexQ's
decision, and `status` and `errorCode` hold the HTTP status and `errorCode` of the
answer that ended the call, if an answer did. When that answer reports a failed
execution that LexQ recorded, such as one that got `P-015`, `traceId` holds the trace ID
of its record: store it as you would a decision's `traceId`. A `500` with `C-004`
carries no trace ID. `attempts` lists every attempt, and `idempotencyKey` holds the key
the call used, unless the key itself was refused. The message is one line and can include
LexQ's own message, but never the API key or a raw response body. When the client refuses a
value in the facts or the contexts, the message names it by its key path, such as
`facts.items[3]`, instead of quoting it. The package logs nothing itself.

By default a call has a 15-second deadline and 10 seconds per attempt. Set `timeoutMs`
lower for a request that cannot wait that long. Keep it longer than it takes to open a
connection to LexQ and get an answer: a call that finds no open connection free has to
open one first. When the deadline cuts off a call after its request was sent, LexQ may
still finish and bill the decision. If it succeeded, repeating the call within 24 hours
with the error's `idempotencyKey` returns it instead of running it again, unless a fault
on LexQ's side keeps LexQ from finding it.
[Retrying a Failed Call](https://docs.lexq.io/api/execution#retrying-a-failed-call) says
what a repeat gets otherwise.

To cancel a call, pass an `AbortSignal` as `signal`. When it aborts, the client stops the
attempt in flight, and `execute` rejects with the signal's `reason` without running the
fallback. LexQ may still finish and bill a decision whose request was already sent. The
rejection does not say which idempotency key the call used, so pass your own
`idempotencyKey` when you may cancel a call but still want its decision.

A call that makes an attempt counts toward the circuit breaker when its deadline runs out,
or its last attempt times out, cannot connect, loses its connection, gets a reply the
client cannot read as HTTP, or gets a 5xx that does not carry `P-003`. `P-003` means an
action of one of your rules failed, not that LexQ is down. By default, after 5 counted
calls in a row, calls go straight to the fallback for 10 seconds, and then one trial call
goes through while the others still get the fallback.

The client keeps connections open between calls, each for at most 30 seconds without use.
They do not keep the process running. When Node.js runs with `NODE_USE_ENV_PROXY=1` or
`--use-env-proxy`, the client connects through the proxy that the environment variable
`HTTPS_PROXY` names, or `HTTP_PROXY` when that is not set, unless `NO_PROXY` lists LexQ's
host. It cannot use a SOCKS proxy. The client does not use `fetch`, so a global `fetch` that
you replace, or a dispatcher that you set for it, does not apply.

The options are documented on `ClientOptions` and `ExecuteOptions` in the type
definitions.

## Development

[.nvmrc](.nvmrc) names the Node.js version to develop with.

```sh
npm ci
npm run typecheck
npm test
npm run build
```

`npm run build` compiles `src` into `dist/`, which is what npm publishes.

`src/contract.ts` holds every default and three LexQ constants, written from
`spec/values.json`, and the `User-Agent`, written from the version in `package.json`. To
write it again:

```sh
node scripts/gen-contract.mjs
```

[CONTRIBUTING.md](CONTRIBUTING.md) says how `spec/` changes.

## Maintenance

I'm Sanghyun Park, and I maintain this package. I write most of it with AI coding
tools, mainly Claude Code. I decide each change, read every commit and diff before I
push it, and merge every pull request myself. Dependabot pushes its own branches to
propose new versions of the CI actions and of the packages in `package.json`, and I
read those changes before I merge them. The rules for changing the package are in
[CONTRIBUTING.md](CONTRIBUTING.md).

## Security

Report a vulnerability privately, as described in [SECURITY.md](SECURITY.md).

## License

[Apache-2.0](LICENSE)
