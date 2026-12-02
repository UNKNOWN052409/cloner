// Live dashboard: progress feed, run browser, side-by-side compare, element-picker edit chat.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import express from "express";
import { WebSocketServer } from "ws";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { bus } from "./events.js";
import { loadConfig } from "./config.js";
import { VisionClient, hasVision } from "./vision.js";
import { EDIT_SYSTEM, EDIT_ELEMENT } from "./prompts.js";
import { requestOriginMatches, sameOriginWriteGuard } from "./security/origin-guard.js";
import { copyPreviewContent, removePreviewContent } from "./platform/preview-content.js";
import {
  requestPreviewRendererJson,
  streamPreviewRendererResponse,
  previewRendererSocketPath as defaultPreviewRendererSocketPath,
} from "./platform/preview-renderer-client.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function isWithin(root, target, { allowRoot = false } = {}) {
  const relative = path.relative(root, target);
  if (relative === "") return allowRoot;
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function resolveRunDirectory(outputsRoot, run) {
  if (typeof run !== "string" || !run || run.length > 255 || run === "." || run === ".." || /[\\/\0]/.test(run)) return null;
  try {
    const root = fs.realpathSync(path.resolve(outputsRoot));
    const candidate = path.resolve(root, run);
    if (!isWithin(root, candidate)) return null;
    const realRun = fs.realpathSync(candidate);
    return isWithin(root, realRun) ? realRun : null;
  } catch {
    return null;
  }
}

function resolveRunFile(runDir, relativePath) {
  if (typeof relativePath !== "string" || !relativePath || relativePath.includes("\0")) return null;
  try {
    const candidate = path.resolve(runDir, relativePath);
    if (!isWithin(runDir, candidate)) return null;
    const realFile = fs.realpathSync(candidate);
    if (!isWithin(runDir, realFile) || !fs.statSync(realFile).isFile()) return null;
    return realFile;
  } catch {
    return null;
  }
}

export function startServer({
  port = 4173,
  outputsRoot,
  host = "127.0.0.1",
  previewRendererSocketPath = defaultPreviewRendererSocketPath(),
  previewContentRoot = process.env.CLONER_PREVIEW_CONTENT_ROOT || path.join(os.tmpdir(), "cloner-preview-content"),
}) {
  const app = express();
  const previewSessions = new Map();
  const previewSessionCreations = new Set();
  const previewRendererOptions = { socketPath: previewRendererSocketPath };
  const previewSessionLifetimeMs = 15 * 60_000;
  app.use(sameOriginWriteGuard);
  app.use("/api/preview-sessions", express.json({ limit: "8kb" }));
  app.use(express.json({ limit: "2mb" }));
  // never cache the dashboard itself — UI iterations should show up on plain refresh
  app.use((req, res, next) => {
    if (req.path === "/" || req.path.startsWith("/static") || req.path.startsWith("/preview")) {
      res.set("cache-control", "no-cache, no-store, must-revalidate");
    }
    next();
  });

  app.get("/", (_req, res) => res.sendFile(path.join(__dirname, "..", "dashboard", "index.html")));
  app.use("/static", express.static(path.join(__dirname, "..", "dashboard")));

  // list runs
  app.get("/api/runs", (_req, res) => {
    const runs = [];
    try {
      for (const d of fs.readdirSync(outputsRoot)) {
        const metaFile = path.join(outputsRoot, d, "clone.json");
        if (fs.existsSync(metaFile)) {
          try {
            const meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
            runs.push({ id: d, ...meta });
          } catch {}
        }
      }
    } catch {}
    runs.sort((a, b) => (b.generatedAt || "").localeCompare(a.generatedAt || ""));
    res.json(runs);
  });
  app.get("/api/runs/:run/brief", (req, res) => {
    const runDir = resolveRunDirectory(outputsRoot, req.params.run);
    const file = runDir && resolveRunFile(runDir, "brief.md");
    if (!file) return res.status(404).type("text").send("brief not found");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.type("text/plain; charset=utf-8").send(fs.readFileSync(file));
  });
  app.get("/api/runs/:run/screenshots/*", (req, res) => {
    const runDir = resolveRunDirectory(outputsRoot, req.params.run);
    const relative = req.params[0] || "";
    if (!/\.(png|jpe?g|webp|gif|avif)$/i.test(relative)) return res.status(404).end();
    const file = runDir && resolveRunFile(runDir, relative);
    if (!file) return res.status(404).end();
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, max-age=60");
    res.sendFile(file);
  });

  async function destroyPreviewSession(sessionId) {
    const session = previewSessions.get(sessionId);
    if (!session) return false;
    try {
      await requestPreviewRendererJson(`/sessions/${sessionId}`, {
        ...previewRendererOptions,
        method: "DELETE",
        timeoutMs: 5000,
      });
    } catch (error) {
      if (error.statusCode !== 404) throw error;
    }
    previewSessions.delete(sessionId);
    removePreviewContent(sessionId, previewContentRoot);
    return true;
  }
  const previewReaper = setInterval(() => {
    for (const [sessionId, session] of previewSessions) {
      if (Date.now() - session.lastUsedAt <= previewSessionLifetimeMs) continue;
      void destroyPreviewSession(sessionId).catch(() => {
        previewSessions.delete(sessionId);
        removePreviewContent(sessionId, previewContentRoot);
      });
    }
  }, 60_000);
  previewReaper.unref();

  app.post("/api/runs/:run/preview-session", async (req, res) => {
    const runDir = resolveRunDirectory(outputsRoot, req.params.run);
    if (!runDir || !resolveRunFile(runDir, "index.html")) return res.status(404).json({ error: "run preview not found" });
    for (const [sessionId, session] of previewSessions) {
      if (Date.now() - session.lastUsedAt > previewSessionLifetimeMs) await destroyPreviewSession(sessionId).catch(() => {});
    }
    if (previewSessions.size + previewSessionCreations.size >= 4) {
      return res.status(429).json({ error: "preview renderer is at capacity" });
    }
    const sessionId = crypto.randomBytes(16).toString("hex");
    previewSessionCreations.add(sessionId);
    try {
      let copied;
      try {
        copied = copyPreviewContent(runDir, sessionId, previewContentRoot);
      } catch {
        return res.status(422).json({ error: "run preview could not be prepared" });
      }
      try {
        const created = await requestPreviewRendererJson("/sessions", {
          ...previewRendererOptions,
          method: "POST",
          body: { sessionId, contentPath: copied.path, entry: "index.html", viewport: { width: 1440, height: 900 } },
        });
        previewSessions.set(sessionId, { run: req.params.run, runDir, lastInputAt: 0, lastUsedAt: Date.now() });
        res.status(201).json({ sessionId, width: created.width, height: created.height });
      } catch (error) {
        removePreviewContent(sessionId, previewContentRoot);
        res.status(error.statusCode === 429 ? 429 : error.statusCode === 422 ? 422 : 503).json({
          error: error.statusCode === 429 ? "preview renderer is at capacity" : "isolated preview renderer is unavailable",
        });
      }
    } finally {
      previewSessionCreations.delete(sessionId);
    }
  });

  function getPreviewSession(req, res) {
    const session = previewSessions.get(req.params.sessionId);
    if (!session || Date.now() - session.lastUsedAt > previewSessionLifetimeMs) {
      res.status(404).json({ error: "preview session not found" });
      return null;
    }
    const currentRunDir = resolveRunDirectory(outputsRoot, session.run);
    if (!currentRunDir || currentRunDir !== session.runDir) {
      res.status(404).json({ error: "preview session not found" });
      return null;
    }
    session.lastUsedAt = Date.now();
    return session;
  }
  app.get("/api/preview-sessions/:sessionId/frame", async (req, res) => {
    if (!getPreviewSession(req, res)) return;
    try {
      await streamPreviewRendererResponse(`/sessions/${req.params.sessionId}/frame`, res, previewRendererOptions);
    } catch (error) {
      const status = error.statusCode === 429 ? 429 : error.statusCode === 404 ? 404 : 503;
      if (!res.headersSent) res.status(status).json({ error: status === 429 ? "preview renderer is busy" : "preview frame unavailable" });
    }
  });
  app.post("/api/preview-sessions/:sessionId/input", async (req, res) => {
    const session = getPreviewSession(req, res);
    if (!session) return;
    const now = Date.now();
    if (now - session.lastInputAt < 25) return res.status(429).json({ error: "preview input rate exceeded" });
    session.lastInputAt = now;
    try {
      await requestPreviewRendererJson(`/sessions/${req.params.sessionId}/input`, {
        ...previewRendererOptions,
        method: "POST",
        body: req.body,
      });
      res.json({ ok: true });
    } catch (error) {
      const status = [400, 404, 429].includes(error.statusCode) ? error.statusCode : 503;
      res.status(status).json({ error: status === 429 ? "preview renderer is busy" : "preview input unavailable" });
    }
  });
  app.post("/api/preview-sessions/:sessionId/pick", async (req, res) => {
    if (!getPreviewSession(req, res)) return;
    try {
      const result = await requestPreviewRendererJson(`/sessions/${req.params.sessionId}/pick`, {
        ...previewRendererOptions,
        method: "POST",
        body: req.body,
      });
      res.json(result);
    } catch (error) {
      const status = [400, 404, 429].includes(error.statusCode) ? error.statusCode : 503;
      res.status(status).json({ error: status === 429 ? "preview renderer is busy" : "preview element selection unavailable" });
    }
  });
  app.delete("/api/preview-sessions/:sessionId", async (req, res) => {
    if (!previewSessions.has(req.params.sessionId)) return res.json({ ok: true });
    if (!getPreviewSession(req, res)) return;
    try {
      await destroyPreviewSession(req.params.sessionId);
      res.json({ ok: true });
    } catch {
      res.status(503).json({ error: "preview renderer is unavailable" });
    }
  });

  // Raw clone paths are never executable from this server origin. The normal
  // dashboard URL opens the screenshot-and-input viewer instead.
  app.get("/preview/:run", (req, res) => {
    const runDir = resolveRunDirectory(outputsRoot, req.params.run);
    if (!runDir) return res.status(404).send("not found");
    res.redirect(`/?run=${encodeURIComponent(req.params.run)}`);
  });
  app.use("/preview", (_req, res) => {
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox; base-uri 'none'; form-action 'none'");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.status(410).type("html").send(
      "<!doctype html><meta charset=\"utf-8\"><title>Preview unavailable</title>" +
      "<p>Direct execution of generated pages is disabled in this legacy server. " +
      "Open previews through the platform's isolated renderer.</p>",
    );
  });

  // live catch-up for late dashboard joins
  app.get("/api/events", (_req, res) => res.json(bus.catchUp()));

  // edit selected element via model
  app.post("/api/edit", async (req, res) => {
    const { run, file = "index.html", selector, info = {}, instruction } = req.body || {};
    if (!run || !instruction) return res.status(400).json({ error: "run + instruction required" });
    const runDir = resolveRunDirectory(outputsRoot, run);
    const target = runDir && resolveRunFile(runDir, file);
    if (!target) return res.status(404).json({ error: "file not found" });
    const cfg = loadConfig();
    if (!hasVision(cfg)) return res.status(400).json({ error: "no vision model configured (set OPENAI_API_KEY / ANTHROPIC_API_KEY or cloner.config.json)" });

    try {
      const client = new VisionClient(cfg);
      const html = fs.readFileSync(target, "utf8");
      if (html.length > 800_000) return res.status(413).json({ error: "file too large for inline edit" });
      bus.emit("edit:start", { run, file, instruction });
      // surgical edit: model returns a small JSON patch (css / html replace / remove) — never a full-file
      // rewrite, which is too slow for large pages and dies on proxy timeouts.
      const out = await client.chat(
        [
          { role: "system", content: EDIT_SYSTEM },
          { role: "user", content: EDIT_ELEMENT({ file, fileContent: html, selector, info, instruction }) },
        ],
        { maxTokens: 4000, timeoutMs: 280000 },
      );
      const patch = extractJson(out);
      if (!patch || typeof patch !== "object") throw new Error("model did not return a valid JSON patch");
      let updated = html;

      if (patch.replaceHtml?.find && patch.replaceHtml?.html) {
        const needle = patch.replaceHtml.find;
        if (!updated.includes(needle)) throw new Error("model's find-snippet not present in file");
        updated = updated.replace(needle, patch.replaceHtml.html);
      }
      if (patch.removeSelector) {
        const re = new RegExp(`<${tagOf(patch.removeSelector)}\\b[^>]*>[\\s\\S]*?</${tagOf(patch.removeSelector)}>`, "i");
        updated = updated.replace(re, "");
      }
      if (patch.css && patch.css.trim()) {
        const cssFile = path.join(runDir, "edit-overrides.css");
        fs.appendFileSync(cssFile, `\n/* ${new Date().toISOString()} — ${instruction.replace(/\*\//g, "")} */\n${patch.css.trim()}\n`);
        if (!updated.includes("edit-overrides.css")) {
          updated = updated.replace(/<\/head>/i, `  <link rel="stylesheet" href="edit-overrides.css">\n</head>`);
        }
      }
      if (updated === html) throw new Error("model returned an empty patch");
      fs.writeFileSync(target, updated);
      bus.emit("edit:done", { run, file, instruction });
      broadcast({ type: "preview:reload", data: { run } });
      res.json({ ok: true, applied: { css: !!patch.css, html: !!patch.replaceHtml, remove: !!patch.removeSelector } });
    } catch (e) {
      bus.emit("edit:fail", { run, error: e.message });
      res.status(500).json({ error: e.message });
    }
  });

  // ask anything about the current clone (chat, no edit)
  app.post("/api/ask", async (req, res) => {
    const { run, question } = req.body || {};
    if (!run || !question) return res.status(400).json({ error: "run + question required" });
    const runDir = resolveRunDirectory(outputsRoot, run);
    const target = runDir && resolveRunFile(runDir, "index.html");
    if (!target) return res.status(404).json({ error: "run not found" });
    if (!hasVision(loadConfig())) return res.status(400).json({ error: "no vision model configured" });
    const html = fs.readFileSync(target, "utf8").slice(0, 200_000);
    const client = new VisionClient(loadConfig());
    const answer = await client.chat([
      { role: "system", content: "You are a helpful assistant embedded in a cloner dashboard. Answer briefly about the cloned page based on its HTML." },
      { role: "user", content: `HTML:\n\`\`\`\n${html}\n\`\`\`\n\nQuestion: ${question}` },
    ], { maxTokens: 1500 });
    res.json({ answer });
  });

  const server = http.createServer(app);
  server.once("close", () => {
    clearInterval(previewReaper);
    for (const [sessionId] of previewSessions) {
      void destroyPreviewSession(sessionId).catch(() => {
        previewSessions.delete(sessionId);
        removePreviewContent(sessionId, previewContentRoot);
      });
    }
  });
  const wss = new WebSocketServer({
    server,
    path: "/ws",
    verifyClient(info, callback) {
      const origin = info.req.headers.origin;
      if (origin !== undefined && !requestOriginMatches(info.req, origin)) {
        callback(false, 403, "Cross-origin WebSocket rejected");
        return;
      }
      callback(true);
    },
  });
  const sockets = new Set();
  function broadcast(msg) {
    for (const ws of sockets) {
      try { ws.send(JSON.stringify(msg)); } catch {}
    }
  }
  wss.on("connection", (ws) => {
    sockets.add(ws);
    ws.send(JSON.stringify({ type: "catchup", data: bus.catchUp() }));
    ws.on("close", () => sockets.delete(ws));
  });
  for (const evt of ["step", "log", "tabs:found", "assets:start", "assets:progress", "assets:done", "page:goto", "model:progress", "transcript", "brief", "polish:round", "run:done", "edit:start", "edit:done", "edit:fail"]) {
    bus.on(evt, (e) => broadcast(e));
  }

  return new Promise((resolve) => {
    server.listen(port, host, () => resolve({ server, port: server.address()?.port ?? port, broadcast }));
  });
}

// extract the first JSON object from a model response (tolerates fences/prose)
function extractJson(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf("{");
  if (start < 0) return null;
  for (let end = candidate.lastIndexOf("}"); end > start; end = candidate.lastIndexOf("}", end - 1)) {
    try {
      return JSON.parse(candidate.slice(start, end + 1));
    } catch {}
  }
  return null;
}

function tagOf(selector) {
  const m = String(selector).trim().match(/^([a-zA-Z][a-zA-Z0-9-]*)/);
  return m ? m[1] : "[a-z0-9]+";
}
