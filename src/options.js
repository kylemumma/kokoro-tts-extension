import { VOICES } from "./voices.js";

const api = globalThis.browser ?? globalThis.chrome;

const DEFAULT_SETTINGS = { voice: "af_heart", speed: 1, preprocess: true };

const voiceEl = document.getElementById("voice");
const speedEl = document.getElementById("speed");
const speedValueEl = document.getElementById("speed-value");
const preprocessEl = document.getElementById("preprocess");
const preprocessNoteEl = document.getElementById("preprocess-note");
const loadAiEl = document.getElementById("load-ai");
const aiStatusEl = document.getElementById("ai-status");
const aiInputEl = document.getElementById("ai-input");
const aiSendEl = document.getElementById("ai-send");
const aiOutputEl = document.getElementById("ai-output");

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
  loadAiEl.disabled = true;
  aiSendEl.disabled = true;
  aiInputEl.disabled = true;
  preprocessNoteEl.textContent = "Unavailable: this browser has no WebGPU support.";
  if (settings.preprocess) api.storage.sync.set({ preprocess: false });
}

// Render the preprocessor's current phase — model loading/ready, a read
// generating, the last result, or an error. Used both for live updates and for
// the state persisted across popup opens.
function renderState(s) {
  if (!s) return;
  if (s.status === "loading") {
    aiStatusEl.textContent = s.progress != null ? `Downloading… ${s.progress}%` : "Loading…";
  } else if (s.status === "testing") {
    aiStatusEl.textContent = "Testing model…";
  } else if (s.status === "generating") {
    aiStatusEl.textContent = "Generating…";
  } else if (s.status === "ready") {
    aiStatusEl.textContent = "Ready ✓";
    loadAiEl.disabled = !hasWebGPU;
    aiSendEl.disabled = !hasWebGPU;
  } else if (s.status === "result") {
    aiStatusEl.textContent = s.ms != null ? `Done (${s.ms}ms)` : "Done";
    aiOutputEl.textContent = s.output || "(empty response)";
    loadAiEl.disabled = !hasWebGPU;
    aiSendEl.disabled = !hasWebGPU;
  } else if (s.status === "error") {
    aiStatusEl.textContent = `Error: ${s.message ?? "failed"}`;
    aiOutputEl.textContent = "";
    loadAiEl.disabled = false;
    aiSendEl.disabled = !hasWebGPU;
  }
}

// Reflect the last known state (e.g. that the model is already loaded, or the
// output of a highlight-and-read) whenever the popup reopens.
const { preprocessState } = await api.storage.local.get({ preprocessState: null });
renderState(preprocessState);

// Temporary: prove the model downloads and generates. Repurposed when the
// preprocessing behavior is wired into reads.
loadAiEl.addEventListener("click", () => {
  aiStatusEl.textContent = "Loading…";
  loadAiEl.disabled = true;
  api.runtime.sendMessage({ target: "background", type: "load-preprocessor-request" });
});

// Send an arbitrary message to the model and show its response. Triggers a
// download+load first if the model isn't ready yet.
function sendTestMessage() {
  const text = aiInputEl.value.trim();
  if (!text) return;
  aiOutputEl.textContent = "";
  aiStatusEl.textContent = "Generating…";
  aiSendEl.disabled = true;
  api.runtime.sendMessage({ target: "background", type: "preprocess-test-request", text });
}
aiSendEl.addEventListener("click", sendTestMessage);
aiInputEl.addEventListener("keydown", (e) => {
  // Enter sends; Shift+Enter inserts a newline.
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendTestMessage();
  }
});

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
