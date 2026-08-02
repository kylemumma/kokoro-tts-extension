// One-off deep check: waits for a real synthesis to start playing (badge "▶"),
// which requires the full model download + phonemizer + ONNX inference to work.
import puppeteer from "puppeteer-core";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dist = path.join(root, "dist");
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "kokoro-synth-"));
const cacheDir = path.join(root, ".browser-cache", "chrome");
const cftBuild = fs.readdirSync(cacheDir).find((d) => d.startsWith("mac_"));
const executablePath = path.join(cacheDir, cftBuild, "chrome-mac-arm64",
  "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing");

const browser = await puppeteer.launch({
  executablePath, headless: true, userDataDir: profile,
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, "--no-first-run"],
});
try {
  const swTarget = await browser.waitForTarget((t) => t.type() === "service_worker", { timeout: 15000 });
  const worker = await swTarget.worker();
  const extensionId = new URL(swTarget.url()).host;
  const page = await browser.newPage();
  await page.goto(`chrome-extension://${extensionId}/options.html`, { waitUntil: "networkidle0" });

  // Log which device the engine picks + any engine console output.
  const offscreenPromise = browser.waitForTarget((t) => t.url().includes("offscreen.html"), { timeout: 15000 });
  await page.evaluate(() =>
    chrome.runtime.sendMessage({ target: "background", type: "speak-request", text: "Hello! Kokoro is working." })
  );
  const cdp = await (await offscreenPromise).createCDPSession();
  await cdp.send("Runtime.enable");
  cdp.on("Runtime.consoleAPICalled", (e) => {
    console.log("[engine]", e.args.map((a) => a.value ?? a.description ?? "").join(" "));
  });

  let last = "";
  const deadline = Date.now() + 8 * 60 * 1000;
  while (Date.now() < deadline) {
    const badge = await worker.evaluate(() => chrome.action.getBadgeText({}));
    if (badge !== last) { console.log(`badge: "${badge}"`); last = badge; }
    if (badge === "▶") { console.log("SYNTHESIS OK — audio is playing"); process.exitCode = 0; break; }
    if (badge === "!") { console.log("ENGINE ERROR"); process.exitCode = 1; break; }
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (last !== "▶" && last !== "!") { console.log("TIMED OUT waiting for playback"); process.exitCode = 1; }

  // Second stage: exercise the chrome.ttsEngine path end-to-end. The model is
  // already loaded from the stage above, so this should be quick.
  if (process.exitCode === 0) {
    const events = await worker.evaluate(
      () =>
        new Promise((resolve) => {
          const seen = [];
          const timer = setTimeout(() => resolve(seen), 90_000);
          chrome.tts.speak("Testing the Kokoro T T S engine registration.", {
            voiceName: "Kokoro Heart (US English)",
            onEvent: (e) => {
              seen.push(e.type);
              if (["end", "error", "interrupted", "cancelled"].includes(e.type)) {
                clearTimeout(timer);
                resolve(seen);
              }
            },
          });
        })
    );
    console.log("chrome.tts events:", events.join(" → "));
    if (events.includes("start") && events.includes("end")) {
      console.log("TTS ENGINE OK — start and end events delivered");
    } else {
      console.log("TTS ENGINE FAILED — expected start and end events");
      process.exitCode = 1;
    }
  }
} finally {
  await browser.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
