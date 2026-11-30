// Real WebCodecs regression smoke, independent of the user's projects and app session.
// Requires Windows Edge and FFmpeg on PATH. Run: node scripts/smoke-render.mjs
import { build, preview } from "vite";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
import { makeIdentityVideo, readFrameTimeline, assertFrameTimeline, removeCompositionTiming, readReferenceVideo, assertReferenceVideo } from "./frame-order-fixture.mjs";

const temporary = await mkdtemp(join(tmpdir(), "clipper-webcodecs-"));
const sourceChannels = Number(process.env.SMOKE_CHANNELS || 1);
assert.ok([1, 2, 6].includes(sourceChannels), "SMOKE_CHANNELS must be 1, 2 or 6");
let server;
let browser;
let socket;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  const source = join(temporary, "source.mp4");
  const fixture = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=96000", "-t", "1.2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "96000", "-ac", String(sourceChannels), source], { windowsHide: true });
  assert.equal(fixture.status, 0, fixture.stderr?.toString());
  const encoded = (await readFile(source)).toString("base64");
  // Large luminance bands encode the presentation index, independently of timestamps.
  const width = 320, height = 180, count = 36;
  const raw = Buffer.alloc(width * height * count * 3);
  for (let n = 0; n < count; n++) {
    for (let x = 0; x < width; x++) {
      const value = n & (1 << Math.floor(x * 6 / width)) ? 235 : 16;
      for (let y = 0; y < height; y++) {
        const offset = ((n * height + y) * width + x) * 3;
        raw.fill(value, offset, offset + 3);
      }
    }
  }
  const identityFile = join(temporary, "frame-identity.mp4");
  const identityFixture = spawnSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24",
    "-s", "320x180", "-r", "30", "-i", "pipe:0", "-an", "-c:v", "libx264",
    "-pix_fmt", "yuv420p", "-bf", "3", "-g", "36", "-sc_threshold", "0", identityFile,
  ], { input: raw, windowsHide: true });
  assert.equal(identityFixture.status, 0, identityFixture.stderr?.toString());
  const identityEncoded = (await readFile(identityFile)).toString("base64");
  // A genuine VFR source: omit every fourth frame without changing presentation time.
  const vfrFile = join(temporary, "frame-identity-vfr.mp4");
  const vfrFixture = spawnSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-i", identityFile,
    "-vf", "select='not(eq(mod(n,4),2))'", "-fps_mode", "vfr",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "3", "-g", "36", "-sc_threshold", "0", vfrFile,
  ], { windowsHide: true });
  assert.equal(vfrFixture.status, 0, vfrFixture.stderr?.toString());
  const vfrEncoded = (await readFile(vfrFile)).toString("base64");
  // Multi-GOP, six-second source with a unique identity in every frame. The
  // 720p source also exercises the exact-size direct VideoFrame path.
  const longFile = join(temporary, "frame-identity-long.mp4");
  const longIds = Array.from({ length: 180 }, (_, i) => i);
  makeIdentityVideo(longFile, longIds);
  assertFrameTimeline(readFrameTimeline(longFile, 8), longIds, longIds.map(id => id / 30), "long input fixture");
  const longEncoded = (await readFile(longFile)).toString("base64");
  const noCttsSource = join(temporary, "ctts-source.mp4");
  const noCttsFile = join(temporary, "no-ctts.mp4");
  const noCttsIds = Array.from({ length: 60 }, (_, i) => i);
  makeIdentityVideo(noCttsSource, noCttsIds, { bits: 6, width: 320, height: 180 });
  removeCompositionTiming(noCttsSource, noCttsFile);
  assert.deepEqual(readFrameTimeline(noCttsFile).ids, noCttsIds, "Malformed-CTTS fixture must retain all pictures");
  const noCttsEncoded = (await readFile(noCttsFile)).toString("base64");
  const upstreamFile = process.env.CLIPPER_UPSTREAM_REORDER_FIXTURE;
  const upstreamReference = upstreamFile ? readReferenceVideo(upstreamFile) : null;
  if (upstreamReference) {
    assert.equal(upstreamReference.frames.length, 48, "Pinned #488 fixture frame count");
    assert.equal(upstreamReference.start, 0);
    assert.ok(Math.abs(upstreamReference.end - 2) < .001);
  }
  const upstreamVp9File = process.env.CLIPPER_UPSTREAM_VP9_FIXTURE;
  const upstreamVp9Reference = upstreamVp9File ? readReferenceVideo(upstreamVp9File, 320, 180) : null;
  if (upstreamVp9Reference) {
    assert.equal(upstreamVp9Reference.frames.length, 60, "Pinned #642 VP9 fixture frame count");
    assert.ok(Math.abs(upstreamVp9Reference.pts.at(-1) - 1.969) < .002);
  }
  const nativeTrimEncoded = process.env.CLIPPER_NATIVE_TRIM_FIXTURE
    ? (await readFile(process.env.CLIPPER_NATIVE_TRIM_FIXTURE)).toString("base64") : null;
  const outDir = join(temporary, "dist");
  const configFile = resolve("vite.config.ts");
  await build({
    configFile,
    publicDir: false,
    logLevel: "warn",
    build: {
      outDir,
      emptyOutDir: true,
      rollupOptions: {
        input: resolve("scripts/smoke-render-entry.mjs"),
        output: { entryFileNames: "smoke.js" },
      },
    },
  });
  await writeFile(join(outDir, "index.html"),
    '<!doctype html><title>Clipper WebCodecs smoke</title><script type="module" src="/smoke.js"></script>');
  if (upstreamFile) await writeFile(join(outDir, "__upstream-reorder.mp4"), await readFile(upstreamFile));
  if (upstreamVp9File) await writeFile(join(outDir, "__upstream-vp9.mkv"), await readFile(upstreamVp9File));
  server = await preview({ configFile, publicDir: false, build: { outDir },
    preview: { host: "127.0.0.1", port: 0, strictPort: false }, logLevel: "warn" });
  const port = server.httpServer.address().port;
  const profile = join(temporary, "edge-profile");
  const webviewHost = process.env.CLIPPER_WEBVIEW2_SMOKE_HOST;
  const url = `http://127.0.0.1:${port}/__smoke`;
  let debugPort;
  let hostReady = false;
  let sequence = 0;
  const requests = new Map();
  const runtimeExceptions = [];
  const handleResponse = (message) => {
    if (message.method === "Runtime.exceptionThrown") runtimeExceptions.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
    const pending = requests.get(message.id);
    if (pending) { requests.delete(message.id); pending(message); }
    if (message.method === "Runtime.consoleAPICalled" && message.params.args[0]?.value === "SMOKE") {
      console.log("SMOKE", ...message.params.args.slice(1).map(arg => arg.value ?? arg.description));
    }
  };
  if (webviewHost) {
    // Use WebView2's own CallDevToolsProtocolMethodAsync API instead of
    // exposing a debugging port or guessing a Chromium target's type/URL.
    browser = spawn(webviewHost, [url, profile], {
      windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    });
    const lines = createInterface({ input: browser.stdout });
    lines.on("line", line => {
      if (line === "WEBVIEW2_READY") hostReady = true;
      else if (line.startsWith("CDP ")) handleResponse(JSON.parse(line.slice(4)));
      else console.log(line);
    });
  } else {
    browser = spawn(process.env.EDGE_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", [
      "--headless=new", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "--disable-sync",
      "--autoplay-policy=no-user-gesture-required", url,
    ], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
  }
  let browserErrors = "";
  browser.stderr.on("data", chunk => { browserErrors = (browserErrors + chunk.toString()).slice(-16000); });
  browser.on("exit", (code, signal) => { if (code) console.error("Browser host exited", code, signal, browserErrors); });
  let target;
  for (let i = 0; i < 450; i++) {
    if (browser.exitCode !== null) throw new Error("Browser host exited: " + browserErrors);
    if (webviewHost) {
      if (hostReady) break;
    } else {
      try {
        if (!debugPort) debugPort = Number((await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]);
        if (debugPort) {
          const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(1000) })).json();
          target = targets.find(t => t.type === "page" && t.url.startsWith(url));
        }
        if (target?.webSocketDebuggerUrl) break;
      } catch { /* Wait for the isolated Edge target. */ }
    }
    await delay(200);
  }
  if (webviewHost) {
    assert.ok(hostReady, "WebView2 did not complete navigation: " + browserErrors);
  } else {
    assert.ok(target?.webSocketDebuggerUrl, "Browser did not start its isolated debugging session: " + browserErrors);
    socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((r, reject) => { socket.addEventListener("open", r, { once: true }); socket.addEventListener("error", reject, { once: true }); });
    socket.addEventListener("message", event => handleResponse(JSON.parse(event.data)));
  }
  const cdp = async (method, params = {}) => {
    const id = ++sequence;
    const response = new Promise(r => requests.set(id, r));
    const message = JSON.stringify({ id, method, params });
    if (webviewHost) browser.stdin.write(message + "\n");
    else socket.send(message);
    let timeout;
    let result;
    try {
      result = await Promise.race([response, new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`Timed out: ${method}: ${browserErrors}`)), 120_000);
      })]);
    } finally { clearTimeout(timeout); requests.delete(id); }
    if (result.error) throw new Error(JSON.stringify(result.error) + "\n" + browserErrors);
    return result.result;
  };
  await cdp("Runtime.enable");
  let pageReady = false;
  for (let i = 0; i < 300; i++) {
    try {
      const state = await cdp("Runtime.evaluate", { expression: "document.readyState === 'complete' && !!globalThis.__clipperSmoke", returnByValue: true });
      if (state.result.value) { pageReady = true; break; }
    } catch (error) {
      if (!String(error).includes("Cannot find default execution context")) throw error;
    }
    await delay(200);
  }
  assert.ok(pageReady, "Built smoke entry failed to load: " + runtimeExceptions.join("\n") + "\n" + browserErrors);
  const result = await cdp("Runtime.evaluate", { awaitPromise: true, returnByValue: true, expression: `(async () => {
    console.log("SMOKE", "loading export modules");
    const { runRenderClipJob, renderClipperFormat, DEFAULT_CLIPPER_SETTINGS, exportAudioConfig, CLIPPER_FORMAT_DEFS,
      Input, BlobSource, ALL_FORMATS, AudioSample, AudioSampleSource, BufferTarget, Mp4OutputFormat, Output, VideoSampleSink } =
      globalThis.__clipperSmoke;
    const bytes = Uint8Array.from(atob(${JSON.stringify(encoded)}), c => c.charCodeAt(0));
    const file = new File([bytes], 'source.mp4', { type: 'video/mp4' });
    const settings = structuredClone(DEFAULT_CLIPPER_SETTINGS);
    settings.captions.enabled = false;
    settings.branding = { ...settings.branding, kind: 'text', text: '' };
    settings.formats.resolutionCap = '720p';
    settings.formats.quality = 'draft';
    const context = { settings, captionGroups: [], faceCache: null, disabledCollageRegionIds: [],
      smartCropAnalysis: { clipStart: 0, clipEnd: 1.2, analyzerVersion: 'smoke', modelId: 'smoke', aspectTracks: {
        youtube: { targetAspectRatio: 16/9, samples: [
          { t: 0, crop: { x: 0, y: 0, width: 1280/1920, height: 720/1080 } },
          { t: 1.2, crop: { x: 0.05, y: 0.05, width: 1284/1920, height: 724/1080 } },
        ] },
      } },
    };
    const format = { id: 'youtube', platform: 'youtube', aspectId: '16-9', mode: 'crop' };
    const identityBytes = Uint8Array.from(atob(${JSON.stringify(identityEncoded)}), c => c.charCodeAt(0));
    const identitySource = new File([identityBytes], 'frame-identity.mp4', { type: 'video/mp4' });
    const renderIdentity = async (decode, encode, formatDef, scenario = "stitched") => {
      console.log("SMOKE", "stream export", formatDef.id, decode, encode);
      const identitySettings = structuredClone(settings);
      identitySettings.formats.decodeAcceleration = decode;
      identitySettings.formats.encodeAcceleration = encode;
      identitySettings.partsOverlay.enabled = false;
      const identityDiagnostics = [];
      const isLong = scenario.startsWith("long-");
      if (isLong || scenario === "upstream-avc" || scenario === "upstream-vp9") identitySettings.formats.quality = "high";
      // Exercise the desktop export muxer, including positional writes and finalization.
      let diskBytes = new Uint8Array();
      const outputSink = new WritableStream({
        write({ data, position }) {
          if (position + data.length > diskBytes.length) {
            const next = new Uint8Array(position + data.length);
            next.set(diskBytes);
            diskBytes = next;
          }
          diskBytes.set(data, position);
        },
      });
      const source = scenario === "upstream-vp9"
        ? new File([await (await fetch("/__upstream-vp9.mkv")).arrayBuffer()], "upstream-vp9.mkv", { type: "video/x-matroska" })
        : scenario === "upstream-avc"
        ? new File([await (await fetch("/__upstream-reorder.mp4")).arrayBuffer()], "upstream-reorder.mp4", { type: "video/mp4" })
        : scenario === "no-ctts"
        ? new File([Uint8Array.from(atob(${JSON.stringify(noCttsEncoded)}), c => c.charCodeAt(0))], "no-ctts.mp4", { type: "video/mp4" })
        : scenario === "native"
        ? new File([Uint8Array.from(atob(${JSON.stringify(nativeTrimEncoded)}), c => c.charCodeAt(0))],
          'native-trim.mp4', { type: 'video/mp4' })
        : scenario === "vfr"
          ? new File([Uint8Array.from(atob(${JSON.stringify(vfrEncoded)}), c => c.charCodeAt(0))],
            'frame-identity-vfr.mp4', { type: 'video/mp4' })
          : isLong
            ? new File([Uint8Array.from(atob(${JSON.stringify(longEncoded)}), c => c.charCodeAt(0))],
              "frame-identity-long.mp4", { type: "video/mp4" })
            : identitySource;
      let sourceTimeline = null;
      if (scenario === "upstream-vp9") {
        const sourceInput = new Input({ source: new BlobSource(source), formats: ALL_FORMATS });
        try {
          const track = await sourceInput.getPrimaryVideoTrack();
          const decodeSamples = async (...args) => {
            const values = [];
            for await (const sample of new VideoSampleSink(track, { hardwareAcceleration: decode }).samples(...args)) {
              values.push([sample.timestamp, sample.duration]);
              sample.close();
            }
            return values;
          };
          sourceTimeline = { full: await decodeSamples(), window: await decodeSamples(${JSON.stringify(upstreamVp9Reference?.start ?? 0)}, ${JSON.stringify(upstreamVp9Reference?.end ?? 0)}) };
        } finally { sourceInput.dispose(); }
      }
      const identityResult = await renderClipperFormat(source, formatDef, {
        ...context, settings: identitySettings, smartCropAnalysis: null, skipAutoReframing: scenario !== "long-direct",
      }, {
        clipWindow: { segments: scenario === "native" ? [{ startSec: 0, endSec: 0.495 }]
          : scenario === "vfr" ? [{ startSec: 0, endSec: 1.2 }]
          : scenario === "upstream-vp9" ? [{ startSec: ${JSON.stringify(upstreamVp9Reference?.start ?? 0)}, endSec: ${JSON.stringify(upstreamVp9Reference?.end ?? 0)} }]
          : scenario === "no-ctts" || scenario === "upstream-avc" ? [{ startSec: 0, endSec: 2 }]
          : isLong ? [{ startSec: 0.705, endSec: 5.295 }]
          : [{ startSec: 0.105, endSec: 0.495 }, { startSec: 0.705, endSec: 1.095 }] },
        outputSink,
        onDiagnostics: d => identityDiagnostics.push(d),
      });
      if (identityResult.kind !== 'disk-encoded') throw new Error('Stream export did not finalize');
      return { formatId: formatDef.id, decode, encode, scenario, sourceTimeline, mp4Bytes: Array.from(diskBytes),
        framePaths: [...new Set(identityDiagnostics.flatMap(d => d.sample?.path ? [d.sample.path] : []))],
        codecPreferences: identityDiagnostics.find(d => d.codecPreferences)?.codecPreferences };
    };
    const frameOrders = [];
    for (const [decode, encode] of [['no-preference', 'no-preference'], ['prefer-software', 'no-preference'], ['no-preference', 'prefer-software'], ['prefer-software', 'prefer-software']]) {
      frameOrders.push(await renderIdentity(decode, encode, format));
    }
    // The production render stage launches enabled formats together. Check the
    // actual default presets, not only one encoder and decoder at a time.
    frameOrders.push(...await Promise.all(CLIPPER_FORMAT_DEFS.filter(f => f.isDefaultEnabled)
      .map(f => renderIdentity('no-preference', 'no-preference', f))));
    if (${JSON.stringify(nativeTrimEncoded !== null)}) {
      frameOrders.push(await renderIdentity('no-preference', 'no-preference', format, 'native'));
    }
    frameOrders.push(await renderIdentity('no-preference', 'no-preference', format, 'vfr'));
    for (const scenario of ["long-direct", "long-canvas"]) {
      for (const preference of ["no-preference", "prefer-software"]) {
        frameOrders.push(await renderIdentity(preference, preference, format, scenario));
      }
    }
    for (const preference of ["no-preference", "prefer-software"]) {
      frameOrders.push(await renderIdentity(preference, preference, format, "no-ctts"));
      if (${JSON.stringify(upstreamReference !== null)}) {
        const portrait = { id: "youtube-shorts", platform: "youtube", aspectId: "9-16", mode: "crop" };
        frameOrders.push(await renderIdentity(preference, preference, portrait, "upstream-avc"));
      }
      if (${JSON.stringify(upstreamVp9Reference !== null)}) {
        frameOrders.push(await renderIdentity(preference, preference, format, "upstream-vp9"));
      }
    }
    console.log("SMOKE", "real decoder callback fault and export retry");
    // Negative-control injection: swap two actual decoded frames, retaining
    // their native picture data and PTS. No fabricated decoder samples.
    const NativeDecoder = globalThis.VideoDecoder;
    let injected = false;
    const decoderPreferences = [];
    const reportedErrors = [];
    const retryStages = [];
    class FaultDecoder extends NativeDecoder {
      constructor(init) {
        let count = 0;
        let held = null;
        let preference;
        super({ ...init, output: frame => {
          count++;
          if (!injected && preference !== "prefer-software" && count === 33) {
            held = frame;
            return;
          }
          if (held) {
            const previous = held;
            held = null;
            injected = true;
            init.output(frame);
            init.output(previous);
          } else {
            init.output(frame);
          }
        }});
        this.setPreference = config => { preference = config.hardwareAcceleration; decoderPreferences.push(preference || "no-preference"); };
        this.releaseHeld = () => { held?.close(); held = null; };
      }
      configure(config) { this.setPreference(config); return super.configure(config); }
      close() { this.releaseHeld(); return super.close(); }
    }
    globalThis.VideoDecoder = FaultDecoder;
    let retry;
    try {
      const retryFile = new File([Uint8Array.from(atob(${JSON.stringify(longEncoded)}), c => c.charCodeAt(0))],
        "retry-frame-identity.mp4", { type: "video/mp4" });
      const retrySettings = structuredClone(settings);
      retrySettings.partsOverlay.enabled = false;
      retrySettings.formats.decodeAcceleration = "no-preference";
      retrySettings.formats.encodeAcceleration = "no-preference";
      const clip = { index: 0, startSec: .705, endSec: 5.295, durationSec: 4.59,
        segments: [{ startSec: .705, endSec: 5.295 }], words: [], captionGroups: [], segmentTranscripts: [] };
      retry = await runRenderClipJob({ rangeTrimmedFile: retryFile, clips: [clip] },
        { ...context, settings: retrySettings, smartCropAnalysis: null, skipAutoReframing: true },
        { projectId: "frame-order-retry", clipIndex: 0, enabledFormatIds: ["youtube"],
          filenameStem: "retry", filenameTemplate: "{name}-{clip}-{platform}" },
        { stage: (_, message) => retryStages.push(message), stageProgress: () => {}, renderProgress: () => {} },
        { signal: new AbortController().signal, reportFailure: e => reportedErrors.push({ name: e.name, message: e.message }) });
    } finally {
      globalThis.VideoDecoder = NativeDecoder;
    }
    if (!injected || retry.error || retry.results.length !== 1 || !retry.results[0].blob) {
      throw new Error("Real decoder fault recovery failed: " + JSON.stringify({ injected,
        error: retry.error?.message, reportedErrors, retryStages, decoderPreferences }));
    }
    const retryProof = { injected, decoderPreferences, reportedErrors, retryStages,
      bytes: Array.from(new Uint8Array(await retry.results[0].blob.arrayBuffer())) };
    console.log("SMOKE", "memory export and audio checks");
    const diagnostics = [];
    const result = await renderClipperFormat(file, format, context, {
      clipWindow: { segments: [{ startSec: 0.1, endSec: 0.5 }, { startSec: 0.7, endSec: 1.1 }] },
      onDiagnostics: d => diagnostics.push(d),
    });
    const input = new Input({ source: new BlobSource(result.blob), formats: ALL_FORMATS });
    try {
      const video = await input.getPrimaryVideoTrack();
      const audio = await input.getPrimaryAudioTrack();
      settings.captions.enabled = true;
      settings.branding.text = 'Smoke';
      await renderClipperFormat(file, format, context, {
        clipWindow: { segments: [{ startSec: 0, endSec: 0.3 }] },
      });
      const controller = new AbortController();
      let cancelled = false;
      try {
        await renderClipperFormat(file, format, context, {
          signal: controller.signal, clipWindow: { segments: [{ startSec: 0, endSec: 1.1 }] },
          onProgress: ratio => { if (ratio > 0) controller.abort(); },
        });
      } catch (error) { cancelled = error.name === 'AbortError'; }
      // Cross the resampler's five-second buffer boundary and encode both stereo chunks and the final remainder.
      const sampleRate = 48000;
      const audioFrameCount = sampleRate * 5 + 1025;
      let framesEncoded = 0;
      let largestAudioInput = 0;
      let largestAudioTimestampGap = 0;
      const audioOutput = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });
      const audioSource = new AudioSampleSource({
        ...exportAudioConfig(2),
        onEncodedSample: sample => {
          largestAudioTimestampGap = Math.max(largestAudioTimestampGap, Math.abs(sample.timestamp * sampleRate - framesEncoded));
          framesEncoded += sample.numberOfFrames;
          largestAudioInput = Math.max(largestAudioInput, sample.numberOfFrames);
        },
      });
      audioOutput.addAudioTrack(audioSource);
      await audioOutput.start();
      const audioSample = new AudioSample({
        data: new Float32Array(audioFrameCount * 2), format: 'f32', numberOfChannels: 2, sampleRate, timestamp: 0,
      });
      try { await audioSource.add(audioSample); } finally { audioSample.close(); }
      audioSource.close();
      await audioOutput.finalize();
      return { frameOrders, retryProof, cancelled, width: video.codedWidth, height: video.codedHeight, sampleRate: audio.sampleRate,
        channels: audio.numberOfChannels, duration: await input.computeDuration(), bytes: result.blob.size,
        framesEncoded, largestAudioInput, largestAudioTimestampGap,
        sampleSizes: [...new Set(diagnostics.filter(d => d.sample).map(d => d.sample.width + 'x' + d.sample.height))] };
    } finally { input.dispose(); }
  })()` });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  const value = result.result.value;
  assert.deepEqual([value.width, value.height, value.sampleRate, value.channels], [1280, 720, 48_000, sourceChannels === 1 ? 1 : 2]);
  assert.ok(Math.abs(value.duration - 0.8) < 0.08, `Incorrect stitched duration: ${value.duration}`);
  assert.deepEqual(value.sampleSizes, ["1280x720"]);
  const stitchedIds = [...Array.from({ length: 12 }, (_, i) => i + 3), ...Array.from({ length: 12 }, (_, i) => i + 21)];
  assert.equal(value.frameOrders.filter(order => order.scenario === "native").length, nativeTrimEncoded === null ? 0 : 1);
  assert.equal(value.frameOrders.filter(order => order.scenario === "vfr").length, 1);
  assert.equal(value.frameOrders.filter(order => order.scenario === "long-direct").length, 2);
  assert.equal(value.frameOrders.filter(order => order.scenario === "long-canvas").length, 2);
  assert.equal(value.frameOrders.filter(order => order.scenario === "no-ctts").length, 2);
  assert.equal(value.frameOrders.filter(order => order.scenario === "upstream-avc").length, upstreamReference ? 2 : 0);
  assert.equal(value.frameOrders.filter(order => order.scenario === "upstream-vp9").length, upstreamVp9Reference ? 2 : 0);
  for (const [index, order] of value.frameOrders.entries()) {
    const isLong = order.scenario.startsWith("long-");
    const expectedIds = order.scenario === "native" ? Array.from({ length: 15 }, (_, i) => i)
      : order.scenario === "vfr" ? Array.from({ length: 36 }, (_, i) => i).filter(i => i % 4 !== 2)
      : order.scenario === "no-ctts" ? noCttsIds
      : isLong ? Array.from({ length: 138 }, (_, i) => i + 21)
      : stitchedIds;
    const expectedPts = expectedIds.map(id => isLong ? Math.max(0, id / 30 - 0.705)
      : order.scenario !== "stitched" ? id / 30
      : id < 21 ? Math.max(0, id / 30 - 0.105) : 0.39 + Math.max(0, id / 30 - 0.705));
    const label = `${order.scenario}/${order.formatId}: ${order.decode}/${order.encode}`;
    const file = join(temporary, `identity-export-${index}.mp4`);
    await writeFile(file, Buffer.from(order.mp4Bytes));
    delete order.mp4Bytes;
    // Decode the exported MP4 independently, not with the library under test.
    if (order.scenario === "upstream-vp9") {
      const actual = readReferenceVideo(file, 320, 180);
      console.log("VP9 DIAG", JSON.stringify({ label, expected: { pts: upstreamVp9Reference.pts, start: upstreamVp9Reference.start, end: upstreamVp9Reference.end }, actual: actual.pts, sourceTimeline: order.sourceTimeline }));
      order.reference = assertReferenceVideo(actual, upstreamVp9Reference, label);
    } else if (order.scenario === "upstream-avc") {
      order.reference = assertReferenceVideo(readReferenceVideo(file), upstreamReference, label);
    } else {
      const timeline = readFrameTimeline(file, isLong ? 8 : 6);
      assertFrameTimeline(timeline, expectedIds, expectedPts, label);
      Object.assign(order, timeline);
    }
    if (isLong) assert.deepEqual(order.framePaths, [order.scenario === "long-direct" ? "direct" : "canvas"], label);
    assert.equal(order.codecPreferences?.decode, order.decode);
    assert.equal(order.codecPreferences?.requestedEncode, order.encode);
    if (order.encode === "prefer-software") assert.equal(order.codecPreferences?.selectedEncode, "prefer-software");
  }
  assert.equal(value.retryProof.injected, true);
  assert.ok(value.retryProof.reportedErrors.some(error => error.name === "FrameTimelineError"), JSON.stringify(value.retryProof.reportedErrors));
  assert.ok(value.retryProof.retryStages.some(message => message.includes("software decoding")));
  assert.ok(value.retryProof.decoderPreferences.includes("prefer-software"));
  const retryPath = join(temporary, "retry-export.mp4");
  await writeFile(retryPath, Buffer.from(value.retryProof.bytes));
  delete value.retryProof.bytes;
  const retryIds = Array.from({ length: 138 }, (_, i) => i + 21);
  assertFrameTimeline(readFrameTimeline(retryPath, 8), retryIds, retryIds.map(i => Math.max(0, i / 30 - .705)), "recovered export after actual decoder callback inversion");
  assert.equal(value.cancelled, true, "Render did not cancel cleanly");
  assert.equal(value.framesEncoded, 48_000 * 5 + 1025, "Audio samples were lost while splitting");
  assert.equal(value.largestAudioInput, 1024, "AAC encoder received an oversized PCM block");
  assert.ok(value.largestAudioTimestampGap < 0.5, "AAC input chunks introduced a gap in the audio timeline");
  console.log("WebCodecs render passed:", JSON.stringify(value));
  // Browser.close may terminate the target before its CDP reply arrives.
  // The finally block owns teardown; do not await a reply from a closed browser.
} finally {
  if (socket?.readyState === WebSocket.OPEN) {
    if (!process.env.CLIPPER_WEBVIEW2_SMOKE_HOST) socket.send(JSON.stringify({ id: 999999, method: "Browser.close" }));
    await delay(500);
  }
  socket?.close();
  if (process.env.CLIPPER_WEBVIEW2_SMOKE_HOST && browser?.stdin?.writable) {
    browser.stdin.end();
    for (let i = 0; i < 25 && browser.exitCode === null; i++) await delay(200);
  }
  if (browser && browser.exitCode === null) spawnSync("taskkill.exe", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore" });
  if (server) await new Promise((resolve, reject) => server.httpServer.close(error => error ? reject(error) : resolve()));
  // Only this script's unique mkdtemp directory is removed.
  await rm(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
