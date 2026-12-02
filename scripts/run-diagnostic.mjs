import {mkdir,mkdtemp,readFile,writeFile,stat,realpath} from 'node:fs/promises';
import {openSync,writeSync,closeSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {extname,join,resolve,basename,dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {projectDiagnostic} from './project-diagnostic.mjs';

export async function runDiagnostic(file,directory,{programBytes,outputBytes}) {
 for(const budget of [programBytes,outputBytes])if(!Number.isSafeInteger(budget)||budget<1)throw Error('Invalid execution budget');
 const extension=extname(file);
 const runtime=extension==='.sh'?'/bin/bash':process.execPath;
 const checkFlag=extension==='.sh'?'-n':'--check';
 if(!['.mjs','.cjs','.sh'].includes(extension))throw Error('Choose explicit .mjs, .cjs or .sh runtime mode');
 if((await stat(file)).size>programBytes)throw Error('Program exceeds budget');
 const program=await readFile(file);
 if(program.length>programBytes)throw Error('Program exceeds budget');
 await mkdir(directory,{recursive:true,mode:0o700});
 const root=await mkdtemp(join(resolve(directory),'execution-'));
 const snapshot=join(root,'program'+extension);
 await writeFile(snapshot,program,{mode:0o400,flag:'wx'});
 const digest=buffer=>createHash('sha256').update(buffer).digest('hex');
 const identity=digest(program);
 const run=async(stage,args)=>{
  const paths=['stdout','stderr'].map(stream=>join(root,stage+'.'+stream));
  const handles=paths.map(path=>openSync(path,'wx',0o600));
  let captured=0,total=0;
  try {
   return await new Promise((done,reject)=>{
    const child=spawn(runtime,args,{stdio:['ignore','pipe','pipe']});
    [child.stdout,child.stderr].forEach((stream,index)=>stream.on('data',chunk=>{
     total+=chunk.length;
     const keep=Math.min(chunk.length,outputBytes-captured);
     if(keep>0){writeSync(handles[index],chunk,0,keep);captured+=keep;}
    }));
    child.once('error',reject);
    child.once('close',(exitCode,signal)=>done({exitCode,signal,outputComplete:total<=outputBytes,bytesObserved:total,logs:paths}));
   });
  } finally {handles.forEach(handle=>closeSync(handle));}
 };
 const check=await run('check',[checkFlag,snapshot]);
 const receipt={snapshot,sha256:identity,runtime,module:extension,check,execution:null};
 if(check.exitCode===0){
  if(digest(await readFile(snapshot))!==identity)throw Error('Checked program changed');
  receipt.execution=await run('execution',[snapshot]);
 }
 await writeFile(join(root,'receipt.json'),JSON.stringify(receipt),{mode:0o600,flag:'wx'});
 return receipt;
}

if(process.argv[1]&&pathToFileURL(await realpath(process.argv[1])).href===import.meta.url)try {
 const [file,directory,programBytes,outputBytes,...extra]=process.argv.slice(2);
 if(!file||!directory||extra.length)throw Error('Expected program, private directory and byte budgets');
 const receipt=await runDiagnostic(file,directory,{programBytes:Number(programBytes),outputBytes:Number(outputBytes)});
 console.log(projectDiagnostic(receipt,value=>({receiptDirectory:basename(dirname(value.snapshot)),checkExitCode:value.check.exitCode,executed:value.execution!==null,executionExitCode:value.execution?.exitCode??null,signal:value.execution?.signal??value.check.signal,outputComplete:(value.execution??value.check).outputComplete}),{bytes:1000,items:10}));
 process.exitCode=(receipt.execution??receipt.check).exitCode??1;
} catch {
 console.error('Diagnostic execution failed; inspect the private program and execution directory.');
 process.exitCode=1;
}
