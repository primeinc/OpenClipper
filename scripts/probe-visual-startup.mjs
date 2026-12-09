// Visual startup acceptance of a packaged Windows OpenClipper on a clean profile (mo WI-751 AC3): a nonempty React
// root behind the boot overlay is not a usable app. Launches <exe>, then records into <out>/visual-proof.json:
//   - the profile state before launch, the exe's sha256 and the source-revision.txt beside it;
//   - through CDP: whether the boot overlay is gone, the viewport, the app's stylesheets and computed styles, the
//     visible controls, the CSP the app is served with, and the CSP violations the console reports on a reload;
//   - the main window from Win32 (scripts/visual-window.ps1): visible, its rect against the screen's working area;
//   - an OS capture of the screen with pixel statistics of the window and of the target control, independent of CDP;
//   - an OS mouse click on the nav's Settings tab, and whether that tab became the pressed one.
// Each wait blocks on an event (the browser's DevToolsActivePort file, CDP's Target.targetCreated and
// Page.loadEventFired, a MutationObserver in the page) and is bounded by an AbortSignal deadline. Every check is
// recorded with its evidence; the run passes only when all pass. Outbound traffic goes to a local proxy that refuses it.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync, watch } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") throw new Error("The visual startup probe needs Windows and WebView2");
const exe = resolve(process.argv[2] ?? "");
const out = resolve(process.argv[3] ?? "visual-proof");
if (!exe.endsWith("open-clipper.exe")) throw new Error("Pass the packaged open-clipper.exe");
await mkdir(out, { recursive: true });
const helper = join(dirname(fileURLToPath(import.meta.url)), "visual-window.ps1");
const proof = { exe, checks: [] };
const check = (name, pass, detail) => { proof.checks.push({ name, pass: !!pass, detail }); };

function win32(op, args) {
  const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper, "-Op", op, ...args.map(String)], { encoding: "utf8", timeout: 60000 });
  if (res.status !== 0) throw new Error(`visual-window.ps1 ${op} exited ${res.status}: ${res.stderr.trim()}`);
  return JSON.parse(res.stdout.trim());
}
async function freePort() {
  const server = createServer();
  await new Promise((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok); });
  const port = server.address().port;
  await new Promise((ok) => server.close(ok));
  return port;
}
// the promise, bounded: rejects naming label when the deadline's signal aborts first
function within(ms, label, promise) {
  const signal = AbortSignal.timeout(ms);
  const limit = new Promise((_, fail) => signal.addEventListener("abort", () => fail(new Error(`${label}: not within ${ms} ms`)), { once: true }));
  return Promise.race([promise, limit]);
}

// the profile this run starts from: the app's own data roots before launch
const appData = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
proof.profileBeforeLaunch = Object.fromEntries([
  ["roaming", join(appData, "com.openclipper.app")],
  ["local", join(localAppData, "com.openclipper.app")],
  ["documents", join(homedir(), "Documents", "OpenClipper")],
].map(([k, p]) => [k, { path: p, exists: existsSync(p) }]));
check("clean profile", Object.values(proof.profileBeforeLaunch).every((p) => !p.exists), proof.profileBeforeLaunch);
proof.exeSha256 = createHash("sha256").update(await readFile(exe)).digest("hex");
const revisionFile = join(dirname(exe), "source-revision.txt");
proof.sourceRevision = existsSync(revisionFile) ? (await readFile(revisionFile, "utf8")).trim() : null;

const deny = createServer((socket) => { socket.once("data", () => socket.end("HTTP/1.1 502 Denied\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")); });
await new Promise((ok, fail) => { deny.once("error", fail); deny.listen(0, "127.0.0.1", ok); });
const proxy = `http://127.0.0.1:${deny.address().port}`;
const bypass = "localhost;127.0.0.1;tauri.localhost;ipc.localhost;grepcut-media.localhost";
// WebView2's environment variables override the app's own user data folder; the browser writes its DevTools port
// into <folder>/EBWebView/DevToolsActivePort once it listens. The folder is watched by its long path: libuv aborts
// the process on the first event of a watch on a path holding an 8.3 short name, as os.tmpdir() can on Windows
const webviewData = realpathSync.native(await mkdtemp(join(tmpdir(), "oc-visual-webview-")));
const portFile = join(webviewData, "EBWebView", "DevToolsActivePort");
const portWritten = new Promise((ok) => {
  const watcher = watch(webviewData, { recursive: true }, () => { if (existsSync(portFile)) { watcher.close(); ok(); } });
});
const app = spawn(exe, [], {
  cwd: dirname(exe), windowsHide: false, stdio: ["ignore", "pipe", "pipe"],
  env: {
    ...process.env, OPEN_CLIPPER_MCP_PORT: String(await freePort()), WEBVIEW2_USER_DATA_FOLDER: webviewData,
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: bypass.replaceAll(";", ","),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=0 --proxy-server=${proxy} --proxy-bypass-list=${bypass}`,
  },
});
let output = "";
for (const s of [app.stdout, app.stderr]) s.on("data", (d) => { output = (output + d).slice(-8000); });
const exited = new Promise((ok) => app.once("exit", (code) => ok(code)));
proof.pid = app.pid;

// CDP over the browser connection, one flat session on the page
let ws = null;
let nextId = 0;
const pending = new Map();
const waiters = [];
const consoleEntries = [];
function send(method, params = {}, sessionId, ms = 20000) {
  const id = ++nextId;
  const reply = new Promise((ok) => pending.set(id, ok));
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  return within(ms, `CDP ${method}`, reply).then((m) => { if (m.error) throw new Error(`CDP ${method}: ${JSON.stringify(m.error)}`); return m.result; });
}
function nextEvent(match) { return new Promise((ok) => waiters.push({ match, ok })); }
let session = null;
const page = (method, params, ms) => send(method, params, session, ms);
// a navigation of the page ends an evaluation in flight with this CDP error; the evaluation is sent again into the
// new document, at most three times, and each navigation is counted
const navigatedAway = /Inspected target navigated or closed/;
proof.navigationsDuringEvaluate = 0;
// ms bounds the CDP call; an expression that waits in the page passes more than its own in-page deadline
async function evaluate(expression, ms = 20000) {
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await page("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, ms);
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
      return r.result.value;
    } catch (e) {
      if (attempt >= 3 || !navigatedAway.test(String(e?.message))) throw e;
      proof.navigationsDuringEvaluate++;
    }
  }
}
// the app's own documents, as Tauri serves them on Windows
const isApp = (url) => { try { return new URL(url).hostname === "tauri.localhost"; } catch { return false; } };

// the page's own view: overlay, viewport, styles, controls. target is the control the click goes to: the Settings tab
// of the home nav (src/features/clipper/components/clipper-home-nav-toggle.component.tsx), a button whose
// aria-pressed is true only for the selected tab and which changes only through its own onClick
const pageState = function () {
  const root = document.getElementById("root");
  const shell = document.getElementById("open-clipper-boot-shell");
  const inView = (r) => r.width > 8 && r.height > 8 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  const controls = [...(root?.querySelectorAll("button,a[href],input,[role=button]") ?? [])].map((e) => {
    const r = e.getBoundingClientRect(), s = getComputedStyle(e);
    return { tag: e.tagName, text: (e.innerText || e.getAttribute("aria-label") || "").trim().slice(0, 60), rect: { x: r.x, y: r.y, w: r.width, h: r.height }, shown: inView(r) && s.display !== "none" && s.visibility !== "hidden" && Number(s.opacity) > 0, background: s.backgroundColor, color: s.color, font: s.fontFamily };
  });
  const shown = controls.filter((c) => c.shown);
  const named = shown.find((c) => c.tag === "BUTTON" && /^settings$/i.test(c.text));
  const sheets = [...document.styleSheets].map((s) => { let rules; try { rules = s.cssRules.length; } catch { rules = "unreadable"; } return { href: s.href, rules }; });
  // a <style> element the CSP refuses gets no stylesheet (HTML "update a style block"); the UI's CSS-in-JS inserts
  // its rules through <style data-emotion> elements at run time
  const styles = [...document.querySelectorAll("style")].map((e) => ({ emotion: e.hasAttribute("data-emotion"), applied: !!e.sheet, rules: e.sheet ? e.sheet.cssRules.length : 0 }));
  const styleElements = {
    total: styles.length, applied: styles.filter((s) => s.applied).length,
    emotion: styles.filter((s) => s.emotion).length, emotionApplied: styles.filter((s) => s.emotion && s.applied).length,
    emotionRules: styles.filter((s) => s.emotion).reduce((n, s) => n + s.rules, 0),
  };
  const center = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
  return {
    url: location.href, path: location.pathname, readyState: document.readyState, title: document.title,
    viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
    overlay: shell ? { present: true, className: shell.className, rect: shell.getBoundingClientRect().toJSON() } : { present: false },
    rootChildren: root?.childElementCount ?? 0, rootText: (root?.innerText ?? "").trim().slice(0, 400),
    stylesheets: sheets, styleElements, body: { background: getComputedStyle(document.body).backgroundColor, font: getComputedStyle(document.body).fontFamily },
    centerElement: center ? `${center.tagName}.${String(center.className).slice(0, 80)}` : null,
    shownControls: shown.length, controls: shown.slice(0, 16), target: named ?? null,
    pressed: [...(root?.querySelectorAll('button[aria-pressed="true"]') ?? [])].map((e) => (e.innerText || "").trim()),
    metaCsp: [...document.querySelectorAll("meta[http-equiv=Content-Security-Policy i]")].map((m) => m.content),
  };
};
// resolves in the page when cond(state, arg) holds, re-tested on every DOM change and history move; when the
// deadline's signal aborts it resolves with met false and the last state
const inPageUntil = (cond, ms, arg) => `new Promise((resolve) => {
  const state = ${pageState};
  const cond = ${cond};
  const arg = ${JSON.stringify(arg ?? null)};
  const deadline = AbortSignal.timeout(${ms});
  let settled = false;
  const done = (met) => { if (settled) return; settled = true; observer.disconnect(); removeEventListener("popstate", test); resolve({ met, state: state() }); };
  const test = () => { if (cond(state(), arg)) done(true); };
  const observer = new MutationObserver(test);
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  addEventListener("popstate", test);
  deadline.addEventListener("abort", () => done(false), { once: true });
  test();
})`;
const ready = (s) => !s.overlay.present && s.shownControls > 0 && s.viewport.w > 0 && s.viewport.h > 0;
// the Settings tab became the pressed one: content the page loads by itself after startup never counts as the
// click's effect
const changed = (s, before) => s.pressed.includes("Settings") && !before.pressed.includes("Settings");

try {
  // 1. the page, through CDP
  await within(60000, "DevToolsActivePort", Promise.race([portWritten, exited.then((c) => { throw new Error(`open-clipper.exe exited ${c}`); })]));
  const [port, path] = (await readFile(portFile, "utf8")).split(/\r?\n/);
  ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  await within(10000, "CDP browser connection", new Promise((ok, fail) => { ws.addEventListener("open", ok, { once: true }); ws.addEventListener("error", () => fail(new Error("CDP connect failed")), { once: true }); }));
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === "Log.entryAdded") consoleEntries.push({ level: m.params.entry.level, source: m.params.entry.source, text: m.params.entry.text.slice(0, 500), url: m.params.entry.url });
    if (m.method === "Runtime.consoleAPICalled") consoleEntries.push({ level: m.params.type, source: "console", text: m.params.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 500) });
    for (const w of waiters.splice(0)) { if (w.match(m)) w.ok(m); else waiters.push(w); }
  });
  const created = nextEvent((m) => m.method === "Target.targetCreated" && m.params.targetInfo.type === "page");
  await send("Target.setDiscoverTargets", { discover: true });
  const target = (await within(60000, "page target", created)).params.targetInfo;
  // WebView2 creates the page at about:blank and then navigates it to the app: the probe works on the app's document
  const navigated = nextEvent((m) => m.method === "Target.targetInfoChanged" && m.params.targetInfo.targetId === target.targetId && isApp(m.params.targetInfo.url));
  session = (await send("Target.attachToTarget", { targetId: target.targetId, flatten: true })).sessionId;
  await page("Runtime.enable"); await page("Log.enable"); await page("Page.enable");
  const current = (await send("Target.getTargetInfo", { targetId: target.targetId })).targetInfo;
  const appUrl = isApp(current.url) ? current.url : (await within(60000, "app document", navigated)).params.targetInfo.url;
  check("CDP page target", true, { createdAt: target.url, attachedAt: current.url, app: appUrl });

  const first = await evaluate(inPageUntil(ready, 45000), 60000);
  const state = first.state;
  proof.page = { met: first.met, ...state };
  check("boot overlay removed", !state.overlay.present, state.overlay);
  check("nonzero viewport", state.viewport.w >= 320 && state.viewport.h >= 240, state.viewport);
  check("app stylesheet applied", state.stylesheets.some((s) => typeof s.rules === "number" && s.rules > 0) && !/times new roman/i.test(state.body.font), { stylesheets: state.stylesheets, body: state.body });
  const se = state.styleElements;
  check("runtime style elements applied", se.emotion > 0 && se.emotionApplied === se.emotion && se.applied === se.total && se.emotionRules > 0, se);
  check("visible controls in the viewport", state.shownControls > 0, { shown: state.shownControls, controls: state.controls.map((c) => c.text) });
  proof.csp = await evaluate(`fetch(location.href, { cache: "no-store" }).then((r) => ({ status: r.status, header: r.headers.get("content-security-policy") }))`);

  // 2. the main window, as Win32 sees it
  const win = win32("state", ["-ProcessId", app.pid]);
  proof.window = win;
  check("main window visible", win.handle && win.visible && !win.minimized && win.client.width > 0 && win.client.height > 0, win);
  if (win.handle) {
    const w = win.window, a = win.workArea;
    // the window's rect against the screen it is on, recorded: pixels past each edge of the working area, after the
    // invisible resize borders of up to 8 px that Windows 10/11 frames carry outside the visible edge
    const overflow = {
      left: Math.max(0, a.left - 8 - w.left), top: Math.max(0, a.top - 8 - w.top),
      right: Math.max(0, w.right - (a.left + a.width + 8)), bottom: Math.max(0, w.bottom - (a.top + a.height + 8)),
    };
    proof.windowPlacement = { window: w, workArea: a, screen: win.screen, overflow, fits: Object.values(overflow).every((n) => n === 0) };

    // 3. the screen, captured by the OS, and the control's pixels
    proof.windowCapture = win32("capture", ["-Out", join(out, "ui-screen.png"), "-X", w.left, "-Y", w.top, "-Width", w.right - w.left, "-Height", w.bottom - w.top]);
    check("window is not one flat colour", proof.windowCapture.share !== null && proof.windowCapture.share < 0.97 && proof.windowCapture.colours > 4, proof.windowCapture);
    // the Settings tab where it is drawn now: content that loaded since the first look can move it
    const now = await evaluate(`(${pageState})()`);
    const t = now.target;
    const dpr = now.viewport.dpr;
    const ctl = t ? { x: Math.round(win.client.left + t.rect.x * dpr), y: Math.round(win.client.top + t.rect.y * dpr), w: Math.round(t.rect.w * dpr), h: Math.round(t.rect.h * dpr) } : null;
    if (ctl) {
      proof.controlCapture = { rect: ctl, ...win32("capture", ["-Out", join(out, "ui-screen-control.png"), "-X", ctl.x, "-Y", ctl.y, "-Width", ctl.w, "-Height", ctl.h]) };
      check("target control is drawn on screen", proof.controlCapture.colours >= 2 && proof.controlCapture.share < 0.99, proof.controlCapture);

      // 4. an OS click on the Settings tab; it must become the pressed tab
      const before = { path: now.path, pressed: now.pressed };
      proof.click = { target: t, at: { x: ctl.x + Math.round(ctl.w / 2), y: ctl.y + Math.round(ctl.h / 2) }, before };
      const watching = evaluate(inPageUntil(changed, 15000, before), 30000);
      win32("click", ["-ProcessId", app.pid, "-X", proof.click.at.x, "-Y", proof.click.at.y]);
      const after = await watching;
      proof.click.after = { met: after.met, path: after.state.path, pressed: after.state.pressed, text: after.state.rootText.slice(0, 200) };
      check("OS click selects the Settings tab", after.met, proof.click);
    } else {
      check("target control is drawn on screen", false, { reason: "no visible Settings tab", controls: now.controls.map((c) => c.text) });
      check("OS click selects the Settings tab", false, "no visible Settings tab to click");
    }
  }
  const shot = await page("Page.captureScreenshot", { format: "png", fromSurface: true });
  await writeFile(join(out, "ui-webview.png"), Buffer.from(shot.data, "base64"));

  // 5. the CSP violations the console reports when the app's start page loads again
  const loaded = nextEvent((m) => m.method === "Page.loadEventFired" && m.sessionId === session);
  await page("Page.navigate", { url: new URL("/", appUrl).href });
  await within(45000, "reloaded page", loaded);
  await evaluate(inPageUntil(ready, 45000), 60000);
  proof.console = consoleEntries;
  proof.cspViolations = consoleEntries.filter((e) => /content security policy|refused to (load|apply|execute|connect)/i.test(e.text));
  check("no CSP violations on load", proof.cspViolations.length === 0, proof.cspViolations.slice(0, 20));
} catch (e) {
  check("probe completed", false, String(e?.stack ?? e));
} finally {
  if (!proof.windowCapture) {
    try { proof.windowAtFailure = win32("state", ["-ProcessId", app.pid]); } catch (e) { proof.windowAtFailure = String(e); }
    // the whole screen is saved; the statistics cover the window when Win32 found one
    const w = proof.windowAtFailure?.window;
    const region = w ? [w.left, w.top, w.right - w.left, w.bottom - w.top] : [0, 0, 1, 1];
    try { proof.screenAtFailure = win32("capture", ["-Out", join(out, "ui-screen.png"), "-X", region[0], "-Y", region[1], "-Width", region[2], "-Height", region[3]]); } catch (e) { proof.screenAtFailure = String(e); }
  }
  proof.appOutput = output;
  proof.passed = proof.checks.length > 0 && proof.checks.every((c) => c.pass);
  await writeFile(join(out, "visual-proof.json"), JSON.stringify(proof, null, 2));
  for (const c of proof.checks) console.log(`${c.pass ? "PASS" : "FAIL"}  ${c.name}`);
  try { ws?.close(); } catch {}
  try { app.kill(); } catch {}
  deny.close();
}
if (!proof.passed) process.exit(1);
console.log("VISUAL-STARTUP-PASS");
