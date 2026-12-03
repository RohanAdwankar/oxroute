import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,symlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {verifyBuildInputs} from '../scripts/build-inputs.mjs';

const temporary=await mkdtemp(join(tmpdir(),'artifact-inputs-'));
const put=async(path,value)=>{await mkdir(join(path,'..'),{recursive:true});await writeFile(path,value);};
try{
 for(const name of ['first-library','second-library']){
  const root=join(temporary,name),component=join(root,'component');
  await put(join(component,'package.json'),JSON.stringify({dependencies:{[name]:'1.0.0'}}));
  const library=join(root,'node_modules',name);
  await put(join(library,'package.json'),JSON.stringify({name,main:'index.js'}));await put(join(library,'index.js'),'module.exports={};');
  assert.deepEqual(await verifyBuildInputs(root,['component']),{packageRoots:1,dependencies:1,resolutionVerified:true},'Standard ancestor resolution is valid inside the artifact');
  const alias=join(temporary,name+'-check.mjs');await symlink(fileURLToPath(new URL('../scripts/build-inputs.mjs',import.meta.url)),alias);
  const checked=spawnSync(process.execPath,[alias,root,'component'],{encoding:'utf8'});
  assert.equal(checked.status,0,checked.stderr);assert.equal(JSON.parse(checked.stdout).dependencies,1,'A symlinked invocation executes the same check');
  const outside=join(temporary,name+'-external');await mkdir(outside);
  await writeFile(join(outside,'package.json'),JSON.stringify({main:'index.js'}));await writeFile(join(outside,'index.js'),'module.exports={};');
  const escaped=join(temporary,name+'-escaped');
  await put(join(escaped,'component/package.json'),JSON.stringify({dependencies:{[name]:'1.0.0'}}));
  await mkdir(join(escaped,'component/node_modules'));await symlink(outside,join(escaped,'component/node_modules',name),'dir');
  await assert.rejects(verifyBuildInputs(escaped,['component']),/escapes the configured root/);
  const missing=join(temporary,name+'-missing');
  await put(join(missing,'component/package.json'),JSON.stringify({dependencies:{[name]:'1.0.0'}}));
  await assert.rejects(verifyBuildInputs(missing,['component']),{code:'MODULE_NOT_FOUND'});
  await assert.rejects(verifyBuildInputs(root,['absent']),{code:'ENOENT'});
 }
 const program=['project-diagnostic','compare-diagnostic','build-inputs'].map(name=>`await import(${JSON.stringify(new URL('../scripts/'+name+'.mjs',import.meta.url).href)});`).join('\n');
 const syntax=spawnSync(process.execPath,['--check','--input-type=module','-'],{input:program,encoding:'utf8'});assert.equal(syntax.status,0,syntax.stderr);
 const imported=spawnSync(process.execPath,['--input-type=module','-'],{input:program,encoding:'utf8'});assert.equal(imported.status,0,imported.stderr);assert.equal(imported.stdout,'','Imports from a non-file entry never run script commands');
 console.log('Artifact dependency closure accepts ancestor packages and detects escaped or missing preparation inputs.');
}finally{await rm(temporary,{recursive:true,force:true});}
