/** Why an attempt got no answer, in the client's own words. */
export class ConnectionFailure extends Error {}

/**
 * Names what kept an attempt from getting an answer: the client's own words, or the code that
 * Node.js gives the error, such as ECONNREFUSED. The text of any other error is left out, because
 * it can quote what came back.
 */
export function nameOf(error: unknown): string {
  if (error instanceof ConnectionFailure) {
    return error.message;
  }
  const code = (error as { readonly code?: unknown } | null | undefined)?.code;
  return typeof code === "string" ? code : "the HTTP exchange failed";
}
