import * as esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateIcons } from "./scripts/gen-icons.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(root, "dist");
const watch = process.argv.includes("--watch");

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });

fs.cpSync(path.join(root, "static"), dist, { recursive: true });
generateIcons(path.join(dist, "icons"));

// onnxruntime-web loads its .mjs/.wasm artifacts at runtime; MV3 forbids the
// CDN default, so ship them as extension assets (engine.js points env.wasmPaths here).
const ortDist = [
  "node_modules/onnxruntime-web/dist",
  "node_modules/@huggingface/transformers/node_modules/onnxruntime-web/dist",
  "node_modules/kokoro-js/node_modules/@huggingface/transformers/node_modules/onnxruntime-web/dist",
]
  .map((p) => path.join(root, p))
  .find(fs.existsSync);
if (!ortDist) throw new Error("Could not locate onnxruntime-web/dist in node_modules");

fs.mkdirSync(path.join(dist, "ort"), { recursive: true });
for (const file of fs.readdirSync(ortDist)) {
  if (/^ort-.*\.(wasm|mjs)$/.test(file)) {
    fs.copyFileSync(path.join(ortDist, file), path.join(dist, "ort", file));
  }
}

const buildOptions = {
  entryPoints: {
    background: path.join(root, "src/background.js"),
    "firefox-background": path.join(root, "src/firefox-background.js"),
    engine: path.join(root, "src/engine.js"),
    options: path.join(root, "src/options.js"),
  },
  outdir: dist,
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["chrome116", "firefox121"],
  legalComments: "none",
  minify: false,
  logLevel: "info",
};

if (watch) {
  const ctx = await esbuild.context(buildOptions);
  await ctx.watch();
  console.log("Watching src/ (static/ changes need a re-run)...");
} else {
  await esbuild.build(buildOptions);
}
