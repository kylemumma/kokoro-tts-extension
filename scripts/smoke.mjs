// Boots the built extension in headless Chrome and verifies:
//  1. the MV3 service worker registers and runs without errors
//  2. the options page loads and its script executes
//  3. the service worker can create the offscreen engine document
// Usage: node scripts/smoke.mjs
import puppeteer from "puppeteer-core";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dist = path.join(root, "dist");
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "kokoro-smoke-"));

// Branded Chrome 137+ dropped --load-extension; use Chrome for Testing.
// Install with: npx @puppeteer/browsers install chrome@stable --path .browser-cache
const cacheDir = path.join(root, ".browser-cache", "chrome");
const cftBuild = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).find((d) => d.startsWith("mac_")) : null;
if (!cftBuild) {
  console.error("Chrome for Testing not found — run: npx @puppeteer/browsers install chrome@stable --path .browser-cache");
  process.exit(1);
}
const executablePath = path.join(
  cacheDir, cftBuild, "chrome-mac-arm64",
  "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"
);

const browser = await puppeteer.launch({
  executablePath,
  headless: "new",
  userDataDir: profile,
  args: [
    `--disable-extensions-except=${dist}`,
    `--load-extension=${dist}`,
    "--no-first-run",
  ],
});

let failed = false;
const fail = (msg) => {
  console.error("FAIL:", msg);
  failed = true;
};

try {
  // 1. Service worker registers.
  const swTarget = await browser
    .waitForTarget((t) => t.type() === "service_worker" && t.url().includes("background.js"), {
      timeout: 15000,
    })
    .catch(() => null);
  if (!swTarget) throw new Error("service worker never registered — manifest or background.js rejected");
  console.log("OK: service worker registered:", swTarget.url());
  const extensionId = new URL(swTarget.url()).host;

  const worker = await swTarget.worker();
  const manifestName = await worker.evaluate(() => chrome.runtime.getManifest().name);
  if (manifestName !== "Kokoro TTS") fail(`unexpected manifest name: ${manifestName}`);
  else console.log("OK: service worker evaluates, manifest name:", manifestName);

  // 2. Options page runs without errors.
  const page = await browser.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error") pageErrors.push(m.text());
  });
  await page.goto(`chrome-extension://${extensionId}/options.html`, { waitUntil: "networkidle0" });
  const voiceCount = await page.$eval("#voice", (el) => el.options.length);
  if (voiceCount < 5) fail(`options page voice list not populated (${voiceCount} entries)`);
  else console.log(`OK: options page loaded, ${voiceCount} voices listed`);
  if (pageErrors.length) fail(`options page errors: ${pageErrors.join(" | ")}`);

  // 3. Offscreen engine document can be created (engine.js parses + runs in it).
  await worker.evaluate(async () => {
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["AUDIO_PLAYBACK", "WORKERS"],
      justification: "smoke test",
    });
  });
  const offscreenTarget = await browser
    .waitForTarget((t) => t.url().includes("offscreen.html"), { timeout: 10000 })
    .catch(() => null);
  if (!offscreenTarget) {
    fail("offscreen document did not appear");
  } else {
    // Offscreen targets have no puppeteer page handle; use raw CDP.
    const cdp = await offscreenTarget.createCDPSession();
    let engineReady = false;
    for (let i = 0; i < 10 && !engineReady; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const { result } = await cdp.send("Runtime.evaluate", {
        expression: "Boolean(globalThis.__kokoroEngine)",
        returnByValue: true,
      });
      engineReady = result.value === true;
    }
    if (!engineReady) fail("engine.js did not register __kokoroEngine in the offscreen document");
    else console.log("OK: offscreen document created, engine registered");

    // 4. End-to-end routing: a speak request must flip the badge to "…"
    // (model loading) — proves options → router → offscreen → state → badge
    // round trip. Sent from the options page: runtime messages are never
    // delivered to their own sender, so the worker can't message itself.
    await page.evaluate(() =>
      chrome.runtime.sendMessage({ target: "background", type: "speak-request", text: "Hello world." })
    );
    let badge = "";
    for (let i = 0; i < 30 && !badge; i++) {
      await new Promise((r) => setTimeout(r, 500));
      badge = await worker.evaluate(() => chrome.action.getBadgeText({}));
    }
    if (!badge) fail("badge never changed after speak request — state pipeline broken");
    else console.log(`OK: speak request flowed through, badge shows "${badge}"`);
  }

  // 5. ttsEngine registration: our voices must be visible to chrome.tts...
  const ttsVoices = await worker.evaluate(() => chrome.tts.getVoices());
  const kokoroTts = ttsVoices.filter((v) => v.voiceName?.startsWith("Kokoro "));
  if (kokoroTts.length !== 13) {
    fail(`chrome.tts.getVoices lists ${kokoroTts.length} Kokoro voices, expected 13`);
  } else console.log("OK: 13 Kokoro voices registered with chrome.tts");

  // ...and to web pages via the Web Speech API (checked from the options page).
  const webSpeechCount = await page.evaluate(async () => {
    for (let i = 0; i < 20; i++) {
      const voices = speechSynthesis.getVoices();
      if (voices.length) return voices.filter((v) => v.name.startsWith("Kokoro ")).length;
      await new Promise((r) => setTimeout(r, 250));
    }
    return 0;
  });
  if (webSpeechCount !== 13) {
    fail(`speechSynthesis.getVoices lists ${webSpeechCount} Kokoro voices, expected 13`);
  } else console.log("OK: 13 Kokoro voices visible to the Web Speech API");

  console.log(failed ? "SMOKE TEST FAILED" : "SMOKE TEST PASSED");
} finally {
  await browser.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
