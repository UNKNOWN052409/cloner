import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { launchBrowser } from "../browser.js";
import { DOM_EXTRACTOR_SCRIPT } from "../intelligence/dom-extractor.js";
import { resolveArtifactInputPath } from "../security/artifact-input.js";
import { analyzeFidelity, GEOMETRY_TOLERANCE_PX } from "./visual-fidelity-analyzer.js";

const MIME_TYPES = Object.freeze({
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
});

async function startProjectServer(projectRoot) {
  const root = fs.realpathSync(projectRoot);
  const server = http.createServer((request, response) => {
    if (!["GET", "HEAD"].includes(request.method || "")) {
      response.writeHead(405, { Allow: "GET, HEAD" });
      response.end();
      return;
    }
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(request.url || "/", "http://127.0.0.1").pathname);
    } catch {
      response.writeHead(400);
      response.end();
      return;
    }
    const segments = pathname.split(/[\\/]+/).filter(Boolean);
    if (!segments.length || segments.some((segment) => segment === "." || segment === ".." || segment.startsWith("."))) {
      response.writeHead(404);
      response.end();
      return;
    }
    const candidate = path.resolve(root, ...segments);
    let realFile;
    try {
      realFile = fs.realpathSync(candidate);
      const relative = path.relative(root, realFile);
      if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error("path escaped project root");
      }
      if (!fs.statSync(realFile).isFile()) throw new Error("not a file");
    } catch {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, {
      "Content-Type": MIME_TYPES[path.extname(realFile).toLowerCase()] || "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'self' data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'self'",
    });
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    fs.createReadStream(realFile).pipe(response);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}/`,
    close: () => new Promise((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve())
    ),
  };
}

function readJsonInside(root, relativePath) {
  const file = resolveArtifactInputPath(root, path.join(root, relativePath));
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function normalizedClasses(element) {
  return String(element?.cls || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .sort()
    .join(".");
}

function normalizedElementText(element) {
  return String(element?.text || "").replace(/\s+/g, " ").trim().toLowerCase();
}

export function mapResponsiveElementsToSource(elements, primaryElements) {
  const bySignature = new Map();
  const byDomPath = new Map();
  for (const source of primaryElements) {
    const signature = `${String(source?.tag || "").toLowerCase()}|${normalizedClasses(source)}`;
    if (!bySignature.has(signature)) bySignature.set(signature, []);
    bySignature.get(signature).push(source);
    if (typeof source?.domPath === "string" && source.domPath) {
      if (!byDomPath.has(source.domPath)) byDomPath.set(source.domPath, []);
      byDomPath.get(source.domPath).push(source);
    }
  }
  return elements.map((element) => {
    if (Number.isInteger(element?.i)) return element;
    const pathMatches = typeof element?.domPath === "string"
      ? byDomPath.get(element.domPath) || []
      : [];
    if (pathMatches.length === 1) {
      const source = pathMatches[0];
      const tagMatches = String(source?.tag || "").toLowerCase() === String(element?.tag || "").toLowerCase();
      const classesMatch = normalizedClasses(source) === normalizedClasses(element);
      const idsMatch = !source?.id || !element?.id || source.id === element.id;
      // The same DOM node can change text between sequential viewport captures
      // (for example a clock or live quote cell). A unique path plus matching
      // structural attributes is stronger identity evidence than volatile text.
      if (tagMatches && classesMatch && idsMatch) return { ...element, i: source.i };
    }
    const signature = `${String(element?.tag || "").toLowerCase()}|${normalizedClasses(element)}`;
    const candidates = bySignature.get(signature) || [];
    let matches = candidates;
    if (matches.length > 1) {
      const text = normalizedElementText(element);
      if (text) matches = matches.filter((candidate) => normalizedElementText(candidate) === text);
    }
    return matches.length === 1
      ? { ...element, i: matches[0].i }
      : element;
  });
}

function expectedViewports(manifest) {
  const specs = manifest?.configuration?.viewportSpecs;
  if (!Array.isArray(specs) || specs.length < 2) return null;
  const valid = specs.every((viewport) =>
    viewport &&
    typeof viewport.name === "string" &&
    viewport.name.trim().length > 0 &&
    Number.isInteger(viewport.width) &&
    viewport.width > 0 &&
    Number.isInteger(viewport.height) &&
    viewport.height > 0 &&
    (viewport.primary === undefined || typeof viewport.primary === "boolean")
  );
  if (!valid) return null;

  const names = new Set();
  const dimensions = new Set();
  let primaryCount = 0;
  for (const viewport of specs) {
    const name = viewport.name.trim().toLowerCase();
    const dimensionsKey = `${viewport.width}x${viewport.height}`;
    if (names.has(name) || dimensions.has(dimensionsKey)) return null;
    names.add(name);
    dimensions.add(dimensionsKey);
    if (viewport.primary === true) primaryCount++;
  }
  if (primaryCount > 1) return null;
  return specs;
}

export function deriveExpectedVisualComparisons(manifest) {
  const viewports = expectedViewports(manifest);
  const pages = Array.isArray(manifest?.pages) ? manifest.pages : [];
  if (!viewports || pages.length === 0) return null;

  const seenPageIds = new Set();
  const comparisons = [];
  for (const page of pages) {
    const pageId = page?.pageId;
    if (typeof pageId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(pageId) || seenPageIds.has(pageId)) {
      return null;
    }
    seenPageIds.add(pageId);
    for (const viewport of viewports) {
      comparisons.push({
        pageId,
        viewport: viewport.name,
        width: viewport.width,
        height: viewport.height,
      });
    }
  }
  return comparisons;
}

export function summarizeFidelity(fidelity, { pageId, file, viewport, width, height }) {
  // Evidence is untrusted input. Keep malformed values in the report for
  // diagnosis where practical, but never let coercion/defaulting turn them
  // into a passing measurement.
  const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  fidelity = object(fidelity) ? fidelity : {};
  const finiteNonnegative = (value, maximum = Number.MAX_VALUE) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= maximum;
  const count = (value, maximum = 1_000_000) => Number.isSafeInteger(value) && value >= 0 && value <= maximum;
  const px = fidelity.pixel;
  const diffPct = px?.diffPct;
  const pixelMetricsValid = object(px) && finiteNonnegative(diffPct, 100) &&
    finiteNonnegative(px.similarityPct, 100) && Math.abs(diffPct + px.similarityPct - 100) <= 0.02 &&
    finiteNonnegative(px.meanDelta, 255);
  const geometry = fidelity.geometry;
  const paired = geometry?.paired;
  const matched = geometry?.matched;
  const mismatched = geometry?.mismatched;
  const deltas = geometry?.deltas;
  const deltasValid = Array.isArray(deltas) && deltas.length <= 1_000_000 && deltas.length === paired &&
    deltas.every((delta) => object(delta) && count(delta.i, Number.MAX_SAFE_INTEGER) && finiteNonnegative(delta.errorPx) &&
      [delta.dx, delta.dy, delta.dw, delta.dh].every((value) => typeof value === "number" && Number.isFinite(value)) &&
      delta.errorPx === Math.max(Math.abs(delta.dx), Math.abs(delta.dy), Math.abs(delta.dw), Math.abs(delta.dh))) &&
    new Set(deltas.map(delta => delta.i)).size === paired;
  const geometryCountsValid = object(geometry) && count(matched) && count(paired) &&
    count(mismatched) && paired <= matched && mismatched <= paired && paired > 0 && deltasValid;
  const measuredErrors = deltasValid ? deltas.filter((delta) => delta.errorPx > GEOMETRY_TOLERANCE_PX).map((delta) => delta.errorPx) : [];
  const geometryErrorCountsAgree = geometryCountsValid && mismatched === measuredErrors.length &&
    (measuredErrors.length === 0
      ? geometry.meanErrorPx === 0 && geometry.maxErrorPx === 0
      : geometry.maxErrorPx === measuredErrors.reduce((maximum, value) => Math.max(maximum, value), 0) &&
        Math.abs(geometry.meanErrorPx - measuredErrors.reduce((sum, value) => sum + value, 0) / measuredErrors.length) <= 0.01);
  const geometryMetricsValid = geometryCountsValid && finiteNonnegative(geometry.meanErrorPx) &&
    finiteNonnegative(geometry.maxErrorPx) && geometry.meanErrorPx <= geometry.maxErrorPx && geometryErrorCountsAgree;
  const pixelPassed = pixelMetricsValid && diffPct < 60;
  const structureMeasured = geometryCountsValid && paired > 0;
  const dimensionsMatch =
    fidelity.screenshotDims?.original?.w === width &&
    fidelity.screenshotDims?.original?.h === height &&
    fidelity.screenshotDims?.clone?.w === width &&
    fidelity.screenshotDims?.clone?.h === height;
  const geometryMismatchRate = geometryCountsValid
    ? mismatched / paired
    : null;
  const geometryPassed = geometryMetricsValid && geometryMismatchRate !== null && geometryMismatchRate <= 0.3;
  const typography = fidelity.typography;
  const typographyCompared = object(typography) ? typography.fieldsCompared : 0;
  const typographyMismatchCount = object(typography) ? typography.mismatchCount : 0;
  const typographyMeasured = typography === undefined || (object(typography) &&
    count(typographyCompared) && count(typographyMismatchCount) && typographyMismatchCount <= typographyCompared &&
    count(typography.compared) && typography.compared <= matched && typographyCompared <= typography.compared * 5);
  const typographyMismatchRate = typographyCompared > 0 && count(typographyCompared) && count(typographyMismatchCount)
    ? typographyMismatchCount / typographyCompared
    : null;
  const typographyPassed = typographyMeasured && (typographyMismatchRate === null || typographyMismatchRate <= 0.3);
  const color = fidelity.color;
  const colorsCompared = object(color) ? color.fieldsCompared : 0;
  const colorMismatchCount = object(color) ? color.mismatchCount : 0;
  const colorMeasured = color === undefined || (object(color) && count(colorsCompared) &&
    count(colorMismatchCount) && colorMismatchCount <= colorsCompared && colorsCompared <= matched * 2);
  const colorMismatchRate = colorsCompared > 0 && count(colorsCompared) && count(colorMismatchCount)
    ? colorMismatchCount / colorsCompared
    : null;
  const colorPassed = colorMeasured && (colorMismatchRate === null || colorMismatchRate <= 0.3);
  const missingCount = fidelity.missing?.count;
  const extraCount = fidelity.extra?.count;
  const missingElements = fidelity.missing?.elements;
  const extraElements = fidelity.extra?.elements;
  const unmatchedCountsValid = count(missingCount) && count(extraCount) &&
    Array.isArray(missingElements) && Array.isArray(extraElements) &&
    missingElements.every(object) && extraElements.every(object) &&
    missingElements.length <= 1_000_000 && extraElements.length <= 1_000_000 &&
    missingElements.length === missingCount && extraElements.length === extraCount;
  const pairingMeasured =
    object(fidelity.pairing) && count(fidelity.pairing.ambiguous) &&
    Array.isArray(fidelity.pairing.unresolved) && fidelity.pairing.unresolved.length <= 20 &&
    fidelity.pairing.unresolved.length === Math.min(fidelity.pairing.ambiguous, 20);
  const ambiguousPairs = pairingMeasured ? fidelity.pairing.ambiguous : null;
  const identityPassed = pairingMeasured && ambiguousPairs === 0;
  return {
    pageId,
    file,
    viewport,
    width,
    height,
    screenshotDims: fidelity.screenshotDims,
    passed: pixelPassed && geometryPassed && typographyPassed && colorPassed && structureMeasured && dimensionsMatch && identityPassed && unmatchedCountsValid,
    pixel: {
      diffPct: Number.isFinite(diffPct) ? diffPct : null,
      similarityPct: fidelity.pixel?.similarityPct ?? null,
      meanDelta: fidelity.pixel?.meanDelta ?? null,
      thresholdDiffPct: 60,
    },
    geometry: {
      matched: count(matched) ? matched : 0,
      paired: count(paired) ? paired : 0,
      mismatched: count(mismatched) ? mismatched : 0,
      meanErrorPx: fidelity.geometry?.meanErrorPx ?? null,
      maxErrorPx: fidelity.geometry?.maxErrorPx ?? null,
      mismatchRate: geometryMismatchRate,
      maximumMismatchRate: 0.3,
      worstDeltas: (Array.isArray(deltas) ? deltas.filter(object) : [])
        .slice()
        .sort((a, b) => b.errorPx - a.errorPx)
        .slice(0, 5)
        .map(({ i, tag, cls, errorPx, dx, dy, dw, dh, rect }) => ({
          i,
          tag,
          cls,
          errorPx,
          dx,
          dy,
          dw,
          dh,
          sourceRect: rect || null,
          cloneRect: rect && [dx, dy, dw, dh].every(Number.isFinite)
            ? { x: rect.x + dx, y: rect.y + dy, w: rect.w + dw, h: rect.h + dh }
            : null,
        })),
    },
    pairing: {
      ambiguous: ambiguousPairs,
      unresolved: pairingMeasured ? fidelity.pairing.unresolved : [],
    },
    typography: {
      compared: typography?.compared ?? 0,
      mismatches: typographyMismatchCount,
      mismatchRate: typographyMismatchRate,
    },
    color: {
      compared: colorsCompared,
      mismatches: colorMismatchCount,
      mismatchRate: colorMismatchRate,
    },
    missingElements: count(missingCount) ? missingCount : 0,
    extraElements: count(extraCount) ? extraCount : 0,
    missing: (Array.isArray(missingElements) ? missingElements.filter(object) : [])
      .slice(0, 20)
      .map(({ i, tag, cls, rect }) => ({ i: i ?? null, tag: tag || null, cls: cls || null, rect: rect || null })),
    extra: (Array.isArray(extraElements) ? extraElements.filter(object) : [])
      .slice(0, 20)
      .map(({ i, tag, cls, rect }) => ({ i: i ?? null, tag: tag || null, cls: cls || null, rect: rect || null })),
    checks: {
      pixelPassed,
      geometryPassed,
      typographyPassed,
      colorPassed,
      identityMeasured: pairingMeasured,
      identityPassed,
      structureMeasured,
      dimensionsMatch,
    },
  };
}

/**
 * Compare each generated route with its captured source at the primary and
 * every recorded responsive viewport. Missing source evidence is reported as
 * unverified and blocks the v2 visual acceptance gate.
 */
export async function verifyProjectVisualCoverage(cloneDir, artifactsDir, opts = {}) {
  const result = {
    passed: false,
    expected: 0,
    measured: 0,
    expectedComparisons: [],
    comparisons: [],
    limitations: [],
  };
  let manifest;
  let reconstruction;
  try {
    manifest = readJsonInside(artifactsDir, "manifest.json");
    reconstruction = readJsonInside(cloneDir, "reconstruction-report.json");
  } catch (error) {
    result.limitations.push(`visual evidence manifest unavailable: ${String(error?.message || error).slice(0, 120)}`);
    return result;
  }

  const viewports = expectedViewports(manifest);
  if (!viewports) {
    result.limitations.push("viewport specifications are missing or invalid");
    return result;
  }
  const primary = viewports.find((viewport) => viewport.primary) || viewports[0];
  const secondary = viewports.filter((viewport) => viewport !== primary);
  const sourcePages = Array.isArray(manifest.pages) ? manifest.pages : [];
  const generatedPages = Array.isArray(reconstruction.pageFiles) ? reconstruction.pageFiles : [];
  const generatedByPageId = new Map(generatedPages.map((page) => [page.pageId, page]));
  const manifestExpectedComparisons = deriveExpectedVisualComparisons(manifest);
  result.expectedComparisons = manifestExpectedComparisons || [];
  const sourcePageIds = new Set();
  for (const sourcePage of sourcePages) {
    const pageId = sourcePage?.pageId;
    if (typeof pageId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(pageId)) continue;
    if (sourcePageIds.has(pageId)) {
      result.limitations.push(`source manifest repeats page identifier ${pageId}`);
      continue;
    }
    sourcePageIds.add(pageId);
  }
  if (!manifestExpectedComparisons) {
    result.limitations.push("source manifest cannot produce a unique, valid page/viewport comparison set");
  }
  const generatedPageIds = new Set();
  const generatedFiles = new Set();
  for (const generatedPage of generatedPages) {
    const pageId = generatedPage?.pageId;
    if (typeof pageId === "string" && generatedPageIds.has(pageId)) {
      result.limitations.push(`reconstruction report repeats generated page mapping ${pageId}`);
    }
    if (typeof pageId === "string") generatedPageIds.add(pageId);
    if (typeof generatedPage?.file === "string") {
      let fileKey = path.resolve(cloneDir, generatedPage.file).split(path.sep).join("/");
      if (process.platform === "win32") fileKey = fileKey.toLowerCase();
      if (generatedFiles.has(fileKey)) {
        result.limitations.push("multiple source pages map to the same generated file");
      }
      generatedFiles.add(fileKey);
    }
  }
  if (!sourcePages.length) result.limitations.push("source manifest contains no explored pages");
  if (!generatedPages.length) result.limitations.push("reconstruction report contains no generated page map");

  const work = [];
  for (const sourcePage of sourcePages) {
    const pageId = sourcePage?.pageId;
    if (typeof pageId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(pageId)) {
      result.limitations.push("source manifest contains an invalid page identifier");
      continue;
    }
    const generatedPage = generatedByPageId.get(pageId);
    if (!generatedPage || typeof generatedPage.file !== "string") {
      result.limitations.push(`${pageId}: generated page mapping is missing`);
      continue;
    }

    let originalDom;
    try {
      originalDom = readJsonInside(artifactsDir, path.join("pages", pageId, "dom.json"));
    } catch (error) {
      result.limitations.push(`${pageId}: primary DOM evidence unavailable (${String(error?.message || error).slice(0, 100)})`);
      continue;
    }
    const primaryShot = path.join("pages", pageId, "screenshot-viewport.png");
    const safePrimaryShot = path.join(artifactsDir, primaryShot);
    if (!fs.existsSync(safePrimaryShot)) {
      result.limitations.push(`${pageId}: primary screenshot unavailable`);
    } else if (!Array.isArray(originalDom?.elements) || originalDom.elements.length === 0) {
      result.limitations.push(`${pageId}: primary DOM element evidence is empty`);
    } else {
      work.push({
        pageId,
        generatedPage,
        viewport: primary,
        elements: originalDom.elements,
        screenshot: primaryShot,
      });
    }

    let responsive;
    try {
      responsive = readJsonInside(artifactsDir, path.join("pages", pageId, "responsive.json"));
    } catch (error) {
      result.limitations.push(`${pageId}: responsive captures unavailable (${String(error?.message || error).slice(0, 100)})`);
      continue;
    }
    for (const viewport of secondary) {
      const capture = (responsive.captures || []).find((entry) =>
        entry?.width === viewport.width &&
        (!entry.viewport || entry.viewport === viewport.name)
      );
      if (!capture) {
        result.limitations.push(`${pageId}: responsive capture missing for ${viewport.name} (${viewport.width}px)`);
        continue;
      }
      if (!Array.isArray(capture.elements) || capture.elements.length === 0) {
        result.limitations.push(`${pageId}: element evidence missing for ${viewport.name} (${viewport.width}px)`);
        continue;
      }
      if (typeof capture.screenshotRef !== "string" || !capture.screenshotRef) {
        result.limitations.push(`${pageId}: screenshot missing for ${viewport.name} (${viewport.width}px)`);
        continue;
      }
      work.push({
        pageId,
        generatedPage,
        viewport,
        elements: mapResponsiveElementsToSource(capture.elements, originalDom.elements),
        screenshot: capture.screenshotRef,
      });
    }
  }

  result.expected = sourcePages.length * viewports.length;
  const browser = await launchBrowser({ headless: true }).catch((error) => {
    result.limitations.push(`visual verification browser unavailable: ${String(error?.message || error).slice(0, 120)}`);
    return null;
  });
  if (!browser) return result;

  let context;
  let projectServer;
  try {
    projectServer = await startProjectServer(cloneDir);
    context = await browser.newContext({
      viewport: { width: primary.width, height: primary.height },
      deviceScaleFactor: 1,
      serviceWorkers: "block",
    });
    const projectOrigin = new URL(projectServer.baseUrl).origin;
    await context.route("**/*", async (route) => {
      try {
        const requestUrl = new URL(route.request().url());
        if (requestUrl.origin === projectOrigin || requestUrl.protocol === "data:") return route.continue();
        return route.abort();
      } catch {
        return route.abort();
      }
    });
    const page = await context.newPage();
    const settleMs = Number.isFinite(opts.settleMs) && opts.settleMs >= 0 ? opts.settleMs : 150;

    for (const item of work) {
      const { pageId, generatedPage, viewport } = item;
      try {
        const originalScreenshot = resolveArtifactInputPath(artifactsDir, path.join(artifactsDir, item.screenshot));
        resolveArtifactInputPath(cloneDir, path.join(cloneDir, generatedPage.file));
        if (!Array.isArray(item.elements) || item.elements.length === 0) {
          throw new Error("source element evidence is empty");
        }
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        const relativePage = generatedPage.file.split(/[\\/]+/).map(encodeURIComponent).join("/");
        await page.goto(new URL(relativePage, projectServer.baseUrl).href, { waitUntil: "load", timeout: 30000 });
        await page.waitForTimeout(settleMs);
        const cloneScreenshot = await page.screenshot({ fullPage: false, timeout: 20000 });
        const cloneDom = await page.evaluate(DOM_EXTRACTOR_SCRIPT);
        const fidelity = await analyzeFidelity(
          originalScreenshot,
          cloneScreenshot,
          item.elements,
          Array.isArray(cloneDom?.elements) ? cloneDom.elements : [],
          { page }
        );
        result.comparisons.push(summarizeFidelity(fidelity, {
          pageId,
          file: generatedPage.file,
          viewport: viewport.name,
          width: viewport.width,
          height: viewport.height,
        }));
      } catch (error) {
        result.comparisons.push({
          pageId,
          file: generatedPage.file,
          viewport: viewport.name,
          width: viewport.width,
          height: viewport.height,
          passed: false,
          error: String(error?.message || error).slice(0, 160),
        });
      }
    }
    result.measured = result.comparisons.length;
  } catch (error) {
    result.limitations.push(`visual verification failed: ${String(error?.message || error).slice(0, 120)}`);
  } finally {
    if (context) await context.close().catch(() => {});
    if (projectServer) await projectServer.close().catch(() => {});
    await browser.close().catch(() => {});
  }

  const failed = result.comparisons.filter((comparison) => comparison.passed !== true);
  if (failed.length) {
    result.limitations.push(`${failed.length}/${result.comparisons.length} page/viewport visual comparisons failed one or more pixel, geometry, identity, typography, color, or dimension checks`);
  }
  const ambiguous = result.comparisons.filter((comparison) => (comparison.pairing?.ambiguous || 0) > 0);
  if (ambiguous.length) {
    const unresolved = ambiguous.reduce((count, comparison) => count + comparison.pairing.ambiguous, 0);
    result.limitations.push(`${unresolved} element identities remain ambiguous across ${ambiguous.length} page/viewport comparisons`);
  }
  const identityUnmeasured = result.comparisons.filter((comparison) => comparison.checks?.identityMeasured !== true);
  if (identityUnmeasured.length) {
    result.limitations.push(`element identity pairing was not measured for ${identityUnmeasured.length} page/viewport comparisons`);
  }
  if (result.measured !== result.expected) {
    result.limitations.push(`${result.measured}/${result.expected} expected page/viewport comparisons were measurable`);
  }
  result.passed = result.limitations.length === 0 && result.measured === result.expected;
  return result;
}
