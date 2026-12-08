import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {readFile,readdir,realpath,stat} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {isAbsolute,join} from 'node:path';
import {fileDigest} from './frontend-artifact.mjs';

const inputs=['app','rendering','public','scripts/build-web.mjs','deploy/web-source.mjs','deploy/frontend-artifact.mjs','package.json','package-lock.json','next.config.ts','tsconfig.json','postcss.config.mjs','eslint.urls.config.mjs'];

async function sourceFiles(root){
 const files=[];
 async function visit(path,ancestors=[]){
  if(path.split('/').includes('node_modules'))return;
  if(!existsSync(join(root,path)))return;
  const physical=await realpath(join(root,path));assert.ok(!ancestors.includes(physical),'Source directory contains a cycle');
  if((await stat(physical)).isDirectory())for(const name of await readdir(physical))await visit(path+'/'+name,[...ancestors,physical]);
  else files.push(path);
 }
 for(const input of inputs)await visit(input);
 return files.sort();
}

// Exports carry the exact checkout manifest; builds never infer a revision from a label.
export async function captureWebSource(directory){
 const root=await realpath(directory),files=await sourceFiles(root);let source;
 if(existsSync(join(root,'.git'))){
  const git=args=>execFileSync('git',['-C',root,...args],{encoding:'utf8'});
  assert.equal(await realpath(git(['rev-parse','--show-toplevel']).trim()),root);
  const tracked=git(['ls-files','-z','--',...inputs]).split('\0').filter(Boolean).sort();
  assert.ok(tracked.every(path=>files.includes(path)),'Tracked frontend input is missing');
  source={schema:1,sourceRevision:git(['rev-parse','HEAD']).trim(),sourceClean:git(['status','--porcelain','--untracked-files=all','--',...inputs]).trim()===''&&files.every(path=>tracked.includes(path)),files:await Promise.all(files.map(async path=>({path,sha256:await fileDigest(join(root,path))})))};
 }else source=JSON.parse(await readFile(join(root,'source-provenance.json'),'utf8'));
 assert.ok(source&&typeof source==='object'&&source.schema===1&&typeof source.sourceRevision==='string'&&typeof source.sourceClean==='boolean'&&Array.isArray(source.files)&&source.files.length>0,'Missing source provenance');
 for(const item of source.files){
  assert.ok(item&&typeof item==='object'&&typeof item.path==='string'&&!isAbsolute(item.path)&&!item.path.split('/').includes('..')&&typeof item.sha256==='string','Invalid source manifest');
 }
 assert.deepEqual(source.files.map(item=>item.path),files,'Source manifest does not cover the complete frontend inputs');
 const hash=createHash('sha256');
 for(const item of source.files){
  assert.equal(await fileDigest(join(root,item.path)),item.sha256,'Source export changed after preparation');hash.update(item.path+'\0'+item.sha256+'\n');
 }
 return {...source,inputDigest:hash.digest('hex')};
}
