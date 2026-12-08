import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { parseInstructions, buildBlueprint } from "../src/reconstruction/blueprint.js";
import { summarizeFidelity } from "../src/reconstruction/visual-acceptance.js";

const seed = Number(process.env.PROPERTY_SEED || 20261207);
const numRuns = Number(process.env.PROPERTY_RUNS || 1000);
let properties = 0;
function property(arbitrary, predicate) {
  fc.assert(fc.property(arbitrary, predicate), { seed, numRuns, verbose: true });
  properties++;
}
const noun = fc.stringMatching(/^[a-z]{1,18}$/).filter(s => !/only|just|sirf|skip|exclude|without|ignore/.test(s));
property(fc.tuple(noun, noun, fc.boolean()), ([include, exclude, reverse]) => {
  const positive = `only ${include}`, negative = `without ${exclude}`;
  const text = reverse ? `${negative} and ${positive}` : `${positive} and ${negative}`;
  const result = parseInstructions(text);
  assert.deepEqual(result.scope.include, [positive]);
  assert.deepEqual(result.scope.exclude, [negative]);
  assert.deepEqual(parseInstructions(text), result);
  assert.deepEqual(parseInstructions(`  ${text}  `), result);
});
property(fc.array(noun, { minLength: 1, maxLength: 20 }), names => {
  const result = parseInstructions(names.map(name => `only ${name}; skip ${name}`).join("\n"));
  assert.deepEqual(result.scope.include, names.map(name => `only ${name}`));
  assert.deepEqual(result.scope.exclude, names.map(name => `skip ${name}`));
});
property(fc.integer({ min: 161, max: 1000 }), size => {
  const result = parseInstructions(`only ${"x".repeat(size)}; skip ${"y".repeat(size)}; ${"z".repeat(size)}`);
  for (const values of Object.values(result.scope)) for (const value of values) assert.equal(value.length, 160);
});
for (const text of ["unjust layout", "onlyish banner", "skipper navigation", "excludeable styles", "withoutness"]) {
  assert.equal(parseInstructions(text).applied, false);
}

const context = { pageId: "p1", file: "index.html", viewport: "desktop", width: 1440, height: 900 };
function evidence(size = 10, mismatched = 1) {
  return {
    pixel: { diffPct: 2, similarityPct: 98, meanDelta: 1 },
    screenshotDims: { original: { w: 1440, h: 900 }, clone: { w: 1440, h: 900 } },
    geometry: {
      matched: size, paired: size, mismatched, meanErrorPx: mismatched ? 20 : 0, maxErrorPx: mismatched ? 20 : 0,
      deltas: Array.from({ length: size }, (_, i) => ({ i, tag: "div", cls: "fixture", dx: i < mismatched ? 20 : 0, dy: 0, dw: 0, dh: 0, errorPx: i < mismatched ? 20 : 0, rect: { x: i * 30, y: 0, w: 20, h: 20 } })),
    },
    pairing: { ambiguous: 0, unresolved: [] },
    typography: { compared: size, fieldsCompared: size * 2, mismatchCount: 0 },
    color: { fieldsCompared: size * 2, mismatchCount: 0 },
    missing: { count: 0, elements: [] }, extra: { count: 0, elements: [] },
  };
}
property(fc.integer({ min: 1, max: 100 }), size => {
  const value = evidence(size, 0), copy = structuredClone(value);
  assert.equal(summarizeFidelity(value, context).passed, true);
  assert.deepEqual(value, copy);
  delete value.typography; delete value.color;
  const report = summarizeFidelity(value, context);
  assert.equal(report.passed, true);
  assert.equal(report.color.compared, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(report)), report);
});
property(fc.double({ min: 1, max: 100000, noNaN: true }), delta => {
  const value = evidence(10, 0); value.geometry.deltas[0].dx = delta;
  assert.equal(summarizeFidelity(value, context).passed, false, "reported geometry error must agree with measured deltas");
});
property(fc.integer({ min: 1, max: 9 }), index => {
  const value = evidence(10, 0); value.geometry.deltas[index].i = value.geometry.deltas[0].i;
  assert.equal(summarizeFidelity(value, context).passed, false, "repeated source identities cannot fill compared-pair counts");
});
property(fc.integer({ min: 0, max: 100000 }), offset => {
  const value = evidence(10, 0); value.geometry.deltas.forEach((delta, index) => { delta.i = offset + index * 3; });
  assert.equal(summarizeFidelity(value, context).passed, true, "source IDs may be sparse and exceed the pair count");
});
const invalidNumber = fc.oneof(fc.double({ max: -Number.MIN_VALUE, noNaN: true }), fc.constantFrom(NaN, Infinity, -Infinity, null, "1", Number.MAX_SAFE_INTEGER + 1));
property(fc.tuple(invalidNumber, fc.constantFrom("paired", "matched", "mismatched")), ([invalid, field]) => {
  const value = evidence(); value.geometry[field] = invalid;
  assert.equal(summarizeFidelity(value, context).passed, false);
});
property(fc.tuple(invalidNumber, fc.constantFrom("compared", "fieldsCompared", "mismatchCount")), ([invalid, field]) => {
  const value = evidence(); value.typography[field] = invalid;
  assert.equal(summarizeFidelity(value, context).passed, false);
});
property(fc.tuple(invalidNumber, fc.constantFrom("fieldsCompared", "mismatchCount")), ([invalid, field]) => {
  const value = evidence(); value.color[field] = invalid;
  assert.equal(summarizeFidelity(value, context).passed, false);
});
property(fc.integer({ min: 1, max: 1000 }), count => {
  const value = evidence(); value.pairing.unresolved = Array.from({ length: count }, () => ({ i: 1, candidates: 2 }));
  assert.equal(summarizeFidelity(value, context).passed, false);
});
for (const mutate of [
  value => { value.pixel.diffPct = -1; },
  value => { value.pixel.meanDelta = Infinity; },
  value => { value.geometry.paired = 0.5; },
  value => { value.geometry.matched = 9; },
  value => { value.geometry.mismatched = 11; },
  value => { value.geometry.deltas.pop(); },
  value => { value.missing = { count: 1, elements: [null] }; },
  value => { value.color.fieldsCompared = 0; value.color.mismatchCount = 1; },
  value => { value.typography.fieldsCompared = 0; value.typography.mismatchCount = 1; },
  value => { value.pairing.ambiguous = -1; },
]) {
  const value = evidence(); mutate(value); assert.equal(summarizeFidelity(value, context).passed, false);
}
assert.equal(summarizeFidelity(evidence(10, 3), context).passed, true);
assert.equal(summarizeFidelity(evidence(10, 4), context).passed, false);

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ablation-regression-"));
try {
  fs.writeFileSync(path.join(temp, "manifest.json"), JSON.stringify({ jobId: "fixture", pages: [] }));
  const result = buildBlueprint(temp, { instructions: "only main without footer" });
  assert.equal(result.ok, true);
  const disk = JSON.parse(fs.readFileSync(path.join(temp, "blueprint.json")));
  assert.deepEqual(disk, JSON.parse(JSON.stringify(result.blueprint)));
  assert.deepEqual(disk.instructions.scope.include, ["only main"]);
  assert.deepEqual(disk.instructions.scope.exclude, ["without footer"]);
} finally { fs.rmSync(temp, { recursive: true, force: true }); }
console.log(JSON.stringify({ passed: true, properties, seed, numRuns }));
