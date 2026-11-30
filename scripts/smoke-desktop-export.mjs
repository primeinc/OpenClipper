// Packaged UI acceptance: drive the real Select -> Export workflow and inspect
// the persisted MP4 independently. No alternate renderer or encoder test host.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { makeIdentityVideo, readFrameTimeline, assertFrameTimeline, removeCompositionTiming, readReferenceVideo, assertReferenceVideo } from "./frame-order-fixture.mjs";

import { centerAt, splitCentersAt, makePanVideo, assertPan, assertSplitPan } from "./pan-fixture.mjs";
import { makeMovingSubjectVideo, assertSubjectFollow, verifySubjectFollowOracle } from "./subject-follow-fixture.mjs";

const LEGACY_ANALYZER = "autoflip-v47-stable-split-panels";
const LEGACY_DETECTOR = "winml-clipper-vision-v1-policy3";
const ANALYZER = process.env.CLIPPER_LEGACY_TRACKING_CACHE ? LEGACY_ANALYZER : "autoflip-v48-presentation-clock";
const DETECTOR = process.env.CLIPPER_LEGACY_TRACKING_CACHE ? LEGACY_DETECTOR : "winml-clipper-vision-v1-presentation-clock";

const CASES = {
  "native-subject-follow-sar": { vision: true, sar: true, frameCount: 300, width: 1280, height: 720, formatIds: ["vertical-short"] },
  "native-subject-follow-rotation": { vision: true, rotated: true, frameCount: 300, width: 1280, height: 720, formatIds: ["vertical-short"] },
  "native-subject-follow-cut": { vision: true, hardCut: true, frameCount: 300, width: 1280, height: 720, formatIds: ["vertical-short"] },
  "native-subject-follow": { vision: true, frameCount: 300, width: 1280, height: 720, formatIds: ["vertical-short"] },
  "native-subject-follow-no-ctts": { vision: true, stale: true, noCtts: true, frameCount: 300, width: 1280, height: 720, formatIds: ["vertical-short"] },
  "native-split-pan": { pan: true, split: true, frameCount: 90, width: 1920, height: 720, formatIds: ["vertical-short"] },
  "native-pan": { pan: true, frameCount: 90, width: 1920, height: 720, formatIds: ["youtube", "vertical-short"] },
  "native-pan-playback": { pan: true, fullPreview: true, frameCount: 120, width: 1920, height: 720, formatIds: ["vertical-short"] },
  "native-pan-stale-range": { pan: true, noCtts: true, seedOldTrim: true, frameCount: 90, width: 1920, height: 720, formatIds: ["youtube", "vertical-short"] },
  "native-pan-no-ctts": { pan: true, noCtts: true, frameCount: 90, width: 1920, height: 720, formatIds: ["youtube", "vertical-short"] },
  "native-pan-trim": { pan: true, rangeOffset: 1, frameCount: 90, width: 1920, height: 720, formatIds: ["youtube", "vertical-short"] },
  "native-pan-trim-no-ctts": { pan: true, rangeOffset: 1, noCtts: true, frameCount: 90, width: 1920, height: 720, formatIds: ["youtube", "vertical-short"] },
  "native-pan-sar": { pan: true, sar: true, frameCount: 90, width: 1920, height: 720, formatIds: ["youtube", "vertical-short"] },
  clean: {},
  "native-bframes": {},
  "native-monotonic": { bFrames: 0 },
  "native-direct": { direct: true },
  "native-no-ctts": { noCtts: true },
  "native-stress": { frameCount: 600, bits: 10, width: 1920, height: 1080, formatIds: ["youtube", "twitter"] },
  "native-avc-fixture": { fixture: "CLIPPER_UPSTREAM_REORDER_FIXTURE", width: 1080, height: 1920, formatIds: ["vertical-short"], minDistinguishable: 40 },
  "native-vp9-fixture": { fixture: "CLIPPER_UPSTREAM_VP9_FIXTURE", width: 320, height: 180, formatIds: ["youtube"], minDistinguishable: 33 },
};

export async function verifyDesktopExport({ evaluate, poll, screenshot, directory, mode = "clean" }) {
  const scenario = CASES[mode];
  assert.ok(scenario, "Unknown desktop export case: " + mode);
  const {
    frameCount = 180, bits = 8, width = 1280, height = 720,
    bFrames = 3, formatIds = ["youtube"], noCtts = false, direct = false,
    fixture, minDistinguishable, pan = false, vision = false, stale = false, sar = false, rangeOffset = 0, fullPreview = false, rotated = false, split = false, seedOldTrim = false, hardCut = false,
  } = scenario;
  const id = randomUUID();
  const mediaId = randomUUID();
  const ext = mode === "native-vp9-fixture" ? "mkv" : "mp4";
  const source = join(directory, id + "-source." + ext);
  const name = "Frame identity desktop acceptance: " + mode;
  const ids = Array.from({ length: frameCount }, (_, i) => i);
  let reference, duration, start, end;
  if (vision) {
    assert.ok(process.env.CLIPPER_SUBJECT_FIXTURE, "Missing pinned person image");
    const pristine = noCtts ? source + ".pristine.mp4" : source;
    const original = sar || rotated ? source + ".canonical.mp4" : pristine;
    makeMovingSubjectVideo(original, process.env.CLIPPER_SUBJECT_FIXTURE, frameCount, hardCut);
    if (sar || rotated) {
      const coded = rotated ? source + ".coded.mp4" : pristine;
      const encoded=spawnSync("ffmpeg",["-v","error","-y","-i",original,"-vf",sar?"scale=960:720,setsar=4/3":"transpose=clock","-c:v","libx264","-pix_fmt","yuv420p","-bf","3","-g","60","-an",coded],{windowsHide:true});
      assert.equal(encoded.status,0,encoded.stderr?.toString());
      if(rotated){
        const tagged=spawnSync("ffmpeg",["-v","error","-y","-display_rotation","90","-i",coded,"-map","0:v:0","-c","copy",pristine],{windowsHide:true});
        assert.equal(tagged.status,0,tagged.stderr?.toString());
      }
    }
    if (!noCtts && !sar && !rotated && !hardCut) verifySubjectFollowOracle(pristine, directory, frameCount);
    if (noCtts) removeCompositionTiming(pristine, source);
    duration = frameCount / 30;
    start = 0;
    end = duration;
  } else if (pan) {
    const pristine = noCtts ? source + ".pristine.mp4" : source;
    makePanVideo(pristine, frameCount, sar, rangeOffset ? 30 : 60, split);
    if (noCtts) removeCompositionTiming(pristine, source);
    duration = frameCount / 30 - rangeOffset;
    start = fullPreview ? 0 : rangeOffset ? .105 : .705;
    end = fullPreview ? duration : duration - (rangeOffset ? .105 : .705);
  } else if (fixture) {
    assert.ok(process.env[fixture], "Missing pinned upstream fixture: " + fixture);
    await copyFile(process.env[fixture], source);
    reference = readReferenceVideo(source, mode === "native-avc-fixture" ? 180 : 320, mode === "native-avc-fixture" ? 320 : 180);
    duration = 2;
    start = 0;
    end = duration;
    assert.equal(reference.frames.length, mode === "native-avc-fixture" ? 48 : 60);
  } else {
    const pristine = noCtts ? source + ".pristine.mp4" : source;
    makeIdentityVideo(pristine, ids, { bits, width, height, bFrames });
    assertFrameTimeline(readFrameTimeline(pristine, bits), ids, ids.map(i => i / 30), "source fixture");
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
    metadata: { version: 1, stage: vision && !stale ? "analyzing-faces" : "preview", sourceMediaFileId: mediaId, sourceNativePath: source,
      sourceFileName: "numbered." + ext, sourceDuration: duration + rangeOffset, sourceWidth: width, sourceHeight: height,
      clipStart: rangeOffset, clipEnd: duration + rangeOffset, transcribedClipStart: rangeOffset, transcribedClipEnd: duration + rangeOffset,
      skipAutoReframing: !(direct || pan || vision), detectActiveSpeaker: false, clipSourceMode: "manual", activeClipIndex: 0 },
    createdAt: now, updatedAt: now, user: null, videos: [], storageLocation: "local", localDirectoryPath: null,
  };
  const invoke = (cmd, args) => evaluate(`window.__TAURI__.core.invoke(${JSON.stringify(cmd)},${JSON.stringify(args)})`);
  const put = (namespace, key, payload) => invoke("local_record_put", { namespace, key, projectId: id, payload });
  const seedStale = vision && stale && !process.env.CLIPPER_LEGACY_TRACKING_CACHE;
  const stepKeys = vision && !seedStale ? ["confirm_range", "transcribe"] : ["confirm_range", "transcribe", "analyze_faces", "analyze_subjects", "preview_ready"];
  const steps = stepKeys.map(stepKey => ({ id: randomUUID(), projectId: id, stepKey, status: "completed",
    progress: 1, startedAt: now, completedAt: now, errorMessage: null,
    metadata: stepKey === "confirm_range" ? { clipStart: rangeOffset, clipEnd: duration + rangeOffset } : stepKey === "analyze_subjects" && (direct || pan || seedStale) ? { analyzerVersion: seedStale ? LEGACY_ANALYZER : ANALYZER } : null }));
  const clip = (startSec, endSec) => [{ index: 0, startSec, endSec, segments: [{ orderIndex: 0, startSec, endSec }] }];
  let forbidsBrowser = false;
  try {
    await invoke("local_project_put", { ownerId: "open-clipper-local-workspace-v1", project });
    await put("clipper-pipeline-steps", id, steps);
    let sourceDigest, preparedPath;
    if (seedOldTrim) {
      const dir = await invoke("ensure_clipper_project_data_dir", { projectId: id });
      preparedPath = join(dir, "clip-trimmed.mp4");
      sourceDigest = createHash("sha256").update(await readFile(source)).digest("hex");
      await copyFile(source, preparedPath);
      await invoke("write_clipper_project_data_file", { projectId: id, fileName: "trim_metadata.json",
        contents: JSON.stringify({packetCopyVersion:2,clipStart:0,clipEnd:duration}) });
      assert.equal(createHash("sha256").update(await readFile(preparedPath)).digest("hex"),sourceDigest);
    }


    if (direct || pan || seedStale) {
      // Reopen a completed analysis, as a user would. No vision inference is
      // required for the known full-frame viewport on this synthetic source.
      // The packaged renderer still performs the actual crop and encode.
      await invoke("ensure_clipper_project_data_dir", { projectId: id });
      await invoke("write_clipper_project_data_file", {
        projectId: id, fileName: "face_detections.json",
        contents: JSON.stringify({
          detectorVersion: seedStale ? LEGACY_DETECTOR : DETECTOR, engine: "winml",
          clipStart: 0, clipEnd: duration,
          samples: [{ time: 0, faces: [], frameW: width, frameH: height }],
        }),
      });
      await invoke("write_clipper_project_data_file", {
        projectId: id, fileName: "smart_crop_analysis.json",
        contents: JSON.stringify({
          renderSchemaVersion: 1, analyzerVersion: seedStale ? LEGACY_ANALYZER : ANALYZER,
          modelId: "clipper-vision-v7-yolox-s-yunet-multiscale", engine: "winml",
          clipStart: 0, clipEnd: duration, cameraSmoothing: "smooth",
          layoutTracks: pan ? Object.fromEntries((split ? [["9-16", 9/16]] : [["16-9", 16/9], ["9-16", 9/16]]).map(([aspectId, ratio]) => {
            const cropWidth = height * ratio * (split ? 2 : 1);
            return [aspectId, { targetAspectRatio: ratio, samples: ids.filter(i=>i>=rangeOffset*30).map(i => ({
              t: i / 30 - rangeOffset, mode: split ? "split" : "single-crop",
              viewports: (split ? splitCentersAt(i) : [centerAt(i)]).map(center=>({ x: (center - cropWidth/2)/width, y: 0, width: cropWidth/width, height: 1 })),
            })) }];
          })) : { "16-9": { targetAspectRatio: 16 / 9, samples: [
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
    await put("clipper-range-words", id, [{ text: "Selected", start, end: Math.min(start + .2, end) },
      { text: "clip", start: Math.max(start, end - .295), end }]);
    await put("clipper-clips", id + ":auto-parts", clip(0, duration));
    await put("clipper-clips", id + ":manual", clip(start, end));
    await put("clipper-render-queue", id, { 0: formatIds });
    if (process.env.CLIPPER_CAPTURE_VISION === "1" && vision) {
      await evaluate(`(() => {
        const registry = window.__OPEN_CLIPPER_NATIVE_JOB_HANDLERS__ ??= new Map();
        const set = registry.set;
        window.__captureVision = [];
        registry.set = function (key, value) {
          if (key.startsWith("winml-")) {
            const receive = value.receive;
            value.receive = function (envelope) {
              window.__captureVision.push(structuredClone(envelope));
              return receive.call(this, envelope);
            };
          }
          return set.call(this, key, value);
        };
        return true;
      })()`);
    }
    await evaluate(`(() => { history.pushState({}, "", "/clipper/${id}"); dispatchEvent(new PopStateEvent("popstate")); return location.pathname; })()`);
    const click = (pattern, selector = 'button,[role="button"]') => evaluate(`(() => {
      const regex = new RegExp(${JSON.stringify(pattern)}, "i");
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e =>
        e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0 && !e.disabled &&
        regex.test(e.innerText?.trim() || e.getAttribute("aria-label") || ""));
      if (!el) return false;
      el.click(); return true;
    })()`);
    if (vision) {
      const analysis = await poll("Native WinML and AutoFlip analysis persisted", async () => {
        const value = JSON.parse(await invoke("read_clipper_project_data_file", { projectId: id, fileName: "smart_crop_analysis.json" }));
        return value.analyzerVersion === ANALYZER && value.layoutTracks?.["9-16"]?.samples?.length > 2 ? value : false;
      }, 240000);
      const face = JSON.parse(await invoke("read_clipper_project_data_file", { projectId: id, fileName: "face_detections.json" }));
      assert.equal(face.detectorVersion, DETECTOR, "Stale face sample cache reused");
      assert.ok(face.samples.some(s => s.faces?.length), "Real WinML detected no face in moving fixture");
      const track = analysis.layoutTracks["9-16"].samples;
      assert.ok(track.every((s,i) => i === 0 || s.t > track[i-1].t), "Analysis samples not strictly ordered");
      console.log("VISION_ORACLE", JSON.stringify({ mode, detectorVersion: face.detectorVersion, analyzerVersion: analysis.analyzerVersion, faceSamples: face.samples.length, trackSamples: track.length, first: track[0], last: track.at(-1) }));
      if (process.env.CLIPPER_DESKTOP_PROOF_DIR) {
        await mkdir(process.env.CLIPPER_DESKTOP_PROOF_DIR, { recursive: true });
        await writeFile(join(process.env.CLIPPER_DESKTOP_PROOF_DIR, mode + "-analysis.json"), JSON.stringify({ face, analysis }));
        if (process.env.CLIPPER_CAPTURE_VISION === "1") {
          const envelopes = await evaluate("window.__captureVision");
          assert.ok(envelopes.length > 0, "Native subject analysis was not captured");
          const messages = envelopes.sort((a,b)=>a.sequence-b.sequence).map(e=>e.message);
          const progress = messages.filter(m=>m.type==="progress").map(m=>m.payload);
          const summary = messages.find(m=>m.type==="result")?.payload;
          assert.ok(summary);
          const detections = progress.flatMap(p=>[...(p.subjectSample?[p.subjectSample]:[]),...(p.subjectSamples??[])]);
          assert.equal(detections.length,summary.subjectSampleCount);
          const input = {
            clipStart:0, clipEnd:duration, detections, faces:face.samples,
            sceneCuts:summary.sceneCutTimestamps,
            hasSolidColorBackground:summary.hasSolidColorBackground,
            solidBackgroundColor:summary.solidBackgroundColor??undefined,
            staticFeatureSamples:summary.staticFeatureSamples,
            contentRect:summary.contentRect,
            targetAspectRatios:{youtube:16/9,instagram:1,"vertical-short":9/16,"instagram-portrait":4/5},
            frameWidth:face.samples[0].frameW,frameHeight:face.samples[0].frameH,
            sourceFrameRate:summary.sourceFrameRate,trackerVersion:summary.trackerVersion,
            enhancedIdentityFusion:true
          };
          await writeFile(join(process.env.CLIPPER_DESKTOP_PROOF_DIR, "hard-cut-input.json"), JSON.stringify(input));
          console.log("CAPTURED_VISION",JSON.stringify({subjects:detections.length,cuts:input.sceneCuts}));
          return;
        }
      }
    }
    await poll("Prepared project: Select clip", () => click("^Clip 1\\b", '[role="button"]'), 30000);
    console.log("PASS actual clip selection in packaged UI", mode);
    if (seedOldTrim) {
      const meta=JSON.parse(await invoke("read_clipper_project_data_file",{projectId:id,fileName:"trim_metadata.json"}));
      assert.equal(meta.packetCopyVersion,3,"Existing version-two prepared file was reused");
      const preparedDigest=createHash("sha256").update(await readFile(preparedPath)).digest("hex");
      assert.notEqual(preparedDigest,sourceDigest,"Prepared file did not change");
      assert.equal(createHash("sha256").update(await readFile(source)).digest("hex"),sourceDigest,"Original source file modified");
      const clock=readReferenceVideo(preparedPath,90,160);
      assert.equal(clock.pts.length,frameCount);
      assert.ok(clock.pts.every((t,i)=>Math.abs(t-i/30)<.001),"Upgraded range has incorrect presentation times");
      console.log("STALE_RANGE_ORACLE",JSON.stringify({mode,metadata:meta,frames:clock.pts.length,sourceDigest,preparedDigest}));
    }

    if (pan && !fullPreview && process.env.CLIPPER_CHECK_PREVIEW === "1") {
      // Real compositor screenshot of the application canvas: no CORS bypass.
      const previewFrames = [], observations = [], frameIds = rangeOffset ? [35,44,53,62,80] : [23,34,45,56,66];
      const selector = '[aria-label="TikTok / YouTube Shorts"] canvas';
      try {
        for (const i of frameIds) {
          const time = (i + .3) / 30 - rangeOffset;
          await poll("Preview video and hero canvas", () => evaluate(`(() => {
            const c = document.querySelector(${JSON.stringify(selector)});
            const v = [...document.querySelectorAll("video")].find(x => x.readyState >= 2 && x.videoWidth > 0);
            if (!c || !v) return false;
            c.scrollIntoView({block:"center"}); v.pause();
            const overlay = c.parentElement.querySelector('button[aria-label="Play"],button[aria-label="Pause"]');
            if(overlay) overlay.style.visibility="hidden";
            return true;
          })()`), 30000);
          const result = await evaluate(`(async () => {
            const c = document.querySelector(${JSON.stringify(selector)});
            const v = [...document.querySelectorAll("video")].find(x => x.readyState >= 2 && x.videoWidth > 0);
            const t = ${JSON.stringify(time)};
            if (Math.abs(v.currentTime - t) > .001) {
              await new Promise((ok,fail) => {
                const timeout = setTimeout(() => fail(Error("Preview seek timeout")),2500);
                v.addEventListener("seeked",()=>{clearTimeout(timeout);ok();},{once:true}); v.currentTime=t;
              });
            }
            await new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok)));
            const rect=c.getBoundingClientRect();
            return {t:v.currentTime,clip:{x:rect.x+scrollX,y:rect.y+scrollY,width:rect.width,height:rect.height},videoWidth:v.videoWidth,videoHeight:v.videoHeight};
          })()`);
          const png = await screenshot(result.clip);
          const p = spawnSync("ffmpeg",["-hide_banner","-loglevel","error","-f","image2pipe","-i","pipe:0","-vf","scale=180:320,format=gray","-f","rawvideo","pipe:1"],{input:png,windowsHide:true});
          assert.equal(p.status,0,p.stderr?.toString());
          assert.equal(p.stdout.length,180*320);
          previewFrames.push(p.stdout);
          observations.push({expected:i,...result});
          if(process.env.CLIPPER_DESKTOP_PROOF_DIR){
            await mkdir(process.env.CLIPPER_DESKTOP_PROOF_DIR,{recursive:true});
            await writeFile(join(process.env.CLIPPER_DESKTOP_PROOF_DIR,mode+"-preview-"+i+".png"),png);
          }
        }
        console.log("PREVIEW_SEEKS",JSON.stringify({mode,observations}));
        const times=observations.map(o=>o.t);
        (split ? assertSplitPan : assertPan)({frames:previewFrames,pts:times},180,320,frameIds,frameIds.map(i=>(i+.3)/30-rangeOffset),mode+" live-preview");
      } finally {
        await evaluate(`(() => {
          const c=document.querySelector(${JSON.stringify(selector)});
          const overlay=c?.parentElement.querySelector('button[aria-label="Play"],button[aria-label="Pause"]');
          if(overlay) overlay.style.removeProperty("visibility");
        })()`);
      }
    }
    if (process.env.CLIPPER_CHECK_PLAYBACK === "1" && (fullPreview || vision) && !hardCut) {
      const selector='[aria-label="TikTok / YouTube Shorts"] canvas';
      const limit=vision?8.5:2.7;
      await poll("Actual playback preview ready",()=>evaluate(`(() => {
        const c=document.querySelector(${JSON.stringify(selector)});
        const v=[...document.querySelectorAll("video")].find(x=>x.readyState>=2&&x.videoWidth>0);
        return !!(c&&v);
      })()`),30000);
      // Compositor screenshots can temporarily resize the viewport and trigger the
      // application's intentional offscreen pause. Observe completed primary
      // canvas draws during real playback instead; take pixel screenshots only paused.
      const result=await evaluate(`(async()=>{
        const c=document.querySelector(${JSON.stringify(selector)});
        const v=[...document.querySelectorAll("video")].find(x=>x.readyState>=2&&x.videoWidth>0);
        c.scrollIntoView({block:"center"}); v.pause();
        if(Math.abs(v.currentTime-.15)>.001) await new Promise((ok,fail)=>{
          const timer=setTimeout(()=>fail(Error("Playback start seek timeout")),3000);
          v.addEventListener("seeked",()=>{clearTimeout(timer);ok();},{once:true}); v.currentTime=.15;
        });
        await new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok)));
        const off=OffscreenCanvasRenderingContext2D.prototype, display=CanvasRenderingContext2D.prototype;
        const offDraw=off.drawImage, displayDraw=display.drawImage, pending=new WeakMap();
        const samples=[],events=[];
        const record=e=>events.push({type:e.type,time:v.currentTime,paused:v.paused,rect:c.getBoundingClientRect().toJSON()});
        const types=["play","pause","seeking","seeked","ended","waiting","stalled"];
        for(const type of types)v.addEventListener(type,record);
        off.drawImage=function(...args){
          const result=Reflect.apply(offDraw,this,args);
          if(args[0]===v&&args.length===9)pending.set(this.canvas,{time:v.currentTime,crop:args.slice(1,5),destination:args.slice(5)});
          return result;
        };
        display.drawImage=function(...args){
          const result=Reflect.apply(displayDraw,this,args);
          if(this.canvas===c&&!v.paused&&pending.has(args[0]))samples.push(pending.get(args[0]));
          return result;
        };
        let unexpectedPause=false;
        try{
          const play=c.parentElement.querySelector('button[aria-label="Play"]');
          if(!play)throw Error("Actual preview play control missing");
          play.click();
          const deadline=performance.now()+20000;
          while(v.currentTime<${limit}&&performance.now()<deadline){
            await new Promise(ok=>setTimeout(ok,50));
            if(v.paused&&events.some(e=>e.type==="play")){unexpectedPause=true;break;}
          }
          return {time:v.currentTime,paused:v.paused,unexpectedPause,samples,events};
        }finally{
          off.drawImage=offDraw;display.drawImage=displayDraw;
          for(const type of types)v.removeEventListener(type,record);
          v.pause();
        }
      })()`);
      console.log("PLAYBACK_TRACE",JSON.stringify({mode,...result}));
      assert.ok(!result.unexpectedPause&&result.time>=limit,"Live preview stopped before selected end");
      assert.ok(result.samples.length>=30,"Insufficient actual primary-canvas playback draws");
      assert.ok(result.samples.every((x,i)=>i===0||x.time>=result.samples[i-1].time),"Playback draw timestamps reversed");
      const observations=result.samples.map(x=>{
        const [sx,sy,sw,sh]=x.crop;
        const target=vision?249+730*Math.min(x.time/9,1):centerAt(Math.floor(x.time*30));
        const center=(target-sx)/sw;
        return {time:x.time,center,crop:x.crop};
      });
      const errors=observations.map(x=>Math.abs(x.center-.5)).sort((a,b)=>a-b);
      assert.ok(errors[Math.floor(errors.length*.95)]<=(vision?.25:.06),"Playing camera lost subject");
      assert.ok(Math.abs(observations.at(-1).crop[0]-observations[0].crop[0])>(vision?400:350),"Primary preview crop did not move");
      const maxJump=Math.max(...observations.slice(1).map((x,i)=>Math.abs(x.center-observations[i].center)));
      assert.ok(maxJump<=.08,"Uninterrupted playback contains an excessive camera jump");
      console.log("PLAYBACK_ORACLE",JSON.stringify({mode,draws:observations.length,first:observations[0],last:observations.at(-1),p95Error:errors[Math.floor(errors.length*.95)],maxJump}));
      if(process.env.CLIPPER_DESKTOP_PROOF_DIR){
        await mkdir(process.env.CLIPPER_DESKTOP_PROOF_DIR,{recursive:true});
        await writeFile(join(process.env.CLIPPER_DESKTOP_PROOF_DIR,mode+"-playback.json"),JSON.stringify({mode,...result,observations}));
      }
    }
    await poll("Go to render queue", () => click("^Go to render queue$"), 30000);
    if (mode !== "clean" && !process.env.CLIPPER_PAN_BASELINE) {
      // The real old negative control lives at b788a6f5. A native export must
      // not construct a browser video decoder at all, including on B-free media.
      await evaluate(`(() => {
        const NativeDecoder = globalThis.VideoDecoder;
        const NativeFrame = globalThis.VideoFrame;
        const state = { calls: 0, directCrops: 0, canvasFrames: 0, restore: () => {
          globalThis.VideoDecoder = NativeDecoder;
          globalThis.VideoFrame = NativeFrame;
        } };
        if (${JSON.stringify(direct || pan)}) {
          globalThis.VideoFrame = new Proxy(NativeFrame, {
            construct(target, args) {
              if (args[0] instanceof target && args[1]?.visibleRect) state.directCrops++;
              if (args[0] instanceof OffscreenCanvas) state.canvasFrames++;
              return Reflect.construct(target, args);
            },
          });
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
      if (vision) {
        actual = assertSubjectFollow(destination, frameCount, mode + " " + record.formatId, hardCut ? [150] : []);
      } else if (pan) {
        expectedIds = ids.filter(i => (i+1)/30 > start + rangeOffset && i/30 < end + rangeOffset);
        expectedPts = expectedIds.map(i => Math.max(0, i/30-start-rangeOffset));
        const [w,h] = record.formatId === "youtube" ? [320,180] : [180,320];
        actual = (split ? assertSplitPan : assertPan)(readReferenceVideo(destination,w,h),w,h,expectedIds,expectedPts,mode+" "+record.formatId);
      } else if (reference) {
        const result = readReferenceVideo(destination, mode === "native-avc-fixture" ? 180 : 320, mode === "native-avc-fixture" ? 320 : 180);
        actual = assertReferenceVideo(result, reference, mode + " " + record.formatId, minDistinguishable);
      } else {
        expectedIds = ids.filter(i => (i + 1) / 30 > start && i / 30 < end);
        expectedPts = expectedIds.map(i => Math.max(0, i / 30 - start));
        actual = readFrameTimeline(destination, bits);
        assertFrameTimeline(actual, expectedIds, expectedPts, mode + " " + record.formatId);
      }
      results.push({ formatId: record.formatId, actual, expectedIds, expectedPts });
      if (process.env.CLIPPER_DESKTOP_PROOF_DIR) {
        const output = process.env.CLIPPER_DESKTOP_PROOF_DIR;
        await mkdir(output, { recursive: true });
        await copyFile(destination, join(output, mode + "-" + record.formatId + ".mp4"));
      }
      console.log("PASS packaged SELECT / EXPORT", mode, record.formatId,
        (reference || pan || vision) ? JSON.stringify(actual) : actual.ids.length + " exact pictures and PTS");
    }
    if (forbidsBrowser) assert.equal(await evaluate("globalThis.__clipperFault.calls"), 0, "Desktop export used browser video decoder");
    const renderPath = (direct || (pan && forbidsBrowser)) ? await evaluate("({ directCrops: globalThis.__clipperFault.directCrops, canvasFrames: globalThis.__clipperFault.canvasFrames })") : null;
    if (direct) {
      assert.ok(renderPath.directCrops >= results[0].expectedIds.length, "Direct crop path did not execute for every selected picture");
      assert.equal(renderPath.canvasFrames, 0, "Direct crop unexpectedly constructed canvas-backed pictures");
    }
    const receipt = { mode, elapsedSec: Number(elapsed.toFixed(3)), renderedMediaSec: (end - start) * formatIds.length,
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
