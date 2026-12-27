// The message contract: the prefix, the error kind, JSON at the boundary.

export const PREFIX = "veta";

export const KNOWN_KINDS = new Set(
  ["ask", "answer", "outcome", "error", "journal", "pending"].map((kind) => `${PREFIX}.${kind}`)
);

export class VetaError extends Error {
  // .message is the veta.error dict the CLI would print, as in the Python twin.
  constructor(message) {
    super(message.error);
    this.message = message;
  }
}

export function error(text, askId = null) {
  const message = { schema: `${PREFIX}.error`, error: text };
  if (askId !== null) message.ask_id = askId;
  return message;
}

export function kindError(schema, expected, askId = null) {
  if (KNOWN_KINDS.has(schema)) return error(`expected ${expected}, got ${schema}`, askId);
  return error(`unknown kind: ${schema}`, askId);
}

const INTEGER_LITERAL = /^-?(0|[1-9][0-9]*)$/;
const TWO_POW_53 = 2n ** 53n;

export function parseJson(line) {
  // context.source (node 22+) keeps the literal: an integer beyond 2^53 would
  // otherwise round silently into a double. Python refuses it when hashing.
  return JSON.parse(line, (key, value, context) => {
    const source = context?.source;
    if (typeof value === "number" && source !== undefined && INTEGER_LITERAL.test(source)) {
      const big = BigInt(source);
      if (big > TWO_POW_53 || big < -TWO_POW_53) {
        throw new SyntaxError(`integer beyond 2^53, not an IEEE-754 double: ${source}`);
      }
    }
    return value;
  });
}