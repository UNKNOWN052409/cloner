export function requestOriginMatches(req, value) {
  try {
    const origin = new URL(value);
    if (origin.origin !== value) return false;
    const forwardedProtocol = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
    const protocol = forwardedProtocol === "http" || forwardedProtocol === "https"
      ? forwardedProtocol
      : req.socket?.encrypted ? "https" : "http";
    return origin.protocol === `${protocol}:` &&
      origin.host.toLowerCase() === String(req.headers.host || "").toLowerCase();
  } catch {
    return false;
  }
}

export function sameOriginWriteGuard(req, res, next) {
  if (/^(GET|HEAD|OPTIONS)$/i.test(req.method)) return next();
  const origin = req.headers.origin;
  if (origin === undefined || requestOriginMatches(req, origin)) return next();
  return res.status(403).json({ error: "cross-origin request rejected" });
}
