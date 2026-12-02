process.env.CLONER_ALLOW_PRIVATE_TARGETS = "1"; // G5.3 SSRF guard: loopback fixture targets — documented opt-in (production default stays strict)
// Exploration-engine fixture test (Phase 1): boots each of the four static
// fixture sites (scripts/fixtures/*) on an ephemeral server, runs the real
// pipeline (runExplorationJob) against it with tight budgets, and asserts the
// §15 artifact contract per fixture — job completed, routes discovered (SPA:
// hash routes appear via the SPA recorder), states recorded, dom.json sampled,
// screenshots, graph files, manifest.schemaVersion, and no credential-shaped
// keys anywhere in the artifact JSON.
//
// Run: node scripts/test-exploration-fixtures.mjs   (exit 1 on any failure)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { autoScroll, launchBrowser, newContext } from "../src/browser.js";
import { runFixtureExplorationJob } from "./lib/target-authorization-fixture.mjs";
import { deriveInteractionRecords } from "../src/reconstruction/reconstruction-pipeline.js";
import { startFixtureServer } from "./fixtures/server.mjs";
import { sites } from "./fixtures/index.mjs";
import { normalizeTargetAuthorization } from "../src/security/target-authorization.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ARTIFACTS = path.join(ROOT, "artifacts");

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  ok ? pass++ : fail++;
};

// tight budgets mandated for every fixture job
const BUDGETS = { maxRoutes: 4, maxStatesPerPage: 8, maxTotalTimeMs: 90000 };

// credential-shaped JSON keys (redact() in src/storage/artifact-store.js masks
// the same family; bare "auth"/"sessionId" are legitimate manifest/log keys and
// deliberately excluded) plus obvious credential value shapes
const CRED_KEY_RE = /"(?:password|passwd|secret|token|api[-_]?key|apikey|authorization|cookie|cookies|private[-_]?key|session[-_]?token|access[-_]?token|refresh[-_]?token|credentials?)"\s*:/i;
const CRED_VALUE_RE = /(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/i;

function walkJsonFiles(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkJsonFiles(full, out);
    else if (e.name.endsWith(".json")) out.push(full);
  }
  return out;
}

const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));

// ---- assertions shared by every fixture ----
function commonChecks(name, { jobId, artifactsDir, manifest, elapsed }) {
  check(`${name}: job completed`, manifest.status === "completed", `status=${manifest.status} jobId=${jobId}`);
  check(`${name}: manifest.schemaVersion present`, manifest.schemaVersion === "1.0.0", String(manifest.schemaVersion));
  check(`${name}: tight budgets applied`, manifest.configuration?.budgets?.maxRoutes === 4 && manifest.configuration?.budgets?.maxStatesPerPage === 8 && manifest.configuration?.budgets?.maxTotalTimeMs === 90000, JSON.stringify(manifest.configuration?.budgets));

  check(`${name}: routes discovered`, manifest.discoveredRoutes >= 1, `${manifest.discoveredRoutes} route(s)`);
  check(`${name}: states recorded`, manifest.discoveredStates >= 1, `${manifest.discoveredStates} state(s)`);

  const graphFiles = ["routes.json", "states.json", "transitions.json"];
  const graphOk = graphFiles.every((f) => fs.existsSync(path.join(artifactsDir, "graph", f)));
  check(`${name}: graph files exist`, graphOk, graphFiles.join(", "));
  if (graphOk) {
    const states = readJson(path.join(artifactsDir, "graph", "states.json"));
    check(`${name}: graph states.json count matches manifest`, states.stats?.nodes === manifest.discoveredStates, `states.json=${states.stats?.nodes} manifest=${manifest.discoveredStates}`);
  }

  check(`${name}: asset manifest exists`, fs.existsSync(path.join(artifactsDir, "assets", "manifest.json")));
  const reportFiles = ["exploration-summary.json", "coverage-report.json", "failures.json"];
  check(`${name}: reports written`, reportFiles.every((f) => fs.existsSync(path.join(artifactsDir, "reports", f))), reportFiles.join(", "));

  // per explored page: dom.json sampled > 0 + screenshot exists
  let pagesSeen = manifest.pages.length > 0;
  let domOk = pagesSeen, shotsOk = pagesSeen;
  for (const p of manifest.pages) {
    const domPath = path.join(artifactsDir, "pages", p.pageId, "dom.json");
    if (!fs.existsSync(domPath)) { domOk = false; shotsOk = false; continue; }
    const dom = readJson(domPath);
    if (!(dom.sampled > 0)) domOk = false;
    if (!fs.existsSync(path.join(artifactsDir, "pages", p.pageId, "screenshot-viewport.png"))) shotsOk = false;
  }
  check(`${name}: dom.json sampled > 0 for every explored page (${manifest.pages.length})`, pagesSeen && domOk);
  check(`${name}: screenshot exists for every explored page`, pagesSeen && shotsOk);

  // no credential-shaped keys/values in ANY artifact JSON under the job dir
  const offenders = [];
  for (const f of walkJsonFiles(artifactsDir)) {
    const text = fs.readFileSync(f, "utf8");
    if (CRED_KEY_RE.test(text) || CRED_VALUE_RE.test(text)) offenders.push(path.relative(artifactsDir, f));
  }
  check(`${name}: no credentials in artifact JSON`, offenders.length === 0, offenders.length ? offenders.join(", ") : "clean");

  check(`${name}: job inside 90s total budget`, elapsed < 90, elapsed.toFixed(1) + "s");
}

// ---- per-fixture assertions ----
function multiRouteChecks(name, { artifactsDir, manifest }) {
  check(`${name}: 4 routes discovered via nav`, manifest.discoveredRoutes >= 4, `${manifest.discoveredRoutes} route(s)`);
  check(`${name}: all 4 pages explored`, manifest.pages.length === 4, manifest.pages.map((p) => p.pageId).join(","));
  const routes = readJson(path.join(artifactsDir, "graph", "routes.json")).routes.map((r) => new URL(r.url).pathname);
  check(`${name}: routes.json lists the 4 site paths`, ["/", "/products", "/pricing", "/about"].every((p) => routes.includes(p)), routes.join(" "));
  check(`${name}: one root state per route`, manifest.discoveredStates >= 4, `${manifest.discoveredStates} state(s)`);
}

function spaHashChecks(name, { artifactsDir, manifest }) {
  const routes = readJson(path.join(artifactsDir, "graph", "routes.json")).routes;
  const spa = routes.filter((r) => r.source === "spa-transition" && r.url.includes("?route="));
  check(`${name}: hash routes appear via the SPA recorder`, spa.length >= 2, `${spa.length} spa-transition route(s): ${spa.map((r) => r.url).join(" ")}`);
  check(`${name}: hash routes counted in manifest`, manifest.discoveredRoutes >= 3, `${manifest.discoveredRoutes} route(s)`);
  check(`${name}: seed page explored once`, manifest.pages.length === 1, manifest.pages.map((p) => p.pageId).join(","));
  check(`${name}: root state recorded`, manifest.discoveredStates >= 1, `${manifest.discoveredStates} state(s)`);
}

function widgetsChecks(name, { artifactsDir, manifest }) {
  const states = readJson(path.join(artifactsDir, "graph", "states.json"));
  const requiredInteractionStates = ["Options menu", "Open preferences"];
  const evidencedInteractionStates = requiredInteractionStates.filter((interaction) =>
    states.nodes.some((node) =>
      node.status === "in-url" &&
      String(node.interaction || "").trim().toLowerCase() === interaction.toLowerCase() &&
      node.domRef &&
      fs.existsSync(path.join(artifactsDir, node.domRef)) &&
      node.screenshotRef &&
      fs.existsSync(path.join(artifactsDir, node.screenshotRef))
    )
  );
  check(
    `${name}: dropdown and modal interaction states have DOM + screenshot evidence`,
    evidencedInteractionStates.length === requiredInteractionStates.length,
    `${evidencedInteractionStates.length}/${requiredInteractionStates.length} evidenced: ${evidencedInteractionStates.join(", ")}`,
  );
  check(`${name}: root page state explored`, states.nodes.some((n) => n.status === "explored"), `${states.nodes.length} node(s)`);
  check(`${name}: transition edges recorded`, states.edges.length >= 2, `${states.edges.length} edge(s)`);
  check(`${name}: exploration report written`, fs.existsSync(path.join(artifactsDir, "exploration.json")) && fs.existsSync(path.join(artifactsDir, "exploration.md")));
  const exploration = readJson(path.join(artifactsDir, "exploration.json"));
  const replayRecords = deriveInteractionRecords(artifactsDir);
  check(`${name}: captured overlay behaviors survive v2 report finalization`,
    exploration.behaviors.length > 0,
    `${exploration.behaviors.length} behavior(s)`);
  check(`${name}: captured overlay behaviors resolve to replay records`,
    replayRecords.length > 0,
    `${replayRecords.length} replay record(s)`);
  const dom = readJson(path.join(artifactsDir, "pages", manifest.pages[0].pageId, "dom.json"));
  const inputs = dom.elements.filter((e) => e.tag === "input").length;
  check(`${name}: form inputs extracted into dom.json`, inputs >= 2, `${inputs} input element(s)`);
}

// direct HTTP sanity of the lazy-scroll feed contract (no browser involved)
async function lazyScrollSanity(base) {
  for (let b = 0; b <= 5; b++) {
    const j = await (await fetch(base + "/api/items?batch=" + b)).json();
    check(`lazy-scroll: batch ${b} returns 5 items`, j.items?.length === 5, `got ${j.items?.length}`);
  }
  const j6 = await (await fetch(base + "/api/items?batch=6")).json();
  check("lazy-scroll: batch limit enforced at 5", j6.items.length === 0 && j6.done === true, JSON.stringify(j6));
  const img = await fetch(base + "/img/photo-1.png");
  const buf = Buffer.from(await img.arrayBuffer());
  const isPng = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  check("lazy-scroll: image endpoint serves PNG", img.status === 200 && (img.headers.get("content-type") || "").includes("image/png") && isPng, `${buf.length}B`);
}

async function nestedScrollBoundChecks() {
  let browser;
  let context;
  try {
    browser = await launchBrowser();
    context = await newContext(browser, {
      requestGuard: false,
      viewport: { width: 800, height: 600 },
    });
    const page = await context.newPage();
    const twoScrollers = `<!doctype html><style>
      body{margin:0}.scroller{height:100px;overflow-y:auto}
      .spacer{height:400px}
    </style>
    <div style="height:900px"></div>
    <div class="scroller" id="first"><div class="spacer"></div></div>
    <div class="scroller" id="second"><div class="spacer"></div></div>
    <div style="height:900px"></div>`;

    await page.setContent(twoScrollers);
    await page.evaluate(() => {
      document.getElementById("first").scrollTop = 73;
      document.documentElement.scrollTop = 250;
      document.documentElement.style.setProperty("scroll-behavior", "smooth", "important");
      document.getElementById("first").style.setProperty("scroll-behavior", "smooth", "important");
      document.getElementById("first").style.setProperty("scroll-snap-type", "y mandatory", "important");
    });
    const originalPositions = await page.evaluate(() => ({
      document: window.scrollY,
      nested: document.getElementById("first").scrollTop,
      documentBehavior: [
        document.documentElement.style.getPropertyValue("scroll-behavior"),
        document.documentElement.style.getPropertyPriority("scroll-behavior"),
      ],
      nestedBehavior: [
        document.getElementById("first").style.getPropertyValue("scroll-behavior"),
        document.getElementById("first").style.getPropertyPriority("scroll-behavior"),
      ],
      nestedSnap: [
        document.getElementById("first").style.getPropertyValue("scroll-snap-type"),
        document.getElementById("first").style.getPropertyPriority("scroll-snap-type"),
      ],
    }));
    const containerCapped = await autoScroll(page, {
      maxDistance: 1000,
      maxNestedDistance: 1000,
      maxNestedContainers: 1,
      stepDelayMs: 0,
      maxSteps: 20,
      bottomSettleMs: 0,
      maxDurationMs: 1500,
      timeoutMs: 3500,
    });
    check("nested scroll bounds: container cap reports omitted scrollers",
      containerCapped?.nested?.detected === 2 &&
      containerCapped.nested.visited === 1 &&
      containerCapped.nested.skipped === 1 &&
      containerCapped.nested.complete === false &&
      containerCapped.capped === true,
      JSON.stringify(containerCapped?.nested || null));
    const restoredPositions = await page.evaluate(() => ({
      document: window.scrollY,
      nested: document.getElementById("first").scrollTop,
      documentBehavior: [
        document.documentElement.style.getPropertyValue("scroll-behavior"),
        document.documentElement.style.getPropertyPriority("scroll-behavior"),
      ],
      nestedBehavior: [
        document.getElementById("first").style.getPropertyValue("scroll-behavior"),
        document.getElementById("first").style.getPropertyPriority("scroll-behavior"),
      ],
      nestedSnap: [
        document.getElementById("first").style.getPropertyValue("scroll-snap-type"),
        document.getElementById("first").style.getPropertyPriority("scroll-snap-type"),
      ],
    }));
    check("nested scroll bounds: original document and nested positions are restored",
      JSON.stringify(restoredPositions) === JSON.stringify(originalPositions),
      `${JSON.stringify(originalPositions)} → ${JSON.stringify(restoredPositions)}`);

    await page.setContent(twoScrollers);
    const scanCapped = await autoScroll(page, {
      maxDistance: 1000,
      maxNestedDistance: 1000,
      maxNodesToInspect: 1,
      stepDelayMs: 0,
      maxSteps: 20,
      bottomSettleMs: 0,
      maxDurationMs: 1500,
      timeoutMs: 3500,
    });
    check("nested scroll bounds: node-scan cap reports incomplete discovery",
      scanCapped?.nested?.scanCapped === true &&
      scanCapped.nested.scannedNodes === 1 &&
      scanCapped.nested.complete === false &&
      scanCapped.capped === true,
      JSON.stringify(scanCapped?.nested || null));
  } catch (error) {
    check("nested scroll bounds: bounded browser probes completed", false, String(error?.message || error).slice(0, 240));
  } finally {
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }
}

async function horizontalScrollBoundChecks() {
  let browser;
  let context;
  try {
    browser = await launchBrowser();
    context = await newContext(browser, {
      requestGuard: false,
      viewport: { width: 800, height: 600 },
    });
    const page = await context.newPage();
    await page.setContent(`<!doctype html><style>
      body{margin:0}.scroller{width:120px;height:100px;overflow:auto}
      .track{width:720px;height:320px}
    </style>
    <div class="scroller" id="first"><div class="track"></div></div>
    <div class="scroller" id="second"><div class="track"></div></div>`);
    await page.evaluate(() => {
      document.getElementById("first").scrollLeft = 73;
      document.getElementById("first").scrollTop = 33;
      document.getElementById("second").scrollLeft = 41;
      document.getElementById("second").scrollTop = 19;
      document.getElementById("first").style.setProperty("scroll-behavior", "smooth", "important");
      document.getElementById("first").style.setProperty("scroll-snap-type", "both mandatory", "important");
    });
    const original = await page.evaluate(() => ({
      first: document.getElementById("first").scrollLeft,
      firstTop: document.getElementById("first").scrollTop,
      second: document.getElementById("second").scrollLeft,
      secondTop: document.getElementById("second").scrollTop,
      behavior: [
        document.getElementById("first").style.getPropertyValue("scroll-behavior"),
        document.getElementById("first").style.getPropertyPriority("scroll-behavior"),
      ],
      snap: [
        document.getElementById("first").style.getPropertyValue("scroll-snap-type"),
        document.getElementById("first").style.getPropertyPriority("scroll-snap-type"),
      ],
    }));
    const containerCapped = await autoScroll(page, {
      maxDistance: 1000,
      maxNestedDistance: 2000,
      maxNestedContainers: 1,
      stepDelayMs: 0,
      maxSteps: 30,
      bottomSettleMs: 0,
      maxDurationMs: 1500,
      timeoutMs: 3500,
    });
    check("horizontal scroll bounds: container cap reports omitted scrollers",
      containerCapped?.horizontal?.detected === 2 &&
      containerCapped.horizontal.visited === 1 &&
      containerCapped.horizontal.skipped === 1 &&
      containerCapped.horizontal.complete === false &&
      containerCapped?.nested?.detected === 2 &&
      containerCapped.nested.visited === 1 &&
      containerCapped.nested.skipped === 1 &&
      containerCapped.capped === true,
      JSON.stringify({ vertical: containerCapped?.nested || null, horizontal: containerCapped?.horizontal || null }));
    const restored = await page.evaluate(() => ({
      first: document.getElementById("first").scrollLeft,
      firstTop: document.getElementById("first").scrollTop,
      second: document.getElementById("second").scrollLeft,
      secondTop: document.getElementById("second").scrollTop,
      behavior: [
        document.getElementById("first").style.getPropertyValue("scroll-behavior"),
        document.getElementById("first").style.getPropertyPriority("scroll-behavior"),
      ],
      snap: [
        document.getElementById("first").style.getPropertyValue("scroll-snap-type"),
        document.getElementById("first").style.getPropertyPriority("scroll-snap-type"),
      ],
    }));
    check("horizontal scroll bounds: original offsets and scroll styles are restored",
      JSON.stringify(restored) === JSON.stringify(original),
      `${JSON.stringify(original)} → ${JSON.stringify(restored)}`);

    await page.setContent(`<!doctype html><style>
      body{margin:0}.scroller{width:120px;height:100px;overflow-x:auto;overflow-y:hidden}
      .track{width:1200px;height:90px}
    </style><div class="scroller" id="limited"><div class="track"></div></div>`);
    const distanceCapped = await autoScroll(page, {
      maxDistance: 1000,
      maxNestedDistance: 75,
      maxNestedContainers: 2,
      stepDelayMs: 0,
      maxSteps: 30,
      bottomSettleMs: 0,
      maxDurationMs: 1500,
      timeoutMs: 3500,
    });
    check("horizontal scroll bounds: distance cap reports incomplete coverage",
      distanceCapped?.horizontal?.detected === 1 &&
      distanceCapped.horizontal.distance <= 75 &&
      distanceCapped.horizontal.results?.[0]?.capped === true &&
      distanceCapped.capped === true,
      JSON.stringify(distanceCapped?.horizontal || null));

    await page.setContent(`<!doctype html><style>
      body{margin:0}.scroller{width:120px;height:100px;overflow-x:auto;overflow-y:hidden}
      .track{width:720px;height:90px}
    </style>
    <div class="scroller" id="first"><div class="track"></div></div>
    <div class="scroller" id="second"><div class="track"></div></div>`);
    const horizontalOnlyCap = await autoScroll(page, {
      maxDistance: 1000,
      maxNestedDistance: 2000,
      maxNestedContainers: 1,
      stepDelayMs: 0,
      maxSteps: 30,
      bottomSettleMs: 0,
      maxDurationMs: 1500,
      timeoutMs: 3500,
    });
    check("horizontal scroll bounds: horizontal-only cap preserves independent vertical status",
      horizontalOnlyCap?.nested?.complete === true &&
      horizontalOnlyCap?.horizontal?.complete === false &&
      horizontalOnlyCap.horizontal.detected === 2 &&
      horizontalOnlyCap.horizontal.skipped === 1 &&
      horizontalOnlyCap.capped === true,
      JSON.stringify({ vertical: horizontalOnlyCap?.nested || null, horizontal: horizontalOnlyCap?.horizontal || null }));

    await page.setContent(`<!doctype html><style>
      html{scroll-behavior:smooth}body{margin:0}
      #wide{width:1800px;height:80px;background:linear-gradient(90deg,#345,#eee)}
      #tall{height:1400px}
    </style><div id="wide"></div><div id="tall"></div>`);
    const originalDocumentPosition = await page.evaluate(() => {
      const root = document.documentElement;
      root.style.setProperty("scroll-behavior", "auto", "important");
      window.scrollTo(25, 50);
      root.style.setProperty("scroll-behavior", "smooth", "important");
      return {
        x: window.scrollX,
        y: window.scrollY,
        behavior: [
          root.style.getPropertyValue("scroll-behavior"),
          root.style.getPropertyPriority("scroll-behavior"),
        ],
      };
    });
    const documentDistanceCapped = await autoScroll(page, {
      maxDistance: 75,
      maxNestedDistance: 1000,
      maxNestedContainers: 2,
      stepDelayMs: 0,
      maxSteps: 30,
      bottomSettleMs: 0,
      maxDurationMs: 1500,
      timeoutMs: 3500,
    });
    const restoredDocumentPosition = await page.evaluate(() => ({
      x: window.scrollX,
      y: window.scrollY,
      behavior: [
        document.documentElement.style.getPropertyValue("scroll-behavior"),
        document.documentElement.style.getPropertyPriority("scroll-behavior"),
      ],
    }));
    check("document horizontal bounds: distance cap is reported and page position/style restored",
      documentDistanceCapped?.documentHorizontal?.detected === 1 &&
      documentDistanceCapped.documentHorizontal.distance <= 75 &&
      documentDistanceCapped.documentHorizontal.results?.[0]?.capped === true &&
      documentDistanceCapped.documentHorizontal.complete === false &&
      JSON.stringify(restoredDocumentPosition) === JSON.stringify(originalDocumentPosition) &&
      documentDistanceCapped.capped === true,
      JSON.stringify({
        horizontal: documentDistanceCapped?.documentHorizontal || null,
        original: originalDocumentPosition,
        restored: restoredDocumentPosition,
      }));

    await page.setContent(`<!doctype html><html dir="rtl"><style>
      body{margin:0}#wide{width:1800px;height:80px}
    </style><body><div id="wide"></div></body></html>`);
    const rtlDocumentScroll = await autoScroll(page, {
      maxDistance: 2000,
      maxNestedDistance: 1000,
      maxNestedContainers: 2,
      stepDelayMs: 0,
      maxSteps: 30,
      bottomSettleMs: 0,
      maxDurationMs: 1500,
      timeoutMs: 3500,
    });
    check("document horizontal bounds: RTL document reaches the opposite edge and restores its origin",
      rtlDocumentScroll?.documentHorizontal?.detected === 1 &&
      rtlDocumentScroll.documentHorizontal.complete === true &&
      rtlDocumentScroll.documentHorizontal.distance > 0 &&
      rtlDocumentScroll.documentHorizontal.results?.[0]?.reachedEnd === true &&
      await page.evaluate(() => window.scrollX) === 0,
      JSON.stringify(rtlDocumentScroll?.documentHorizontal || null));
  } catch (error) {
    check("horizontal scroll bounds: bounded browser probes completed", false, String(error?.message || error).slice(0, 240));
  } finally {
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }
}

async function lazyScrollChecks(name, { base, artifactsDir, manifest }) {
  await lazyScrollSanity(base);
  const sourcePage = manifest.pages.find((page) => !page.stateOf) || manifest.pages[0];
  const scrollCapture = sourcePage?.scrollCapture;
  check(`${name}: manifest records bounded page-scroll coverage`,
    scrollCapture?.scope === "document" &&
    scrollCapture?.status === "complete" &&
    scrollCapture.reachedBottom === true &&
    Number.isSafeInteger(scrollCapture.distance) &&
    scrollCapture.distance >= 1800 &&
    scrollCapture.distance <= 8000,
    JSON.stringify(scrollCapture || null));
  const nestedCapture = scrollCapture?.nested;
  check(`${name}: nested scroll coverage records the detected panel`,
    nestedCapture?.complete === true &&
    nestedCapture.detected === 1 &&
    nestedCapture.visited === 1 &&
    nestedCapture.skipped === 0,
    JSON.stringify(nestedCapture || null));
  const horizontalCapture = scrollCapture?.horizontal;
  check(`${name}: horizontal scroll coverage records both gallery directions`,
    horizontalCapture?.complete === true &&
    horizontalCapture.detected === 2 &&
    horizontalCapture.visited === 2 &&
    horizontalCapture.skipped === 0 &&
    horizontalCapture.results?.every((result) => result.reachedEnd && !result.capped),
    JSON.stringify(horizontalCapture || null));
  const documentHorizontalCapture = scrollCapture?.documentHorizontal;
  check(`${name}: document horizontal coverage is bounded and complete`,
    documentHorizontalCapture?.detected === 1 &&
    documentHorizontalCapture.visited === 1 &&
    documentHorizontalCapture.skipped === 0 &&
    documentHorizontalCapture.complete === true &&
    documentHorizontalCapture.results?.[0]?.reachedEnd === true &&
    !documentHorizontalCapture.results[0].capped,
    JSON.stringify(documentHorizontalCapture || null));
  const net = readJson(path.join(artifactsDir, "pages", manifest.pages[0].pageId, "network.json"));
  check(`${name}: network.json contains the initial feed response`,
    Array.isArray(net.entries) && net.entries.some((entry) =>
      entry.phase === "response" &&
      entry.status === 200 &&
      new URL(entry.url).pathname === "/api/items" &&
      new URL(entry.url).searchParams.get("batch") === "0"
    ),
    `entries=${net.entries?.length}`);
  const dom = readJson(path.join(artifactsDir, "pages", manifest.pages[0].pageId, "dom.json"));
  const imgs = dom.elements.filter((element) => element.tag === "img");
  const loadedImages = imgs.filter((element) => {
    try { return new URL(element.src).pathname.startsWith("/img/photo-"); } catch { return false; }
  });
  check(`${name}: all first-batch lazy images load before the DOM snapshot`,
    loadedImages.length >= 5,
    `${loadedImages.length}/${imgs.length} captured image src values`);
  const deepImage = imgs.find((element) => element.id === "deep-lazy");
  let deepImageLoaded = false;
  try { deepImageLoaded = new URL(deepImage?.src).pathname === "/img/photo-99.png"; } catch {}
  check(`${name}: bounded page scroll loads deep lazy content before DOM capture`,
    deepImageLoaded,
    `src=${deepImage?.src || "not loaded"}`);
  const nestedImage = imgs.find((element) => element.id === "nested-lazy");
  let nestedImageLoaded = false;
  try { nestedImageLoaded = new URL(nestedImage?.src).pathname === "/img/photo-98.png"; } catch {}
  check(`${name}: nested panel scroll loads its lazy image before DOM capture`,
    nestedImageLoaded,
    `src=${nestedImage?.src || "not loaded"}`);
  const hiddenArchivePage = manifest.pages.find((page) => page.stateOf && page.state === "Hidden archive");
  check(`${name}: activated CSS-hidden archive reports the document scroll cap`,
    hiddenArchivePage?.scrollCapture?.scope === "document" &&
    hiddenArchivePage.scrollCapture.status === "capped" &&
    hiddenArchivePage.scrollCapture.distance === 4000 &&
    hiddenArchivePage.scrollCapture.reachedBottom === false &&
    hiddenArchivePage.scrollCapture.durationBudgetMs === 2500 &&
    Number.isFinite(hiddenArchivePage.scrollCapture.elapsedMs) &&
    hiddenArchivePage.scrollCapture.elapsedMs <= hiddenArchivePage.scrollCapture.durationBudgetMs + 200,
    JSON.stringify(hiddenArchivePage?.scrollCapture || null));
  check(`${name}: activated CSS-hidden archive has complete nested scroll evidence`,
    hiddenArchivePage?.scrollCapture?.nested?.complete === true &&
    hiddenArchivePage.scrollCapture?.nested?.detected === 1 &&
    hiddenArchivePage.scrollCapture?.nested?.visited === 1,
    JSON.stringify(hiddenArchivePage?.scrollCapture?.nested || null));
  const hiddenArchiveDom = hiddenArchivePage
    ? readJson(path.join(artifactsDir, "pages", hiddenArchivePage.pageId, "dom.json"))
    : null;
  const archiveImage = hiddenArchiveDom?.elements?.find((element) => element.id === "archive-lazy");
  let archiveImageLoaded = false;
  try { archiveImageLoaded = new URL(archiveImage?.src).pathname === "/img/photo-94.png"; } catch {}
  check(`${name}: activated hidden scroller loads its far-edge lazy image before state capture`,
    archiveImageLoaded,
    `state=${hiddenArchivePage?.pageId || "not captured"} src=${archiveImage?.src || "not loaded"}`);
  const horizontalImage = imgs.find((element) => element.id === "horizontal-lazy");
  let horizontalImageLoaded = false;
  try { horizontalImageLoaded = new URL(horizontalImage?.src).pathname === "/img/photo-97.png"; } catch {}
  check(`${name}: left-to-right panel scroll loads its lazy image before DOM capture`,
    horizontalImageLoaded,
    `src=${horizontalImage?.src || "not loaded"}`);
  const rtlImage = imgs.find((element) => element.id === "rtl-lazy");
  let rtlImageLoaded = false;
  try { rtlImageLoaded = new URL(rtlImage?.src).pathname === "/img/photo-96.png"; } catch {}
  check(`${name}: right-to-left panel scroll loads its lazy image before DOM capture`,
    rtlImageLoaded,
    `src=${rtlImage?.src || "not loaded"}`);
  const documentHorizontalImage = imgs.find((element) => element.id === "document-horizontal-lazy");
  let documentHorizontalImageLoaded = false;
  try { documentHorizontalImageLoaded = new URL(documentHorizontalImage?.src).pathname === "/img/photo-95.png"; } catch {}
  check(`${name}: document horizontal scroll loads its far-edge lazy image before DOM capture`,
    documentHorizontalImageLoaded,
    `src=${documentHorizontalImage?.src || "not loaded"}`);
  const imageResponses = (net.entries || []).filter((entry) => {
    try {
      return entry.phase === "response" &&
        entry.status === 200 &&
        new URL(entry.url).pathname.startsWith("/img/photo-");
    } catch { return false; }
  });
  check(`${name}: network evidence records the loaded lazy image responses`,
    imageResponses.length >= 5,
    `${imageResponses.length} image response(s)`);
  check(`${name}: network evidence includes the deep lazy image response`,
    imageResponses.some((entry) => new URL(entry.url).pathname === "/img/photo-99.png"),
    `deep image responses=${imageResponses.filter((entry) => new URL(entry.url).pathname === "/img/photo-99.png").length}`);
  check(`${name}: network evidence includes the nested lazy image response`,
    imageResponses.some((entry) => new URL(entry.url).pathname === "/img/photo-98.png"),
    `nested image responses=${imageResponses.filter((entry) => new URL(entry.url).pathname === "/img/photo-98.png").length}`);
  check(`${name}: network evidence includes both horizontal lazy image responses`,
    ["/img/photo-97.png", "/img/photo-96.png"].every((pathname) =>
      imageResponses.some((entry) => new URL(entry.url).pathname === pathname)),
    `horizontal responses=${imageResponses.filter((entry) => ["/img/photo-97.png", "/img/photo-96.png"].includes(new URL(entry.url).pathname)).length}`);
  check(`${name}: network evidence includes the document horizontal lazy image response`,
    imageResponses.some((entry) => new URL(entry.url).pathname === "/img/photo-95.png"),
    `document horizontal image responses=${imageResponses.filter((entry) => new URL(entry.url).pathname === "/img/photo-95.png").length}`);
  const cards = dom.repeated.find((r) => /photo-card/.test(r.signature));
  check(`${name}: photo-card repeated components detected`, !!cards && cards.count >= 5, cards ? `${cards.signature} x${cards.count}` : "none");
}

const siteChecks = {
  "multi-route": multiRouteChecks,
  "spa-hash": spaHashChecks,
  "widgets": widgetsChecks,
  "lazy-scroll": lazyScrollChecks,
};

// ---- run every fixture ----
const boundsOnly = process.argv.includes("--nested-scroll-bounds-only");
const fixtureName = process.argv.find((arg) => arg.startsWith("--fixture="))?.slice("--fixture=".length) || null;
const selectedSites = fixtureName ? sites.filter((site) => site.name === fixtureName) : sites;
if (fixtureName && selectedSites.length === 0) {
  console.error(`unknown exploration fixture "${fixtureName}"`);
  process.exit(2);
}
console.log(`exploration fixture test — ${boundsOnly
  ? "nested scroll bounds only"
  : `${selectedSites.length} fixture site(s)${fixtureName ? ` (${fixtureName})` : ""}, budgets ${JSON.stringify(BUDGETS)}`}`);
const tAll = Date.now();

await nestedScrollBoundChecks();
await horizontalScrollBoundChecks();

if (!boundsOnly) {
  for (const site of selectedSites) {
    console.log(`\n== fixture: ${site.name} ==`);
    let server = null;
    const routeHits = new Map();
    try {
      const trackedSite = {
        ...site,
        handle(req, res) {
          const pathname = new URL(req.url, "http://fixture.test").pathname;
          routeHits.set(pathname, (routeHits.get(pathname) || 0) + 1);
          return site.handle(req, res);
        },
      };
      server = await startFixtureServer(trackedSite);
      const base = server.base;
      const jobId = `fx-${site.name}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
      const t0 = Date.now();
const { artifactsDir, manifest } = await runFixtureExplorationJob({
        url: base + site.entry,
        artifactsRoot: ARTIFACTS,
        jobId,
        config: { policy: { budgets: BUDGETS } },
      });
      const elapsed = (Date.now() - t0) / 1000;
      commonChecks(site.name, { jobId, artifactsDir, manifest, elapsed });
      await siteChecks[site.name]?.(site.name, { base, artifactsDir, manifest });
      if (site.name === "multi-route") {
        routeHits.clear();
        const scopedId = `fx-${site.name}-scope-${Date.now().toString(36)}`;
        const scopeAuth = normalizeTargetAuthorization(base + site.entry, {
          authorized: true,
          scope: "custom",
        }, { instructions: "exclude /about" });
const scoped = await runFixtureExplorationJob({
          url: base + site.entry,
          targetAuthorization: scopeAuth,
          artifactsRoot: ARTIFACTS,
          jobId: scopedId,
          config: { policy: { budgets: BUDGETS } },
        });
        const capturedPaths = scoped.manifest.pages.map((page) => new URL(page.url).pathname);
        const discoveredPaths = JSON.parse(fs.readFileSync(path.join(scoped.artifactsDir, "graph", "routes.json"), "utf8"))
          .routes.map((route) => new URL(route.url).pathname);
        check("custom scope: excluded route omitted from evidence and navigation",
          !capturedPaths.includes("/about") &&
          !discoveredPaths.includes("/about") &&
          !routeHits.has("/about"),
          `pages=${capturedPaths.join(",")} hits=${[...routeHits.keys()].join(",")}`);
        check("custom scope: normalized route policy is recorded in the manifest",
          scoped.manifest.targetAttestation?.scope === "custom" &&
          scoped.manifest.targetAttestation?.routes?.exclude?.includes("/about"));
      }
      const notes = [...(manifest.warnings || []), ...(manifest.errors || [])];
      if (notes.length) console.log(`  (notes) ${JSON.stringify(notes)}`);
    } catch (e) {
      check(`${site.name}: fixture run completed without crash`, false, String((e && e.message) || e).slice(0, 200));
    } finally {
      if (server) await server.close();
    }
  }
}

const totalS = ((Date.now() - tAll) / 1000).toFixed(1);
console.log(`\n${pass} passed, ${fail} failed — fixtures run took ${totalS}s`);
process.exit(fail ? 1 : 0);
