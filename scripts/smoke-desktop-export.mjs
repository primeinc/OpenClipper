// Run the ordinary packaged UI and native export path, not a test renderer.
// Seed a prepared project (bypass ASR/ML, not the media pipeline).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, readdir, writeFile } from "node:fs/promises";
import { makeIdentityVideo, readFrameTimeline, assertFrameTimeline } from "./frame-order-fixture.mjs";

export async function verifyDesktopExport({ evaluate, poll, directory, mode = "clean" }) {
  const terminalMode = mode.startsWith("fail-");
  const explicitSoftware = mode === "fail-explicit-software";
  const id = randomUUID();
  const mediaId = randomUUID();
  const name = "Frame identity desktop acceptance";
  const source = join(directory, id + "-numbered.mp4");
  const destination = join(directory, id + "-exported.mp4");
  const ids = Array.from({ length: 180 }, (_, i) => i);
  makeIdentityVideo(source, ids, { bFrames: mode === "native-monotonic" ? 0 : 3 });
  assertFrameTimeline(readFrameTimeline(source, 8), ids, ids.map(i => i / 30), "desktop fixture");
  const now = new Date().toISOString();
  const project = {
    id, name, description: null, status: "draft", projectType: "clipper",
    metadata: { version: 1, stage: "preview", sourceMediaFileId: mediaId, sourceNativePath: source,
      sourceFileName: "numbered.mp4", sourceDuration: 6, sourceWidth: 1280, sourceHeight: 720,
      clipStart: 0, clipEnd: 6, transcribedClipStart: 0, transcribedClipEnd: 6,
      skipAutoReframing: true, clipSourceMode: "manual", activeClipIndex: 0 },
    createdAt: now, updatedAt: now, user: null, videos: [], storageLocation: "local", localDirectoryPath: null,
  };
  const invoke = (cmd, args) => evaluate(`window.__TAURI__.core.invoke(${JSON.stringify(cmd)},${JSON.stringify(args)})`);
  const put = (namespace, key, payload) => invoke("local_record_put", { namespace, key, projectId: id, payload });
  const stepKeys = ["confirm_range", "transcribe", "analyze_faces", "analyze_subjects", "preview_ready"];
  const steps = stepKeys.map(stepKey => ({ id: randomUUID(), projectId: id, stepKey, status: "completed",
    progress: 1, startedAt: now, completedAt: now, errorMessage: null,
    metadata: stepKey === "confirm_range" ? { clipStart: 0, clipEnd: 6 } : null }));
  const clip = (startSec, endSec) => [{ index: 0, startSec, endSec, segments: [{ orderIndex: 0, startSec, endSec }] }];
  try {
    await invoke("local_project_put", { ownerId: "open-clipper-local-workspace-v1", project });
    await put("clipper-pipeline-steps", id, steps);
    await put("clipper-settings", id, { captions: { enabled: false }, branding: { kind: "off" },
      partsOverlay: { enabled: false }, formats: { enabledFormatIds: ["youtube"], quality: "standard",
        resolutionCap: "720p", decodeAcceleration: explicitSoftware ? "prefer-software" : "no-preference", encodeAcceleration: "no-preference",
        skipExisting: false }, audio: { mute: false, fadeInSec: 0, fadeOutSec: 0, normalize: false } });
    await put("clipper-range-words", id, [{ text: "Selected", start: .705, end: 1 }, { text: "clip", start: 5, end: 5.295 }]);
    await put("clipper-clips", id + ":auto-parts", clip(0, 6));
    await put("clipper-clips", id + ":manual", clip(.705, 5.295));
    await put("clipper-render-queue", id, { 0: ["youtube"] });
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
    console.log("PASS actual clip selection in packaged UI");
    await poll("Go to render queue", () => click("^Go to render queue$"), 30000);
    if (mode.startsWith("native-")) {
      // Stronger than the old injected picture: a WebCodecs decoder must not
      // participate at all in a desktop export. Any construction is a failure.
      await evaluate(`(() => {
        const NativeDecoder = globalThis.VideoDecoder;
        const state = { calls: 0, restore: () => { globalThis.VideoDecoder = NativeDecoder; } };
        globalThis.__clipperFault = state;
        globalThis.VideoDecoder = class extends NativeDecoder {
          constructor(init) { state.calls++; throw new Error("Browser video decoder used by native export"); }
        };
        return true;
      })()`);
    } else if (mode !== "clean") {
      // Read the actual future source picture using the independent decoder,
      // rather than relying on canvas access to the native asset URL.
      const futureMode = mode.endsWith("-future") || terminalMode;
      let futureBytes = "";
      if (futureMode) {
        const raw = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", source,
          "-vf", "select=eq(n\\,62),scale=320:180,format=rgba", "-frames:v", "1", "-f", "rawvideo", "pipe:1"],
          { windowsHide: true, maxBuffer: 1024 * 1024 });
        assert.equal(raw.status, 0, raw.error?.message ?? raw.stderr?.toString());
        assert.equal(raw.stdout.length, 320 * 180 * 4);
        let picture = 0;
        for (let bit = 0; bit < 8; bit++) if (raw.stdout[(90 * 320 + Math.floor((bit + .5) * 40)) * 4] > 128) picture |= 1 << bit;
        assert.equal(picture, 62, "Future decoded source picture identity");
        futureBytes = raw.stdout.toString("base64");
      }
      await evaluate(`(() => {
        const futureMode = ${JSON.stringify(futureMode)};
        const terminalMode = ${JSON.stringify(terminalMode)};
        const futureFrame = futureMode ? new VideoFrame(
          Uint8Array.from(atob(${JSON.stringify(futureBytes)}), c => c.charCodeAt(0)),
          { format: "RGBA", codedWidth: 320, codedHeight: 180, displayWidth: 1280, displayHeight: 720,
            timestamp: Math.round(62 / 30 * 1e6), duration: 33333 }
        ) : null;
        const NativeDecoder = globalThis.VideoDecoder;
        const state = { injected: false, injectionCount: 0, preferences: [], restore: () => { globalThis.VideoDecoder = NativeDecoder; futureFrame?.close(); } };
        globalThis.__clipperFault = state;
        globalThis.VideoDecoder = class extends NativeDecoder {
          constructor(init) {
            let count = 0, held = null, preference;
            super({ ...init, output: frame => {
              count++;
              if ((terminalMode || (!state.injected && preference !== "prefer-software")) && count === 33) {
                if (futureMode) {
                  state.injected = true;
                  state.injectionCount++;
                  state.swappedPts = [futureFrame.timestamp, frame.timestamp];
                  frame.close();
                  init.output(futureFrame.clone());
                } else held = frame;
                return;
              }
              if (held) {
                const previous = held;
                held = null;
                state.injected = true;
                state.swappedPts = [frame.timestamp, previous.timestamp];
                init.output(frame);
                init.output(previous);
              } else init.output(frame);
            }});
            this.setPreference = config => {
              preference = config.hardwareAcceleration || "no-preference";
              state.preferences.push(preference);
            };
            this.releaseHeld = () => { held?.close(); held = null; };
          }
          configure(config) { this.setPreference(config); return super.configure(config); }
          close() { this.releaseHeld(); return super.close(); }
        };
        return true;
      })()`);
    }
    await poll("Actual Render button", () => click("^Render 1 clip.*1 output"), 30000);
    console.log("PASS actual render button clicked");
    if (terminalMode) {
      const error = await poll("Render failed closed in packaged UI", async () => {
        const body = await evaluate("document.body.innerText");
        return body.includes("Video decoder frame timeline mismatch") ? body : false;
      }, 60000);
      const persisted = await invoke("clipper_exports_list", { projectId: id });
      const exportDir = await invoke("ensure_clipper_project_exports_dir", { projectId: id });
      const mp4Files = (await readdir(exportDir)).filter(name => name.endsWith(".mp4"));
      assert.equal(persisted.length, 0, "A terminal decode failure must not persist an export record");
      assert.deepEqual(mp4Files, [], "A terminal decode failure must not leave an MP4");
      const fault = await evaluate("({injected: __clipperFault.injected, injectionCount: __clipperFault.injectionCount, preferences: __clipperFault.preferences, swappedPts: __clipperFault.swappedPts})");
      assert.deepEqual(fault.preferences, explicitSoftware ? ["prefer-software"] : ["no-preference", "prefer-software"]);
      assert.equal(fault.injectionCount, explicitSoftware ? 1 : 2);
      console.log("PASS packaged terminal decoder failure", mode, JSON.stringify(fault));
      if (process.env.CLIPPER_DESKTOP_PROOF_DIR) {
        const output = process.env.CLIPPER_DESKTOP_PROOF_DIR;
        await mkdir(output, { recursive: true });
        await writeFile(join(output, mode + ".json"), JSON.stringify({ fault, error, exportedFiles: mp4Files, persistedExports: 0 }, null, 2));
      }
      return;
    }
    const record = await poll("Export persisted via native IPC", async () => {
      const records = await invoke("clipper_exports_list", { projectId: id });
      return records?.find(r => r.formatId === "youtube" && r.clipIndex === 0 && r.fileSize > 0) || false;
    }, 180000);
    console.log("Persisted export", JSON.stringify(record));
    await invoke("copy_clipper_export_file", { projectId: id, fileName: record.fileName, destinationPath: destination });
    const selected = Array.from({ length: 138 }, (_, i) => i + 21);
    const exportDir = await invoke("ensure_clipper_project_exports_dir", { projectId: id });
    const mp4Files = (await readdir(exportDir)).filter(name => name.endsWith(".mp4"));
    const persisted = await invoke("clipper_exports_list", { projectId: id });
    assert.deepEqual(mp4Files, [record.fileName], "A failed attempt must not leave a partial MP4");
    assert.equal(persisted.length, 1, "A failed attempt must not leave a second export record");
    const actual = readFrameTimeline(destination, 8);
    const expectedPts = selected.map(i => Math.max(0, i / 30 - .705));
    if (mode.startsWith("negative-control")) {
      const fault = await evaluate("({injected: __clipperFault.injected, preferences: __clipperFault.preferences, swappedPts: __clipperFault.swappedPts})");
      assert.equal(fault.injected, true, "Real decoder fault was not injected");
      assert.throws(() => assertFrameTimeline(actual, selected, expectedPts, "old packaged SELECT / EXPORT"), /Wrong frame content/);
      const first = actual.ids.findIndex((id, i) => id !== selected[i]);
      if (mode.endsWith("-future")) {
        assert.equal(actual.ids[first], 62, "One-second future picture did not reach saved MP4");
        assert.ok(actual.ids.filter(id => id === 62).length === 2, "Future picture was not duplicated later");
        assert.equal(selected[first], 32);
      }
      console.log("PASS old packaged negative control: genuine future-picture inversion caught", JSON.stringify({
        expected: selected.slice(first - 2, first + 5), actual: actual.ids.slice(first - 2, first + 5),
        outputIndex: first, fault,
      }));
    } else {
      assertFrameTimeline(actual, selected, expectedPts, "packaged SELECT / EXPORT " + mode);
      if (mode.startsWith("native-")) {
        assert.equal(await evaluate("globalThis.__clipperFault.calls"), 0, "Desktop export used browser video decoder");
        console.log("PASS desktop export uses owned native FFmpeg pictures exclusively");
      }
      if (mode.startsWith("recover-")) {
        const fault = await evaluate("({injected: __clipperFault.injected, preferences: __clipperFault.preferences, swappedPts: __clipperFault.swappedPts})");
        assert.equal(fault.injected, true);
        assert.ok(fault.preferences.includes("prefer-software"), "No software recovery: " + JSON.stringify(fault));
        console.log("PASS actual packaged automatic software recovery", JSON.stringify(fault));
      }
      console.log("PASS packaged SELECT / EXPORT " + mode + ": 138 exact source pictures and presentation timestamps");
    }
    if (process.env.CLIPPER_DESKTOP_PROOF_DIR) {
      const output = process.env.CLIPPER_DESKTOP_PROOF_DIR;
      await mkdir(output, { recursive: true });
      await copyFile(destination, join(output, mode + ".mp4"));
      await writeFile(join(output, mode + ".json"), JSON.stringify({
        expectedIds: selected, actualIds: actual.ids, expectedPts, actualPts: actual.timestamps,
        exportedFiles: mp4Files, persistedExports: persisted.length,
        fault: mode === "clean" ? null : mode.startsWith("native-") ? await evaluate("({calls: __clipperFault.calls})") : await evaluate("({injected: __clipperFault.injected, preferences: __clipperFault.preferences, swappedPts: __clipperFault.swappedPts})"),
      }, null, 2));
    }
  } catch (error) {
    console.error("Desktop export diagnostic:", await evaluate("document.body.innerText").catch(String));
    throw error;
  } finally {
    if (mode !== "clean") await evaluate("globalThis.__clipperFault?.restore()").catch(() => {});
  }
}
