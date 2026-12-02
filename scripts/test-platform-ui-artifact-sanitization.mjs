#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { WebSocketServer } from "ws";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const uiRoot = path.join(projectRoot, "platform-ui");
const xss = '<img src="/missing-artifact-image" onerror="window.__artifactXss=1">';
const externalCss = "red;background-image:url(https://attacker.invalid/token.png)";
const artifactMap = {
  "manifest.json": {
    status: xss,
    coverage: { routesExplored: xss, routesDiscovered: 8, statesRecorded: xss },
    pages: { length: xss },
    metrics: { navigationMs: xss },
    warnings: [],
    errors: [],
  },
  "graph/routes.json": { routes: [] },
  "design-tokens.json": {
    colors: [[externalCss, 1]],
    backgrounds: [],
    fonts: [],
    fontSizes: [[xss, 1]],
    radii: [[xss, 1]],
  },
  "reports/exploration-summary.json": {
    status: xss, pages: 1, routes: 1, states: 1, interactions: 0,
  },
  "blueprint.json": {
    source: { url: xss },
    stack: { output: { framework: "static" }, detected: [] },
    pages: [],
    instructions: { applied: false },
    interactions: {},
    ambiguities: [],
    acceptanceEvidence: [],
  },
};
const explorationJob = {
  jobId: "job-exploration-xss",
  status: "completed",
  manifest: {
    coverage: { routesExplored: xss, routesDiscovered: 8, statesRecorded: xss },
    pages: [{ pageId: "page-001", url: "https://example.test/" }],
  },
};
const dashboardJob = {
  jobId: "job-dashboard-xss",
  status: "running",
  manifest: { coverage: {}, pages: xss },
};

const server = http.createServer((request, response) => {
  const url = new URL(request.url || "/", "http://127.0.0.1");
  if (url.pathname === "/api/auth/me") {
    response.writeHead(401, { "content-type": "application/json" });
    response.end('{"error":"not signed in"}');
    return;
  }
  if (url.pathname === "/api/tasks") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify([{
      id: dashboardJob.jobId,
      jobId: dashboardJob.jobId,
      kind: "v2",
      pipeline: "v2",
      url: "https://example.test/",
      status: "running",
      createdAt: "2026-11-28T00:00:00.000Z",
    }]));
    return;
  }
  if (url.pathname === `/api/jobs/${explorationJob.jobId}` || url.pathname === `/api/jobs/${dashboardJob.jobId}`) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(url.pathname.endsWith(explorationJob.jobId) ? explorationJob : dashboardJob));
    return;
  }
  if (url.pathname === "/api/sessions") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"active":0,"ids":[]}');
    return;
  }
  if (url.pathname === `/api/jobs/${explorationJob.jobId}/artifacts/manifest.json`) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(explorationJob.manifest));
    return;
  }
  const artifactPrefix = "/api/jobs/job-artifact-xss/artifacts/";
  if (url.pathname.startsWith(artifactPrefix)) {
    const name = url.pathname.slice(artifactPrefix.length);
    if (Object.hasOwn(artifactMap, name)) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(artifactMap[name]));
    } else {
      response.writeHead(404);
      response.end();
    }
    return;
  }

  const relative = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
  const target = path.resolve(uiRoot, relative);
  if (target !== uiRoot && !target.startsWith(uiRoot + path.sep)) {
    response.writeHead(404);
    response.end();
    return;
  }
  try {
    const body = fs.readFileSync(target);
    const ext = path.extname(target);
    const type = ext === ".html" ? "text/html" : ext === ".js" ? "text/javascript" : "text/plain";
    response.writeHead(200, { "content-type": `${type}; charset=utf-8` });
    response.end(body);
  } catch {
    response.writeHead(404);
    response.end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const wss = new WebSocketServer({ server, path: "/ws" });
wss.on("connection", (socket) => {
  socket.send(JSON.stringify({ type: "catchup", data: { meta: null, events: [] } }));
});

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  const attackerRequests = [];
  page.on("request", (request) => {
    if (new URL(request.url()).hostname === "attacker.invalid") attackerRequests.push(request.url());
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/#/projects/job-artifact-xss/intelligence`);
  await page.waitForSelector("#wi-tokens .swatch", { timeout: 8000 });
  await page.waitForTimeout(150);

  const state = await page.evaluate(() => ({
    xss: window.__artifactXss || 0,
    injectedImages: document.querySelectorAll("#view img[onerror], #view img[src='/missing-artifact-image']").length,
    rawMarkup: document.querySelector("#wi-cov")?.querySelector("img,script"),
    tokenMarkup: document.querySelector("#wi-tokens")?.querySelector("img,script"),
    colorBackground: document.querySelector(".swatch i")?.style.backgroundImage || "",
    values: document.querySelector("#wi-tokens")?.textContent || "",
  }));

  assert.equal(state.xss, 0, "artifact-provided markup must not execute in the platform UI");
  assert.equal(state.injectedImages, 0, "artifact-provided values must not create HTML elements");
  assert.equal(state.rawMarkup, null, "manifest and metrics values must render as text");
  assert.equal(state.tokenMarkup, null, "font-size and radius tokens must render as text");
  assert.equal(state.colorBackground, "", "color tokens must not inject resource-bearing CSS");
  assert.deepEqual(attackerRequests, [], "artifact-provided CSS must not cause external requests");
  assert.match(state.values, /<img/, "escaped artifact values remain visible as text");
  await page.close();

  const exploration = await browser.newPage();
  await exploration.goto(`http://127.0.0.1:${server.address().port}/#/projects/${explorationJob.jobId}/exploration`);
  await exploration.waitForSelector("#ex-meta span", { timeout: 8000 });
  await exploration.waitForTimeout(100);
  assert.equal(await exploration.evaluate(() => window.__artifactXss || 0), 0, "manifest values must not execute on Live Exploration");
  assert.equal(await exploration.locator("#view img[onerror]").count(), 0, "Live Exploration must not create elements from coverage values");
  await exploration.close();

  const dashboard = await browser.newPage();
  await dashboard.goto(`http://127.0.0.1:${server.address().port}/#/`);
  await dashboard.waitForSelector("#dash-body tbody tr", { timeout: 8000 });
  await dashboard.waitForTimeout(100);
  assert.equal(await dashboard.evaluate(() => window.__artifactXss || 0), 0, "task page counts must not execute on the dashboard");
  assert.equal(await dashboard.locator("#view img[onerror]").count(), 0, "dashboard values must not create HTML elements");
  assert.deepEqual(attackerRequests, [], "platform artifact and task pages must not trigger attacker-host requests");
  console.log("PASS: task artifacts render as inert text across intelligence, exploration, and dashboard routes");
  await dashboard.close();
} finally {
  await browser.close();
  await new Promise((resolve) => wss.close(resolve));
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
