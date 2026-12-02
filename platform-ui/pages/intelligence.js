// Page 4 — Website Intelligence. Pure frontend over existing artifact reads:
//   GET /api/jobs/:id/artifacts/manifest.json                (coverage/pages/metrics)
//   GET /api/jobs/:id/artifacts/graph/routes.json            (discovered routes)
//   GET /api/jobs/:id/artifacts/design-tokens.json           (measured tokens)
//   GET /api/jobs/:id/artifacts/reports/exploration-summary.json
//   GET /api/jobs/:id/artifacts/blueprint.json               (reconstruction ran)
// Each read degrades independently — one missing artifact never blanks the page.
import { api, esc } from "../app.js";

export default async function render(root, { params }) {
  const id = params.id;
  window.__project = { id };
  root.querySelector("#wi-id").textContent = id;
  const art = (p) => api("/api/jobs/" + encodeURIComponent(id) + "/artifacts/" + p);
  const el = {
    cov: root.querySelector("#wi-cov"), routes: root.querySelector("#wi-routes"),
    tokens: root.querySelector("#wi-tokens"), expl: root.querySelector("#wi-expl"),
    metrics: root.querySelector("#wi-metrics"), bp: root.querySelector("#wi-blueprint"),
    issues: root.querySelector("#wi-issues"),
  };
  const absent = (note) => '<dd class="dim">not in the artifacts yet — ' + esc(note) + "</dd>";

  function kv(el, pairs) {
    el.innerHTML = pairs.map(([k, v]) => "<dt>" + esc(k) + "</dt><dd>" + esc(v) + "</dd>").join("");
  }

  // ---- manifest (the one read that carries the page) ----
  let manifest = null;
  try {
    manifest = await art("manifest.json");
  } catch (e) {
    root.querySelector(".two-col").innerHTML =
      '<div class="state error" style="grid-column:1/-1"><div class="big">manifest.json unavailable</div>' +
      "<div>GET /api/jobs/" + esc(id) + "/artifacts/manifest.json answered: " + esc(String(e.message || e).slice(0, 160)) +
      " — the exploration stage has not produced artifacts for this id (or this session may not read them).</div>" +
      '<div class="actions"><a class="btn" href="#/">Back to Projects</a></div></div>';
    return () => {};
  }

  const cov = manifest.coverage || {};
  const manifestPages = Array.isArray(manifest.pages) ? manifest.pages : [];
  const explored = Number(cov.routesExplored);
  const discovered = Number(cov.routesDiscovered);
  const pct = Number.isFinite(explored) && Number.isFinite(discovered) && discovered > 0
    ? Math.max(0, Math.min(100, Math.round((explored / discovered) * 100)))
    : null;
  el.cov.innerHTML =
    "<span>routes explored: <b>" + esc(String(cov.routesExplored ?? "?")) + "/" + esc(String(cov.routesDiscovered ?? "?")) + "</b></span>" +
    (pct != null ? '<span class="meter" style="flex:0 0 160px;align-self:center"><i style="width:' + pct + '%"></i></span>' : "") +
    "<span>states recorded: <b>" + esc(String(cov.statesRecorded ?? "?")) + "</b></span>" +
    "<span>pages: <b>" + manifestPages.length + "</b></span>" +
    "<span>status: <b>" + esc(manifest.status || "—") + "</b></span>";

  // ---- routes: graph/routes.json preferred, manifest pages as fallback ----
  try {
    const rj = await art("graph/routes.json");
    const routes = (rj && rj.routes) || [];
    if (!routes.length) el.routes.innerHTML = '<div class="state"><div class="big">No routes recorded</div></div>';
    else {
      el.routes.innerHTML =
        '<div class="panel" style="padding:0;overflow-x:auto"><table class="grid">' +
        "<thead><tr><th>#</th><th>URL</th><th>Source</th><th>Score</th></tr></thead><tbody>" +
        routes.slice(0, 60).map((r, i) => {
          const url = typeof r === "string" ? r : (r.url || "");
          const src = typeof r === "string" ? "" : (r.source || "");
          const score = typeof r === "string" ? "" : (r.score != null ? r.score : "");
          let path = url;
          try { path = new URL(url).pathname + (new URL(url).search || ""); } catch { /* keep raw */ }
          return "<tr><td class='dim'>" + (i + 1) + "</td><td class='url' title=\"" + esc(url) + "\">" + esc(path || url) + "</td>" +
            "<td>" + (src ? '<span class="chip">' + esc(src) + "</span>" : '<span class="dim">—</span>') + "</td>" +
            "<td class='mono'>" + esc(String(score)) + "</td></tr>";
        }).join("") +
        "</tbody></table></div>" +
        (routes.length > 60 ? '<div class="hint">showing 60 of ' + routes.length + " routes</div>" : "");
    }
  } catch {
    el.routes.innerHTML = "<dl class='kv'>" + manifestPages.map((p) =>
      "<dt>" + esc(p.pageId) + "</dt><dd class='url'>" + esc(p.url || "—") + "</dd>").join("") +
      "</dl>" + (manifestPages.length ? "" : absent("graph/routes.json missing and manifest lists no pages"));
  }

  // ---- design tokens ----
  try {
    const t = await art("design-tokens.json");
    const swatches = (arr) => (arr || []).slice(0, 16).map(([v]) => {
      const color = String(v ?? "").slice(0, 100);
      return '<span class="swatch"><i data-token-color="' + esc(color) + '"></i>' + esc(color) + "</span>";
    }).join("");
    const fonts = (t.fonts || []).map(([f]) => f);
    el.tokens.innerHTML =
      ((t.colors || []).length || (t.backgrounds || []).length
        ? "<div class='hint'>colors captured (" + (t.colors || []).length + ") + backgrounds (" + (t.backgrounds || []).length + ")</div><div class='swatches' style='margin:6px 0 10px'>" + swatches(t.colors) + swatches(t.backgrounds) + "</div>"
        : "") +
      "<dl class='kv'>" +
      "<dt>fonts</dt><dd>" + (fonts.length ? esc(fonts.slice(0, 6).join(", ")) : "—") + "</dd>" +
      "<dt>font sizes</dt><dd>" + esc((t.fontSizes || []).map((x) => x[0]).slice(0, 10).join(", ") || "—") + "</dd>" +
      "<dt>radii</dt><dd>" + esc((t.radii || []).map((x) => x[0]).slice(0, 8).join(", ") || "—") + "</dd>" +
      "<dt>body</dt><dd>" + esc(String(t.bodyBackground || "—")) + " on " + esc(String(t.bodyColor || "—")) + "</dd>" +
      "</dl>";
    for (const swatch of el.tokens.querySelectorAll("[data-token-color]")) {
      const color = swatch.getAttribute("data-token-color") || "";
      if (window.CSS && CSS.supports("background-color", color)) swatch.style.backgroundColor = color;
    }
  } catch {
    el.tokens.innerHTML = absent("design-tokens.json lands with the reconstruction stage");
  }

  // ---- exploration summary ----
  try {
    const s = await art("reports/exploration-summary.json");
    kv(el.expl, [
      ["status", String(s.status || "—")],
      ["pages", String(s.pages ?? "—")],
      ["routes", String(s.routes ?? "—")],
      ["states", String(s.states ?? "—")],
      ["interactions", String(s.interactions ?? "—")],
      ["coverage", s.coveragePct != null ? String(s.coveragePct) + "%" : "—"],
    ]);
  } catch {
    kv(el.expl, [["summary", "not in the artifacts yet — reports/exploration-summary.json"]]);
  }

  // ---- page metrics (from the manifest) ----
  const m = manifest.metrics || {};
  kv(el.metrics, [
    ["navigation", m.navigationMs != null ? String(m.navigationMs) + " ms" : "—"],
    ["dom extract", m.domExtractionMs != null ? String(m.domExtractionMs) + " ms" : "—"],
    ["screenshot", m.screenshotMs != null ? String(m.screenshotMs) + " ms" : "—"],
    ["assets", m.assetMs != null ? String(m.assetMs) + " ms" : "—"],
    ["crashes / timeouts", String(m.crashes || 0) + " / " + String(m.timeouts || 0)],
    ["failed interactions", String(m.failedInteractions ?? 0)],
    ["browser memory", m.browserMemoryPeakBytes != null ? String(Math.round(m.browserMemoryPeakBytes / 1048576)) + " MB peak" : "—"],
  ]);

  // ---- blueprint (when reconstruction ran) ----
  try {
    const b = await art("blueprint.json");
    const ins = b.instructions || {};
    kv(el.bp, [
      ["source", String((b.source && b.source.url) || "—")],
      ["framework", String((b.stack && b.stack.output && b.stack.output.framework) || "—")],
      ["engine output", String((b.stack && b.stack.output && b.stack.output.engineOutput) || "—")],
      ["stack", String(((b.stack && b.stack.detected) || []).join(", ") || "none detected")],
      ["scope applied", ins.applied ? "yes — " + ((ins.scope && ins.scope.include.length) || 0) + " include, " + ((ins.scope && ins.scope.exclude.length) || 0) + " exclude clauses" : "no — full visible scope by defaults"],
      ["pages", String((b.pages || []).length)],
      ["acceptance evidence", String((b.acceptanceEvidence || []).length)],
    ]);
  } catch {
    el.bp.innerHTML = absent("blueprint.json is written during reconstruction");
  }

  // ---- warnings / errors ----
  const warns = Array.isArray(manifest.warnings) ? manifest.warnings : [];
  const errs = Array.isArray(manifest.errors) ? manifest.errors : [];
  el.issues.innerHTML =
    "<dt>warnings</dt><dd>" + (warns.length ? warns.map((w) => esc(String(w).slice(0, 160))).join(" · ") : '<span class="dim">none recorded</span>') + "</dd>" +
    "<dt>errors</dt><dd>" + (errs.length ? errs.map((w) => '<span class="form-err">' + esc(String(w).slice(0, 160)) + "</span>").join(" · ") : '<span class="dim">none recorded</span>') + "</dd>";

  return () => { /* static reads — nothing to tear down */ };
}
