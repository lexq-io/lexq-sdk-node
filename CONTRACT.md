# Client contract

`@lexq/sdk` follows v0.3.0 of the LexQ SDK specification. The specification's version
numbers are separate from this package's. [spec/SPEC.md](spec/SPEC.md) is an unchanged copy
of that version and says what the client must do when it calls LexQ. This file lists
where the client does not yet do what that version says, and it maps the specification
onto Node.js.

## Not followed yet

The client falls short of that version in one place:

- **Where the client starts** ([Sending a request](spec/SPEC.md#sending-a-request)): the
  client recognizes a mobile app in three ways only: a React Native app by
  `navigator.product`, an app built on a web view by the checks for a web page and its
  workers, and an app that runs Node.js itself by `process.platform`. It can start in a
  mobile app built in another way.

## Language mapping

| What the specification leaves to each SDK | The Node.js client |
|---|---|
| The shape of a call | `execute` returns a promise. It resolves with LexQ's decision, or with the fallback's value and the error. It rejects when the fallback throws, when the call is a programming error, when its signal aborts, or when a getter, a `toJSON` method, or a proxy in the facts or contexts throws something other than a `TypeError` |
| The error type, and how a programming error is reported | The fallback receives a `LexqError`. A programming error is a `TypeError`: the constructor throws it, and `execute` rejects with it before sending anything. Where the client refuses to start, the constructor throws an `Error` |
| How it writes the reasons and the two values of `source` | As strings. `error.reason` is `"breaker_open"`, `"invalid_input"`, `"deadline"`, `"timeout"`, `"connection"`, or `"response"`, and `result.source` is `"lexq"` or `"fallback"`. The types declare each as a union of string literals |
| The exact decimal type, and how to compare two numbers by value | `Decimal`, which keeps in `text` the number exactly as LexQ wrote it. It has no comparison of its own. To compare two numbers by value, pass each one's `toString()` to a decimal library: the text keeps the scale, so `20` and `20.0` are different text |
| The text it writes for a number that carries no text of its own | A JavaScript number goes out as `String(value)` writes it, so `0.0000001` goes out as `1e-7`, `1e21` as `1e+21`, and `-0` as `0`. A bigint goes out as its digits, and a `Decimal` as its `text` |
| The cancellation mechanism | An `AbortSignal`, passed as `signal`. When it aborts, the client stops the attempt in flight or the wait for the next one, and `execute` rejects with the signal's `reason`, without the fallback. A call that is a programming error rejects with its `TypeError` even when the signal has already aborted. A decision that arrives before the signal aborts is returned, and so is the value of a fallback that has already started |
| Where it refuses to start | The constructor throws where `window` and `document` both exist, as in a web page; where `importScripts` is a function, as in a worker that a web page starts; and in a mobile app, where `navigator.product` is `"ReactNative"` or `process.platform` is `"android"` or `"ios"`. Code on a server can define `window`, `document`, and `importScripts` too, so they do not count where `process.getBuiltinModule` is a function, as in Node.js, unless `process.versions.electron` says that the app is built on Electron. Anywhere else in a desktop app, the client starts, and the documentation says to keep it out of desktop apps |
| How a field LexQ adds later reaches the caller | As a property of the decision, which holds every field in LexQ's `data` with `source` added. The types declare only the fields this release knows |
| Which collections it refuses because it cannot rely on their order | Every object in the facts or contexts that is neither a plain object nor an array, such as a `Set` or a `Map`, fails the call as `invalid_input`, unless it has a `toJSON` method, whose result goes out instead |
| Which key names could change how its own objects behave or which types its parser creates, and how it keeps them ordinary keys | `__proto__` and `toJSON`. The parser and the decision define every key LexQ sends as an own property, so `__proto__` never sets a prototype. The request is written from each object's own enumerable string keys. A `toJSON` method on an object in the facts or contexts is called, as `JSON.stringify` does, and a `toJSON` key whose value is not a function goes out as an ordinary key |
| How one client is shared across concurrent calls | One client serves any number of concurrent calls. Its breaker counts that client's calls only and updates its count synchronously, so concurrent calls share one count. Create one client for a service and reuse it |
| The version of HTTP it uses with LexQ, and how it follows [Connections](spec/SPEC.md#connections) | HTTP/1.1 only. See [Connections](#connections) |
| Any rule that only its language has | A key whose value is `undefined` is left out, as `JSON.stringify` does, and `undefined` or a missing element in a list fails the call as `invalid_input`. A bigint goes out as an integer, and a `JSON.rawJSON` value as its text. `timeoutMs`, `attemptTimeoutMs`, and `breaker.cooldownMs` take at most 2,147,483,647 ms, the longest delay a Node.js timer runs |

## Connections

The client opens and keeps its connections itself, and sends each request with the `https`
module of Node.js, or with its `http` module when the base URL is an `http` one. It does not
use `fetch`. In Node.js 26, `fetch` shares one HTTP/2 connection between calls, and all of
them wait when a network device drops it. `fetch` can also lose an answer that LexQ sends
before it has the whole request.

- When the connection that carries a request breaks, brings a `101`, or brings no whole
  answer in time, or when the answer is a `502` or `504` without `I-002`, each later attempt of
  the call opens a new connection. One that was open before can be broken too, and the call
  has no second retry for that. When the connection that failed was one the client had kept,
  no later attempt of any call uses another that was open when the failed attempt began and
  has had no answer since. After a canceled attempt, later attempts can still use the other
  connections.
- The client reads an answer that comes before the whole request is out, even when LexQ then
  closes the connection, as long as the operating system still holds the answer.
- Once anything but a TLS session ticket arrives on a connection that no attempt is using,
  even a part of a TLS record, the client does not use that connection again. A process
  that was busy has not read what arrived meanwhile, so an attempt waits for two turns of
  the event loop before it uses a connection that the client kept. A part of a TLS record
  that arrives together with the end of an answer goes unnoticed, because Node.js gives no
  sign of it. Over HTTP/1.1, an answer does not say which request it is for, so the client
  also cannot recognize an answer that nobody asked for once the next request is on its way.
- The client keeps up to 64 connections to a host open between calls, each for 30 seconds
  without use, or for half the time that a `Keep-Alive` header in an answer gives, if that is
  shorter. Clients in the same thread that call the same host share them.
- A connection has one second longer to open than its attempt's timeout. When it opens after
  that attempt has ended, a later attempt can use it.
- The headers of an answer can take up to 16 KiB, or as much as `--max-http-header-size`
  allows. Larger ones end the attempt as `connection`.
- The client uses a proxy only when Node.js runs with `NODE_USE_ENV_PROXY=1` or
  `--use-env-proxy`. It then connects through the proxy that `HTTPS_PROXY` names, or
  `HTTP_PROXY` when that is not set, unless `NO_PROXY` lists the host. An entry there covers
  every host below it too, so `lexq.io` covers `api.lexq.io`. The proxy's URL must have the
  scheme `http` or `https`: with another, such as `socks5`, every attempt ends as
  `connection`. The client uses no proxy for a plain `http` base URL, because the proxy could
  read the API key.
