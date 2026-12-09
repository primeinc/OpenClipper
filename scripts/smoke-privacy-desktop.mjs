import { spawn, spawnSync } from "node:child_process";
import { createServer, createConnection } from "node:net";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { verifyDesktopExport } from "./smoke-privacy-local-export.mjs";

if (process.platform !== "win32" || process.env.GITHUB_ACTIONS !== "true") {
  throw new Error("The packaged desktop smoke runs only on an isolated Windows CI runner.");
}
const dir = resolve(process.argv[2] ?? "");
const expected = JSON.parse(await readFile("package.json", "utf8")).version;
for (const file of ["open-clipper.exe", "open-clipper-mcp.exe", "sherpa-onnx-c-api.dll", "onnxruntime.dll", "onnxruntime_ort.dll", "DirectML.dll"]) {
  assert((await stat(join(dir, file))).size > 0, "Missing packaged " + file);
}
assert.equal((await readFile(join(dir, "source-revision.txt"), "utf8")).trim(), process.argv[3] || process.env.GITHUB_SHA);
async function freePort() {
  const server = createServer();
  await new Promise((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok); });
  const port = server.address().port;
  await new Promise((ok, fail) => server.close(err => err ? fail(err) : ok()));
  return port;
}
const profile = await mkdtemp(join(tmpdir(), "clipper-webview-smoke-"));
const httpPort = await freePort();
let debugPort = await freePort();
while (debugPort === httpPort) debugPort = await freePort();
const attempts = [];
const proxy = createServer(socket => {
  socket.setTimeout(5000, () => socket.destroy());
  socket.once("data", bytes => {
    attempts.push(bytes.toString("utf8").split("\r\n")[0]);
    socket.end("HTTP/1.1 502 Privacy smoke intentionally denies remote traffic\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  });
});
await new Promise((ok, fail) => { proxy.once("error", fail); proxy.listen(0, "127.0.0.1", ok); });
const proxyUrl = "http://127.0.0.1:" + proxy.address().port;
// Positive control: the recording proxy must observe a connection before we
// rely on its absence as evidence. No external host is contacted.
await new Promise((resolve, reject) => {
  const socket = createConnection(proxy.address().port, "127.0.0.1");
  socket.setTimeout(5000, () => socket.destroy(new Error("Proxy control timed out")));
  socket.on("error", reject);
  socket.once("connect", () => socket.write("CONNECT proxy-control.invalid:443 HTTP/1.1\r\nHost: proxy-control.invalid:443\r\n\r\n"));
  socket.on("data", () => {});
  socket.once("end", resolve);
});
assert.deepEqual(attempts.splice(0), ["CONNECT proxy-control.invalid:443 HTTP/1.1"]);
console.log("PASS recording proxy positive control");
const app = spawn(join(dir, "open-clipper.exe"), [], {
  cwd: dir,
  windowsHide: false,
  env: {
    ...process.env,
    OPEN_CLIPPER_MCP_PORT: String(httpPort),
    WEBVIEW2_USER_DATA_FOLDER: profile,
    HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl,
    NO_PROXY: "localhost,127.0.0.1,tauri.localhost,ipc.localhost,grepcut-media.localhost",
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=" + debugPort +
      " --proxy-server=" + proxyUrl + " --proxy-bypass-list=localhost;127.0.0.1;tauri.localhost;ipc.localhost;grepcut-media.localhost",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
let spawnError;
app.once("error", error => { spawnError = error; });
for (const stream of [app.stdout, app.stderr]) stream.on("data", chunk => {
  output = (output + chunk.toString()).slice(-20000);
});
let ws;
let lastVisibleUiState = null;
function running() {
  if (spawnError) throw spawnError;
  if (app.exitCode !== null || app.signalCode !== null) throw new Error("Packaged executable exited: " + app.exitCode + "/" + app.signalCode);
}
async function poll(label, action, timeout = 60000) {
  const until = Date.now() + timeout;
  let last;
  while (Date.now() < until) {
    running();
    try { const v = await action(); if (v) return v; } catch (e) { last = e; }
    await delay(500);
  }
  throw new Error(label + " did not become ready", { cause: last });
}
async function evaluate(url, expression, timeout = 5000) {
  ws = new WebSocket(url);
  try {
    await new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("CDP connect timeout")), 5000);
      ws.addEventListener("open", () => { clearTimeout(timer); ok(); }, { once: true });
      ws.addEventListener("error", () => { clearTimeout(timer); fail(new Error("CDP connect failed")); }, { once: true });
    });
    return await new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("CDP evaluation timeout")), timeout);
      ws.addEventListener("message", event => {
        const message = JSON.parse(event.data);
        if (message.id !== 1) return;
        clearTimeout(timer);
        if (message.error || message.result?.exceptionDetails) fail(new Error(JSON.stringify(message)));
        else ok(message.result.result.value);
      });
      ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
    });
  } finally { ws?.close(); ws = undefined; }
}
try {
  const targetUrl = await poll("Rendered Tauri window and native IPC", async () => {
    const r = await fetch("http://127.0.0.1:" + debugPort + "/json/list", { signal: AbortSignal.timeout(2000) });
    const targets = await r.json();
    for (const target of targets.filter(t => t.type === "page" && t.webSocketDebuggerUrl)) {
      const actual = await evaluate(target.webSocketDebuggerUrl,
        "(async()=>({rendered:!!document.getElementById('root')?.childElementCount,version:await window.__TAURI__?.core?.invoke('get_app_version')}))()");
      if (actual?.rendered && actual.version === expected) {
        console.log("PASS packaged React UI and native IPC version " + expected + " at " + target.url);
        return target.webSocketDebuggerUrl;
      }
    }
    return false;
  }, 90000);
  // A React root may exist underneath the opaque boot shell. Actual UI must
  // be in the viewport and usable before we assert that Windows startup passed.
  const visibleUi=await poll("visible, interactive local clipper UI",async()=>{
    const state=await evaluate(targetUrl,"(function(){const root=document.getElementById('root');const shell=document.getElementById('open-clipper-boot-shell');const candidates=[...(root?.querySelectorAll('button,a,input,[role=button]')||[])];const visible=candidates.filter(e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>8&&r.height>8&&s.display!=='none'&&s.visibility!=='hidden'&&r.bottom>0&&r.right>0&&r.top<innerHeight&&r.left<innerWidth});return {overlay:!!shell,controls:visible.length,rootText:(root?.innerText||'').trim().length,viewport:[innerWidth,innerHeight],path:location.pathname}})()");
    lastVisibleUiState = state;
    return !state.overlay&&state.controls>0&&state.rootText>35&&state.viewport[0]>=640&&state.viewport[1]>=400?state:false;
  },35000);
  console.log("PASS actual visible interactive desktop, no full-screen boot overlay",JSON.stringify(visibleUi));
  const screenshotPs=[
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "$bounds=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds",
    "$bmp=New-Object System.Drawing.Bitmap -ArgumentList $bounds.Width,$bounds.Height",
    "$gfx=[System.Drawing.Graphics]::FromImage($bmp)",
    "$gfx.CopyFromScreen($bounds.Location,[System.Drawing.Point]::Empty,$bounds.Size)",
    "$bmp.Save((Join-Path (Get-Location) 'ui-screen.png'),[System.Drawing.Imaging.ImageFormat]::Png)"
  ].join("; ");
  const screenshotResult=spawnSync("powershell.exe",["-NoProfile","-NonInteractive","-Command",screenshotPs],{encoding:"utf8",timeout:15000});
  if(screenshotResult.status!==0)throw Error("Cannot capture actual UI pixels: "+screenshotResult.stderr);
  console.log("PASS actual Windows screen captured for independent visual inspection");
  const invoke = (cmd, args = {}, timeout = 5000) => evaluate(targetUrl,
    `window.__TAURI__.core.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)})`, timeout);
  async function nativeDialog(cmd,args,title,choice="OK",nextDialog=null) {
    const children=[];
    function clickNative(title,choice) {
      const dialog = spawn("powershell.exe",["-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File","scripts/confirm-privacy-dialog.ps1","-TargetPid",String(app.pid),"-Title",title,"-Choice",choice],{stdio:["ignore","pipe","pipe"],windowsHide:true});
      children.push(dialog);
      let diagnostic="";
      for(const stream of [dialog.stdout,dialog.stderr])stream.on("data",d=>{diagnostic+=d;});
      return new Promise((ok,fail)=>{dialog.once("error",fail);dialog.once("exit",code=>code===0?ok(diagnostic.trim()):fail(new Error(diagnostic)));});
    }
    try {
      const clicks=async()=>{
        console.log(await clickNative(title,choice));
        if(nextDialog)console.log(await clickNative(nextDialog.title,nextDialog.choice));
      };
      const [native,click]=await Promise.allSettled([
        evaluate(targetUrl,`(async()=>{try{return {ok:true,value:await window.__TAURI__.core.invoke(${JSON.stringify(cmd)},${JSON.stringify(args)})}}catch(error){return {ok:false,error:String(error)}}})()`,60000),
        clicks(),
      ]);
      assert.equal(native.status,"fulfilled",String(native.reason));
      const value=native.value;
      if(click.status!=="fulfilled")throw new Error("Native consent harness could not click the dialog. IPC outcome: "+JSON.stringify(value)+"; "+String(click.reason));
      if((nextDialog?.choice??choice)==="OK"){assert.equal(value.ok,true,JSON.stringify(value));return value.value;}
      assert.equal(value.ok,false,"Native Cancel did not reject the command");
      assert.match(value.error,/cancelled|canceled|not enabled/i,"Native Cancel must return an actual cancellation error, not a CDP failure");
      return null;
    } finally {for(const dialog of children)if(dialog.exitCode===null)dialog.kill();}
  }
  const reject = async (cmd, args = {}, pattern = /disabled|not authorized|privacy/i) => {
    const result = await evaluate(targetUrl,
      `(async()=>{try{await window.__TAURI__.core.invoke(${JSON.stringify(cmd)},${JSON.stringify(args)});return {allowed:true}}catch(e){return {allowed:false,error:String(e)}}})()`);
    assert.equal(result.allowed, false, cmd + " unexpectedly allowed");
    assert.match(result.error, pattern, cmd + ": " + result.error);
  };
  const reserveCloudArgs=async ({projectId,provider,purpose,source})=>({
    token:await invoke("reserve_cloud_operation",{projectId,provider,purpose}),source
  });
  const beginCloud=async args=>invoke("begin_cloud_operation",await reserveCloudArgs(args),60000);
  const cloudDialog=async (args,title,choice="OK")=>nativeDialog("begin_cloud_operation",await reserveCloudArgs(args),title,choice);
  for (const port of [httpPort, 12742]) {
    const response = await fetch("http://127.0.0.1:" + port + "/studio-import/health", {signal:AbortSignal.timeout(1000)}).catch(()=>null);
    assert.equal(response, null, "Unexpected app HTTP listener on port " + port);
  }
  console.log("PASS no Studio or MCP HTTP listener");
  assert.equal(await invoke("is_app_updater_enabled"), false);
  assert.equal(await invoke("get_private_update_source"), null);
  assert.equal(await invoke("get_mcp_http_connection"), null);
  assert.equal(await invoke("get_replay_capture_enabled"), false);
  assert.equal(await invoke("get_external_links_allowed"), false);
  assert.equal(await invoke("get_model_downloads_allowed"), false);
  assert.equal(await invoke("get_local_diagnostics_enabled"), false);
  const platformPrivacy = await invoke("get_webview_privacy_status");
  assert.equal(platformPrivacy.customCrashReportingRequested,false,"The regular Tauri window must not claim a custom WebView2 privacy environment");
  assert.equal(platformPrivacy.appControlsPlatformTelemetry,false,"Do not advertise control of mandatory platform telemetry");
  console.log("PASS standard Tauri WebView2 environment; no claim of OS-level crash-reporting control");
  const db = await invoke("local_database_info");
  assert.match(db.path, /com\.openclipper\.app[\\/]clipper\.sqlite3$/i);
  assert.equal(resolve(db.path).toLowerCase(), join(process.env.APPDATA, "com.openclipper.app", "clipper.sqlite3").toLowerCase(),
    "Existing Open Clipper SQLite must remain in the original roaming profile");
  const id = randomUUID(), id2 = randomUUID();
  const ownerId = "open-clipper-local-workspace-v1";
  const now = new Date().toISOString();
  for (const projectId of [id,id2]) {
    await invoke("local_project_put", {ownerId, project:{id:projectId,name:"Privacy smoke "+projectId,description:null,status:"draft",projectType:"clipper",metadata:{version:1,stage:"upload"},createdAt:now,updatedAt:now,user:null,videos:[],storageLocation:"local",localDirectoryPath:null}});
    for (const provider of ["groq","openrouter","youtube","mcp","youtube-publish","x-publish"]) {
      const grant = await invoke("get_project_privacy", {projectId,provider});
      assert.equal(grant.enabled,false,provider+" default");
      assert.equal(grant.remind,true,provider+" reminder default");
    }
  }
  await invoke("local_record_put",{namespace:"clipper-range-words",key:id,projectId:id,payload:[{text:"PRIVATE_CANARY_TRANSCRIPT",start:0,end:1}]});
  await reject("local_record_put",{namespace:"privacy-project-provider-v1",key:id+":groq",projectId:id,payload:{enabled:true,remind:false,revision:"fake"}},/privacy grants/i);
  await evaluate(targetUrl,`localStorage.setItem("openclipper:privacy:v1:${id}:groq", JSON.stringify({enabled:true,remind:false,revision:"fake"}))`);
  for (const provider of ["groq","openrouter"]) {
    assert.equal((await invoke("get_cloud_key",{provider})).isKeyConfigured,false);
    await invoke("set_cloud_key",{provider,apiKey:"privacy-smoke-not-a-real-key"});
    assert.equal((await invoke("get_cloud_key",{provider})).isKeyConfigured,true);
    for (const projectId of [id,id2]) for(const purpose of ["transcription","credential-test"]) {
      await reject("reserve_cloud_operation",{projectId,provider,purpose});
    }
    await invoke("clear_cloud_key",{provider});
  }
  await reject("cloud_validate_key",{token:randomUUID()});
  const forged = await evaluate(targetUrl,`(async()=>{try{await window.__TAURI__.core.invoke("cloud_transcribe_chunk",new Uint8Array([1,2,3]),{headers:{"x-clipper-cloud-token":"forged","x-clipper-cloud-model":"whisper-large-v3-turbo"}});return "allowed"}catch(e){return String(e)}})()`);
  assert.notEqual(forged,"allowed"); // Legacy raw bytes are not a valid native request.
  await reject("cloud_transcribe_chunk",{token:randomUUID(),model:"whisper-large-v3-turbo",chunkIndex:0});
  for (const cmd of ["download_parakeet_model","download_whisper_model","download_vocals_isolate_model"]) await reject(cmd);
  await reject("read_clipper_project_data_file",{projectId:id,fileName:"../../clipper.sqlite3"},/invalid|path/i);
  const remoteFetch = await evaluate(targetUrl,`(async()=>{try{await fetch("https://privacy-smoke.invalid/canary");return "allowed"}catch(e){return "blocked"}})()`);
  assert.equal(remoteFetch,"blocked","renderer remote fetch unexpectedly succeeded");
  console.log("PASS native default deny, key is not consent, forged IPC rejected, model download and traversal denied");
  const mcp = spawn(join(dir,"open-clipper-mcp.exe"),[],{cwd:dir,env:{...process.env,HTTP_PROXY:proxyUrl,HTTPS_PROXY:proxyUrl,ALL_PROXY:proxyUrl},stdio:["pipe","pipe","pipe"]});
  try {
    const replies = new Map();
    createInterface({input:mcp.stdout}).on("line",line=>{try{const m=JSON.parse(line);if(m.id!==undefined)replies.set(m.id,m)}catch{}});
    const send = message => mcp.stdin.write(JSON.stringify(message)+"\n");
    const rpc = async (id,method,params) => {
      send({jsonrpc:"2.0",id,method,params});
      return poll("MCP "+method,()=>replies.get(id),15000);
    };
    const initialized=await rpc(1,"initialize",{protocolVersion:"2025-11-25",capabilities:{},clientInfo:{name:"privacy-smoke",version:"1"}});
    assert.ok(initialized.result, JSON.stringify(initialized));
    send({jsonrpc:"2.0",method:"notifications/initialized"});
    const list=await rpc(2,"tools/call",{name:"list_projects",arguments:{rows:100,skip:0}});
    assert.ok(list.result && !list.result.isError, JSON.stringify(list));
    assert.ok(!JSON.stringify(list).includes(id) && !JSON.stringify(list).includes(id2),"Disabled projects appeared in MCP list");
    const transcript=await rpc(3,"tools/call",{name:"get_project_transcript",arguments:{projectId:id}});
    assert.ok(transcript.error||transcript.result?.isError,JSON.stringify(transcript));
    assert.ok(!JSON.stringify(transcript).includes("PRIVATE_CANARY_TRANSCRIPT"));
    console.log("PASS actual MCP stdio does not disclose unapproved projects");
    // Exercise the same running stdio process after native consent and revocation.
    const mcpGrant={projectId:id,provider:"mcp",enabled:true,remind:true};
    await nativeDialog("set_project_privacy",mcpGrant,"Project privacy");
    try {
      const allowed=await rpc(4,"tools/call",{name:"list_projects",arguments:{rows:100,skip:0}});
      assert.ok(allowed.result&&!allowed.result.isError,JSON.stringify(allowed));
      assert.ok(JSON.stringify(allowed).includes(id)&&!JSON.stringify(allowed).includes(id2),"MCP allowed-project list is not isolated");
      const content=await rpc(5,"tools/call",{name:"get_project_transcript",arguments:{projectId:id}});
      assert.ok(content.result&&!content.result.isError,JSON.stringify(content));
      assert.ok(JSON.stringify(content).includes("PRIVATE_CANARY_TRANSCRIPT"),"Authorized transcript absent");
    } finally { await invoke("set_project_privacy",{...mcpGrant,enabled:false}); }
    const revoked=await rpc(6,"tools/call",{name:"get_project_transcript",arguments:{projectId:id}});
    assert.ok(revoked.error||revoked.result?.isError,JSON.stringify(revoked));
    assert.ok(!JSON.stringify(revoked).includes("PRIVATE_CANARY_TRANSCRIPT"));
    console.log("PASS actual MCP stdio allows only the approved project and denies it immediately after revocation");
  } finally { mcp.stdin.end(); mcp.kill(); }
  await evaluate(targetUrl,`(()=>{history.pushState({},"","/clipper/${id}");dispatchEvent(new PopStateEvent("popstate"));return true})()`);
  const settings = await poll("Project privacy UI",()=>evaluate(targetUrl,`(()=>{const d=[...document.querySelectorAll("details")].find(e=>e.querySelector("summary")?.innerText.includes("Project privacy"));if(!d)return null;d.open=true;return {text:d.innerText,boxes:[...d.querySelectorAll("input[type=checkbox]")].map(x=>({checked:x.checked,disabled:x.disabled}))}})()`),30000);
  assert.ok(settings.boxes.length>=6,JSON.stringify(settings));
  assert.ok(settings.boxes.every(x=>!x.checked),"A privacy checkbox was on by default");
  console.log("PASS visible default-off project controls");
  const appAttempts=attempts.filter(line=>/groq|openrouter|grepcut|sentry|google-analytics|youtube|googlevideo|googleapis|api\.x\.com|privacy-smoke\.invalid/i.test(line));
  assert.deepEqual(appAttempts,[],"Unexpected application egress: "+JSON.stringify(appAttempts));
  console.log("PASS no app/provider proxy attempts with all permissions off. Other WebView/system proxy attempts:",JSON.stringify(attempts));
  // No project data is sent in these tests. The recording proxy refuses even
  // the deliberately authorized credential-check connection.
  const grantArgs={projectId:id,provider:"groq",enabled:true,remind:true};
  await nativeDialog("set_project_privacy",grantArgs,"Project privacy","Cancel");
  assert.equal((await invoke("get_project_privacy",{projectId:id,provider:"groq"})).enabled,false);
  const granted=await nativeDialog("set_project_privacy",{...grantArgs,remind:false},"Project privacy");
  assert.equal(granted.enabled,true);assert.equal(granted.remind,true,"New grants must restore reminders");
  assert.equal((await invoke("get_project_privacy",{projectId:id2,provider:"groq"})).enabled,false);
  assert.equal((await invoke("get_project_privacy",{projectId:id,provider:"openrouter"})).enabled,false);
  await invoke("set_cloud_key",{provider:"groq",apiKey:"privacy-smoke-not-a-real-key",remember:false});
  const operation={projectId:id,provider:"groq",purpose:"credential-test"};
  await cloudDialog(operation,"Confirm cloud access","Cancel");
  const revokedPermit=await cloudDialog(operation,"Confirm cloud access");
  assert.equal(typeof revokedPermit.token,"string");assert.equal(revokedPermit.chunkCount,0);
  const suppressed=await nativeDialog("set_project_privacy",{...grantArgs,remind:false},"Project privacy");
  assert.equal(suppressed.remind,false);
  await reject("cloud_validate_key",{token:revokedPermit.token});
  const permit=await beginCloud(operation); // No dialog expected.
  assert.equal(typeof permit.token,"string");
  const before=attempts.length;
  const result=await invoke("cloud_validate_key",{token:permit.token},15000).catch(()=>false);
  assert.equal(result,false,"Recording deny proxy must prevent successful validation");
  assert.ok(attempts.slice(before).some(line=>line==="CONNECT api.groq.com:443 HTTP/1.1"),"Native authorized credential check did not reach recording proxy");
  await reject("cloud_validate_key",{token:permit.token},/already been used|not authorized/i);
  await invoke("finish_cloud_operation",{token:permit.token});
  // Real native source scoping, not a renderer-side permission mock.
  // Build a one-second PCM16 WAV; the recording proxy denies every remote request.
  const wav=Buffer.alloc(44+32000);
  wav.write("RIFF",0);wav.writeUInt32LE(wav.length-8,4);wav.write("WAVEfmt ",8);
  wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);
  wav.writeUInt32LE(16000,24);wav.writeUInt32LE(32000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);
  wav.write("data",36);wav.writeUInt32LE(32000,40);
  const ownName="source-"+randomUUID()+".wav", foreignName="source-"+randomUUID()+".wav";
  const paths=[];
  for (const [projectId,fileName] of [[id,ownName],[id2,foreignName]]) {
    await invoke("write_clipper_project_data_bytes",{projectId,fileName,contents:Array.from(wav)});
    const path=await invoke("get_clipper_project_data_file_path",{projectId,fileName});
    assert.deepEqual(await readFile(path),wav,"Native fixture bytes differ");
    paths.push(path);
  }
  const audioOperation={...operation,purpose:"transcription"};
  const source=(path)=>({path,startSec:0,endSec:1,isolateVocals:false});
  const beforeScope=attempts.length;
  await reject("begin_cloud_operation",{token:randomUUID(),audioFileName:ownName},/not authorized/i);
  await reject("begin_cloud_operation",await reserveCloudArgs(audioOperation),/original source/i);
  await reject("begin_cloud_operation",await reserveCloudArgs({...audioOperation,source:source(paths[1])}),/another project|private/i);
  const cancelledPreparation=await reserveCloudArgs({...audioOperation,source:source(paths[0])});
  await reject("cloud_transcribe_chunk",{token:cancelledPreparation.token,model:"whisper-large-v3-turbo",chunkIndex:0},/not authorized/i);
  await invoke("finish_cloud_operation",{token:cancelledPreparation.token});
  await reject("begin_cloud_operation",cancelledPreparation,/cancelled|not authorized/i);
  assert.equal(attempts.length,beforeScope,"Invalid source attempted network access");
  await cloudDialog({...audioOperation,source:source(paths[0])},"Approve cloud source","Cancel");
  const scoped=await cloudDialog({...audioOperation,source:source(paths[0])},"Approve cloud source");
  assert.equal(scoped.chunkCount,1);
  const beforeAudio=attempts.length;
  await reject("cloud_transcribe_chunk",{token:scoped.token,model:"whisper-large-v3-turbo",chunkIndex:0},/cloud request failed|HTTP/i);
  assert.ok(attempts.slice(beforeAudio).some(line=>line==="CONNECT api.groq.com:443 HTTP/1.1"),"Authorized native audio did not reach recording proxy");
  await reject("cloud_transcribe_chunk",{token:scoped.token,model:"whisper-large-v3-turbo",chunkIndex:0},/out of order|not authorized/i);
  await invoke("finish_cloud_operation",{token:scoped.token});
  const unchanged=await beginCloud({...audioOperation,source:source(paths[0])});
  await invoke("finish_cloud_operation",{token:unchanged.token});
  const altered=Buffer.from(wav);altered.writeInt16LE(123,44);
  await invoke("write_clipper_project_data_bytes",{projectId:id,fileName:ownName,contents:Array.from(altered)});
  await cloudDialog({...audioOperation,source:source(paths[0])},"Approve cloud source","Cancel");
  await invoke("remove_clipper_project_data_dir",{projectId:id2});
  console.log("PASS native source ownership, traversal rejection, one-time audio chunk and authorized deny-proxy connection");
  const permit2=await beginCloud(operation);
  const reservedBeforeRevocation=await reserveCloudArgs({...audioOperation,source:source(paths[0])});
  const disabled=await invoke("set_project_privacy",{...grantArgs,enabled:false});
  assert.equal(disabled.enabled,false);assert.equal(disabled.remind,true);
  await reject("cloud_validate_key",{token:permit2.token});
  await reject("begin_cloud_operation",reservedBeforeRevocation,/cancelled|not authorized/i);
  await reject("reserve_cloud_operation",operation);
  const reenabled=await nativeDialog("set_project_privacy",{...grantArgs,remind:false},"Project privacy");
  assert.equal(reenabled.remind,true);
  await invoke("set_project_privacy",{...grantArgs,enabled:false});
  await invoke("clear_cloud_key",{provider:"groq"});
  console.log("PASS native confirm/cancel, independent project/provider grant, reminder suppression/reset, actual authorized proxy connection, single-use and revoked permits");

  await nativeDialog("set_mcp_http_enabled",{enabled:true},"Enable local HTTP MCP","Cancel");
  assert.equal(await invoke("get_mcp_http_connection"),null);
  const connection=await nativeDialog("set_mcp_http_enabled",{enabled:true},"Enable local HTTP MCP");
  assert.match(connection.url,/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  const initialize={jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2025-11-25",capabilities:{},clientInfo:{name:"privacy-smoke",version:"1"}}};
  const request=(headers)=>fetch(connection.url,{method:"POST",headers:{"accept":"application/json, text/event-stream","content-type":"application/json","connection":"close",...headers},body:JSON.stringify(initialize),signal:AbortSignal.timeout(5000)});
  assert.equal((await request({})).status,401);
  assert.equal((await request({Authorization:"Bearer wrong"})).status,401);
  assert.equal((await request({Authorization:"Bearer "+connection.token,Origin:"https://example.invalid"})).status,403);
  assert.ok((await request({Authorization:"Bearer "+connection.token})).ok);
  const studio=await fetch(connection.url.replace("/mcp","/studio-import/health"),{headers:{Authorization:"Bearer "+connection.token},signal:AbortSignal.timeout(5000)});
  assert.equal(studio.status,404);
  await invoke("set_mcp_http_enabled",{enabled:false});
  assert.equal(await invoke("get_mcp_http_connection"),null);
  await poll("MCP listener stopped",async()=>{
    try { await request({Authorization:"Bearer "+connection.token}); return false; }
    catch { return true; }
  },5000);
  console.log("PASS optional real HTTP MCP with native confirmation, bearer authorization, browser origin rejection, no Studio routes, stop revocation");

  const writeCapture={projectId:id,fileName:"autoflip_input.json",contents:"{}"};
  await reject("write_clipper_project_data_file",writeCapture);
  await invoke("set_replay_capture_enabled",{enabled:true});
  await invoke("write_clipper_project_data_file",writeCapture);
  await invoke("set_replay_capture_enabled",{enabled:false});
  await reject("write_clipper_project_data_file",writeCapture);
  console.log("PASS independent default-off replay writes through real native IPC");

  await verifyDesktopExport({evaluate:expression=>evaluate(targetUrl,expression,15000),poll,directory:profile,nativeDialog,reject});
  const unexpected=attempts.filter(line=>/groq|openrouter|grepcut|sentry|google-analytics|youtube|googlevideo|googleapis|api\.x\.com|privacy-smoke\.invalid/i.test(line)&&line!=="CONNECT api.groq.com:443 HTTP/1.1");
  assert.deepEqual(unexpected,[],"Unexpected provider/telemetry proxy attempts after restored local workflows");
  await invoke("remove_clipper_project_data_dir",{projectId:id});
  await invoke("local_project_delete",{id,ownerId});
  await invoke("local_project_delete",{id:id2,ownerId});
} catch (error) {
  console.error("OPENCLIPPER_STARTUP_UI_STATE", JSON.stringify(lastVisibleUiState));
  try {
    const ps = [
      "Add-Type -AssemblyName System.Windows.Forms",
      "Add-Type -AssemblyName System.Drawing",
      "$bounds=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds",
      "$bmp=New-Object System.Drawing.Bitmap -ArgumentList $bounds.Width,$bounds.Height",
      "$gfx=[System.Drawing.Graphics]::FromImage($bmp)",
      "$gfx.CopyFromScreen($bounds.Location,[System.Drawing.Point]::Empty,$bounds.Size)",
      "$bmp.Save((Join-Path (Get-Location) 'ui-failure.png'),[System.Drawing.Imaging.ImageFormat]::Png)",
    ].join("; ");
    const capture = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", timeout: 15000 });
    console.error("STARTUP_SCREEN_DIAG", capture.status, capture.stderr || "");
  } catch (screenshotError) {
    console.error("STARTUP_SCREEN_EXCEPTION", String(screenshotError));
  }
  console.error(output);
  throw error;
} finally {
  ws?.close();
  if (app.pid && app.exitCode === null) spawnSync("taskkill.exe", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore" });
  proxy.close();
  await delay(1000);
  await rm(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 });
}
