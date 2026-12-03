import {readFile,realpath} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {isAbsolute,relative,resolve,sep} from 'node:path';
import {pathToFileURL} from 'node:url';

// Archived build trees must resolve their declared packages within the configured bundler root.
// This read-only check applies to artifact assembly; ordinary workspace layouts remain supported.
export async function verifyBuildInputs(root,packages){
 const boundary=await realpath(root),inside=path=>{const name=relative(boundary,path);return !isAbsolute(name)&&name!=='..'&&!name.startsWith('..'+sep);};
 let dependencies=0;
 for(const directory of packages){
  const manifest=resolve(boundary,directory,'package.json');
  if(!inside(await realpath(manifest)))throw Error('Build package is outside the configured root');
  const definition=JSON.parse(await readFile(manifest,'utf8')),require=createRequire(manifest);
  for(const name of Object.keys(definition.dependencies??{})){
   const entry=await realpath(require.resolve(name));
   if(!inside(entry))throw Error(`Build dependency escapes the configured root: ${name}`);
   dependencies++;
  }
 }
 return {packageRoots:packages.length,dependencies,resolutionVerified:true};
}
const invoked=process.argv[1]?await realpath(process.argv[1]).catch(()=>null):null;
if(invoked&&pathToFileURL(invoked).href===import.meta.url){
 const [root,...packages]=process.argv.slice(2);
 if(!root||!packages.length)throw Error('Artifact root and package directories are required');
 console.log(JSON.stringify(await verifyBuildInputs(root,packages)));
}
