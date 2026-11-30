import { build } from "vite";
import { resolve } from "node:path";
const groupFor = id => {
  const p = id.replaceAll("\\", "/");
  const pkg = p.split("/node_modules/").at(-1);
  if (p.includes("/node_modules/")) {
    const [a,b] = pkg.split("/");
    return a.startsWith("@") ? a + "/" + b : a;
  }
  return p.includes("/src/") ? p.split("/src/").at(-1).split("/").slice(0,3).join("/") : p;
};
const inspect = result => {
  for (const {output} of Array.isArray(result) ? result : [result]) {
    for (const c of output) {
      if (c.type !== "chunk") continue;
      const groups = {};
      for (const [id, mod] of Object.entries(c.modules)) {
        const p = groupFor(id);
        groups[p] = (groups[p] ?? 0) + mod.renderedLength;
      }
      console.log("CHUNK:" + JSON.stringify({file:c.fileName,bytes:Buffer.byteLength(c.code),groups:Object.entries(groups).sort((a,b)=>b[1]-a[1]).slice(0,25),imports:c.imports,dynamicImports:c.dynamicImports}));
      if (Buffer.byteLength(c.code)>500000) {
        console.log("LARGE_MODULES:" + JSON.stringify({file:c.fileName,modules:Object.entries(c.modules).map(([id,m])=>[id.replaceAll("\\","/").split("/node_modules/").at(-1),m.renderedLength]).sort((a,b)=>b[1]-a[1]).slice(0,20)}));
      }
    }
  }
};
inspect(await build({ logLevel:"warn", build:{write:false}}));
delete process.env.VITE_APP_PLATFORM;
inspect(await build({publicDir:false,logLevel:"warn",build:{write:false,rollupOptions:{input:resolve("scripts/smoke-render-entry.mjs"),output:{entryFileNames:"smoke.js",inlineDynamicImports:true}}}}));
