import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat,readdir,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';

const [source,archive,revision]=process.argv.slice(2);
assert.ok(source&&archive&&revision,'Expected compiled source, archive and revision');
let payloadBytes=4096,files=0;
async function inspect(path){
  if(path===join(source,'.next/cache'))return;
  const stat=await lstat(path);assert.ok(stat.isFile()||stat.isDirectory(),'Unexpected frontend payload entry');
  payloadBytes+=stat.isFile()?Math.ceil(stat.size/4096)*4096:4096;
  if(stat.isDirectory()){for(const entry of await readdir(path))await inspect(join(path,entry));}else files++;
}
await inspect(join(source,'.next'));
const result=spawnSync('tar',['-I','gzip -1','--hard-dereference','-C',source,'--exclude=.next/cache','-cf',resolve(archive),'.next'],{stdio:'inherit'});
assert.equal(result.status,0,'Frontend payload archive failed');
const hash=createHash('sha256');for await(const block of createReadStream(archive))hash.update(block);
const metadata={version:(await readFile(join(source,'.next/BUILD_ID'),'utf8')).trim(),sourceRevision:revision,payloadSha256:hash.digest('hex'),payloadBytes,files};
await writeFile(archive+'.json',JSON.stringify(metadata,null,2)+'\n');
process.stdout.write(JSON.stringify(metadata)+'\n');
