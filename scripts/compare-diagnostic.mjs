import {readFile,realpath} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {projectDiagnostic} from './project-diagnostic.mjs';

function select(value,path){
 for(const key of path){
  if(value===null||typeof value!=='object'||!Object.hasOwn(value,key))throw Error('Missing selected field');
  value=value[key];
 }
 return value;
}
function canonical(value){
 if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
 if(value!==null&&typeof value==='object')return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
 if(value===null||typeof value==='string'||typeof value==='boolean'||typeof value==='number'&&Number.isFinite(value))return JSON.stringify(value);
 throw Error('Expected a JSON value');
}

// Select collections, identities and complete comparison values with explicit JSON paths.
export function compareDiagnostic(expected,actual,spec,{bytes=8192,items=30}={}){
 if(!Number.isSafeInteger(bytes)||bytes<1||!Number.isSafeInteger(items)||items<1)throw Error('Invalid comparison budget');
 for(const side of ['expected','actual'])for(const field of ['records','identity','value']){
  const path=spec?.[side]?.[field];
  if(!Array.isArray(path)||path.some(key=>typeof key!=='string'&&!(Number.isSafeInteger(key)&&key>=0)))throw Error('Expected explicit selector paths');
 }
 const index=(input,selectors)=>{
  const records=select(input,selectors.records);if(!Array.isArray(records))throw Error('Expected a record collection');
  const indexed=new Map();
  for(const record of records){
   const identity=select(record,selectors.identity),key=canonical(identity);
   if(indexed.has(key))throw Error('Duplicate selected identity');
   indexed.set(key,{identity,value:canonical(select(record,selectors.value))});
  }
  return indexed;
 };
 const left=index(expected,spec.expected),right=index(actual,spec.actual);
 const counts={expected:left.size,actual:right.size,matched:0,missing:0,unexpected:0,changed:0},differences=[];
 const add=(kind,identity)=>{counts[kind]++;if(differences.length<items)differences.push({kind,identity});};
 for(const [key,record] of left){
  if(!right.has(key))add('missing',record.identity);
  else if(record.value!==right.get(key).value)add('changed',record.identity);
  else counts.matched++;
 }
 for(const [key,record] of right)if(!left.has(key))add('unexpected',record.identity);
 return projectDiagnostic(null,()=>({equal:!counts.missing&&!counts.unexpected&&!counts.changed,counts,differences}),{bytes,items});
}

// Internal file diagnostic; it performs no source or application mutations.
const invoked=process.argv[1]?await realpath(process.argv[1]).catch(()=>null):null;
if(invoked&&pathToFileURL(invoked).href===import.meta.url)try{
 const [expected,actual,spec,bytes='8192',items='30',...extra]=process.argv.slice(2);
 if(!expected||!actual||!spec||extra.length)throw Error('Expected three input files');
 const inputs=await Promise.all([expected,actual,spec].map(async path=>JSON.parse(await readFile(path,'utf8'))));
 const result=compareDiagnostic(...inputs,{bytes:Number(bytes),items:Number(items)});
 process.stdout.write(result);process.exitCode=JSON.parse(result).equal?0:1;
}catch{
 process.stderr.write('Comparison withheld: check JSON inputs, selector paths, unique identities and output budgets.\n');process.exitCode=2;
}
