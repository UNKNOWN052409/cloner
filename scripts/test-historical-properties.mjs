import assert from "node:assert/strict";
import fc from "fast-check";
import { structureOf, flattenNumericStructure, sanitizeUrl, stableStringify } from "../src/exploration/websocket-session-capture.js";
import { normalizeColor } from "../src/reconstruction/visual-fidelity-analyzer.js";
import { isQueryVariantOf, isSameOriginRoute } from "../src/exploration/route-discovery.js";

const seed = Number(process.env.PROPERTY_SEED || 20261207);
const numRuns = Number(process.env.PROPERTY_RUNS || 1000);
let properties = 0;
function property(arbitrary, predicate) {
  fc.assert(fc.property(arbitrary, predicate), { seed, numRuns, verbose: true });
  properties++;
}

property(fc.array(fc.integer({ min: -100000, max: 100000 }), { minLength: 1, maxLength: 60 }), (numbers) => {
  const shape = structureOf("quote," + numbers.join(","));
  assert.equal(shape.t, "text-numbers");
  assert.deepEqual(Object.values(flattenNumericStructure(shape)), numbers.slice(0, 32));
});
property(fc.integer({ min: 309, max: 800 }), (digits) => {
  const captured = flattenNumericStructure(structureOf("quote," + "9".repeat(digits)));
  assert.ok(Object.values(captured).every(Number.isFinite), "nonfinite stream values cannot be replayed as JSON numbers");
});
property(fc.array(fc.oneof(fc.double(), fc.constant(NaN), fc.constant(Infinity), fc.constant(-Infinity))), (values) => {
  assert.ok(Object.values(flattenNumericStructure({ t: "text-numbers", v: values })).every(Number.isFinite));
});
property(fc.tuple(fc.constantFrom("password", "api_key", "token", "authorization", "cookie"), fc.jsonValue()), ([key, value]) => {
  const shape = structureOf(JSON.stringify({ envelope: { [key]: value, price: 12 } }));
  assert.deepEqual(shape.f.envelope.f[key], { t: "redacted-credential" });
  assert.deepEqual(flattenNumericStructure(shape), { "envelope.price": 12 });
});
property(fc.tuple(fc.constantFrom("__proto__", "constructor", "prototype", "toString", "price"), fc.integer()), ([key, value]) => {
  const input = Object.fromEntries([[key, value]]);
  const shape = structureOf(JSON.stringify(input));
  assert.ok(Object.hasOwn(shape.f, key), "JSON keys must remain own properties in captured shapes");
  const flat = flattenNumericStructure(shape);
  assert.ok(Object.hasOwn(flat, key), "flattening cannot discard prototype-like numeric field names");
  assert.equal(flat[key], value);
});
property(fc.string(), (secret) => {
  const u = new URL("wss://feed.example.test/quotes");
  u.username = "user"; u.password = secret; u.searchParams.set("token", secret); u.hash = secret;
  assert.equal(sanitizeUrl(u.href), "wss://feed.example.test/quotes?token=<redacted>");
});
property(fc.tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 })), ([r, g, b]) => {
  assert.equal(normalizeColor(`rgba(${r}, ${g}, ${b}, 0)`), null);
  assert.equal(normalizeColor(`rgba(${r}, ${g}, ${b}, 0%)`), null);
  const hex = [r, g, b].map((channel) => channel.toString(16).padStart(2, "0")).join("");
  assert.equal(normalizeColor("#" + hex + "00"), null);
  assert.equal(normalizeColor(`rgb(${r}, ${g}, ${b})`), "#" + hex);
});
property(fc.tuple(fc.stringMatching(/^[a-z]{1,16}$/), fc.string(), fc.string()), ([route, first, second]) => {
  const a = new URL(route, "https://site.example.test/");
  const b = new URL(a);
  a.searchParams.set("q", first); b.searchParams.set("q", second);
  assert.equal(isQueryVariantOf(a.href, b.href), a.search !== b.search);
  assert.equal(isQueryVariantOf(a.href, b.href), isQueryVariantOf(b.href, a.href));
  assert.equal(isSameOriginRoute(a.href, "/" + route), true);
  assert.equal(isSameOriginRoute(a.href, "https://other.example.test/" + route), false);
});
property(fc.dictionary(fc.stringMatching(/^[a-z]{1,12}$/), fc.jsonValue()), (object) => {
  const reversed = Object.fromEntries(Object.entries(object).reverse());
  assert.equal(stableStringify(object), stableStringify(reversed));
});
console.log(JSON.stringify({ passed: true, properties, seed, numRuns }));
