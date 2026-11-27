import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { validateSchemaDocument, validateValue, describeErrors } from "../runtime/schema-lite.js";
import { parseHocon, resolveStrings, HoconParseError } from "../runtime/hocon-lite.js";

const root = new URL("../", import.meta.url);

test("schema-lite accepts a strict object schema and rejects unknown keywords", () => {
  const schema = {
    type: "object",
    properties: {
      skus: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 3 },
      skill: { type: "string", enum: ["first_time", "confident"] },
      count: { type: "integer", minimum: 1 },
    },
    required: ["skus"],
    additionalProperties: false,
  };
  assert.equal(validateSchemaDocument(schema).errors.length, 0);
  assert.equal(validateValue(schema, { skus: ["A-1"], skill: "confident", count: 2 }).valid, true);

  const unknown = structuredClone(schema);
  unknown.properties.skus.items["x-exec"] = "rm -rf /";
  const check = validateSchemaDocument(unknown);
  assert.equal(check.errors.length > 0, true);
  assert.match(describeErrors(check.errors), /unsupported schema keyword "x-exec"/);
});

test("schema-lite reports required, type, enum, minimum and additional properties", () => {
  const schema = {
    type: "object",
    properties: { name: { type: "string", minLength: 2 }, level: { type: "string", enum: ["a", "b"] } },
    required: ["name"],
    additionalProperties: false,
  };
  const result = validateValue(schema, { name: "x", level: "c", extra: 1 });
  assert.equal(result.valid, false);
  const text = describeErrors(result.errors);
  assert.match(text, /at least 2 characters/);
  assert.match(text, /one of/);
  assert.match(text, /unknown property "extra"/);
});

test("schema-lite refuses a boolean schema and an unresolvable $ref", () => {
  assert.equal(validateSchemaDocument(true).errors.length, 1);
  const ref = validateSchemaDocument({ type: "object", properties: { a: { $ref: "#/nope" } } });
  assert.equal(ref.errors.length, 1);
  assert.match(ref.errors[0].message, /\$ref/);
});

test("hocon-lite parses the authored network in the portable subset", async () => {
  const source = await readFile(new URL("networks/benchlight.hocon", root), "utf8");
  const tree = parseHocon(source);
  assert.equal(tree.tools.length, 5);
  assert.equal(tree.tools[0].name, "bench_concierge");
  assert.deepEqual(tree.tools[0].tools, ["fault_triage", "bench_planner", "shelf_keeper", "bench_scribe"]);
  assert.equal(tree.tools[3].tools[0].network, "partshare");
});

test("hocon-lite refuses includes and substitutions instead of guessing", () => {
  assert.throws(() => parseHocon('include "other.conf"'), HoconParseError);
  assert.throws(() => parseHocon('{ a = ${b} }'), HoconParseError);
  assert.throws(() => parseHocon('{ a += 1 }'), HoconParseError);
});

test("the published JSON is exactly the resolved authored source", async () => {
  const source = await readFile(new URL("networks/benchlight.hocon", root), "utf8");
  const published = await readFile(new URL("networks/benchlight.network.json", root), "utf8");
  const resolved = resolveStrings(parseHocon(source), {});
  assert.equal(published, `${JSON.stringify(resolved, null, 2)}\n`);
  // JSON is valid HOCON; the published file parses back to the same tree.
  assert.deepEqual(parseHocon(published), resolved);
});
