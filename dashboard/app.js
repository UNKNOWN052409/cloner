// dashboard logic: WS live feed + runs + compare + picker edit
const $ = (s) => document.querySelector(s);
const state = { runId: null, runMeta: null, runs: [], picked: null, armed: false, brief: null, previewSession: null, previewGeneration: 0 };

// ---------- websocket ----------
let ws;
function connect() {
  ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onmessage = (e) => handle(JSON.parse(e.data));
  ws.onclose = () => setTimeout(connect, 1500);
}
connect();

async function catchup() {
  const res = await fetch("/api/events");
  const { meta, events } = await res.json();
  if (meta) setRun(meta);
  for (const ev of events) handle(ev);
  await loadRuns();
}
catchup();

function handle(ev) {
  const { type, data } = ev;
  switch (type) {
    case "step": upsertStep(data); break;
    case "log": addLog(data.level || "info", data.msg); break;
    case "tabs:found": addLog("info", `tabs: ${data.tabs.join(" | ").slice(0, 300)}`); break;
    case "assets:progress": updateStep("assets", `downloading assets… ${data.done}/${data.total}`, "running"); break;
    case "model:progress": updateStep(lastVisionStep || "vision", `model working… ${(data.chars / 1000).toFixed(1)}k chars`, "running"); break;
    case "transcript": if (data.transcript) addLog("info", "transcript: " + data.transcript.slice(0, 400)); break;
    case "brief": showBrief(data.brief); break;
    case "run:done":
      setDone();
      loadRuns().then(() => data.outDir && openRun(basename(data.outDir)));
      break;
    case "run:error": addLog("err", "run failed: " + data.error); break;
    case "edit:done": setEditStatus("✔ edit applied", "ok"); break;
    case "edit:fail": setEditStatus("✖ " + data.error, "err"); break;
    case "preview:reload": if (data.run === state.runId) reloadPreview(); break;
    case "catchup": /* handled via /api/events */ break;
  }
}
let lastVisionStep = null;
function basename(p) { return p.replace(/[\\/]+$/, "").split(/[\\/]/).pop(); }

// ---------- steps ----------
const stepOrder = [];
function upsertStep(s) {
  if (!stepOrder.includes(s.id)) stepOrder.push(s.id);
  renderStep(s.id, s.status, s.msg);
  if (["vision", "video", "asr", "polish"].includes(s.id)) lastVisionStep = s.id;
}
function updateStep(id, msg, status) { renderStep(id, status, msg); }
function renderStep(id, status, msg) {
  let el = document.getElementById("step-" + id);
  if (!el) {
    el = document.createElement("div");
    el.id = "step-" + id;
    el.className = "step";
    $("#steps").appendChild(el);
  }
  const icon = { start: "◔", done: "✔", skip: "—", warn: "▲", running: "◔" }[status] || "•";
  el.className = "step " + (status === "skip" ? "skip" : status === "done" ? "done" : status === "warn" ? "warn" : "running");
  el.innerHTML = `<span class="st">${icon}</span><span class="msg">${esc(msg || id)}</span>`;
}
function setDone() {
  document.querySelectorAll(".step.running").forEach((el) => el.classList.replace("running", "done"));
  $("#runInfo").textContent += " — ✔ done";
}
function addLog(level, msg) {
  const line = document.createElement("div");
  if (level !== "info") line.className = level;
  line.textContent = msg;
  $("#log").appendChild(line);
  $("#log").scrollTop = 1e9;
}
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"' : "&quot;", "'": "&#39;" }[c])); } // G5.3 XSS fix: quote-aware (textContent trick leaves " unescaped — unsafe in attributes)

// ---------- runs ----------
async function loadRuns() {
  const runs = await (await fetch("/api/runs")).json();
  state.runs = runs;
  $("#runsCount").textContent = `${runs.length} run${runs.length === 1 ? "" : "s"}`;
  if (!state.runId && runs.length) {
    const requested = new URLSearchParams(location.search).get("run");
    openRun(runs.some((run) => run.id === requested) ? requested : runs[0].id);
  }
  return runs;
}

function openRun(runId) {
  state.runId = runId;
  const meta = state.runs.find((r) => r.id === runId);
  if (!meta) return;
  setRun({ runId, ...meta });
  startLegacyPreview(runId);
  const openTab = $("#openTab");
  if (openTab) openTab.href = `/?run=${encodeURIComponent(runId)}`;
  requestAnimationFrame(fitPreview);
  setTimeout(fitPreview, 600); // re-fit once content settles
  // screenshots
  const shotUrls = [];
  for (const p of meta.pages || []) {
    if (p.screenshot) shotUrls.push(`/api/runs/${encodeURIComponent(runId)}/screenshots/${String(p.screenshot).split("/").map(encodeURIComponent).join("/")}`);
  }
  const shotsHtml = shotUrls.map((u) => `<img src="${esc(u)}" loading="lazy" />`).join("") // G5.3 XSS fix: escape engine-supplied path || `<div class="empty-state">no reference screenshots for this run</div>`;
  $("#shots").innerHTML = shotsHtml;
  $("#shotsC1").innerHTML = shotsHtml;
  $("#shotsC2").innerHTML = '<canvas id="comparePreview" aria-label="Isolated clone comparison"></canvas>';
  // brief for video mode
  if (meta.mode === "video") fetch(`/api/runs/${encodeURIComponent(runId)}/brief`).then((r) => r.text()).then(showBrief).catch(() => {});
}

function setRun(meta) {
  state.runMeta = meta;
  const label = meta.source || meta.finalUrl || meta.runId;
  $("#runInfo").textContent = `${meta.mode || ""} → ${label}`;
  $("#modelChip").textContent = meta.model || "model: auto";
}

function showBrief(text) {
  if (!text) return;
  $("#briefBox").hidden = false;
  $("#briefBody").textContent = text;
}

// ---------- tabs ----------
document.querySelectorAll(".stage-tabs button[data-tab]").forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll(".stage-tabs button").forEach((x) => x.classList.remove("active"));
    b.classList.add("active");
    document.querySelectorAll(".pane").forEach((p) => p.classList.remove("active"));
    $("#pane-" + b.dataset.tab).classList.add("active");
    if (b.dataset.tab === "clone") requestAnimationFrame(fitPreview);
  };
});
$("#reloadPreview").onclick = reloadPreview;

// ---------- desktop-fit preview ----------
const DESKTOP_W = 1440;
const DESKTOP_H = 900;
function fitPreview() {
  const wrap = $("#frameWrap");
  const frame = $("#clonePreview");
  if (!wrap || !frame || !$("#pane-clone").classList.contains("active")) return;
  const w = wrap.clientWidth;
  const h = wrap.clientHeight;
  if (!w || !h) return;
  const scale = Math.min(w / DESKTOP_W, h / 900);
  frame.style.width = DESKTOP_W + "px";
  frame.style.height = "900px";
  frame.style.left = `${Math.max(0, (w - DESKTOP_W * scale) / 2)}px`;
  frame.style.top = `${Math.max(0, (h - 900 * scale) / 2)}px`;
  frame.style.transform = `scale(${scale})`;
  const chip = $("#previewChip");
  if (chip) chip.textContent = `desktop 1440px · ${Math.round(scale * 100)}%`;
}
window.addEventListener("resize", fitPreview);

// ---------- fullscreen ----------
const fsBtn = $("#fsBtn");
if (fsBtn) {
  fsBtn.onclick = () => {
    $("#stage").classList.toggle("fullscreen");
    requestAnimationFrame(fitPreview);
  };
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && $("#stage").classList.contains("fullscreen")) {
      $("#stage").classList.remove("fullscreen");
      requestAnimationFrame(fitPreview);
    }
  });
}
window.addEventListener("load", () => setTimeout(fitPreview, 300));
function reloadPreview() {
  if (state.runId) openRun(state.runId);
}

// ---------- isolated screenshot preview and element picker ----------
let previewPoll = null;
let previewFrameBusy = false;
let previewLastInputAt = 0;
let previewMoveAt = 0;
let previewInputQueue = Promise.resolve();
const previewCanvas = $("#clonePreview");
const previewContext = previewCanvas.getContext("2d", { alpha: false });

function previewStatus(text) {
  $("#previewStatus").textContent = text;
}

function previewPoint(event, { clamp = false } = {}) {
  const rect = previewCanvas.getBoundingClientRect();
  const scale = rect.width / previewCanvas.width;
  if (!scale) return null;
  let x = (event.clientX - rect.left) / scale;
  let y = (event.clientY - rect.top) / scale;
  if (!clamp && (x < 0 || y < 0 || x >= previewCanvas.width || y >= previewCanvas.height)) return null;
  if (clamp) {
    x = Math.max(0, Math.min(previewCanvas.width - 1, x));
    y = Math.max(0, Math.min(previewCanvas.height - 1, y));
  }
  return { x, y };
}

async function drawLegacyPreviewFrame(sessionId = state.previewSession) {
  if (!sessionId || previewFrameBusy || sessionId !== state.previewSession) return;
  previewFrameBusy = true;
  try {
    const response = await fetch(`/api/preview-sessions/${encodeURIComponent(sessionId)}/frame`, { cache: "no-store" });
    if (!response.ok) {
      previewStatus(response.status === 404 ? "preview session expired; reload to reconnect" : `preview frame HTTP ${response.status}`);
      return;
    }
    const bitmap = await createImageBitmap(await response.blob());
    if (sessionId !== state.previewSession) { bitmap.close(); return; }
    previewCanvas.width = DESKTOP_W;
    previewCanvas.height = DESKTOP_H;
    previewContext.drawImage(bitmap, 0, 0, DESKTOP_W, DESKTOP_H);
    const compare = $("#comparePreview");
    if (compare) {
      compare.width = DESKTOP_W;
      compare.height = DESKTOP_H;
      const context = compare.getContext("2d", { alpha: false });
      context.drawImage(bitmap, 0, 0, DESKTOP_W, DESKTOP_H);
    }
    bitmap.close();
    requestAnimationFrame(fitPreview);
    previewStatus(state.armed ? "Select an element" : "Isolated preview · interactive");
  } catch {
    previewStatus("isolated preview frame unavailable");
  } finally {
    previewFrameBusy = false;
  }
}

async function stopLegacyPreview() {
  if (previewPoll) clearInterval(previewPoll);
  previewPoll = null;
  const sessionId = state.previewSession;
  state.previewSession = null;
  if (sessionId) {
    await fetch(`/api/preview-sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
      keepalive: true,
    }).catch(() => {});
  }
}

async function startLegacyPreview(runId) {
  const generation = ++state.previewGeneration;
  await stopLegacyPreview();
  previewCanvas.width = DESKTOP_W;
  previewCanvas.height = DESKTOP_H;
  previewContext.clearRect(0, 0, DESKTOP_W, DESKTOP_H);
  previewStatus("Starting isolated renderer…");
  try {
    const response = await fetch(`/api/runs/${encodeURIComponent(runId)}/preview-session`, { method: "POST" });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      previewStatus(response.status === 404 ? "No reconstructed project for this run" : data.error || `preview HTTP ${response.status}`);
      return;
    }
    if (generation !== state.previewGeneration || runId !== state.runId) {
      await fetch(`/api/preview-sessions/${encodeURIComponent(data.sessionId)}`, { method: "DELETE", keepalive: true }).catch(() => {});
      return;
    }
    state.previewSession = data.sessionId;
    previewCanvas.width = data.width || DESKTOP_W;
    previewCanvas.height = data.height || DESKTOP_H;
    await drawLegacyPreviewFrame(data.sessionId);
    previewPoll = setInterval(() => { void drawLegacyPreviewFrame(); }, 400);
  } catch {
    previewStatus("Isolated renderer unavailable");
  }
}

function relayLegacyInput(event) {
  const sessionId = state.previewSession;
  if (!sessionId) return;
  previewInputQueue = previewInputQueue.then(async () => {
    const wait = Math.max(0, 30 - (Date.now() - previewLastInputAt));
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    if (sessionId !== state.previewSession) return;
    const response = await fetch(`/api/preview-sessions/${encodeURIComponent(sessionId)}/input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });
    previewLastInputAt = Date.now();
    if (!response.ok && response.status !== 429) previewStatus(`preview input HTTP ${response.status}`);
    await drawLegacyPreviewFrame(sessionId);
  }).catch(() => {});
}

async function pickLegacyElement(point) {
  const sessionId = state.previewSession;
  if (!sessionId) return;
  try {
    const response = await fetch(`/api/preview-sessions/${encodeURIComponent(sessionId)}/pick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(point),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    if (!data.picked) throw new Error("no element at that point");
    state.picked = data.picked;
    const el = $("#picked");
    el.classList.remove("empty");
    el.innerHTML = `<strong>${esc(data.picked.info.tag)}</strong> ${esc(data.picked.info.classes)}<br/>${esc(data.picked.selector)}<br/><em>${esc((data.picked.info.text || "").slice(0, 120))}</em>`;
    state.armed = false;
    $("#armBtn").classList.remove("armed");
    $("#armBtn").textContent = "⊕ Select element";
    previewStatus("Element selected");
  } catch (error) {
    previewStatus(`Selection failed: ${String(error.message || error).slice(0, 100)}`);
  }
}
let previewPicking = false;

previewCanvas.addEventListener("pointermove", (event) => {
  const now = Date.now();
  if (now - previewMoveAt < 80 || state.armed) return;
  previewMoveAt = now;
  const point = previewPoint(event);
  if (point) relayLegacyInput({ type: "mousemove", ...point });
});
previewCanvas.addEventListener("pointerdown", (event) => {
  const point = previewPoint(event);
  if (!point) return;
  previewCanvas.focus();
  previewCanvas.setPointerCapture?.(event.pointerId);
  if (state.armed) {
    event.preventDefault();
    previewPicking = true;
    state.armed = false;
    void pickLegacyElement(point);
    return;
  }
  relayLegacyInput({
    type: "pointerdown", ...point,
    button: event.button === 1 ? "middle" : event.button === 2 ? "right" : "left",
    modifiers: [event.altKey && "Alt", event.ctrlKey && "Control", event.metaKey && "Meta", event.shiftKey && "Shift"].filter(Boolean),
  });
});
previewCanvas.addEventListener("pointerup", (event) => {
  if (previewPicking) { previewPicking = false; return; }
  const point = previewPoint(event, { clamp: true });
  if (!point) return;
  relayLegacyInput({
    type: "pointerup", ...point,
    button: event.button === 1 ? "middle" : event.button === 2 ? "right" : "left",
    modifiers: [event.altKey && "Alt", event.ctrlKey && "Control", event.metaKey && "Meta", event.shiftKey && "Shift"].filter(Boolean),
  });
});
previewCanvas.addEventListener("contextmenu", (event) => event.preventDefault());
previewCanvas.addEventListener("wheel", (event) => {
  const point = previewPoint(event);
  if (!point) return;
  event.preventDefault();
  relayLegacyInput({ type: "wheel", ...point, deltaX: event.deltaX, deltaY: event.deltaY });
}, { passive: false });
previewCanvas.addEventListener("keydown", (event) => {
  if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
    relayLegacyInput({ type: "text", text: event.key });
  } else if (!["Shift", "Control", "Alt", "Meta"].includes(event.key)) {
    relayLegacyInput({
      type: "key", key: event.key,
      modifiers: [event.altKey && "Alt", event.ctrlKey && "Control", event.metaKey && "Meta", event.shiftKey && "Shift"].filter(Boolean),
    });
  }
  event.preventDefault();
});
window.addEventListener("pagehide", () => { void stopLegacyPreview(); }, { once: true });

// ---------- picker + edit ----------
$("#armBtn").onclick = () => {
  state.armed = !state.armed;
  $("#armBtn").classList.toggle("armed", state.armed);
  $("#armBtn").textContent = state.armed ? "⊗ Click element in preview…" : "⊕ Select element";
  previewStatus(state.armed ? "Select an element" : "Isolated preview · interactive");
};
$("#applyBtn").onclick = async () => {
  const instruction = $("#instruction").value.trim();
  if (!state.runId) return setEditStatus("no run loaded", "err");
  if (!state.picked) return setEditStatus("select an element first (⊕ Select element)", "err");
  if (!instruction) return setEditStatus("describe the change first", "err");
  $("#applyBtn").disabled = true;
  setEditStatus("model editing…", "busy");
  try {
    const res = await fetch("/api/edit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        run: state.runId,
        file: "index.html",
        selector: state.picked.selector,
        info: state.picked.info,
        instruction,
      }),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || res.statusText);
    setEditStatus("✔ applied — preview reloading", "ok");
    $("#instruction").value = "";
  } catch (e) {
    setEditStatus("✖ " + e.message, "err");
  } finally {
    $("#applyBtn").disabled = false;
  }
};
function setEditStatus(msg, cls) {
  const el = $("#editStatus");
  el.textContent = msg;
  el.className = cls;
}
