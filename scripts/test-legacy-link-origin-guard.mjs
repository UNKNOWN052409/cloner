#!/usr/bin/env node
import { rewriteHtml } from "../src/assets.js";

const checks = [];
function check(name, passed, detail = "") {
  checks.push({ name, passed: Boolean(passed), detail });
  console.log(`${passed ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

const sourceOrigin = "https://example.com";
const pageUrl = `${sourceOrigin}/pricing`;
const input = `<!doctype html><html><body>
  <a id="lookalike-host" href="https://example.com.attacker.invalid/collect">lookalike host</a>
  <a id="userinfo-host" href="https://example.com@attacker.invalid/collect">userinfo host</a>
  <a id="other-origin" href="https://attacker.invalid/collect">other origin</a>
  <a id="relative" href="/about">same-origin route</a>
  <a id="mailto" href="mailto:team@example.com">email</a>
  <a id="tel" href="tel:+15551234567">phone</a>
  <a id="fragment" href="#details">fragment</a>
  <a id="javascript" href="javascript:window.__unsafeLinkRan=true">unsafe scheme</a>
  <a id="data" href="data:text/html,<script>parent.__unsafeDataRan=true</script>">data URL</a>
</body></html>`;
const output = rewriteHtml(input, pageUrl, new Map(), sourceOrigin);

check(
  "same-site routes retain their captured navigation",
  output.includes('id="relative" href="/about"') &&
    output.includes('id="fragment" href="#details"'),
);
check(
  "mail and telephone links retain supported navigation schemes",
  output.includes('id="mailto" href="mailto:team@example.com"') &&
    output.includes('id="tel" href="tel:+15551234567"'),
);
check(
  "external links with lookalike hosts or userinfo are neutralized",
  output.includes('id="lookalike-host" href="#"') &&
    output.includes('id="userinfo-host" href="#"') &&
    output.includes('id="other-origin" href="#"'),
  output.match(/id="(?:lookalike-host|userinfo-host|other-origin)" href="[^"]*"/g)?.join(", ") || "",
);
check(
  "executable and data navigation schemes are neutralized",
  output.includes('id="javascript" href="#"') &&
    output.includes('id="data" href="#"'),
);

const failed = checks.filter((result) => !result.passed);
console.log(`\nRESULT: ${failed.length ? `FAIL (${failed.length}/${checks.length} failed)` : `PASS (${checks.length} checks passed)`}`);
if (failed.length) process.exitCode = 1;
