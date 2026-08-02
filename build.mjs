import * as esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { generateIcons } from "./scripts/gen-icons.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(root, "dist");
const watch = process.argv.includes("--watch");

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });

fs.cpSync(path.join(root, "static"), dist, { recursive: true });
generateIcons(path.join(dist, "icons"));

// onnxruntime-web loads its .mjs/.wasm artifacts at runtime; MV3 forbids the
// CDN default, so ship them as extension assets. We bundle TWO independent copies:
// Kokoro (kokoro-js -> transformers 3.x -> ORT ~1.22) reads from dist/ort/, and the
// Gemma preprocessor (direct transformers 4.x -> ORT ~1.26) reads from dist/ort-gemma/.
// These are distinct module instances with independent env.wasmPaths, so resolve each
// ORT dist from its own transformers package rather than guessing a shared path.
function ortDistFor(pkgJsonRelPath) {
  const req = createRequire(path.join(root, pkgJsonRelPath));
  let dir = path.dirname(req.resolve("onnxruntime-web"));
  while (path.basename(dir) !== "dist" && dir !== path.dirname(dir)) dir = path.dirname(dir);
  if (path.basename(dir) !== "dist") throw new Error(`Could not locate onnxruntime-web/dist via ${pkgJsonRelPath}`);
  return dir;
}

function copyOrt(srcDist, destName) {
  const destDir = path.join(dist, destName);
  fs.mkdirSync(destDir, { recursive: true });
  for (const file of fs.readdirSync(srcDist)) {
    if (/^ort-.*\.(wasm|mjs)$/.test(file)) {
      fs.copyFileSync(path.join(srcDist, file), path.join(destDir, file));
    }
  }
}

copyOrt(
  ortDistFor("node_modules/kokoro-js/node_modules/@huggingface/transformers/package.json"),
  "ort"
);
copyOrt(ortDistFor("node_modules/@huggingface/transformers/package.json"), "ort-gemma");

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
  // Minified: bundling a second ML library (Gemma's transformers) pushes engine.js
  // past addons-linter's file-size parse limit otherwise (FILE_TOO_LARGE).
  minify: true,
  logLevel: "info",
};

if (watch) {
  const ctx = await esbuild.context(buildOptions);
  await ctx.watch();
  console.log("Watching src/ (static/ changes need a re-run)...");
} else {
  await esbuild.build(buildOptions);
}
