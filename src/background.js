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
    maybePreprocess(info.selectionText);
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
      maybePreprocess(text);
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
  else if (msg.type === "load-preprocessor-request") sendToEngine({ type: "load-preprocessor" });
  else if (msg.type === "preprocess-test-request") sendToEngine({ type: "preprocess-test", text: msg.text });
});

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
  api.ttsEngine.onSpeak.addListener((utterance, options, sendTtsEvent) => {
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
  interruptTtsClients(); // a menu/shortcut speak supersedes any chrome.tts utterance
  const settings = await api.storage.sync.get(DEFAULT_SETTINGS);
  sendToEngine({ type: "speak", text, ...settings, ...overrides });
}

function requestStop() {
  // Don't spin up an offscreen document just to tell it to stop.
  sendToEngine({ type: "stop" }, { createIfMissing: false });
}

// When the "AI text cleanup" toggle is on, also run the read text through Gemma.
// The result is stored so the popup can show it; Kokoro still speaks the original.
async function maybePreprocess(text) {
  if (!text?.trim()) return;
  const { preprocess } = await api.storage.sync.get({ preprocess: true });
  if (!preprocess) return;
  sendToEngine({ type: "preprocess-run", text });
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
