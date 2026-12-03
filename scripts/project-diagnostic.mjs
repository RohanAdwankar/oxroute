import {readFile,realpath} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';

// Self-contained for native orchestration runtimes without Node or browser globals.
export function projectDiagnostic(raw,select,{bytes,items}) {
 if(typeof select!=='function'||!Number.isSafeInteger(bytes)||bytes<1||!Number.isSafeInteger(items)||items<1)throw Error('Invalid diagnostic budget');
 const serialized=JSON.stringify(select(raw));
 if(serialized===undefined)throw Error('Diagnostic selection is not serializable');
 const pending=[JSON.parse(serialized)];
 while(pending.length){
  const value=pending.pop();
  if(value&&typeof value==='object'){
   const values=Object.values(value);
   if(values.length>items)throw Error('Diagnostic collection exceeds budget');
   pending.push(...values);
  }
 }
 let size=0;
 for(const character of serialized){const point=character.codePointAt(0);size+=point<128?1:point<2048?2:point<65536?3:4;}
 if(size>bytes)throw Error('Diagnostic emission exceeds budget');
 return serialized;
}

// Internal diagnostics: node scripts/project-diagnostic.mjs FILE JQ_FILTER [BYTES] [ITEMS]
const invoked=process.argv[1]?await realpath(process.argv[1]).catch(()=>null):null;
if(invoked&&pathToFileURL(invoked).href===import.meta.url)try {
 const [file,filter,bytes='8192',items='30',...extra]=process.argv.slice(2);
 const budget=Number(bytes),limit=Number(items);
 if(!file||!filter||extra.length||!Number.isSafeInteger(budget)||budget<1||!Number.isSafeInteger(limit)||limit<1)throw Error();
 const source=await readFile(file);
 JSON.parse(source);
 const result=spawnSync('jq',['-c',filter],{input:source,maxBuffer:budget+1});
 if(result.error||result.status!==0||result.stdout.length>budget)throw Error();
 const records=result.stdout.toString('utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
 // Array framing adds at most two bytes to the already byte-checked JSON lines.
 projectDiagnostic(records,value=>value,{bytes:budget+2,items:limit});
 process.stdout.write(result.stdout);
} catch {
 process.stderr.write('Diagnostic withheld: check input, selector, collection limit and aggregate byte budget.\n');
 process.exitCode=1;
}
