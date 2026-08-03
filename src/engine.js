// TTS engine — must run in a DOM-capable context: Chrome's offscreen document,
// or Firefox's background event page (imported by firefox-background.js).
import { KokoroTTS, TextSplitterStream, env } from "kokoro-js";
import { normalizeInto, stopNormalize, loadModel } from "./preprocessor.js";

const api = globalThis.browser ?? globalThis.chrome;

const MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";

// MV3 forbids remote code: point onnxruntime at the .wasm/.mjs files bundled
// with the extension instead of its CDN default.
env.wasmPaths = api.runtime.getURL("ort/");

let ttsPromise = null;
let session = 0;

let audioCtx = null;
let nextTime = 0;
let userPaused = false;
const activeSources = new Set();

function emitState(state) {
  // Firefox: the router lives in this same page — runtime messages are never
  // delivered to their own sender, so use a direct hook.
  try {
    globalThis.__onTtsState?.(state);
  } catch {}
  // Chrome: wake the service worker so it can update the badge.
  api.runtime.sendMessage({ target: "background", type: "tts-state", state }).catch(() => {});
}

// Progress/result of an explicit "Install models" action. Same dual dispatch as
// emitState: a direct hook for Firefox (shared page), plus a broadcast the open
// popup receives and the service worker persists the completion flag from.
function emitInstall(state) {
  try {
    globalThis.__onInstallState?.(state);
  } catch {}
  api.runtime.sendMessage({ target: "background", type: "install-state", state }).catch(() => {});
}

// `onProgress` (optional) receives the download percentage — the explicit
// install flow uses it to report Kokoro's progress on the install channel. The
// model load itself is cached in ttsPromise, so onProgress is only honoured on
// the first call that actually triggers the download.
function getTTS(onProgress) {
  if (!ttsPromise) {
    const device = navigator.gpu ? "webgpu" : "wasm";
    const dtype = device === "webgpu" ? "fp32" : "q8";
    console.log(`Kokoro: loading model (device=${device}, dtype=${dtype})`);
    emitState({ speaking: false, status: "loading" });
    ttsPromise = KokoroTTS.from_pretrained(MODEL_ID, {
      device,
      dtype,
      progress_callback: (p) => {
        if (p.status === "progress" && p.file?.endsWith(".onnx")) {
          const progress = Math.round(p.progress ?? 0);
          emitState({ speaking: false, status: "loading", progress });
          onProgress?.(progress);
        }
      },
    }).catch((e) => {
      ttsPromise = null;
      throw e;
    });
  }
  return ttsPromise;
}

function schedule(raw, onEnded) {
  if (!audioCtx) audioCtx = new AudioContext({ sampleRate: raw.sampling_rate });
  // Un-suspend (autoplay policy) — but never override an explicit user pause.
  if (audioCtx.state === "suspended" && !userPaused) audioCtx.resume();
  const data = raw.audio instanceof Float32Array ? raw.audio : new Float32Array(raw.audio);
  const buffer = audioCtx.createBuffer(1, data.length, raw.sampling_rate);
  buffer.copyToChannel(data, 0);
  const source = audioCtx.createBufferSource();
  source.buffer = buffer;
  source.connect(audioCtx.destination);
  const startAt = Math.max(audioCtx.currentTime + 0.05, nextTime);
  source.start(startAt);
  nextTime = startAt + buffer.duration;
  activeSources.add(source);
  source.onended = () => {
    activeSources.delete(source);
    onEnded();
  };
}

function stopPlayback() {
  for (const source of activeSources) {
    try {
      source.stop();
    } catch {}
  }
  activeSources.clear();
  nextTime = 0;
}

async function speak({ text, voice = "af_heart", speed = 1, requestId, preprocess = false }) {
  text = (text ?? "").trim();
  if (!text) return;
  const id = ++session;
  stopNormalize(); // halt any generation left over from a superseded read
  stopPlayback();
  userPaused = false; // a new utterance clears any lingering pause
  if (audioCtx?.state === "suspended") audioCtx.resume();

  // Kokoro consumes this stream sentence-by-sentence as text arrives, so it can
  // start speaking before the producer below has finished.
  const splitter = new TextSplitterStream();

  // Producer: when cleanup is enabled, Gemma streams its normalized text into
  // the splitter piece by piece; otherwise the original text goes straight in.
  let pump = Promise.resolve();
  if (preprocess) {
    emitState({ speaking: false, status: "synthesizing", requestId });
    let pushed = false;
    pump = normalizeInto(text, (chunk) => {
      if (id === session) {
        splitter.push(chunk);
        pushed = true;
      }
    })
      .catch((e) => {
        // Model failed — fall back to speaking the original text so the read
        // still happens (unless something was already streamed out).
        console.error("Kokoro preprocessor: normalization failed, using original text", e);
        if (id === session && !pushed) splitter.push(text);
      })
      .finally(() => {
        if (id === session) splitter.close();
      });
  } else {
    splitter.push(text);
    splitter.close();
  }

  let tts;
  try {
    tts = await getTTS();
  } catch (e) {
    console.error("Kokoro: model failed to load", e);
    emitState({ speaking: false, status: "error", message: String(e?.message ?? e), requestId });
    stopNormalize();
    return;
  }
  if (id !== session) return;

  emitState({ speaking: true, status: "synthesizing", requestId });

  let streamDone = false;
  const maybeIdle = () => {
    if (id === session && streamDone && activeSources.size === 0) {
      emitState({ speaking: false, status: "idle", requestId });
    }
  };

  try {
    for await (const { audio } of tts.stream(splitter, { voice, speed })) {
      if (id !== session) return;
      schedule(audio, maybeIdle);
      emitState({ speaking: true, status: "speaking", requestId });
    }
  } catch (e) {
    if (id === session) {
      console.error("Kokoro: synthesis failed", e);
      emitState({ speaking: false, status: "error", message: String(e?.message ?? e), requestId });
    }
    return;
  }
  streamDone = true;
  maybeIdle();
  await pump; // surface any late producer error once playback is scheduled
}

// Explicit "Install models" action from the popup: download + cache Kokoro
// (always) and Gemma (only when WebGPU is present and cleanup is enabled), so
// nothing downloads silently on a later read. Reports progress + completion on
// the install channel; the service worker persists the "installed" flag on ready.
async function install({ preprocess = false } = {}) {
  try {
    emitInstall({ status: "downloading", phase: "speech", progress: 0 });
    await getTTS((progress) => emitInstall({ status: "downloading", phase: "speech", progress }));
    if (preprocess && navigator.gpu) {
      emitInstall({ status: "downloading", phase: "cleanup", progress: 0 });
      await loadModel((progress) => emitInstall({ status: "downloading", phase: "cleanup", progress }));
    }
    emitInstall({ status: "ready" });
  } catch (e) {
    console.error("Kokoro: model install failed", e);
    emitInstall({ status: "error", message: String(e?.message ?? e) });
  }
}

function stop() {
  session++;
  stopNormalize();
  stopPlayback();
  userPaused = false;
  audioCtx?.resume();
  emitState({ speaking: false, status: "idle" });
}

function handle(msg) {
  if (msg.type === "speak") speak(msg);
  else if (msg.type === "install") install(msg);
  else if (msg.type === "stop") stop();
  else if (msg.type === "pause") {
    userPaused = true;
    audioCtx?.suspend();
  } else if (msg.type === "resume") {
    userPaused = false;
    audioCtx?.resume();
  }
}

// Firefox path: the router calls the engine directly through this global.
globalThis.__kokoroEngine = { handle };

// Chrome path: the service worker reaches the offscreen document via messaging.
api.runtime.onMessage.addListener((msg) => {
  if (msg?.target === "engine") handle(msg);
});
