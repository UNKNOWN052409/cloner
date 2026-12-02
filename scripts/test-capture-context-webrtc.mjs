#!/usr/bin/env node
import assert from "node:assert/strict";
import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { launchBrowser, newContext } from "../src/browser.js";

const previousPrivateTargets = process.env.CLONER_ALLOW_PRIVATE_TARGETS;
process.env.CLONER_ALLOW_PRIVATE_TARGETS = "1";

let browser = null;
let context = null;
let pageServer = null;
let stunServer = null;
let turnServer = null;
const turnSockets = new Set();
let stunPackets = 0;
let turnConnections = 0;
let turnBytes = 0;

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server?.listening) return resolve();
    server.close(resolve);
  });
}

async function main() {
  stunServer = dgram.createSocket("udp4");
  stunServer.on("message", () => { stunPackets++; });
  await new Promise((resolve, reject) => {
    stunServer.once("error", reject);
    stunServer.bind(0, "127.0.0.1", resolve);
  });

  turnServer = net.createServer((socket) => {
    turnConnections++;
    turnSockets.add(socket);
    socket.once("close", () => turnSockets.delete(socket));
    socket.on("data", (chunk) => { turnBytes += chunk.length; });
  });
  await listen(turnServer);

  pageServer = http.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(`<!doctype html><title>Capture WebRTC probe</title><script>
      document.title = typeof (globalThis.RTCPeerConnection || globalThis.webkitRTCPeerConnection) === "function"
        ? "WebRTC exposed"
        : "WebRTC disabled";
      try {
        const Peer = globalThis.RTCPeerConnection || globalThis.webkitRTCPeerConnection;
        if (typeof Peer === "function") {
          const peer = new Peer({ iceServers: [
            { urls: ${JSON.stringify(`stun:127.0.0.1:${stunServer.address().port}`)} },
            { urls: ${JSON.stringify(`turn:127.0.0.1:${turnServer.address().port}?transport=tcp`)}, username: "probe", credential: "probe" }
          ] });
          peer.createDataChannel("capture-egress-probe");
          peer.createOffer().then((offer) => peer.setLocalDescription(offer)).catch(() => {});
          setTimeout(() => peer.close(), 2500);
        }
      } catch {}
    </script>`);
  });
  await listen(pageServer);

  browser = await launchBrowser({ headless: true });
  context = await newContext(browser, { viewport: { width: 640, height: 480 } });
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${pageServer.address().port}/`, {
    waitUntil: "domcontentloaded",
    timeout: 10000,
  });
  await page.waitForTimeout(3000);

  const title = await page.title();
  const evidence = { title, stunPackets, turnConnections, turnBytes };
  console.log("Capture-context WebRTC probe:", JSON.stringify(evidence));
  assert.equal(title, "WebRTC disabled", "guarded capture page can construct RTCPeerConnection");
  assert.equal(stunPackets, 0, "source page sent STUN UDP traffic outside the pinned HTTP proxy");
  assert.equal(turnConnections, 0, "source page opened a TURN TCP connection outside the pinned HTTP proxy");
  assert.equal(turnBytes, 0, "source page sent TURN TCP payload outside the pinned HTTP proxy");
  console.log("PASS  guarded capture contexts expose no WebRTC egress path");
}

try {
  await main();
} finally {
  await browser?.close().catch(() => {});
  for (const socket of turnSockets) socket.destroy();
  await Promise.all([closeServer(pageServer), closeServer(turnServer)]);
  try {
    if (stunServer?.address()) await new Promise((resolve) => stunServer.close(resolve));
  } catch {}
  if (previousPrivateTargets === undefined) delete process.env.CLONER_ALLOW_PRIVATE_TARGETS;
  else process.env.CLONER_ALLOW_PRIVATE_TARGETS = previousPrivateTargets;
}
