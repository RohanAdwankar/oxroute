import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';

const directory=await mkdtemp(join(tmpdir(),'diagnostic-projection-'));
try {
 const file=join(directory,'input.json');
 const run=(selector,bytes=1024,items=10)=>spawnSync(process.execPath,['scripts/project-diagnostic.mjs',file,selector,String(bytes),String(items)],{encoding:'utf8'});
 const withheld=result=>{assert.equal(result.status,1);assert.equal(result.stdout,'');assert.ok(!result.stderr.includes('private-value'));};
 await writeFile(file,JSON.stringify({selected:{text:'ready'},siblings:Object.fromEntries(Array.from({length:100},(_,i)=>[i,'private-value']))}));
 let result=run('.selected');assert.equal(result.status,0);assert.deepEqual(JSON.parse(result.stdout),{text:'ready'});
 withheld(run('.')); // Unselected sibling maps cannot leak through output truncation.
 await writeFile(file,JSON.stringify({content:[{text:'private-value'.repeat(100)}],structuredContent:{state:'ready'}}));
 result=run('.structuredContent');assert.equal(result.status,0);assert.deepEqual(JSON.parse(result.stdout),{state:'ready'});
 await writeFile(file,JSON.stringify({groups:{a:[1,2,3],b:[4]}}));
 withheld(run('.groups',1024,1));withheld(run('.groups.a',1024,2));
 result=run('.groups.a[:2]',1024,2);assert.equal(result.status,0);assert.deepEqual(JSON.parse(result.stdout),[1,2]);
 await writeFile(file,JSON.stringify({first:'λ'.repeat(12),second:'λ'.repeat(12)}));
 assert.equal(run('.first',40).status,0);withheld(run('.first,.second',40));withheld(run('.first,.second',1024,1));
 await writeFile(file,'{"invalid":');withheld(run('.'));
 await writeFile(file,'{"selected":true}');withheld(run('error("private-value")'));
 console.log('Diagnostic projection passed selection, sibling-map isolation, nested cardinality, aggregate UTF-8 bytes, multi-output and no-partial-output checks.');
} finally {await rm(directory,{recursive:true,force:true});}
