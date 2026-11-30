import ts from "typescript";
import fs from "node:fs";
import path from "node:path";
const cwd=process.cwd();
const root=path.resolve("src");
const files=ts.sys.readDirectory(root, [".ts",".tsx"], undefined, ["**/*"]);
const config=ts.readConfigFile("tsconfig.json", ts.sys.readFile);
const options=ts.parseJsonConfigFileContent(config.config,ts.sys,cwd).options;
const edges=new Map();
for(const file of files){
  const source=ts.createSourceFile(file, fs.readFileSync(file,"utf8"),ts.ScriptTarget.Latest,true);
  const specs=[];
  function walk(node){
    if ((ts.isImportDeclaration(node)||ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) specs.push(node.moduleSpecifier.text);
    if (ts.isCallExpression(node)&&node.expression.kind===ts.SyntaxKind.ImportKeyword&&ts.isStringLiteral(node.arguments[0])) specs.push(node.arguments[0].text);
    if (ts.isImportTypeNode(node)&&ts.isLiteralTypeNode(node.argument)&&ts.isStringLiteral(node.argument.literal)) specs.push(node.argument.literal.text);
    ts.forEachChild(node,walk);
  }
  walk(source);
  edges.set(path.resolve(file),specs.map(spec=>ts.resolveModuleName(spec,file,options,ts.sys).resolvedModule?.resolvedFileName).filter(Boolean).map(x=>path.resolve(x)).filter(x=>x.startsWith(root+path.sep)));
}
const seen=new Set();
function visit(file){ if(seen.has(file))return; seen.add(file); for(const dep of edges.get(file)||[])visit(dep); }
visit(path.join(root,"main.tsx"));
for (const file of files.filter(x=>/\.(?:test|spec)\.tsx?$/.test(x)))visit(path.resolve(file));
const unreachable=files.map(x=>path.resolve(x)).filter(x=>!seen.has(x)).map(x=>path.relative(cwd,x).replaceAll("\\","/"));
console.log("UNREACHABLE_MODULES="+JSON.stringify(unreachable));

const roots = files.map(f=>path.resolve(f)).filter(f=>!seen.has(f)).filter(f=>{
  const p=path.relative(cwd,f).replaceAll("\\","/");
  return /src\/features\/authentication\/|src\/features\/settings\/(?:app-update|delete-account)|(?:^|\/)(?:clipper-(?:social-publish|publish-|integrations-view|owner-channel)|use-clipper-(?:social-publish|publish-)|use-publish-upload|run-clipper-social-publish|resolve-owner-publish|refresh-all-integrations|use-integrations-refresh|use-(?:auth|social|youtube|app-update)-store|auth\.service|youtube-auth\.service|provider-youtube-upload|users\.service|use-auth\.hook)/.test(p);
});
const deletion = new Set(roots);
let changed=true;
while(changed){changed=false;for(const [file,deps] of edges){if(!seen.has(file)&&!deletion.has(file)&&deps.some(dep=>deletion.has(dep))){deletion.add(file);changed=true;}}}
console.log("PRIVACY_VENDOR_DELETE="+JSON.stringify([...deletion].map(f=>path.relative(cwd,f).replaceAll("\\","/")).sort()));
