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
for (const file of files.filter(x=>x.endsWith(".test.ts")||x.endsWith(".test.tsx")))visit(path.resolve(file));
const unreachable=files.map(x=>path.resolve(x)).filter(x=>!seen.has(x)).map(x=>path.relative(cwd,x).replaceAll("\\","/"));
console.log("UNREACHABLE_MODULES="+JSON.stringify(unreachable));
