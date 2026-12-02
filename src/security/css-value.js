// Reject values that could terminate a generated CSS declaration while
// preserving quoted strings, functions, gradients, and ordinary CSSOM output.
export function safeCssValue(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  const text = String(value);
  if (!text || /[\u0000-\u001f\u007f]/.test(text)) return null;

  let quote = "";
  let parentheses = 0;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "/" && text[i + 1] === "*") return null;
    if (char === "(") {
      parentheses++;
      continue;
    }
    if (char === ")") {
      if (parentheses === 0) return null;
      parentheses--;
      continue;
    }
    if (parentheses === 0 && (char === ";" || char === "{" || char === "}")) return null;
  }
  if (quote || parentheses !== 0 || escaped) return null;
  return text;
}
