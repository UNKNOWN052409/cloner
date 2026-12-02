# ◤ cloner

Cloner captures evidence from an authorized website or an image/video reference and builds an editable frontend starting point. URL mode uses a browser to capture rendered pages, selected interactions, screenshots, design measurements, and available assets. The generated frontend is an approximation: coverage depends on the routes, states, assets, and behaviors the capture discovers. It does not reproduce the source site's private backend.

## Modes

| Mode | Input | Output |
|------|-------|--------------|
| **URL** | An authorized URL, optionally with user-provided cookies or storage state | A bounded set of captured pages, local assets, reference screenshots, design measurements, and replay for recorded interactions. Vision-model screenshot polish is optional. |
| **Image** | A screenshot | A single-file HTML draft produced by a configured vision model. Review the rendered result; a visual match is not guaranteed. |
| **Video** | A UI demonstration video | A single-file frontend draft based on sampled frames. Audio transcription is optional and depends on the configured speech provider. The source application's backend is not reproduced. |

## URL capture evidence

When Chromium successfully captures it, `snapshot.mhtml` stores a Chromium-generated MHTML representation of the rendered page and resources available at capture time. It is a useful reference artifact, not a guarantee of pixel-identical rendering across browsers or machines. A capture can be absent or incomplete when the page, browser, or resource prevents serialization.

The editable URL output is assembled from serialized page markup and locally captured assets. Original page scripts are removed; the optional `cloner-runtime.js` replays interactions that the exploration recorded. Unobserved application behavior, inaccessible routes, and server-side features are not reproduced automatically. Compare the output with `_reference/` screenshots, the MHTML capture when present, and the exploration report.

Typical URL-mode files include:

- `index.html` and `page-N.html` — captured pages with local asset references.
- `assets/` — downloaded resources that passed the capture limits and policy.
- `_reference/` — source screenshots and, when available, later visual comparisons.
- `snapshot.mhtml` — optional Chromium-generated reference capture.
- `exploration.json` and `exploration.md` — recorded interaction evidence when available.
- `design-tokens.json` and `clone.json` — measured values and run metadata.

## Live dashboard

The CLI starts a local dashboard by default; `--no-ui` disables it. It shows run progress, captured references, previews, and the edit panel when available.

## Cookies and storage state

URL mode accepts user-provided authentication state:

- `-c` accepts a JSON cookie array or a Netscape-format cookie file.
- `-s` accepts a JSON object with `ls` and `ss` maps for local and session storage.

Use these inputs only for sites and accounts you are authorized to access. Treat the files as secrets: keep them private, avoid committing them, and revoke the associated sessions when they are no longer needed.

## Vision models

Auto-detected from env: `ANTHROPIC_API_KEY` → `claude-sonnet-4-5`, else `OPENAI_API_KEY` → `gpt-4o`.
Override: `--model openai`, `--model anthropic`, or any OpenAI-compatible endpoint in `cloner.config.json`:

URL capture and local asset assembly can run without a vision model; screenshot polish requires one. Image and video modes require a configured vision model. Video narration transcription is optional and supported only when the configured provider offers the transcription endpoint used by this project.

```json
{
  "model": {
    "provider": "custom",
    "model": "your-vision-model",
    "baseUrl": "https://your-endpoint/v1",
    "apiKey": "your-api-key"
  }
}
```

`custom` works with any OpenAI-compatible API (z.ai GLM, OpenRouter, Together, LM Studio, Ollama with `--api`, …). Whisper transcription (video mode) uses OpenAI when `OPENAI_API_KEY` is set; otherwise the model reads frames only.

If provider credentials are missing or rejected, URL capture may still produce browser evidence, but any model-dependent polish or edit will be unavailable. Image and video modes stop with an error when their required model is not configured.

## Verification

`npm test` runs the repository's default vision and integration checks. It is not the full acceptance suite. Relevant focused checks include:

- `node scripts/test-vision.mjs` — vision client request, encoding, streaming, authentication, and error handling against a local fixture.
- `node scripts/test-integration.mjs` — dashboard/API edit flow and video input setup.
- `node scripts/verify.mjs <cloneDir> [port]` — renders a generated page and dashboard for visual inspection.

Passing a focused test does not establish production readiness or fidelity for untested websites.

## CLI reference

```
cloner <url> [-c cookies.txt] [-s storage.json] [-p 5] [-o dir] [-m provider[:model]] [--no-polish] [--no-interactions] [--no-ui] [--port 4173]
cloner image <file>
cloner video <file>
cloner serve
```
