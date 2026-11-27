/**
 * hocon-lite — a deliberately small parser for the browser-safe subset of HOCON
 * used by published agent networks.
 *
 * Supported: comments (# and //), optional root braces, quoted or bare keys,
 * "=" or ":" separators, optional commas, quoted strings with the usual
 * escapes, triple-quoted strings, numbers, true/false/null, arrays, objects and
 * bare unquoted scalar values.
 *
 * Refused, with a clear error, because a portable network must not depend on
 * them: include directives, substitutions (${...}), concatenation, and +=.
 * JSON is a valid HOCON document and parses here too, which is how the build
 * step round-trips the published .network.json.
 *
 * No dependencies. Browser and Node.
 */

export class HoconParseError extends Error {
  constructor(message, line, column, snippet) {
    super(`${message} at line ${line}, column ${column}${snippet ? ` (near ${JSON.stringify(snippet)})` : ""}`);
    this.name = "HoconParseError";
    this.line = line;
    this.column = column;
  }
}

class Cursor {
  constructor(source) {
    this.source = source;
    this.i = 0;
    this.line = 1;
    this.column = 1;
  }

  peek(offset = 0) {
    return this.source[this.i + offset];
  }

  eof() {
    return this.i >= this.source.length;
  }

  advance(count = 1) {
    for (let n = 0; n < count; n += 1) {
      if (this.source[this.i] === "\n") {
        this.line += 1;
        this.column = 1;
      } else {
        this.column += 1;
      }
      this.i += 1;
    }
  }

  error(message) {
    return new HoconParseError(message, this.line, this.column, this.source.slice(this.i, this.i + 24));
  }

  skipWhitespaceAndComments() {
    for (;;) {
      const c = this.peek();
      if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === "\uFEFF") {
        this.advance();
        continue;
      }
      if (c === "#") {
        while (!this.eof() && this.peek() !== "\n") this.advance();
        continue;
      }
      if (c === "/" && this.peek(1) === "/") {
        while (!this.eof() && this.peek() !== "\n") this.advance();
        continue;
      }
      return;
    }
  }
}

const BARE_KEY = /[A-Za-z0-9_.\-]/;
const BARE_VALUE = /[A-Za-z0-9_.\-+/:@%]/;

function parseString(cursor, triple) {
  const quote = cursor.peek();
  cursor.advance(triple ? 3 : 1);
  let out = "";
  for (;;) {
    if (cursor.eof()) throw cursor.error("Unterminated string");
    if (triple) {
      if (cursor.peek() === '"' && cursor.peek(1) === '"' && cursor.peek(2) === '"') {
        cursor.advance(3);
        return out;
      }
      out += cursor.peek();
      cursor.advance();
      continue;
    }
    const c = cursor.peek();
    if (c === quote) {
      cursor.advance();
      return out;
    }
    if (c === "\n") throw cursor.error("Newline inside a quoted string");
    if (c === "\\") {
      const next = cursor.peek(1);
      const escapes = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f" };
      if (next === "u") {
        const hex = cursor.source.slice(cursor.i + 2, cursor.i + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw cursor.error("Invalid \\u escape");
        out += String.fromCharCode(parseInt(hex, 16));
        cursor.advance(6);
        continue;
      }
      if (!(next in escapes)) throw cursor.error(`Unsupported escape \\${next}`);
      out += escapes[next];
      cursor.advance(2);
      continue;
    }
    out += c;
    cursor.advance();
  }
}

function parseKey(cursor) {
  const c = cursor.peek();
  if (c === '"') return parseString(cursor, false);
  let key = "";
  while (!cursor.eof() && BARE_KEY.test(cursor.peek())) {
    key += cursor.peek();
    cursor.advance();
  }
  if (!key) throw cursor.error("Expected a key");
  return key;
}

function parseNumber(text) {
  return Number(text);
}

function parseValue(cursor) {
  cursor.skipWhitespaceAndComments();
  if (cursor.eof()) throw cursor.error("Expected a value");
  const c = cursor.peek();

  if (c === '"') {
    const triple = cursor.peek(1) === '"' && cursor.peek(2) === '"';
    return parseString(cursor, triple);
  }
  if (c === "{") return parseObject(cursor, true);
  if (c === "[") return parseArray(cursor);
  if (c === "$" && cursor.peek(1) === "{") throw cursor.error("Substitutions are not portable and are refused");

  let raw = "";
  while (!cursor.eof()) {
    const ch = cursor.peek();
    if (ch === "," || ch === "}" || ch === "]" || ch === "\n" || ch === "#") break;
    if (ch === "/" && cursor.peek(1) === "/") break;
    if (/\s/.test(ch)) {
      // A bare value ends at whitespace; whitespace before a separator is fine.
      const save = { i: cursor.i, line: cursor.line, column: cursor.column };
      cursor.skipWhitespaceAndComments();
      const after = cursor.peek();
      if (after === "," || after === "}" || after === "]" || cursor.eof()) break;
      cursor.i = save.i;
      cursor.line = save.line;
      cursor.column = save.column;
      break;
    }
    if (!BARE_VALUE.test(ch)) throw cursor.error(`Unexpected character ${JSON.stringify(ch)} in a value`);
    raw += ch;
    cursor.advance();
  }
  if (!raw) throw cursor.error("Expected a value");
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null") return null;
  if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(raw)) return parseNumber(raw);
  return raw;
}

function parseArray(cursor) {
  cursor.advance(); // [
  const out = [];
  for (;;) {
    cursor.skipWhitespaceAndComments();
    if (cursor.eof()) throw cursor.error("Unterminated array");
    if (cursor.peek() === "]") {
      cursor.advance();
      return out;
    }
    out.push(parseValue(cursor));
    cursor.skipWhitespaceAndComments();
    if (cursor.peek() === ",") {
      cursor.advance();
      continue;
    }
    if (cursor.peek() === "]") continue;
    if (cursor.eof()) throw cursor.error("Unterminated array");
    throw cursor.error("Expected ',' or ']' in an array");
  }
}

function parseObject(cursor, braced) {
  if (braced) cursor.advance(); // {
  const out = {};
  for (;;) {
    cursor.skipWhitespaceAndComments();
    if (cursor.eof()) {
      if (braced) throw cursor.error("Unterminated object");
      return out;
    }
    if (braced && cursor.peek() === "}") {
      cursor.advance();
      return out;
    }
    const key = parseKey(cursor);
    if (key === "include") throw cursor.error("include directives are not portable and are refused");
    cursor.skipWhitespaceAndComments();
    let sep = cursor.peek();
    if (sep === "+" && cursor.peek(1) === "=") throw cursor.error("+= is not portable and is refused");
    if (sep === "=" || sep === ":") {
      cursor.advance();
    } else if (sep === "{") {
      // HOCON allows `key { ... }`.
    } else {
      throw cursor.error(`Expected '=' or ':' after key "${key}"`);
    }
    const value = parseValue(cursor);
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      throw cursor.error(`Duplicate key "${key}"`);
    }
    out[key] = value;
    cursor.skipWhitespaceAndComments();
    if (cursor.peek() === ",") {
      cursor.advance();
      continue;
    }
    if (braced && cursor.peek() === "}") continue;
    if (!braced && cursor.eof()) return out;
  }
}

/**
 * Parse a HOCON subset document.
 * @param {string} source
 * @returns {object}
 */
export function parseHocon(source) {
  const cursor = new Cursor(String(source));
  cursor.skipWhitespaceAndComments();
  if (cursor.eof()) throw new HoconParseError("Empty document", cursor.line, cursor.column);
  const value = cursor.peek() === "{" ? parseObject(cursor, true) : parseObject(cursor, false);
  cursor.skipWhitespaceAndComments();
  if (!cursor.eof()) throw cursor.error("Trailing content after the root object");
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new HoconParseError("The root must be an object", cursor.line, cursor.column);
  }
  return value;
}

/**
 * Resolve the single-level string placeholders used by published networks.
 * Replacements never expand another placeholder, so a peer cannot inject a
 * second round of substitutions.
 * @param {unknown} node
 * @param {Record<string, string>} replacements
 * @returns {unknown}
 */
export function resolveStrings(node, replacements = {}) {
  if (typeof node === "string") {
    return node.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name) =>
      Object.prototype.hasOwnProperty.call(replacements, name) ? String(replacements[name]) : match,
    );
  }
  if (Array.isArray(node)) return node.map((child) => resolveStrings(child, replacements));
  if (node && typeof node === "object") {
    const out = {};
    for (const [key, value] of Object.entries(node)) out[key] = resolveStrings(value, replacements);
    return out;
  }
  return node;
}
