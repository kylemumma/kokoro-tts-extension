// Gemma text preprocessor — runs in the same DOM-capable context as the Kokoro
// engine (Chrome's offscreen document / Firefox's background event page), which
// is where WebGPU is available. When enabled, each read runs its text through
// the normalizer first and Kokoro speaks the normalized output.
import {
  AutoTokenizer,
  Gemma4ForCausalLM,
  TextStreamer,
  InterruptableStoppingCriteria,
  env,
} from "@huggingface/transformers";

const api = globalThis.browser ?? globalThis.chrome;

// Gemma4ForCausalLM pulls just the decoder + token embeddings (~3.1 GB at q4f16)
// and skips the vision/audio encoders. We use the standard repo, not the
// qat-mobile one: qat-mobile ships only 2-bit (q2f16) weights, and
// onnxruntime-web's WebGPU backend only implements 4-bit/8-bit block quant.
const MODEL_ID = "onnx-community/gemma-4-E2B-it-ONNX";
const DTYPE = "q4f16"; // 4-bit weights + fp16 activations; smallest WebGPU-compatible build

const SYSTEM_PROMPT =
  "You are a text-to-speech normalizer. Rewrite the user's text so it can be read " +
  "aloud naturally. Output ONLY the normalized text — no preamble, notes, or " +
  "explanation. Your output will go directly into TTS in place of the original user " +
  "input. Example Input: All electromagnetic waves travel at the speed of light, " +
  "which is about 3e8 m/s, at least when traveling through air or a vacuum. Example " +
  "Output: All electromagnetic waves travel at the speed of light, which is about 3 " +
  "times 10 to the 8 meters per second, at least when traveling through air or a vacuum.";

// This is a *separate* transformers instance from the one kokoro-js bundles, so
// it has its own env singleton. transformers v4 otherwise defaults ORT's wasm +
// its dynamically-imported .mjs loader to the jsdelivr CDN, which MV3 blocks
// ("no available backend found") — pin both to our second bundled ORT copy. It
// reads env.backends.onnx.wasm.wasmPaths as an { mjs, wasm } object, and uses the
// asyncify build everywhere except Safari.
{
  const base = api.runtime.getURL("ort-gemma/");
  const isSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);
  const variant = isSafari ? "" : ".asyncify";
  env.backends.onnx.wasm.wasmPaths = {
    mjs: `${base}ort-wasm-simd-threaded${variant}.mjs`,
    wasm: `${base}ort-wasm-simd-threaded${variant}.wasm`,
  };
}

let loadPromise = null;

function emitState(state) {
  // Firefox: the router shares this page — deliver via a direct hook.
  try {
    globalThis.__onPreprocessorState?.(state);
  } catch {}
  // Chrome: reaches the (open) popup and the service worker, which persists it.
  // (The offscreen document has no chrome.storage, so it can't persist directly.)
  api.runtime
    .sendMessage({ target: "background", type: "preprocessor-state", state })
    .catch(() => {});
}

// Idempotent model load, mirroring getTTS() in engine.js. The model is split
// across several files that download concurrently, so aggregate their bytes into
// one overall percentage instead of reporting whichever file reported last.
// `onProgress` (optional) receives the aggregate download percentage — the
// install flow uses it to report Gemma's progress on the install channel. Only
// honoured on the first call that triggers the download (the load is cached).
function load(onProgress) {
  if (!loadPromise) {
    const bytesByFile = new Map(); // file -> { loaded, total }
    emitState({ status: "loading", progress: 0 });
    loadPromise = (async () => {
      const tokenizer = await AutoTokenizer.from_pretrained(MODEL_ID);
      const model = await Gemma4ForCausalLM.from_pretrained(MODEL_ID, {
        device: "webgpu",
        dtype: DTYPE,
        progress_callback: (p) => {
          if (p.status !== "progress" || p.total == null) return;
          bytesByFile.set(p.file, { loaded: p.loaded ?? 0, total: p.total });
          let loaded = 0;
          let total = 0;
          for (const b of bytesByFile.values()) {
            loaded += b.loaded;
            total += b.total;
          }
          if (total > 0) {
            const progress = Math.floor((loaded / total) * 100);
            emitState({ status: "loading", progress });
            onProgress?.(progress);
          }
        },
      });
      return { tokenizer, model };
    })().catch((e) => {
      loadPromise = null;
      throw e;
    });
  }
  return loadPromise;
}

// Download + cache the model without generating anything — used by the popup's
// explicit "Install models" action. Resolves once the model is ready; forwards
// download percentages to onProgress.
export function loadModel(onProgress) {
  return load(onProgress);
}

// Build the chat-templated model inputs for a piece of text.
function buildInputs(tokenizer, text) {
  try {
    return tokenizer.apply_chat_template(
      [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: text },
      ],
      { add_generation_prompt: true, return_dict: true }
    );
  } catch {
    // Some Gemma chat templates reject a standalone system role — fold the
    // instructions into the user turn instead.
    return tokenizer.apply_chat_template(
      [{ role: "user", content: `${SYSTEM_PROMPT}\n\n${text}` }],
      { add_generation_prompt: true, return_dict: true }
    );
  }
}

// The stopping criterion for the generation currently in flight, so a stop /
// superseding read can halt Gemma mid-stream instead of letting it run to the
// end on the GPU. Only one generation runs at a time (engine is session-gated).
let currentStopper = null;

// Stream the normalized text for `text`, invoking onChunk with each decoded
// piece as the model produces it — so Kokoro can start speaking the first
// sentence before the whole passage is generated. Surfaces progress/result to
// the popup and resolves with the full normalized string. Throws on failure;
// the caller falls back to the original text so TTS always has input.
export async function normalizeInto(text, onChunk) {
  const { tokenizer, model } = await load();
  const inputs = buildInputs(tokenizer, text);
  emitState({ status: "generating", input: text });
  let output = "";
  const streamer = new TextStreamer(tokenizer, {
    skip_prompt: true, // don't replay the prompt tokens
    skip_special_tokens: true, // don't emit <end_of_turn> etc.
    callback_function: (piece) => {
      output += piece;
      onChunk(piece);
      emitState({ status: "generating", input: text, output });
    },
  });
  const stopper = new InterruptableStoppingCriteria();
  currentStopper = stopper;
  const start = performance.now();
  try {
    // do_sample: false is greedy decoding — deterministic, equivalent to temp 0.
    await model.generate({
      ...inputs,
      streamer,
      stopping_criteria: stopper,
      max_new_tokens: 512,
      do_sample: false,
    });
  } finally {
    if (currentStopper === stopper) currentStopper = null;
  }
  const ms = Math.round(performance.now() - start);
  const trimmed = output.trim();
  console.log(`Kokoro preprocessor: normalized in ${ms}ms:`, trimmed);
  emitState({ status: "result", input: text, output: trimmed, ms });
  return trimmed;
}

// Halt any in-flight normalization (user stopped, or a new read superseded it).
export function stopNormalize() {
  currentStopper?.interrupt();
}
