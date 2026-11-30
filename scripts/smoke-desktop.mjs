import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { verifyDesktopExport } from "./smoke-desktop-export.mjs";

if (process.platform !== "win32" || process.env.GITHUB_ACTIONS !== "true") {
  throw new Error("The packaged desktop smoke runs only on an isolated Windows CI runner.");
}
const dir = resolve(process.argv[2] ?? "");
const expected = JSON.parse(await readFile("package.json", "utf8")).version;
for (const file of ["open-clipper.exe", "open-clipper-mcp.exe", "sherpa-onnx-c-api.dll", "onnxruntime.dll", "onnxruntime_ort.dll", "DirectML.dll"]) {
  assert((await stat(join(dir, file))).size > 0, "Missing packaged " + file);
}
assert.equal((await readFile(join(dir, "source-revision.txt"), "utf8")).trim(), process.argv[3] || process.env.GITHUB_SHA);
async function freePort() {
  const server = createServer();
  await new Promise((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok); });
  const port = server.address().port;
  await new Promise((ok, fail) => server.close(err => err ? fail(err) : ok()));
  return port;
}
const profile = await mkdtemp(join(tmpdir(), "clipper-webview-smoke-"));
const httpPort = await freePort();
let debugPort = await freePort();
while (debugPort === httpPort) debugPort = await freePort();
const app = spawn(join(dir, "open-clipper.exe"), [], {
  cwd: dir,
  windowsHide: false,
  env: {
    ...process.env,
    OPEN_CLIPPER_MCP_PORT: String(httpPort),
    WEBVIEW2_USER_DATA_FOLDER: profile,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=" + debugPort,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
let spawnError;
app.once("error", error => { spawnError = error; });
for (const stream of [app.stdout, app.stderr]) stream.on("data", chunk => {
  output = (output + chunk.toString()).slice(-20000);
});
let ws;
function running() {
  if (spawnError) throw spawnError;
  if (app.exitCode !== null || app.signalCode !== null) throw new Error("Packaged executable exited: " + app.exitCode + "/" + app.signalCode);
}
async function poll(label, action, timeout = 60000) {
  const until = Date.now() + timeout;
  let last;
  while (Date.now() < until) {
    running();
    try { const v = await action(); if (v) return v; } catch (e) { last = e; }
    await delay(500);
  }
  throw new Error(label + " did not become ready", { cause: last });
}
async function command(url, method, params) {
  ws = new WebSocket(url);
  try {
    await new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("CDP connect timeout")), 5000);
      ws.addEventListener("open", () => { clearTimeout(timer); ok(); }, { once: true });
      ws.addEventListener("error", () => { clearTimeout(timer); fail(new Error("CDP connect failed")); }, { once: true });
    });
    return await new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("CDP evaluation timeout")), 25000);
      ws.addEventListener("message", event => {
        const message = JSON.parse(event.data);
        if (message.id !== 1) return;
        clearTimeout(timer);
        if (message.error || message.result?.exceptionDetails) fail(new Error(JSON.stringify(message)));
        else ok(message.result);
      });
      ws.send(JSON.stringify({ id: 1, method, params }));
    });
  } finally { ws?.close(); ws = undefined; }
}
async function evaluate(url, expression) {
  return (await command(url, "Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value;
}
try {
  await poll("Native HTTP server", async () => {
    const r = await fetch("http://127.0.0.1:" + httpPort + "/studio-import/health", { signal: AbortSignal.timeout(2000) });
    return r.ok && (await r.text()).trim() === "ok";
  });
  console.log("PASS packaged native HTTP health");
  const targetUrl = await poll("Rendered Tauri window and native IPC", async () => {
    const r = await fetch("http://127.0.0.1:" + debugPort + "/json/list", { signal: AbortSignal.timeout(2000) });
    const targets = await r.json();
    for (const target of targets.filter(t => t.type === "page" && t.webSocketDebuggerUrl)) {
      const actual = await evaluate(target.webSocketDebuggerUrl,
        "(async()=>({rendered:!!document.getElementById('root')?.childElementCount,version:await window.__TAURI__?.core?.invoke('get_app_version')}))()");
      if (actual?.rendered && actual.version === expected) {
        console.log("PASS packaged React UI and native IPC version " + expected + " at " + target.url);
        return target.webSocketDebuggerUrl;
      }
    }
    return false;
  }, 90000);
  if (process.env.CLIPPER_DESKTOP_EXPORT_SMOKE === "1") {
    const runExport = mode => verifyDesktopExport({ evaluate: expression => evaluate(targetUrl, expression), poll, screenshot: async clip => Buffer.from((await command(targetUrl, "Page.captureScreenshot", { format: "png", clip: { ...clip, scale: 1 }, fromSurface: true, captureBeyondViewport: true })).data, "base64"), directory: profile, mode });
    await runExport("clean");
    for (const mode of (process.env.CLIPPER_DESKTOP_EXPORT_FAULT_MODE || "").split(",").filter(Boolean)) await runExport(mode);
  }
} catch (error) {
  console.error(output);
  throw error;
} finally {
  ws?.close();
  if (app.pid && app.exitCode === null) spawnSync("taskkill.exe", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" });
  await delay(1000);
  await rm(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 });
}
