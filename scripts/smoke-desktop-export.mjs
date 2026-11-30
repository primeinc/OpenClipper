// Packaged UI acceptance: drive the real Select -> Export workflow and inspect
// the persisted MP4 independently. No alternate renderer or encoder test host.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { copyFile, mkdir, readdir, writeFile } from "node:fs/promises";
import { makeIdentityVideo, readFrameTimeline, assertFrameTimeline, removeCompositionTiming, readReferenceVideo, assertReferenceVideo } from "./frame-order-fixture.mjs";

const CASES = {
  clean: {},
  "native-bframes": {},
  "native-invalid-response": { corruptTransport: true },
  "native-stitch-audio": { stitch: true },
  "native-monotonic": { bFrames: 0 },
  "native-direct": { direct: true },
  "native-no-ctts": { noCtts: true },
  "native-stress": { frameCount: 600, bits: 10, width: 1920, height: 1080, formatIds: ["youtube", "twitter"] },
  "native-avc-fixture": { fixture: "CLIPPER_UPSTREAM_REORDER_FIXTURE", width: 1080, height: 1920, formatIds: ["vertical-short"], minDistinguishable: 40 },
  "native-vp9-fixture": { fixture: "CLIPPER_UPSTREAM_VP9_FIXTURE", width: 320, height: 180, formatIds: ["youtube"], minDistinguishable: 33 },
};

export async function verifyDesktopExport({ evaluate, poll, directory, mode = "clean" }) {
  const scenario = CASES[mode];
  assert.ok(scenario, "Unknown desktop export case: " + mode);
  const {
    frameCount = 180, bits = 8, width = 1280, height = 720,
    bFrames = 3, formatIds = ["youtube"], noCtts = false, direct = false,
    fixture, minDistinguishable, stitch = false, corruptTransport = false,
  } = scenario;
  const id = randomUUID();
  const mediaId = randomUUID();
  const ext = mode === "native-vp9-fixture" ? "mkv" : "mp4";
  const source = join(directory, id + "-source." + ext);
  const name = "Frame identity desktop acceptance: " + mode;
  const ids = Array.from({ length: frameCount }, (_, i) => i);
  let reference, duration, start, end;
  if (fixture) {
    assert.ok(process.env[fixture], "Missing pinned upstream fixture: " + fixture);
    await copyFile(process.env[fixture], source);
    reference = readReferenceVideo(source, mode === "native-avc-fixture" ? 180 : 320, mode === "native-avc-fixture" ? 320 : 180);
    duration = 2;
    start = 0;
    end = duration;
    assert.equal(reference.frames.length, mode === "native-avc-fixture" ? 48 : 60);
  } else {
    const pristine = noCtts || stitch ? source + ".pristine.mp4" : source;
    makeIdentityVideo(pristine, ids, { bits, width, height, bFrames });
    assertFrameTimeline(readFrameTimeline(pristine, bits), ids, ids.map(i => i / 30), "source fixture");
    if (stitch) {
      const audio = spawnSync("ffmpeg", ["-v", "error", "-i", pristine, "-f", "lavfi", "-i", "aevalsrc=0.18*sin(2*PI*if(lt(t\\,2)\\,440\\,if(lt(t\\,4)\\,880\\,1320))*t):s=48000:d=6", "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac", "-b:a", "128k", source], { windowsHide: true, encoding: "utf8" });
      assert.equal(audio.status, 0, audio.stderr);
      assertFrameTimeline(readFrameTimeline(source, bits), ids, ids.map(i => i / 30), "stitched A/V source");
    }
    if (noCtts) {
      removeCompositionTiming(pristine, source);
      // The missing composition table corrupts PTS, not picture order.
      assert.deepEqual(readFrameTimeline(source, bits).ids, ids);
    }
    duration = frameCount / 30;
    start = .705;
    end = duration - .705;
  }
  const now = new Date().toISOString();
  const project = {
    id, name, description: null, status: "draft", projectType: "clipper",
    metadata: { version: 1, stage: "preview", sourceMediaFileId: mediaId, sourceNativePath: source,
      sourceFileName: "numbered." + ext, sourceDuration: duration, sourceWidth: width, sourceHeight: height,
      clipStart: 0, clipEnd: duration, transcribedClipStart: 0, transcribedClipEnd: duration,
      skipAutoReframing: !direct, clipSourceMode: stitch ? "ai" : "manual", activeClipIndex: 0 },
    createdAt: now, updatedAt: now, user: null, videos: [], storageLocation: "local", localDirectoryPath: null,
  };
  const invoke = (cmd, args) => evaluate(`window.__TAURI__.core.invoke(${JSON.stringify(cmd)},${JSON.stringify(args)})`);
  const put = (namespace, key, payload) => invoke("local_record_put", { namespace, key, projectId: id, payload });
  const stepKeys = ["confirm_range", "transcribe", "analyze_faces", "analyze_subjects", "preview_ready"];
  const steps = stepKeys.map(stepKey => ({ id: randomUUID(), projectId: id, stepKey, status: "completed",
    progress: 1, startedAt: now, completedAt: now, errorMessage: null,
    metadata: stepKey === "confirm_range" ? { clipStart: 0, clipEnd: duration } : stepKey === "analyze_subjects" && direct ? { analyzerVersion: "autoflip-v47-stable-split-panels" } : null }));
  const segments = stitch ? [{ orderIndex: 0, startSec: .705, endSec: 1.295 }, { orderIndex: 1, startSec: 4.105, endSec: 5.295 }] : [{ orderIndex: 0, startSec: start, endSec: end }];
  const clip = (startSec, endSec) => [{ index: 0, startSec, endSec, segments: startSec === start && endSec === end ? segments : [{ orderIndex: 0, startSec, endSec }] }];
  let forbidsBrowser = false;
  try {
    await invoke("local_project_put", { ownerId: "open-clipper-local-workspace-v1", project });
    await put("clipper-pipeline-steps", id, steps);
    if (direct) {
      // Reopen a completed analysis, as a user would. No vision inference is
      // required for the known full-frame viewport on this synthetic source.
      // The packaged renderer still performs the actual crop and encode.
      await invoke("ensure_clipper_project_data_dir", { projectId: id });
      await invoke("write_clipper_project_data_file", {
        projectId: id, fileName: "face_detections.json",
        contents: JSON.stringify({
          detectorVersion: "winml-clipper-vision-v1-policy3", engine: "winml",
          clipStart: 0, clipEnd: duration,
          samples: [{ time: 0, faces: [], frameW: width, frameH: height }],
        }),
      });
      await invoke("write_clipper_project_data_file", {
        projectId: id, fileName: "smart_crop_analysis.json",
        contents: JSON.stringify({
          renderSchemaVersion: 1, analyzerVersion: "autoflip-v47-stable-split-panels",
          modelId: "clipper-vision-v7-yolox-s-yunet-multiscale", engine: "winml",
          clipStart: 0, clipEnd: duration, cameraSmoothing: "smooth",
          layoutTracks: { "16-9": { targetAspectRatio: 16 / 9, samples: [
            { t: 0, mode: "single-crop", viewports: [{ x: 0, y: 0, width: 1, height: 1 }] },
            { t: duration, mode: "single-crop", viewports: [{ x: 0, y: 0, width: 1, height: 1 }] },
          ] } },
        }),
      });
    }
    await put("clipper-settings", id, { captions: { enabled: false }, branding: { kind: "off" },
      partsOverlay: { enabled: false }, formats: { enabledFormatIds: formatIds, quality: "standard",
        resolutionCap: height === 1080 && width === 1920 ? "1080p" : "720p", encodeAcceleration: "no-preference",
        skipExisting: false }, audio: { mute: false, fadeInSec: 0, fadeOutSec: 0, normalize: false } });
    await put("clipper-range-words", id, stitch ? [
      { text: "Before", start: 0, end: .705 },
      { text: "First", start: .705, end: 1.295 },
      { text: "Omitted", start: 1.295, end: 4.105 },
      { text: "Second", start: 4.105, end: 5.295 },
      { text: "After", start: 5.295, end: duration },
    ] : [{ text: "Selected", start, end: Math.min(start + .2, end) },
      { text: "clip", start: Math.max(start, end - .295), end }]);
    await put("clipper-clips", id + ":auto-parts", clip(0, duration));
    if (stitch) {
      // The real AI clip restore uses word indices. Adjacent words constrain
      // padding exactly to the selected intervals, even with an audio envelope.
      await put("clipper-clips", id + ":ai", [{ index: 0, startSec: start, endSec: end, segments: segments.map((segment, i) => ({ ...segment, wordStartIdx: i * 2 + 1, wordEndIdx: i * 2 + 1 })) }]);
    } else await put("clipper-clips", id + ":manual", clip(start, end));
    await put("clipper-render-queue", id, { 0: formatIds });
    await evaluate(`(() => { history.pushState({}, "", "/clipper/${id}"); dispatchEvent(new PopStateEvent("popstate")); return location.pathname; })()`);
    const click = (pattern, selector = 'button,[role="button"]') => evaluate(`(() => {
      const regex = new RegExp(${JSON.stringify(pattern)}, "i");
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e =>
        e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0 && !e.disabled &&
        regex.test(e.innerText?.trim() || e.getAttribute("aria-label") || ""));
      if (!el) return false;
      el.click(); return true;
    })()`);
    await poll("Prepared project: Select clip", () => click("^Clip 1\\b", '[role="button"]'), 30000);
    console.log("PASS actual clip selection in packaged UI", mode);
    await poll("Go to render queue", () => click("^Go to render queue$"), 30000);
    if (mode !== "clean") {
      // The real old negative control lives at b788a6f5. A native export must
      // not construct a browser video decoder at all, including on B-free media.
      await evaluate(`(() => {
        const NativeDecoder = globalThis.VideoDecoder;
        const NativeFrame = globalThis.VideoFrame;
        const state = { calls: 0, directCrops: 0, canvasFrames: 0, restore: () => {
          globalThis.VideoDecoder = NativeDecoder;
          globalThis.VideoFrame = NativeFrame;
        } };
        if (${JSON.stringify(direct)}) {
          globalThis.VideoFrame = new Proxy(NativeFrame, {
            construct(target, args) {
              if (args[0] instanceof target && args[1]?.visibleRect) state.directCrops++;
              if (args[0] instanceof OffscreenCanvas) state.canvasFrames++;
              return Reflect.construct(target, args);
            },
          });
        }
        if (${JSON.stringify(corruptTransport)}) {
          // Tauri 2.11.5 core.js exposes the actual callback Map for debugging.
          // Mutate one genuine raw frame response, not the exported file.
          const callbacks = window.__TAURI_INTERNALS__.callbacks;
          const originalSet = callbacks.set;
          const originalRestore = state.restore;
          state.responses = 0;
          state.injected = 0;
          callbacks.set = function(key, callback) {
            return originalSet.call(this, key, function(data) {
              if (data instanceof ArrayBuffer && data.byteLength === 64 + 1280 * 720 * 3 / 2) {
                const header = new DataView(data);
                if (header.getUint32(0, true) === 1 && header.getUint32(8, true) === 1280
                  && header.getUint32(12, true) === 720 && ++state.responses === 12) {
                  header.setUint32(4, header.getUint32(4, true) + 1, true);
                  state.injected++;
                }
              }
              return callback(data);
            });
          };
          state.restore = () => { delete callbacks.set; originalRestore(); };
        }
        globalThis.__clipperFault = state;
        globalThis.VideoDecoder = class extends NativeDecoder {
          constructor(init) { state.calls++; throw new Error("Browser video decoder used by native export"); }
        };
        return true;
      })()`);
      forbidsBrowser = true;
    }
    const renderStart = performance.now();
    await poll("Actual Render button", () => click("^Render 1 clip.*" + formatIds.length + " output"), 30000);
    console.log("PASS actual render button clicked", mode);
    if (corruptTransport) {
      const diagnostic = await poll("Actual renderer reports rejected native sequence", async () => {
        const body = await evaluate("document.body.innerText");
        return body.includes("Invalid native export picture metadata or sequence") ? body : false;
      }, 60000);
      const persisted = await invoke("clipper_exports_list", { projectId: id });
      const exportDir = await invoke("ensure_clipper_project_exports_dir", { projectId: id });
      const mp4Files = (await readdir(exportDir)).filter(file => file.endsWith(".mp4"));
      const state = await evaluate("({ calls: __clipperFault.calls, responses: __clipperFault.responses, injected: __clipperFault.injected })");
      assert.deepEqual(persisted, [], "Invalid native frame must not persist an export");
      assert.deepEqual(mp4Files, [], "Invalid native frame must not leave an MP4");
      assert.equal(state.injected, 1);
      assert.equal(state.responses, 12);
      assert.equal(state.calls, 0);
      const receipt = { mode, state, persistedExports: 0, exportedFiles: [], error: diagnostic.includes("Invalid native export picture metadata or sequence") };
      console.log("PASS packaged native transport rejection", JSON.stringify(receipt));
      if (process.env.CLIPPER_DESKTOP_PROOF_DIR) await writeFile(join(process.env.CLIPPER_DESKTOP_PROOF_DIR, mode + ".json"), JSON.stringify(receipt, null, 2));
      return;
    }
    const persisted = await poll("All selected exports persisted via native IPC", async () => {
      const records = await invoke("clipper_exports_list", { projectId: id });
      return formatIds.every(formatId => records?.some(r => r.formatId === formatId && r.clipIndex === 0 && r.fileSize > 0)) ? records : false;
    }, 240000);
    const elapsed = (performance.now() - renderStart) / 1000;
    const exportDir = await invoke("ensure_clipper_project_exports_dir", { projectId: id });
    const mp4Files = (await readdir(exportDir)).filter(file => file.endsWith(".mp4")).sort();
    assert.equal(persisted.length, formatIds.length, "Unexpected export record count");
    assert.deepEqual(mp4Files, persisted.map(record => record.fileName).sort(), "Unexpected extra or partial MP4");
    const results = [];
    for (const record of persisted) {
      const destination = join(directory, id + "-" + record.formatId + ".mp4");
      await invoke("copy_clipper_export_file", { projectId: id, fileName: record.fileName, destinationPath: destination });
      let actual, expectedIds, expectedPts;
      if (reference) {
        const result = readReferenceVideo(destination, mode === "native-avc-fixture" ? 180 : 320, mode === "native-avc-fixture" ? 320 : 180);
        actual = assertReferenceVideo(result, reference, mode + " " + record.formatId, minDistinguishable);
      } else {
        expectedIds = [];
        expectedPts = [];
        let offset = 0;
        for (const segment of segments) {
          const selected = ids.filter(i => (i + 1) / 30 > segment.startSec && i / 30 < segment.endSec);
          expectedIds.push(...selected);
          expectedPts.push(...selected.map(i => offset + Math.max(0, i / 30 - segment.startSec)));
          offset += segment.endSec - segment.startSec;
        }
        actual = readFrameTimeline(destination, bits);
        assertFrameTimeline(actual, expectedIds, expectedPts, mode + " " + record.formatId);
      }
      let audioProof;
      if (stitch) {
        const decoded = spawnSync("ffmpeg", ["-v", "error", "-i", destination, "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "f32le", "-"], { windowsHide: true, maxBuffer: 1024 * 1024 });
        assert.equal(decoded.status, 0, decoded.stderr?.toString());
        const pcm = decoded.stdout;
        const seconds = pcm.length / 4 / 48000;
        assert.ok(Math.abs(seconds - 1.78) <= .05, "Audio length is not the sum of the two selected windows: " + seconds);
        const tone = (start, end, expectedHz) => {
          let crossings = 0, sum = 0, prior = pcm.readFloatLE(Math.round(start * 48000) * 4);
          const samples = Math.round((end - start) * 48000);
          for (let i = 0; i < samples; i++) {
            const value = pcm.readFloatLE((Math.round(start * 48000) + i) * 4);
            if (prior <= 0 && value > 0) crossings++;
            prior = value;
            sum += value * value;
          }
          const rms = Math.sqrt(sum / samples), hz = crossings / (end - start);
          assert.ok(rms > .01 && Math.abs(hz - expectedHz) < expectedHz * .03, "Wrong stitched audio segment: " + JSON.stringify({ hz, rms, expectedHz }));
          return { hz, rms };
        };
        audioProof = { duration: seconds, first: tone(.1, .45, 440), second: tone(.75, 1.6, 1320) };
      }
      results.push({ formatId: record.formatId, actual, expectedIds, expectedPts, audioProof });
      if (process.env.CLIPPER_DESKTOP_PROOF_DIR) {
        const output = process.env.CLIPPER_DESKTOP_PROOF_DIR;
        await mkdir(output, { recursive: true });
        await copyFile(destination, join(output, mode + "-" + record.formatId + ".mp4"));
      }
      console.log("PASS packaged SELECT / EXPORT", mode, record.formatId,
        reference ? JSON.stringify(actual) : actual.ids.length + " exact pictures and PTS");
    }
    if (forbidsBrowser) assert.equal(await evaluate("globalThis.__clipperFault.calls"), 0, "Desktop export used browser video decoder");
    const renderPath = direct ? await evaluate("({ directCrops: globalThis.__clipperFault.directCrops, canvasFrames: globalThis.__clipperFault.canvasFrames })") : null;
    if (direct) {
      assert.ok(renderPath.directCrops >= results[0].expectedIds.length, "Direct crop path did not execute for every selected picture");
      assert.equal(renderPath.canvasFrames, 0, "Direct crop unexpectedly constructed canvas-backed pictures");
    }
    const receipt = { mode, elapsedSec: Number(elapsed.toFixed(3)), renderedMediaSec: segments.reduce((sum, s) => sum + s.endSec - s.startSec, 0) * formatIds.length,
      sourceWidth: width, sourceHeight: height, outputs: results.length, renderPath, browserVideoDecoderConstructions: forbidsBrowser ? 0 : null,
      pictureChecks: results.reduce((sum, r) => sum + (r.actual.ids?.length ?? r.actual.frames), 0),
      exportedFiles: mp4Files, persistedExports: persisted.length, results };
    console.log("PASS packaged native frame acceptance", JSON.stringify({ ...receipt, results: undefined }));
    if (process.env.CLIPPER_DESKTOP_PROOF_DIR) await writeFile(join(process.env.CLIPPER_DESKTOP_PROOF_DIR, mode + ".json"), JSON.stringify(receipt, null, 2));
  } catch (error) {
    console.error("Desktop export diagnostic:", await evaluate("document.body.innerText").catch(String));
    throw error;
  } finally {
    if (forbidsBrowser) await evaluate("globalThis.__clipperFault?.restore()").catch(() => {});
  }
}
