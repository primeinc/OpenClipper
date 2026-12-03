// Black-box visual startup proof for the exact already-built Windows application.
// The existing runtime smoke accepted React root children behind the boot overlay.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { writeFile, mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";

if(process.platform!=="win32")throw Error("Windows WebView2 required");
const exe=resolve(process.argv[2]||"");
assert(exe.endsWith("open-clipper.exe"),"Pass the packaged executable");
const profile=await mkdtemp(tmpdir()+"/oc-visual-");
async function freePort(){
  const server=createServer();
  await new Promise((ok,fail)=>{server.once("error",fail);server.listen(0,"127.0.0.1",ok)});
  const n=server.address().port;
  await new Promise(ok=>server.close(ok));
  return n;
}
const port=await freePort();
const httpPort=await freePort();
const proxy=createServer(socket=>{
  socket.once("data",()=>socket.end("HTTP/1.1 502 Denied outbound network\nContent-Length: 0\nConnection: close\n\n"));
});
await new Promise((ok,fail)=>{proxy.once("error",fail);proxy.listen(0,"127.0.0.1",ok)});
const proxyUrl="http://127.0.0.1:"+proxy.address().port;
const app=spawn(exe,[],{
  cwd:dirname(exe),windowsHide:false,stdio:["ignore","pipe","pipe"],
  env:{...process.env,WEBVIEW2_USER_DATA_FOLDER:profile,
    OPEN_CLIPPER_MCP_PORT:String(httpPort),
    HTTP_PROXY:proxyUrl,HTTPS_PROXY:proxyUrl,ALL_PROXY:proxyUrl,
    NO_PROXY:"localhost,127.0.0.1,tauri.localhost,ipc.localhost,grepcut-media.localhost",
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:"--remote-debugging-port="+port+
      " --proxy-server="+proxyUrl+
      " --proxy-bypass-list=localhost;127.0.0.1;tauri.localhost;ipc.localhost;grepcut-media.localhost"}
});
let stderr="",spawnError=null;
for(const x of [app.stdout,app.stderr])x.on("data",d=>{stderr=(stderr+String(d)).slice(-5000)});
app.on("error",e=>{spawnError=e});
let wsUrl=null;
for(let i=0;i<120;i++){
  if(spawnError)throw spawnError;
  if(app.exitCode!==null)throw Error("Desktop exited "+app.exitCode+": "+stderr);
  try{
    const res=await fetch("http://127.0.0.1:"+port+"/json/list",{signal:AbortSignal.timeout(1200)});
    const targets=await res.json();
    wsUrl=targets.find(x=>x.type==="page"&&x.webSocketDebuggerUrl)?.webSocketDebuggerUrl||null;
    if(wsUrl)break;
  }catch{}
  await sleep(500);
}
if(!wsUrl){
  // Even without CDP, preserve real screen/process state for incident diagnosis.
  const ps=[
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "$screen=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds",
    "$bmp=New-Object System.Drawing.Bitmap -ArgumentList $screen.Width,$screen.Height",
    "$graphics=[System.Drawing.Graphics]::FromImage($bmp)",
    "$graphics.CopyFromScreen($screen.Location,[System.Drawing.Point]::Empty,$screen.Size)",
    "$bmp.Save((Join-Path (Get-Location) 'ui-screen.png'),[System.Drawing.Imaging.ImageFormat]::Png)",
    "Get-Process -Name 'open-clipper' -ErrorAction SilentlyContinue | Select-Object Id,MainWindowTitle,MainWindowHandle,Responding | ConvertTo-Json"
  ].join("; ");
  const capture=spawnSync("powershell.exe",["-NoProfile","-NonInteractive","-Command",ps],{encoding:"utf8",timeout:15000});
  await writeFile("ui-proof.json",JSON.stringify({
    reason:"CDP page target unavailable after 60 seconds",pid:app.pid,
    processReport:capture.stdout,processErrors:capture.stderr,
    captureExit:capture.status,stderr
  },null,2));
  console.log("Native screenshot/process state:",capture.stdout,capture.stderr);
  try{app.kill()}catch{}
  proxy.close();
  throw Error("WebView2 page target unavailable; OS screenshot and process captured");
}
async function cdp(method,params={}){
  const ws=new WebSocket(wsUrl);
  try{
    await new Promise((ok,fail)=>{
      const timer=setTimeout(()=>fail(Error("CDP connect timeout")),5000);
      ws.addEventListener("open",()=>{clearTimeout(timer);ok()},{once:true});
      ws.addEventListener("error",()=>{clearTimeout(timer);fail(Error("CDP connection failed"))},{once:true});
    });
    return await new Promise((ok,fail)=>{
      const timer=setTimeout(()=>fail(Error("CDP command timeout: "+method)),15000);
      ws.addEventListener("message",e=>{
        const m=JSON.parse(e.data);
        if(m.id!==1)return;
        clearTimeout(timer);
        if(m.error)fail(Error(JSON.stringify(m.error)));
        else ok(m.result);
      });
      ws.send(JSON.stringify({id:1,method,params}));
    });
  }finally{ws.close()}
}
const domProbe=function(){
  const root=document.getElementById("root");
  const shell=document.getElementById("open-clipper-boot-shell");
  const rect=root?.getBoundingClientRect();
  const controls=[...(root?.querySelectorAll("button,a,input,[role=button]")||[])];
  const visible=controls.filter(e=>{
    const r=e.getBoundingClientRect(),s=getComputedStyle(e);
    return r.width>4&&r.height>4&&s.visibility!=="hidden"&&s.display!=="none";
  });
  const center=document.elementFromPoint(innerWidth/2,innerHeight/2);
  return {
    url:location.href,title:document.title,readyState:document.readyState,
    viewport:[innerWidth,innerHeight],rootChildren:root?.childElementCount||0,
    rootText:(root?.innerText||"").trim().slice(0,650),
    rootRect:rect?{w:rect.width,h:rect.height}:null,
    shellPresent:!!shell,shellClass:shell?.className||null,
    visibleControls:visible.length,
    topAtCenter:center?.tagName+"."+(center?.className?.toString()||"").slice(0,70),
    bodyText:(document.body?.innerText||"").trim().slice(0,650)
  };
};
async function getState(){
  const out=await cdp("Runtime.evaluate",{expression:"("+domProbe.toString()+")()",returnByValue:true});
  if(out.exceptionDetails)throw Error(JSON.stringify(out.exceptionDetails));
  return out.result.value;
}
const observations=[];
let passed=false,screenshotFailure=null;
try{
  for(let i=0;i<15;i++){
    const state=await getState();
    observations.push({atSeconds:i*2,...state});
    passed=!!(state.rootChildren>0&&!state.shellPresent&&state.rootRect?.w>200&&state.rootRect?.h>200
      &&state.visibleControls>0&&state.rootText.length>35);
    if(passed)break;
    await sleep(2000);
  }
  try{
    const result=await cdp("Page.captureScreenshot",{format:"png",fromSurface:true,captureBeyondViewport:false});
    await writeFile("ui-proof.png",Buffer.from(result.data,"base64"));
  }catch(e){screenshotFailure=String(e)}
  await writeFile("ui-proof.json",JSON.stringify({
    expectedSha:"2840c5ef5f28c66e54fbf6acc01e1bcbfc8241a9",
    passed,screenshotFailure,observations,stderr:stderr.slice(-1000)
  },null,2));
  console.log("Startup visual state:",JSON.stringify(observations.at(-1)));
  if(!passed)throw Error("UI unviewable: boot overlay persists or no visible interactive controls");
  if(screenshotFailure)throw Error("Unable to capture the rendered WebView2 screenshot: "+screenshotFailure);
  console.log("PASS visible OpenClipper route and screenshot; boot overlay removed");
}finally{try{app.kill()}catch{};proxy.close()}
