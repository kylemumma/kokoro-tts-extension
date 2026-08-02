import { VOICES } from "./voices.js";

const api = globalThis.browser ?? globalThis.chrome;

const DEFAULT_SETTINGS = { voice: "af_heart", speed: 1 };

const voiceEl = document.getElementById("voice");
const speedEl = document.getElementById("speed");
const speedValueEl = document.getElementById("speed-value");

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

function save() {
  speedValueEl.textContent = Number(speedEl.value).toFixed(1);
  api.storage.sync.set({ voice: voiceEl.value, speed: Number(speedEl.value) });
}
voiceEl.addEventListener("change", save);
speedEl.addEventListener("input", save);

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
