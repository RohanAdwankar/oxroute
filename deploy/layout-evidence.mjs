import {fileDigest,payloadDigest} from './frontend-artifact.mjs';
export {fileDigest,payloadDigest} from './frontend-artifact.mjs';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {basename,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';

export async function gateIdentity(){
 const path=new URL('./layout-gate.json',import.meta.url),contract=JSON.parse(await readFile(path,'utf8'));
 assert.equal(contract.helperSha256,await fileDigest(fileURLToPath(import.meta.url)),'Layout gate helper differs from its maintained contract');
 assert.equal(contract.artifactSha256,await fileDigest(fileURLToPath(new URL('./frontend-artifact.mjs',import.meta.url))),'Artifact verifier differs from its maintained contract');
 return {contract,sha256:await fileDigest(fileURLToPath(path))};
}

export async function verifyLayoutEvidence(web){
 const metadata=JSON.parse(await readFile(join(web,'payload.json'),'utf8'));
 assert.equal(metadata.status,'passed');assert.equal(basename(metadata.validationRunId),metadata.validationRunId);assert.ok(metadata.validationRunId!=='.'&&metadata.validationRunId!=='..'&&metadata.validationRunId.length>0);
 assert.equal(metadata.layoutEvidence,`layout-validation/${metadata.validationRunId}/result.json`);
 const proof=JSON.parse(await readFile(join(web,metadata.layoutEvidence),'utf8'));
 assert.equal(proof.status,'passed');assert.equal(proof.nativeZoom,true);
 assert.equal(proof.artifact.validationRunId,metadata.validationRunId,'Clearance belongs to a different validation attempt');
 assert.equal(proof.artifact.gateSha256,(await gateIdentity()).sha256,'Clearance uses a different maintained gate');
 assert.equal(proof.artifact.version,(await readFile(join(web,'.next/BUILD_ID'),'utf8')).trim());
 assert.equal(proof.artifact.sourceRevision,(await readFile(join(web,'REVISION'),'utf8')).trim());
 assert.equal(proof.artifact.payloadSha256,await fileDigest(join(web,'next-runtime.tar.gz')));
 assert.equal(proof.artifact.payloadTreeSha256,await payloadDigest(join(web,'.next')));
 assert.ok(Array.isArray(proof.cases));
 for(const width of [1280,390])for(const zoom of [.8,1,1.25])assert.ok(proof.cases.some(item=>item.width===width&&item.zoom===zoom&&item.scale===100),'Missing desktop/narrow zoom coverage');
 assert.ok(proof.cases.some(item=>item.zoom>=2&&item.scale<100),'Missing compact-text native-zoom coverage');
 for(const item of proof.cases){
  for(const field of ['width','zoom','scale','actualZoom'])assert.ok(Number.isFinite(item[field])&&item[field]>0,'Invalid native zoom case');
  assert.ok(Math.abs(item.actualZoom-item.zoom)<1e-9,'Browser zoom was not applied');
  for(const control of ['panes','scroll','composer','menus','resize','reload'])assert.equal(item.coverage[control],true,'Missing workflow coverage');
  assert.equal(basename(item.screenshot),item.screenshot);
  assert.equal(item.screenshotSha256,await fileDigest(join(web,dirname(metadata.layoutEvidence),item.screenshot)));
 }
 return proof;
}
