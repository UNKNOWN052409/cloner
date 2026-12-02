// Artifact loader + validator (spec §2): reads a Phase-1 artifact directory,
// validates the §15 contract, resolves references safely inside the job dir,
// distinguishes missing vs empty evidence, produces a reconstruction input report.
import fs from "node:fs";
import path from "node:path";

function isWithinDirectory(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

function resolveArtifactPath(dir, realDir, rel) {
  if (!realDir || typeof rel !== "string") return null;
  const candidate = path.resolve(dir, rel);
  if (!isWithinDirectory(dir, candidate)) return null;

  // Check the nearest existing ancestor as well as the final target. This
  // blocks symlinks in intermediate directories, including for missing files.
  let existing = candidate;
  while (true) {
    try {
      const realExisting = fs.realpathSync(existing);
      return isWithinDirectory(realDir, realExisting) ? candidate : null;
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") return null;
      const parent = path.dirname(existing);
      if (parent === existing) return null;
      existing = parent;
    }
  }
}

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isDomElementRecord = (value) => isRecord(value) &&
  Number.isSafeInteger(value.i) && value.i >= 0 &&
  typeof value.tag === "string" && value.tag.trim().length > 0 &&
  isRecord(value.rect) &&
  ["x", "y", "w", "h"].every((key) => Number.isFinite(value.rect[key])) &&
  value.rect.w >= 0 && value.rect.h >= 0;

export function loadArtifacts(artifactsDir) {
  const dir = path.resolve(artifactsDir);
  let realDir = null;
  try { realDir = fs.realpathSync(dir); } catch {}
  const report = { dir, ok: false, missing: [], malformed: [], pages: [], warnings: [] };
  const readJson = (rel) => {
    const file = resolveArtifactPath(dir, realDir, rel);
    if (!file) return { ok: false, missing: "path-escape" };
    if (!fs.existsSync(file)) return { ok: false, missing: true };
    try { return { ok: true, value: JSON.parse(fs.readFileSync(file, "utf8")) }; }
    catch (e) { return { ok: false, malformed: e.message.slice(0, 100) }; }
  };
  const readObject = (rel) => {
    const result = readJson(rel);
    if (!result.ok) return result;
    if (!isRecord(result.value)) return { ok: false, malformed: "expected an object" };
    return result;
  };
  const reportReadIssue = (rel, result) => {
    if (result.missing !== undefined) report.missing.push(rel);
    else if (result.malformed) report.malformed.push(`${rel} (${result.malformed})`);
  };
  const reportValue = (result) => {
    if (result.ok) return result.value;
    if (result.missing !== undefined) return { missing: result.missing };
    return { malformed: result.malformed };
  };
  const recordArray = (
    value,
    rel,
    collection,
    isValidRecord = isRecord,
    invalidRecordMessage = "expected an object",
  ) => {
    if (!Array.isArray(value)) {
      report.malformed.push(`${rel} ${collection} (expected an array)`);
      return null;
    }
    const records = [];
    for (const [index, item] of value.entries()) {
      if (!isValidRecord(item)) {
        report.malformed.push(`${rel} ${collection}[${index}] (${invalidRecordMessage})`);
      } else {
        records.push(item);
      }
    }
    return records;
  };

  const manifestResult = readObject("manifest.json");
  if (!manifestResult.ok) {
    reportReadIssue("manifest.json", manifestResult);
    return report;
  }
  const manifest = manifestResult.value;
  report.ok = true;
  report.manifest = manifest;

  // pages: per-page evidence, never assume identical coverage
  const manifestPages = Array.isArray(manifest.pages) ? manifest.pages : [];
  if (manifest.pages != null && !Array.isArray(manifest.pages)) {
    report.malformed.push("manifest.pages (expected an array)");
  }
  for (const [index, manifestPage] of manifestPages.entries()) {
    if (!manifestPage || typeof manifestPage !== "object" || Array.isArray(manifestPage) ||
        typeof manifestPage.pageId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(manifestPage.pageId)) {
      report.malformed.push(`manifest.pages[${index}] (invalid pageId)`);
      continue;
    }
    const pageId = manifestPage.pageId;
    const base = `pages/${pageId}`;
    const screenshotRel = `${base}/screenshot-viewport.png`;
    const screenshotPath = resolveArtifactPath(dir, realDir, screenshotRel);
    const evidence = Object.fromEntries(
      ["dom", "styles", "geometry", "network"].map((key) => [key, readObject(`${base}/${key}.json`)]),
    );
    for (const [key, result] of Object.entries(evidence)) {
      reportReadIssue(`${base}/${key}.json`, result);
    }
    const page = {
      pageId,
      url: typeof manifestPage.url === "string" ? manifestPage.url : null,
      dom: reportValue(evidence.dom),
      styles: reportValue(evidence.styles),
      geometry: reportValue(evidence.geometry),
      network: reportValue(evidence.network),
      screenshotRef: screenshotPath && fs.existsSync(screenshotPath) ? screenshotRel : null,
    };

    for (const [key, collection] of [
      ["styles", "elements"],
      ["geometry", "containers"],
      ["network", "entries"],
    ]) {
      if (!evidence[key].ok) continue;
      const rows = recordArray(evidence[key].value[collection], `${base}/${key}.json`, collection);
      page[key] = { ...evidence[key].value, [collection]: rows || [] };
    }

    // Only a recorded empty array is genuine empty-page evidence. Missing or
    // malformed collections remain unavailable to reconstruction.
    if (evidence.dom.ok) {
      const rows = recordArray(
        evidence.dom.value.elements,
        `${base}/dom.json`,
        "elements",
        isDomElementRecord,
        "invalid DOM element (expected index, tag, and finite rectangle)",
      );
      page.dom = { ...evidence.dom.value, elements: rows || [] };
      if (rows) {
        if (rows.length > 0 || evidence.dom.value.elements.length === 0) page.elements = rows;
        page.emptyEvidence = evidence.dom.value.elements.length === 0;
      }
    }
    report.pages.push(page);
  }

  const graphResult = readObject("graph/states.json");
  if (!graphResult.ok) {
    reportReadIssue("graph/states.json", graphResult);
    report.graph = { nodes: [], edges: [] };
  } else {
    const graph = graphResult.value;
    const nodes = recordArray(graph.nodes, "graph/states.json", "nodes");
    const edges = recordArray(graph.edges, "graph/states.json", "edges");
    report.graph = { ...graph, nodes: nodes || [], edges: edges || [] };
  }
  const graphStatesPath = resolveArtifactPath(dir, realDir, "graph/states.json");
  const graphTransitionsPath = resolveArtifactPath(dir, realDir, "graph/transitions.json");
  if (graphStatesPath && fs.existsSync(graphStatesPath) && graphTransitionsPath && !fs.existsSync(graphTransitionsPath)) {
    report.warnings.push("graph/states.json present but transitions.json missing");
  }

  const assetManifestResult = readObject("assets/manifest.json");
  if (!assetManifestResult.ok) {
    reportReadIssue("assets/manifest.json", assetManifestResult);
    report.assetManifest = reportValue(assetManifestResult);
  } else {
    report.assetManifest = assetManifestResult.value;
  }

  // asset-capture url→local mapping (from capture stage entries)
  const capturedFromNetwork = assetManifestResult.ok ? assetManifestResult.value.capturedFromNetwork : null;
  if (capturedFromNetwork != null && !isRecord(capturedFromNetwork)) {
    report.malformed.push("assets/manifest.json capturedFromNetwork (expected an object)");
  }
  const capturedEntries = isRecord(capturedFromNetwork) ? capturedFromNetwork.entries : undefined;
  if (capturedEntries != null && !Array.isArray(capturedEntries)) {
    report.malformed.push("assets/manifest.json capturedFromNetwork.entries (expected an array)");
  }
  report.capturedAssets = [];
  for (const [index, entry] of (Array.isArray(capturedEntries) ? capturedEntries : []).entries()) {
    if (!isRecord(entry)) {
      report.malformed.push(`assets/manifest.json capturedFromNetwork.entries[${index}] (invalid entry)`);
      continue;
    }
    if (entry.localPath == null) continue; // duplicate/skipped capture rows have no local file
    if (typeof entry.localPath !== "string" || !entry.localPath || typeof entry.url !== "string" || !entry.url) {
      report.malformed.push(`assets/manifest.json capturedFromNetwork.entries[${index}] (invalid asset path or URL)`);
      continue;
    }
    if (!resolveArtifactPath(dir, realDir, entry.localPath)) {
      report.malformed.push(`assets/manifest.json capturedFromNetwork.entries[${index}] (asset path escapes artifact root)`);
      continue;
    }
    report.capturedAssets.push(entry);
  }

  if (manifest.warnings != null) {
    if (!Array.isArray(manifest.warnings)) {
      report.malformed.push("manifest.warnings (expected an array)");
    } else {
      for (const warning of manifest.warnings) {
        if (typeof warning === "string") report.warnings.push(warning);
        else if (isRecord(warning) && typeof warning.message === "string") report.warnings.push(warning.message);
        else report.malformed.push("manifest.warnings (invalid entry)");
      }
    }
  }
  return report;
}
