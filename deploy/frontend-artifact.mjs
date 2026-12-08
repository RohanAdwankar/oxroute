import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {readdir} from 'node:fs/promises';
import {join} from 'node:path';

export async function fileDigest(path){
 const hash=createHash('sha256');for await(const block of createReadStream(path))hash.update(block);return hash.digest('hex');
}

export async function payloadDigest(root){
 const hash=createHash('sha256');
 async function visit(relative){
  for(const entry of (await readdir(join(root,relative),{withFileTypes:true})).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)){
   const path=join(relative,entry.name);if(path==='cache')continue;
   if(entry.isDirectory())await visit(path);
   else{assert.ok(entry.isFile(),'Unexpected compiled payload entry');hash.update(path+'\0'+await fileDigest(join(root,path))+'\n');}
  }
 }
 await visit('');return hash.digest('hex');
}

