import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const REQUIRED_DLLS = [
  "sherpa-onnx-c-api.dll",
  "onnxruntime.dll",
  "onnxruntime_ort.dll",
  "DirectML.dll",
];
const root = join(import.meta.dirname, "..");
const sourceDir = join(root, "src-tauri", "resources", "win-runtime");
const destDir = process.argv[2] ? resolve(process.argv[2]) : sourceDir;

if (process.platform !== "win32") {
  console.log("Skipping Windows runtime DLL staging on non-Windows platform.");
  process.exit(0);
}

if (!existsSync(sourceDir)) {
  throw new Error("Missing Windows runtime resources; build the app first.");
}
const staged = readdirSync(sourceDir).filter(name =>
  name.toLowerCase().endsWith(".dll") && statSync(join(sourceDir, name)).isFile()
);
const missing = REQUIRED_DLLS.filter(name => !staged.includes(name));
if (missing.length > 0) {
  throw new Error(`Missing required Windows runtime DLLs: ${missing.join(", ")}`);
}
if (resolve(sourceDir) !== destDir) {
  mkdirSync(destDir, { recursive: true });
  for (const name of staged) copyFileSync(join(sourceDir, name), join(destDir, name));
}
console.log(`Verified ${staged.length} Windows runtime DLLs at ${destDir}`);
for (const name of staged.sort()) console.log(` - ${name}`);
