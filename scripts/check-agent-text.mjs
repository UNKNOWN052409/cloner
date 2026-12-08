import fs from "node:fs";
import path from "node:path";
import { inventoryFiles } from "./inventory-agent-text.mjs";

const root = process.cwd();
const budget = JSON.parse(fs.readFileSync(path.join(root, "audit/instruction-budget.json"), "utf8"));
const allowed = new Set([...budget.manual.map(entry => entry.file), ...budget.generated]);
const actual = inventoryFiles(root);
const errors = actual.filter(file => !allowed.has(file)).map(file => `Unbudgeted agent-facing text: ${file}`);
for (const file of allowed) if (!actual.includes(file)) errors.push(`Missing budgeted reference: ${file}`);
for (const { file, maximumBytes } of budget.manual) {
  if (fs.existsSync(path.join(root, file)) && fs.statSync(path.join(root, file)).size > maximumBytes) {
    errors.push(`${file} exceeds ${maximumBytes} bytes`);
  }
}
console.log(JSON.stringify({ passed: errors.length === 0, files: actual, errors }, null, 2));
if (errors.length) process.exitCode = 1;
