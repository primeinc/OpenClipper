import type { ServerResponse } from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv, type Plugin, type PreviewServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import { sentryVitePlugin } from "@sentry/bundler-plugins/vite";
import type { PluginContext } from "rollup";

const rootDir = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC_DIR = join(rootDir, "public");
const packageJson = JSON.parse(
  readFileSync(join(rootDir, "package.json"), "utf8"),
) as { version: string };

const isolatedHeaders = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "credentialless",
};

function crossOriginPolicyPlugin() {
  return {
    name: "cross-origin-policy",
    configureServer(server: ViteDevServer) {
      server.middlewares.use((_req, res, next) => {
        for (const [name, value] of Object.entries(isolatedHeaders)) {
          res.setHeader(name, value);
        }
        next();
      });
    },
    configurePreviewServer(server: PreviewServer) {
      server.middlewares.use((_req, res: Pick<ServerResponse, "setHeader">, next) => {
        for (const [name, value] of Object.entries(isolatedHeaders)) {
          res.setHeader(name, value);
        }
        next();
      });
    },
  };
}

function strictBundleSizePlugin(): Plugin {
  return {
    name: "strict-bundle-size",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      // Check the emitted graph, not merely the source-level module graph.
      // Rollup can otherwise pull transitive dependencies into manual chunks.
      const chunks = Object.values(bundle).filter(output => output.type === "chunk");
      const byName = new Map(chunks.map(chunk => [chunk.fileName, chunk]));
      const visited = new Set<string>();
      const active = new Set<string>();
      const stack: string[] = [];
      const walk = (name: string) => {
        if (active.has(name)) {
          const cycle = [...stack.slice(stack.indexOf(name)), name];
          const media = cycle.some(file => /\/media-(?:primitives|decode|output)-/.test(file));
          if (media) {
            const details = cycle.slice(0, -1).map(file => {
              const chunk = byName.get(file)!;
              return file + ": " + Object.keys(chunk.modules).filter(id => id.includes("mediabunny")).join(", ");
            });
            this.error("Circular emitted media chunks: " + cycle.join(" -> ") + "\n" + details.join("\n"));
          }
          return;
        }
        if (visited.has(name)) return;
        visited.add(name);
        active.add(name);
        stack.push(name);
        for (const dep of byName.get(name)?.imports ?? []) if (byName.has(dep)) walk(dep);
        stack.pop();
        active.delete(name);
      };
      for (const chunk of chunks) walk(chunk.fileName);
      for (const output of Object.values(bundle)) {
        if (output.type === "chunk" && Buffer.byteLength(output.code, "utf8") > 500_000) {
          this.error(`Oversized JavaScript chunk: ${output.fileName} (${Buffer.byteLength(output.code, "utf8")} bytes)`);
        }
      }
    },
  };
}

function tauriPublicAssetsPlugin(): Plugin {
  const emitDirectory = (
    pluginContext: PluginContext,
    directory: string,
    relativePath = "",
  ) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const assetPath = relativePath ? `${relativePath}/${entry.name}` : entry.name;
      const sourcePath = join(directory, entry.name);
      if (entry.isDirectory()) {
        emitDirectory(pluginContext, sourcePath, assetPath);
      } else if (entry.isFile()) {
        pluginContext.emitFile({
          type: "asset",
          fileName: assetPath,
          source: readFileSync(sourcePath),
        });
      }
    }
  };

  return {
    name: "tauri-public-assets-without-models",
    buildStart() {
      for (const entry of readdirSync(PUBLIC_DIR, { withFileTypes: true })) {
        if (entry.name === "models") continue;
        const sourcePath = join(PUBLIC_DIR, entry.name);
        if (entry.isDirectory()) {
          emitDirectory(this, sourcePath, entry.name);
        } else if (entry.isFile()) {
          this.emitFile({
            type: "asset",
            fileName: entry.name,
            source: readFileSync(sourcePath),
          });
        }
      }
    },
  };
}

// Keep large, independently versioned libraries in separate chunks rather than
// raising Vite's size warning threshold. Rollup includes the static dependencies
// of the selected foundational media modules in the same chunk.
function vendorChunk(id: string): string | undefined {
  const module = id.replaceAll("\\", "/");
  if (/\/node_modules\/(?:react|react-dom|scheduler)\//.test(module)) return "react-runtime";
  if (/\/node_modules\/(?:framer-motion|motion-dom|motion-utils)\//.test(module)) return "motion";
  if (/\/node_modules\/(?:@zag-js|@floating-ui)\//.test(module)) return "ui-primitives";
  if (/\/node_modules\/(?:@chakra-ui|@ark-ui|@emotion)\//.test(module)) return "ui-system";
  if (module.includes("/node_modules/zod/")) return "validation";
  // Mediabunny 1.66.2 has a 31-module strongly connected decoder/input
  // component. Never split codec-data from source/reader: the resulting
  // circular Rollup chunks fail at browser module initialization.
  const media = module.split("/node_modules/mediabunny/dist/modules/")[1];
  if (media) {
    if (media.startsWith("shared/") || /^(?:src\/(?:demuxer|metadata|misc|logging|node|packet|pcm|resample|sample|segmented-input|subtitles|version|target|writer)\.js|src\/(?:hls\/hls-misc|isobmff\/isobmff-misc|matroska\/matroska-misc|mpeg-ts\/mpeg-ts-misc)\.js)$/.test(media)) {
      return "media-primitives";
    }
    if (/^src\/(?:adts\/(?:adts-demuxer|adts-reader)|aes|codec-data|codec|custom-coder|decode|encode|flac\/(?:flac-demuxer|flac-misc)|hls\/(?:hls-demuxer|hls-segmented-input)|id3|input-format|input-track|input|isobmff\/(?:isobmff-demuxer|isobmff-reader)|matroska\/(?:ebml|matroska-demuxer)|media-sink|media-source|mp3\/(?:mp3-demuxer|mp3-reader)|mpeg-ts\/mpeg-ts-demuxer|ogg\/(?:ogg-demuxer|ogg-misc|ogg-reader)|reader|source|wave\/wave-demuxer)\.js$/.test(media)) {
      return "media-decode";
    }
    return "media-output";
  }
  return undefined;
}

const host = process.env.TAURI_DEV_HOST;

export default defineConfig(({ mode, command }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const appPlatform = process.env.VITE_APP_PLATFORM ?? env.VITE_APP_PLATFORM;
  const isTauriBuild = appPlatform === "tauri";
  const omitModelsFromTauriBuild = command === "build" && isTauriBuild;
  const uploadSourceMaps = command === "build" && env.OPEN_CLIPPER_SENTRY_UPLOAD === "1";
  if (uploadSourceMaps && !env.SENTRY_AUTH_TOKEN?.trim()) {
    throw new Error("SENTRY_AUTH_TOKEN is required when OPEN_CLIPPER_SENTRY_UPLOAD=1.");
  }
  const modelsCdnBase = (
    env.OPEN_CLIPPER_MODELS_CDN_BASE
    || env.VITE_OPEN_CLIPPER_MODELS_CDN_BASE
    || "https://models.openclipper.grepcut.com/v1"
  ).replace(/\/+$/, "");

  return {
    plugins: [
      react(),
      crossOriginPolicyPlugin(),
      strictBundleSizePlugin(),
      ...(omitModelsFromTauriBuild ? [tauriPublicAssetsPlugin()] : []),
      ...(uploadSourceMaps ? [sentryVitePlugin({
        org: "01starling", project: "javascript-react-d0", authToken: env.SENTRY_AUTH_TOKEN,
        telemetry: false,
        release: { name: `open-clipper@${packageJson.version}` },
        sourcemaps: { assets: "./dist/**", filesToDeleteAfterUpload: ["./dist/**/*.map"] },
      })] : []),
    ],
    base: isTauriBuild ? "./" : "/",
    define: {
      __OPEN_CLIPPER_MODELS_CDN_BASE__: JSON.stringify(modelsCdnBase),
      "import.meta.env.VITE_APP_VERSION": JSON.stringify(packageJson.version),
      // scripts/run-tauri.mjs strips every VITE_* variable from the build
      // environment, so the developer replay dump flag uses its own name.
      "import.meta.env.VITE_CLIPPER_REPLAY_DUMP": JSON.stringify(process.env.OPEN_CLIPPER_REPLAY_DUMP === "1" ? "1" : ""),
    },
    publicDir: omitModelsFromTauriBuild ? false : undefined,
    optimizeDeps: {
      entries: [join(rootDir, "index.html")],
    },
    build: {
      sourcemap: uploadSourceMaps ? "hidden" : false,
      rollupOptions: {
        input: join(rootDir, "index.html"),
        output: { manualChunks: vendorChunk, onlyExplicitManualChunks: true },
      },
    },
    worker: {
      format: "es",
    },
    clearScreen: false,
    server: {
      port: 1420,
      strictPort: true,
      host: host || false,
      hmr: host
        ? {
            protocol: "ws",
            host,
            port: 1421,
          }
        : undefined,
      watch: {
        ignored: ["**/src-tauri/**", "**/reference-algorithms/**"],
      },
    },
  };
});
