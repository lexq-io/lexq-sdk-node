// What lies between a client and a fake server: a relay that can lose connections, a proxy, and TLS.
import { generateKeyPairSync, sign } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo, type Server, type Socket } from "node:net";
import type { TestContext } from "node:test";
import tls from "node:tls";

export interface Relay {
  readonly port: number;
  /** How many connections came in so far. */
  readonly opened: number;
  /** Stops carrying bytes on every connection that is open now, and tells neither side. */
  lose(): void;
  /** Refuses every connection from now on. The open ones stay. */
  refuse(): void;
}

/**
 * Starts a relay in front of a port on 127.0.0.1. `holdMs` holds back the first bytes of every
 * connection, so that a TLS session takes that long to open.
 */
export async function startRelay(t: TestContext, target: number, holdMs = 0): Promise<Relay> {
  const lost = new Set<Socket>();
  const open = new Set<Socket>();
  let opened = 0;
  const server = net.createServer((near) => {
    opened += 1;
    open.add(near);
    const far = net.connect({ port: target, host: "127.0.0.1", noDelay: true });
    const carry = (from: Socket, to: Socket): void => {
      from.on("data", (chunk: Buffer) => {
        if (!lost.has(near)) {
          to.write(chunk);
        }
      });
      from.on("error", () => {});
      from.on("close", () => {
        open.delete(near);
        if (!lost.has(near)) {
          to.destroy();
        }
      });
    };
    carry(far, near);
    setTimeout(() => carry(near, far), holdMs);
  });
  const port = await listen(t, server);
  return {
    port,
    get opened() {
      return opened;
    },
    lose() {
      for (const socket of open) {
        lost.add(socket);
      }
    },
    refuse() {
      server.close();
    },
  };
}

export interface Proxy {
  readonly port: number;
  /** The target, the Host header, and the Proxy-Authorization header of each CONNECT request. */
  readonly asked: (string | undefined)[][];
}

/**
 * Starts an HTTP proxy that leads every tunnel to a port on 127.0.0.1, whatever its target, or that
 * answers every CONNECT request with another status. With an identity, the proxy itself speaks TLS.
 */
export async function startProxy(t: TestContext, target: number, status = 200, identity?: Identity): Promise<Proxy> {
  const asked: (string | undefined)[][] = [];
  const server = identity === undefined ? http.createServer() : https.createServer(identity);
  server.on("connect", (request: http.IncomingMessage, near: Socket) => {
    asked.push([request.url, request.headers.host, request.headers["proxy-authorization"]]);
    if (status !== 200) {
      near.end(`HTTP/1.1 ${status} No\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    near.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    const far = net.connect({ port: target, host: "127.0.0.1", noDelay: true });
    near.pipe(far).pipe(near);
    near.on("error", () => far.destroy());
    far.on("error", () => near.destroy());
  });
  return { port: await listen(t, server), asked };
}

/** Sets these environment variables until the test ends. */
export function setEnvironment(t: TestContext, variables: Readonly<Record<string, string>>): void {
  for (const [name, value] of Object.entries(variables)) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (before === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = before;
      }
    });
  }
}

/** Listens on a free port of 127.0.0.1 until the test ends. What the server writes goes out at once. */
export async function listen(t: TestContext, server: Server): Promise<number> {
  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    socket.setNoDelay();
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of sockets) {
      socket.destroy();
    }
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return (server.address() as AddressInfo).port;
}

/** Calls `answer` with the body of each request that arrives whole on the connection. */
export function onRequests(socket: Socket, answer: (body: string) => void): void {
  let text = "";
  socket.on("data", (chunk: Buffer) => {
    text += chunk.toString("latin1");
    for (;;) {
      const end = text.indexOf("\r\n\r\n") + 4;
      const length = Number(/content-length: (\d+)/i.exec(text)?.[1]);
      if (end < 4 || text.length < end + length) {
        return;
      }
      const body = text.slice(end, end + length);
      text = text.slice(end + length);
      answer(body);
    }
  });
}

export interface Identity {
  readonly key: string;
  readonly cert: string;
}

/** A key and a self-signed certificate for the name, valid for a day. */
export function identityFor(name: string): Identity {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-384" });
  const now = Date.now();
  const algorithm = sequence(oid("2a8648ce3d040303"));
  const subject = sequence(der(0x31, sequence(oid("550403"), der(0x0c, Buffer.from(name)))));
  const extensions = [
    // The names it is for, and that it can stand as its own authority.
    sequence(oid("551d11"), der(0x04, sequence(net.isIP(name) === 0 ? der(0x82, Buffer.from(name)) : der(0x87, Buffer.from(name.split(".").map(Number)))))),
    sequence(oid("551d13"), der(0x04, sequence(der(0x01, Buffer.from([0xff]))))),
  ];
  const certificate = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([1])),
    algorithm,
    subject,
    sequence(time(now - 3_600_000), time(now + 86_400_000)),
    subject,
    publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, sequence(...extensions)),
  );
  const signature = der(0x03, Buffer.from([0]), sign("sha384", certificate, privateKey));
  const lines = sequence(certificate, algorithm, signature).toString("base64").match(/.{1,64}/g)?.join("\n");
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    cert: `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`,
  };
}

/** One element of DER: its tag, the length of its content, and its content. */
function der(tag: number, ...content: Uint8Array[]): Buffer {
  const body = Buffer.concat(content);
  const size = body.length;
  const length = size < 0x80 ? [size] : size < 0x100 ? [0x81, size] : [0x82, size >> 8, size & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

function sequence(...content: Uint8Array[]): Buffer {
  return der(0x30, ...content);
}

function oid(hex: string): Buffer {
  return der(0x06, Buffer.from(hex, "hex"));
}

function time(ms: number): Buffer {
  return der(0x17, Buffer.from(new Date(ms).toISOString().replace(/^..|[-:T]|\.\d+/g, "")));
}

/** Makes this process trust the certificates until the test ends, as NODE_EXTRA_CA_CERTS would. */
export function trust(t: TestContext, ...ca: string[]): void {
  const { connect } = tls;
  t.mock.method(tls, "connect", (options: tls.ConnectionOptions) => connect({ ...options, ca }));
}
