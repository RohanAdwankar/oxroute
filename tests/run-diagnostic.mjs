import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,stat,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {runDiagnostic} from '../scripts/run-diagnostic.mjs';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root=await mkdtemp(join(tmpdir(),'diagnostic-execution-'));
const budgets={programBytes:8000,outputBytes:100};
try {
 const marker=join(root,'effect'),bad=join(root,'bad.mjs');
 await writeFile(bad,`import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(marker)},'changed');const = ;`);
 let receipt=await runDiagnostic(bad,root,budgets);
 assert.notEqual(receipt.check.exitCode,0);assert.equal(receipt.execution,null);
 await assert.rejects(stat(marker));
 const module=join(root,'input.mjs');
 await writeFile(module,`import {readFile,writeFile} from 'node:fs/promises';await writeFile(${JSON.stringify(marker)},await readFile(new URL(import.meta.url)));console.log(import.meta.url);`);
 receipt=await runDiagnostic(module,root,{...budgets,outputBytes:2000});
 assert.equal(receipt.check.exitCode,0);assert.equal(receipt.execution.exitCode,0);
 const executed=await readFile(marker);assert.equal(createHash('sha256').update(executed).digest('hex'),receipt.sha256);
 assert.deepEqual(await readFile(receipt.snapshot),executed);
 assert.equal((await stat(receipt.snapshot)).mode&0o777,0o400);
 assert.equal((await stat(join(receipt.snapshot,'..'))).mode&0o777,0o700);
 const common=join(root,'input.cjs');await writeFile(common,`const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(marker)},'once');console.log('ready');`);
 receipt=await runDiagnostic(common,root,budgets);assert.equal(receipt.execution.exitCode,0);assert.equal(receipt.execution.outputComplete,true);
 assert.equal(await readFile(marker,'utf8'),'once');
 await writeFile(module,`import {writeFileSync} from 'node:fs';console.log('private-data'.repeat(2000));writeFileSync(${JSON.stringify(marker)},'finished');`);
 receipt=await runDiagnostic(module,root,budgets);assert.equal(receipt.execution.exitCode,0);assert.equal(receipt.execution.outputComplete,false);
 assert.equal(await readFile(marker,'utf8'),'finished');
 let captured=0;for(const path of receipt.execution.logs)captured+=(await stat(path)).size;
 assert.equal(captured,budgets.outputBytes);
 await writeFile(common,`process.exit(7)`);receipt=await runDiagnostic(common,root,budgets);assert.equal(receipt.execution.exitCode,7);
 await assert.rejects(runDiagnostic(module,root,{...budgets,programBytes:1}));
 const shell=join(root,'input.sh');await rm(marker);
 await writeFile(shell,`printf changed > '${marker}'; if`);
 receipt=await runDiagnostic(shell,root,budgets);assert.notEqual(receipt.check.exitCode,0);assert.equal(receipt.execution,null);await assert.rejects(stat(marker));
 const payload={metadata:{message:'private-data'.repeat(3000)},records:Array.from({length:30},()=>({state:'ready',detail:'private-data'.repeat(100)}))};
 const server=createServer((request,response)=>{response.setHeader('content-type','application/json');response.end(JSON.stringify(payload));});
 await new Promise(done=>server.listen(0,'127.0.0.1',done));
 try {
  const url=`http://127.0.0.1:${server.address().port}`,body=join(root,'response.json');
  const projector=fileURLToPath(new URL('../scripts/project-diagnostic.mjs',import.meta.url));
  await writeFile(shell,`set -e
umask 077
status=$(curl --silent --show-error -o '${body}' -w '%{http_code}' '${url}')
test "$status" = 200
'${process.execPath}' '${projector}' '${body}' '.records[:1]|map({state})' 1000 10
`);
  receipt=await runDiagnostic(shell,root,{...budgets,outputBytes:1000});
  assert.equal(receipt.execution.exitCode,0);assert.equal(receipt.execution.outputComplete,true);
  assert.deepEqual(JSON.parse(await readFile(receipt.execution.logs[0],'utf8')),[{state:'ready'}]);
  assert.deepEqual(JSON.parse(await readFile(body,'utf8')),payload);
  await writeFile(shell,`curl --silent --show-error '${url}'`);
  const runner=fileURLToPath(new URL('../scripts/run-diagnostic.mjs',import.meta.url));
  const result=await new Promise((done,reject)=>{
   const child=spawn(process.execPath,[runner,shell,root,'8000','100'],{stdio:['ignore','pipe','pipe']});let stdout='',stderr='';
   child.stdout.on('data',data=>stdout+=data);child.stderr.on('data',data=>stderr+=data);child.on('error',reject);child.on('close',code=>done({code,stdout,stderr}));
  });
  assert.equal(result.code,0);assert.equal(JSON.parse(result.stdout).outputComplete,false);
  assert.ok(!result.stdout.includes('private-data'));assert.equal(result.stderr,'');
 } finally {await new Promise(done=>server.close(done));}

 console.log('Private checked-file execution preserves module modes, exact program bytes, syntax-before-effects, exit status and bounded output without interrupting mutations.');
} finally {await rm(root,{recursive:true,force:true});}
