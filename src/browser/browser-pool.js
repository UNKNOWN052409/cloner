// Task 4.2.6 — Browser pooling and reuse (per-worker browser lifecycle).
//
// Every clone worker (src/workers/clone-worker.js, MAX_CONCURRENT parallel jobs)
// used to launch a FRESH chromium per exploration and tear it down afterwards
// (src/pipeline/exploration-pipeline.js launches/closes around each run). For a
// queue of jobs that is seconds of startup per job and a fresh process for every
// page — no warm HTTP cache, no connection pool, and unbounded process churn.
// This module gives a worker a bounded, reusable set of REAL chromium browsers:
//
//   • pool per worker — one BrowserPool per worker identity, created through
//     createWorkerPool(workerId) / torn down with closeWorkerPool(workerId).
//     Pools are never shared across workers; each worker's browsers belong to it.
//   • acquire/release — acquireLease(config) hands out a lease wrapping a live
//     browser + context; releaseLease(lease) parks the browser back into the
//     idle set (or recycles it — see below). Browsers are lazily launched (the
//     real launchBrowser fallback chain: bundled chromium → msedge → chrome)
//     and capped at maxBrowsers; acquires beyond that queue (FIFO) and time out.
//   • context reuse — contexts are pooled per config signature (cookies +
//     viewport + storage + extra options). A warm context with the SAME
//     signature is handed out again (cookies/localStorage/service workers stay
//     hot) up to maxContextUses; a dirty context (interaction recording mutated
//     app state, caller-marked) is always closed, never re-handed out.
//   • recycle after N navigations — every main-frame navigation on lease pages
//     is counted (page 'framenavigated'); a browser that crosses recycleAfter
//     navigations is closed on release and a fresh one launches next time.
//     Chrome processes grow with use (renderer bloat, cache, JIT); this bounds it.
//   • memory ceiling — real browser RSS is measured (not estimated): CDP
//     SystemInfo.getProcessInfo lists the browser's actual process PIDs, and the
//     sampler sums their OS RSS (win32: PowerShell Get-CimInstance
//     WorkingSetSize; unix: ps -o rss=). Chromium 156 dropped the memory field
//     from getProcessInfo, so the OS query is the measurement of record here;
//     the CDP `memory` byte field is used when a build still reports it. A
//     browser over memoryCeilingMB is recycled on release and by the sweeper.
//   • leak accounting — every browser/context/page the pool ever creates is
//     tracked; verifyNoLeaks() fails closed if anything survives close().
//
// Product paths call REAL endpoints only (this module talks to locally launched
// chromium over CDP); tests drive it against a local fixture server standing in
// for the remote side. No credentials, no mocks.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { launchBrowser, newContext } from "../browser.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// ---- capacity profiles (pure, testable) --------------------------------------
// CLONER_PROFILE picks a preset for the pool tunables:
//   default — the shipped numbers, unchanged (what poolDefaults returned before
//             profiles existed, byte-for-byte, when the env vars are unset)
//   compact — the 1 GB capacity profile (docs/realignment/CAPACITY-1GB.md):
//             ≤2 pooled chromium trees × 400 MB RSS ceiling so a queue of
//             ~100 users is served inside a 1 GB budget, headless
// An explicit CLONER_POOL_* var (and MAX_CONCURRENT for maxBrowsers) always
// wins over the preset — the profile only fills the knobs the operator left
// unset. resolvePoolProfile is PURE: it takes {profile, env} and reads nothing
// else (no process.env, no clock, no randomness), so tests drive it with
// synthetic env objects; poolDefaults() is the process.env wrapper.

export const POOL_PROFILES = {
  default: {
    maxBrowsers: 2,
    recycleAfter: 40,
    memoryCeilingMB: 2048,
    maxContextUses: 10,
    maxContextsPerBrowser: 4,
    idleTimeoutMs: 120_000,
  },
  compact: {
    maxBrowsers: 2,
    recycleAfter: 40,
    memoryCeilingMB: 400,
    maxContextUses: 10,
    maxContextsPerBrowser: 2,   // tighter: fewer parked contexts per browser
    idleTimeoutMs: 30_000,      // tighter: parked browsers close sooner
  },
};

// presence = set AND non-empty (an empty CLONER_POOL_X fell through before too)
const envHas = (env, key) => typeof env[key] === "string" && env[key] !== "";

/**
 * Resolve the effective pool tunables for one capacity profile. Pure.
 * @param {{ profile?: string, env?: Record<string, string> }} [opts]
 *   profile — CLONER_PROFILE value ("default" | "compact"; anything else fails
 *             safe to "default"). env — the environment to read (testable).
 * @returns profile-resolved tunables: profile, envOverrides (env vars that won
 *   over the preset) plus every poolDefaults() key.
 */
export function resolvePoolProfile({ profile, env = {} } = {}) {
  const name = POOL_PROFILES[profile] ? profile : "default";
  const preset = POOL_PROFILES[name];
  const overrides = [];
  const num = (key, fallback, fallbackKey) => {
    if (envHas(env, key)) { overrides.push(key); return Number(env[key]); }
    if (fallbackKey && envHas(env, fallbackKey)) { overrides.push(fallbackKey); return Number(env[fallbackKey]); }
    return fallback;
  };
  return {
    profile: name,
    envOverrides: overrides,
    maxBrowsers: num("CLONER_POOL_MAX_BROWSERS", preset.maxBrowsers, "MAX_CONCURRENT"),
    recycleAfter: num("CLONER_POOL_RECYCLE_AFTER_NAV", preset.recycleAfter),
    memoryCeilingMB: num("CLONER_POOL_MEMORY_CEILING_MB", preset.memoryCeilingMB),
    maxContextUses: num("CLONER_POOL_MAX_CONTEXT_USES", preset.maxContextUses),
    maxContextsPerBrowser: num("CLONER_POOL_MAX_CONTEXTS_PER_BROWSER", preset.maxContextsPerBrowser),
    idleTimeoutMs: num("CLONER_POOL_IDLE_TIMEOUT_MS", preset.idleTimeoutMs),
    acquireTimeoutMs: num("CLONER_POOL_ACQUIRE_TIMEOUT_MS", 30_000),
    memorySampleMinIntervalMs: num("CLONER_POOL_MEMORY_SAMPLE_MS", 3_000),
    sweeperIntervalMs: num("CLONER_POOL_SWEEP_MS", 15_000),
    headless: env.CLONER_POOL_HEADED !== "1",
    launchArgs: ["--disable-blink-features=AutomationControlled"],
  };
}

// ---- tunables (env overridable; plain config, no secrets) -------------------

// Same keys and default numbers as before the profile system (byte-for-byte
// "default" profile); CLONER_PROFILE=compact swaps the preset first.
export const poolDefaults = () => {
  const r = resolvePoolProfile({ profile: process.env.CLONER_PROFILE, env: process.env });
  return {
    maxBrowsers: r.maxBrowsers,
    // main-frame navigations a browser may serve before it is closed and replaced
    recycleAfter: r.recycleAfter,
    // real OS RSS (MB) a browser process tree may reach before forced recycle
    memoryCeilingMB: r.memoryCeilingMB,
    // how many leases a warm context can serve before it is retired
    maxContextUses: r.maxContextUses,
    // hard cap of live contexts parked in one browser
    maxContextsPerBrowser: r.maxContextsPerBrowser,
    // an idle parked browser is closed after this long
    idleTimeoutMs: r.idleTimeoutMs,
    // acquire waits at most this long for a free slot
    acquireTimeoutMs: r.acquireTimeoutMs,
    // RSS samples are cached this long (OS query costs ~0.8s on win32)
    memorySampleMinIntervalMs: r.memorySampleMinIntervalMs,
    sweeperIntervalMs: r.sweeperIntervalMs,
    headless: r.headless,
    // extra args passed straight to chromium.launch (real production launch path)
    launchArgs: r.launchArgs,
  };
};

// ---- real browser RSS measurement -------------------------------------------
// CDP SystemInfo.getProcessInfo on Chromium 156 returns the process tree with
// {type, id(PID), cpuTime} and NO memory field (removed upstream), so the RSS
// comes from the OS. The CDP `memory` bytes field is honored when present so
// older/future builds without OS sampling still enforce the ceiling.

async function cdpProcessList(browser) {
  let cdp = null;
  try {
    cdp = await browser.newBrowserCDPSession();
    const info = await cdp.send("SystemInfo.getProcessInfo");
    return Array.isArray(info?.processInfo) ? info.processInfo : null;
  } catch {
    return null;
  } finally {
    if (cdp) await cdp.detach().catch(() => {});
  }
}

// Root OS pid of a locally launched chromium (the CDP "browser"-type process).
export async function getBrowserRootPid(browser) {
  const list = await cdpProcessList(browser);
  const browserEntry = list?.find((p) => p.type === "browser");
  return browserEntry ? browserEntry.id : null;
}

// Sum real RSS of the given pids. win32 → PowerShell CIM WorkingSetSize (bytes);
// unix → `ps -o rss=` (KB). Returns null when the OS query is unavailable so the
// ceiling check degrades gracefully instead of guessing.
export async function sumRssForPids(pids) {
  if (!pids?.length) return null;
  const valid = pids.filter((p) => Number.isInteger(p) && p > 0);
  if (!valid.length) return null;
  try {
    if (process.platform === "win32") {
      const filter = valid.map((p) => `ProcessId=${p}`).join(" OR ");
      const out = await runCmd(
        "powershell.exe",
        [
          "-NoProfile", "-NonInteractive", "-Command",
          `Get-CimInstance Win32_Process -Filter "${filter}" | Select-Object ProcessId,WorkingSetSize | ConvertTo-Json -Compress`,
        ],
        30_000,
      );
      if (!out || !out.trim() || out.trim() === "null") return null;
      const rows = JSON.parse(out);
      const list = Array.isArray(rows) ? rows : [rows];
      let total = 0, matched = 0;
      for (const r of list) {
        if (r && Number.isFinite(Number(r.WorkingSetSize))) { total += Number(r.WorkingSetSize); matched++; }
      }
      return matched ? total : null;
    }
    // unix (linux/darwin): rss is KB in ps output
    const out = await runCmd("ps", ["-o", "rss=", "-p", valid.join(",")], 15_000);
    if (!out || !out.trim()) return null;
    let total = 0, matched = 0;
    for (const line of out.split(/\r?\n/)) {
      const kb = Number(line.trim());
      if (Number.isFinite(kb) && kb > 0) { total += kb * 1024; matched++; }
    }
    return matched ? total : null;
  } catch {
    return null;
  }
}

function runCmd(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) =>
      err ? reject(err) : resolve(stdout));
  });
}

// Real RSS of one browser's process tree, in bytes (or null if unmeasurable).
export async function sampleBrowserRss(browser) {
  const list = await cdpProcessList(browser);
  if (!list?.length) return null;
  if (list.every((p) => typeof p.memory === "number")) {
    // build that still reports per-process memory (bytes) — no OS call needed
    return list.reduce((s, p) => s + p.memory, 0);
  }
  return sumRssForPids(list.map((p) => p.id));
}

// ---- pool -------------------------------------------------------------------

export class PoolAcquireTimeoutError extends Error {
  constructor(waitedMs) {
    super(`browser pool acquire timed out after ${waitedMs}ms (all browsers busy, maxBrowsers reached)`);
    this.name = "PoolAcquireTimeoutError";
    this.waitedMs = waitedMs;
  }
}

let leaseSeq = 0;

function configSignature(config = {}) {
  const norm = {
    cookies: (config.cookies || []).map((c) => `${c.name}|${c.domain || ""}|${c.path || "/"}|${c.value}`).sort(),
    viewport: config.viewport ? { width: config.viewport.width, height: config.viewport.height } : null,
    storage: config.storage ? JSON.stringify(config.storage) : null,
    extra: config.extra ? JSON.stringify(config.extra) : null,
  };
  return JSON.stringify(norm);
}

export class BrowserPool {
  constructor(opts = {}) {
    const d = poolDefaults();
    this.maxBrowsers = Math.max(1, Number(opts.maxBrowsers ?? d.maxBrowsers));
    this.recycleAfter = Math.max(1, Number(opts.recycleAfter ?? d.recycleAfter));
    this.memoryCeilingBytes = Math.max(1, Number(opts.memoryCeilingMB ?? d.memoryCeilingMB)) * 1024 * 1024;
    this.maxContextUses = Math.max(1, Number(opts.maxContextUses ?? d.maxContextUses));
    this.maxContextsPerBrowser = Math.max(1, Number(opts.maxContextsPerBrowser ?? d.maxContextsPerBrowser));
    this.idleTimeoutMs = Number(opts.idleTimeoutMs ?? d.idleTimeoutMs);
    this.acquireTimeoutMs = Number(opts.acquireTimeoutMs ?? d.acquireTimeoutMs);
    this.memorySampleMinIntervalMs = Number(opts.memorySampleMinIntervalMs ?? d.memorySampleMinIntervalMs);
    this.sweeperIntervalMs = Number(opts.sweeperIntervalMs ?? d.sweeperIntervalMs);
    this.headless = opts.headless ?? d.headless;
    this.launchArgs = opts.launchArgs ?? d.launchArgs;

    this._closed = false;
    this._closePromise = null;
    this._launchBrowser = launchBrowser;
    this._browsers = [];        // browser records; pendingAcquires reserves setup slots
    this._launching = 0;        // reserves maxBrowsers capacity before launchBrowser() resolves
    this._waiters = [];         // { resolve, reject, timer }
    this._stats = {
      browsersCreated: 0, contextsCreated: 0, contextsReused: 0, pagesCreated: 0,
      navigations: 0, releases: 0, dirtyReleases: 0, acquireWaits: 0,
      recycles: { total: 0, navigation: 0, memory: 0, crashed: 0, idle: 0, manual: 0 },
      memorySamples: 0, memorySampleFailures: 0,
    };
    this._sweeper = setInterval(() => { this._sweep().catch(() => {}); }, Math.max(1_000, this.sweeperIntervalMs));
    this._sweeper.unref();
  }

  // -- counters ---------------------------------------------------------------

  stats() { return JSON.parse(JSON.stringify(this._stats)); }

  poolSize() {
    const live = this._browsers.filter((b) => b.alive);
    const idle = live.filter((b) => b.activeLeases.size === 0 && b.pendingAcquires === 0);
    return {
      browsers: live.length,
      idleBrowsers: idle.length,
      activeBrowsers: live.length - idle.length,
      pooledContexts: live.reduce((s, b) => s + b.contexts.size, 0),
      activeLeases: this._activeLeaseCount(),
      waiters: this._waiters.length,
    };
  }

  _activeLeaseCount() {
    let n = 0;
    for (const b of this._browsers) n += b.activeLeases.size;
    return n;
  }

  _pendingAcquireCount() {
    return this._launching + this._browsers.reduce((n, b) => n + b.pendingAcquires, 0);
  }

  // Drop records of browsers that died (crash/kill) once nothing is leased on
  // them — keeps accounting honest without hiding live objects.
  _pruneDead() {
    for (let i = this._browsers.length - 1; i >= 0; i--) {
      const b = this._browsers[i];
      if (!b.alive && !b.browser.isConnected() && b.activeLeases.size === 0 && b.pendingAcquires === 0) {
        this._browsers.splice(i, 1);
      }
    }
  }

  // -- acquire ----------------------------------------------------------------

  // Acquire a lease: { id, browser, context, config, navigations, uses, pages,
  // newPage(opts), release(opts) }. Reuses a warm context when the signature
  // matches, otherwise creates one in a parked or freshly launched browser.
  async acquire(config = {}, { acquireTimeoutMs } = {}) {
    if (this._closed) throw new Error("browser pool is closed");
    this._pruneDead();
    const signature = configSignature(config);

    // 1. warm context with the same signature → straight reuse (same browser).
    // A browser serves one active lease at a time, so a recycle caused by one
    // lease cannot close another lease's context.
    for (const rec of this._browsers) {
      if (!rec.alive || rec.activeLeases.size || rec.pendingAcquires) continue;
      const ctxRec = rec.contexts.get(signature);
      if (ctxRec && ctxRec.uses < this.maxContextUses) {
        rec.contexts.delete(signature); // leave the pooled set while leased
        ctxRec.uses++;
        this._stats.contextsReused++;
        return this._makeLease(rec, ctxRec, config, signature);
      }
    }

    let rec = null;
    let reserved = false;
    try {
      const waitMs = acquireTimeoutMs ?? this.acquireTimeoutMs;
      const deadline = Date.now() + waitMs;
      while (!rec) {
        if (this._closed) throw new Error("browser pool closed while waiting for a browser");
        this._pruneDead();

        // 2. Reserve an idle browser before awaiting context creation. Otherwise
        // parallel acquires can all select the same apparently idle record.
        rec = this._browsers.find((b) =>
          b.alive && b.activeLeases.size === 0 && b.pendingAcquires === 0 && !b.recyclePending);
        if (rec) {
          rec.pendingAcquires++;
          reserved = true;
          break;
        }

        // 3. Reserve capacity before launching. Count connected records too:
        // _recycle() marks a browser unavailable before its process has closed.
        const liveCount = this._browsers.filter((b) => b.alive).length;
        const connectedCount = this._browsers.filter((b) => b.browser.isConnected()).length;
        if (Math.max(liveCount, connectedCount) + this._launching < this.maxBrowsers) {
          rec = await this._launch({ reserveForAcquire: true });
          reserved = true;
          break;
        }

        // 4. Wait for either an idle browser reservation or a freed launch
        // slot. A null result means capacity opened without an idle browser.
        this._stats.acquireWaits++;
        const remaining = deadline - Date.now();
        rec = await this._waitForSlot(Math.max(1, remaining), waitMs);
        reserved = Boolean(rec);
      }
      if (this._closed) throw new Error("browser pool closed while waiting for a browser");

      // A slot waiter may have a matching warm context parked on the browser
      // it received. Recheck it after handoff so queuing does not bypass reuse.
      const warm = rec.contexts.get(signature);
      if (warm && warm.uses < this.maxContextUses) {
        rec.contexts.delete(signature);
        warm.uses++;
        this._stats.contextsReused++;
        rec.pendingAcquires = Math.max(0, rec.pendingAcquires - 1);
        reserved = false;
        return this._makeLease(rec, warm, config, signature);
      }

      const ctxRec = await this._newContext(rec, config, signature);
      rec.pendingAcquires = Math.max(0, rec.pendingAcquires - 1);
      reserved = false;
      if (this._closed || !rec.alive || !rec.browser.isConnected()) {
        await ctxRec.context.close().catch(() => {});
        throw new Error("browser became unavailable while creating a context");
      }
      return this._makeLease(rec, ctxRec, config, signature);
    } catch (error) {
      if (reserved && rec) rec.pendingAcquires = Math.max(0, rec.pendingAcquires - 1);
      this._handOffSlot();
      throw error;
    }
  }

  async _waitForSlot(timeoutMs, waitedMs = timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this._waiters.findIndex((w) => w.reject === reject);
        if (i >= 0) this._waiters.splice(i, 1);
        reject(new PoolAcquireTimeoutError(waitedMs));
      }, Math.max(1, timeoutMs));
      timer.unref();
      this._waiters.push({ resolve, reject, timer });
    });
  }

  async _launch({ reserveForAcquire = false } = {}) {
    this._launching++;
    try {
      const browser = await this._launchBrowser({
        headless: this.headless,
        launch: { args: this.launchArgs },
      });
      const rec = {
        browser, alive: true, navigations: 0, contexts: new Map(),
        activeLeases: new Map(), // leaseId → lease (outstanding; counts toward concurrency)
        pendingAcquires: reserveForAcquire ? 1 : 0,
        recyclePending: null,
        activityVersion: 0,
        lastRss: null, lastRssAt: 0, parkedAt: 0,
        onDisconnected: () => {
          if (!rec.alive) {
            this._pruneDead();
            this._handOffSlot();
            return;
          }
          rec.alive = false;
          this._stats.recycles.total++;
          this._stats.recycles.crashed++;
          // every context inside a dead browser is gone
          rec.contexts.clear();
          rec.activeLeases.clear();
          this._handOffSlot();
        },
      };
      browser.on("disconnected", rec.onDisconnected);
      this._browsers.push(rec);
      this._stats.browsersCreated++;
      if (this._closed) {
        rec.pendingAcquires = 0;
        await this._recycle(rec, "manual");
        throw new Error("browser pool closed while launching");
      }
      return rec;
    } finally {
      this._launching = Math.max(0, this._launching - 1);
    }
  }

  async _newContext(browserRec, config, signature) {
    const ctx = await newContext(browserRec.browser, {
      cookies: config.cookies,
      viewport: config.viewport,
      storage: config.storage,
    });
    const ctxRec = { context: ctx, signature, uses: 1, navigations: 0, config: JSON.parse(JSON.stringify(config)) };
    this._stats.contextsCreated++;
    return ctxRec;
  }

  _makeLease(browserRec, ctxRec, config, signature) {
    browserRec.activityVersion++;
    const lease = {
      id: `lease-${++leaseSeq}`,
      browser: browserRec.browser,
      context: ctxRec.context,
      config: JSON.parse(JSON.stringify(config)),
      createdAt: Date.now(),
      navigations: 0,       // main-frame navigations on this lease's pages
      contextNavigations: ctxRec.navigations,
      uses: ctxRec.uses,
      released: false,
      pages: new Set(),
      _pool: this,
      _browserRec: browserRec,
      _ctxRec: ctxRec,
      _dirty: false,
    };
    browserRec.activeLeases.set(lease.id, lease);

    lease.newPage = async (pageOpts = {}) => {
      if (lease.released) throw new Error(`lease ${lease.id} already released`);
      const page = await ctxRec.context.newPage(pageOpts);
      this._stats.pagesCreated++;
      const onNav = (frame) => {
        if (frame !== page.mainFrame()) return;
        lease.navigations++;
        ctxRec.navigations++;
        browserRec.navigations++;
        this._stats.navigations++;
      };
      page.on("framenavigated", onNav);
      page.once("close", () => {
        try { page.off("framenavigated", onNav); } catch {}
        lease.pages.delete(page);
      });
      lease.pages.add(page);
      return page;
    };

    lease.markDirty = () => { lease._dirty = true; };

    lease.release = (releaseOpts = {}) => this.releaseLease(lease, releaseOpts);
    return lease;
  }

  // -- release ----------------------------------------------------------------

  // Return a lease. The lease's pages are closed (renderer memory drops; the
  // context stays warm). Recycle decisions, in order:
  //   crashed → memory ceiling → navigation count → park.
  // opts: { dirty = false — never reuse the context (interaction recording etc.),
  //         awaitMemory = false — sample RSS before deciding (deterministic) }
  async releaseLease(lease, { dirty = false, awaitMemory = false } = {}) {
    if (lease.released) return { recycled: false, reason: null };
    lease.released = true;
    this._stats.releases++;
    const isDirty = dirty || lease._dirty;
    if (isDirty) this._stats.dirtyReleases++;

    const rec = lease._browserRec;
    const ctxRec = lease._ctxRec;

    // close this lease's pages (context stays warm when reusable)
    for (const page of [...lease.pages]) {
      await page.close().catch(() => {});
    }
    lease.pages.clear();

    try {
      // Keep the lease registered until cleanup and all recycle decisions are
      // complete. Releasing it before the awaited RSS sample let another job
      // acquire the browser just before this release closed the whole process.
      // Mark idle time on every completed release, including dirty releases.
      rec.parkedAt = Date.now();

      if (!rec.alive || !rec.browser.isConnected()) {
        return { recycled: true, reason: "crashed" };
      }

      // memory ceiling — real measurement; await makes the decision deterministic
      if (awaitMemory || Date.now() - rec.lastRssAt > this.memorySampleMinIntervalMs) {
        const rss = await this._sampleMemory(rec, { refresh: true }).catch(() => null);
        if (rss != null && rss > this.memoryCeilingBytes) {
          await this._recycle(rec, "memory");
          return { recycled: true, reason: "memory", rssBytes: rss };
        }
      }

      // navigation budget exhausted → replace the whole browser
      if (rec.navigations >= this.recycleAfter) {
        await this._recycle(rec, "navigation");
        return { recycled: true, reason: "navigation", navigations: rec.navigations };
      }

      // park (or drop) the context, keeping the warm-context cache bounded.
      const parked = rec.contexts.get(ctxRec.signature);
      if (isDirty || ctxRec.uses >= this.maxContextUses) {
        if (parked) {
          rec.contexts.delete(ctxRec.signature);
          await parked.context.close().catch(() => {});
        }
        await ctxRec.context.close().catch(() => {});
      } else if (!parked && rec.contexts.size < this.maxContextsPerBrowser) {
        rec.contexts.set(ctxRec.signature, ctxRec);
        rec.parkedAt = Date.now();
      } else {
        await ctxRec.context.close().catch(() => {});
      }
      return { recycled: false, reason: null };
    } finally {
      rec.activeLeases.delete(lease.id);
      this._pruneDead();
      this._handOffSlot();
    }
  }

  _handOffSlot() {
    // Reserve an idle browser before waking the oldest waiter. Otherwise a
    // direct acquire can claim it between resolve() and the waiter's continuation.
    const waiter = this._waiters[0];
    if (!waiter) return;
    const rec = this._browsers.find((b) =>
      b.alive && b.activeLeases.size === 0 && b.pendingAcquires === 0 && !b.recyclePending);
    if (rec) {
      this._waiters.shift();
      clearTimeout(waiter.timer);
      rec.pendingAcquires++;
      waiter.resolve(rec);
      return;
    }
    const liveCount = this._browsers.filter((b) => b.alive).length;
    const connectedCount = this._browsers.filter((b) => b.browser.isConnected()).length;
    if (Math.max(liveCount, connectedCount) + this._launching < this.maxBrowsers) {
      this._waiters.shift();
      clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
  }

  async _sampleMemory(rec, { refresh = false } = {}) {
    const fresh = Date.now() - rec.lastRssAt < this.memorySampleMinIntervalMs;
    if (!refresh && fresh) return rec.lastRss;
    this._stats.memorySamples++;
    const rss = await sampleBrowserRss(rec.browser);
    if (rss == null) {
      this._stats.memorySampleFailures++;
    } else {
      rec.lastRss = rss;
      rec.lastRssAt = Date.now();
    }
    return rss;
  }

  _recycle(rec, reason) {
    if (rec.recyclePending) return rec.recyclePending;
    if (!rec.alive) return Promise.resolve();

    rec.alive = false;
    this._stats.recycles.total++;
    this._stats.recycles[reason] = (this._stats.recycles[reason] || 0) + 1;
    rec.recyclePending = (async () => {
      for (const ctxRec of rec.contexts.values()) {
        await ctxRec.context.close().catch(() => {});
      }
      rec.contexts.clear();
      await rec.browser.close().catch(() => {});
      // Keep a connected retiring process in the capacity count. A close error
      // must not make room for a replacement while the old tree is still live.
      this._pruneDead();
      this._handOffSlot();
    })();
    return rec.recyclePending;
  }

  // -- sweeper ----------------------------------------------------------------

  async _sweep() {
    if (this._closed) return;
    this._pruneDead();
    for (const rec of [...this._browsers]) {
      if (!rec.alive) continue;
      if (rec.activeLeases.size > 0 || rec.pendingAcquires > 0) continue; // leased or being acquired
      const activityVersion = rec.activityVersion;
      const stillIdle = () => rec.alive &&
        rec.activityVersion === activityVersion &&
        rec.activeLeases.size === 0 &&
        rec.pendingAcquires === 0 &&
        !rec.recyclePending &&
        this._browsers.includes(rec);
      // memory ceiling for idle browsers too (bloat from the last job)
      const rss = await this._sampleMemory(rec, { refresh: true }).catch(() => null);
      // Sampling awaits CDP/OS work. An acquire can reserve or lease this
      // browser while it is pending, so discard the idle decision if it moved.
      if (!stillIdle()) continue;
      if (rss != null && rss > this.memoryCeilingBytes) {
        await this._recycle(rec, "memory").catch(() => {});
        continue;
      }
      if (this.idleTimeoutMs > 0 && Date.now() - rec.parkedAt > this.idleTimeoutMs) {
        await this._recycle(rec, "idle").catch(() => {});
      }
    }
  }

  // -- teardown ---------------------------------------------------------------

  // Close everything. Waits (bounded) for active leases, force-closes the rest.
  async close({ waitMs = 10_000 } = {}) {
    if (this._closePromise) return this._closePromise;
    this._closed = true;
    clearInterval(this._sweeper);
    // reject queued waiters
    for (const w of this._waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new Error("browser pool closed while waiting"));
    }
    this._closePromise = (async () => {
      const deadline = Date.now() + waitMs;
      while ((this._activeLeaseCount() > 0 || this._pendingAcquireCount() > 0) && Date.now() < deadline) {
        await sleep(100);
      }
      for (const rec of [...this._browsers]) {
        if (rec.recyclePending) await rec.recyclePending.catch(() => {});
        for (const ctxRec of rec.contexts.values()) await ctxRec.context.close().catch(() => {});
        rec.contexts.clear();
        rec.alive = false;
        if (rec.browser.isConnected()) await rec.browser.close().catch(() => {});
      }
      // Keep failed closes visible to verifyNoLeaks() and let a later close()
      // retry. Only disconnected records with no outstanding users are pruned.
      this._pruneDead();
    })();
    try {
      await this._closePromise;
    } finally {
      this._closePromise = null;
    }
  }

  // Fails closed: every tracked object must be gone after close(). Problems are
  // returned rather than thrown so callers can log the full picture.
  verifyNoLeaks() {
    const problems = [];
    if (this._launching > 0) problems.push(`${this._launching} browser launch(es) still pending`);
    const live = this._browsers.filter((b) => b.browser.isConnected());
    if (live.length) problems.push(`${live.length} live browser(s) remain`);
    if (this._browsers.length) problems.push(`${this._browsers.length} browser record(s) not deregistered`);
    let openCtx = 0, openPages = 0;
    for (const b of this._browsers) {
      try {
        openCtx += b.browser.contexts().length;
      } catch {}
      for (const l of b.activeLeases.values()) openPages += l.pages.size;
    }
    if (openCtx) problems.push(`${openCtx} context(s) still open on tracked browsers`);
    if (openPages) problems.push(`${openPages} page(s) still open on tracked leases`);
    if (this._activeLeaseCount()) problems.push(`${this._activeLeaseCount()} lease(s) never released`);
    if (this._waiters.length) problems.push(`${this._waiters.length} acquire waiter(s) still queued`);
    return { ok: problems.length === 0, problems };
  }
}

// ---- per-worker pool registry -------------------------------------------------

const workerPools = new Map();

export function createWorkerPool(workerId, opts = {}) {
  if (workerPools.has(workerId)) {
    throw new Error(`worker pool for "${workerId}" already exists — close it first`);
  }
  const pool = new BrowserPool(opts);
  workerPools.set(workerId, pool);
  return pool;
}

export function getWorkerPool(workerId) {
  return workerPools.get(workerId) || null;
}

export async function closeWorkerPool(workerId) {
  const pool = workerPools.get(workerId);
  if (!pool) return false;
  workerPools.delete(workerId);
  await pool.close();
  return true;
}

export function workerPoolIds() {
  return [...workerPools.keys()];
}

// ---- convenience ---------------------------------------------------------------

// One-shot helper: acquire → fn(lease) → release in finally. dirty marks the
// context non-reusable (set after interaction recording or login flows).
export async function withLease(pool, config, fn, { dirty = false } = {}) {
  const lease = await pool.acquire(config);
  try {
    return await fn(lease);
  } catch (e) {
    lease.markDirty();
    throw e;
  } finally {
    await lease.release({ dirty }).catch(() => {});
  }
}

export default BrowserPool;
