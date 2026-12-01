import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,stat,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {runDiagnostic} from '../scripts/run-diagnostic.mjs';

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
 console.log('Private checked-file execution preserves module modes, exact program bytes, syntax-before-effects, exit status and bounded output without interrupting mutations.');
} finally {await rm(root,{recursive:true,force:true});}
