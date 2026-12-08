import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {existsSync} from 'node:fs';
import {readdir,readFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';

export async function availableMemory(){
 let available=Number((await readFile('/proc/meminfo','utf8')).match(/MemAvailable:\s+(\d+)/)[1])*1024;
 const entry=(await readFile('/proc/self/cgroup','utf8')).split('\n').find(line=>line.startsWith('0::'));assert.ok(entry,'Unified resource limits are unavailable');
 const root='/sys/fs/cgroup';let group=join(root,entry.slice(3));
 assert.ok(group===root||group.startsWith(root+'/'),'Resource hierarchy is outside the mounted controller');
 for(;;){
  const path=join(group,'memory.max');
  if(existsSync(path)){const limit=(await readFile(path,'utf8')).trim();if(limit!=='max')available=Math.min(available,Number(limit)-Number(await readFile(join(group,'memory.current'),'utf8')));}
  if(group===root)break;group=dirname(group);
 }
 return available;
}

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
