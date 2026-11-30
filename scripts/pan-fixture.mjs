import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
export function centerAt(i) { return 640 + 8 * Math.min(i, 80); }
export function splitCentersAt(i) { const left=432+4*Math.min(i,60); return [left,1920-left]; }
export function makePanVideo(path, frameCount = 90, sar = false, gop = 60, split = false) {
  const w = 480, h = 180;
  const raw = Buffer.alloc(w * h * frameCount, 16);
  for (let i = 0; i < frameCount; i++) {
    for (const center of split ? splitCentersAt(i) : [centerAt(i)]) {
    const x = center / 4;
    for (let y = 75; y < 105; y++) raw.fill(235, (i*h+y)*w+x-8, (i*h+y)*w+x+8);
    // The marker carries an independently readable source picture identity.
    for (let bit=0; bit<7; bit++) if (i & (1 << bit)) {
      for (let y=15+bit*6; y<20+bit*6; y++) raw.fill(235,(i*h+y)*w+x-8,(i*h+y)*w+x+8);
    }
    }
  }
  const p = spawnSync("ffmpeg", ["-hide_banner","-loglevel","error","-y","-f","rawvideo","-pix_fmt","gray","-s","480x180","-r","30","-i","pipe:0","-an","-vf",sar ? "scale=1600:720:flags=neighbor,setsar=6/5" : "scale=1920:720:flags=neighbor","-c:v","libx264","-pix_fmt","yuv420p","-bf","3","-b_strategy","0","-g",String(gop),"-sc_threshold","0",path], { input: raw, windowsHide:true });
  assert.equal(p.status,0,p.error?.message ?? p.stderr?.toString());
}
export function markerCenter(frame, w, h) {
  let sum=0, count=0;
  for(let y=Math.floor(h*.39);y<Math.ceil(h*.61);y++) for(let x=0;x<w;x++) if(frame[y*w+x]>170) {sum+=x+.5;count++;}
  assert.ok(count>20, "Moving marker missing from output");
  return sum/count/w;
}
export function assertPan(actual,w,h,ids,pts,label) {
  assert.equal(actual.frames.length,ids.length,label+": frame count");
  const centers=actual.frames.map(f=>markerCenter(f,w,h));
  const errors=centers.map(x=>Math.abs(x-.5));
  const actualIds=actual.frames.map((frame,i)=>{
    const x=Math.floor(centers[i]*w);
    let id=0;
    for(let bit=0;bit<7;bit++) {
      const y=Math.floor((17.5+bit*6)*h/180);
      if(frame[y*w+x]>128) id|=1<<bit;
    }
    return id;
  });
  const maxError=Math.max(...errors), bad=errors.filter(x=>x>.025).length;
  console.log("PAN_ORACLE", JSON.stringify({label,frames:centers.length,maxError,bad,first:centers[0],last:centers.at(-1),actualIds}));
  for(let i=0;i<pts.length;i++) assert.ok(Math.abs(actual.pts[i]-pts[i])<=.001,label+": PTS at "+i);
  assert.deepEqual(actualIds,ids,label+": wrong source picture identity");
  assert.equal(bad,0,label+": crop failed to follow target");
  return {frames:centers.length,maxError,centers,ids:actualIds};
}

export function assertSplitPan(actual,w,h,ids,pts,label) {
  const half=h/2, bytes=w*half;
  const panels=[0,1].map(panel=>assertPan({frames:actual.frames.map(f=>f.subarray(panel*bytes,(panel+1)*bytes)),pts:actual.pts},w,half,ids,pts,label+" panel "+panel));
  return {frames:ids.length,ids:panels[0].ids,panels};
}
