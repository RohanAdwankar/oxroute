import assert from 'node:assert/strict';
import {createWriteStream} from 'node:fs';
import {lstat,mkdir,readdir,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {fileDigest,payloadDigest,gateIdentity} from './layout-evidence.mjs';
import {captureWebSource} from './web-source.mjs';
import {randomUUID} from 'node:crypto';

const [source,archive,revision]=process.argv.slice(2);
assert.ok(source&&archive&&revision,'Expected compiled source, archive and revision');
const validationRunId=randomUUID();
await writeFile(archive+'.json',JSON.stringify({validationRunId,status:'preparing'})+'\n');
const gate=await gateIdentity();
for(const [field,path] of [['testSha256','../tests/pane-topology.mjs'],['packageSha256','./package-web-runtime.mjs'],['verifierSha256','./verify-layout-evidence.mjs']])assert.equal(gate.contract[field],await fileDigest(fileURLToPath(new URL(path,import.meta.url))),'Layout gate source differs from its maintained contract');
const built=JSON.parse(await readFile(join(source,'.next/oxroute-source.json'),'utf8'));
assert.equal(built.schema,1,'Compiled source provenance is missing');
const current=await captureWebSource(source);
assert.equal(built.sourceRevision,revision,'Compiled revision differs from requested revision');assert.equal(current.sourceRevision,revision);
assert.equal(built.sourceClean,true,'Release source must be committed');assert.equal(current.sourceClean,true);
assert.equal(built.inputDigest,current.inputDigest,'Compiled source differs from the current checkout');
let payloadBytes=4096,files=0;
async function inspect(path){
  if(path===join(source,'.next/cache'))return;
  const stat=await lstat(path);assert.ok(stat.isFile()||stat.isDirectory(),'Unexpected frontend payload entry');
  payloadBytes+=stat.isFile()?Math.ceil(stat.size/4096)*4096:4096;
  if(stat.isDirectory()){for(const entry of await readdir(path))await inspect(join(path,entry));}else files++;
}
await inspect(join(source,'.next'));
const tree=await payloadDigest(join(source,'.next'));
const result=spawnSync('tar',['-I','gzip -1','--hard-dereference','-C',source,'--exclude=.next/cache','-cf',resolve(archive),'.next'],{stdio:'inherit'});
assert.equal(result.status,0,'Frontend payload archive failed');
assert.equal(await payloadDigest(join(source,'.next')),tree,'Compiled source changed during packaging');
const metadata={version:(await readFile(join(source,'.next/BUILD_ID'),'utf8')).trim(),sourceRevision:revision,payloadSha256:await fileDigest(archive),payloadTreeSha256:tree,payloadBytes,files,validationRunId,status:'validating',gateSha256:gate.sha256};
await writeFile(archive+'.json',JSON.stringify(metadata,null,2)+'\n');
// Clearance is generated from this payload; a successful older build cannot clear a rebuild.
const evidence=join(resolve(archive)+'.validation',validationRunId);await mkdir(evidence,{recursive:true});
const socket=createServer();socket.listen(0,'127.0.0.1');await once(socket,'listening');const port=socket.address().port;await new Promise((done,reject)=>socket.close(error=>error?reject(error):done()));
const log=createWriteStream(join(evidence,'preview.log'));
const server=spawn(process.execPath,['--max-old-space-size=384',join(resolve(source),'node_modules/next/dist/bin/next'),'start','--hostname','127.0.0.1','--port',String(port)],{cwd:resolve(source),stdio:['ignore','pipe','pipe']});
server.stdout.pipe(log,{end:false});server.stderr.pipe(log,{end:false});
try{
 const base=`http://127.0.0.1:${port}`;let ready=false;
 for(let attempt=0;attempt<60;attempt++){
  assert.equal(server.exitCode,null,'Prepared preview exited before validation');
  try{const response=await fetch(base+'/api/version');ready=response.ok&&(await response.json()).version===metadata.version;}catch{}
  if(ready)break;await new Promise(done=>setTimeout(done,500));
 }
 assert.ok(ready,'Prepared preview did not start');
 const checked=spawnSync(process.execPath,[fileURLToPath(new URL('../tests/pane-topology.mjs',import.meta.url))],{env:{...process.env,TEST_URL:base,TOPOLOGY_ARTIFACT:resolve(archive)+'.json',TOPOLOGY_EVIDENCE:evidence},stdio:'inherit',timeout:600000});
 assert.equal(checked.status,0,'Native layout validation failed');
 const proof=JSON.parse(await readFile(join(evidence,'result.json'),'utf8'));assert.equal(proof.status,'passed');assert.equal(proof.nativeZoom,true);assert.equal(proof.artifact.payloadSha256,metadata.payloadSha256);
 assert.equal(await payloadDigest(join(source,'.next')),tree,'Compiled source changed during validation');
 metadata.layoutEvidence=`layout-validation/${validationRunId}/result.json`;metadata.status='passed';await writeFile(archive+'.json',JSON.stringify(metadata,null,2)+'\n');
}finally{
 if(server.exitCode===null){const stopped=once(server,'exit');server.kill('SIGTERM');await stopped;}log.end();
}
process.stdout.write(JSON.stringify(metadata)+'\n');
