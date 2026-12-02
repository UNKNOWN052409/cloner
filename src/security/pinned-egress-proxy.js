import { createServer as createHttpServer, request as httpRequest } from "node:http";
import net from "node:net";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { resolveHostDecision } from "./request-guard.js";

const UPSTREAM_TIMEOUT_MS = 15_000;

function unbracket(host) {
  return String(host || "").replace(/^\[|\]$/g, "");
}

function socketOptions(address, port) {
  const family = net.isIP(address.address);
  if (!family) throw new Error("resolved address is invalid");
  return { host: address.address, family, port };
}

function status(socket, code, phrase) {
  socket.end(
    `HTTP/1.1 ${code} ${phrase}\r\n` +
    "Connection: close\r\n" +
    "Content-Length: 0\r\n\r\n"
  );
}

function removeProxyHeaders(headers) {
  const cleaned = { ...headers };
  delete cleaned["proxy-authorization"];
  delete cleaned["proxy-connection"];
  return cleaned;
}

function parseHttpTarget(rawUrl, hostHeader) {
  try {
    const sourceProtocol = /^ws:\/\//i.test(rawUrl) ? "ws:" : "http:";
    let url;
    if (sourceProtocol === "ws:") {
      url = new URL(rawUrl.replace(/^ws:/i, "http:"));
    } else if (/^http:\/\//i.test(rawUrl)) {
      url = new URL(rawUrl);
    } else if (rawUrl.startsWith("/") && hostHeader) {
      url = new URL(rawUrl, `http://${hostHeader}`);
    } else {
      return null;
    }
    if (
      url.protocol !== "http:" ||
      url.username ||
      url.password ||
      !url.hostname ||
      url.hash
    ) {
      return null;
    }
    return {
      url,
      hostname: unbracket(url.hostname),
      port: Number(url.port || 80),
      path: `${url.pathname || "/"}${url.search}`,
      targetUrl: `${sourceProtocol}//${url.host}${url.pathname || "/"}${url.search}`,
    };
  } catch {
    return null;
  }
}

function parseConnectTarget(authority) {
  try {
    const url = new URL(`http://${authority}`);
    if (
      url.username ||
      url.password ||
      !url.hostname ||
      !url.port ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    ) {
      return null;
    }
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { hostname: unbracket(url.hostname), port };
  } catch {
    return null;
  }
}

export async function startPinnedEgressProxy({
  resolveHost = resolveHostDecision,
  allowTarget = () => true,
} = {}) {
  if (typeof resolveHost !== "function") throw new TypeError("host resolver is required");
  if (typeof allowTarget !== "function") throw new TypeError("target policy must be a function");

  const username = randomBytes(16).toString("hex");
  const secret = randomBytes(32).toString("base64url");
  const expectedAuthorization = Buffer.from(`Basic ${Buffer.from(`${username}:${secret}`).toString("base64")}`);
  const sockets = new Set();
  let closePromise = null;
  let closing = false;

  const isAuthorized = (header) => {
    if (typeof header !== "string") return false;
    const supplied = Buffer.from(header);
    return supplied.length === expectedAuthorization.length && timingSafeEqual(supplied, expectedAuthorization);
  };

  const resolveTarget = async (hostname, targetUrl = null) => {
    if (closing) return null;
    try {
      const decision = await resolveHost(hostname, { targetUrl });
      if (closing) return null;
      if (decision?.blocked || !Array.isArray(decision?.addresses) || decision.addresses.length === 0) return null;
      const address = decision.addresses.find((record) => record && net.isIP(record.address));
      return address || null;
    } catch {
      return null;
    }
  };

  const targetAllowed = (rawTarget) => {
    try {
      const url = new URL(String(rawTarget || ""));
      if (url.protocol === "ws:") url.protocol = "http:";
      else if (url.protocol === "wss:") url.protocol = "https:";
      return allowTarget(url) === true;
    } catch {
      return false;
    }
  };

  const server = createHttpServer((req, res) => {
    void (async () => {
      if (!isAuthorized(req.headers["proxy-authorization"])) {
        res.writeHead(407, {
          "Proxy-Authenticate": 'Basic realm="cloner-pinned-egress"',
          Connection: "close",
          "Content-Length": "0",
        });
        res.end();
        return;
      }

      const target = parseHttpTarget(req.url || "", req.headers.host);
      if (!target || !(target.port > 0 && target.port <= 65535)) {
        res.writeHead(400, { Connection: "close", "Content-Length": "0" });
        res.end();
        return;
      }
      if (!targetAllowed(target.targetUrl)) {
        res.writeHead(403, { Connection: "close", "Content-Length": "0" });
        res.end();
        return;
      }

      const address = await resolveTarget(target.hostname, target.targetUrl);
      if (!address) {
        res.writeHead(403, { Connection: "close", "Content-Length": "0" });
        res.end();
        return;
      }

      const headers = removeProxyHeaders(req.headers);
      headers.host = target.url.host;
      headers.connection = "close";

      const upstream = httpRequest({
        ...socketOptions(address, target.port),
        method: req.method || "GET",
        path: target.path,
        headers,
        agent: false,
      }, (upstreamResponse) => {
        res.writeHead(
          upstreamResponse.statusCode || 502,
          upstreamResponse.statusMessage,
          upstreamResponse.headers,
        );
        upstreamResponse.pipe(res);
      });
      sockets.add(upstream);
      upstream.once("close", () => sockets.delete(upstream));

      upstream.setTimeout(UPSTREAM_TIMEOUT_MS, () => upstream.destroy(new Error("upstream timeout")));
      upstream.on("error", () => {
        if (!res.headersSent) {
          res.writeHead(502, { Connection: "close", "Content-Length": "0" });
          res.end();
        } else {
          res.destroy();
        }
      });
      req.on("aborted", () => upstream.destroy());
      res.on("close", () => {
        if (!res.writableEnded) upstream.destroy();
      });
      req.pipe(upstream);
    })().catch(() => {
      if (!res.headersSent) res.writeHead(502, { Connection: "close", "Content-Length": "0" });
      res.end();
    });
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  server.on("connect", (req, clientSocket, head) => {
    void (async () => {
      // Playwright's WebSocket proxy path does not forward configured proxy
      // credentials on CONNECT. This listener is loopback-only, and every
      // tunnel still passes the private-host policy before a socket opens.
      const target = parseConnectTarget(req.url || "");
      if (!target) {
        status(clientSocket, 400, "Bad Request");
        return;
      }
      let targetUrl;
      try { targetUrl = new URL(`https://${req.url}`); } catch {}
      if (!targetUrl || !targetAllowed(targetUrl.href)) {
        status(clientSocket, 403, "Forbidden");
        return;
      }

      // CONNECT carries no request path, so a path-scoped private exception can
      // never authorize the tunnel.
      const address = await resolveTarget(target.hostname);
      if (!address) {
        status(clientSocket, 403, "Forbidden");
        return;
      }

      const upstream = net.connect(socketOptions(address, target.port));
      sockets.add(upstream);
      upstream.once("close", () => sockets.delete(upstream));
      upstream.setTimeout(UPSTREAM_TIMEOUT_MS, () => upstream.destroy(new Error("upstream timeout")));
      upstream.once("error", () => {
        if (!clientSocket.destroyed) status(clientSocket, 502, "Bad Gateway");
      });
      clientSocket.once("error", () => upstream.destroy());
      clientSocket.once("close", () => upstream.destroy());
      upstream.once("connect", () => {
        upstream.setTimeout(0);
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
    })().catch(() => {
      if (!clientSocket.destroyed) status(clientSocket, 502, "Bad Gateway");
    });
  });

  server.on("upgrade", (req, clientSocket, head) => {
    void (async () => {
      if (!isAuthorized(req.headers["proxy-authorization"])) {
        status(clientSocket, 407, "Proxy Authentication Required");
        return;
      }

      const target = parseHttpTarget(req.url || "", req.headers.host);
      if (!target || !(target.port > 0 && target.port <= 65535)) {
        status(clientSocket, 400, "Bad Request");
        return;
      }
      if (!targetAllowed(target.targetUrl)) {
        status(clientSocket, 403, "Forbidden");
        return;
      }

      const address = await resolveTarget(target.hostname, target.targetUrl);
      if (!address) {
        status(clientSocket, 403, "Forbidden");
        return;
      }

      const upstream = net.connect(socketOptions(address, target.port));
      sockets.add(upstream);
      upstream.once("close", () => sockets.delete(upstream));
      upstream.setTimeout(UPSTREAM_TIMEOUT_MS, () => upstream.destroy(new Error("upstream timeout")));
      upstream.once("error", () => {
        if (!clientSocket.destroyed) status(clientSocket, 502, "Bad Gateway");
      });
      clientSocket.once("error", () => upstream.destroy());
      clientSocket.once("close", () => upstream.destroy());
      upstream.once("connect", () => {
        upstream.setTimeout(0);
        const headers = removeProxyHeaders(req.headers);
        headers.host = target.url.host;
        const requestLines = [
          `${req.method || "GET"} ${target.path} HTTP/${req.httpVersion}`,
          ...Object.entries(headers).flatMap(([name, value]) => {
            if (Array.isArray(value)) return value.map((entry) => `${name}: ${entry}`);
            return value === undefined ? [] : [`${name}: ${value}`];
          }),
          "",
          "",
        ];
        upstream.write(requestLines.join("\r\n"));
        if (head.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
    })().catch(() => {
      if (!clientSocket.destroyed) status(clientSocket, 502, "Bad Gateway");
    });
  });

  server.on("clientError", (_error, socket) => {
    if (!socket.destroyed) status(socket, 400, "Bad Request");
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    await new Promise((resolve) => server.close(resolve));
    throw new Error("pinned egress proxy failed to bind");
  }

  return {
    server,
    url: `http://127.0.0.1:${address.port}`,
    username,
    password: secret,
    close() {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      });
      return closePromise;
    },
  };
}
