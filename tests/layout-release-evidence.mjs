import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileDigest,payloadDigest,gateIdentity,verifyLayoutEvidence} from '../deploy/layout-evidence.mjs';

const web=await mkdtemp(join(tmpdir(),'layout-release-'));
try{
 const validationRunId=randomUUID(),directory=join(web,'layout-validation',validationRunId);
 await mkdir(join(web,'.next'));await mkdir(directory,{recursive:true});
 const version=randomUUID(),revision=randomUUID();
 await writeFile(join(web,'.next/BUILD_ID'),version);await writeFile(join(web,'REVISION'),revision);
 await writeFile(join(web,'.next/page.html'),'<main>Retained workspace</main>');
 await writeFile(join(web,'next-runtime.tar.gz'),'isolated archive bytes');
 const screenshot='viewport.png';await writeFile(join(directory,screenshot),Buffer.from('89504e470d0a1a0a','hex'));
 const screenshotSha256=await fileDigest(join(directory,screenshot));
 const cases=[...[1280,390].flatMap(width=>[.8,1,1.25].map(zoom=>({width,zoom,actualZoom:zoom,scale:100}))),{width:3000,zoom:5,actualZoom:5,scale:25}].map(item=>({...item,screenshot,screenshotSha256,coverage:{panes:true,scroll:true,composer:true,menus:true,resize:true,reload:true}}));
 const proof={status:'passed',nativeZoom:true,cases,artifact:{version,sourceRevision:revision,validationRunId,gateSha256:(await gateIdentity()).sha256,payloadSha256:await fileDigest(join(web,'next-runtime.tar.gz')),payloadTreeSha256:await payloadDigest(join(web,'.next'))}};
 const metadata={...proof.artifact,status:'passed',layoutEvidence:`layout-validation/${validationRunId}/result.json`};
 const path=join(directory,'result.json'),save=value=>writeFile(path,JSON.stringify(value));
 await assert.rejects(verifyLayoutEvidence(web),'Missing clearance cannot activate');
 await writeFile(join(web,'payload.json'),JSON.stringify(metadata));await save(proof);await verifyLayoutEvidence(web);
 for(const change of [value=>{value.nativeZoom=false;},value=>{value.artifact.validationRunId=randomUUID();},value=>{value.artifact.gateSha256=randomUUID();},value=>{value.artifact.version=randomUUID();},value=>{value.artifact.sourceRevision=randomUUID();},value=>{value.cases.pop();},value=>{value.cases[0].coverage.menus=false;},value=>{value.cases[0].actualZoom=1;}]){
  const invalid=structuredClone(proof);change(invalid);await save(invalid);await assert.rejects(verifyLayoutEvidence(web));
 }
 await save(proof);
 await writeFile(join(web,'payload.json'),JSON.stringify({...metadata,status:'validating',validationRunId:randomUUID()}));
 await assert.rejects(verifyLayoutEvidence(web),'A failed rerun cannot reuse the previous success');
 await writeFile(join(web,'payload.json'),JSON.stringify(metadata));
 for(const path of [join(web,'next-runtime.tar.gz'),join(web,'.next/page.html'),join(directory,screenshot)]){
  const original=await readFile(path);await writeFile(path,'changed artifact');await assert.rejects(verifyLayoutEvidence(web));await writeFile(path,original);
 }
 await verifyLayoutEvidence(web);
 console.log('Release clearance accepts exact native validation and rejects missing, stale, simulated or incomplete evidence.');
}finally{await rm(web,{recursive:true,force:true});}
