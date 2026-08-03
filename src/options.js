import { VOICES } from "./voices.js";

const api = globalThis.browser ?? globalThis.chrome;

const DEFAULT_SETTINGS = { voice: "af_heart", speed: 1, preprocess: true };

const voiceEl = document.getElementById("voice");
const speedEl = document.getElementById("speed");
const speedValueEl = document.getElementById("speed-value");
const preprocessEl = document.getElementById("preprocess");
const preprocessNoteEl = document.getElementById("preprocess-note");
const aiStatusEl = document.getElementById("ai-status");
const aiOriginalEl = document.getElementById("ai-original");
const aiOutputEl = document.getElementById("ai-output");
const installPanelEl = document.getElementById("install-panel");
const installBtnEl = document.getElementById("install-btn");
const installStatusEl = document.getElementById("install-status");
const installSizeEl = document.getElementById("install-size");
const installModelsEl = document.getElementById("install-models");
const storageEl = document.getElementById("storage-usage");

// Actual download footprint of each model (from the ONNX repos on HF), for the
// install estimate.
const KOKORO_BYTES = 325_532_232; // Kokoro-82M fp32 (model.onnx)
// Gemma 4 E2B at q4f16, text-only (Gemma4ForCausalLM loads just these two):
// decoder_model_merged_q4f16 (~1.52 GB) + embed_tokens_q4f16 (~1.59 GB).
const GEMMA_BYTES = 1_519_700_992 + 1_590_689_792;

// Fill a labeled box with plain text (uppercase label + the text), or clear it.
function setBox(el, label, text) {
  el.textContent = "";
  if (!text) return;
  const strong = document.createElement("strong");
  strong.textContent = label;
  el.append(strong, document.createTextNode(text));
}

for (const { id, label } of VOICES) {
  const option = document.createElement("option");
  option.value = id;
  option.textContent = label;
  voiceEl.append(option);
}

const settings = await api.storage.sync.get(DEFAULT_SETTINGS);
voiceEl.value = VOICES.some((v) => v.id === settings.voice) ? settings.voice : DEFAULT_SETTINGS.voice;
speedEl.value = settings.speed;
speedValueEl.textContent = Number(settings.speed).toFixed(1);
preprocessEl.checked = settings.preprocess;

function save() {
  speedValueEl.textContent = Number(speedEl.value).toFixed(1);
  api.storage.sync.set({
    voice: voiceEl.value,
    speed: Number(speedEl.value),
    preprocess: preprocessEl.checked,
  });
}
voiceEl.addEventListener("change", save);
speedEl.addEventListener("input", save);
preprocessEl.addEventListener("change", save);

// The Gemma preprocessor needs WebGPU; a ~2B model on CPU/wasm is impractical.
// If it isn't available, hard-disable the toggle so it can't be turned on.
const hasWebGPU = !!(await navigator.gpu?.requestAdapter().catch(() => null));
if (!hasWebGPU) {
  preprocessEl.checked = false;
  preprocessEl.disabled = true;
  preprocessNoteEl.textContent = "Unavailable: this browser has no WebGPU support.";
  if (settings.preprocess) api.storage.sync.set({ preprocess: false });
}

// The models don't download until the user explicitly installs them. Reflect
// that gate: when not installed, the popup shows only the install dialogue;
// once installed, hide it and reveal the normal UI + storage usage.
function setInstalled(v) {
  installPanelEl.hidden = v;
  document.body.classList.toggle("pre-install", !v);
  if (v) refreshStorageUsage();
}

// Estimate the install download — always Kokoro, plus Gemma when cleanup is on
// and WebGPU is available (the only case where Gemma actually gets downloaded).
// Recomputed as the toggle changes so the figure the user sees is accurate.
function updateInstallEstimate() {
  const withGemma = hasWebGPU && preprocessEl.checked;
  installSizeEl.textContent = `~${formatBytes(KOKORO_BYTES + (withGemma ? GEMMA_BYTES : 0))}`;
  installModelsEl.textContent = withGemma ? "Kokoro, Gemma 4" : "Kokoro";
}

// Render install progress/result reported by the engine.
function renderInstall(s) {
  if (!s) return;
  if (s.status === "downloading") {
    const label = s.phase === "cleanup" ? "text-cleanup model" : "speech model";
    installStatusEl.textContent =
      s.progress != null ? `Downloading ${label}… ${s.progress}%` : `Downloading ${label}…`;
  } else if (s.status === "ready") {
    installStatusEl.textContent = "";
    setInstalled(true);
  } else if (s.status === "error") {
    installStatusEl.textContent = `Install failed: ${s.message ?? "unknown error"}`;
    installBtnEl.disabled = false;
  }
}

const { modelsInstalled } = await api.storage.local.get({ modelsInstalled: false });
updateInstallEstimate();
setInstalled(modelsInstalled === true);
preprocessEl.addEventListener("change", updateInstallEstimate);

installBtnEl.addEventListener("click", () => {
  installBtnEl.disabled = true;
  installStatusEl.textContent = "Starting…";
  api.runtime.sendMessage({ target: "background", type: "install-request" });
});

// Render the preprocessor's current phase during a read — model downloading,
// generating, the last result, or an error.
function renderState(s) {
  if (!s) return;
  if (s.status === "loading") {
    // Downloads happen up front via the install gate, so don't surface a
    // download percentage here; this is just the cached model constructing.
    aiStatusEl.textContent = "";
  } else if (s.status === "generating") {
    aiStatusEl.textContent = "Generating…";
    setBox(aiOriginalEl, "Original text", s.input);
    setBox(aiOutputEl, "Cleaned text", s.output || "");
  } else if (s.status === "result") {
    aiStatusEl.textContent = "";
    setBox(aiOriginalEl, "Original text", s.input);
    setBox(aiOutputEl, "Cleaned text", s.output || "(empty response)");
  } else if (s.status === "error") {
    aiStatusEl.textContent = `Error: ${s.message ?? "failed"}`;
    setBox(aiOriginalEl, "Original text", s.input);
    setBox(aiOutputEl, "Cleaned text", "");
  }
}

// Reflect the last known state (e.g. the output of the most recent read) when
// the popup reopens.
const { preprocessState } = await api.storage.local.get({ preprocessState: null });
renderState(preprocessState);

api.runtime.onMessage.addListener((msg) => {
  if (msg?.target !== "background") return;
  if (msg.type === "preprocessor-state") renderState(msg.state ?? {});
  else if (msg.type === "install-state") renderInstall(msg.state ?? {});
});

document.getElementById("preview").addEventListener("click", () => {
  api.runtime.sendMessage({
    target: "background",
    type: "speak-request",
    text: "Hello! This is Kokoro, reading in your browser, entirely on your own machine. I'm even great at reading complex input like sqrt(5.6 * pi) > 1Hz/s",
    overrides: { voice: voiceEl.value, speed: Number(speedEl.value) },
  });
});

document.getElementById("stop").addEventListener("click", () => {
  api.runtime.sendMessage({ target: "background", type: "stop-request" });
});

// Report the extension's total storage usage (dominated by the cached model,
// held in this origin's Cache Storage and shared across all extension contexts).
function formatBytes(n) {
  if (!n) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}
function refreshStorageUsage() {
  navigator.storage
    ?.estimate?.()
    .then(({ usage }) => {
      storageEl.textContent = `Storage used: ${formatBytes(usage ?? 0)}`;
    })
    .catch(() => {});
}
refreshStorageUsage();
