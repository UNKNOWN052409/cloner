// Asset manifest (spec §11, §12): classify + hash + deduplicate the downloaded
// assets, produce a machine-readable manifest, and classify download-vs-reconstruct.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { capturePerViewportEvidence } from "../reconstruction/responsive-analyzer.js";

const TYPE_BY_DIR = { css: "stylesheet", js: "script", data: "data", fonts: "font", img: "image", media: "media", misc: "other" };

// download-vs-reconstruct classifier (spec §12)
export function classifyResource(entry) {
  const t = entry.type;
  if (t === "image" || t === "font" || t === "stylesheet" || t === "media") return "downloaded";
  if (t === "data") return "downloaded-extractable"; // JSON/i18n — downloaded + inspectable
  if (t === "script") return "downloaded-inert";     // app code kept but not executed in clone
  return "manual-review";
}

export function buildAssetManifest(outDir) {
  const assetsDir = path.join(outDir, "assets");
  const manifest = {
    generatedAt: new Date().toISOString(),
    total: 0, totalBytes: 0, byType: {}, deduplicated: 0, entries: [],
    // honest scope (phase 1): nothing persists live response bodies into
    // artifacts/<job>/assets/ yet — a 0 total means no asset files were
    // captured, not a scan failure (spec §12 asset capture lands later)
    scope: "phase 1: classifies asset FILES persisted under artifacts/<job>/assets/ only — live asset capture is not wired yet",
  };
  const byHash = new Map();
  if (!fs.existsSync(assetsDir)) return manifest;
  for (const dir of fs.readdirSync(assetsDir, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const type = TYPE_BY_DIR[dir.name] || "other";
    manifest.byType[type] = manifest.byType[type] || { files: 0, bytes: 0 };
    for (const f of fs.readdirSync(path.join(assetsDir, dir.name))) {
      const full = path.join(assetsDir, dir.name, f);
      let size = 0, hash = null;
      try {
        const buf = fs.readFileSync(full);
        size = buf.length;
        hash = createHash("sha1").update(buf).digest("hex").slice(0, 20);
      } catch { continue; }
      manifest.total++;
      manifest.totalBytes += size;
      manifest.byType[type].files++;
      manifest.byType[type].bytes += size;
      if (byHash.has(hash)) {
        manifest.deduplicated++;
        manifest.entries.push({ file: "assets/" + dir.name + "/" + f, type, size, hash, duplicateOf: byHash.get(hash), classification: "duplicate" });
        continue;
      }
      byHash.set(hash, "assets/" + dir.name + "/" + f);
      manifest.entries.push({ file: "assets/" + dir.name + "/" + f, type, size, hash, classification: classifyResource({ type }) });
    }
  }
  return manifest;
}

// responsive layout-change detection (spec §10): compare per-viewport geometry
// fingerprints of the main containers. Returns { captures, layoutChanged } —
// layoutChanged must live in a plain object, not a property pinned on an Array
// (JSON.stringify drops it). The primary viewport is always restored afterwards.
export async function captureResponsive(page, viewports, screenshotManager, outDir, pageId, options = {}) {
  const baseDir = path.join(outDir, "_reference", "responsive");
  fs.mkdirSync(baseDir, { recursive: true });
  const evidence = await capturePerViewportEvidence(page, viewports, {
    waitMs: 900,
    includeScreenshots: true,
    ...options,
  });
  const limitations = [];
  if (evidence.length < viewports.length) {
    limitations.push(`responsive evidence captured for ${evidence.length} of ${viewports.length} requested viewports`);
  }
  const missingScreenshots = evidence.filter((capture) => !capture.screenshotBuffer).length;
  if (missingScreenshots > 0) {
    limitations.push(`responsive screenshots missing for ${missingScreenshots} captured viewport(s)`);
  }
  const captures = evidence.map(({ screenshotBuffer, ...capture }) => {
    const viewportKey = String(capture.viewport || capture.width)
      .replace(/[^A-Za-z0-9_-]/g, "_")
      .slice(0, 48) || String(capture.width);
    const screenshotName = `${pageId}-${viewportKey}-${capture.width}.png`;
    const screenshotPath = path.join(baseDir, screenshotName);
    if (screenshotBuffer) fs.writeFileSync(screenshotPath, screenshotBuffer);
    const containers = (capture.elements || [])
      .filter((element) =>
        element.parentKey === null ||
        element.tag === "main" ||
        /\b(container|wrapper)\b/i.test(element.cls || "")
      )
      .slice(0, 24)
      .map((element) => ({
        cls: String(element.cls || "").slice(0, 80),
        x: element.rect?.x ?? null,
        y: element.rect?.y ?? null,
        w: element.rect?.w ?? null,
        h: element.rect?.h ?? null,
        display: element.display || "block",
        flexDirection: element.flexDirection || null,
        gridCols: element.gridTemplateColumns || null,
      }));
    return {
      ...capture,
      geometry: { innerWidth: capture.innerWidth, innerHeight: capture.innerHeight, containers },
      screenshotRef: screenshotBuffer ? "_reference/responsive/" + screenshotName : null,
    };
  });
  // layout-change detection: compare the first captured container widths.
  const widths = captures.map((r) => r.geometry?.containers?.[0]?.w || 0);
  const layoutChanged = widths.length > 1 && new Set(widths).size > 1;
  return { captures, layoutChanged, limitations };
}
