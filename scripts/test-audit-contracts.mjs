import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkContracts } from "./check-repository-contracts.mjs";
import { moduleFacts, sourceFiles } from "./lib/repository-ast.mjs";

const root = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-contract-mutations-"));
try {
  const properties = JSON.parse(fs.readFileSync(path.join(root, "audit/contracts.json"), "utf8")).propertyTests;
  for (const file of [...sourceFiles(root), "audit/contracts.json", "audit/architecture-exceptions.json", ...properties]) {
    const to = path.join(tmp, file);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(root, file), to);
  }
  assert.deepEqual(checkContracts(tmp).errors, []);
  const comments = moduleFacts("fixture.js", '// import x from "./missing.js";\nconst note = "runPipelineJob()";\nexport const fine = true;');
  assert.equal(comments.imports.length, 0);
  assert.equal(comments.calls.length, 0);
  function mutate(file, transform, pattern) {
    const location = path.join(tmp, file);
    const original = fs.readFileSync(location, "utf8");
    const changed = transform(original);
    assert.notEqual(changed, original, `mutation did not apply: ${file}`);
    fs.writeFileSync(location, changed);
    try { assert.match(checkContracts(tmp).errors.join("\n"), pattern); }
    finally { fs.writeFileSync(location, original); }
  }
  mutate("src/workers/clone-worker.js", (text) => text.replace(/import \{ runPipelineJob \} from [^;]+;/, "// shared executor was removed"), /missing shared pipeline/);
  mutate("src/reconstruction/reconstruction-pipeline.js", (text) => text.replace(/bp = buildBlueprint\(/, "bp = obsoleteBlueprint("), /must call buildBlueprint before generateProject/);
  mutate("src/queues/pipeline-job.js", (text) => text.replace("await verifyTask(", "await bypassVerification("), /must call runExplorationJob before/);
  mutate("src/reconstruction/blueprint.js", (text) => 'import "../platform/server.js";\n' + text, /new engine-to-shell dependency/);
  mutate("src/platform/server.js", (text) => text + '\napp.get("/api/late", () => {});\n', /routes must precede the UI/);
  mutate("src/reconstruction/blueprint.js", (text) => 'await import("../" + "platform/server.js");\n' + text, /unregistered computed import/);
  fs.mkdirSync(path.join(tmp, "src/orchestration"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "src/orchestration/pipeline-orchestrator.js"), "export const duplicate = true;\n");
  assert.match(checkContracts(tmp).errors.join("\n"), /retired duplicate implementation/);
  console.log("repository contracts: real tree passes; seven seeded regressions rejected; comments and strings cannot fake imports/calls");
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
