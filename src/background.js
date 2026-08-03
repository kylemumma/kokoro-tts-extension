// Thin router. Runs as Chrome's MV3 service worker (no DOM!), and is also
// imported into Firefox's background event page by firefox-background.js,
// where the engine shares the page (globalThis.__kokoroEngine is set).
import { voiceNameToId } from "./voices.js";

const api = globalThis.browser ?? globalThis.chrome;

const MENU_READ = "kokoro-read-selection";
const MENU_STOP = "kokoro-stop";
const DEFAULT_SETTINGS = { voice: "af_heart", speed: 1, preprocess: true };

api.runtime.onInstalled.addListener(() => {
  api.contextMenus.create(
    { id: MENU_READ, title: "Read selection with Kokoro", contexts: ["selection"] },
    ignoreMenuError
  );
  api.contextMenus.create(
    { id: MENU_STOP, title: "Stop reading", contexts: ["action"] },
    ignoreMenuError
  );
});

function ignoreMenuError() {
  void api.runtime.lastError;
}

api.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_READ && info.selectionText) {
    requestSpeak(info.selectionText);
    armEscStop(tab?.id);
  } else if (info.menuItemId === MENU_STOP) requestStop();
});

api.commands.onCommand.addListener(async (command) => {
  if (command === "stop-reading") return requestStop();
  if (command !== "read-selection") return;
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  try {
    const results = await api.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: () => String(getSelection()),
    });
    const text = results.map((r) => r?.result ?? "").find((t) => t.trim());
    if (text) {
      requestSpeak(text);
      armEscStop(tab.id);
    }
  } catch {
    // Restricted page (chrome://, addons store, ...) — nothing to read.
  }
});

// Bind an Escape-to-stop listener in the tab we're reading from, reusing the
// same activeTab/scripting grant used to read the selection. The listener is
// idempotent per frame and simply asks the engine to stop — a no-op when idle.
function armEscStop(tabId) {
  if (tabId == null) return;
  api.scripting
    .executeScript({ target: { tabId, allFrames: true }, func: bindEscStop })
    .catch(() => {
      // Restricted page or no host access — Alt+Shift+K / the menu still stop.
    });
}

function bindEscStop() {
  if (window.__kokoroEscBound) return;
  window.__kokoroEscBound = true;
  addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape") return;
      (globalThis.browser ?? globalThis.chrome).runtime
        .sendMessage({ target: "background", type: "stop-request" })
        .catch(() => {});
    },
    true
  );
}

api.runtime.onMessage.addListener((msg) => {
  if (msg?.target !== "background") return;
  if (msg.type === "tts-state") {
    updateBadge(msg.state);
    dispatchTtsEngineEvents(msg.state);
  } else if (msg.type === "speak-request") requestSpeak(msg.text, msg.overrides ?? {});
  else if (msg.type === "stop-request") requestStop();
  else if (msg.type === "preprocessor-state") persistPreprocessorState(msg.state);
  else if (msg.type === "install-request") requestInstall();
  else if (msg.type === "install-state") handleInstallState(msg.state);
});

// The models don't download until the user explicitly installs them. This flag
// (set once an install finishes) gates every read; until it's true, a read just
// opens the popup so the user sees the install prompt instead of downloading
// multiple GB silently.
async function areModelsInstalled() {
  const { modelsInstalled } = await api.storage.local.get({ modelsInstalled: false });
  return modelsInstalled === true;
}

function openInstallUI() {
  // A context-menu/hotkey read is a user gesture, so action.openPopup() is
  // permitted; fall back to the options page (same options.html) if it isn't.
  return Promise.resolve(api.action.openPopup?.()).catch(() => api.runtime.openOptionsPage?.());
}

// Kick off the install in the engine, passing the current cleanup setting so it
// knows whether to also download Gemma.
async function requestInstall() {
  const { preprocess } = await api.storage.sync.get(DEFAULT_SETTINGS);
  sendToEngine({ type: "install", preprocess });
}

// Persist the "installed" flag once the engine reports the install finished, so
// later reads pass the gate. (Firefox reaches this via the hook below; Chrome
// via the install-state message handled in the router above.)
function handleInstallState(state) {
  if (state?.status === "ready") api.storage.local.set({ modelsInstalled: true }).catch(() => {});
}
globalThis.__onInstallState = handleInstallState;

// Persist the preprocessor's latest phase so a freshly-opened popup can reflect
// it. The engine (offscreen document) has no chrome.storage, so it emits state
// and we store it here. On Firefox the engine shares this page and calls the
// hook below directly; on Chrome the state arrives as a message (handled above).
function persistPreprocessorState(state) {
  api.storage.local.set({ preprocessState: state }).catch(() => {});
}
globalThis.__onPreprocessorState = persistPreprocessorState;

// ---- chrome.ttsEngine integration (Chrome only; Firefox has no equivalent) ----
// Registered voices become usable by chrome.tts consumers (Read Aloud-style
// extensions) and by web pages via speechSynthesis.
let nextRequestId = 1;
const ttsClients = new Map(); // requestId -> { sendTtsEvent, started, textLength }

function interruptTtsClients() {
  for (const [id, client] of ttsClients) {
    try {
      client.sendTtsEvent({ type: "interrupted" });
    } catch {}
    ttsClients.delete(id);
  }
}

function dispatchTtsEngineEvents(state) {
  const client = state.requestId != null ? ttsClients.get(state.requestId) : undefined;
  if (!client) return;
  try {
    if (state.status === "speaking" && !client.started) {
      client.started = true;
      client.sendTtsEvent({ type: "start", charIndex: 0 });
    } else if (state.status === "error") {
      client.sendTtsEvent({ type: "error", errorMessage: state.message ?? "synthesis failed" });
      ttsClients.delete(state.requestId);
    } else if (state.status === "idle" && client.started) {
      client.sendTtsEvent({ type: "end", charIndex: client.textLength });
      ttsClients.delete(state.requestId);
    }
  } catch {
    // Client (tab or extension) went away; nothing to report to.
    ttsClients.delete(state.requestId);
  }
}

if (api.ttsEngine) {
  api.ttsEngine.onSpeak.addListener(async (utterance, options, sendTtsEvent) => {
    if (!(await areModelsInstalled())) {
      // External speechSynthesis caller — no popup to show, so surface an error.
      try {
        sendTtsEvent({ type: "error", errorMessage: "Kokoro models are not installed. Open the extension to install them." });
      } catch {}
      return;
    }
    interruptTtsClients();
    const requestId = nextRequestId++;
    ttsClients.set(requestId, { sendTtsEvent, started: false, textLength: utterance.length });
    const voice = voiceNameToId(options.voiceName);
    const speed = Math.min(2, Math.max(0.5, options.rate ?? 1));
    sendToEngine({ type: "speak", text: utterance, voice, speed, requestId });
  });
  api.ttsEngine.onStop.addListener(() => {
    interruptTtsClients();
    requestStop();
  });
  api.ttsEngine.onPause.addListener(() => sendToEngine({ type: "pause" }, { createIfMissing: false }));
  api.ttsEngine.onResume.addListener(() => sendToEngine({ type: "resume" }, { createIfMissing: false }));
}

// Firefox: engine state updates arrive via direct call, not messaging.
globalThis.__onTtsState = updateBadge;

function updateBadge(state) {
  let text = "";
  if (state.status === "loading" || state.status === "synthesizing") text = "…";
  else if (state.speaking) text = "▶";
  else if (state.status === "error") text = "!";
  api.action.setBadgeText({ text });
  api.action.setBadgeBackgroundColor({ color: state.status === "error" ? "#c0392b" : "#7c5cff" });
}

async function requestSpeak(text, overrides = {}) {
  if (!text?.trim()) return;
  if (!(await areModelsInstalled())) return openInstallUI(); // show the install prompt, don't read
  interruptTtsClients(); // a menu/shortcut speak supersedes any chrome.tts utterance
  const settings = await api.storage.sync.get(DEFAULT_SETTINGS);
  sendToEngine({ type: "speak", text, ...settings, ...overrides });
}

function requestStop() {
  // Don't spin up an offscreen document just to tell it to stop.
  sendToEngine({ type: "stop" }, { createIfMissing: false });
}

async function sendToEngine(msg, { createIfMissing = true } = {}) {
  if (globalThis.__kokoroEngine) {
    globalThis.__kokoroEngine.handle(msg);
    return;
  }
  const exists = await hasOffscreenDocument();
  if (!exists) {
    if (!createIfMissing) {
      updateBadge({ speaking: false, status: "idle" });
      return;
    }
    await createOffscreenDocument();
  }
  api.runtime
    .sendMessage({ ...msg, target: "engine" })
    .catch((e) => console.error("Kokoro: failed to reach TTS engine", e));
}

async function hasOffscreenDocument() {
  const contexts = await api.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  return contexts.length > 0;
}

let offscreenCreating = null;
function createOffscreenDocument() {
  offscreenCreating ??= api.offscreen
    .createDocument({
      url: "offscreen.html",
      reasons: ["AUDIO_PLAYBACK", "WORKERS"],
      justification: "Runs the Kokoro text-to-speech model and plays the generated audio.",
    })
    .catch((e) => {
      // Lost a creation race — the document exists, which is all we need.
      if (!String(e?.message ?? e).includes("single offscreen")) throw e;
    })
    .finally(() => {
      offscreenCreating = null;
    });
  return offscreenCreating;
}
