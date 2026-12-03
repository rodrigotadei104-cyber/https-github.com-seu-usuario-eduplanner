import assert from 'node:assert/strict';
import ts from 'typescript';
import { mkdtempSync,readFileSync,writeFileSync,mkdirSync,existsSync } from 'node:fs';
import { dirname,resolve,join,relative } from 'node:path';
import { pathToFileURL } from 'node:url';

// Vercel transpiles these Functions as native Node ESM. Test without bundling:
// a bundle hides missing extensions that fail when deployed.
const root=process.cwd(),output=mkdtempSync(resolve('.tmp/mcp-native-esm-')),seen=new Set();
function compile(file){
 if(seen.has(file))return;seen.add(file);
 const source=readFileSync(file,'utf8'),result=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022,verbatimModuleSyntax:false}}).outputText;
 const target=join(output,relative(root,file).replace(/\.ts$/,'.js'));mkdirSync(dirname(target),{recursive:true});writeFileSync(target,result);
 for(const match of result.matchAll(/\bfrom\s+['"](\.\.?\/[^'"\r\n]+)['"]/g)){
  assert.ok(match[1].endsWith('.js'),'Native Node ESM needs extension: '+file+' '+match[1]);
  const dependency=resolve(dirname(file),match[1].replace(/\.js$/,'.ts'));assert.ok(existsSync(dependency),'Missing source: '+dependency);compile(dependency);
 }
}
const prior=process.env.EDUPLANNER_MCP_ENABLED;delete process.env.EDUPLANNER_MCP_ENABLED;
try{for(const entry of ['planejamento','planejamento-oauth','planejamento-mcp']){compile(resolve('api',entry+'.ts'));const module=await import(pathToFileURL(join(output,'api',entry+'.js')));assert.equal(typeof module.default,'function');}}
finally{if(prior!==undefined)process.env.EDUPLANNER_MCP_ENABLED=prior;}
console.log('OK: three production entrypoints load under native Node ESM without bundling; all runtime local imports resolve.');
