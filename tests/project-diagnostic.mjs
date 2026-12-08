import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {projectDiagnostic} from '../scripts/project-diagnostic.mjs';
import {mkdtemp,writeFile,rm,symlink,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';

const program=['project-diagnostic','compare-diagnostic','build-inputs'].map(name=>`await import(${JSON.stringify(new URL('../scripts/'+name+'.mjs',import.meta.url).href)});`).join('\n');
const syntax=spawnSync(process.execPath,['--check','--input-type=module','-'],{input:program,encoding:'utf8'});assert.equal(syntax.status,0,syntax.stderr);
const imported=spawnSync(process.execPath,['--input-type=module','-'],{input:program,encoding:'utf8'});assert.equal(imported.status,0,imported.stderr);assert.equal(imported.stdout,'','Imports from a non-file entry never run script commands');

// Exercise the same function in Node and a restricted caller without encoding globals.
const recipes=(await readFile(new URL('../scripts/diagnostic-output.md',import.meta.url),'utf8')).split('```js\n').slice(1).map(part=>part.split('```')[0]).filter(part=>part.includes('const shape = projectDiagnostic(raw'));
assert.equal(recipes.length,1,'The maintained schema probe recipe is unambiguous');
const recipeSyntax=spawnSync(process.execPath,['--check','--input-type=module','-'],{input:recipes[0],encoding:'utf8'});assert.equal(recipeSyntax.status,0,recipeSyntax.stderr);
for(const project of [projectDiagnostic,runInNewContext(`(${projectDiagnostic.toString()})`)]){
 const mixed={text:'sample',list:[1,2],empty:null,record:{first:1}};
 for(const [value,expected]of [[undefined,{type:'undefined'}],[null,{type:'null'}],[true,{type:'boolean'}],[7,{type:'number'}],['λ'.repeat(40),{type:'string',length:40}],[[1,2],{type:'array',count:2}],[mixed,{type:'object',count:4}]]){
  const emitted=[];runInNewContext(recipes[0],{raw:{structuredContent:value,content:value},projectDiagnostic:project,text:output=>emitted.push(output)});
  assert.equal(emitted.length,1);const result=JSON.parse(emitted[0]);assert.deepEqual(result,{structured:expected,content:expected},'Schema probes preserve actual value types without enumerating scalars');
  if(expected.type!=='object'){
   const outer=[];runInNewContext(recipes[0],{raw:value,projectDiagnostic:project,text:output=>outer.push(output)});
   assert.equal(outer.length,1);assert.deepEqual(JSON.parse(outer[0]),{envelope:expected},'Each independently returned envelope is classified before field access');
  }
 }
 for(const [structured,type]of [[{},'undefined'],[{structuredContent:null},'null']]){
  const optional=[];runInNewContext(recipes[0],{raw:{...structured,content:[{type:'text',text:'retained'}]},projectDiagnostic:project,text:output=>optional.push(output)});
  assert.deepEqual(JSON.parse(optional[0]),{structured:{type},content:{type:'array',count:1}},'Optional structured data never hides the available rendered representation');
 }
 const emitted=[];runInNewContext(recipes[0],{raw:{structuredContent:mixed.text,content:mixed.list},projectDiagnostic:project,text:output=>emitted.push(output)});
 assert.deepEqual(JSON.parse(emitted[0]),{structured:{type:'string',length:mixed.text.length},content:{type:'array',count:2}},'Each selected nested value is inspected independently');
 const raw={content:[{text:'ok'}],structuredContent:{rows:Array.from({length:40},(_,id)=>({id,detail:'private-value'.repeat(200)}))}};
 const budget={bytes:100,items:5};
 assert.throws(()=>project(raw,value=>value.structuredContent,budget));
 assert.deepEqual(JSON.parse(project(raw,value=>({count:value.structuredContent.rows.length}),budget)),{count:40});
 assert.throws(()=>project(raw,value=>({content:value.content,structuredContent:value.structuredContent}),budget));
 assert.throws(()=>project({},()=>({a:1,b:2}),{bytes:100,items:1}));
 for(const value of ['λ','😀','\ud800']){
  const size=Buffer.byteLength(JSON.stringify(value));
  assert.equal(project(value,value=>value,{bytes:size,items:1}),JSON.stringify(value));
  assert.throws(()=>project(value,value=>value,{bytes:size-1,items:1}));
 }
 const blocks=[{text:'α'.repeat(20)},{text:'β'.repeat(20)}];
 assert.throws(()=>project(blocks,value=>value,{bytes:70,items:4}));
 assert.throws(()=>project(raw,undefined,budget));
 const cyclic={};cyclic.self=cyclic;assert.throws(()=>project(cyclic,value=>value,budget));
}

const directory=await mkdtemp(join(tmpdir(),'diagnostic-projection-'));
try {
 const file=join(directory,'input.json');
 const run=(selector,bytes=1024,items=10)=>spawnSync(process.execPath,['scripts/project-diagnostic.mjs',file,selector,String(bytes),String(items)],{encoding:'utf8'});
 const withheld=result=>{assert.equal(result.status,1);assert.equal(result.stdout,'');assert.ok(!result.stderr.includes('private-value'));};
 await writeFile(file,JSON.stringify({selected:{text:'ready'},siblings:Object.fromEntries(Array.from({length:100},(_,i)=>[i,'private-value']))}));
 let result=run('.selected');assert.equal(result.status,0);assert.deepEqual(JSON.parse(result.stdout),{text:'ready'});
 const alias=join(directory,'project.mjs');await symlink(resolve('scripts/project-diagnostic.mjs'),alias);
 const aliased=spawnSync(process.execPath,[alias,file,'.selected','1024','10'],{encoding:'utf8'});assert.equal(aliased.status,0);assert.deepEqual(JSON.parse(aliased.stdout),{text:'ready'});
 withheld(run('.')); // Unselected sibling maps cannot leak through output truncation.
 await writeFile(file,JSON.stringify({content:[{text:'private-value'.repeat(100)}],structuredContent:{state:'ready'}}));
 result=run('.structuredContent');assert.equal(result.status,0);assert.deepEqual(JSON.parse(result.stdout),{state:'ready'});
 await writeFile(file,JSON.stringify({groups:{a:[1,2,3],b:[4]}}));
 withheld(run('.groups',1024,1));withheld(run('.groups.a',1024,2));
 result=run('.groups.a[:2]',1024,2);assert.equal(result.status,0);assert.deepEqual(JSON.parse(result.stdout),[1,2]);
 await writeFile(file,JSON.stringify({first:'λ'.repeat(12),second:'λ'.repeat(12)}));
 assert.equal(run('.first',40).status,0);withheld(run('.first,.second',40));withheld(run('.first,.second',1024,1));
 await writeFile(file,JSON.stringify([{path:'source.txt',line:4,text:'private-value'.repeat(3000)}]));
 withheld(run('.'));result=run('map({path,line})');assert.equal(result.status,0);assert.deepEqual(JSON.parse(result.stdout),[{path:'source.txt',line:4}]);
 await writeFile(file,'{"invalid":');withheld(run('.'));
 await writeFile(file,'{"selected":true}');withheld(run('error("private-value")'));
 console.log('Diagnostic projection passed selection, sibling-map isolation, nested cardinality, aggregate UTF-8 bytes, multi-output and no-partial-output checks.');
} finally {await rm(directory,{recursive:true,force:true});}

// Exercise the maintained recipe against interchangeable duplicated envelopes.
const connectorGuide = await readFile(new URL('../scripts/diagnostic-output.md', import.meta.url), 'utf8');
const describe = runInNewContext(recipes[0].split('const shape = projectDiagnostic(raw')[0] + '\ndescribe;');
const connectorRecipe = connectorGuide.split('<!-- connector-projection-example -->\n```js\n')[1].split('\n```')[0];
for (const count of [1, 3]) {
 const entries = Array.from({length: count}, (_, id) => ({id, kind: id % 2 ? 'said' : 'worked', output: JSON.stringify({content: [{type: 'text', text: 'Nested source material'.repeat(500)}]})}));
 const payload = {status: 'completed', entries};
 for (const renderedOnly of [false, true]) {
  const content = [{type: 'text', text: JSON.stringify(payload)}];
  const envelope = renderedOnly ? {content} : {structuredContent: payload, content};
  const renderedAssignment = connectorGuide.split('For a rendered-only JSON shape, use\n`')[1].split('`')[0];
  const recipe = renderedOnly ? connectorRecipe.replace('const payload = object ? decoded.structuredContent : undefined;', renderedAssignment) : connectorRecipe;
  const emitted = [];
  runInNewContext(recipe, {savedEntry: {output: JSON.stringify(envelope)}, describe, projectDiagnostic, text: value => emitted.push(value)});
  assert.equal(emitted.length, 1, 'One equivalent representation is emitted once');
  assert.deepEqual(JSON.parse(emitted[0]), {status: 'completed', entries: entries.map(({id, kind}) => ({id, kind}))});
  assert.ok(Buffer.byteLength(emitted[0]) <= 1500);
 }
}

// Nested shape recovery never converts text into character-index collections.
for (const value of ['sample'.repeat(2000), {alpha: [], beta: null}, [false, 3], null]) {
 const emitted=[];
 runInNewContext(recipes[0], {raw:{structuredContent:value,content:value},projectDiagnostic,text:output=>emitted.push(output)});
 assert.equal(emitted.length,1);
 assert.ok(Buffer.byteLength(emitted[0])<=1000);
 const recovered=JSON.parse(emitted[0]);
 assert.equal(recovered.structured.type, value===null?'null':Array.isArray(value)?'array':typeof value);
 if(typeof value==='string')assert.deepEqual(recovered.structured,{type:'string',length:value.length});
}
for(const entries of ['text'.repeat(2000), {first: {id: 2}}, null, [false, null]]) {
 const emitted=[];
 runInNewContext(connectorRecipe,{savedEntry:{output:JSON.stringify({structuredContent:{entries}})},describe,projectDiagnostic,text:value=>emitted.push(value)});
 assert.equal(emitted.length,1);
 const recovery=JSON.parse(emitted[0]);
 assert.equal(recovery.error,'Inspect result types');
 assert.equal(recovery.shape.envelope.type,'object');
 assert.equal(recovery.shape.payload.type,'object');
 assert.equal(recovery.shape.entries.type,entries===null?'null':Array.isArray(entries)?'array':typeof entries);
 assert.ok(Buffer.byteLength(emitted[0])<=1500);
 const corrected=[];
 runInNewContext(connectorRecipe,{savedEntry:{output:JSON.stringify({structuredContent:{status:'ready',entries:[{id:2,kind:'said'}]}})},describe,projectDiagnostic,text:value=>corrected.push(value)});
 assert.deepEqual(JSON.parse(corrected[0]),{status:'ready',entries:[{id:2,kind:'said'}]});
}
const map=Object.fromEntries(Array.from({length:200},(_,index)=>['field-'+index,index]));
assert.deepEqual(JSON.parse(projectDiagnostic(map,value=>describe(value),{bytes:100,items:5})),{type:'object',count:200});
assert.deepEqual(JSON.parse(projectDiagnostic(map,value=>describe(value,['field-2','missing']),{bytes:200,items:5})),{type:'object',count:200,keys:['field-2']});

for(const envelope of [null, false, 9, 'message'.repeat(2000), []]) {
 const emitted=[];
 runInNewContext(connectorRecipe,{savedEntry:{output:JSON.stringify(envelope)},describe,projectDiagnostic,text:value=>emitted.push(value)});
 assert.equal(emitted.length,1);
 const recovery=JSON.parse(emitted[0]);
 assert.equal(recovery.error,'Inspect result types');
 assert.equal(recovery.shape.envelope.type,envelope===null?'null':Array.isArray(envelope)?'array':typeof envelope);
 assert.equal(recovery.shape.payload.type,'undefined');
 assert.ok(Buffer.byteLength(emitted[0])<=1500);
}

for(const prefix of [0, 2, 7, 13])for(const invalid of [null, false, 8, 'value', []]) {
 const entries=[...Array.from({length:prefix},(_,id)=>({id,kind:'metadata'})),invalid];
 const emitted=[];
 runInNewContext(connectorRecipe,{savedEntry:{output:JSON.stringify({structuredContent:{entries}})},describe,projectDiagnostic,text:value=>emitted.push(value)});
 assert.equal(emitted.length,1);
 const recovered=JSON.parse(emitted[0]);
 assert.equal(recovered.shape.invalidRecord.index,prefix);
 assert.equal(recovered.shape.invalidRecord.shape.type,invalid===null?'null':Array.isArray(invalid)?'array':typeof invalid);
 assert.ok(Buffer.byteLength(emitted[0])<=1500);
}

// Comparison paths identify collections inside persisted envelopes explicitly.
const {compareDiagnostic}=await import('../scripts/compare-diagnostic.mjs');
for(const field of ['records','observations']) {
 const baseline={captured:1,[field]:[{id:'item',data:{count:2}}]},current={captured:2,[field]:[{id:'item',data:{count:2}}]};
 const before=JSON.stringify(baseline),selection={records:[],identity:['id'],value:['data']};
 assert.throws(()=>compareDiagnostic(baseline,current,{expected:selection,actual:selection}));
 const corrected={...selection,records:[field]};
 assert.equal(JSON.parse(compareDiagnostic(baseline,current,{expected:corrected,actual:corrected})).equal,true);
 assert.equal(JSON.stringify(baseline),before,'A rejected comparison preserves the persisted baseline');
}

// Discovery never copies catalog descriptions; schema probes select fixed fields.
const discoveryGuide=await readFile(new URL('../scripts/diagnostic-output.md',import.meta.url),'utf8');
const example=marker=>discoveryGuide.split('<!-- '+marker+' -->\n```js\n')[1].split('\n```')[0];
const discoveryRecipe=example('discovery-names-example'),contractRecipe=example('discovery-contract-example'),schemaRecipe=example('schema-shape-example');
const catalog=Array.from({length:30},(_,index)=>({name:'operation-'+index,description:'private-contract'.repeat(2000)}));
const invoke=(code,bindings)=>{const emitted=[];runInNewContext(code,{describe,projectDiagnostic,...bindings,text:value=>emitted.push(value)});assert.equal(emitted.length,1);return JSON.parse(emitted[0]);};
const discovered=invoke(discoveryRecipe,{catalog,matches:()=>true});
assert.equal(discovered.count,30);assert.equal(discovered.names.length,8);assert.deepEqual(Object.keys(discovered),['count','names']);
assert.ok(!JSON.stringify(discovered).includes('private-contract'));
const selectedCatalog=catalog.map((tool,index)=>({...tool,description:index===12?'Selected operation contract':tool.description}));
assert.deepEqual(invoke(contractRecipe,{catalog:selectedCatalog,selectedName:'operation-12'}),{name:'operation-12',contract:'Selected operation contract'});
const withheld=[];assert.throws(()=>runInNewContext(contractRecipe,{catalog,selectedName:'operation-12',describe,projectDiagnostic,text:value=>withheld.push(value)}));assert.deepEqual(withheld,[]);
for(const value of [null,4,'schema'.repeat(2000),[],{type:'object',properties:{'record-1':{},'record-2':{}},required:['field'],items:{}}]) {
 const probed=invoke(schemaRecipe,{schema:value});
 assert.ok(Object.keys(probed).every(key=>['schema','type','properties','required','items'].includes(key)));
 assert.ok(!JSON.stringify(probed).includes('record-1'));
 if(typeof value==='string')assert.deepEqual(probed,{schema:{type:'string',length:value.length}});
}
const combined=[{names:['one'],contract:'x'.repeat(60)},{schema:{type:'string',length:10}}];
for(const block of combined)assert.ok(projectDiagnostic(block,value=>value,{bytes:100,items:10}));
assert.throws(()=>projectDiagnostic(combined,value=>value,{bytes:100,items:10}));

for(const malformed of [null,'catalog'.repeat(2000),{dynamic:'record'},[null],[{name:4}]]) {
 const result=invoke(discoveryRecipe,{catalog:malformed,matches:()=>true});
 assert.ok(Buffer.byteLength(JSON.stringify(result))<=1500);
 assert.ok(!JSON.stringify(result).includes('dynamic'));
}
