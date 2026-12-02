#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { launchBrowser, newContext } from "../src/browser.js";
import { guardPageWebSockets } from "../src/security/request-guard.js";

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "cloner-phase0-hardening-"));
const ENV_KEYS = ["DATABASE_URL", "PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD", "PGCONNECT_TIMEOUT", "REDIS_URL", "CLONER_REDIS_URL", "CLONER_QUEUE_BACKEND", "CLONER_ALLOW_PRIVATE_TARGETS", "CLONER_PRIVATE_TARGET_URL_ALLOWLIST"];
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
let platform = null;
let legacyDashboard = null;
let browser = null;
let fixtureServer = null;
let fixtureWs = null;
let assetServer = null;
let closePool = null;
let previewRenderer = null;
let failures = 0;
let checks = 0;

function check(name, actual, expected) {
  if (arguments.length < 3) expected = true;
  checks += 1;
  try {
    assert.deepEqual(actual, expected);
    console.log(`PASS  ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL  ${name} — ${String(error.message).split("\n")[0]}`);
  }
}

function importProjectFile(relativePath) {
  return import(pathToFileURL(path.join(PROJECT, relativePath)).href);
}

function httpRequest(port, requestPath, { method = "GET", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: requestPath, method, headers }, (res) => {
      let responseBody = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { responseBody += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: responseBody }));
    });
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function requestThroughProxy(proxy, targetUrl, { authenticated = true } = {}) {
  const proxyUrl = new URL(proxy.url);
  const headers = {};
  if (authenticated) {
    headers["proxy-authorization"] = `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}`;
  }
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: proxyUrl.hostname,
      port: Number(proxyUrl.port),
      method: "GET",
      path: targetUrl,
      headers,
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({
        status: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    request.on("error", reject);
    request.end();
  });
}

function upgradeThroughProxy(proxy, hostname, port, { pathname = "/socket", authenticated = true } = {}) {
  const proxyUrl = new URL(proxy.url);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(proxyUrl.port), proxyUrl.hostname);
    let buffer = Buffer.alloc(0);
    let settled = false;
    const timeout = setTimeout(() => finish(new Error("pinned proxy Upgrade probe timed out")), 5000);
    const finish = (error, status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      if (error) reject(error);
      else resolve(status);
    };
    socket.once("error", (error) => finish(error));
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const boundary = buffer.indexOf("\r\n\r\n");
      if (boundary < 0) return;
      const code = Number(buffer.subarray(0, boundary).toString("latin1").split("\r\n", 1)[0].match(/\s(\d{3})\s/)?.[1]);
      finish(null, code);
    });
    socket.once("connect", () => {
      const host = `${hostname}:${port}`;
      const auth = authenticated
        ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}\r\n`
        : "";
      socket.write(
        `GET ${pathname} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
        `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.from("phase0-proxy-probe").toString("base64")}\r\n` +
        `${auth}\r\n`
      );
    });
  });
}

function connectThroughProxy(proxy, authority, { authenticated = true } = {}) {
  const proxyUrl = new URL(proxy.url);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(proxyUrl.port), proxyUrl.hostname);
    let buffer = Buffer.alloc(0);
    let tunnelReady = false;
    const payload = Buffer.from("PINNED-TUNNEL-CANARY");
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error("pinned proxy CONNECT probe timed out"));
    }, 5000);
    const finish = (result) => {
      clearTimeout(timeout);
      socket.destroy();
      resolve(result);
    };
    socket.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    socket.on("data", (chunk) => {
      if (!tunnelReady) {
        buffer = Buffer.concat([buffer, chunk]);
        const split = buffer.indexOf("\r\n\r\n");
        if (split < 0) return;
        const headerText = buffer.subarray(0, split).toString("latin1");
        const code = Number(headerText.split("\r\n", 1)[0].match(/\s(\d{3})\s/)?.[1]);
        const rest = buffer.subarray(split + 4);
        if (code !== 200) return finish({ status: code, echoed: false });
        tunnelReady = true;
        socket.write(payload);
        if (rest.includes(payload)) return finish({ status: code, echoed: true });
        return;
      }
      if (chunk.includes(payload)) finish({ status: 200, echoed: true });
    });
    socket.once("connect", () => {
      const auth = authenticated
        ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}\r\n`
        : "";
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth}Connection: close\r\n\r\n`);
    });
  });
}

function websocketStatus(url, origin) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers: { origin } });
    const timeout = setTimeout(() => {
      socket.terminate();
      reject(new Error("WebSocket origin check timed out"));
    }, 5000);
    socket.once("unexpected-response", (_request, response) => {
      clearTimeout(timeout);
      response.resume();
      resolve(response.statusCode);
    });
    socket.once("open", () => {
      clearTimeout(timeout);
      socket.close();
      resolve(101);
    });
    socket.once("error", () => {});
  });
}

function fakePage() {
  let handler = null;
  return {
    async routeWebSocket(_pattern, callback) { handler = callback; },
    async unrouteWebSocket() {},
    once() {},
    removeListener() {},
    dispatch(route) { return handler(route); },
  };
}

try {
  process.chdir(TEMP_ROOT);
  process.env.DATABASE_URL = "postgres://phase0:phase0@127.0.0.1:1/phase0_test";
  process.env.PGCONNECT_TIMEOUT = "1";
  process.env.CLONER_QUEUE_BACKEND = "memory";
  delete process.env.PGHOST;
  delete process.env.PGPORT;
  delete process.env.PGDATABASE;
  delete process.env.PGUSER;
  delete process.env.PGPASSWORD;
  delete process.env.REDIS_URL;
  delete process.env.CLONER_REDIS_URL;
  delete process.env.CLONER_ALLOW_PRIVATE_TARGETS;
  delete process.env.CLONER_PRIVATE_TARGET_URL_ALLOWLIST;

  const lifecycle = await importProjectFile("src/storage/artifact-lifecycle.js");
  const tasks = await importProjectFile("src/platform/tasks.js");
  const database = await importProjectFile("src/database/client.js");
  closePool = database.closePool;

  check("safe artifact ID accepts generated job handles", lifecycle.isSafeArtifactSegment("pending-a1_b2"));
  check("safe artifact ID rejects traversal", lifecycle.isSafeArtifactSegment("../../outside"), false);
  check("artifact storage rejects unsafe org path segments", (() => {
    try { lifecycle.artifactPathFor("../outside", "job-safe", TEMP_ROOT); return false; } catch { return true; }
  })());
  check("artifact resolution rejects unsafe job path segments", (() => {
    try { lifecycle.resolveArtifactPath("../../outside", { base: TEMP_ROOT }); return false; } catch { return true; }
  })());

  const requestGuardModule = await importProjectFile("src/security/request-guard.js");
  const urlGuardModule = await importProjectFile("src/security/url-guard.js");
  check("request guard exposes the shared validated-host decision",
    typeof requestGuardModule.resolveHostDecision, "function");
  if (typeof requestGuardModule.resolveHostDecision === "function") {
    let normalizedIpv6Host = null;
    const ipv6Decision = await requestGuardModule.resolveHostDecision("[2001:db8::8]", {
      lookup: async (host) => {
        normalizedIpv6Host = host;
        return [{ address: "2001:db8::8", family: 6 }];
      },
    });
    check("IPv6 URL hostname brackets are stripped before DNS lookup",
      normalizedIpv6Host, "2001:db8::8");
    check("normalized IPv6 resolution preserves the validated address",
      ipv6Decision.addresses, [{ address: "2001:db8::8", family: 6 }]);
    const mixedDns = await requestGuardModule.resolveHostDecision("capture.example", {
      lookup: async () => [
        { address: "203.0.113.8", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
    });
    check("host policy rejects a mixed public/private DNS answer set", mixedDns.blocked);
    const publicDns = await requestGuardModule.resolveHostDecision("capture.example", {
      lookup: async () => [
        { address: "203.0.113.8", family: 4 },
        { address: "2001:db8::8", family: 6 },
      ],
    });
    check("approved host decision returns the exact resolver records",
      publicDns.addresses, [
        { address: "203.0.113.8", family: 4 },
        { address: "2001:db8::8", family: 6 },
      ]);
  }
  const egressProxyModule = await importProjectFile("src/security/pinned-egress-proxy.js").catch(() => null);
  check("pinned egress proxy exports its context-scoped starter",
    typeof egressProxyModule?.startPinnedEgressProxy, "function");
  if (typeof egressProxyModule?.startPinnedEgressProxy === "function") {
    let targetRequests = 0;
    let tunnelConnections = 0;
    let targetUpgrades = 0;
    const egressUpgradeSockets = new Set();
    let observedHost = null;
    let egressTargetServer = null;
    let tunnelTargetServer = null;
    let pinnedProxy = null;
    let policyProxy = null;
    try {
      egressTargetServer = http.createServer((req, res) => {
        targetRequests++;
        observedHost = req.headers.host;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ host: req.headers.host, path: req.url }));
      });
      egressTargetServer.on("upgrade", (_req, socket) => {
        targetUpgrades++;
        egressUpgradeSockets.add(socket);
        socket.once("close", () => egressUpgradeSockets.delete(socket));
        socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
      });
      await new Promise((resolve) => egressTargetServer.listen(0, "127.0.0.1", resolve));
      tunnelTargetServer = net.createServer((socket) => {
        tunnelConnections++;
        socket.on("data", (chunk) => socket.write(chunk));
      });
      await new Promise((resolve) => tunnelTargetServer.listen(0, "127.0.0.1", resolve));
      let resolverCalls = 0;
      pinnedProxy = await egressProxyModule.startPinnedEgressProxy({
        resolveHost: (host, context = {}) => requestGuardModule.resolveHostDecision(host, {
          ...context,
          lookup: async () => {
            resolverCalls++;
            return [{ address: "127.0.0.1", family: 4 }];
          },
        }),
      });
      const httpTarget = `http://capture.example:${egressTargetServer.address().port}/through-proxy`;
      const missingAuth = await requestThroughProxy(pinnedProxy, httpTarget, { authenticated: false });
      check("proxy rejects unauthenticated HTTP before resolving a target", missingAuth.status, 407);
      check("unauthenticated proxy request opens no upstream connection", targetRequests, 0);
      const deniedPrivate = await requestThroughProxy(pinnedProxy, httpTarget);
      check("proxy rejects a private DNS answer before connecting", deniedPrivate.status, 403);
      check("blocked private destination receives no HTTP request", targetRequests, 0);
      process.env.CLONER_ALLOW_PRIVATE_TARGETS = "1";
      const allowedLocal = await requestThroughProxy(pinnedProxy, httpTarget);
      check("explicit private-target opt-in still allows a fixture through the proxy", allowedLocal.status, 200);
      check("proxy preserves the requested host and path",
        JSON.parse(allowedLocal.body), {
          host: `capture.example:${egressTargetServer.address().port}`,
          path: "/through-proxy",
        });
      check("each authorized HTTP request resolves its target once", resolverCalls, 2);
      const allowedHttpOrigin = `http://capture.example:${egressTargetServer.address().port}`;
      const allowedConnectOrigin = `https://tunnel.example:${tunnelTargetServer.address().port}`;
      policyProxy = await egressProxyModule.startPinnedEgressProxy({
        resolveHost: (host, context = {}) => requestGuardModule.resolveHostDecision(host, {
          ...context,
          lookup: async () => {
            resolverCalls++;
            return [{ address: "127.0.0.1", family: 4 }];
          },
        }),
        allowTarget: (destination) =>
          destination.origin === allowedHttpOrigin || destination.origin === allowedConnectOrigin,
      });
      const policyAllowedHttp = await requestThroughProxy(
        policyProxy,
        `${allowedHttpOrigin}/policy-allowed`,
      );
      check("target policy permits the attested HTTP origin", policyAllowedHttp.status, 200);
      const requestsAfterPolicyAllowed = targetRequests;
      const resolverCallsAfterPolicyAllowed = resolverCalls;
      const policyBlockedHttp = await requestThroughProxy(
        policyProxy,
        `http://other.example:${egressTargetServer.address().port}/policy-blocked`,
      );
      check("target policy blocks another HTTP origin", policyBlockedHttp.status, 403);
      check("blocked HTTP origin is refused before DNS resolution", resolverCalls, resolverCallsAfterPolicyAllowed);
      check("blocked HTTP origin opens no upstream request", targetRequests, requestsAfterPolicyAllowed);
      const policyAllowedConnect = await connectThroughProxy(
        policyProxy,
        `tunnel.example:${tunnelTargetServer.address().port}`,
      );
      check("target policy permits the attested CONNECT origin",
        policyAllowedConnect, { status: 200, echoed: true });
      const connectionsAfterPolicyAllowed = tunnelConnections;
      const resolverCallsAfterPolicyConnect = resolverCalls;
      const policyBlockedConnect = await connectThroughProxy(
        policyProxy,
        `other.example:${tunnelTargetServer.address().port}`,
      );
      check("target policy blocks another CONNECT origin", policyBlockedConnect.status, 403);
      check("blocked CONNECT origin is refused before DNS resolution", resolverCalls, resolverCallsAfterPolicyConnect);
      check("blocked CONNECT origin opens no tunnel", tunnelConnections, connectionsAfterPolicyAllowed);
      const policyAllowedUpgrade = await upgradeThroughProxy(
        policyProxy,
        "capture.example",
        egressTargetServer.address().port,
      );
      check("target policy permits the attested WebSocket Upgrade origin", policyAllowedUpgrade, 101);
      const upgradesAfterPolicyAllowed = targetUpgrades;
      const resolverCallsAfterPolicyUpgrade = resolverCalls;
      const policyBlockedUpgrade = await upgradeThroughProxy(
        policyProxy,
        "other.example",
        egressTargetServer.address().port,
      );
      check("target policy blocks another WebSocket Upgrade origin", policyBlockedUpgrade, 403);
      check("blocked WebSocket Upgrade is refused before DNS resolution", resolverCalls, resolverCallsAfterPolicyUpgrade);
      check("blocked WebSocket Upgrade opens no upstream request", targetUpgrades, upgradesAfterPolicyAllowed);
      delete process.env.CLONER_ALLOW_PRIVATE_TARGETS;
      const scopedFixtureUrl = `http://127.0.0.1:${egressTargetServer.address().port}/scoped-fixture`;
      process.env.CLONER_PRIVATE_TARGET_URL_ALLOWLIST = scopedFixtureUrl;
      const exactEntry = await urlGuardModule.validatePublicUrl(scopedFixtureUrl);
      const siblingEntry = await urlGuardModule.validatePublicUrl(`${scopedFixtureUrl}/sibling`);
      check("exact private fixture URL passes the scoped entry guard", exactEntry.ok);
      check("different path on the same private fixture origin remains blocked", siblingEntry.ok, false);
      check("exact private fixture URL passes the navigation guard",
        requestGuardModule.assertSafeNavigationUrl(scopedFixtureUrl).ok);
      check("different path on a private fixture origin fails the navigation guard",
        requestGuardModule.assertSafeNavigationUrl(`${scopedFixtureUrl}/sibling`).ok, false);
      const scopedTarget = `${scopedFixtureUrl}?view=overview`;
      const namedFixture = `http://capture.example:${egressTargetServer.address().port}/fixture`;
      const scopedIpv6 = "http://[::1]:8080/scoped-fixture";
      process.env.CLONER_PRIVATE_TARGET_URL_ALLOWLIST = [scopedTarget, namedFixture, scopedIpv6].join("\n");
      check("the scoped fixture option ignores DNS names even when the configured URL matches",
        urlGuardModule.isPrivateTargetAllowlisted(namedFixture), false);
      const namedDecision = await requestGuardModule.resolveHostDecision("capture.example", {
        targetUrl: namedFixture,
        lookup: async () => [{ address: "203.0.113.8", family: 4 }, { address: "10.4.0.7", family: 4 }],
      });
      check("a named fixture entry cannot authorize a private DNS answer", namedDecision.blocked);
      const requestsBeforeNamedFixture = targetRequests;
      const namedFixtureResponse = await requestThroughProxy(pinnedProxy, namedFixture);
      check("the pinned proxy rejects an exact named fixture before connecting", namedFixtureResponse.status, 403);
      check("an exact named fixture exception opens no private upstream connection", targetRequests, requestsBeforeNamedFixture);
      check("entry guard returns the scoped IPv6 literal as a socket address",
        (await urlGuardModule.validatePublicUrl(scopedIpv6)).resolved, ["::1"]);
      check("request guard returns the scoped IPv6 literal without DNS",
        (await requestGuardModule.resolveHostDecision("[::1]", {
          targetUrl: scopedIpv6,
          lookup: async () => { throw new Error("private literal must not use DNS"); },
        })).addresses, [{ address: "::1", family: 6 }]);
      const resolverCallsBeforeLiteral = resolverCalls;
      const scopedAllowed = await requestThroughProxy(pinnedProxy, scopedTarget);
      check("exact private literal URL passes through the pinned HTTP proxy", scopedAllowed.status, 200);
      check("a scoped private literal does not resolve through DNS", resolverCalls, resolverCallsBeforeLiteral);
      const targetRequestsAfterScopedAllowed = targetRequests;
      const scopedSibling = await requestThroughProxy(pinnedProxy, scopedTarget.replace("/scoped-fixture?", "/sibling?"));
      check("private sibling path is rejected before the upstream receives it", scopedSibling.status, 403);
      const scopedOtherQuery = await requestThroughProxy(pinnedProxy, `${scopedFixtureUrl}?view=other`);
      check("the same private fixture path with a different query is rejected", scopedOtherQuery.status, 403);
      check("unmatched private URLs open no upstream connection", targetRequests, targetRequestsAfterScopedAllowed);
      const scopedTunnel = await connectThroughProxy(
        pinnedProxy,
        `127.0.0.1:${egressTargetServer.address().port}`,
      );
      check("path-scoped fixture exception cannot authorize an HTTPS CONNECT tunnel",
        scopedTunnel.status, 403);
      process.env.CLONER_PRIVATE_TARGET_URL_ALLOWLIST = "";
      process.env.CLONER_ALLOW_PRIVATE_TARGETS = "1";
      const tunnel = await connectThroughProxy(
        pinnedProxy,
        `tunnel.example:${tunnelTargetServer.address().port}`,
      );
      check("HTTPS CONNECT tunnel relays bytes to its pinned target",
        tunnel, { status: 200, echoed: true });
      const targetRequestsBeforeDelayedClose = targetRequests;
      const tunnelConnectionsBeforeDelayedClose = tunnelConnections;
      let delayedLookupCount = 0;
      let resolveDelayedHost;
      let markDelayedLookupsStarted;
      const delayedLookupsStarted = new Promise((resolve) => { markDelayedLookupsStarted = resolve; });
      const delayedResolution = new Promise((resolve) => { resolveDelayedHost = resolve; });
      const delayedProxy = await egressProxyModule.startPinnedEgressProxy({
        resolveHost: async () => {
          delayedLookupCount++;
          if (delayedLookupCount === 2) markDelayedLookupsStarted();
          await delayedResolution;
          return { blocked: false, addresses: [{ address: "127.0.0.1", family: 4 }] };
        },
      });
      try {
        const delayedTarget = `http://capture.example:${egressTargetServer.address().port}/late-after-close`;
        const delayedRequest = requestThroughProxy(delayedProxy, delayedTarget).catch(() => null);
        const delayedAuthority = `connect.example:${tunnelTargetServer.address().port}`;
        const delayedConnect = new Promise((resolve) => {
          const proxyUrl = new URL(delayedProxy.url);
          const request = http.request({
            host: proxyUrl.hostname,
            port: Number(proxyUrl.port),
            method: "CONNECT",
            path: delayedAuthority,
            headers: { host: delayedAuthority },
          });
          request.on("connect", (_response, socket) => {
            socket.destroy();
            resolve();
          });
          request.on("error", () => resolve());
          request.on("close", () => resolve());
          request.end();
        });
        await delayedLookupsStarted;
        await delayedProxy.close();
        resolveDelayedHost();
        await Promise.all([delayedRequest, delayedConnect]);
        await new Promise((resolve) => setTimeout(resolve, 100));
        check("closing proxy during DNS prevents a late HTTP upstream request",
          targetRequests, targetRequestsBeforeDelayedClose);
        check("closing proxy during DNS prevents a late CONNECT tunnel",
          tunnelConnections, tunnelConnectionsBeforeDelayedClose);
      } finally {
        resolveDelayedHost();
        await delayedProxy.close().catch(() => {});
      }
    } finally {
      delete process.env.CLONER_ALLOW_PRIVATE_TARGETS;
      await policyProxy?.close().catch(() => {});
      await pinnedProxy?.close().catch(() => {});
      for (const socket of egressUpgradeSockets) socket.destroy();
      if (egressTargetServer) await new Promise((resolve) => egressTargetServer.close(resolve));
      if (tunnelTargetServer) await new Promise((resolve) => tunnelTargetServer.close(resolve));
    }
  }

  const blockedPage = fakePage();
  const detachBlocked = await guardPageWebSockets(blockedPage, { logBlocked: false });
  let privateSocketClosed = false;
  let privateSocketConnected = false;
  await blockedPage.dispatch({
    url: () => "ws://127.0.0.1:9/private",
    close: () => { privateSocketClosed = true; },
    connectToServer: () => { privateSocketConnected = true; },
  });
  check("private WebSocket is blocked before connection", privateSocketClosed && !privateSocketConnected);
  await detachBlocked();

  const publicPage = fakePage();
  const detachPublic = await guardPageWebSockets(publicPage, { logBlocked: false });
  let publicSocketConnected = false;
  let publicSocketClosed = false;
  await publicPage.dispatch({
    url: () => "wss://8.8.8.8/public",
    close: () => { publicSocketClosed = true; },
    connectToServer: () => { publicSocketConnected = true; },
  });
  check("public WebSocket target passes through the pre-connect guard", publicSocketConnected && !publicSocketClosed);
  await detachPublic();

  process.env.CLONER_ALLOW_PRIVATE_TARGETS = "1";
  const optedInPage = fakePage();
  const detachOptedIn = await guardPageWebSockets(optedInPage, { logBlocked: false });
  let optedInConnected = false;
  await optedInPage.dispatch({
    url: () => "ws://127.0.0.1:9/fixture",
    close: () => {},
    connectToServer: () => { optedInConnected = true; },
  });
  check("explicit private-target opt-in remains available for fixtures", optedInConnected);
  await detachOptedIn();
  delete process.env.CLONER_ALLOW_PRIVATE_TARGETS;

  browser = await launchBrowser();
  let invalidCookieCreatedProxy = false;
  let invalidCookieContextRejected = false;
  try {
    await newContext(browser, {
      cookies: [{ name: "fixture", value: "synthetic", domain: "fixture.invalid" }],
      egressProxyFactory: async () => {
        invalidCookieCreatedProxy = true;
        return null;
      },
    });
  } catch (error) {
    invalidCookieContextRejected = /cookie 0 has an invalid path/.test(error.message);
  }
  check("browser context rejects an incomplete cookie scope before creating an egress proxy",
    invalidCookieContextRejected && !invalidCookieCreatedProxy);
  let missingProxyRejected = false;
  try {
    await newContext(browser, { egressProxyFactory: async () => null });
  } catch (error) {
    missingProxyRejected = /loopback pinned egress proxy/.test(error.message);
  }
  check("guarded context fails closed when its pinned proxy is unavailable", missingProxyRejected);
  let malformedProxyClosed = false;
  let malformedProxyRejected = false;
  try {
    await newContext(browser, {
      egressProxyFactory: async () => ({
        url: "http://127.0.0.1.evil:4321",
        username: "test-user",
        password: "test-secret",
        close: async () => { malformedProxyClosed = true; },
      }),
    });
  } catch (error) {
    malformedProxyRejected = /loopback pinned egress proxy/.test(error.message);
  }
  check("guarded context rejects a lookalike non-loopback proxy host", malformedProxyRejected);
  check("guarded context closes a malformed proxy before rejecting it", malformedProxyClosed);
  let rebindingRequests = 0;
  let rebindingHost = null;
  let rebindingWebSocketUpgrades = 0;
  const rebindingServer = http.createServer((req, res) => {
    rebindingRequests++;
    rebindingHost = req.headers.host;
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>pinned fixture</title>");
  });
  const rebindingWebSocketServer = new WebSocketServer({ noServer: true });
  rebindingWebSocketServer.on("connection", (socket) => socket.send("pinned-websocket-fixture"));
  rebindingServer.on("upgrade", (request, socket, head) => {
    rebindingWebSocketUpgrades++;
    rebindingWebSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
      rebindingWebSocketServer.emit("connection", webSocket, request);
    });
  });
  await new Promise((resolve) => rebindingServer.listen(0, "127.0.0.1", resolve));
  const rebindingUrl = `http://rebind.example:${rebindingServer.address().port}/`;
  const publicLookup = async () => [{ address: "203.0.113.8", family: 4 }];
  const privateLookup = async () => [{ address: "127.0.0.1", family: 4 }];
  let rebindingProxy = null;
  let blockedRebindingContext = null;
  try {
    blockedRebindingContext = await newContext(browser, {
      requestGuardLookup: publicLookup,
      egressProxyFactory: async () => {
        rebindingProxy = await egressProxyModule.startPinnedEgressProxy({
          resolveHost: (host) => requestGuardModule.resolveHostDecision(host, { lookup: privateLookup }),
        });
        return rebindingProxy;
      },
    });
    const blockedRebindingPage = await blockedRebindingContext.newPage();
    const blockedRebindingResponse = await blockedRebindingPage.goto(rebindingUrl, {
      waitUntil: "domcontentloaded",
      timeout: 8000,
    }).catch(() => null);
    check("proxy rejects a destination that turned private after the early request check",
      blockedRebindingResponse?.status(), 403);
    check("DNS-rebinding fixture receives no request without explicit opt-in", rebindingRequests, 0);
    const blockedRebindingWebSocketPage = await blockedRebindingContext.newPage();
    await guardPageWebSockets(blockedRebindingWebSocketPage, { logBlocked: false, lookup: publicLookup });
    const blockedRebindingWebSocket = await blockedRebindingWebSocketPage.evaluate((port) => new Promise((resolve) => {
      const socket = new WebSocket(`ws://rebind.example:${port}/socket`);
      const timeout = setTimeout(() => resolve("timeout"), 5000);
      socket.addEventListener("open", () => { clearTimeout(timeout); resolve("open"); });
      socket.addEventListener("error", () => { clearTimeout(timeout); resolve("blocked"); });
    }), rebindingServer.address().port);
    check("pinned proxy blocks a WebSocket destination that resolves privately",
      blockedRebindingWebSocket, "blocked");
    check("blocked WebSocket never reaches the private fixture",
      rebindingWebSocketUpgrades, 0);
    await blockedRebindingContext.close();
    await rebindingProxy.close();
    check("guarded context closes its pinned proxy listener", rebindingProxy.server.listening, false);

    process.env.CLONER_ALLOW_PRIVATE_TARGETS = "1";
    let optedInRebindingProxy = null;
    const optedInRebindingContext = await newContext(browser, {
      requestGuardLookup: publicLookup,
      egressProxyFactory: async () => {
        optedInRebindingProxy = await egressProxyModule.startPinnedEgressProxy({
          resolveHost: (host) => requestGuardModule.resolveHostDecision(host, { lookup: privateLookup }),
        });
        return optedInRebindingProxy;
      },
    });
    try {
      const optedInRebindingPage = await optedInRebindingContext.newPage();
      const optedInRebindingResponse = await optedInRebindingPage.goto(rebindingUrl, {
        waitUntil: "domcontentloaded",
        timeout: 8000,
      });
      check("explicit private-target opt-in remains functional through a guarded browser context",
        optedInRebindingResponse?.status(), 200);
      check("opted-in proxy connects to the resolved loopback fixture and preserves Host",
        rebindingRequests === 1 && rebindingHost === `rebind.example:${rebindingServer.address().port}`);
      const optedInWebSocketPage = await optedInRebindingContext.newPage();
      await guardPageWebSockets(optedInWebSocketPage, { logBlocked: false, lookup: publicLookup });
      const optedInWebSocket = await optedInWebSocketPage.evaluate((port) => new Promise((resolve) => {
        const socket = new WebSocket(`ws://rebind.example:${port}/socket`);
        const timeout = setTimeout(() => resolve("timeout"), 5000);
        socket.addEventListener("message", (event) => {
          clearTimeout(timeout);
          resolve(event.data);
          socket.close();
        });
        socket.addEventListener("error", () => { clearTimeout(timeout); resolve("error"); });
      }), rebindingServer.address().port);
      check("opted-in browser WebSocket traverses the pinned proxy",
        optedInWebSocket, "pinned-websocket-fixture");
      check("only the opted-in WebSocket reaches the local fixture",
        rebindingWebSocketUpgrades, 1);
    } finally {
      await optedInRebindingContext.close();
      await optedInRebindingProxy?.close();
      delete process.env.CLONER_ALLOW_PRIVATE_TARGETS;
    }
  } finally {
    await blockedRebindingContext?.close().catch(() => {});
    await rebindingProxy?.close().catch(() => {});
    await new Promise((resolve) => rebindingWebSocketServer.close(resolve));
    await new Promise((resolve) => rebindingServer.close(resolve));
  }

  const serverModule = await importProjectFile("src/platform/server.js");
  const task = tasks.createTask({ url: "https://fixture.invalid/", userId: "local" });
  platform = await serverModule.startPlatform({ port: 0 });
  const base = `http://127.0.0.1:${platform.port}`;
  const queueFacade = await importProjectFile("src/platform/exploration-runner.js");
  const queuedJobsBeforeBadCookies = queueFacade.listJobs().length;
  const invalidCookieInputs = [
    { unexpected: "shape" },
    [{ name: "fixture" }],
    [{ name: 17, value: "synthetic", domain: "fixture.invalid", path: "/" }],
    [{ name: "fixture", value: "synthetic" }],
  ];
  for (const [index, cookies] of invalidCookieInputs.entries()) {
    const invalidCookieBody = JSON.stringify({ url: "http://127.0.0.1:1/", cookies });
    const invalidTaskCookies = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: invalidCookieBody,
    });
    const invalidExploreCookies = await fetch(`${base}/api/jobs/explore`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: invalidCookieBody,
    });
    check(`task API rejects malformed cookie case ${index + 1} before queueing`,
      invalidTaskCookies.status === 400 && queueFacade.listJobs().length === queuedJobsBeforeBadCookies);
    check(`exploration API rejects malformed cookie case ${index + 1} before queueing`,
      invalidExploreCookies.status === 400 && queueFacade.listJobs().length === queuedJobsBeforeBadCookies);
  }
  let formSubmissions = 0;
  const externalNavigationReferers = [];
  // A direct artifact request must now terminate at the inert server response;
  // the isolated renderer receives a copied fixture in its own regression.
  assetServer = http.createServer((req, res) => {
    if (req.url === "/form-submit") {
      formSubmissions += 1;
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url.startsWith("/beacon?")) {
      res.writeHead(200, { "content-type": "image/gif" });
      res.end(Buffer.from("R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=", "base64"));
      return;
    }
    if (req.url.startsWith("/navigate?")) {
      externalNavigationReferers.push(req.headers.referer || null);
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => assetServer.listen(0, "127.0.0.1", resolve));
  const assetOrigin = `http://127.0.0.1:${assetServer.address().port}`;
  const assetRequests = new Set();
  assetServer.on("request", (req) => assetRequests.add(req.url));
  const previewDir = tasks.outDir(task.id);
  fs.mkdirSync(previewDir, { recursive: true });
  fs.writeFileSync(path.join(previewDir, "site.css"),
    '@font-face{font-family:ProbeFont;src:url("probe.woff2") format("woff2")}#font-probe{font-family:ProbeFont,monospace;color:rgb(1,2,3)}');
  fs.writeFileSync(path.join(previewDir, "pixel.png"),
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/xXcAAAAASUVORK5CYII=", "base64"));
  fs.writeFileSync(path.join(previewDir, "probe.woff2"), Buffer.from([0, 1, 0, 0, 0, 0, 0, 0]));
  fs.writeFileSync(path.join(previewDir, "navigation-probe.html"),
    `<script>location.href=${JSON.stringify(`${assetOrigin}/navigate?data=PREVIEW_NAVIGATION_CANARY`)}</script>`);
  fs.writeFileSync(path.join(tasks.outDir(task.id), "index.html"), `<!doctype html><html><head>
    <link rel="stylesheet" href="site.css">
    <link rel="stylesheet" href="${assetOrigin}/external.css">
    <style>
      @font-face { font-family: ExternalProbe; src: url("${assetOrigin}/external.woff2"); }
      #external-font-probe { font-family: ExternalProbe, monospace; }
    </style>
  </head><body><img id="site-image" src="pixel.png"><span id="font-probe">site font</span>
    <span id="external-font-probe">external font probe</span>
    <p id="exfil-canary">PREVIEW_CANARY</p>
    <form id="blocked-form" action="${assetOrigin}/form-submit" method="post"><input name="probe" value="blocked"></form>
    <script src="${assetOrigin}/external.js"></script>
    <script>
    const violations = [];
    addEventListener("securitypolicyviolation", event => violations.push(event.violatedDirective));
    let readBlocked = false;
    let writeBlocked = false;
    try { window.__parentValue = parent.__platformSecret; } catch { readBlocked = true; }
    try { parent.__platformWrite = "changed"; } catch { writeBlocked = true; }
    (async () => {
      try { await fetch("${base}/healthz"); } catch {}
      try { document.querySelector("#blocked-form").requestSubmit(); } catch {}
      const controlPlaneBeacon = new Image();
      controlPlaneBeacon.src = "${base}/api/tasks?data=" + encodeURIComponent(document.querySelector("#exfil-canary").textContent);
      const beacon = new Image();
      beacon.src = "${assetOrigin}/beacon?data=" + encodeURIComponent(document.querySelector("#exfil-canary").textContent);
      await new Promise(resolve => setTimeout(resolve, 100));
      parent.postMessage({
        type: "phase0-isolation-probe",
        readBlocked,
        writeBlocked,
        ownOrigin: location.origin,
        violations,
        imageLoaded: document.querySelector("#site-image").naturalWidth > 0,
        stylesheetLoaded: [...document.styleSheets].some(sheet => sheet.href === "${base}/preview/${task.id}/site.css"),
      }, "*");
    })();
  </script></body></html>`);
  const preview = await fetch(`${base}/preview/${task.id}/index.html`);
  const previewHtml = await preview.text();
  check("raw platform preview refuses generated HTML", preview.status, 410);
  check("raw platform preview response contains no project markup",
    !previewHtml.includes("PREVIEW_CANARY") && !previewHtml.includes("site font") && !previewHtml.includes("<script"));
  check("raw platform preview identifies the isolated viewer",
    preview.headers.get("cache-control") === "no-store" && previewHtml.includes("direct clone artifact serving is disabled"));
  const rawPreviewAsset = await fetch(`${base}/preview/${task.id}/site.css`);
  check("raw platform preview also refuses clone assets", rawPreviewAsset.status, 410);
  const rawNavigationProbe = await fetch(`${base}/preview/${task.id}/navigation-probe.html`);
  check("raw platform preview refuses script-driven navigation fixtures", rawNavigationProbe.status, 410);

  const opaqueMutation = await fetch(`${base}/api/tasks`, {
    method: "POST",
    headers: { origin: "null", "content-type": "application/json" },
    body: JSON.stringify({ url: "https://example.invalid/" }),
  });
  check("opaque-origin API writes are rejected", opaqueMutation.status, 403);
  const crossOriginMutation = await fetch(`${base}/api/tasks`, {
    method: "POST",
    headers: { origin: "https://evil.invalid", "content-type": "application/json" },
    body: JSON.stringify({ url: "https://example.invalid/" }),
  });
  check("cross-origin API writes are rejected", crossOriginMutation.status, 403);
  const crossSchemeMutation = await fetch(`${base}/api/tasks`, {
    method: "POST",
    headers: { origin: base.replace(/^http:/, "https:"), "content-type": "application/json" },
    body: JSON.stringify({ url: "https://example.invalid/" }),
  });
  check("same-host API writes with a different origin scheme are rejected", crossSchemeMutation.status, 403);
  const malformedOriginMutation = await fetch(`${base}/api/tasks`, {
    method: "POST",
    headers: { origin: `${base}/untrusted-path`, "content-type": "application/json" },
    body: JSON.stringify({ url: "https://example.invalid/" }),
  });
  check("non-serialized Origin values are rejected", malformedOriginMutation.status, 403);

  const traversalDownload = await httpRequest(platform.port, "/api/export/..%2F..%2Fpackage.json/download");
  check("encoded traversal export ID cannot access a file", traversalDownload.status, 404);
  const traversalArtifact = await httpRequest(platform.port, "/api/jobs/..%2F..%2Fpackage.json/artifacts/manifest.json");
  check("encoded traversal artifact ID cannot access a file", traversalArtifact.status, 404);
  const traversalPreview = await httpRequest(platform.port, "/preview/..%2F..%2Fpackage.json/index.html");
  check("encoded traversal preview ID cannot access a file", traversalPreview.status, 404);
  const traversalApprove = await httpRequest(platform.port, "/api/jobs/..%2F..%2Fpackage.json/blueprint/approve", {
    method: "POST",
    headers: { origin: base, "content-type": "application/json" },
    body: JSON.stringify({ scope: { include: ["hero"] } }),
  });
  check("encoded traversal blueprint mutation is rejected", traversalApprove.status, 404);
  const traversalExport = await httpRequest(platform.port, "/api/export/..%2F..%2Fpackage.json", {
    method: "POST",
    headers: { origin: base, "content-type": "application/json" },
    body: "{}",
  });
  check("encoded traversal export mutation is rejected", traversalExport.status, 404);
  check("opaque-origin WebSocket upgrade is rejected", await websocketStatus(`${base.replace(/^http/, "ws")}/ws`, "null"), 403);
  check("cross-origin WebSocket upgrade is rejected", await websocketStatus(`${base.replace(/^http/, "ws")}/ws`, "https://evil.invalid"), 403);
  check("same-host WebSocket upgrade with a different origin scheme is rejected",
    await websocketStatus(`${base.replace(/^http/, "ws")}/ws`, base.replace(/^http:/, "https:")), 403);

  const exportStart = serverModule.makeV2Exporter({
    getJob: () => null,
    resolvePath: () => ({ path: path.join(TEMP_ROOT, "artifacts", "job-safe") }),
    exportJob: async () => ({ zipPath: path.join(TEMP_ROOT, "artifacts", "job-safe", "export.zip"), size: 1 }),
    finalize: async () => { throw new Error("injected finalization failure"); },
  });
  let finalizerFailurePropagated = false;
  try { await exportStart({ id: "job-safe" }); } catch (error) { finalizerFailurePropagated = /injected finalization failure/.test(error.message); }
  check("HTTP export finalization failures propagate to the caller", finalizerFailurePropagated);

  const exporter = await importProjectFile("src/platform/exporter.js");
  const v2Id = "job-finalize-integration";
  const v2Dir = path.join(TEMP_ROOT, "artifacts", v2Id);
  const v2ProjectDir = `${v2Dir}-project`;
  fs.mkdirSync(path.join(v2Dir, "auth"), { recursive: true });
  fs.mkdirSync(path.join(v2Dir, "private"), { recursive: true });
  fs.mkdirSync(v2ProjectDir, { recursive: true });
  fs.writeFileSync(path.join(v2Dir, "manifest.json"), JSON.stringify({ jobId: v2Id, pages: [] }));
  fs.writeFileSync(path.join(v2Dir, "auth", "session.json"), "{}");
  fs.writeFileSync(path.join(v2Dir, "private", "cookies.json"), "[]");
  fs.writeFileSync(path.join(v2Dir, "session-state.json"), "{}");
  fs.writeFileSync(path.join(v2ProjectDir, "index.html"), "<!doctype html><title>Isolated export</title>");
  const completedExport = await exporter.exportAndFinalizeV2Task(v2Id);
  const finalizedManifest = JSON.parse(fs.readFileSync(path.join(v2Dir, "manifest.json"), "utf8"));
  check("queue export path produces a non-empty archive", completedExport.size > 0 && fs.existsSync(completedExport.zipPath));
  check("queue export path shreds auth, private, and sensitive files",
    !fs.existsSync(path.join(v2Dir, "auth")) &&
    !fs.existsSync(path.join(v2Dir, "private")) &&
    !fs.existsSync(path.join(v2Dir, "session-state.json")));
  check("queue export path records digest and credential-shred evidence",
    /^[a-f0-9]{64}$/.test(finalizedManifest.lifecycle?.exportSha256 || "") &&
    !!finalizedManifest.lifecycle?.credentialsShreddedAt);
  check("queue export path preserves the reconstruction source",
    fs.existsSync(path.join(v2ProjectDir, "index.html")));

  check("raw preview refusal does not request external clone assets", assetRequests.size, 0);
  check("raw preview refusal does not submit fixture forms", formSubmissions, 0);
  check("raw preview refusal does not navigate externally", externalNavigationReferers.length, 0);

  const legacyOutputs = path.join(TEMP_ROOT, "legacy-output");
  fs.mkdirSync(path.join(legacyOutputs, "run"), { recursive: true });
  fs.mkdirSync(path.join(legacyOutputs, "run-secret"), { recursive: true });
  fs.writeFileSync(path.join(legacyOutputs, "run", "style.css"), "#legacy-copy{color:rgb(4,5,6)}");
  fs.writeFileSync(path.join(legacyOutputs, "run", "pixel.png"),
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/xXcAAAAASUVORK5CYII=", "base64"));
  fs.writeFileSync(path.join(legacyOutputs, "run", "index.html"), `<!doctype html><html><head>
    <link rel="stylesheet" href="style.css">
  </head><body><img id="legacy-image" src="pixel.png"><span id="legacy-copy">legacy preview</span>
    <button id="legacy-button" style="position:absolute;left:40px;top:40px" onclick="document.querySelector('#legacy-copy').textContent='changed in renderer'">change clone</button>
    <script>
    const violations = [];
    addEventListener("securitypolicyviolation", event => violations.push(event.violatedDirective));
    const beacon = new Image();
    beacon.src = "${assetOrigin}/beacon?data=LEGACY_PREVIEW_CANARY";
    setTimeout(()=>{location.href=${JSON.stringify(`${assetOrigin}/navigate?data=LEGACY_PREVIEW_NAVIGATION`) }},1500);
    setTimeout(() => parent.postMessage({
      type: "legacy-preview-isolation-probe",
      imageLoaded: document.querySelector("#legacy-image").naturalWidth > 0,
      stylesheetLoaded: [...document.styleSheets].some(sheet => sheet.href?.endsWith("/style.css")),
      violations,
    }, "*"), 150);
    </script></body></html>`);
  fs.writeFileSync(path.join(legacyOutputs, "run", "clone.json"), JSON.stringify({
    generatedAt: new Date().toISOString(),
    source: "https://fixture.invalid/legacy-run",
    pages: [],
  }));
  fs.writeFileSync(path.join(legacyOutputs, "run-secret", "probe.txt"), "SYNTHETIC-SIBLING-CANARY");
  const { startServer } = await importProjectFile("src/server.js");
  const rendererSocket = process.platform === "win32"
    ? `\\\\.\\pipe\\cloner-phase0-${process.pid}-${Date.now()}`
    : path.join(TEMP_ROOT, "legacy-renderer.sock");
  const rendererContent = path.join(TEMP_ROOT, "legacy-preview-content");
  const { startIsolatedPreviewRenderer } = await importProjectFile("src/platform/isolated-preview-renderer.js");
  previewRenderer = await startIsolatedPreviewRenderer({
    socketPath: rendererSocket,
    contentRoot: rendererContent,
    browserFactory: async () => browser,
  });
  legacyDashboard = await startServer({
    port: 0,
    outputsRoot: legacyOutputs,
    previewRendererSocketPath: rendererSocket,
    previewContentRoot: rendererContent,
  });
  const legacyPort = legacyDashboard.port;
  check("legacy dashboard binds to loopback by default", legacyDashboard.server.address().address, "127.0.0.1");
  const dashboardHtml = await httpRequest(legacyPort, "/");
  check(
    "open-preview link prevents the new tab from controlling its opener",
    dashboardHtml.status === 200 &&
      /<a\b(?=[^>]*\bid="openTab")(?=[^>]*\btarget="_blank")(?=[^>]*\brel="noopener noreferrer")[^>]*>/i.test(dashboardHtml.body)
  );
  const legacyViewerLink = await httpRequest(legacyPort, "/preview/run");
  check("legacy preview link opens the screenshot viewer", legacyViewerLink.status, 302);
  const legacyPreview = await httpRequest(legacyPort, "/preview/run/index.html");
  check("legacy raw preview refuses generated HTML", legacyPreview.status, 410);
  check("legacy raw preview returns only the inert refusal page",
    !legacyPreview.body.includes("legacy preview") && legacyPreview.body.includes("Direct execution of generated pages is disabled"));
  check("legacy preview disables MIME sniffing", legacyPreview.headers["x-content-type-options"], "nosniff");
  const legacyTraversal = await httpRequest(legacyPort, "/preview/run/%2e%2e/run-secret/probe.txt");
  check("legacy preview cannot read a sibling run through encoded traversal", legacyTraversal.status !== 200 && !legacyTraversal.body.includes("SYNTHETIC-SIBLING-CANARY"));
  const legacySessionResponse = await fetch(`http://127.0.0.1:${legacyPort}/api/runs/run/preview-session`, {
    method: "POST",
    headers: { origin: `http://127.0.0.1:${legacyPort}` },
  });
  const legacySession = await legacySessionResponse.json();
  check("legacy run creates a session in the isolated renderer",
    legacySessionResponse.status === 201 && /^[a-f0-9]{32}$/.test(legacySession.sessionId));
  const legacyFrameResponse = await fetch(`http://127.0.0.1:${legacyPort}/api/preview-sessions/${legacySession.sessionId}/frame`);
  const legacyFrame = Buffer.from(await legacyFrameResponse.arrayBuffer());
  check("legacy viewer relays an actual JPEG screenshot",
    legacyFrameResponse.status === 200 && legacyFrameResponse.headers.get("content-type") === "image/jpeg" && legacyFrame.length > 1000);
  const rapidLegacyFrameResponse = await fetch(`http://127.0.0.1:${legacyPort}/api/preview-sessions/${legacySession.sessionId}/frame`);
  await rapidLegacyFrameResponse.arrayBuffer();
  check("legacy API preserves sequential frame-rate backpressure", rapidLegacyFrameResponse.status, 429);
  await new Promise((resolve) => setTimeout(resolve, 260));
  const concurrentLegacyFrames = await Promise.all(Array.from({ length: 4 }, async () => {
    const response = await fetch(`http://127.0.0.1:${legacyPort}/api/preview-sessions/${legacySession.sessionId}/frame`);
    await response.arrayBuffer();
    return response.status;
  }));
  check("legacy API preserves concurrent frame backpressure",
    concurrentLegacyFrames.filter((status) => status === 200).length === 1 &&
    concurrentLegacyFrames.filter((status) => status === 429).length === 3);
  await new Promise((resolve) => setTimeout(resolve, 260));
  const legacyPickResponse = await fetch(`http://127.0.0.1:${legacyPort}/api/preview-sessions/${legacySession.sessionId}/pick`, {
    method: "POST",
    headers: { origin: `http://127.0.0.1:${legacyPort}`, "content-type": "application/json" },
    body: JSON.stringify({ x: 50, y: 50 }),
  });
  const legacyPick = await legacyPickResponse.json();
  check("legacy element picker selects a real renderer DOM element",
    legacyPickResponse.status === 200 && legacyPick.picked?.info?.tag === "button");
  const legacyInput = await fetch(`http://127.0.0.1:${legacyPort}/api/preview-sessions/${legacySession.sessionId}/input`, {
    method: "POST",
    headers: { origin: `http://127.0.0.1:${legacyPort}`, "content-type": "application/json" },
    body: JSON.stringify({ type: "click", x: 50, y: 50 }),
  });
  await new Promise((resolve) => setTimeout(resolve, 260));
  const changedLegacyFrameResponse = await fetch(`http://127.0.0.1:${legacyPort}/api/preview-sessions/${legacySession.sessionId}/frame`);
  const changedLegacyFrame = Buffer.from(await changedLegacyFrameResponse.arrayBuffer());
  check("legacy preview input drives clone interactions",
    legacyInput.status === 200 && !legacyFrame.equals(changedLegacyFrame));

  const capacityBurst = await Promise.all(Array.from({ length: 6 }, async () => {
    const response = await fetch(`http://127.0.0.1:${legacyPort}/api/runs/run/preview-session`, {
      method: "POST",
      headers: { origin: `http://127.0.0.1:${legacyPort}` },
    });
    const value = await response.json();
    return { status: response.status, sessionId: value.sessionId || null };
  }));
  const admittedLegacySessions = capacityBurst.filter((result) => result.status === 201);
  check("legacy API reserves slots before copying projects",
    admittedLegacySessions.length === 3 && capacityBurst.filter((result) => result.status === 429).length === 3);
  for (const session of admittedLegacySessions) {
    const deleted = await fetch(`http://127.0.0.1:${legacyPort}/api/preview-sessions/${session.sessionId}`, { method: "DELETE" });
    if (deleted.status !== 200) throw new Error(`failed to clean legacy capacity-test session (${deleted.status})`);
  }
  await new Promise((resolve) => setTimeout(resolve, 1800));
  const { requestPreviewRendererJson } = await importProjectFile("src/platform/preview-renderer-client.js");
  const legacyRendererInfo = await requestPreviewRendererJson(`/sessions/${legacySession.sessionId}/info`, { socketPath: rendererSocket });
  check("legacy preview blocks scripted external navigation", legacyRendererInfo.title, "Navigation blocked");
  check("legacy preview sends no requests to its external fixture",
    ![...assetRequests].some((request) => request.includes("LEGACY_PREVIEW")));
  const legacyDelete = await fetch(`http://127.0.0.1:${legacyPort}/api/preview-sessions/${legacySession.sessionId}`, { method: "DELETE" });
  check("legacy preview session deletes renderer and copied content",
    legacyDelete.status === 200 && !fs.existsSync(path.join(rendererContent, legacySession.sessionId)));

  const legacyUi = await browser.newPage();
  await legacyUi.goto(`http://127.0.0.1:${legacyPort}/?run=run`, { waitUntil: "domcontentloaded" });
  await legacyUi.waitForFunction(() => document.querySelector("#previewStatus")?.textContent.includes("interactive"), null, { timeout: 8000 });
  check("legacy dashboard renders a screenshot canvas instead of a clone iframe",
    await legacyUi.locator("#clonePreview").count() === 1 && await legacyUi.locator("#clonePreview iframe").count() === 0);
  await legacyUi.click("#armBtn");
  const previewBounds = await legacyUi.locator("#clonePreview").boundingBox();
  const previewScale = previewBounds.width / 1440;
  await legacyUi.locator("#clonePreview").click({
    position: { x: Math.round(50 * previewScale), y: Math.round(50 * previewScale) },
  });
  await legacyUi.waitForFunction(() => document.querySelector("#picked")?.textContent.includes("legacy-button"), null, { timeout: 8000 });
  check("legacy dashboard element picker stays functional through bounded IPC", true);
  await legacyUi.close();
  const legacyEditCsrf = await httpRequest(legacyPort, "/api/edit", {
    method: "POST",
    headers: { origin: "null", "content-type": "application/json" },
    body: JSON.stringify({ run: "run", instruction: "probe" }),
  });
  check("legacy edit endpoint rejects opaque preview origins", legacyEditCsrf.status, 403);
  const legacyAskCsrf = await httpRequest(legacyPort, "/api/ask", {
    method: "POST",
    headers: { origin: "https://attacker.invalid", "content-type": "application/json" },
    body: JSON.stringify({ run: "run", question: "probe" }),
  });
  check("legacy ask endpoint rejects foreign origins", legacyAskCsrf.status, 403);
  const legacySameOrigin = `http://127.0.0.1:${legacyPort}`;
  const legacyEditTraversal = await httpRequest(legacyPort, "/api/edit", {
    method: "POST",
    headers: { origin: legacySameOrigin, "content-type": "application/json" },
    body: JSON.stringify({ run: "run", file: "../run-secret/probe.txt", instruction: "probe" }),
  });
  check("legacy edit endpoint rejects traversal outside the selected run", legacyEditTraversal.status, 404);
  const legacyAskTraversal = await httpRequest(legacyPort, "/api/ask", {
    method: "POST",
    headers: { origin: legacySameOrigin, "content-type": "application/json" },
    body: JSON.stringify({ run: "../run-secret", question: "probe" }),
  });
  check("legacy ask endpoint rejects traversal outside the outputs root", legacyAskTraversal.status, 404);
  const legacyWs = `ws://127.0.0.1:${legacyPort}/ws`;
  check("legacy dashboard accepts its own WebSocket origin", await websocketStatus(legacyWs, legacySameOrigin), 101);
  check("legacy dashboard rejects a foreign WebSocket origin", await websocketStatus(legacyWs, "https://attacker.invalid"), 403);

  let wsConnections = 0;
  fixtureServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><body>loopback WebSocket fixture</body>");
  });
  fixtureWs = new WebSocketServer({ server: fixtureServer });
  fixtureWs.on("connection", (socket) => {
    wsConnections += 1;
    socket.send("fixture-ok");
  });
  await new Promise((resolve) => fixtureServer.listen(0, "127.0.0.1", resolve));
  const websocketProbe = path.join(TEMP_ROOT, "private-websocket-probe.html");
  fs.writeFileSync(websocketProbe, `<!doctype html><script>
    setTimeout(()=>{try{
      window.probeSocket=new WebSocket("ws://127.0.0.1:${fixtureServer.address().port}/blocked");
      window.probeSocket.addEventListener("message",event=>window.wsReceived=event.data);
    }catch{}},100);
  </script>`);
  const wsContext = await browser.newContext();
  const wsPage = await wsContext.newPage();
  const detachWsGuard = await guardPageWebSockets(wsPage, { logBlocked: false });
  await guardPageWebSockets(wsPage, { logBlocked: false });
  await wsPage.goto(pathToFileURL(websocketProbe).href);
  await wsPage.waitForTimeout(800);
  check("browser WebSocket guard blocks a delayed private connection", wsConnections, 0);
  process.env.CLONER_ALLOW_PRIVATE_TARGETS = "1";
  await wsPage.goto(pathToFileURL(websocketProbe).href);
  const optedInMessage = await wsPage.waitForFunction(() => window.wsReceived || null, null, { timeout: 5000 })
    .then((handle) => handle.jsonValue())
    .catch(() => null);
  check("browser WebSocket guard preserves the explicit fixture opt-in", optedInMessage, "fixture-ok");
  check("explicitly allowed WebSocket reaches its test server", wsConnections, 1);
  delete process.env.CLONER_ALLOW_PRIVATE_TARGETS;
  await detachWsGuard();
  await wsContext.close();

  console.log(`\n== phase0 hardening regression: ${checks - failures}/${checks} passed ==`);
} catch (error) {
  failures += 1;
  console.error(`FAIL  harness error — ${String(error.stack || error).slice(0, 1200)}`);
} finally {
  if (fixtureWs) await new Promise((resolve) => fixtureWs.close(() => resolve()));
  if (fixtureServer?.listening) await new Promise((resolve) => fixtureServer.close(() => resolve()));
  if (assetServer?.listening) await new Promise((resolve) => assetServer.close(() => resolve()));
  await previewRenderer?.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  if (platform) {
    await new Promise((resolve) => platform.wss.close(() => resolve()));
    await new Promise((resolve) => platform.server.close(() => resolve()));
  }
  if (legacyDashboard) await new Promise((resolve) => legacyDashboard.server.close(resolve));
  if (closePool) await closePool().catch(() => {});
  process.chdir(PROJECT);
  fs.rmSync(TEMP_ROOT, { recursive: true, force: true });
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

process.exitCode = failures ? 1 : 0;
