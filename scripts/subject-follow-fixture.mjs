// NASA portrait from scikit-image v0.24.0 (pinned blob in CI).
// The actual WinML detector must discover the moving subject; no crop track is injected.
// A tiny green marker near the head is the independent pixel-level visibility oracle.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readReferenceVideo } from "./frame-order-fixture.mjs";

function run(args) {
  const p = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", ...args], { windowsHide: true, maxBuffer: 64*1024*1024 });
  assert.equal(p.status, 0, p.error?.message ?? p.stderr?.toString());
  return p.stdout;
}
export function makeMovingSubjectVideo(path, image, count, hardCut = false) {
  // 730 px travel exceeds any stationary 9:16 cover crop (405 px).
  const duration = count/30;
  run(["-y","-f","lavfi","-i",`color=c=0x606060:s=1280x720:r=30:d=${duration}`,
    "-loop","1","-framerate","30","-i",image,"-filter_complex",
    hardCut
      ? "[0:v]drawbox=x=0:y=0:w=iw:h=ih:color=0x283854:t=fill:enable='gte(t,5)'[bg];[1:v]scale=512:512,drawbox=x=212:y=82:w=14:h=14:color=0x00ff00:t=fill[person];[bg][person]overlay=x='if(lt(t,5),30+40*t,760-40*(t-5))':y=100:shortest=1"
      : "[1:v]scale=512:512,drawbox=x=212:y=82:w=14:h=14:color=0x00ff00:t=fill[person];[0:v][person]overlay=x='30+730*min(t/9,1)':y=100:shortest=1",
    "-frames:v",String(count),"-an","-c:v","libx264","-pix_fmt","yuv420p","-bf","3","-b_strategy","0","-g","60","-sc_threshold","0",path]);
}
export function assertSubjectFollow(path, count, label, cuts = []) {
  const w=180,h=320;
  const bytes=run(["-i",path,"-map","0:v:0","-vf",`scale=${w}:${h}`,"-an","-fps_mode","passthrough","-f","rawvideo","-pix_fmt","rgb24","pipe:1"]);
  assert.equal(bytes.length,count*w*h*3,label+": frame count");
  const positions=[];
  for(let i=0;i<count;i++){
    let sx=0,n=0;
    const offset=i*w*h*3;
    for(let y=0;y<h;y++) for(let x=0;x<w;x++){
      const at=offset+(y*w+x)*3;
      if(bytes[at+1]>145&&bytes[at+1]>bytes[at]+65&&bytes[at+1]>bytes[at+2]+65){sx+=x+.5;n++;}
    }
    positions.push(n>=5?sx/n/w:null);
  }
  const observed=positions.filter(x=>x!==null);
  const safe=observed.filter(x=>x>=.05&&x<=.95);
  const errors=observed.map(x=>Math.abs(x-.5)).sort((a,b)=>a-b);
  const p95Error=errors[Math.floor(errors.length*.95)] ?? 1;
  const maxJump=Math.max(0,...positions.slice(1).map((x,i)=>cuts.includes(i+1)||x===null||positions[i]===null ? 0 : Math.abs(x-positions[i])));
  const ref=readReferenceVideo(path,90,160);
  assert.equal(ref.pts.length,count);
  assert.ok(ref.pts.every((t,i)=>Math.abs(t-i/30)<.001),label+": presentation timestamps");
  console.log("SUBJECT_FOLLOW_ORACLE",JSON.stringify({label,frames:count,visible:observed.length,safe:safe.length,first:positions[0],last:positions.at(-1),p95Error,maxJump,positions}));
  assert.ok(safe.length>=count*.9,label+": subject not kept inside moving crop");
  assert.ok(positions.slice(0,30).some(x=>x!==null)&&positions.slice(-30).some(x=>x!==null),label+": stationary crop cannot retain both endpoints");
  assert.ok(p95Error<=.25,label+": subject spends too much time off center");
  // The input is one continuous shot translating about 2.7 source px/frame.
  // An adjacent target jump of >8% of the output width is a discontinuity,
  // not the normal residual motion of the smooth camera trajectory.
  assert.ok(maxJump<=.08,label+": abrupt camera jump");
  for(const cut of cuts) {
    const before=positions.slice(cut-30,cut),after=positions.slice(cut,cut+30);
    assert.ok(before.filter(x=>x!==null&&x>=.05&&x<=.95).length>=27,label+": lost subject before cut");
    assert.ok(after.filter(x=>x!==null&&x>=.05&&x<=.95).length>=27,label+": lost subject after cut");
  }
  return {frames:count,visible:observed.length,safe:safe.length,p95Error,maxJump,positions};
}

/** Positive and reachable frozen-crop controls use the very same pixel oracle. */
export function verifySubjectFollowOracle(source, directory, count=300) {
  const correct=directory+"/oracle-correct.mp4", frozen=directory+"/oracle-frozen.mp4", jerky=directory+"/oracle-jerky.mp4";
  const follow="crop=404:720:'max(0,min(876,30+730*min(t/9,1)+219-202))':0,scale=180:320";
  const fixed="crop=404:720:438:0,scale=180:320";
  const jitter="crop=404:720:'max(0,min(876,30+730*min(t/9,1)+219-202+if(mod(n,2),80,-80)))':0,scale=180:320";
  for (const [dest, filter] of [[correct,follow],[frozen,fixed],[jerky,jitter]]) {
    run(["-y","-i",source,"-vf",filter,"-an","-c:v","libx264",dest]);
  }
  const positive=assertSubjectFollow(correct,count,"moving-subject positive control");
  assert.equal(positive.safe,count,"Fixture oracle positive control must retain every marker");
  assert.throws(()=>assertSubjectFollow(frozen,count,"moving-subject frozen-crop negative control"),/subject not kept inside moving crop/);
  assert.throws(()=>assertSubjectFollow(jerky,count,"moving-subject jerk negative control"),/abrupt camera jump/);
  console.log("PASS independent subject-follow oracle rejects frozen and jerky cameras");
}
