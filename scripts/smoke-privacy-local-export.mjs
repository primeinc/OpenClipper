// Run the ordinary packaged UI and native export path, not a test renderer.
// Seed a prepared project (bypass ASR/ML, not the media pipeline).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { copyFile, readFile, stat, readdir, rm } from "node:fs/promises";
import { makeIdentityVideo, readFrameTimeline, assertFrameTimeline } from "./frame-order-fixture.mjs";

export async function verifyDesktopExport({ evaluate, poll, directory, nativeDialog, reject }) {
  const id = randomUUID();
  const mediaId = randomUUID();
  const name = "Frame identity desktop acceptance";
  const source = join(directory, id + "-numbered.mp4");
  const destination = join(directory, id + "-exported.mp4");
  const ids = Array.from({ length: 180 }, (_, i) => i);
  makeIdentityVideo(source, ids);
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
        resolutionCap: "720p", decodeAcceleration: "no-preference", encodeAcceleration: "no-preference",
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
    await poll("Actual Render button", () => click("^Render 1 clip.*1 output"), 30000);
    console.log("PASS actual render button clicked");
    const record = await poll("Export persisted via native IPC", async () => {
      const records = await invoke("clipper_exports_list", { projectId: id });
      return records?.find(r => r.formatId === "youtube" && r.clipIndex === 0 && r.fileSize > 0) || false;
    }, 180000);
    console.log("Persisted export", JSON.stringify(record));
    await nativeDialog("copy_clipper_export_file", { projectId: id, fileName: record.fileName, destinationPath: destination }, "Confirm local export copy", "Cancel");
    await nativeDialog("copy_clipper_export_file", { projectId: id, fileName: record.fileName, destinationPath: destination }, "Confirm local export copy");
    const selected = Array.from({ length: 138 }, (_, i) => i + 21);
    const exportDir = await invoke("ensure_clipper_project_exports_dir", { projectId: id });
    const mp4Files = (await readdir(exportDir)).filter(name => name.endsWith(".mp4"));
    const persisted = await invoke("clipper_exports_list", { projectId: id });
    assert.deepEqual(mp4Files, [record.fileName], "A failed attempt must not leave a partial MP4");
    assert.equal(persisted.length, 1, "A failed attempt must not leave a second export record");
    const actual = readFrameTimeline(destination, 8);
    const expectedPts = selected.map(i => Math.max(0, i / 30 - .705));
    assertFrameTimeline(actual, selected, expectedPts, "privacy packaged local render");
    console.log("PASS 138 rendered pictures and their presentation timestamps");
    const publish = {exportId:record.id,provider:"youtube-publish",title:"Synthetic local privacy fixture",description:"",privacyStatus:"private",madeForKids:false,retryUncertain:false};
    await reject("publish_direct_export",{input:publish},/enable|privacy/i);
    const grant={projectId:id,provider:"youtube-publish",enabled:true,remind:true};
    await nativeDialog("set_project_privacy",grant,"Project privacy");
    await invoke("set_cloud_key",{provider:"youtube-publish",apiKey:"privacy-smoke-not-a-real-key",remember:false});
    try {
      await reject("publish_direct_export",{input:{...publish,provider:"x-publish",privacyStatus:null,madeForKids:null}},/enable|privacy/i);
      await nativeDialog("publish_direct_export",{input:publish},"Confirm publication","Cancel");
      // The original GrepCut file-picker ceremony was intentionally removed.
      // A cancelled native publication confirmation must not create a receipt or egress.
      const receipts=await invoke("clipper_export_publishes_list",{exportId:record.id});
      assert.deepEqual(receipts,[],"Cancelled publication created a receipt");
      await invoke("set_project_privacy",{...grant,enabled:false});
      await reject("publish_direct_export",{input:publish},/enable|privacy/i);
    } finally {
      await invoke("set_project_privacy",{...grant,enabled:false});
      await invoke("clear_cloud_key",{provider:"youtube-publish"});
    }
    console.log("PASS real rendered export publication denied by default, isolated by provider, cancellable before egress, and revoked");
    const projectDir = await invoke("ensure_clipper_project_data_dir", { projectId: id });
    await copyFile(source, join(projectDir, "clip-trimmed.mp4"));
    const cut = await invoke("extract_clipper_studio_clip", {projectId:id,startSec:2,endSec:4});
    assert.ok(cut.fileName.startsWith("clip-studio-") && cut.durationSec >= 2);
    const thumb = await invoke("extract_clipper_studio_thumbnails", {projectId:id,videoFileName:cut.fileName,force:true});
    assert.ok(thumb.count > 0);
    const index = JSON.parse(await readFile(join(projectDir, thumb.indexFileName), "utf8"));
    const manifest = {
      version:2, sourceVideoFileName:cut.fileName, manifestFileName:"edit.json",
      projectDataDir:projectDir,videoAbsolutePath:source,manifestAbsolutePath:join(projectDir,"edit.json"),
      thumbnails:{indexFileName:thumb.indexFileName,packFileName:thumb.packFileName,intervalSec:thumb.intervalSec,height:thumb.height,count:thumb.count}
    };
    const packageId = await invoke("save_local_edit_package",{projectId:id,manifestContents:JSON.stringify(manifest)});
    const packageDir = join(projectDir,"editing-packages",packageId);
    const saved = JSON.parse(await readFile(join(packageDir,"clipper-edit-package.json"),"utf8"));
    for(const field of ["projectDataDir","videoAbsolutePath","manifestAbsolutePath"]) assert.ok(!(field in saved),"Absolute path leaked into package");
    for(const file of [cut.fileName,thumb.indexFileName,thumb.packFileName,index.coverFile]){
      assert.ok((await stat(join(packageDir,file))).size>0,"Missing package member "+file);
    }
    assert.deepEqual(await readFile(join(packageDir,cut.fileName)),await readFile(join(projectDir,cut.fileName)));
    // Reject a manifest that points outside the project, or a thumbnail index for another source.
    await assert.rejects(invoke("save_local_edit_package",{projectId:id,manifestContents:JSON.stringify({...manifest,sourceVideoFileName:"../private.mp4"})}));
    console.log("PASS native local editing package contains actual clip, index, thumbnail pack and cover; no absolute paths or traversal");
  } catch(error){
    console.error("Local export UI diagnostic:",await evaluate("document.body.innerText").catch(String));
    throw error;
  } finally {
    await invoke("remove_clipper_project_data_dir",{projectId:id}).catch(()=>{});
    await invoke("local_project_delete",{id,ownerId:"open-clipper-local-workspace-v1"}).catch(()=>{});
    await rm(source,{force:true}).catch(()=>{});
    await rm(destination,{force:true}).catch(()=>{});
  }
}
