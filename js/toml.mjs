// A TOML 1.0 subset parser: what the configuration, point files and conformance
// scenarios use. No packages; the twin of Python's tomllib for this subset.
// Supported: comments, tables, quoted/dotted keys, arrays of tables, basic and
// literal strings (single and multiline), integers with underscores, floats,
// booleans, arrays (multiline, trailing comma), inline tables.
// Refused: dates/times, hex/octal/binary integers, inf/nan, integers beyond 2^53,
// duplicate keys/tables, and anything else, with "unsupported TOML: ...".

export class TomlError extends Error {}

const BARE_KEY = /^[A-Za-z0-9_-]+$/;
const INTEGER = /^[+-]?(0|[1-9](_?[0-9])*)$/;
const FLOAT = /^[+-]?(0|[1-9](_?[0-9])*)(\.[0-9](_?[0-9])*)?([eE][+-]?[0-9](_?[0-9])*)?$/;
const TWO_POW_53 = 2 ** 53;

export function parseToml(text) {
  let pos = 0;
  const root = {};
  const explicit = new Set(); // table paths declared by a [header]
  const defined = new Set(); // table paths defined by dotted keys or inline tables
  const leaves = new Set(); // paths assigned a value
  const arrayTables = new Set(); // paths declared by [[header]]
  const closed = new WeakSet(); // inline table objects, never extendable
  let current = root;
  let currentPath = [];

  const fail = (message) => {
    const line = text.slice(0, pos).split("\n").length;
    throw new TomlError(`${message} at line ${line}`);
  };
  const peek = () => text[pos];
  const eof = () => pos >= text.length;
  const pathKey = (parts) => parts.join("\u0000");

  function skipSpaces() {
    while (!eof() && (peek() === " " || peek() === "\t")) pos++;
  }

  function skipComment() {
    if (peek() === "#") while (!eof() && peek() !== "\n") pos++;
  }

  function skipBlank() {
    for (;;) {
      while (!eof() && " \t\r\n".includes(peek())) pos++;
      if (peek() === "#") {
        skipComment();
        continue;
      }
      return;
    }
  }

  function endOfLine() {
    skipSpaces();
    skipComment();
    if (eof()) return;
    if (peek() === "\r") pos++;
    if (peek() !== "\n") fail("unsupported TOML: expected end of line");
    pos++;
  }

  function parseKeyPart() {
    if (peek() === '"' || peek() === "'") return parseString();
    const start = pos;
    while (!eof() && /[A-Za-z0-9_-]/.test(peek())) pos++;
    const raw = text.slice(start, pos);
    if (!BARE_KEY.test(raw)) fail("unsupported TOML: expected a key");
    return raw;
  }

  function parseKeyPath() {
    const parts = [parseKeyPart()];
    for (;;) {
      skipSpaces();
      if (peek() !== ".") return parts;
      pos++;
      skipSpaces();
      parts.push(parseKeyPart());
    }
  }

  function parseEscape(multiline) {
    pos++; // backslash
    const c = peek();
    const simple = { '"': '"', "\\": "\\", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
    if (Object.hasOwn(simple, c)) {
      pos++;
      return simple[c];
    }
    if (c === "u" || c === "U") {
      const width = c === "u" ? 4 : 8;
      pos++;
      const hex = text.slice(pos, pos + width);
      if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== width) fail("unsupported TOML: bad unicode escape");
      pos += width;
      const code = parseInt(hex, 16);
      if (code > 0x10ffff) fail("unsupported TOML: unicode escape out of range");
      return String.fromCodePoint(code);
    }
    if (multiline && (c === "\n" || c === " " || c === "\t" || c === "\r")) {
      // Line-ending backslash: trim it and all following whitespace.
      while (!eof() && " \t\r\n".includes(peek())) pos++;
      return "";
    }
    fail(`unsupported TOML: bad escape \\${c ?? ""}`);
  }

  function parseBasicString() {
    pos++; // opening quote
    let out = "";
    for (;;) {
      if (eof()) fail("unsupported TOML: unterminated string");
      const c = peek();
      if (c === '"') {
        pos++;
        return out;
      }
      if (c === "\n") fail("unsupported TOML: newline in a single-line string");
      if (c === "\\") {
        out += parseEscape(false);
        continue;
      }
      if (c.charCodeAt(0) < 0x20 && c !== "\t") fail("unsupported TOML: control character in string");
      out += c;
      pos++;
    }
  }

  function parseLiteralString() {
    pos++; // opening quote
    let out = "";
    for (;;) {
      if (eof()) fail("unsupported TOML: unterminated string");
      const c = peek();
      if (c === "'") {
        pos++;
        return out;
      }
      if (c === "\n") fail("unsupported TOML: newline in a single-line string");
      if (c.charCodeAt(0) < 0x20 && c !== "\t") fail("unsupported TOML: control character in string");
      out += c;
      pos++;
    }
  }

  function parseMultiline(quote) {
    pos += 3;
    if (peek() === "\r") pos++;
    if (peek() === "\n") pos++; // the first newline is trimmed
    const basic = quote === '"';
    let out = "";
    for (;;) {
      if (eof()) fail("unsupported TOML: unterminated multiline string");
      const c = peek();
      if (c === quote) {
        let run = 0;
        while (text[pos + run] === quote) run++;
        if (run >= 3) {
          if (run > 5) fail("unsupported TOML: too many quotes at string end");
          pos += run;
          return out + quote.repeat(run - 3);
        }
        out += quote.repeat(run);
        pos += run;
        continue;
      }
      if (basic && c === "\\") {
        out += parseEscape(true);
        continue;
      }
      if (c.charCodeAt(0) < 0x20 && c !== "\t" && c !== "\n" && c !== "\r") {
        fail("unsupported TOML: control character in string");
      }
      out += c;
      pos++;
    }
  }

  function parseString() {
    const quote = peek();
    if (text.startsWith(quote.repeat(3), pos)) return parseMultiline(quote);
    return quote === '"' ? parseBasicString() : parseLiteralString();
  }

  function parseArray() {
    pos++; // [
    const items = [];
    for (;;) {
      skipBlank();
      if (peek() === "]") {
        pos++;
        return items;
      }
      if (eof()) fail("unsupported TOML: unterminated array");
      items.push(parseValue());
      skipBlank();
      if (peek() === ",") {
        pos++;
        continue;
      }
      if (peek() === "]") {
        pos++;
        return items;
      }
      fail("unsupported TOML: expected ',' or ']' in array");
    }
  }

  function parseInlineTable() {
    pos++; // {
    const table = {};
    closed.add(table);
    skipSpaces();
    if (peek() === "}") {
      pos++;
      return table;
    }
    for (;;) {
      skipSpaces();
      const parts = parseKeyPath();
      skipSpaces();
      if (peek() !== "=") fail("unsupported TOML: expected '=' in inline table");
      pos++;
      skipSpaces();
      const value = parseValue();
      assignInto(table, parts, value, [], false);
      skipSpaces();
      if (peek() === ",") {
        pos++;
        continue;
      }
      if (peek() === "}") {
        pos++;
        return table;
      }
      fail("unsupported TOML: expected ',' or '}' in inline table (no newlines, no trailing comma)");
    }
  }

  function assignInto(table, parts, value, basePath, track = true) {
    let cur = table;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      const full = pathKey([...basePath, ...parts.slice(0, i + 1)]);
      if (!Object.hasOwn(cur, part)) {
        cur[part] = {};
        if (track) defined.add(full);
      } else if (typeof cur[part] !== "object" || cur[part] === null || Array.isArray(cur[part]) || closed.has(cur[part])) {
        fail(`unsupported TOML: cannot extend '${parts.slice(0, i + 1).join(".")}'`);
      }
      cur = cur[part];
    }
    const last = parts[parts.length - 1];
    if (Object.hasOwn(cur, last)) fail(`unsupported TOML: duplicate key '${parts.join(".")}'`);
    cur[last] = value;
    if (track) {
      leaves.add(pathKey([...basePath, ...parts]));
      if (value !== null && typeof value === "object" && !Array.isArray(value) && closed.has(value)) {
        defined.add(pathKey([...basePath, ...parts]));
      }
    }
  }

  function parseNumberOrRefuse() {
    const start = pos;
    while (!eof() && !" \t\r\n,]}#".includes(peek())) pos++;
    const raw = text.slice(start, pos);
    if (raw === "") fail("unsupported TOML: expected a value");
    if (/^\d{4}-\d{2}-\d{2}/.test(raw) || /^\d{2}:\d{2}/.test(raw)) {
      fail(`unsupported TOML: dates and times are outside the subset: ${raw}`);
    }
    if (/^[+-]?(inf|nan)$/.test(raw)) fail(`unsupported TOML: inf and nan are refused: ${raw}`);
    if (/^[+-]?0[xob]/.test(raw)) fail(`unsupported TOML: hex/octal/binary integers are outside the subset: ${raw}`);
    const clean = raw.replaceAll("_", "");
    if (INTEGER.test(raw)) {
      const big = BigInt(clean.replace(/^\+/, ""));
      if (big > BigInt(TWO_POW_53) || big < -BigInt(TWO_POW_53)) {
        fail(`unsupported TOML: integer beyond 2^53: ${raw}`);
      }
      return Number(clean);
    }
    if (FLOAT.test(raw) && /[.eE]/.test(raw)) {
      const value = Number(clean);
      if (!Number.isFinite(value)) fail(`unsupported TOML: float out of range: ${raw}`);
      return value;
    }
    fail(`unsupported TOML: ${raw}`);
  }

  function parseValue() {
    const c = peek();
    if (c === '"' || c === "'") return parseString();
    if (c === "[") return parseArray();
    if (c === "{") return parseInlineTable();
    if (text.startsWith("true", pos)) {
      pos += 4;
      return true;
    }
    if (text.startsWith("false", pos)) {
      pos += 5;
      return false;
    }
    return parseNumberOrRefuse();
  }

  function tableHeader() {
    pos++; // [
    const isArray = peek() === "[";
    if (isArray) pos++;
    skipSpaces();
    const parts = parseKeyPath();
    skipSpaces();
    if (peek() !== "]") fail("unsupported TOML: expected ']'");
    pos++;
    if (isArray) {
      if (peek() !== "]") fail("unsupported TOML: expected ']]'");
      pos++;
    }
    endOfLine();

    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      if (!Object.hasOwn(cur, part)) {
        cur[part] = {};
      } else if (Array.isArray(cur[part])) {
        if (!arrayTables.has(pathKey(parts.slice(0, i + 1)))) fail("unsupported TOML: cannot extend a static array");
        cur = cur[part][cur[part].length - 1];
        continue;
      } else if (typeof cur[part] !== "object" || cur[part] === null || closed.has(cur[part])) {
        fail(`unsupported TOML: cannot redefine '${parts.slice(0, i + 1).join(".")}'`);
      }
      cur = cur[part];
    }
    const last = parts[parts.length - 1];
    const full = pathKey(parts);
    if (isArray) {
      if (!Object.hasOwn(cur, last)) {
        cur[last] = [];
        arrayTables.add(full);
      } else if (!arrayTables.has(full)) {
        fail(`unsupported TOML: '${parts.join(".")}' is not an array of tables`);
      }
      const table = {};
      cur[last].push(table);
      current = table;
      currentPath = parts;
      return;
    }
    if (explicit.has(full) || defined.has(full) || leaves.has(full)) {
      fail(`unsupported TOML: duplicate table '${parts.join(".")}'`);
    }
    if (Object.hasOwn(cur, last)) {
      if (typeof cur[last] !== "object" || cur[last] === null || Array.isArray(cur[last]) || closed.has(cur[last])) {
        fail(`unsupported TOML: cannot redefine '${parts.join(".")}'`);
      }
    } else {
      cur[last] = {};
    }
    explicit.add(full);
    current = cur[last];
    currentPath = parts;
  }

  function keyValue() {
    const parts = parseKeyPath();
    skipSpaces();
    if (peek() !== "=") fail("unsupported TOML: expected '='");
    pos++;
    skipSpaces();
    const value = parseValue();
    assignInto(current, parts, value, currentPath);
    endOfLine();
  }

  for (;;) {
    skipBlank();
    if (eof()) break;
    if (peek() === "[") tableHeader();
    else keyValue();
  }
  return root;
}