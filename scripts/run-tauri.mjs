import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";

const rootDir = process.cwd();
const mode = process.argv[2];
const forwardedArgs = process.argv.slice(3);

if (!mode || !["build", "dev"].includes(mode)) {
  console.error("Usage: node scripts/run-tauri.mjs <build|dev> [args...]");
  process.exit(1);
}

function parseEnvFile(filePath) {
  if (!existsSync(filePath)) return {};

  const parsed = {};
  const contents = readFileSync(filePath, "utf8");

  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const equalsIndex = line.indexOf("=");
    if (equalsIndex === -1) continue;

    const key = line.slice(0, equalsIndex).trim();
    let value = line.slice(equalsIndex + 1).trim();

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    parsed[key] = value;
  }

  return parsed;
}

const productionEnv = parseEnvFile(resolve(rootDir, ".env.production"));
const localEnv = parseEnvFile(resolve(rootDir, ".env"));
const mergedEnv = {
  ...localEnv,
  ...productionEnv,
  ...process.env,
};

const tauriArgs = [mode];

tauriArgs.push(...forwardedArgs);

const childEnv = {
  ...mergedEnv,
  VCPKG_ROOT: mergedEnv.VCPKG_ROOT || "C:\\ffmpeg\\vcpkg",
  VCPKG_DEFAULT_TRIPLET:
    mergedEnv.VCPKG_DEFAULT_TRIPLET || "x64-windows-static-md",
};

// Privacy builds never upload source maps or runtime diagnostics.
delete childEnv.SENTRY_AUTH_TOKEN;
delete childEnv.OPEN_CLIPPER_SENTRY_UPLOAD;

for (const key of Object.keys(childEnv)) {
  if (key.startsWith("VITE_")) {
    delete childEnv[key];
  }
}

const tauriCliEntrypoint = resolve(
  rootDir,
  "node_modules",
  "@tauri-apps",
  "cli",
  "tauri.js",
);

const result = spawnSync(process.execPath, [tauriCliEntrypoint, ...tauriArgs], {
  cwd: rootDir,
  env: childEnv,
  stdio: "inherit",
});

if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}

process.exit(result.status ?? 1);
