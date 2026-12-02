# SPA Responsive Acceptance Evidence Implementation Plan

> **For agentic workers:** Execute this plan task by task in the current Codex session. Steps use checkbox syntax for tracking.

**Goal:** Capture responsive evidence for every reconstructed in-URL SPA state and verify generated state pages at each declared viewport.

**Architecture:** Extend the existing exploration state-capture path to record the same secondary viewport DOM, geometry, and screenshot evidence already recorded for route roots. Exercise a real fixture through exploration, reconstruction, and visual coverage so the acceptance gate proves page-by-viewport evidence instead of being satisfied by manifest declarations alone.

**Tech Stack:** Node.js ES modules, Playwright, existing exploration pipeline, responsive analyzer, reconstruction visual-acceptance verifier.

**Spec:** `docs/project-a-remediation-roadmap.md` item 5 and the master directive sections 6.5, 18, and 19.

## Global Constraints

- Preserve captured source evidence and report missing or failed comparisons honestly.
- Keep exploration risk guards active; do not click the fixture's “Flatten book” control.
- Derive viewports from the configured exploration policy.
- Do not inspect screenshot images; use DOM, geometry, dimensions, and visual comparison metrics.
- Do not modify unrelated dirty files or user data.

## Review Focus

- A viewport capture must restore the original viewport and SPA state so the walker can continue correctly.
- Each generated state page must have a non-empty source DOM, screenshots, and captures for every secondary viewport.
- State-page IDs and responsive screenshot paths must remain contained within the artifact root.
- State labels and view mappings must be unique; ambiguous mappings must fail evidence coverage.
- Visual coverage must compare every manifest page at every declared viewport and preserve existing geometry, identity, typography, color, and pixel gates.

---

### Task 1: Capture responsive evidence for generated in-URL states

**Files:**
- Modify: `src/pipeline/exploration-pipeline.js`
- Test: `scripts/test-spa-depth.mjs`

**Interfaces:**
- `captureInAppStateArtifacts(store, page, stateId, stateUrl, viewports)` consumes secondary viewport specifications from `policy.viewports.slice(1)`.
- It writes `pages/<stateId>/responsive.json` using the existing `captureResponsive` artifact format and returns only after the original viewport is restored.

- [x] Add a regression assertion that runs the real exploration pipeline on the local SPA fixture and checks each manifest in-URL state has tablet/mobile responsive captures with non-empty element evidence and existing screenshot files.
- [x] Run the focused regression and confirm it fails because state-page responsive evidence is missing.
- [x] Pass policy secondary viewports into `captureInAppStateArtifacts`, call the existing responsive capture helper while the target state is active, and persist the returned evidence beside that state's DOM.
- [x] Rerun the regression and confirm the state walker records its safe view transitions and every state artifact has both captures.

### Task 2: Verify complete generated page-by-viewport coverage

**Files:**
- Modify: `scripts/test-spa-depth.mjs`
- Verify: `src/reconstruction/visual-acceptance.js`

**Interfaces:**
- The fixture manifest declares the configured `viewportSpecs` with one primary and the configured secondary viewports.
- `verifyProjectVisualCoverage(cloneDir, artifactsDir)` compares all generated page files against primary and secondary source evidence.

- [x] Make the fixture's manifest viewport specifications match the captures produced by the real pipeline.
- [x] Reconstruct the real pipeline artifacts and run `verifyProjectVisualCoverage`.
- [x] Assert expected comparisons equal `manifest.pages.length * viewportSpecs.length`, every comparison has resolved element identity, and every comparison passes all current thresholds.
- [x] If any comparison fails, use its geometry and fidelity report to correct the responsible reconstruction behavior; do not lower thresholds or mark missing captures as passing.
- [x] Rerun `node scripts/test-spa-depth.mjs`, `node scripts/test-responsive-reconstruction.mjs`, `npm run test:verification-acceptance`, and the relevant reconstruction suite.

### Task 3: Update acceptance evidence

**Files:**
- Modify: `docs/phase-0-forensic-audit.md`
- Modify: `docs/project-a-remediation-roadmap.md`

- [x] Record the actual page count, viewport count, comparison count, pass/fail results, and any remaining limitations.
- [x] Keep Project A acceptance unmet if any required reference-site, security, production, or independent-verification gate remains open.

**Result (2026-11-27, initial checkpoint):** The real local SPA run records three pages (Overview, Positions, History) at desktop 1440×900, tablet 768×1024, and mobile 390×844. The two state pages each have non-empty tablet/mobile element evidence and screenshot files. The saved `verifyTask` report records 9/9 page-by-viewport comparisons with resolved element identity and no visual-coverage limitations, plus 6/6 flow cases; the fixture report passes. At that checkpoint, the primary page still recorded 16px mean geometry error and 48 unmatched elements in each direction. The later semantic-table follow-up below supersedes that geometry result. Reference-site fidelity, security, production, and independent-review gates remain open.

### Follow-up: table semantics and page-scoped layout — 2026-11-27

The remaining desktop mismatches traced to the generated table styles. When a page-scoped layout result was `null`, the shared CSS builder fell back to the legacy index-only map and could borrow a different SPA page's layout for the same index. It now treats the page-scoped result as authoritative and uses the element's captured layout as fallback. A captured block chart image also rendered inline in the clone, adding a measured 4px baseline gap; generated CSS now preserves captured `display:block`. Semantic table tags, table/cell dimensions, and shared DOM-path identity are covered by the focused regression suite.

Verification after these fixes: `node scripts/test-layout-fidelity-fixes.mjs` passed, including a regression that failed before the collision fix; `node scripts/test-spa-depth.mjs` passed 52/52; `node scripts/test-responsive-reconstruction.mjs` passed 110/110; and `node scripts/test-reconstruction.mjs` passed 13/13. Direct visual acceptance on the latest fixture measured all 9/9 comparisons with no limitations, ambiguous identities, or paired-element geometry mismatches; pixel differences ranged from 0.03% to 3.82%.

At this intermediate checkpoint, responsive comparisons reported 46 extra generated elements for the primary page at tablet/mobile and 21 for one state page. The follow-up below supersedes those counts.

### Follow-up: capture depth and dynamic text identity — 2026-11-27

Responsive capture now uses the renderer's supported depth of 14 while retaining the existing 400-element cap. The browser callback receives both values from the declared constants instead of hard-coding a depth of 5. Stable unique DOM paths now map across viewport captures when tag, class, and ID agree, even if a clock or quote cell's text changed between captures.

The focused suite reproduced and then fixed both cases: the depth-8 node was absent before the capture change, and a repeated classless table cell with changed text did not resolve to its source index before the mapping change. Afterward, `node scripts/test-layout-fidelity-fixes.mjs` passed; `node scripts/test-spa-depth.mjs` passed 52/52; `node scripts/test-responsive-reconstruction.mjs` passed 110/110; and `npm run test:verification-acceptance` passed 19/19, including fail-closed missing-coverage checks.

The final extra element was an unindexed `.cx-x` wrapper caused by passing the root returned by `buildComponentTree` inside a second wrapper. The pipeline now passes the builder's root directly, and the end-to-end regression failed before and passed after the correction.

The latest real local SPA artifact (`artifacts/exp-mwylzt3j63ju`) passed all 9/9 page-by-viewport comparisons with no coverage limitations, ambiguous identities, missing elements, extra elements, or paired geometry mismatches. The primary page paired 63 elements at each viewport; the two state pages paired 41 and 19. Pixel differences ranged from 0% to 3.91%. `node scripts/test-spa-depth.mjs` passed 53/53, including complete source-to-generated pairing, and `node scripts/test-reconstruction.mjs` passed 14/14 with the root-wrapper regression. The SPA harness's separate negative control still rejects a manifest without viewport specifications. This is local-fixture evidence within the 400-element and depth-14 capture bounds; Project A's reference-site, security, production, and independent-review gates remain open.
