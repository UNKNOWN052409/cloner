import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const repoRoot = process.cwd();
const generatorPath = process.env.CLONER_SCAFFOLD_GENERATOR
  ? path.resolve(process.env.CLONER_SCAFFOLD_GENERATOR)
  : path.join(repoRoot, "scripts", "gen-scaffold.mjs");
const tempRoot = path.resolve(os.tmpdir());
const fixtureRoot = fs.mkdtempSync(path.join(tempRoot, "cloner-scaffold-security-"));
const hostileText = `<img src=x onerror=alert(1)>{window.__pwned=1}`;
const hostileUrl = `https://example.test/${hostileText}</title><script>alert(1)</script>`;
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

function generateFixture(name, framework) {
  const runDir = path.join(fixtureRoot, name);
  fs.mkdirSync(runDir);
  fs.writeFileSync(path.join(runDir, "clone.json"), JSON.stringify({
    finalUrl: hostileUrl,
    stack: {
      framework: `${framework} ${hostileText}`,
      buildTool: `Vite */\n${hostileText}`,
    },
  }));
  fs.writeFileSync(path.join(runDir, "design-tokens.json"), JSON.stringify({
    colors: [["#fff; } body { background: url(https://attacker.invalid/x)", 1]],
    backgrounds: [["#000", 1]],
    fontSizes: [["16px; } body { display: none", 1]],
    radii: [["8px", 1]],
    fonts: [["Inter; } @import url(https://attacker.invalid/x)", 1]],
  }));
  fs.writeFileSync(path.join(runDir, "exploration.json"), JSON.stringify({
    behaviors: [{
      trigger: { label: `Menu" /> ${hostileText}` },
      opens: { w: hostileText, h: 240 },
      childPanels: [{ text: hostileText }],
    }],
  }));
  const result = spawnSync(
    process.execPath,
    [generatorPath, runDir],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return path.join(runDir, "scaffold");
}

function buildFixture(scaffoldDir) {
  const npmCli = process.env.npm_execpath;
  assert.ok(npmCli, "Run with npm so the isolated scaffold build can use the installed npm CLI");
  const env = {
    ...process.env,
    npm_config_cache: path.join(fixtureRoot, "npm-cache"),
  };
  const install = spawnSync(
    process.execPath,
    [npmCli, "install", "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd: scaffoldDir, encoding: "utf8", env },
  );
  assert.equal(install.status, 0, `${install.stdout}\n${install.stderr}`);
  const build = spawnSync(
    process.execPath,
    [npmCli, "run", "build"],
    { cwd: scaffoldDir, encoding: "utf8", env },
  );
  assert.equal(build.status, 0, `${build.stdout}\n${build.stderr}`);
}

try {
  const react = generateFixture("react", "React");
  const reactIndex = fs.readFileSync(path.join(react, "index.html"), "utf8");
  const reactApp = fs.readFileSync(path.join(react, "src", "App.jsx"), "utf8");
  const reactCss = fs.readFileSync(path.join(react, "src", "tokens.css"), "utf8");
  const reactReadme = fs.readFileSync(path.join(react, "README.md"), "utf8");

  check("React HTML title treats URL metadata as text", () => {
    assert.match(reactIndex, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.doesNotMatch(reactIndex, /<img src=x|<script>alert\(1\)<\/script>/);
  });
  check("React JSX escapes hostile metadata and keeps component keys identifiers", () => {
    assert.match(reactApp, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.match(reactApp, /&#123;window\.__pwned=1&#125;/);
    assert.match(reactApp, /key="[A-Za-z][A-Za-z0-9]*"/);
    assert.doesNotMatch(reactApp, /<img src=x|\}\s*\/>\s*<script/);
    assert.match(reactApp, /Recorded interaction evidence \(not implemented here\)/);
  });
  check("CSS tokens reject declaration and remote-resource injection", () => {
    assert.match(reactCss, /--color-1: #eee;/);
    assert.match(reactCss, /--fs-1: 16px;/);
    assert.match(reactCss, /--font-primary: system-ui, sans-serif;/);
    assert.doesNotMatch(reactCss, /attacker\.invalid|display: none|@import/);
  });
  check("generated Markdown neutralizes captured markup", () => {
    assert.match(reactReadme, /does not port the\s+source application/);
    assert.doesNotMatch(reactReadme, /<script>alert\(1\)<\/script>/);
  });
  if (process.env.CLONER_SCAFFOLD_BUILD === "1") {
    buildFixture(react);
    check("generated hostile-input React scaffold builds with isolated dependencies", () => {
      assert.ok(fs.existsSync(path.join(react, "dist", "index.html")));
    });
  }

  const vue = generateFixture("vue", "Vue");
  const vueApp = fs.readFileSync(path.join(vue, "src", "App.vue"), "utf8");
  const vueCss = fs.readFileSync(path.join(vue, "src", "tokens.css"), "utf8");
  check("Vue template emits hostile metadata and interaction evidence as text", () => {
    assert.match(vueApp, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.doesNotMatch(vueApp, /<img src=x|<script>alert\(1\)<\/script>/);
    assert.match(vueApp, /does not port the source application's code or behavior/);
  });
  check("Vue scaffold uses the same bounded CSS token policy", () => {
    assert.match(vueCss, /--color-1: #eee;/);
    assert.doesNotMatch(vueCss, /attacker\.invalid|display: none|@import/);
  });
  if (process.env.CLONER_SCAFFOLD_BUILD === "1") {
    buildFixture(vue);
    check("generated hostile-input Vue scaffold builds with isolated dependencies", () => {
      assert.ok(fs.existsSync(path.join(vue, "dist", "index.html")));
    });
  }
  console.log(`PASS: ${checks}/${checks} scaffold security checks`);
} finally {
  const resolved = path.resolve(fixtureRoot);
  if (path.dirname(resolved) !== tempRoot || !path.basename(resolved).startsWith("cloner-scaffold-security-")) {
    throw new Error(`Refusing to remove unexpected scaffold-test path: ${resolved}`);
  }
  fs.rmSync(resolved, { recursive: true, force: true });
}
