import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {projectDiagnostic} from '../scripts/project-diagnostic.mjs';
import {mkdtemp,writeFile,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';

const program=['project-diagnostic','compare-diagnostic','build-inputs'].map(name=>`await import(${JSON.stringify(new URL('../scripts/'+name+'.mjs',import.meta.url).href)});`).join('\n');
const syntax=spawnSync(process.execPath,['--check','--input-type=module','-'],{input:program,encoding:'utf8'});assert.equal(syntax.status,0,syntax.stderr);
const imported=spawnSync(process.execPath,['--input-type=module','-'],{input:program,encoding:'utf8'});assert.equal(imported.status,0,imported.stderr);assert.equal(imported.stdout,'','Imports from a non-file entry never run script commands');

// Exercise the same function in Node and a restricted caller without encoding globals.
for(const project of [projectDiagnostic,runInNewContext(`(${projectDiagnostic.toString()})`)]){
 const raw={content:[{text:'ok'}],structuredContent:{rows:Array.from({length:40},(_,id)=>({id,detail:'private-value'.repeat(200)}))}};
 const budget={bytes:100,items:5};
 assert.throws(()=>project(raw,value=>value.structuredContent,budget));
 assert.deepEqual(JSON.parse(project(raw,value=>({count:value.structuredContent.rows.length}),budget)),{count:40});
 assert.throws(()=>project(raw,value=>({content:value.content,structuredContent:value.structuredContent}),budget));
 assert.throws(()=>project({},()=>({a:1,b:2}),{bytes:100,items:1}));
 for(const value of ['λ','😀','\ud800']){
  const size=Buffer.byteLength(JSON.stringify(value));
  assert.equal(project(value,value=>value,{bytes:size,items:1}),JSON.stringify(value));
  assert.throws(()=>project(value,value=>value,{bytes:size-1,items:1}));
 }
 const blocks=[{text:'α'.repeat(20)},{text:'β'.repeat(20)}];
 assert.throws(()=>project(blocks,value=>value,{bytes:70,items:4}));
 assert.throws(()=>project(raw,undefined,budget));
 const cyclic={};cyclic.self=cyclic;assert.throws(()=>project(cyclic,value=>value,budget));
}

const directory=await mkdtemp(join(tmpdir(),'diagnostic-projection-'));
try {
 const file=join(directory,'input.json');
 const run=(selector,bytes=1024,items=10)=>spawnSync(process.execPath,['scripts/project-diagnostic.mjs',file,selector,String(bytes),String(items)],{encoding:'utf8'});
 const withheld=result=>{assert.equal(result.status,1);assert.equal(result.stdout,'');assert.ok(!result.stderr.includes('private-value'));};
 await writeFile(file,JSON.stringify({selected:{text:'ready'},siblings:Object.fromEntries(Array.from({length:100},(_,i)=>[i,'private-value']))}));
 let result=run('.selected');assert.equal(result.status,0);assert.deepEqual(JSON.parse(result.stdout),{text:'ready'});
 const alias=join(directory,'project.mjs');await symlink(resolve('scripts/project-diagnostic.mjs'),alias);
 const aliased=spawnSync(process.execPath,[alias,file,'.selected','1024','10'],{encoding:'utf8'});assert.equal(aliased.status,0);assert.deepEqual(JSON.parse(aliased.stdout),{text:'ready'});
 withheld(run('.')); // Unselected sibling maps cannot leak through output truncation.
 await writeFile(file,JSON.stringify({content:[{text:'private-value'.repeat(100)}],structuredContent:{state:'ready'}}));
 result=run('.structuredContent');assert.equal(result.status,0);assert.deepEqual(JSON.parse(result.stdout),{state:'ready'});
 await writeFile(file,JSON.stringify({groups:{a:[1,2,3],b:[4]}}));
 withheld(run('.groups',1024,1));withheld(run('.groups.a',1024,2));
 result=run('.groups.a[:2]',1024,2);assert.equal(result.status,0);assert.deepEqual(JSON.parse(result.stdout),[1,2]);
 await writeFile(file,JSON.stringify({first:'λ'.repeat(12),second:'λ'.repeat(12)}));
 assert.equal(run('.first',40).status,0);withheld(run('.first,.second',40));withheld(run('.first,.second',1024,1));
 await writeFile(file,JSON.stringify([{path:'source.txt',line:4,text:'private-value'.repeat(3000)}]));
 withheld(run('.'));result=run('map({path,line})');assert.equal(result.status,0);assert.deepEqual(JSON.parse(result.stdout),[{path:'source.txt',line:4}]);
 await writeFile(file,'{"invalid":');withheld(run('.'));
 await writeFile(file,'{"selected":true}');withheld(run('error("private-value")'));
 console.log('Diagnostic projection passed selection, sibling-map isolation, nested cardinality, aggregate UTF-8 bytes, multi-output and no-partial-output checks.');
} finally {await rm(directory,{recursive:true,force:true});}
