import { once } from "node:events";
import http, { type IncomingMessage } from "node:http";
// The client calls net.connect, tls.connect, and https.request through the module objects, so a
// tool that replaces one of them, such as a tracer or a test, sees the client's calls.
import net, { type Socket } from "node:net";
import { setImmediate } from "node:timers/promises";
import tls from "node:tls";
import { USER_AGENT } from "./contract.ts";
import { ConnectionFailure, nameOf } from "./failure.ts";
import { authorizationFor, proxyFor } from "./proxy.ts";

/** The most connections to one host that stay open between calls, and how long each can go unused. */
const MAX_UNUSED = 64;
export const UNUSED_LIMIT_MS = 30_000;
/** How much longer than its attempt a connection can take to open. A later attempt can use it. */
const LATE_OPENING_MS = 1_000;
/** The longest delay a Node.js timer accepts. */
const MAX_TIMER_MS = 2_147_483_647;
/** How many of the last bytes that arrived a connection remembers. */
const TAIL_BYTES = 16;
/** How a write fails once the other side has closed the connection. */
const CLOSED = new Set<string | undefined>(["EPIPE", "ECONNRESET", "ECONNABORTED"]);

/**
 * An open HTTP/1.1 connection to LexQ. It carries one attempt at a time. Over HTTP/2, many calls
 * would share one, and once a network device dropped that connection, all of them would wait on it.
 */
export class Connection {
  /** What a request goes through: a TLS session, or the TCP connection for plain http. */
  readonly socket: Socket;
  readonly #tcp: Socket;
  #unused = false;
  #kept = false;
  /** performance.now() when an attempt last gave the connection back. */
  #since = 0;
  /** Date.now() from which the connection is no longer used. */
  #until = 0;
  /** The last bytes that arrived, and how many bytes had arrived on the TCP connection by then. */
  #tail: Buffer = Buffer.alloc(0);
  #arrived: number;

  constructor(socket: Socket, tcp: Socket) {
    this.socket = socket;
    this.#tcp = tcp;
    this.#arrived = tcp.bytesRead;
    readPastFailedWrites(socket);
    socket.on("data", (chunk: Buffer) => {
      if (this.#unused) {
        // Nobody asked for it.
        this.close();
        return;
      }
      this.#arrived = tcp.bytesRead;
      this.#tail = Buffer.concat([this.#tail, chunk.subarray(-TAIL_BYTES)]).subarray(-TAIL_BYTES);
    });
    // A TLS session ticket can arrive at any time. It is no part of an answer.
    socket.on("session", () => {
      this.#arrived = tcp.bytesRead;
    });
    socket.on("timeout", () => this.close());
  }

  /** Whether the connection was open before the attempt that has it now. */
  get kept(): boolean {
    return this.#kept;
  }

  get since(): number {
    return this.#since;
  }

  /** Whether the last bytes that arrived end like this: then nothing came after the answer. */
  endsWith(answer: Buffer): boolean {
    const end = answer.subarray(-TAIL_BYTES);
    return this.#tail.subarray(-end.length).equals(end);
  }

  /** Starts the time in which no attempt uses the connection. */
  rest(limitMs: number): void {
    this.#unused = true;
    this.#kept = true;
    this.#since = performance.now();
    this.#until = Date.now() + limitMs;
    this.socket.setTimeout(limitMs);
  }

  /**
   * Ends that time, and says whether the connection can carry a request: it is open, and nothing
   * arrived since its last answer. A part of a TLS record shows only in the number of bytes that
   * arrived on the TCP connection.
   */
  wake(): boolean {
    this.#unused = false;
    this.socket.setTimeout(0);
    // The time of day goes on while the machine is suspended, when timers can stop.
    return this.socket.readyState === "open" && this.#tcp.bytesRead === this.#arrived && Date.now() < this.#until;
  }

  close(): void {
    this.socket.destroy();
    this.#tcp.destroy();
  }
}

/** The connections to the host of one base URL. All clients that call the host share them. */
export class Connections {
  static readonly #byHost = new Map<string, Connections>();

  readonly #url: URL;
  /** The one that came back last is at the end. */
  readonly #unused: Connection[] = [];
  /** performance.now() at the latest start of an attempt that lost a kept connection. */
  #loss = Number.NEGATIVE_INFINITY;

  private constructor(url: URL) {
    this.#url = url;
  }

  static to(url: URL): Connections {
    let connections = Connections.#byHost.get(url.origin);
    if (connections === undefined) {
      connections = new Connections(new URL(url.origin));
      Connections.#byHost.set(url.origin, connections);
    }
    return connections;
  }

  /**
   * A connection for an attempt that has `timeoutMs`. A `fresh` attempt gets a new one, and any
   * other gets an unused one when there is one.
   */
  async connect(timeoutMs: number, fresh: boolean): Promise<Connection> {
    return (fresh ? undefined : await this.#take()) ?? this.#open(timeoutMs);
  }

  /** Holds a connection for a later attempt. */
  keep(connection: Connection, limitMs = UNUSED_LIMIT_MS): void {
    if (this.#unused.length === MAX_UNUSED) {
      connection.close();
      return;
    }
    connection.rest(limitMs);
    this.#unused.push(connection);
  }

  /**
   * Notes that an attempt on a kept connection got no whole answer. What broke the connection, such
   * as a network device that dropped it, may have broken every connection that was unused when the
   * attempt began. No later attempt uses such a connection, unless it has brought an answer since.
   */
  lost(began: number): void {
    this.#loss = Math.max(this.#loss, began);
  }

  async #take(): Promise<Connection | undefined> {
    if (this.#unused.length > 0) {
      // A process that was busy has not read what arrived meanwhile, such as the end of a connection.
      // The first turn can end before the event loop looks at the connections again.
      await setImmediate();
      await setImmediate();
    }
    for (let last = this.#unused.pop(); last !== undefined; last = this.#unused.pop()) {
      if (last.wake() && last.since > this.#loss) {
        return last;
      }
      last.close();
    }
    return undefined;
  }

  async #open(timeoutMs: number): Promise<Connection> {
    const limit = AbortSignal.timeout(Math.min(Math.ceil(timeoutMs) + LATE_OPENING_MS, MAX_TIMER_MS));
    const { protocol, hostname, port } = this.#url;
    const host = bare(hostname);
    let connection: Connection;
    if (protocol === "http:") {
      // The request stays on this machine. A proxy could read the API key in it.
      const tcp = await connectTcp(host, Number(port || 80), limit);
      connection = new Connection(tcp, tcp);
    } else {
      const address = `${hostname}:${port || 443}`;
      const proxy = proxyFor(hostname, port || "443");
      const [way, tcp] = proxy === undefined ? both(await connectTcp(host, Number(port || 443), limit)) : await tunnel(proxy, address, limit);
      connection = new Connection(await secure(way, host, limit), tcp);
    }
    connection.socket.on("close", () => {
      const index = this.#unused.indexOf(connection);
      if (index >= 0) {
        this.#unused.splice(index, 1);
      }
    });
    return connection;
  }
}

/**
 * LexQ can answer before it has the whole request, and then close the connection. The rest of the
 * request can no longer go out, and a socket drops whatever it reads after a write has failed. So
 * the socket is not told of such a failure. It goes on reading: first the answer, if one arrived,
 * and then the end of the connection, which ends the attempt when there was no answer.
 */
function readPastFailedWrites(socket: Socket): void {
  const { _write: write, _writev: writev } = socket;
  type Done = (error?: Error | null) => void;
  const unlessClosed =
    (done: Done): Done =>
    (error) => {
      if (!CLOSED.has((error as NodeJS.ErrnoException | null | undefined)?.code)) {
        done(error);
      }
    };
  socket._write = (chunk, encoding, done) => write.call(socket, chunk, encoding, unlessClosed(done));
  socket._writev = (chunks, done) => writev?.call(socket, chunks, unlessClosed(done));
}

/** A host without the brackets that a URL puts around an IPv6 address. */
function bare(hostname: string): string {
  return hostname.startsWith("[") ? hostname.slice(1, -1) : hostname;
}

function both(tcp: Socket): [Socket, Socket] {
  return [tcp, tcp];
}

async function connectTcp(host: string, port: number, limit: AbortSignal): Promise<Socket> {
  const tcp = net.connect({ host, port, noDelay: true });
  // No connection keeps the process running. While an attempt runs, its timer does. Node.js makes
  // a new handle for each address of the host that it tries.
  tcp.on("connectionAttempt", () => tcp.unref());
  await reach(tcp, "connect", limit);
  return tcp;
}

/** Starts a TLS session with the host. */
async function secure(way: Socket, host: string, limit: AbortSignal): Promise<Socket> {
  const session = tls.connect({
    socket: way,
    host,
    // The name that TLS sends to the host cannot be an IP address.
    servername: net.isIP(host) === 0 ? host : "",
    ALPNProtocols: ["http/1.1"],
    // TLS 1.3 is used where both sides have it. The floor is 1.2, because the network of a customer
    // can inspect TLS with a device that has no 1.3. A process can raise it with --tls-min-v1.3.
    minVersion: tls.DEFAULT_MIN_VERSION === "TLSv1.3" ? "TLSv1.3" : "TLSv1.2",
  });
  await reach(session, "secureConnect", limit);
  return session;
}

/** Waits until the socket is open. */
async function reach(socket: Socket, event: "connect" | "secureConnect", limit: AbortSignal): Promise<void> {
  // Without a listener, an error on an unused connection would end the process.
  socket.on("error", () => {});
  try {
    await once(socket, event, { signal: limit });
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

/**
 * Asks a proxy for a tunnel to the address. Returns what the tunnel runs through, which is a TLS
 * session with a proxy that has an https URL, and the TCP connection below.
 */
async function tunnel(proxy: URL, address: string, limit: AbortSignal): Promise<[Socket, Socket]> {
  const host = bare(proxy.hostname);
  const encrypted = proxy.protocol === "https:";
  const headers = { host: address, "user-agent": USER_AGENT, ...authorizationFor(proxy) };
  let status: number | undefined;
  let way: Socket;
  let tcp: Socket;
  try {
    tcp = await connectTcp(host, Number(proxy.port || (encrypted ? 443 : 80)), limit);
    way = encrypted ? await secure(tcp, host, limit) : tcp;
    const request = http.request({ method: "CONNECT", path: address, headers, createConnection: () => way, signal: limit });
    request.end();
    [{ statusCode: status }] = (await once(request, "connect")) as [IncomingMessage];
  } catch (error) {
    throw new ConnectionFailure(`the connection to the proxy failed: ${nameOf(error)}`);
  }
  if (status !== 200) {
    way.destroy();
    throw new ConnectionFailure(`the proxy answered ${status}`);
  }
  return [way, tcp];
}
