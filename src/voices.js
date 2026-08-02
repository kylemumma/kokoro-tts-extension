// Single source of truth for the voices we expose. `name` is the public
// chrome.ttsEngine voice_name and MUST stay in sync with the "tts_engine"
// block in static/manifest.json; `label` is the options-page display text.
export const VOICES = [
  { id: "af_heart", name: "Kokoro Heart (US English)", label: "Heart — US female (best)", lang: "en-US" },
  { id: "af_bella", name: "Kokoro Bella (US English)", label: "Bella — US female", lang: "en-US" },
  { id: "af_nicole", name: "Kokoro Nicole (US English)", label: "Nicole — US female (soft)", lang: "en-US" },
  { id: "af_aoede", name: "Kokoro Aoede (US English)", label: "Aoede — US female", lang: "en-US" },
  { id: "af_kore", name: "Kokoro Kore (US English)", label: "Kore — US female", lang: "en-US" },
  { id: "af_sarah", name: "Kokoro Sarah (US English)", label: "Sarah — US female", lang: "en-US" },
  { id: "am_fenrir", name: "Kokoro Fenrir (US English)", label: "Fenrir — US male", lang: "en-US" },
  { id: "am_michael", name: "Kokoro Michael (US English)", label: "Michael — US male", lang: "en-US" },
  { id: "am_puck", name: "Kokoro Puck (US English)", label: "Puck — US male", lang: "en-US" },
  { id: "bf_emma", name: "Kokoro Emma (UK English)", label: "Emma — UK female", lang: "en-GB" },
  { id: "bf_isabella", name: "Kokoro Isabella (UK English)", label: "Isabella — UK female", lang: "en-GB" },
  { id: "bm_george", name: "Kokoro George (UK English)", label: "George — UK male", lang: "en-GB" },
  { id: "bm_fable", name: "Kokoro Fable (UK English)", label: "Fable — UK male", lang: "en-GB" },
];

export function voiceNameToId(voiceName) {
  return VOICES.find((v) => v.name === voiceName)?.id ?? "af_heart";
}
