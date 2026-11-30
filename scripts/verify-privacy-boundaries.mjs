import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
const config=JSON.parse(fs.readFileSync("src-tauri/tauri.conf.json","utf8"));
const security=config.app.security;
assert.equal(config.identifier,"com.openclipper.privacy");
assert.equal(security.assetProtocol.enable,false);
assert.deepEqual(security.assetProtocol.scope,[]);
assert.equal(config.bundle.createUpdaterArtifacts,false);
assert.deepEqual(config.plugins.updater,{pubkey:"",endpoints:[]});
const sources=security.csp.split(";").flatMap(s=>s.trim().split(/\s+/).slice(1));
for(const source of sources){
  assert.ok(!["*","http:","https:","ws:","wss:"].includes(source),"Unrestricted CSP: "+source);
  if(/^(https?|wss?):\/\//.test(source))assert.ok(["https://ipc.localhost","https://grepcut-media.localhost"].includes(source),"Remote renderer CSP: "+source);
}
for (const removed of ["src/services/social-auth.service.ts","src/shared/utils/api-client.util.ts","src/services/social-r2-staging.util.ts","src/services/provider-x-upload.util.ts"]) assert.ok(!fs.existsSync(removed),"Vendor network implementation remains: "+removed);
const lock=JSON.parse(fs.readFileSync("package-lock.json","utf8"));
assert.ok(!Object.keys(lock.packages).some(k=>k.includes("@sentry/")),"Sentry remains in lock");
const assets=fs.readdirSync("dist/assets").filter(f=>/\.(?:js|css)$/.test(f));
assert.ok(assets.length>0,"Production bundle missing");
for(const file of assets){
  const body=fs.readFileSync(path.join("dist/assets",file),"utf8");
  assert.ok(!/studio\.grepcut\.com|api\.grepcut\.com|api\.x\.com|ingest\.sentry\.io|google-analytics\.com/i.test(body),"Unexpected vendor endpoint in "+file);
}
console.log("PASS production renderer CSP, private identity, no wildcard asset protocol, default updater endpoint, Sentry or vendor transfer endpoint in bundled assets");
