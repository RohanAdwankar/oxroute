import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {homedir,tmpdir} from 'node:os';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {captureWebSource} from '../deploy/web-source.mjs';
import {fileDigest} from '../deploy/layout-evidence.mjs';

const root=await mkdtemp(join(tmpdir(),'web-source-'));
try{
 await mkdir(join(root,'app'));const input=join(root,'app/page.tsx');
 await writeFile(input,'export const value=7;');
 const manifest={schema:1,sourceRevision:randomUUID(),sourceClean:true,files:[{path:'app/page.tsx',sha256:await fileDigest(input)}]};
 await writeFile(join(root,'source-provenance.json'),JSON.stringify(manifest));
 const source=await captureWebSource(root);assert.equal(source.sourceRevision,manifest.sourceRevision);
 await writeFile(input,'export const value=11;');await assert.rejects(captureWebSource(root));
 await writeFile(input,'export const value=7;');
 await writeFile(join(root,'app/added.tsx'),'export const extra=1;');await assert.rejects(captureWebSource(root));await rm(join(root,'app/added.tsx'));
 await mkdir(join(root,'.next'));await writeFile(join(root,'.next/oxroute-source.json'),JSON.stringify(source));
 const archive=join(root,'build.tar.gz');await writeFile(archive+'.json',JSON.stringify({status:'passed'}));
 const result=spawnSync(process.execPath,[fileURLToPath(new URL('../deploy/package-web-runtime.mjs',import.meta.url)),root,archive,randomUUID()],{encoding:'utf8'});
 assert.notEqual(result.status,0);assert.equal(JSON.parse(await readFile(archive+'.json','utf8')).status,'preparing','A wrong revision invalidates an older clearance before packaging');
 console.log('Exported source hashes reject changed inputs and compiled revision mismatches invalidate old clearance.');
}finally{await rm(root,{recursive:true,force:true});}

const checkout=await mkdtemp(join(homedir(),'workspace','.source-identity-'));
try{
 const git=args=>execFileSync('git',['-C',checkout,...args],{stdio:'ignore'});
 await mkdir(join(checkout,'app'));await writeFile(join(checkout,'app/page.tsx'),'export {value} from "./context";');
 git(['init','-q']);git(['add','app/page.tsx']);git(['-c','user.name=Validation Role','-c','user.email=validation@example.invalid','commit','-qm','Capture source inputs']);
 await writeFile(join(checkout,'app/context.tsx'),'export const value=7;');
 const before=await captureWebSource(checkout);assert.equal(before.sourceClean,false);assert.ok(before.files.some(item=>item.path==='app/context.tsx'));
 await writeFile(join(checkout,'app/context.tsx'),'export const value=11;');assert.notEqual((await captureWebSource(checkout)).inputDigest,before.inputDigest);
 git(['add','app/context.tsx']);git(['-c','user.name=Validation Role','-c','user.email=validation@example.invalid','commit','-qm','Track complete source']);assert.equal((await captureWebSource(checkout)).sourceClean,true);
 console.log('Imported untracked source participates in the digest and cannot become release-clean until tracked.');
}finally{await rm(checkout,{recursive:true,force:true});}
