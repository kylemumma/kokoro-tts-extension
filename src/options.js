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

// Render the preprocessor's current phase during a read — model downloading,
// generating, the last result, or an error.
function renderState(s) {
  if (!s) return;
  if (s.status === "loading") {
    aiStatusEl.textContent = s.progress != null ? `Downloading… ${s.progress}%` : "Loading…";
  } else if (s.status === "generating") {
    aiStatusEl.textContent = "Generating…";
    setBox(aiOriginalEl, "Original text", s.input);
    setBox(aiOutputEl, "Cleaned text", "");
  } else if (s.status === "result") {
    aiStatusEl.textContent = s.ms != null ? `Done (${s.ms}ms)` : "Done";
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
  if (msg?.target !== "background" || msg.type !== "preprocessor-state") return;
  renderState(msg.state ?? {});
});

document.getElementById("preview").addEventListener("click", () => {
  api.runtime.sendMessage({
    target: "background",
    type: "speak-request",
    text: "Hello! This is Kokoro, reading in your browser, entirely on your own machine.",
    overrides: { voice: voiceEl.value, speed: Number(speedEl.value) },
  });
});

document.getElementById("stop").addEventListener("click", () => {
  api.runtime.sendMessage({ target: "background", type: "stop-request" });
});
