// Generate a starter shell selected from detected framework metadata, measured
// design tokens, and captured interaction evidence. The scaffold documents
// detected components but does not port the source application or implement its
// behavior; the generated website remains the separate frontend reconstruction.
// Usage: node scripts/gen-scaffold.mjs <runDir>
import fs from "node:fs";
import path from "node:path";

const runDir = path.resolve(process.argv[2] || "");
const meta = JSON.parse(fs.readFileSync(path.join(runDir, "clone.json"), "utf8"));
const tokens = JSON.parse(fs.readFileSync(path.join(runDir, "design-tokens.json"), "utf8"));
let exploration = null;
try { exploration = JSON.parse(fs.readFileSync(path.join(runDir, "exploration.json"), "utf8")); } catch {}
const stack = meta.stack || { framework: "unknown" };
const fw = String(stack.framework || "").toLowerCase();
const isVue = fw.includes("vue") || fw.includes("nuxt");
const isReact = !isVue && (fw.includes("react") || fw.includes("next"));
const outDir = path.join(runDir, "scaffold");
const slug = String(meta.finalUrl || "app").replace(/^https?:\/\//, "").replace(/[^a-z0-9]+/gi, "-").slice(0, 30) || "app";
const comp = (value) => {
  const words = String(value ?? "").match(/[a-zA-Z0-9]+/g) || [];
  const identifier = words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join("");
  return (identifier || "Panel").replace(/^[0-9]/, "X$&");
};
const textValue = (value, maxLength = 512) => String(value ?? "")
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .slice(0, maxLength);
const htmlText = (value) => textValue(value)
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;");
const markdownText = (value) => textValue(value, 240)
  .replace(/\\/g, "\\\\")
  .replace(/([`*_{}\[\]()#+.!|>~-])/g, "\\$1")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;");
const jsxText = (value) => htmlText(value)
  .replace(/\{/g, "&#123;")
  .replace(/\}/g, "&#125;");
const safeCssValue = (value, fallback) => {
  const text = String(value ?? "").trim();
  if (
    !text ||
    text.length > 240 ||
    /[;\u0000-\u001f\u007f{}\\]/.test(text) ||
    /\/\*|\*\/|(?:url|image-set|-webkit-image-set|image|cross-fade|expression)\s*\(|@import/i.test(text)
  ) return fallback;
  return text;
};
const interactionSummary = (component) => {
  const size = component.opens && typeof component.opens === "object"
    ? `${String(component.opens.w)}×${String(component.opens.h)} overlay`
    : "behavior recorded";
  const panels = Array.isArray(component.panels)
    ? component.panels.map((panel) => String(panel?.text ?? "")).filter(Boolean).join(", ")
    : "";
  return `recorded overlay size ${size}${panels ? ` (panels: ${panels})` : ""}`;
};

// css variables straight from the measured token distribution
const cssVar = (rows, prefix, fallback) =>
  (Array.isArray(tokens?.[rows]) ? tokens[rows] : [])
    .filter((row) => Array.isArray(row) && row.length > 0)
    .slice(0, 8)
    .map(([value], index) => `  --${prefix}-${index + 1}: ${safeCssValue(value, fallback)};`)
    .join("\n");
const tokensCss = [
  ":root {",
  cssVar("colors", "color", "#eee"),
  cssVar("backgrounds", "bg", "#111"),
  cssVar("fontSizes", "fs", "16px"),
  cssVar("radii", "radius", "0px"),
  `  --font-primary: ${safeCssValue(tokens?.fonts?.[0]?.[0], "system-ui, sans-serif")};`,
  `  --font-secondary: ${safeCssValue(tokens?.fonts?.[1]?.[0], "system-ui, sans-serif")};`,
  "}",
  "",
  "body { margin: 0; background: var(--bg-1, #111); color: var(--color-1, #eee); font-family: var(--font-primary); }",
].join("\n");

// Summarize recorded interactions as documentation. This scaffold does not
// generate handlers for the listed triggers or panels.
const components = (Array.isArray(exploration?.behaviors) ? exploration.behaviors : []).map((behavior) => {
  const trigger = behavior?.trigger || {};
  const name = comp(trigger.label || trigger.id || "Panel");
  return { name, opens: behavior?.opens, panels: behavior?.childPanels };
});

fs.mkdirSync(path.join(outDir, "src"), { recursive: true });
fs.writeFileSync(path.join(outDir, "package.json"), JSON.stringify(
  isVue
    ? { name: slug + "-clone", private: true, version: "0.1.0", type: "module", scripts: { dev: "vite", build: "vite build" }, dependencies: { vue: "^3.4.0" }, devDependencies: { "@vitejs/plugin-vue": "^5.0.0", vite: "^5.2.0" } }
    : { name: slug + "-clone", private: true, version: "0.1.0", type: "module", scripts: { dev: "vite", build: "vite build" }, dependencies: { react: "^18.3.1", "react-dom": "^18.3.1" }, devDependencies: { "@vitejs/plugin-react": "^4.3.0", vite: "^5.2.0" } },
  null, 2,
));
fs.writeFileSync(path.join(outDir, "vite.config.js"),
  (isVue
    ? `import vue from "@vitejs/plugin-vue";\nimport { defineConfig } from "vite";\nexport default defineConfig({ plugins: [vue()] });\n`
    : `import react from "@vitejs/plugin-react";\nimport { defineConfig } from "vite";\nexport default defineConfig({ plugins: [react()] });\n`));
fs.writeFileSync(path.join(outDir, "index.html"),
  `<!DOCTYPE html>\n<html>\n<head><meta charset="utf-8"><title>${htmlText(meta.finalUrl)} — clone scaffold</title></head>\n<body>\n  <div id="root"></div>\n  <script type="module" src="/src/main.${isVue ? "js" : "jsx"}"></script>\n</body>\n</html>\n`);
fs.writeFileSync(path.join(outDir, "src", "tokens.css"), tokensCss);

const compList = components.slice(0, 12);
if (isVue) {
  fs.writeFileSync(path.join(outDir, "src", "main.js"),
    `import { createApp } from "vue";\nimport App from "./App.vue";\nimport "./tokens.css";\n\ncreateApp(App).mount("#root");\n`);
  fs.writeFileSync(path.join(outDir, "src", "App.vue"),
    `<template>\n  <div class="app-shell">\n    <h1>${htmlText(meta.finalUrl)} — ${htmlText(stack.framework)} clone scaffold</h1>\n    <p>Detected stack: <b>${htmlText(stack.framework)}</b>${stack.buildTool ? ` · ${htmlText(stack.buildTool)}` : ""}. This starter shell is selected from detected stack metadata; it does not port the source application's code or behavior. Measured tokens are in src/tokens.css.</p>\n    <ul>\n${compList.map((c) => `      <li><b>${htmlText(c.name)}</b> — ${htmlText(interactionSummary(c))}</li>`).join("\n")}\n    </ul>\n    <p>Browser reference capture: <code>../snapshot.mhtml</code> · state screenshots: <code>../_reference/states/</code></p>\n  </div>\n</template>\n`);
} else {
  fs.writeFileSync(path.join(outDir, "src", "main.jsx"),
    `import React from "react";\nimport { createRoot } from "react-dom/client";\nimport App from "./App.jsx";\nimport "./tokens.css";\n\ncreateRoot(document.getElementById("root")).render(<App />);\n`);
  fs.writeFileSync(path.join(outDir, "src", "App.jsx"),
    `// Evidence-based frontend reconstruction starter shell.\n` +
    `// Framework and design-token observations are recorded in the adjacent evidence files.\n` +
    `// src/tokens.css come from the real page's computed styles (see ../design-tokens.json).\n` +
    `// Interaction summary below comes from evidence in ../exploration.json.\n` +
    `export default function App() {\n  return (\n    <div className="app-shell">\n      <h1>${jsxText(meta.finalUrl)} — ${jsxText(stack.framework)} clone scaffold</h1>\n      <p>Detected stack: <b>${jsxText(stack.framework)}</b>${stack.buildTool ? ` · ${jsxText(stack.buildTool)}` : ""}.</p>\n      <h2>Recorded interaction evidence (not implemented here)</h2>\n      <ul>\n${compList.map((c) => `        <li key="${c.name}"><b>${htmlText(c.name)}</b> — ${jsxText(interactionSummary(c))}</li>`).join("\n")}\n      </ul>\n      <p>Browser reference capture: <code>../snapshot.mhtml</code> · state screenshots: <code>../_reference/states/</code></p>\n    </div>\n  );\n}\n`);
}

fs.writeFileSync(path.join(outDir, "README.md"),
  `# ${markdownText(meta.finalUrl)} — clone scaffold\n\n` +
  `Detected stack: **${markdownText(stack.framework)}**${stack.buildTool ? ` (${markdownText(stack.buildTool)})` : ""}. This starter shell is selected from detected metadata; it does not port the\nsource application's code or behavior. Reference and evidence files available beside this shell:\n\n` +
  `- \`../index.html\` — static frontend reconstruction (open directly)\n- \`../snapshot.mhtml\` — Chromium-generated reference capture when available\n- \`../design-tokens.json\` — measured colors/typography/spacing samples\n- \`../exploration.json\` / \`exploration.md\` — interaction evidence recorded within exploration limits\n- \`../_reference/states/\` — screenshots of captured UI states\n- \`../assets/\` — resources downloaded during capture\n\n` +
  `Run: \`npm install && npm run dev\`\n`);

console.log(`scaffold written → ${outDir} (${stack.framework}${isReact ? " via Vite" : ""}, ${compList.length} documented components)`);
