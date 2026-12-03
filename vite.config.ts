import type { ServerResponse } from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv, type Plugin, type PreviewServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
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

const host = process.env.TAURI_DEV_HOST;

export default defineConfig(({ mode, command }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const appPlatform = process.env.VITE_APP_PLATFORM ?? env.VITE_APP_PLATFORM;
  const isTauriBuild = appPlatform === "tauri";
  const omitModelsFromTauriBuild = command === "build" && isTauriBuild;
  return {
    plugins: [
      react(),
      crossOriginPolicyPlugin(),
      ...(omitModelsFromTauriBuild ? [tauriPublicAssetsPlugin()] : []),
    ],
    base: isTauriBuild ? "./" : "/",
    define: {
      "import.meta.env.VITE_APP_VERSION": JSON.stringify(packageJson.version),
    },
    publicDir: omitModelsFromTauriBuild ? false : undefined,
    optimizeDeps: {
      entries: [join(rootDir, "index.html")],
    },
    build: {
      sourcemap: false,
      rollupOptions: {
        input: join(rootDir, "index.html"),
        output: {
          // Explicit package boundaries, rather than raising the 500 kB limit.
          onlyExplicitManualChunks: true,
          manualChunks(id) {
            const path = id.replace(/\\/g, "/");
            // Vite browser=false virtual modules have no package path. Do not
            // let the empty Node-only stub land in an application chunk.
            if (id.replace(/^\0/, "").startsWith("__vite-browser-external")) return "vendor-browser-stubs";
            const match = path.match(/\/node_modules\/((?:@[^/]+\/)?[^/]+)\//);
            const pkg = match?.[1];
            if (!pkg) return;
            if (["react", "react-dom", "scheduler"].includes(pkg)) return "vendor-react";
            if (pkg === "@chakra-ui/react") {
              return path.includes("/components/") ? "vendor-chakra-components" : "vendor-chakra-system";
            }
            if (pkg.startsWith("@emotion/")) return "vendor-emotion";
            if (pkg === "mediabunny") {
              // mediabunny 1.50.8 exports dist/modules/src/index.js. Keep the
              // mutually dependent codec/sample utilities together, below
              // input/output/container code (not a split by arbitrary size).
              if (/\/mediabunny\/dist\/modules\/(?:shared\/|src\/(?:codec-data|codec|sample|packet|misc|logging|metadata|subtitles|pcm|resample|encode|decode|custom-coder|target|writer)\.js$)/.test(path)) {
                return "vendor-media-primitives";
              }
              return "vendor-media";
            }
            if (pkg.startsWith("@mediabunny/")) return "vendor-media-encoders";
            if (pkg === "framer-motion" || pkg.startsWith("motion-")) return "vendor-motion";
            if (pkg === "lucide-react") return "vendor-icons";
            if (pkg === "zod") return "vendor-schema";
            // Leave the force-graph dependency graph to Rollup. Splitting only
            // force-graph/d3 packages pulled their mutually dependent helpers
            // into a different chunk and created a static import cycle.
          },
        },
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
