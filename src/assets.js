// Asset downloader with a concurrency pool + CSS URL rewriting.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { decodeHTML } from "entities";
import { bus } from "./events.js";
import { MAX_ASSET_DOWNLOAD_BYTES } from "./pipeline/asset-request.js";

const EXT_BY_TYPE = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif",
  "image/svg+xml": "svg", "image/x-icon": "ico", "image/vnd.microsoft.icon": "ico", "image/avif": "avif",
  "text/css": "css", "font/woff2": "woff2", "font/woff": "woff", "font/ttf": "ttf", "font/otf": "otf",
  "application/font-woff2": "woff2", "application/font-woff": "woff", "application/x-font-ttf": "ttf",
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "audio/mpeg": "mp3", "audio/mp4": "m4a",
  // full-stack clones: app code + data (i18n/lang packs, API JSON)
  "text/javascript": "js", "application/javascript": "js", "application/x-javascript": "js", "text/ecmascript": "js",
  "application/json": "json", "text/json": "json",
};

function extFor(url, contentType) {
  if (contentType && EXT_BY_TYPE[contentType.split(";")[0].trim()]) return EXT_BY_TYPE[contentType.split(";")[0].trim()];
  const m = path.extname(new URL(url).pathname).toLowerCase();
  return /^\.[a-z0-9]{1,5}$/.test(m) ? m.slice(1) : "bin";
}

function subdirFor(ext) {
  if (["css"].includes(ext)) return "css";
  if (["js", "mjs"].includes(ext)) return "js";
  if (["json"].includes(ext)) return "data";
  if (["woff", "woff2", "ttf", "otf"].includes(ext)) return "fonts";
  if (["mp4", "webm", "mov", "mp3", "m4a"].includes(ext)) return "media";
  if (["html", "bin"].includes(ext)) return "misc";
  return "img";
}

export async function downloadAssets(urls, outDir, { concurrency = 16, timeoutMs = 15000, maxAssets = 400, referer, fetchImpl } = {}) {
  const unique = [...new Set(urls)].filter((u) => /^https?:\/\//i.test(u)).slice(0, maxAssets);
  const map = new Map(); // absolute url -> relative local path
  let done = 0;
  bus.emit("assets:start", { total: unique.length });

  async function worker(queue) {
    for (const url of queue) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const rel = await downloadOne(url, outDir, { timeoutMs, referer, fetchImpl });
          if (rel) map.set(url, rel);
          break;
        } catch (e) {
          // burst rate-limits (CF 403/429) — back off once and retry.
          // FIX: 404s are dead links — do NOT burn a second attempt (the old code
          // retried every failure, logging each dead 404 twice and doubling sweep time)
          if (attempt === 0 && /HTTP (403|429)/.test(e.message)) {
            await new Promise((r) => setTimeout(r, 1200 + Math.random() * 800));
            continue;
          }
          bus.emit("log", { level: "warn", msg: `asset failed: ${short(url)} — ${e.message}` });
          break;
        }
      }
      done++;
      if (done % 10 === 0 || done === unique.length) bus.emit("assets:progress", { done, total: unique.length });
    }
  }
  const shards = Array.from({ length: Math.min(concurrency, unique.length || 1) }, () => []);
  unique.forEach((u, i) => shards[i % shards.length].push(u));
  await Promise.all(shards.map(worker));
  bus.emit("assets:done", { ok: map.size, total: unique.length });
  return map;
}

async function downloadOne(url, outDir, { timeoutMs, referer, fetchImpl } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers = {
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36",
      accept: "*/*",
      ...(referer ? { referer } : {}),
    };
    const res = fetchImpl
      ? await fetchImpl(url, headers, timeoutMs)
      : await fetch(url, { signal: ctrl.signal, redirect: "follow", headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const type = res.headers.get("content-type") || "";
    if (/html/.test(type)) return null; // don't save pages as assets
    const ext = extFor(url, type);
    const body = await res.arrayBuffer();
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    if (buf.length > MAX_ASSET_DOWNLOAD_BYTES) throw new Error("too large");
    const name = hashName(url) + "." + ext;
    const dir = path.join(outDir, "assets", subdirFor(ext));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), buf);
    return `assets/${subdirFor(ext)}/${name}`;
  } finally {
    clearTimeout(timer);
  }
}

function hashName(url) {
  return crypto.createHash("sha1").update(url).digest("hex").slice(0, 20);
}
function short(u) {
  try { return new URL(u).pathname.split("/").pop().slice(0, 60) || u.slice(0, 60); } catch { return u.slice(0, 60); }
}

// ---- URL rewriting -------------------------------------------------------

export function absoluteUrl(src, base) {
  try { return new URL(src, base).href; } catch { return null; }
}

function isSafeDataImage(url) {
  return typeof url === "string" &&
    url.length <= 1_000_000 &&
    /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[a-z0-9+/]+={0,2}$/i.test(url);
}

function escapeHtmlAttribute(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function decodeCssEscapes(value) {
  return value.replace(/\\([0-9a-f]{1,6})(?:\r\n|[\t\n\r\f ])?|\\([^\r\n\f])/gi, (_match, hex, escaped) => {
    if (escaped) return escaped;
    const codePoint = Number.parseInt(hex, 16);
    return codePoint === 0 || codePoint > 0x10ffff
      ? "\ufffd"
      : String.fromCodePoint(codePoint);
  });
}

function readCssIdentifier(css, start) {
  let index = start;
  let decoded = "";
  let escaped = false;
  while (index < css.length) {
    const char = css[index];
    if (/[a-z0-9_-]/i.test(char) || char.charCodeAt(0) > 0x7f) {
      decoded += char;
      index++;
      continue;
    }
    if (char !== "\\") break;
    escaped = true;
    index++;
    if (index >= css.length || /[\r\n\f]/.test(css[index])) return null;
    const hexStart = index;
    while (index < css.length && index - hexStart < 6 && /[0-9a-f]/i.test(css[index])) index++;
    if (index > hexStart) {
      const codePoint = Number.parseInt(css.slice(hexStart, index), 16);
      decoded += codePoint === 0 || codePoint > 0x10ffff ? "\ufffd" : String.fromCodePoint(codePoint);
      if (/[\t\n\r\f ]/.test(css[index] || "")) {
        if (css[index] === "\r" && css[index + 1] === "\n") index += 2;
        else index++;
      }
    } else {
      decoded += css[index];
      index++;
    }
  }
  return index === start ? null : { end: index, decoded, escaped };
}

function skipCssWhitespaceAndComments(css, start) {
  let index = start;
  while (index < css.length) {
    if (/[\t\n\r\f ]/.test(css[index])) {
      index++;
    } else if (css[index] === "/" && css[index + 1] === "*") {
      const end = css.indexOf("*/", index + 2);
      index = end < 0 ? css.length : end + 2;
    } else {
      break;
    }
  }
  return index;
}

function cssFunctionEnd(css, openIndex) {
  let depth = 1;
  let quote = "";
  for (let index = openIndex + 1; index < css.length; index++) {
    const char = css[index];
    if (quote) {
      if (char === "\\") index++;
      else if (char === quote) quote = "";
      continue;
    }
    if (char === "/" && css[index + 1] === "*") {
      const end = css.indexOf("*/", index + 2);
      index = end < 0 ? css.length : end + 1;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === "\\") {
      index++;
    } else if (char === "(") {
      depth++;
    } else if (char === ")" && --depth === 0) {
      return index;
    }
  }
  return -1;
}

function cssAtRuleEnd(css, start) {
  let parentheses = 0;
  let quote = "";
  for (let index = start; index < css.length; index++) {
    const char = css[index];
    if (quote) {
      if (char === "\\") index++;
      else if (char === quote) quote = "";
      continue;
    }
    if (char === "/" && css[index + 1] === "*") {
      const end = css.indexOf("*/", index + 2);
      index = end < 0 ? css.length : end + 1;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === "\\") {
      index++;
    } else if (char === "(") {
      parentheses++;
    } else if (char === ")" && parentheses > 0) {
      parentheses--;
    } else if (char === ";" && parentheses === 0) {
      return index;
    }
  }
  return css.length - 1;
}

function readCssStringToken(css, start) {
  const quote = css[start];
  if (quote !== "'" && quote !== '"') return null;
  let index = start + 1;
  while (index < css.length) {
    if (css[index] === "\\") index += 2;
    else if (css[index++] === quote) {
      return {
        start,
        end: index,
        quote,
        value: css.slice(start + 1, index - 1),
      };
    }
  }
  return null;
}

function splitCssTopLevel(value, separator = ",") {
  const parts = [];
  let start = 0;
  let depth = 0;
  for (let index = 0; index < value.length;) {
    const char = value[index];
    if (char === "/" && value[index + 1] === "*") {
      const end = value.indexOf("*/", index + 2);
      index = end < 0 ? value.length : end + 2;
    } else if (char === "'" || char === '"') {
      const token = readCssStringToken(value, index);
      index = token?.end ?? value.length;
    } else if (char === "\\") {
      index += 2;
    } else if (char === "(") {
      depth++;
      index++;
    } else if (char === ")" && depth > 0) {
      depth--;
      index++;
    } else if (char === separator && depth === 0) {
      parts.push(value.slice(start, index));
      start = ++index;
    } else {
      index++;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

function rewriteCssImageSetStrings(css, baseUrl, urlMap, {
  mapPath = (assetPath) => assetPath,
  localPaths = null,
  outDir = null,
  cssFile = null,
} = {}) {
  let output = "";
  let last = 0;
  for (let index = 0; index < css.length;) {
    if (css[index] === "/" && css[index + 1] === "*") {
      const end = css.indexOf("*/", index + 2);
      index = end < 0 ? css.length : end + 2;
      continue;
    }
    if (css[index] === "'" || css[index] === '"') {
      index = readCssStringToken(css, index)?.end ?? css.length;
      continue;
    }
    const isIdentifierStart = /[a-z_-]/i.test(css[index]) ||
      css[index] === "\\" || css[index].charCodeAt(0) > 0x7f;
    if (!isIdentifierStart) {
      index++;
      continue;
    }
    const identifier = readCssIdentifier(css, index);
    if (!identifier) {
      index++;
      continue;
    }
    const name = identifier.decoded.toLowerCase();
    if (name !== "image-set" && name !== "-webkit-image-set") {
      index = identifier.end;
      continue;
    }
    const open = skipCssWhitespaceAndComments(css, identifier.end);
    if (css[open] !== "(") {
      index = identifier.end;
      continue;
    }
    const end = cssFunctionEnd(css, open);
    if (end < 0) {
      index = identifier.end;
      continue;
    }

    const candidates = splitCssTopLevel(css.slice(open + 1, end));
    const kept = [];
    for (const candidate of candidates) {
      const trimmedStart = candidate.search(/\S/);
      if (trimmedStart < 0) continue;
      const tokenStart = trimmedStart + skipCssWhitespaceAndComments(candidate, trimmedStart) - trimmedStart;
      const token = readCssStringToken(candidate, tokenStart);
      if (token) {
        const value = decodeCssEscapes(token.value);
        if (isSafeDataImage(value) || localPaths?.has(value)) {
          kept.push(candidate);
          continue;
        }
        if (outDir && cssFile && existingLocalCssReference(value, outDir, cssFile)) {
          kept.push(candidate);
          continue;
        }
        const abs = absoluteUrl(value, baseUrl);
        const mapped = abs && urlMap.get(abs);
        if (!mapped) continue;
        const replacement = `${token.quote}${mapPath(mapped)}${token.quote}`;
        kept.push(candidate.slice(0, token.start) + replacement + candidate.slice(token.end));
        continue;
      }

      // URL functions are filtered by the url() pass below. Gradients are
      // self-contained. Drop unknown/dynamic sources such as var() so a value
      // substituted at runtime cannot reintroduce an uncaptured remote URL.
      const source = candidate.slice(tokenStart);
      if (/^url\s*\(/i.test(source) ||
          /^(?:(?:repeating-)?(?:linear|radial|conic)-gradient)\s*\(/i.test(source)) {
        kept.push(candidate);
      }
    }

    const replacement = kept.length
      ? `${css.slice(index, open + 1)}${kept.join(", " )})`
      : "none";
    output += css.slice(last, index) + replacement;
    last = end + 1;
    index = end + 1;
  }
  return output + css.slice(last);
}

function stripEscapedCssResourceSyntax(css) {
  let output = "";
  let last = 0;
  for (let index = 0; index < css.length;) {
    const char = css[index];
    if (char === "/" && css[index + 1] === "*") {
      const end = css.indexOf("*/", index + 2);
      index = end < 0 ? css.length : end + 2;
      continue;
    }
    if (char === "'" || char === '"') {
      const quote = char;
      index++;
      while (index < css.length) {
        if (css[index] === "\\") index += 2;
        else if (css[index++] === quote) break;
      }
      continue;
    }
    const isIdentifierStart = /[a-z_-]/i.test(char) || char === "\\" || char.charCodeAt(0) > 0x7f;
    if (!isIdentifierStart) {
      index++;
      continue;
    }
    const identifier = readCssIdentifier(css, index);
    if (!identifier) {
      index++;
      continue;
    }
    const normalized = identifier.decoded.toLowerCase();
    if (!identifier.escaped) {
      index = identifier.end;
      continue;
    }

    if (normalized === "url") {
      const open = skipCssWhitespaceAndComments(css, identifier.end);
      if (css[open] === "(") {
        const end = cssFunctionEnd(css, open);
        if (end >= 0) {
          output += css.slice(last, index) + "none";
          last = end + 1;
          index = end + 1;
          continue;
        }
      }
    } else if (normalized === "import" && css[index - 1] === "@") {
      const end = cssAtRuleEnd(css, identifier.end);
      output += css.slice(last, index - 1);
      last = end + 1;
      index = end + 1;
      continue;
    }
    index = identifier.end;
  }
  return output + css.slice(last);
}

function existingLocalCssReference(value, outDir, cssFile) {
  if (typeof value !== "string" || !value || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(value)) return false;
  let pathname = value.split(/[?#]/, 1)[0];
  try { pathname = decodeURIComponent(pathname); } catch { return false; }
  const root = path.resolve(outDir);
  const candidate = pathname.startsWith("/")
    ? path.resolve(root, pathname.slice(1))
    : path.resolve(root, path.dirname(cssFile), pathname);
  const relative = path.relative(root, candidate);
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) return false;
  try { return fs.statSync(candidate).isFile(); } catch { return false; }
}

function rewriteCssResourceUrls(css, baseUrl, urlMap, {
  mapPath = (assetPath) => assetPath,
  localPaths = null,
  outDir = null,
  cssFile = null,
} = {}) {
  let next = stripEscapedCssResourceSyntax(css);

  next = next.replace(
    /@import\s+(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^\s);]+))\s*\)?([^;]*);/gi,
    (match, doubleQuoted, singleQuoted, bare, media = "") => {
      const value = decodeCssEscapes(String(doubleQuoted ?? singleQuoted ?? bare ?? "").trim());
      if (localPaths?.has(value)) return match;
      if (
        outDir &&
        cssFile &&
        existingLocalCssReference(value, outDir, cssFile)
      ) return match;
      const abs = absoluteUrl(value, baseUrl);
      const mapped = abs && urlMap.get(abs);
      return mapped ? `@import "${mapPath(mapped)}"${media};` : "";
    },
  );

  next = rewriteCssImageSetStrings(next, baseUrl, urlMap, {
    mapPath,
    localPaths,
    outDir,
    cssFile,
  });

  next = next.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (match, quote, value) => {
    const resourceUrl = decodeCssEscapes(String(value).trim());
    if (isSafeDataImage(resourceUrl)) return match;
    if (localPaths?.has(resourceUrl)) return match;
    if (
      outDir &&
      cssFile &&
      existingLocalCssReference(resourceUrl, outDir, cssFile)
    ) return match;
    const abs = absoluteUrl(resourceUrl, baseUrl);
    const mapped = abs && urlMap.get(abs);
    return mapped ? `url(${quote}${mapPath(mapped)}${quote})` : "none";
  });
  return next;
}

// Rewrite src/href/poster/srcset/style url(...) in serialized HTML using urlMap.
export function rewriteHtml(html, pageUrl, urlMap, origin) {
  let out = html;
  let sourceOrigin = null;
  try { sourceOrigin = new URL(origin || pageUrl).origin; } catch {}
  out = out.replace(/<base\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi, "");
  // Do not let an exported reconstruction auto-navigate to an uncaptured URL.
  out = out.replace(/<meta\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi, (tag) => {
    const match = tag.match(/\shttp-equiv\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s/>]+))/i);
    const value = decodeHTML(String(match?.[1] ?? match?.[2] ?? match?.[3] ?? "")).trim();
    return value.toLowerCase() === "refresh" ? "" : tag;
  });
  const localAssetPaths = new Set([...urlMap.values()].filter((value) => typeof value === "string" && value));
  // crossorigin="anonymous" makes local file:// / localhost CSS load fail CORS
  // (origin is "null" from file://) — the whole clone renders unstyled. Strip it.
  out = out.replace(/\s+crossorigin(=["']?[\w-]*["']?)?/gi, "");
  // integrity hashes no longer match after any local rewrite — strip too
  out = out.replace(/\s+integrity(=["'][^"']*["'])?/gi, "");
  // srcset is kept local: candidates without a captured mapping are omitted.
  out = out.replace(/\s(srcset|imagesrcset)\s*=\s*(["'])(.*?)\2/gi, (_match, attribute, _quote, rawValue) => {
    const candidates = [];
    const value = decodeHTML(rawValue);
    for (const candidate of value.split(",")) {
      const [url, descriptor] = candidate.trim().split(/\s+/);
      if (!url) continue;
      const abs = absoluteUrl(url, pageUrl);
      const local = abs && urlMap.get(abs);
      if (local) candidates.push(`${local}${descriptor ? ` ${descriptor}` : ""}`);
    }
    return candidates.length ? ` ${attribute}="${candidates.join(", ")}"` : "";
  });

  const resourceLinkRel = /\b(?:stylesheet|preload|prefetch|modulepreload|icon|manifest|mask-icon|apple-touch-icon|preconnect|dns-prefetch|prerender)\b/i;
  out = out.replace(/<link\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi, (tag) => {
    const rel = decodeHTML(tag.match(/\srel\s*=\s*(["'])(.*?)\1/i)?.[2] || "");
    const hrefMatch = tag.match(/\shref\s*=\s*(["'])(.*?)\1/i);
    if (!resourceLinkRel.test(rel)) return tag;
    if (!hrefMatch) {
      if (/\bpreload\b/i.test(rel) && /\simagesrcset\s*=\s*(["']).+?\1/i.test(tag)) return tag;
      return tag;
    }
    const abs = absoluteUrl(decodeHTML(hrefMatch[2]), pageUrl);
    const local = abs && urlMap.get(abs);
    if (!local) {
      const hasCapturedImageCandidates = /\bpreload\b/i.test(rel) &&
        /\simagesrcset\s*=\s*(["'])(.*?)\1/i.test(tag);
      if (hasCapturedImageCandidates) {
        return tag.replace(hrefMatch[0], "");
      }
      return "";
    }
    const quote = hrefMatch[1];
    return tag.replace(hrefMatch[0], ` href=${quote}${local}${quote}`);
  });

  // Navigation hrefs remain same-origin; resource hrefs, src-like, and legacy
  // background attributes are rewritten only when a captured mapping exists.
  out = out.replace(/<([a-z][a-z0-9:-]*)\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi, (tag, tagName) => {
    const name = tagName.toLowerCase();
    tag = tag.replace(
      /\ssrcdoc(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/gi,
      "",
    );
    tag = tag.replace(
      /\s(?:ping|attributionsrc)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/gi,
      "",
    );
    if (name === "form" || name === "button" || name === "input") {
      tag = tag.replace(
        /\s(action|formaction)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gi,
        (attribute, _name, doubleQuoted, singleQuoted, unquoted) => {
          const value = decodeHTML(String(doubleQuoted ?? singleQuoted ?? unquoted ?? ""))
            .trim()
            .replace(/[\u0000-\u0020]+/g, "");
          return /^(?:[a-z][a-z0-9+.-]*:|\/\/|\\\\)/i.test(value) ? "" : attribute;
        },
      );
    }
    if (name === "object") {
      tag = tag.replace(
        /\s(?:data|codebase|archive|classid)(?=\s|=|\/?>)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/gi,
        "",
      );
    }
    const isNavigation = name === "a" || name === "area";
    const isResourceLink = name === "link" && resourceLinkRel.test(
      decodeHTML(tag.match(/\srel\s*=\s*(["'])(.*?)\1/i)?.[2] || ""),
    );
    if (name === "link" && !isResourceLink) return tag;
    return tag.replace(/\s(src|href|poster|xlink:href|background)\s*=\s*(["'])(.*?)\2/gi, (attribute, attr, quote, rawValue) => {
      const attrName = attr.toLowerCase();
      const value = decodeHTML(rawValue);
      if (localAssetPaths.has(value.trim())) return attribute;
      const abs = absoluteUrl(value, pageUrl);
      const local = abs && urlMap.get(abs);
      if (local) return ` ${attr}="${local}"`;

      if (isNavigation && attrName === "href") {
        let target;
        try { target = new URL(abs || value, pageUrl); } catch { return ` ${attr}="#"`; }
        if (target.protocol === "mailto:" || target.protocol === "tel:") return attribute;
        if (!/^https?:$/.test(target.protocol) || !sourceOrigin || target.origin !== sourceOrigin) {
          return ` ${attr}="#"`;
        }
        return attribute;
      }

      if (attrName === "xlink:href" && value.trim().startsWith("#")) return attribute;
      if (["src", "poster", "background"].includes(attrName) && isSafeDataImage(value.trim())) return attribute;
      return "";
    });
  });

  out = out.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi, (_match, open, css, close) => {
    const rewritten = rewriteCssResourceUrls(css, pageUrl, urlMap, { localPaths: localAssetPaths });
    return `${open}${rewritten ?? ""}${close}`;
  });
  out = out.replace(/\sstyle\s*=\s*(["'])(.*?)\1/gi, (_match, quote, css) => {
    const rewritten = rewriteCssResourceUrls(decodeHTML(css), pageUrl, urlMap, { localPaths: localAssetPaths });
    return rewritten === null ? "" : ` style=${quote}${escapeHtmlAttribute(rewritten)}${quote}`;
  });
  const cssPresentationAttribute = /\s(fill|stroke|filter|clip-path|mask|marker(?:-start|-mid|-end)?|cursor|color-profile)\s*=\s*(["'])(.*?)\2/gi;
  out = out.replace(/<([a-z][a-z0-9:-]*)\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi, (tag) =>
    tag.replace(cssPresentationAttribute, (_match, attribute, quote, value) => {
      const rewritten = rewriteCssResourceUrls(decodeHTML(value), pageUrl, urlMap, { localPaths: localAssetPaths });
      return rewritten === null
        ? ""
        : ` ${attribute}=${quote}${escapeHtmlAttribute(rewritten)}${quote}`;
    }),
  );
  return out;
}

// url() inside a CSS file resolves relative to the CSS file's own directory —
// rebase the out-root-relative asset path accordingly.
function relTo(cssFile, assetFile) {
  const cssDir = path.posix.dirname(cssFile);
  let rel = path.posix.relative(cssDir, assetFile);
  if (!rel.startsWith(".")) rel = "./" + rel;
  return rel.replace(/\\/g, "/");
}

// Second pass: after all assets are downloaded, re-resolve url() refs inside
// CSS files that were captured before their fonts/images existed in the map.
export async function finalizeCssRewrite(cssFiles, outDir, urlMap) {
  for (const { file, cssUrl } of cssFiles) {
    const full = path.join(outDir, file);
    if (!fs.existsSync(full)) continue;
    const css = fs.readFileSync(full, "utf8");
    const next = rewriteCssResourceUrls(css, cssUrl, urlMap, {
      mapPath: (assetPath) => relTo(file, assetPath),
      outDir,
      cssFile: file,
    }) ?? "";
    if (next !== css) fs.writeFileSync(full, next);
  }
}

// Download CSS, rewrite nested url()/@import, save locally. Returns {relPath, cssText}
export async function captureCss(cssUrl, outDir, urlMap, { fetchImpl } = {}, visited = new Set(), depth = 0) {
  if (urlMap.has(cssUrl)) return { relPath: urlMap.get(cssUrl) };
  const rel = await downloadOne(cssUrl, outDir, { timeoutMs: 15000, referer: cssUrl, fetchImpl });
  if (!rel) return null;
  urlMap.set(cssUrl, rel);
  const file = path.join(outDir, rel);
  let css = fs.readFileSync(file, "utf8");
  const extra = [];
  css = await rewriteCssText(css, cssUrl, outDir, urlMap, extra, visited, depth, rel);
  fs.writeFileSync(file, css);
  return { relPath: rel, extraUrls: extra };
}

async function rewriteCssText(css, baseUrl, outDir, urlMap, extraUrls, visited, depth, cssRelPath) {
  // @import
  css = css.replace(/@import\s+(?:url\()?['"]?([^'")\s]+)['"]?\)?[^;]*;/gi, (m, v) => {
    const abs = absoluteUrl(v, baseUrl);
    if (!abs || visited.has(abs) || depth > 2) return "";
    visited.add(abs);
    extraUrls.push(abs);
    const mapped = urlMap.get(abs);
    if (mapped) return `@import "${relTo(cssRelPath, mapped)}";`;
    return m; // will be re-captured by caller afterwards if needed
  });
  // url() refs
  css = css.replace(/url\((['"]?)([^)'"]+)\1\)/gi, (m, q, v) => {
    if (/^data:/i.test(v)) return m;
    const abs = absoluteUrl(v, baseUrl);
    if (!abs) return m;
    extraUrls.push(abs);
    const mapped = urlMap.get(abs);
    if (mapped) return `url(${q}${relTo(cssRelPath, mapped)}${q})`;
    return m;
  });
  return css;
}
