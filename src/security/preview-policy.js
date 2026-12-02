// Cloned site previews are untrusted documents. Scope same-host resources to
// that preview's own path so `img-src` cannot beacon page contents to unrelated
// control-plane routes on the platform origin.
export function previewContentSecurityPolicy({ host, pathSegments, originWideResources = false } = {}) {
  if (typeof host !== "string" || host.length === 0 || host.length > 255) {
    throw new TypeError("preview host is invalid");
  }

  let authority;
  try {
    const parsedHost = new URL(`http://${host}`);
    if (
      parsedHost.username ||
      parsedHost.password ||
      parsedHost.pathname !== "/" ||
      parsedHost.search ||
      parsedHost.hash
    ) {
      throw new TypeError("preview host is invalid");
    }
    authority = parsedHost.host;
  } catch {
    throw new TypeError("preview host is invalid");
  }

  if (
    !Array.isArray(pathSegments) ||
    pathSegments.length === 0 ||
    pathSegments.some((segment) =>
      typeof segment !== "string" ||
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      /[\\/\0]/.test(segment)
    )
  ) {
    throw new TypeError("preview path is invalid");
  }

  const localPreviewPath = originWideResources ? "" : `/${pathSegments.map(encodeURIComponent).join("/")}/`;
  const localPreviewSource = `${authority}${localPreviewPath}`;

  return [
    "sandbox allow-scripts",
    "default-src 'none'",
    `script-src ${localPreviewSource} 'unsafe-inline' blob:`,
    `style-src ${localPreviewSource} 'unsafe-inline' data: blob:`,
    `img-src ${localPreviewSource} data: blob:`,
    `font-src ${localPreviewSource} data: blob:`,
    `media-src ${localPreviewSource} data: blob:`,
    "connect-src 'none'",
    `frame-src ${localPreviewSource} data: blob:`,
    `worker-src ${localPreviewSource} blob:`,
    `manifest-src ${localPreviewSource} data:`,
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
}
