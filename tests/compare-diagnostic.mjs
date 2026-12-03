import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {compareDiagnostic} from '../scripts/compare-diagnostic.mjs';

const spec={expected:{records:['rows'],identity:['key'],value:['body']},actual:{records:['data','records'],identity:['identity'],value:['payload']}};
const compare=(left,right,options)=>JSON.parse(compareDiagnostic({rows:left},{data:{records:right}},spec,options));
for(const identities of [['alpha','beta'],[0,false],[{a:1,b:2},['x','y']]]){
 const body=JSON.parse('{"b":[1,{"d":false,"c":null}],"a":{"__proto__":"retained","z":0}}');
 const reordered=JSON.parse('{"a":{"z":0,"__proto__":"retained"},"b":[1,{"c":null,"d":false}]}');
 const orderIdentity=value=>value&&!Array.isArray(value)&&typeof value==='object'?Object.fromEntries(Object.entries(value).reverse()):value;
 const left=identities.map(key=>({key,body:structuredClone(body)})),right=identities.map(value=>({identity:orderIdentity(value),payload:structuredClone(reordered)})).reverse();
 assert.equal(compare(left,right).equal,true,'Identity joins and nested object comparison ignore map and collection insertion order');
 const changed=structuredClone(right);changed[0].payload.b.reverse();
 assert.equal(compare(left,changed).counts.changed,1,'Selected payload arrays retain their order');
 assert.equal(compare(left,right.slice(1)).counts.missing,1);
 assert.equal(compare(left.slice(1),right).counts.unexpected,1);
}
assert.equal(compare([{key:1,body:null}],[{identity:'1',payload:null}]).equal,false,'Identity types remain distinct');
assert.equal(compare([{key:1,body:null}],[{identity:1,payload:false}]).counts.changed,1);
assert.equal(compare([],[]).equal,true);
assert.equal(compare([{key:1,body:{a:1}}],[{identity:1,payload:{a:1,b:2}}]).counts.changed,1,'Every selected payload field participates');
assert.throws(()=>compare([{key:1,body:null}],[{identity:1}]),/Missing selected field/);
assert.throws(()=>compare([{key:1,body:null},{key:1,body:false}],[]),/Duplicate/);
assert.throws(()=>compare([],[{identity:1,payload:null},{identity:1,payload:false}]),/Duplicate/);
for(const value of [null,false,1,'value',{}])assert.throws(()=>compareDiagnostic({rows:value},{data:{records:[]}},spec),/record collection/);
assert.throws(()=>compareDiagnostic({rows:[]},{data:{records:[]}},{}),/selector paths/);
const many=Array.from({length:50},(_,key)=>({key,body:key}));
const bounded=compare(many,[],{bytes:1500,items:8});assert.equal(bounded.counts.missing,50);assert.equal(bounded.differences.length,8);
assert.throws(()=>compare([{key:'λ'.repeat(200),body:null}],[],{bytes:200,items:8}),/budget/);
const directory=await mkdtemp(join(tmpdir(),'semantic-comparison-'));
try{
 const files=['expected.json','actual.json','selection.json'].map(name=>join(directory,name));
 const save=values=>Promise.all(values.map((value,i)=>writeFile(files[i],JSON.stringify(value))));
 const run=(bytes='8192')=>spawnSync(process.execPath,['scripts/compare-diagnostic.mjs',...files,bytes],{encoding:'utf8'});
 assert.equal(spawnSync(process.execPath,['--check','scripts/compare-diagnostic.mjs']).status,0,'Syntax validation is separate from comparison');
 await save([{rows:[{key:'local',body:{a:1,b:2}}]},{data:{records:[{identity:'local',payload:{b:2,a:1}}]}},spec]);
 let result=run();assert.equal(result.status,0);assert.equal(JSON.parse(result.stdout).equal,true);
 await save([{rows:[{key:'local',body:[1,2]}]},{data:{records:[{identity:'local',payload:[2,1]}]}},spec]);
 result=run();assert.equal(result.status,1);assert.equal(JSON.parse(result.stdout).counts.changed,1);
 for(const invalid of [null,{expected:{records:'rows'}},spec]){
  await save([{rows:invalid===spec?[{key:'private-value'.repeat(100),body:0}]:[]},{data:{records:[]}},invalid]);
  result=run('160');assert.equal(result.status,2);assert.equal(result.stdout,'');assert.ok(!result.stderr.includes('private-value'));
 }
 await writeFile(files[2],'{');result=run();assert.equal(result.status,2);assert.equal(result.stdout,'');
 assert.equal(await readFile(files[2],'utf8'),'{','Comparison never mutates its inputs');
}finally{await rm(directory,{recursive:true,force:true});}
console.log('Semantic JSON comparison passed identity joins, unordered objects, ordered arrays, exact values, shape/duplicate rejection, bounded output and read-only file execution.');
