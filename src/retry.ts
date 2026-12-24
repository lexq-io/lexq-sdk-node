import { BACKOFF, KEY_IN_USE_WAIT, RATE_LIMIT_WAIT } from "./contract.ts";

// The three forms of a date that RFC 9110 has a recipient accept. A leap second is second 60.
const TIME = "(?<hour>[01][0-9]|2[0-3]):(?<minute>[0-5][0-9]):(?<second>[0-5][0-9]|60)";
const HTTP_DATES = [
  // Tue, 10 Nov 2026 00:00:05 GMT
  new RegExp(`^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (?<day>[0-9]{2}) (?<month>[A-Z][a-z]{2}) (?<year>[0-9]{4}) ${TIME} GMT$`),
  // Tuesday, 10-Nov-26 00:00:05 GMT
  new RegExp(`^(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day, (?<day>[0-9]{2})-(?<month>[A-Z][a-z]{2})-(?<year>[0-9]{2}) ${TIME} GMT$`),
  // Tue Nov 10 00:00:05 2026, with a space in front of a day of one digit
  new RegExp(`^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?<month>[A-Z][a-z]{2}) (?<day>[ 0-9][0-9]) ${TIME} (?<year>[0-9]{4})$`),
];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const FIFTY_YEARS_MS = 50 * 365.25 * 24 * 60 * 60 * 1000;

/** A random time in the range. The random part keeps many clients from retrying at the same moment. */
function within(range: { readonly minMs: number; readonly maxMs: number }, random: () => number): number {
  return range.minMs + random() * (range.maxMs - range.minMs);
}

/** The wait after `failedAttempts` attempts have failed. */
export function backoff(failedAttempts: number, random: () => number = Math.random): number {
  const range = BACKOFF[failedAttempts - 1];
  if (range === undefined) {
    throw new RangeError(`there is no backoff after ${failedAttempts} failed attempts`);
  }
  return within(range, random);
}

/** The wait after `I-002`, which is longer than a backoff. */
export function keyInUseWait(random: () => number = Math.random): number {
  return within(KEY_IN_USE_WAIT, random);
}

/** The wait after a 429: what `Retry-After` asks for, or else a longer wait than a backoff. */
export function rateLimitWait(retryAfter: string | null, nowMs: number, random: () => number = Math.random): number {
  return parseRetryAfter(retryAfter, nowMs) ?? within(RATE_LIMIT_WAIT, random);
}

/** Reads `Retry-After` as seconds or as an HTTP date, in milliseconds from `nowMs`. */
export function parseRetryAfter(header: string | null, nowMs: number): number | undefined {
  if (header === null) {
    return undefined;
  }
  const value = header.trim();
  if (/^[0-9]+$/.test(value)) {
    return Number(value) * 1000;
  }
  const at = parseDate(value, nowMs);
  return at === undefined ? undefined : Math.max(0, at - nowMs);
}

/** Reads an HTTP date, in milliseconds since 1970. */
function parseDate(text: string, nowMs: number): number | undefined {
  const parts = HTTP_DATES.map((form) => form.exec(text)?.groups).find((groups) => groups !== undefined);
  if (parts === undefined) {
    return undefined;
  }
  const month = MONTHS.indexOf(parts.month ?? "");
  const [day, hour, minute, second] = [Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second)];
  let year = Number(parts.year);
  if (parts.year?.length === 2) {
    const thisYear = new Date(nowMs).getUTCFullYear();
    year += thisYear - (thisYear % 100);
    if (Date.UTC(year, month, day, hour, minute, second) - nowMs > FIFTY_YEARS_MS) {
      // RFC 9110: a year of two digits that looks more than 50 years ahead is in the past.
      year -= 100;
    }
  }
  // A day that does not exist, such as February 31, lands in another month.
  return new Date(Date.UTC(year, month, day)).getUTCMonth() === month ? Date.UTC(year, month, day, hour, minute, second) : undefined;
}
