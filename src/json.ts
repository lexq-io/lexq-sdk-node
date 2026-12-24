import { MAX_KEY_PATH_LENGTH, MAX_REQUEST_NESTING_DEPTH, MAX_RESPONSE_NESTING_DEPTH, MAX_RESPONSE_NUMBER_LENGTH } from "./contract.ts";
import { Decimal } from "./decimal.ts";
import { cut, escaped } from "./text.ts";

// The characters responseLimitProblem looks for, as UTF-16 code units.
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;
const MINUS = 0x2d;
const PLUS = 0x2b;
const PERIOD = 0x2e;
const DIGIT_0 = 0x30;
const DIGIT_9 = 0x39;
const LOWER_E = 0x65;
const UPPER_E = 0x45;

// JSON.isRawJSON and the source text JSON.parse passes to a reviver are in Node.js 21
// and later, but not yet in TypeScript's lib.
const json = JSON as JSON & { isRawJSON(value: unknown): value is { readonly rawJSON: string } };
type Reviver = (key: string, value: unknown) => unknown;

/**
 * How many levels the client lets the request body nest. It is LexQ's own limit, so a body
 * that LexQ would answer with `400 C-012` goes to the fallback without being sent. The body
 * is the first level and `facts` the second, so `{"facts":{"tags":["a"]}}` nests three. The
 * limit also keeps a runaway structure from exhausting the stack.
 */
export const MAX_DEPTH = MAX_REQUEST_NESTING_DEPTH;

/** The level of a value in `facts` or `contexts`: inside the body and that object. */
const ENTRY_LEVEL = 3;

// A class name a TypeError shows, such as Map. A class can be given any name, and one that
// is not a plain name is left out.
const CLASS_NAME = /^[A-Za-z_$][\w$]{0,99}$/;

/**
 * Writes the request body once, so every attempt can send the same bytes.
 *
 * A null is written as null at every level, so LexQ sees the key: a condition on a null
 * value does not match, while a key left out of `facts` that an enabled rule reads fails
 * with `P-015`. An object entry whose value is undefined is left out, as JSON.stringify
 * does. Anything JSON cannot carry as written throws a TypeError naming where it is: NaN,
 * Infinity, a missing list element, a function, a symbol, a key that is a symbol, a Map or
 * another object that is not plain, or a structure that contains itself.
 */
export function encodeBody(facts: object, contexts: object | undefined): string {
  const fields = [`"facts":${encodeEntries(facts, "facts")}`];
  if (contexts !== undefined) {
    fields.push(`"contexts":${encodeEntries(contexts, "contexts")}`);
  }
  return `{${fields.join(",")}}`;
}

/**
 * What puts a response body past the client's limits, as the words that follow "LexQ answered"
 * and the status, or undefined when the body is within them. The limits are nesting deeper than
 * MAX_RESPONSE_NESTING_DEPTH, with the outermost braces as the first level, and a number longer
 * than MAX_RESPONSE_NUMBER_LENGTH characters, its sign, decimal point, and exponent included.
 * Brackets and digits inside a string do not count. The check reads the text before
 * decodeBody does, so no value is built from a body past either limit: JSON.parse builds an
 * object for every level, and with a reviver, deep enough nesting overflows the stack.
 * Whether the text is JSON at all is left to decodeBody.
 */
export function responseLimitProblem(text: string): string | undefined {
  let depth = 0;
  let numberLength = 0;
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (inString) {
      if (code === BACKSLASH) {
        // The escaped character, which may be a quote, does not end the string.
        index += 1;
      } else if (code === QUOTE) {
        inString = false;
      }
      continue;
    }
    if (numberLength > 0 ? isNumberPart(code) : isNumberStart(code)) {
      numberLength += 1;
      if (numberLength > MAX_RESPONSE_NUMBER_LENGTH) {
        return `with a number longer than ${MAX_RESPONSE_NUMBER_LENGTH} characters`;
      }
      continue;
    }
    numberLength = 0;
    if (code === QUOTE) {
      inString = true;
    } else if (code === OPEN_BRACE || code === OPEN_BRACKET) {
      depth += 1;
      if (depth > MAX_RESPONSE_NESTING_DEPTH) {
        return `with a body nested deeper than ${MAX_RESPONSE_NESTING_DEPTH} levels`;
      }
    } else if (code === CLOSE_BRACE || code === CLOSE_BRACKET) {
      depth -= 1;
    }
  }
  return undefined;
}

/** A minus sign or a digit, the characters a JSON number starts with. */
function isNumberStart(code: number): boolean {
  return code === MINUS || (code >= DIGIT_0 && code <= DIGIT_9);
}

/** A digit, a sign, a decimal point, or an exponent mark: what a JSON number holds after its first character. */
function isNumberPart(code: number): boolean {
  return (
    (code >= DIGIT_0 && code <= DIGIT_9) ||
    code === MINUS ||
    code === PLUS ||
    code === PERIOD ||
    code === LOWER_E ||
    code === UPPER_E
  );
}

/**
 * Parses a response body, turning every number into a Decimal that keeps the digits as written.
 * Call it only on a body that responseLimitProblem passed.
 */
export function decodeBody(text: string): unknown {
  return JSON.parse(text, reviveNumber as Reviver);
}

function reviveNumber(_key: string, value: unknown, context?: { readonly source?: string }): unknown {
  return typeof value === "number" && context?.source !== undefined ? new Decimal(context.source) : value;
}

/** Writes a plain object whose values are at the level `depth`. */
function encodeEntries(object: object, path: string, depth = ENTRY_LEVEL, ancestors = new Set<object>([object])): string {
  if (Object.getOwnPropertySymbols(object).some((key) => Object.prototype.propertyIsEnumerable.call(object, key))) {
    throw unsendable(path, "has a key that is a symbol, which JSON cannot carry");
  }
  const entries: string[] = [];
  for (const [key, value] of Object.entries(object)) {
    if (value === undefined) {
      continue;
    }
    entries.push(`${JSON.stringify(key)}:${encodeValue(value, `${path}.${key}`, depth, ancestors)}`);
  }
  return `{${entries.join(",")}}`;
}

function encodeValue(given: unknown, path: string, depth: number, ancestors: Set<object>): string {
  // What JSON.stringify does with a Date: write what toJSON returns.
  const value = hasToJSON(given) ? given.toJSON() : given;
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) {
        throw unsendable(path, `is ${value}, which JSON cannot carry`);
      }
      return String(value);
    case "bigint":
      return value.toString();
    case "undefined":
      throw unsendable(path, "is undefined, which JSON cannot carry");
    case "function":
    case "symbol":
      throw unsendable(path, `is a ${typeof value}, which JSON cannot carry`);
    default:
      break;
  }
  if (value === null) {
    return "null";
  }
  if (value instanceof Decimal) {
    return value.text;
  }
  if (json.isRawJSON(value)) {
    // UTF-8 cannot carry an unpaired surrogate, so a string that holds one goes out with an escape.
    return value.rawJSON.isWellFormed() ? value.rawJSON : JSON.stringify(JSON.parse(value.rawJSON));
  }
  if (depth > MAX_DEPTH) {
    throw unsendable(path, `would nest the request body more than ${MAX_DEPTH} levels deep`);
  }
  if (ancestors.has(value as object)) {
    throw unsendable(path, "contains itself, which JSON cannot carry");
  }
  ancestors.add(value as object);
  try {
    return encodeContainer(value as object, path, depth, ancestors);
  } finally {
    ancestors.delete(value as object);
  }
}

function encodeContainer(value: object, path: string, depth: number, ancestors: Set<object>): string {
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const item: unknown = value[index];
      if (!(index in value) || item === undefined) {
        throw unsendable(`${path}[${index}]`, "is missing, which JSON cannot carry");
      }
      items.push(encodeValue(item, `${path}[${index}]`, depth + 1, ancestors));
    }
    return `[${items.join(",")}]`;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    const name = (value as { constructor?: { name?: unknown } }).constructor?.name;
    const kind = typeof name === "string" && CLASS_NAME.test(name) ? `a ${name}` : "an object that is not plain";
    throw unsendable(path, `is ${kind}, which JSON cannot carry as written`);
  }
  return encodeEntries(value, path, depth + 1, ancestors);
}

/** Whether JSON.stringify would write what the value's toJSON method returns in its place. */
function hasToJSON(value: unknown): value is { toJSON(): unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Decimal) &&
    typeof (value as { readonly toJSON?: unknown }).toJSON === "function"
  );
}

/**
 * A TypeError about the value at path, with the path on one line and cut to
 * MAX_KEY_PATH_LENGTH. A path to a value at the depth limit fits when its keys are short, and
 * one long key cannot make the message long.
 */
function unsendable(path: string, problem: string): TypeError {
  // Escaping can make the path several times longer, so only the part that can be shown is
  // escaped. The message is the same as escaping the whole path and then cutting it.
  return new TypeError(`${cut(escaped(path.slice(0, MAX_KEY_PATH_LENGTH + 1)), MAX_KEY_PATH_LENGTH)} ${problem}`);
}
