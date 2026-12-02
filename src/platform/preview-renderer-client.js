import http from "node:http";

const DEFAULT_SOCKET_PATH = process.env.CLONER_PREVIEW_RENDERER_SOCKET ||
  (process.platform === "win32" ? "\\\\.\\pipe\\cloner-preview-renderer" : "/run/cloner-preview/renderer.sock");
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export class PreviewRendererUnavailableError extends Error {
  constructor(message = "isolated preview renderer is unavailable") {
    super(message);
    this.name = "PreviewRendererUnavailableError";
    this.statusCode = 503;
  }
}

function requestRenderer(path, {
  method = "GET",
  body,
  socketPath = DEFAULT_SOCKET_PATH,
  timeoutMs = 15_000,
} = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const request = http.request({
      socketPath,
      path,
      method,
      headers: {
        ...(payload ? {
          "content-length": String(payload.length),
          "content-type": "application/json",
        } : {}),
        connection: "close",
      },
      timeout: timeoutMs,
    }, resolve);
    request.on("timeout", () => request.destroy(new Error("preview renderer timed out")));
    request.on("error", (error) => {
      reject(new PreviewRendererUnavailableError(error.code === "ENOENT" || error.code === "ECONNREFUSED"
        ? "isolated preview renderer is unavailable"
        : String(error.message || "isolated preview renderer request failed").slice(0, 160)));
    });
    if (payload) request.write(payload);
    request.end();
  });
}

export async function requestPreviewRendererJson(path, options = {}) {
  let response;
  try {
    response = await requestRenderer(path, options);
  } catch (error) {
    if (error instanceof PreviewRendererUnavailableError) throw error;
    throw new PreviewRendererUnavailableError();
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > MAX_RESPONSE_BYTES) {
      response.destroy();
      throw new PreviewRendererUnavailableError("preview renderer response exceeded its size limit");
    }
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {
    throw new PreviewRendererUnavailableError("preview renderer returned an invalid response");
  }
  if ((response.statusCode || 500) >= 400) {
    const error = new Error(String(value?.error || "preview renderer rejected the request").slice(0, 160));
    error.statusCode = response.statusCode || 500;
    throw error;
  }
  return value;
}

export async function streamPreviewRendererResponse(path, res, options = {}) {
  let response;
  try {
    response = await requestRenderer(path, options);
  } catch (error) {
    if (error instanceof PreviewRendererUnavailableError) throw error;
    throw new PreviewRendererUnavailableError();
  }
  if ((response.statusCode || 500) >= 400) {
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    let errorBody = {};
    try { errorBody = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
    const error = new Error(String(errorBody.error || "preview renderer request failed").slice(0, 160));
    error.statusCode = response.statusCode || 500;
    throw error;
  }
  for (const name of ["content-type", "content-length", "cache-control", "x-content-type-options", "x-preview-width", "x-preview-height"]) {
    const value = response.headers[name];
    if (value !== undefined) res.setHeader(name, value);
  }
  response.on("error", () => res.destroy());
  response.pipe(res);
}

export function previewRendererSocketPath() {
  return DEFAULT_SOCKET_PATH;
}
