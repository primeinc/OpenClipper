import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";

if (process.platform !== "win32" || process.env.GITHUB_ACTIONS !== "true") {
  throw new Error("The packaged desktop smoke runs only on an isolated Windows CI runner.");
}
const dir = resolve(process.argv[2] ?? "");
const expected = JSON.parse(await readFile("package.json", "utf8")).version;
for (const file of ["open-clipper.exe", "open-clipper-mcp.exe", "sherpa-onnx-c-api.dll", "onnxruntime.dll", "onnxruntime_ort.dll", "DirectML.dll"]) {
  assert((await stat(join(dir, file))).size > 0, "Missing packaged " + file);
}
assert.equal((await readFile(join(dir, "source-revision.txt"), "utf8")).trim(), process.argv[3] ?? process.env.GITHUB_SHA);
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
async function evaluate(url, expression) {
  ws = new WebSocket(url);
  try {
    await new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("CDP connect timeout")), 5000);
      ws.addEventListener("open", () => { clearTimeout(timer); ok(); }, { once: true });
      ws.addEventListener("error", () => { clearTimeout(timer); fail(new Error("CDP connect failed")); }, { once: true });
    });
    return await new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("CDP evaluation timeout")), 5000);
      ws.addEventListener("message", event => {
        const message = JSON.parse(event.data);
        if (message.id !== 1) return;
        clearTimeout(timer);
        if (message.error || message.result?.exceptionDetails) fail(new Error(JSON.stringify(message)));
        else ok(message.result.result.value);
      });
      ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
    });
  } finally { ws?.close(); ws = undefined; }
}
try {
  await poll("Native HTTP server", async () => {
    const r = await fetch("http://127.0.0.1:" + httpPort + "/studio-import/health", { signal: AbortSignal.timeout(2000) });
    return r.ok && (await r.text()).trim() === "ok";
  });
  console.log("PASS packaged native HTTP health");
  // The packaged server's actual rmcp transport must negotiate and expose tools.
  const mcpUrl = "http://127.0.0.1:" + httpPort + "/mcp";
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  const mcpPost = body => fetch(mcpUrl, {
    method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", ...body }),
    signal: AbortSignal.timeout(10000),
  });
  const mcpResult = async (response, id) => {
    const body = await response.text();
    if ((response.headers.get("content-type") || "").includes("text/event-stream")) {
      for (const event of body.split(/\r?\n\r?\n/)) {
        const data = event.split(/\r?\n/).filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).trimStart()).join("\n");
        if (!data) continue;
        const message = JSON.parse(data);
        if (message.id === id) return message;
      }
      throw new Error("MCP SSE response contained no matching JSON-RPC result");
    }
    return JSON.parse(body);
  };
  const initialized = await mcpPost({ id: 1, method: "initialize", params: {
    protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "packaged-smoke", version: "1.0" },
  } });
  assert(initialized.ok, "MCP initialize status " + initialized.status);
  const init = await mcpResult(initialized, 1);
  assert(init.result?.serverInfo?.name, "MCP initialize returned no server info");
  const session = initialized.headers.get("mcp-session-id");
  if (session) headers["Mcp-Session-Id"] = session;
  headers["MCP-Protocol-Version"] = init.result.protocolVersion;
  const notified = await mcpPost({ method: "notifications/initialized" });
  assert(notified.ok, "MCP initialized notification status " + notified.status);
  const listed = await mcpPost({ id: 2, method: "tools/list", params: {} });
  assert(listed.ok, "MCP tools/list status " + listed.status);
  const tools = (await mcpResult(listed, 2)).result?.tools;
  assert(tools?.some(tool => tool.name === "list_exports"), "MCP list_exports tool missing");
  assert(tools?.some(tool => tool.name === "list_projects"), "MCP list_projects tool missing");
  console.log("PASS packaged MCP initialize and tools/list (" + tools.length + " tools)");

  const webview = await poll("Rendered Tauri window and native IPC", async () => {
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
  // The real SQLite-backed IPC is exercised too, so dependency upgrades
  // cannot be accepted on a UI-only startup check.
  const invokeDb = (command, args) => evaluate(webview,
    "(async()=>await window.__TAURI__.core.invoke(" + JSON.stringify(command) + "," + JSON.stringify(args) + "))()");
  const namespace = "ci-native-smoke-" + process.env.GITHUB_RUN_ID;
  const key = "payload";
  const payload = { label: "SQLite JSON roundtrip", count: 17, nested: { enabled: true } };
  try {
    await invokeDb("local_record_put", { namespace, key, projectId: null, payload });
    assert.deepEqual(await invokeDb("local_record_get", { namespace, key }), payload);
    await invokeDb("local_record_delete", { namespace, key });
    assert.equal(await invokeDb("local_record_get", { namespace, key }), null);
    console.log("PASS packaged SQLite record write/read/delete");
  } finally { await invokeDb("local_record_delete", { namespace, key }); }
  // Same B-frame boundary matrix as the native unit test, now through the
  // packaged Windows executable's actual IPC command and independent decoder.
  const fixtureDir = await mkdtemp(join(tmpdir(), "clipper-native-ipc-"));
  try {
    const source = join(fixtureDir, "source.mp4");
    const ffmpeg = args => {
      const p = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", ...args],
        { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
      assert.equal(p.status, 0, p.error?.message ?? p.stderr);
      return p.stdout;
    };
    ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
      "-t", "2.4", "-c:v", "libx264", "-pix_fmt", "yuv420p",
      "-bf", "3", "-b_strategy", "0", "-g", "36", "-sc_threshold", "0", "-c:a", "aac", source]);
    const invoke = (command, args) => evaluate(webview,
      "(async()=>await window.__TAURI__.core.invoke(" + JSON.stringify(command) + "," + JSON.stringify(args) + "))()");
    const snapped = await invoke("snap_clipper_to_keyframe", {filePath:source,startTime:1.31});
    assert(Math.abs(snapped - 1.2) < 1e-9, "Unexpected second keyframe: " + snapped);
    const hashes = (file, start, end) => ffmpeg(["-i", file, "-map", "0:v:0",
      "-vf", "trim=start=" + start.toFixed(6) + ":end=" + end.toFixed(6),
      "-an", "-fps_mode", "passthrough", "-f", "framemd5", "-"])
      .split(/\r?\n/).filter(line => line && !line.startsWith("#"))
      .map(line => line.split(",").at(-1).trim());
    for (const [index, [startTime, endTime, count]] of [[0,.495,15],[snapped,1.695,15],
      [snapped,1.7,15],[snapped,2.4,36]].entries()) {
      const expr = "(async()=>{const data=await window.__TAURI__.core.invoke('extract_clipper_segment',"
        + JSON.stringify({filePath: source, startTime, endTime})
        + ");return Array.from(new Uint8Array(data));})()";
      const bytes = await evaluate(webview, expr);
      assert(Array.isArray(bytes) && bytes.length > 0, "Missing native MP4 response");
      const trimmed = join(fixtureDir, "range-" + index + ".mp4");
      await writeFile(trimmed, Uint8Array.from(bytes));
      const expected = hashes(source, startTime, endTime);
      assert.equal(expected.length, count);
      assert.deepEqual(hashes(trimmed, 0, endTime-startTime), expected, "Windows packaged IPC lost or changed frames");
      console.log("PASS packaged native trim " + startTime + ".." + endTime + ": " + count + " exact decoded frames");
    }
  } finally { await rm(fixtureDir, { recursive:true, force:true }); }
} catch (error) {
  console.error(output);
  throw error;
} finally {
  ws?.close();
  if (app.pid && app.exitCode === null) spawnSync("taskkill.exe", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" });
  await delay(1000);
  await rm(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 });
}
