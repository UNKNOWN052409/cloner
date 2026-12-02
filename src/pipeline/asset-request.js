import http from "node:http";
import https from "node:https";
import net from "node:net";
import { PassThrough, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { validatePublicUrl } from "../security/url-guard.js";

const REQUEST_TIMEOUT_MS = 15_000;
export const MAX_ASSET_DOWNLOAD_BYTES = 80 * 1024 * 1024;
export const MAX_SITE_ASSET_BYTES = 256 * 1024 * 1024;
const MAX_ASSET_REDIRECTS = 5;

export class AssetTooLargeError extends Error {
  constructor() {
    super("asset response exceeds the configured byte limit");
    this.code = "ASSET_TOO_LARGE";
  }
}

class AssetUrlRejectedError extends Error {
  constructor() {
    super("asset URL rejected by public-host policy");
    this.code = "ASSET_URL_REJECTED";
  }
}

function normalizeHost(host) {
  return String(host || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

function pinnedAddresses(resolved) {
  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw Object.assign(new Error("asset destination was not DNS-pinned"), { code: "ASSET_DNS_UNPINNED" });
  }
  const addresses = resolved.map((entry) => {
    const address = String(entry).replace(/^\[|\]$/g, "");
    const family = net.isIP(address);
    if (!family) throw Object.assign(new Error("asset destination was not DNS-pinned"), { code: "ASSET_DNS_UNPINNED" });
    return { address, family };
  });
  return addresses;
}

function createPinnedLookup(expectedHost, addresses) {
  return (host, options, callback) => {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    if (normalizeHost(host) !== expectedHost) {
      callback(Object.assign(new Error("asset destination host changed"), { code: "ASSET_DNS_UNPINNED" }));
      return;
    }

    const family = Number(options?.family) || 0;
    const candidates = family ? addresses.filter((entry) => entry.family === family) : addresses;
    if (!candidates.length) {
      callback(Object.assign(new Error("no validated address for requested family"), { code: "ASSET_DNS_UNPINNED" }));
      return;
    }
    if (options?.all) callback(null, candidates);
    else callback(null, candidates[0].address, candidates[0].family);
  };
}

function defaultCookiePath(pathname) {
  if (!pathname || pathname[0] !== "/" || pathname === "/") return "/";
  const lastSlash = pathname.lastIndexOf("/");
  return lastSlash <= 0 ? "/" : pathname.slice(0, lastSlash);
}

function parseSetCookie(header, requestUrl) {
  if (typeof header !== "string" || !header) return null;
  const parts = header.split(";");
  const pair = parts.shift();
  const equals = pair.indexOf("=");
  if (equals <= 0) return null;

  const name = pair.slice(0, equals).trim();
  const value = pair.slice(equals + 1).trim();
  if (!name) return null;
  const attributes = new Map();
  for (const raw of parts) {
    const separator = raw.indexOf("=");
    const key = (separator < 0 ? raw : raw.slice(0, separator)).trim().toLowerCase();
    const attributeValue = separator < 0 ? "" : raw.slice(separator + 1).trim();
    if (key) attributes.set(key, attributeValue);
  }

  // CHIPS cookies require the top-level partition key that produced them.
  // This out-of-page asset fetch has no such browsing-context key to preserve.
  if (attributes.has("partitioned")) return null;

  let url;
  try {
    url = new URL(requestUrl);
  } catch {
    return null;
  }

  const secure = attributes.has("secure");
  if (secure && url.protocol !== "https:") return null;

  const sameSite = String(attributes.get("samesite") || "").toLowerCase();
  if (sameSite === "none" && !secure) return null;

  const cookiePath = attributes.get("path")?.startsWith("/")
    ? attributes.get("path")
    : defaultCookiePath(url.pathname);
  const cookie = {
    name,
    value,
    httpOnly: attributes.has("httponly"),
    secure,
  };
  const domain = attributes.get("domain");
  if (domain) {
    const normalizedDomain = normalizeHost(domain.replace(/^\./, ""));
    const requestHost = normalizeHost(url.hostname);
    if (
      !normalizedDomain ||
      net.isIP(requestHost) ||
      (requestHost !== normalizedDomain && !requestHost.endsWith(`.${normalizedDomain}`))
    ) return null;
    cookie.domain = normalizedDomain;
    cookie.path = cookiePath;
  } else {
    // Playwright's public addCookies API derives a host-only cookie's path
    // from `url` and rejects a separate `path` field. Preserve the browser's
    // host-only scope when that derived path matches Set-Cookie; otherwise
    // skip it rather than widening the cookie to subdomains.
    if (cookiePath !== defaultCookiePath(url.pathname)) return null;
    cookie.url = url.toString();
  }

  if (sameSite === "strict") cookie.sameSite = "Strict";
  else if (sameSite === "lax") cookie.sameSite = "Lax";
  else if (sameSite === "none") cookie.sameSite = "None";

  const maxAge = attributes.get("max-age");
  if (maxAge && /^-?\d+$/.test(maxAge)) {
    cookie.expires = Math.floor(Date.now() / 1000) + Number(maxAge);
  } else if (attributes.has("expires")) {
    const expiration = Date.parse(attributes.get("expires"));
    if (Number.isFinite(expiration)) cookie.expires = Math.floor(expiration / 1000);
  }
  return cookie;
}

async function updateContextCookies(context, responseHeaders, requestUrl) {
  if (typeof context?.addCookies !== "function") return;
  const values = responseHeaders["set-cookie"];
  if (!values) return;
  const headers = Array.isArray(values) ? values : [values];
  for (const header of headers) {
    const cookie = parseSetCookie(header, requestUrl);
    if (!cookie) continue;
    try {
      await context.addCookies([cookie]);
    } catch {
      // A malformed or out-of-scope Set-Cookie must not fail a static asset.
    }
  }
}

function byteLimit(maxBytes, byteBudget = null) {
  let count = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      count += chunk.length;
      if (count > maxBytes) callback(new AssetTooLargeError());
      else if (byteBudget && !byteBudget.consume(chunk.length)) callback(new AssetTooLargeError());
      else callback(null, chunk);
    },
  });
}

function createByteBudget(limit) {
  let used = 0;
  return {
    get used() { return used; },
    get remaining() { return limit - used; },
    consume(bytes) {
      if (!Number.isSafeInteger(bytes) || bytes < 0 || used + bytes > limit) return false;
      used += bytes;
      return true;
    },
  };
}

function decompressor(contentEncoding) {
  const encoding = String(contentEncoding || "identity").trim().toLowerCase();
  if (!encoding || encoding === "identity") return new PassThrough();
  if (encoding === "gzip" || encoding === "x-gzip") return createGunzip();
  if (encoding === "deflate") return createInflate();
  if (encoding === "br") return createBrotliDecompress();
  throw Object.assign(new Error("unsupported asset content encoding"), { code: "ASSET_ENCODING_UNSUPPORTED" });
}

function responseMetadata(response) {
  const headers = response.headers;
  return {
    status: Number(response.statusCode || 0),
    headers,
    ok: response.statusCode >= 200 && response.statusCode < 300,
  };
}

function abortResponse(response, request) {
  response.destroy();
  response.socket?.destroy();
  request.destroy();
}

/**
 * Fetch one asset using only addresses returned by the URL-policy resolver.
 * The response is streamed through compressed and decoded byte limits before
 * a Buffer is created, preventing both DNS re-resolution and unbounded bodies.
 */
export async function requestPinnedAsset(context, rawUrl, {
  resolved,
  maxBytes,
  byteBudget = null,
  userAgent,
  referer,
  timeoutMs = REQUEST_TIMEOUT_MS,
  ignoreHTTPSErrors = true,
} = {}) {
  const target = new URL(rawUrl);
  if (!/^https?:$/.test(target.protocol) || target.username || target.password) {
    throw Object.assign(new Error("asset URL rejected"), { code: "ASSET_URL_REJECTED" });
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new TypeError("asset byte limit is invalid");
  }

  const addresses = pinnedAddresses(resolved);
  const expectedHost = normalizeHost(target.hostname);
  const lookup = createPinnedLookup(expectedHost, addresses);
  const cookies = typeof context?.cookies === "function"
    ? await context.cookies(target.toString())
    : [];
  const cookieHeader = cookies
    .filter((cookie) => typeof cookie?.name === "string" && typeof cookie?.value === "string")
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
  const headers = {
    accept: "*/*",
    "accept-encoding": "gzip, deflate, br",
    connection: "close",
  };
  if (userAgent) headers["user-agent"] = userAgent;
  if (referer) headers.referer = referer;
  if (cookieHeader) headers.cookie = cookieHeader;

  const transport = target.protocol === "https:" ? https : http;
  const requestOptions = {
    method: "GET",
    headers,
    lookup,
    agent: false,
    timeout: timeoutMs,
    ...(target.protocol === "https:" ? {
      rejectUnauthorized: !ignoreHTTPSErrors,
      ...(!net.isIP(expectedHost) ? { servername: expectedHost } : {}),
    } : {}),
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    let responseStarted = false;
    let deadlineTimer;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      callback(value);
    };

    const request = transport.request(target, requestOptions, (response) => {
      responseStarted = true;
      void (async () => {
        const metadata = responseMetadata(response);
        await updateContextCookies(context, response.headers, target.toString());

        if (metadata.status < 200 || metadata.status >= 300) {
          finish(resolve, { ...metadata, body: null, tooLarge: false });
          abortResponse(response, request);
          return;
        }

        const contentLength = Number(response.headers["content-length"]);
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
          finish(resolve, { ...metadata, body: null, tooLarge: true });
          abortResponse(response, request);
          return;
        }

        let decode;
        try {
          decode = decompressor(response.headers["content-encoding"]);
        } catch (error) {
          abortResponse(response, request);
          finish(reject, error);
          return;
        }

        const chunks = [];
        let decodedBytes = 0;
        const sink = new Writable({
          write(chunk, _encoding, callback) {
            chunks.push(Buffer.from(chunk));
            decodedBytes += chunk.length;
            callback();
          },
        });
        try {
          await pipeline(response, byteLimit(maxBytes), decode, byteLimit(maxBytes, byteBudget), sink);
          finish(resolve, { ...metadata, body: Buffer.concat(chunks, decodedBytes), tooLarge: false });
        } catch (error) {
          request.destroy();
          if (error?.code === "ASSET_TOO_LARGE") {
            finish(resolve, { ...metadata, body: null, tooLarge: true });
          } else {
            finish(reject, error);
          }
        }
      })().catch((error) => finish(reject, error));
    });

    request.on("error", (error) => {
      if (!responseStarted) finish(reject, error);
    });
    deadlineTimer = setTimeout(() => {
      request.destroy(Object.assign(new Error("asset request timed out"), { code: "ETIMEDOUT" }));
    }, timeoutMs);
    deadlineTimer.unref?.();
    request.setTimeout(timeoutMs, () => request.destroy(Object.assign(new Error("asset request timed out"), { code: "ETIMEDOUT" })));
    request.end();
  });
}

/**
 * Fetch an asset after validating and pinning every redirect destination.
 * Redirects are handled here instead of by the HTTP client so each hop gets
 * its own URL-policy decision and DNS-pinned socket.
 */
export async function requestGuardedAsset(context, rawUrl, {
  validateUrl = validatePublicUrl,
  requestAsset = requestPinnedAsset,
  maxBytes,
  byteBudget = null,
  userAgent,
  referer,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  let currentUrl = rawUrl;
  for (let redirectCount = 0; redirectCount <= MAX_ASSET_REDIRECTS; redirectCount++) {
    if (byteBudget && byteBudget.remaining <= 0) throw new AssetTooLargeError();
    const verdict = await validateUrl(currentUrl);
    if (!verdict?.ok || typeof verdict.url !== "string" || !Array.isArray(verdict.resolved)) {
      throw new AssetUrlRejectedError();
    }

    const response = await requestAsset(context, verdict.url, {
      resolved: verdict.resolved,
      maxBytes: byteBudget ? Math.min(maxBytes, byteBudget.remaining) : maxBytes,
      byteBudget,
      userAgent,
      referer,
      timeoutMs,
    });
    const status = Number(response?.status);
    if (status < 300 || status >= 400) return response;

    const rawLocation = response.headers?.location;
    const location = Array.isArray(rawLocation) ? rawLocation[0] : rawLocation;
    if (!location || redirectCount === MAX_ASSET_REDIRECTS) throw new AssetUrlRejectedError();
    try {
      currentUrl = new URL(location, verdict.url).toString();
    } catch {
      throw new AssetUrlRejectedError();
    }
  }
  throw new AssetUrlRejectedError();
}

/**
 * Adapt the guarded streaming transport to the fetch-shaped interface used by
 * the legacy asset rewriter. The response body is capped while it is read,
 * before a full Buffer is returned to the caller.
 */
export function createGuardedAssetFetch(context, {
  validateUrl = validatePublicUrl,
  maxBytes = MAX_ASSET_DOWNLOAD_BYTES,
  maxTotalBytes = MAX_SITE_ASSET_BYTES,
} = {}) {
  if (!Number.isSafeInteger(maxTotalBytes) || maxTotalBytes <= 0) {
    throw new TypeError("asset total byte limit is invalid");
  }
  const byteBudget = createByteBudget(maxTotalBytes);
  return async (url, headers = {}, timeoutMs = REQUEST_TIMEOUT_MS) => {
    const readHeader = (name) => {
      const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
      return key ? headers[key] : undefined;
    };
    const response = await requestGuardedAsset(context, url, {
      validateUrl,
      maxBytes,
      byteBudget,
      timeoutMs,
      userAgent: readHeader("user-agent"),
      referer: readHeader("referer"),
    });
    if (response.tooLarge) throw new AssetTooLargeError();

    return {
      ok: Boolean(response.ok),
      status: Number(response.status),
      headers: {
        get(name) {
          const value = response.headers?.[String(name).toLowerCase()];
          return Array.isArray(value) ? value.join(", ") : value ?? null;
        },
      },
      arrayBuffer: async () => response.body ?? Buffer.alloc(0),
    };
  };
}
