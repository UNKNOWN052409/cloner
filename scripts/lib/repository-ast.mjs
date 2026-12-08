import fs from "node:fs";
import path from "node:path";
import { parse } from "acorn";

export const slash = (value) => value.split(path.sep).join("/");

export function walk(node, visit) {
  if (!node || typeof node !== "object") return;
  if (typeof node.type === "string") visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (["start", "end", "loc"].includes(key)) continue;
    if (Array.isArray(value)) value.forEach((child) => walk(child, visit));
    else if (value && typeof value === "object") walk(value, visit);
  }
}

export function parseModule(text) {
  return parse(text, { ecmaVersion: "latest", sourceType: "module", locations: true, allowHashBang: true });
}

export function moduleFacts(file, text) {
  const tree = parseModule(text);
  const imports = [];
  const calls = [];
  const functions = new Map();
  walk(tree, (node) => {
    if (node.type === "FunctionDeclaration" && node.id) functions.set(node.id.name, node);
    if (["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"].includes(node.type) && node.source) {
      imports.push({ specifier: node.source.value, line: node.loc.start.line, dynamic: false });
    }
    if (node.type === "ImportExpression") {
      imports.push({ specifier: node.source.type === "Literal" ? node.source.value : null, line: node.loc.start.line, dynamic: true, expression: text.slice(node.source.start, node.source.end) });
    }
    if (node.type === "CallExpression" && node.callee.type === "Identifier") {
      calls.push({ name: node.callee.name, start: node.start, line: node.loc.start.line });
    }
  });
  return { tree, imports, calls, functions };
}

export function sourceFiles(root, directories = ["src", "bin", "platform-ui", "dashboard"]) {
  const files = [];
  function descend(dir) {
    if (!fs.existsSync(path.join(root, dir))) return;
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const relative = slash(path.join(dir, entry.name));
      if (entry.isDirectory()) descend(relative);
      else if (entry.isFile() && /\.(?:mjs|cjs|js)$/.test(entry.name)) files.push(relative);
    }
  }
  directories.forEach(descend);
  return files.sort();
}

export function resolveImport(file, specifier) {
  if (typeof specifier !== "string" || !specifier.startsWith(".")) return null;
  return path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
}
