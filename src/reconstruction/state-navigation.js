// Wire reconstructed in-app navigation only from captured evidence. Graph
// transitions require a successful click edge and unique control match. A
// primary-view fallback is allowed only when a unique nav control is explicitly
// marked active in the primary DOM and its counterpart appears on a sibling
// captured state page.

function pageIdFromDomRef(value) {
  const match = String(value || "").replace(/\\/g, "/").match(/(?:^|\/)pages\/([^/]+)\/dom\.json$/);
  return match?.[1] || null;
}

function normalizeLabel(value) {
  return String(value || "").normalize("NFKC").replace(/\s+/g, " ").trim().toLocaleLowerCase("en-US");
}

function isInteractive(element) {
  const tag = String(element?.tag || "").toLowerCase();
  const role = String(element?.role || "").toLowerCase();
  return ["button", "a", "input", "select", "textarea"].includes(tag) ||
    ["button", "tab", "menuitem"].includes(role);
}

function escapeAttribute(value) {
  return String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function addTargetAttribute(html, elementIndex, target) {
  const selector = new RegExp(
    `<([a-z][a-z0-9:-]*)\\b([^>]*\\bclass="cx-${Number(elementIndex)}(?:\\s[^"]*)?"[^>]*)>`,
    "i",
  );
  let matched = false;
  const next = String(html || "").replace(selector, (whole, tag, attrs) => {
    matched = true;
    if (/\bdata-state-target\s*=/.test(attrs)) {
      const existing = attrs.match(/\bdata-state-target="([^"]*)"/);
      if (existing?.[1] === escapeAttribute(target)) return whole;
      return `<${tag}${attrs.replace(/\sdata-state-target="[^"]*"/, "")} data-state-target="${escapeAttribute(target)}">`;
    }
    return `<${tag}${attrs} data-state-target="${escapeAttribute(target)}">`;
  });
  return { html: next, matched };
}

function hasCapturedReplayWiring(html, elementIndex) {
  const selector = new RegExp(
    `<[a-z][a-z0-9:-]*\\b([^>]*\\bclass="cx-${Number(elementIndex)}(?:\\s[^"]*)?"[^>]*)>`,
    "i",
  );
  const attrs = String(html || "").match(selector)?.[1] || "";
  return /\bdata-replay-id\s*=/.test(attrs);
}

function hasGeneratedStateTarget(html, elementIndex) {
  const selector = new RegExp(
    `<[a-z][a-z0-9:-]*\\b([^>]*\\bclass="cx-${Number(elementIndex)}(?:\\s[^"]*)?"[^>]*)>`,
    "i",
  );
  const attrs = String(html || "").match(selector)?.[1] || "";
  return /\bdata-state-target\s*=/.test(attrs);
}

function hasActiveMarker(element) {
  return String(element?.cls || "")
    .trim()
    .split(/\s+/)
    .some((token) => /^(active|selected|current|is-active|is-selected)$/i.test(token));
}

function inNavigationRegion(element, elementsByIndex) {
  const seen = new Set();
  let current = element;
  for (let depth = 0; current && depth < 5; depth++) {
    if (seen.has(current.i)) return false;
    seen.add(current.i);
    if (String(current.tag || "").toLowerCase() === "nav" ||
        String(current.role || "").toLowerCase() === "navigation") return true;
    current = elementsByIndex.get(current.parent);
  }
  return false;
}

function relativePageTarget(fromFile, toFile) {
  const from = String(fromFile || "").replace(/\\/g, "/");
  const to = String(toFile || "").replace(/\\/g, "/");
  if (!from || !to || from.startsWith("/") || to.startsWith("/")) return null;
  const fromParts = from.split("/").slice(0, -1).filter(Boolean);
  const toParts = to.split("/").filter(Boolean);
  if (fromParts.some((part) => part === "..") || toParts.some((part) => part === "..")) return null;
  let shared = 0;
  while (shared < fromParts.length && shared < toParts.length && fromParts[shared] === toParts[shared]) shared++;
  const result = [...Array(fromParts.length - shared).fill(".."), ...toParts.slice(shared)].join("/");
  if (!result || result.startsWith("/") || result.split("/").includes("..")) return null;
  return result;
}

export function wireObservedStateNavigation({ generatedPages = [], artifactPages = [], manifestPages = [], graph = {} } = {}) {
  const result = { applied: false, controlsWired: 0, transitionsConsidered: 0, links: [], notes: [] };
  const generatedById = new Map((generatedPages || []).filter((page) => page?.pageId && page?.file).map((page) => [page.pageId, page]));
  const artifactsById = new Map((artifactPages || []).filter((page) => page?.pageId).map((page) => [page.pageId, page]));
  const manifestById = new Map((manifestPages || []).filter((page) => page?.pageId).map((page) => [page.pageId, page]));
  const nodes = new Map((graph?.nodes || []).filter((node) => node?.id).map((node) => [node.id, node]));

  const candidates = [];
  for (const edge of graph?.edges || []) {
    if (edge?.success !== true || String(edge.action || "").toLowerCase() !== "click") continue;
    const sourceNode = nodes.get(edge.fromStateId);
    const targetNode = nodes.get(edge.toStateId);
    if (!sourceNode || targetNode?.status !== "in-url" || !String(targetNode.url || "").includes("#")) continue;
    const sourcePageId = pageIdFromDomRef(sourceNode.domRef);
    const targetPageId = pageIdFromDomRef(targetNode.domRef);
    if (!sourcePageId || !targetPageId) continue;
    const sourceManifestPage = manifestById.get(sourcePageId);
    const targetManifestPage = manifestById.get(targetPageId);
    if (!sourceManifestPage || sourceManifestPage.stateOf || !targetManifestPage ||
        targetManifestPage.stateOf !== sourcePageId || targetManifestPage.url !== targetNode.url) continue;
    if (!String(edge.expected || "").toLowerCase().includes("in-app view switch")) continue;
    const label = normalizeLabel(edge.trigger);
    if (!label) continue;
    candidates.push({ edge, sourcePageId, targetPageId, label });
  }

  const bySourceAndLabel = new Map();
  for (const candidate of candidates) {
    const key = `${candidate.sourcePageId}\u0000${candidate.label}`;
    if (!bySourceAndLabel.has(key)) bySourceAndLabel.set(key, []);
    bySourceAndLabel.get(key).push(candidate);
  }

  for (const matches of bySourceAndLabel.values()) {
    result.transitionsConsidered++;
    if (matches.length !== 1) {
      result.notes.push(`ambiguous graph transitions for label "${matches[0]?.edge?.trigger || ""}"`);
      continue;
    }
    const transition = matches[0];
    const targetPage = generatedById.get(transition.targetPageId);
    if (!targetPage) {
      result.notes.push(`generated target page missing for state ${transition.targetPageId}`);
      continue;
    }
    const sourceManifestPages = (manifestPages || []).filter((page) =>
      page?.pageId === transition.sourcePageId || page?.stateOf === transition.sourcePageId
    );
    for (const sourceManifestPage of sourceManifestPages) {
      const generated = generatedById.get(sourceManifestPage.pageId);
      const artifacts = artifactsById.get(sourceManifestPage.pageId);
      if (!generated || !artifacts || !Array.isArray(artifacts.elements)) continue;
      const matchingElements = artifacts.elements.filter((element) =>
        isInteractive(element) &&
        normalizeLabel(element.ariaName || element.text) === transition.label
      );
      const replayOwned = matchingElements.filter((element) =>
        hasCapturedReplayWiring(generated.html, element.i)
      );
      const availableElements = matchingElements.filter((element) =>
        !hasCapturedReplayWiring(generated.html, element.i)
      );
      if (availableElements.length !== 1) {
        result.notes.push(
          `${sourceManifestPage.pageId}: "${transition.edge.trigger}" matched ${availableElements.length} available controls${replayOwned.length ? `; ${replayOwned.length} owned by captured replay` : ""}; left unwired`
        );
        continue;
      }
      const element = availableElements[0];
      const target = relativePageTarget(generated.file, targetPage.file);
      if (!target) {
        result.notes.push(`${sourceManifestPage.pageId}: unsafe generated state-page path; left unwired`);
        continue;
      }
      const wired = addTargetAttribute(generated.html, element.i, target);
      if (!wired.matched) {
        result.notes.push(`${sourceManifestPage.pageId}: generated control ${element.i} could not be located; left unwired`);
        continue;
      }
      generated.html = wired.html;
      result.controlsWired++;
      result.links.push({
        sourcePageId: sourceManifestPage.pageId,
        elementIndex: element.i,
        label: String(transition.edge.trigger).slice(0, 80),
        targetPageId: transition.targetPageId,
        target,
      });
    }
  }

  // A captured active navigation control on the primary page identifies its
  // current view even when clicking it produced no graph edge (the state
  // walker correctly drops same-DOM transitions). On sibling captured state
  // pages, wire the unique matching navigation control back to that primary
  // page. This is limited to controls inside a nav landmark and requires an
  // explicit active/selected/current class in source DOM evidence.
  for (const primaryManifestPage of manifestPages || []) {
    if (!primaryManifestPage?.pageId || primaryManifestPage.stateOf) continue;
    const primaryGenerated = generatedById.get(primaryManifestPage.pageId);
    const primaryArtifacts = artifactsById.get(primaryManifestPage.pageId);
    if (!primaryGenerated || !primaryArtifacts || !Array.isArray(primaryArtifacts.elements)) continue;
    const primaryByIndex = new Map(primaryArtifacts.elements.map((element) => [element.i, element]));
    const activeControls = primaryArtifacts.elements.filter((element) =>
      isInteractive(element) &&
      hasActiveMarker(element) &&
      inNavigationRegion(element, primaryByIndex) &&
      normalizeLabel(element.ariaName || element.text)
    );
    if (activeControls.length !== 1) continue;
    const active = activeControls[0];
    const label = normalizeLabel(active.ariaName || active.text);
    for (const stateManifestPage of (manifestPages || []).filter((page) =>
      page?.stateOf === primaryManifestPage.pageId
    )) {
      const generated = generatedById.get(stateManifestPage.pageId);
      const artifacts = artifactsById.get(stateManifestPage.pageId);
      if (!generated || !artifacts || !Array.isArray(artifacts.elements)) continue;
      const byIndex = new Map(artifacts.elements.map((element) => [element.i, element]));
      const matches = artifacts.elements.filter((element) =>
        isInteractive(element) &&
        normalizeLabel(element.ariaName || element.text) === label &&
        inNavigationRegion(element, byIndex) &&
        !hasCapturedReplayWiring(generated.html, element.i) &&
        !hasGeneratedStateTarget(generated.html, element.i)
      );
      if (matches.length !== 1) {
        if (matches.length > 1) result.notes.push(`${stateManifestPage.pageId}: active primary navigation "${active.ariaName || active.text}" matched ${matches.length} controls; left unwired`);
        continue;
      }
      const element = matches[0];
      const target = relativePageTarget(generated.file, primaryGenerated.file);
      if (!target) continue;
      const wired = addTargetAttribute(generated.html, element.i, target);
      if (!wired.matched) continue;
      generated.html = wired.html;
      result.controlsWired++;
      result.links.push({
        sourcePageId: stateManifestPage.pageId,
        elementIndex: element.i,
        label: String(active.ariaName || active.text).slice(0, 80),
        targetPageId: primaryManifestPage.pageId,
        target,
        evidence: "active navigation marker on primary page",
      });
    }
  }

  if (result.controlsWired) {
    const runtimeTag = '<script src="runtime/state-navigation.js"></script>';
    for (const pageId of new Set(result.links.map((link) => link.sourcePageId))) {
      const page = generatedById.get(pageId);
      if (!page?.html || page.html.includes(runtimeTag)) continue;
      if (page.html.includes("</body>")) page.html = page.html.replace("</body>", `  ${runtimeTag}\n</body>`);
      else result.notes.push(`${pageId}: no body anchor for state-navigation runtime`);
    }
    result.applied = result.links.length > 0;
  }
  result.notes = [...new Set(result.notes)].slice(0, 40);
  return result;
}
