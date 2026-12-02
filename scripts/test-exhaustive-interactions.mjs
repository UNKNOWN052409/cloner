#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { exhaustiveTest } from "../src/platform/exhaustive-test.js";

let passed = 0;
let failed = 0;

function check(label, condition, detail = "") {
  if (condition) {
    passed++;
    console.log(`  PASS ${label}`);
  } else {
    failed++;
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-exhaustive-test-"));
const cloneRoot = path.join(testRoot, "clone");
try {
  fs.mkdirSync(cloneRoot, { recursive: true });
  const adjacentFile = path.join(testRoot, "outside.html");
  fs.writeFileSync(adjacentFile, "<!doctype html><title>Outside</title><p>HOST-SECRET-FIXTURE</p>");
  const adjacentFileUrl = pathToFileURL(adjacentFile).href;
  const page = `<!doctype html>
<html><head><title>Exhaustive interaction fixture</title></head><body>
  <nav aria-label="Primary navigation"><button id="current-view" class="nav-button" data-cloner-active-state="true" type="button">Current view</button></nav>
  <a class="btn" href="#" data-cloner-unexplored="true">Unexplored route</a>
  <a class="btn" href="https://example.invalid/leave">External destination</a>
  <a class="btn" href="./secondary.html">Other local page</a>
  <button id="toggle" type="button" aria-expanded="false">Toggle details</button>
  <section id="details" hidden>Details panel</section>
  <button id="dead" type="button">Inert button</button>
  <button id="danger" type="button">Delete all records</button>
  <div role="status" id="status">Idle</div>
  <button id="submit" type="button">Complete task</button>
  <button id="beacon" type="button" aria-pressed="false">Send external beacon</button>
  <button id="popup" type="button" aria-pressed="false">Open external popup</button>
  <button id="socket" type="button" aria-pressed="false">Open external socket</button>
  <button id="file" type="button" aria-pressed="false">Open adjacent local file</button>
  <div id="filler">${"x".repeat(6000)}</div>
  <script>
    document.querySelector("#toggle").addEventListener("click", function () {
      const expanded = this.getAttribute("aria-expanded") !== "true";
      this.setAttribute("aria-expanded", String(expanded));
      document.querySelector("#details").hidden = !expanded;
    });
    document.querySelector("#submit").addEventListener("click", function () {
      document.querySelector("#status").textContent = "Done";
    });
    document.querySelector("#beacon").addEventListener("click", function () {
      this.setAttribute("aria-pressed", "true");
      const image = new Image();
      image.src = "https://egress.invalid/beacon.png";
      document.body.appendChild(image);
    });
    document.querySelector("#popup").addEventListener("click", function () {
      this.setAttribute("aria-pressed", "true");
      window.open("https://popup-egress.invalid/page", "_blank");
    });
    document.querySelector("#socket").addEventListener("click", function () {
      this.setAttribute("aria-pressed", "true");
      new WebSocket("wss://socket-egress.invalid/socket");
    });
    document.querySelector("#file").addEventListener("click", function () {
      this.setAttribute("aria-pressed", "true");
      const frame = document.createElement("iframe");
      frame.src = ${JSON.stringify(adjacentFileUrl)};
      document.body.appendChild(frame);
    });
    document.querySelector('a[href^="https://"]').addEventListener("click", function (event) {
      event.preventDefault();
      document.body.dataset.externalActivated = "true";
    });
  </script>
</body></html>`;
  fs.writeFileSync(path.join(cloneRoot, "index.html"), page);
  fs.writeFileSync(path.join(cloneRoot, "secondary.html"), "<!doctype html><title>Secondary</title><p>Local route</p>");

  const result = await exhaustiveTest(cloneRoot, { maxClicks: 20, reloadEvery: 20 });
  const byLabel = (label) => result.items.find((item) => item.label === label);
  const skippedByLabel = (label) => result.skippedItems?.find((item) => item.label === label);

  check("accessible state change counts as a working interaction", byLabel("Toggle details")?.changed === true);
  check("visible status text change counts as a working interaction",
    byLabel("Complete task")?.changed === true,
    JSON.stringify(result.items));
  check("inert actionable button remains a reported failure", byLabel("Inert button")?.changed === false && result.dead.some((item) => item.label === "Inert button"));
  check("already-selected navigation state is documented without a false dead-control failure",
    !byLabel("Current view") &&
    skippedByLabel("Current view")?.reason === "already selected navigation state" &&
    !result.dead.some((item) => item.label === "Current view"),
    JSON.stringify({ skipped: skippedByLabel("Current view"), dead: result.dead }));
  check("policy-marked destructive actions are skipped without clicking",
    !byLabel("Delete all records") && result.skippedItems.some((item) =>
      item.label === "Delete all records" && /unsafe interaction policy: risky-text/.test(item.reason)
    ));
  check("external beacon interaction is tested while its request stays blocked",
    byLabel("Send external beacon")?.changed === true && result.blockedRequests.some((request) => request.includes("egress.invalid")),
    JSON.stringify(result.blockedRequests));
  check("popup navigations remain blocked across browser pages",
    byLabel("Open external popup")?.changed === true && result.blockedRequests.some((request) => request.includes("popup-egress.invalid")),
    JSON.stringify(result.blockedRequests));
  check("WebSocket attempts are blocked before connection",
    byLabel("Open external socket")?.changed === true && result.blockedRequests.some((request) => request.includes("socket-egress.invalid")),
    JSON.stringify(result.blockedRequests));
  check("file reads outside the clone root are blocked",
    byLabel("Open adjacent local file")?.changed === true && result.blockedRequests.includes("file://"),
    JSON.stringify(result.blockedRequests));
  check("documented unexplored link is recorded as an intentional skip", !!skippedByLabel("Unexplored route") && /unexplored/i.test(skippedByLabel("Unexplored route").reason));
  check("external destination is skipped without activation", !!skippedByLabel("External destination") && !byLabel("External destination"));
  check("separate local page navigation is left to the flow-matrix check", !!skippedByLabel("Other local page") && /flow-matrix/i.test(skippedByLabel("Other local page").reason));

  console.log(`\nexhaustive interactions: ${passed} passed, ${failed} failed; tested=${result.total}, skipped=${result.skipped}`);
} finally {
  const resolvedRoot = path.resolve(testRoot);
  if (path.dirname(resolvedRoot) !== path.resolve(os.tmpdir()) || !path.basename(resolvedRoot).startsWith("cloner-exhaustive-test-")) {
    throw new Error("refusing to remove unexpected exhaustive-test fixture directory");
  }
  fs.rmSync(resolvedRoot, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);
