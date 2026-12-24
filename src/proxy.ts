import { ConnectionFailure } from "./failure.ts";

/**
 * The proxy that a connection to an https address goes through, or undefined when it goes straight
 * there. As in the fetch of Node.js, HTTPS_PROXY in the environment names it, or HTTP_PROXY when that
 * is not set, and it counts only when Node.js runs with NODE_USE_ENV_PROXY=1 or --use-env-proxy.
 */
export function proxyFor(hostname: string, port: string): URL | undefined {
  const { env } = process;
  const named = env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY;
  if (!named || !enabled() || skipped(env.no_proxy || env.NO_PROXY || "", hostname, port)) {
    return undefined;
  }
  const proxy = URL.canParse(named) ? new URL(named) : undefined;
  if (proxy?.protocol !== "http:" && proxy?.protocol !== "https:") {
    throw new ConnectionFailure("the proxy that HTTPS_PROXY or HTTP_PROXY names must have an http or https URL");
  }
  return proxy;
}

/** The header with the user name and the password in the proxy's URL, when it has any. */
export function authorizationFor(proxy: URL): Readonly<Record<string, string>> {
  if (proxy.username === "" && proxy.password === "") {
    return {};
  }
  let credentials: string;
  try {
    credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  } catch {
    // Such as a % that stands for itself.
    throw new ConnectionFailure("the user name and password in the proxy's URL must be percent-encoded");
  }
  return { "proxy-authorization": `Basic ${Buffer.from(credentials).toString("base64")}` };
}

function enabled(): boolean {
  const { env, execArgv } = process;
  const flag = "--use-env-proxy";
  return env.NODE_USE_ENV_PROXY === "1" || execArgv.includes(flag) || (env.NODE_OPTIONS ?? "").split(/\s+/).includes(flag);
}

/**
 * Whether NO_PROXY lists the host: as lexq.io or .lexq.io for a host and every one below it, as
 * *.lexq.io for those below it only, or as * for every host. An entry can end in a port.
 */
function skipped(list: string, hostname: string, port: string): boolean {
  return list
    .toLowerCase()
    .split(/[\s,]+/)
    .filter((entry) => entry !== "")
    .some((entry) => {
      const name = entry.endsWith(`:${port}`) ? entry.slice(0, -port.length - 1) : entry;
      if (name.startsWith("*")) {
        return name === "*" || (name[1] === "." && hostname.endsWith(name.slice(1)));
      }
      return `.${hostname}`.endsWith(name.startsWith(".") ? name : `.${name}`);
    });
}
