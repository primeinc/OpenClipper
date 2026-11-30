import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildAutoFlipTrack } from "../src/features/clipper/engine/autoflip/build-track.util";
import { compactSmartCropForRuntime } from "../src/features/clipper/engine/render/compact-smart-crop.util";
import { interpolateLayoutSample } from "../src/features/clipper/engine/autoflip/layout/interpolation.util";
import type { BuildAutoFlipTrackInput } from "../src/features/clipper/engine/types/autoflip.types";
import type { ClipperLayoutTrack } from "../src/features/clipper/shared/smart-crop.util";

const dir = process.argv[2]!;
const input = JSON.parse(readFileSync(join(dir,"hard-cut-input.json"),"utf8")) as BuildAutoFlipTrackInput;
const actual = JSON.parse(readFileSync(join(dir,"native-subject-follow-cut-analysis.json"),"utf8")).analysis;
const root = "../baseline/src/features/clipper/engine/";
const oldBuild = await import(root+"autoflip/build-track.util.ts");
const oldCompact = await import(root+"render/compact-smart-crop.util.ts");
const old = oldCompact.compactSmartCropForRuntime(oldBuild.buildAutoFlipTrack(input));
const current = compactSmartCropForRuntime(buildAutoFlipTrack(input));
const before = old.layoutTracks["9-16"];
const after = current.layoutTracks["9-16"];
assert.ok(before && after);
assert.deepEqual(JSON.parse(JSON.stringify(before.samples)),actual.layoutTracks["9-16"].samples,"Captured replay must exactly reproduce old packaged camera track");
function measure(track: ClipperLayoutTrack) {
  const positions = Array.from({length:300},(_,i)=>{
    const t=i/30;
    const box=interpolateLayoutSample(track,t)!.viewports[0]!;
    const target=(t<5?249+40*t:979-40*(t-5))/1280;
    return (target-box.x)/box.width;
  });
  const safe = positions.filter(x=>x>=.05&&x<=.95).length;
  const safeAfterCut=positions.slice(150,180).filter(x=>x>=.05&&x<=.95).length;
  const deviations=positions.map(x=>Math.abs(x-.5)).sort((a,b)=>a-b);
  return {safe,safeAfterCut,p95:deviations[284],firstNewShot:positions[150],positions};
}
const metrics={before:measure(before),after:measure(after)};
writeFileSync(join(dir,"hard-cut-replay.json"),JSON.stringify({input,old,current,metrics}));
console.log("HARD_CUT_REPLAY",JSON.stringify({before:{...metrics.before,positions:undefined},after:{...metrics.after,positions:undefined}}));
assert.ok(metrics.after.safeAfterCut >= 27,"Subject still lost immediately after cut");
assert.ok(metrics.after.safe >= metrics.before.safe,"Candidate regresses overall visibility");
