# Kokoro TTS Extension

Reads selected text aloud with the [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) neural TTS model, running **fully on-device** in your browser via [kokoro-js](https://www.npmjs.com/package/kokoro-js) (ONNX + WebGPU, WASM fallback). No server, no API keys. Works in Chrome and Firefox (Manifest V3).

## Usage

- Select text on any page → right-click → **Read selection with Kokoro** (or press **Alt+K**).
- Stop: click the toolbar icon, press **Alt+Shift+K**, or right-click the toolbar icon → Stop reading.
- Voice and speed: extension options page (13 voices, 0.5–2× speed, with preview).
- Badge shows state: `…` loading/synthesizing, `▶` speaking, `!` error.
- **Chrome only:** the extension registers as a TTS engine (`chrome.ttsEngine`), so the 13 Kokoro voices appear to any `chrome.tts` consumer (e.g. the Read Aloud extension) and to web pages via `speechSynthesis.getVoices()` — with pause/resume support. Voice ids/names live in `src/voices.js` and must stay in sync with the `tts_engine` block in `static/manifest.json`. Firefox has no equivalent API; this is skipped there.

## Build

```sh
npm install
npm run build     # → dist/
npm run watch     # rebuild on src/ changes (static/ changes need a re-run)
```

## Install

- **Chrome:** `chrome://extensions` → enable Developer mode → **Load unpacked** → pick `dist/`.
- **Firefox:** `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on** → pick `dist/manifest.json`. (Or `npm run run:firefox`.)

First playback downloads the model from Hugging Face once (~326MB fp32 with WebGPU, ~92MB q8 on WASM); it's cached by the browser afterward.

## Architecture

The interesting cross-browser constraint: Chrome's MV3 background is a **service worker** (no DOM, no audio), while Firefox's is an **event page** (a real page — Firefox doesn't support background service workers). So:

- `src/background.js` — thin router (context menus, shortcuts, badge). Runs as the SW in Chrome; part of the event page in Firefox. The manifest declares *both* `background.service_worker` (Chrome) and `background.scripts` (Firefox).
- `src/engine.js` — model loading, streaming synthesis, Web Audio playback. Needs a DOM context: Chrome runs it in an **offscreen document** (`offscreen.html`, messaged via `runtime.sendMessage`); Firefox runs it in the background page itself (`firefox-background.js` imports both, and the router calls the engine directly — runtime messages are never delivered to their own sender).
- `dist/ort/` — onnxruntime's `.wasm`/`.mjs` artifacts, shipped as extension assets because MV3 forbids loading them from a CDN (`env.wasmPaths` points here).
- Synthesis is streamed sentence-by-sentence (`TextSplitterStream`), so long selections start playing after the first sentence.

## Testing

```sh
npx @puppeteer/browsers install chrome@stable --path .browser-cache   # once, ~200MB
npm run smoke        # headless: SW boots, options page, offscreen engine, message round trip
npm run synth-check  # headless: full model download + real synthesis until audio plays
```

Branded Chrome 137+ removed `--load-extension`, so the tests use Chrome for Testing from `.browser-cache/` (safe to delete; re-install with the command above).

## Known limitations

- Chrome closes the offscreen document ~30s after audio stops, and Firefox suspends idle event pages — the loaded model is evicted, so the next speak re-initializes for a few seconds (weights stay cached; no re-download).
- Firefox without WebGPU (Intel Macs, or pre-145) falls back to WASM — slower synthesis, still works.
- English voices only (Kokoro's other languages need extra phonemizer data).
- `web-ext lint` currently crashes on Node 25 (SIGBUS in the linter, unrelated to this extension) — use Node LTS if you want to lint.
