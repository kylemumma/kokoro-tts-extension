// Gemma text preprocessor — runs in the same DOM-capable context as the Kokoro
// engine (Chrome's offscreen document / Firefox's background event page), which
// is where WebGPU is available. A highlight-and-read runs the selection through
// the normalizer and stores the result for the popup to show; Kokoro still
// speaks the original text (feeding the normalized output to TTS comes later).
import { AutoTokenizer, Gemma4ForCausalLM, env } from "@huggingface/transformers";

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
function load() {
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
          if (total > 0) emitState({ status: "loading", progress: Math.floor((loaded / total) * 100) });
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

// Runs the model on `text` and returns the generated string. Behavior wiring
// (system prompt, feeding output to Kokoro) comes in the next increment; for now
// this is exercised only by the verify path.
async function generate(text, { maxNewTokens = 64 } = {}) {
  const { tokenizer, model } = await load();
  let inputs;
  try {
    inputs = tokenizer.apply_chat_template(
      [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: text },
      ],
      { add_generation_prompt: true, return_dict: true }
    );
  } catch {
    // Some Gemma chat templates reject a standalone system role — fold the
    // instructions into the user turn instead.
    inputs = tokenizer.apply_chat_template(
      [{ role: "user", content: `${SYSTEM_PROMPT}\n\n${text}` }],
      { add_generation_prompt: true, return_dict: true }
    );
  }
  // do_sample: false is greedy decoding — deterministic, equivalent to temperature 0.
  const output = await model.generate({ ...inputs, max_new_tokens: maxNewTokens, do_sample: false });
  const promptLen = inputs.input_ids.dims.at(-1);
  let tokens = output;
  try {
    tokens = output.slice(null, [promptLen, null]); // strip the prompt, keep new tokens
  } catch {
    // Slice shape mismatch — fall back to decoding the full sequence.
  }
  const [decoded] = tokenizer.batch_decode(tokens, { skip_special_tokens: true });
  return decoded ?? "";
}

// Delegated from engine.js's handle() so it works on both Chrome's messaging
// path and Firefox's direct-call path.
export async function handlePreprocessor(msg) {
  if (msg.type === "load-preprocessor") return loadAndTest();
  if (msg.type === "preprocess-test") return runOnce(msg.text);
}

// Normalize text for speech, surfacing progress/result to the popup. Returns the
// normalized text, or the original if the model fails so TTS always has input.
export async function normalize(text) {
  if (!text?.trim()) return text;
  try {
    emitState({ status: "generating", input: text });
    const start = performance.now();
    const output = (await generate(text, { maxNewTokens: 512 })).trim();
    const ms = Math.round(performance.now() - start);
    console.log(`Kokoro preprocessor: normalized in ${ms}ms:`, output);
    emitState({ status: "result", input: text, output, ms });
    return output || text;
  } catch (e) {
    console.error("Kokoro preprocessor: normalization failed, using original text", e);
    emitState({ status: "error", input: text, message: String(e?.message ?? e) });
    return text;
  }
}

async function loadAndTest() {
  try {
    await load();
    // Downloads are done but WebGPU init + first inference are silent and slow —
    // surface a distinct phase so the UI doesn't look stuck at 100%.
    emitState({ status: "testing" });
    const start = performance.now();
    const sample = await generate("Hello, are you working?", { maxNewTokens: 24 });
    const ms = Math.round(performance.now() - start);
    console.log(`Kokoro preprocessor: model ready. Test generation (${ms}ms):`, sample);
    emitState({ status: "ready", sample });
  } catch (e) {
    console.error("Kokoro preprocessor: load/generate failed", e);
    emitState({ status: "error", message: String(e?.message ?? e) });
  }
}

async function runOnce(text) {
  if (!text?.trim()) return;
  try {
    emitState({ status: "generating", input: text });
    const start = performance.now();
    const output = await generate(text, { maxNewTokens: 512 });
    const ms = Math.round(performance.now() - start);
    console.log(`Kokoro preprocessor: generated in ${ms}ms:`, output);
    emitState({ status: "result", input: text, output, ms });
  } catch (e) {
    console.error("Kokoro preprocessor: generation failed", e);
    emitState({ status: "error", input: text, message: String(e?.message ?? e) });
  }
}

export { load, generate };
