import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { moduleFacts, resolveImport, sourceFiles, walk } from "./lib/repository-ast.mjs";

export function checkContracts(root) {
  const readJson = (file) => JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
  const rules = readJson("audit/contracts.json");
  const exceptions = new Set(readJson(rules.exceptionFile).edges);
  const errors = [];
  const facts = new Map();
  for (const file of sourceFiles(root)) {
    try { facts.set(file, moduleFacts(file, fs.readFileSync(path.join(root, file), "utf8"))); }
    catch (error) { errors.push(`${file}: syntax: ${error.message}`); }
  }
  for (const file of rules.forbiddenPaths) {
    if (fs.existsSync(path.join(root, file))) errors.push(`${file}: retired duplicate implementation was restored`);
  }
  const observedExceptions = new Set();
  const opaqueImports = [];
  const allowedOpaque = new Set(rules.opaqueImportExceptions || []);
  const observedOpaque = new Set();
  for (const [file, fact] of facts) {
    const imports = new Set();
    for (const edge of fact.imports) {
      if (edge.specifier === null) {
        const key = `${file} -> ${edge.expression}`;
        opaqueImports.push({ file, line: edge.line, expression: edge.expression });
        observedOpaque.add(key);
        if (!allowedOpaque.has(key)) errors.push(`${file}:${edge.line}: unregistered computed import ${edge.expression}`);
        continue;
      }
      const target = resolveImport(file, edge.specifier);
      if (!target) continue;
      imports.add(target);
      if (!fs.existsSync(path.join(root, target))) errors.push(`${file}:${edge.line}: missing import ${target}`);
      if (rules.forbiddenPaths.includes(target)) errors.push(`${file}:${edge.line}: imports retired implementation ${target}`);
      if (rules.engineDirectories.some((prefix) => file.startsWith(prefix)) && target.startsWith(rules.shellDirectory)) {
        const key = `${file} -> ${target}`;
        observedExceptions.add(key);
        if (!exceptions.has(key)) errors.push(`${file}:${edge.line}: new engine-to-shell dependency ${target}`);
      }
    }
    for (const target of rules.requiredImports[file] || []) {
      if (!imports.has(target)) errors.push(`${file}: missing shared pipeline/verification import ${target}`);
    }
  }
  for (const key of allowedOpaque) if (!observedOpaque.has(key)) errors.push(`remove obsolete computed import exception: ${key}`);
  for (const file of Object.keys(rules.requiredImports)) {
    if (!facts.has(file)) errors.push(`${file}: required adapter is absent`);
  }
  for (const exception of exceptions) {
    if (!observedExceptions.has(exception)) errors.push(`remove obsolete architecture exception: ${exception}`);
  }
  for (const rule of rules.orderedCalls) {
    const fact = facts.get(rule.file);
    const fn = fact?.functions.get(rule.function);
    if (!fn) { errors.push(`${rule.file}: missing ${rule.function}`); continue; }
    let previous = -1;
    for (const name of rule.calls) {
      const call = fact.calls.find((entry) => entry.name === name && entry.start >= fn.start && entry.start < fn.end);
      if (!call || call.start <= previous) errors.push(`${rule.file}: ${rule.function} must call ${rule.calls.join(" before ")}`);
      previous = call?.start ?? Infinity;
    }
  }
  const server = facts.get("src/platform/server.js");
  if (server) {
    const mounts = [];
    const uiDirectoryBindings = new Set();
    walk(server.tree, (node) => {
      if (node.type !== "VariableDeclarator" || node.id.type !== "Identifier") return;
      walk(node.init, (part) => {
        if (part.type === "Literal" && part.value === "platform-ui") uiDirectoryBindings.add(node.id.name);
      });
    });
    walk(server.tree, (node) => {
      if (node.type !== "CallExpression" || node.callee.type !== "MemberExpression" || node.callee.object.name !== "app") return;
      const first = node.arguments[0];
      if (first?.type === "Literal" && typeof first.value === "string") mounts.push({ node, route: first.value });
    });
    const ui = mounts.find(({ node, route }) => route === "/" && node.arguments.some((argument) => {
      let found = false;
      walk(argument, (part) => {
        if (part.type === "Literal" && part.value === "platform-ui") found = true;
        if (part.type === "Identifier" && uiDirectoryBindings.has(part.name)) found = true;
      });
      return found;
    }));
    if (!ui) errors.push("src/platform/server.js: public product UI mount is missing");
    else if (mounts.some(({ node, route }) => /^\/(api|preview|progress)(\/|$)/.test(route) && node.start > ui.node.start)) {
      errors.push("src/platform/server.js: API/preview/progress routes must precede the UI mount");
    }
  }
  for (const test of rules.propertyTests) {
    if (!fs.existsSync(path.join(root, test))) errors.push(`missing invariant test: ${test}`);
  }
  return { passed: errors.length === 0, modules: facts.size, errors, existingBoundaryExceptions: [...observedExceptions].sort(), opaqueImports };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkContracts(process.cwd());
  console.log(JSON.stringify(result, null, 2));
  if (!result.passed) process.exitCode = 1;
}
