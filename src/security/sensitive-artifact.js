// Shared filename policy for export and replica boundaries. Site source files
// remain legal even when their names contain words such as "storage".
const CODE_FILE = /\.(js|mjs|cjs|ts|jsx|tsx|css|html?|mhtml|svg|woff2?|ttf|eot|png|jpe?g|gif|webp|avif|ico|map)$/i;
const SESSIONY_EXT = /\.(json|txt|db|sqlite3?|dat|log|xml|ya?ml|ini|cfg|state)$/i;

// Credential/session-named entry — checked at every depth of exported trees:
// private/staging dirs, cookie names, and data files that announce session or
// credential material. "auth" remains legal as a generic site directory name.
export function isSensitiveName(name) {
  const n = name.toLowerCase();
  if (n === "private" || n === "export-staging") return true;
  if (/^private([-_. ]|$)/.test(n)) return true;
  if (n.includes("cookie")) return true;
  const hasFileExt = /\.[a-z0-9]+$/.test(n);
  if (!hasFileExt && /(^|[-_. ])(secret|credential|password|passwd|vault|private)(s|[-_. ]|$)/.test(n)) return true;
  if (CODE_FILE.test(n)) return false;
  if (n === ".env" || n.startsWith(".env.")) return true;
  if (/(^|[-_. ])design[-_. ]tokens?($|\.)/.test(n)) return false;
  if (/password|passwd|token|apikey|api-key|api_key|vault/.test(n) && SESSIONY_EXT.test(n)) return true;
  return /storage|session|credential|secret/.test(n) && SESSIONY_EXT.test(n);
}

// Exact artifact-root directories used for runtime auth state must not be
// replicated. A site's ordinary nested /auth/ route remains eligible unless
// one of its file or directory names independently matches the shared policy.
export function isSensitiveReplicaPath(relativePath) {
  const segments = String(relativePath || "").replace(/\\/g, "/").split("/").filter(Boolean);
  if (segments.length === 0) return false;
  if (["private", "auth", "auth-sessions"].includes(segments[0].toLowerCase())) return true;
  return segments.some(isSensitiveName);
}
