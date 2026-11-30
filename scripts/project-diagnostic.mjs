import {readFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';

// Internal diagnostics: node scripts/project-diagnostic.mjs FILE JQ_FILTER [BYTES] [ITEMS]
try {
 const [file,filter,bytes='8192',items='30',...extra]=process.argv.slice(2);
 const budget=Number(bytes),limit=Number(items);
 if(!file||!filter||extra.length||!Number.isSafeInteger(budget)||budget<1||!Number.isSafeInteger(limit)||limit<1)throw Error();
 const source=await readFile(file);
 JSON.parse(source);
 const result=spawnSync('jq',['-c',filter],{input:source,maxBuffer:budget+1});
 if(result.error||result.status!==0||result.stdout.length>budget)throw Error();
 const records=result.stdout.toString('utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
 const pending=[records];
 while(pending.length){
  const value=pending.pop();
  if(value&&typeof value==='object'){
   const values=Object.values(value);
   if(values.length>limit)throw Error();
   pending.push(...values);
  }
 }
 process.stdout.write(result.stdout);
} catch {
 process.stderr.write('Diagnostic withheld: check input, selector, collection limit and aggregate byte budget.\n');
 process.exitCode=1;
}
