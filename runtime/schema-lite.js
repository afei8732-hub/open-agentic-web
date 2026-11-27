/**
 * schema-lite — a small, original JSON Schema validator for the subset the
 * agentic web profile uses: type, properties, required, additionalProperties,
 * items, enum, const, numeric and string bounds, pattern, and array bounds.
 *
 * It is deliberately strict about the shapes it understands and rejects unknown
 * keywords so a published network cannot smuggle in an execution hint that the
 * runtime would silently ignore.
 *
 * No dependencies. Browser and Node.
 */

const KNOWN = new Set([
  "$schema",
  "$id",
  "title",
  "description",
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minLength",
  "maxLength",
  "pattern",
  "minItems",
  "maxItems",
  "uniqueItems",
  "default",
  "examples",
]);

/**
 * @param {unknown} schema
 * @param {string} [path]
 * @returns {{valid: boolean, errors: Array<{path: string, message: string}>}}
 */
export function validateSchemaDocument(schema, path = "schema") {
  const errors = [];
  const walk = (node, at) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      errors.push({ path: at, message: "schema must be an object" });
      return;
    }
    for (const key of Object.keys(node)) {
      if (!KNOWN.has(key)) {
        errors.push({ path: at, message: `unsupported schema keyword "${key}"` });
      }
    }
    if (node.properties) {
      if (typeof node.properties !== "object" || Array.isArray(node.properties)) {
        errors.push({ path: `${at}.properties`, message: "properties must be an object" });
      } else {
        for (const [name, child] of Object.entries(node.properties)) walk(child, `${at}.properties.${name}`);
      }
    }
    if (node.items) walk(node.items, `${at}.items`);
    if (node.additionalProperties && typeof node.additionalProperties === "object") {
      walk(node.additionalProperties, `${at}.additionalProperties`);
    }
    if (node.type !== undefined) {
      const types = Array.isArray(node.type) ? node.type : [node.type];
      for (const t of types) {
        if (!["object", "array", "string", "number", "integer", "boolean", "null"].includes(t)) {
          errors.push({ path: at, message: `unknown type "${t}"` });
        }
      }
    }
    if (node.required !== undefined && !Array.isArray(node.required)) {
      errors.push({ path: at, message: "required must be an array of names" });
    }
    if (node.enum !== undefined && !Array.isArray(node.enum)) {
      errors.push({ path: at, message: "enum must be an array" });
    }
    if (node.pattern !== undefined) {
      try {
        new RegExp(node.pattern);
      } catch {
        errors.push({ path: at, message: "pattern is not a valid regular expression" });
      }
    }
  };
  walk(schema, path);
  return { valid: errors.length === 0, errors };
}

/**
 * @param {string} value
 * @returns {string}
 */
function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (Number.isInteger(value)) return "integer";
  return typeof value;
}

/**
 * @param {unknown} type
 * @param {unknown} value
 * @returns {boolean}
 */
function matchesType(type, value) {
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  if (type === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  if (type === "array") return Array.isArray(value);
  return typeof value === type;
}

/**
 * Validate a value against a schema.
 * @param {object} schema
 * @param {unknown} value
 * @param {string} [rootPath]
 * @returns {{valid: boolean, errors: Array<{path: string, message: string}>}}
 */
export function validateValue(schema, value, rootPath = "$") {
  const errors = [];
  const fail = (path, message) => errors.push({ path, message });

  const walk = (node, val, path) => {
    if (!node || typeof node !== "object") return;

    if (node.const !== undefined && JSON.stringify(node.const) !== JSON.stringify(val)) {
      fail(path, `must equal ${JSON.stringify(node.const)}`);
      return;
    }
    if (node.enum && !node.enum.some((option) => JSON.stringify(option) === JSON.stringify(val))) {
      fail(path, `must be one of ${node.enum.map((o) => JSON.stringify(o)).join(", ")}`);
      return;
    }

    if (node.type !== undefined) {
      const types = Array.isArray(node.type) ? node.type : [node.type];
      if (!types.some((t) => matchesType(t, val))) {
        fail(path, `must be ${types.join(" or ")}, got ${typeOf(val)}`);
        return;
      }
    }

    if (typeof val === "string") {
      if (node.minLength !== undefined && val.length < node.minLength) {
        fail(path, `must be at least ${node.minLength} characters`);
      }
      if (node.maxLength !== undefined && val.length > node.maxLength) {
        fail(path, `must be at most ${node.maxLength} characters`);
      }
      if (node.pattern !== undefined && !new RegExp(node.pattern).test(val)) {
        fail(path, `must match ${node.pattern}`);
      }
    }

    if (typeof val === "number") {
      if (node.minimum !== undefined && val < node.minimum) fail(path, `must be >= ${node.minimum}`);
      if (node.maximum !== undefined && val > node.maximum) fail(path, `must be <= ${node.maximum}`);
      if (node.exclusiveMinimum !== undefined && val <= node.exclusiveMinimum) {
        fail(path, `must be > ${node.exclusiveMinimum}`);
      }
      if (node.exclusiveMaximum !== undefined && val >= node.exclusiveMaximum) {
        fail(path, `must be < ${node.exclusiveMaximum}`);
      }
    }

    if (Array.isArray(val)) {
      if (node.minItems !== undefined && val.length < node.minItems) fail(path, `must have at least ${node.minItems} items`);
      if (node.maxItems !== undefined && val.length > node.maxItems) fail(path, `must have at most ${node.maxItems} items`);
      if (node.uniqueItems && new Set(val.map((v) => JSON.stringify(v))).size !== val.length) {
        fail(path, "must not contain duplicate items");
      }
      if (node.items) val.forEach((item, index) => walk(node.items, item, `${path}[${index}]`));
    }

    if (val !== null && typeof val === "object" && !Array.isArray(val)) {
      const props = node.properties || {};
      if (Array.isArray(node.required)) {
        for (const name of node.required) {
          if (!(name in val)) fail(path, `missing required property "${name}"`);
        }
      }
      for (const [key, child] of Object.entries(val)) {
        if (props[key]) {
          walk(props[key], child, `${path}.${key}`);
        } else if (node.additionalProperties === false) {
          fail(path, `unknown property "${key}"`);
        } else if (node.additionalProperties && typeof node.additionalProperties === "object") {
          walk(node.additionalProperties, child, `${path}.${key}`);
        }
      }
    }
  };

  walk(schema, value, rootPath);
  return { valid: errors.length === 0, errors };
}

/**
 * A compact human-readable error string, for tool results the model can read.
 * @param {Array<{path: string, message: string}>} errors
 * @returns {string}
 */
export function describeErrors(errors) {
  return errors.map((e) => `${e.path}: ${e.message}`).join("; ");
}
