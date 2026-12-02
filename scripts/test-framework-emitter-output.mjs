import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const repoRoot = process.cwd();
const emitterPath = process.env.CLONER_FRAMEWORK_EMITTER_MODULE
  ? path.resolve(process.env.CLONER_FRAMEWORK_EMITTER_MODULE)
  : path.join(repoRoot, "src", "reconstruction", "generation", "framework.js");
const { emitFrameworkProject } = await import(pathToFileURL(emitterPath).href);
const tempRoot = path.resolve(os.tmpdir());
const fixtureRoot = fs.mkdtempSync(path.join(tempRoot, "cloner-framework-output-"));
const hostileUrl = `https://example.test/page?value="</title><script>alert(1)</script>\n#heading`;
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

function generate(name, framework) {
  const outDir = path.join(fixtureRoot, name, "static");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "index.html"),
    `<!doctype html><html><head><title>Source</title></head><body data-page="page-001"><p>Captured clone markup</p></body></html>`);
  const result = emitFrameworkProject({
    artifactsDir: fixtureRoot,
    outDir,
    framework,
    pageFiles: [{ pageId: "page-001", route: "/", file: "index.html" }],
    tokens: {},
    originalUrl: hostileUrl,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.dir;
}

function build(dir) {
  const npmCli = process.env.npm_execpath;
  assert.ok(npmCli, "Run with npm so the isolated framework build can use the installed npm CLI");
  const env = {
    ...process.env,
    npm_config_cache: path.join(fixtureRoot, "npm-cache"),
  };
  const install = spawnSync(
    process.execPath,
    [npmCli, "install", "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd: dir, encoding: "utf8", env },
  );
  assert.equal(install.status, 0, `${install.stdout}\n${install.stderr}`);
  const result = spawnSync(
    process.execPath,
    [npmCli, "run", "build"],
    { cwd: dir, encoding: "utf8", env },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

try {
  const react = generate("react", "react");
  const reactHtml = fs.readFileSync(path.join(react, "index.html"), "utf8");
  const reactReadme = fs.readFileSync(path.join(react, "README.md"), "utf8");
  check("React framework title escapes the caller URL in HTML context", () => {
    assert.match(reactHtml, /&quot;&lt;\/title&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(reactHtml, /<\/title><script>alert\(1\)<\/script>/);
  });
  check("React framework README qualifies rendering fidelity and escapes URL markup", () => {
    assert.match(reactReadme, /Rendering may vary by browser and framework/);
    assert.match(reactReadme, /compare the result with the captured references/);
    assert.doesNotMatch(reactReadme, /same pixels|<script>alert\(1\)<\/script>/i);
  });

  const vue = generate("vue", "vue");
  const vueHtml = fs.readFileSync(path.join(vue, "index.html"), "utf8");
  const vueReadme = fs.readFileSync(path.join(vue, "README.md"), "utf8");
  check("Vue framework title escapes the caller URL in HTML context", () => {
    assert.match(vueHtml, /&quot;&lt;\/title&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(vueHtml, /<\/title><script>alert\(1\)<\/script>/);
  });
  check("Vue framework README qualifies rendering fidelity and escapes URL markup", () => {
    assert.match(vueReadme, /Rendering may vary by browser and framework/);
    assert.match(vueReadme, /compare the result with the captured references/);
    assert.doesNotMatch(vueReadme, /same pixels|<script>alert\(1\)<\/script>/i);
  });

  if (process.env.CLONER_FRAMEWORK_EMITTER_BUILD === "1") {
    build(react);
    check("generated React framework project builds", () => {
      assert.ok(fs.existsSync(path.join(react, "dist", "index.html")));
    });
    build(vue);
    check("generated Vue framework project builds", () => {
      assert.ok(fs.existsSync(path.join(vue, "dist", "index.html")));
    });
  }
  console.log(`PASS: ${checks}/${checks} framework-emitter output checks`);
} finally {
  const resolved = path.resolve(fixtureRoot);
  if (
    path.dirname(resolved) !== tempRoot ||
    !path.basename(resolved).startsWith("cloner-framework-output-")
  ) {
    throw new Error(`Refusing to remove unexpected framework fixture path: ${resolved}`);
  }
  fs.rmSync(resolved, { recursive: true, force: true });
}
