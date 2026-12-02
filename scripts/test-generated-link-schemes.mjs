import assert from "node:assert/strict";
import { generatePageHtml } from "../src/reconstruction/generation/project-generator.js";

const makePage = (href) => generatePageHtml(
  { url: "https://authorized.example.test/", pageId: "scheme-fixture" },
  { children: [{ tag: "a", _elementIndex: 1, href, text: "Captured link", children: [] }] },
  {
    routeFileMap: new Map(),
    assetByIndex: new Map(),
    interactionsByIndex: new Map(),
    streamByIndex: new Map(),
    hasStreams: false,
  },
);

let checks = 0;
function check(name, assertion) {
  try {
    assertion();
  } catch (error) {
    throw new Error(`${name}: ${error.message}`, { cause: error });
  }
  checks++;
  console.log(`  PASS ${name}`);
}

for (const href of [
  "javascript:alert(document.domain)",
  "JaVaScRiPt:alert(1)",
  "java\nscript:alert(1)",
  "data:text/html,<script>alert(1)</script>",
  "vbscript:msgbox(1)",
  "file:///C:/Windows/win.ini",
]) {
  check(`blocks executable or local-resource URL scheme: ${JSON.stringify(href)}`, () => {
    const html = makePage(href);
    assert.match(html, /<a class="cx-1" href="#">Captured link<\/a>/);
    assert.doesNotMatch(html, /href="(?:javascript|data|vbscript|file):/i);
  });
}

for (const href of [
  "/pricing?plan=pro",
  "#terms",
  "https://docs.example.test/guide",
  "mailto:support@example.test",
  "tel:123",
]) {
  check(`preserves supported navigation URL: ${href}`, () => {
    const html = makePage(href);
    assert.ok(html.includes(`href="${href}"`), html);
  });
}

console.log(`PASS: ${checks}/${checks} generated-link scheme checks`);
