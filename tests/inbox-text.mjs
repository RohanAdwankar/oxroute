import assert from 'node:assert/strict';
import {readFile,writeFile,mkdtemp,mkdir,rm} from 'node:fs/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import ts from 'typescript';

const root=fileURLToPath(new URL('../',import.meta.url));await mkdir(join(root,'.tmp'),{recursive:true});
const temporary=await mkdtemp(join(root,'.tmp/inbox-text-'));
try{
 for(const name of ['inbox-text','format']){
  const source=await readFile(new URL('../app/lib/'+name+'.ts',import.meta.url),'utf8'),compiled=join(temporary,name+'.mjs');
  await writeFile(compiled,ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText);
  const syntax=spawnSync(process.execPath,['--check',compiled],{encoding:'utf8'});assert.equal(syntax.status,0,syntax.stderr);
 }
 const {sourceText,sourceSegments,sourcePreview}=await import(pathToFileURL(join(temporary,'inbox-text.mjs')));
 const {flatten}=await import(pathToFileURL(join(temporary,'format.mjs')));
 for(const value of ['17.25','0.62'])for(const separator of ['','\n']){
  const code=`cluster&gt;mode --limit=${value}\nratio=86% &amp; enabled`,raw=`Read **current** values.\n\n\`\`\`${separator}${code}\`\`\`\nRetain the source.`;
  const segments=sourceSegments('slack-inbox',raw),block=segments.find(part=>part.code);
  assert.equal(sourceText('slack-inbox',block.text),separator+`cluster>mode --limit=${value}\nratio=86% & enabled`);
  const preview=flatten(sourcePreview('slack-inbox',raw));
  for(const expected of ['Read current values.',`--limit=${value}`,'ratio=86% & enabled'])assert.ok(preview.includes(expected));
  assert.ok(!preview.includes('```')&&!preview.includes('&gt;')&&!preview.includes('**'));
 }
 assert.equal(sourceText('slack-inbox','&amp;gt; &gt; &lt; &amp;'),'&gt; > < &','Transport entities decode exactly once');
 assert.equal(flatten(sourcePreview('slack-inbox','Use `key&gt;value` and &amp;gt; literally.')),'Use key>value and &gt; literally.');
 const incomplete='Retain\n```first-command\nlast-command';
 assert.ok(sourcePreview('slack-inbox',incomplete).includes('first-command\nlast-command'),'A truncated fence cannot erase the first code line');
 const plain='Literal &gt; and ``` markers with 42.75%';
 assert.equal(sourceText('outlook-inbox',plain),plain);assert.equal(sourcePreview('outlook-inbox',plain),plain);assert.deepEqual(sourceSegments('outlook-inbox',plain),[{code:false,text:plain}]);
 console.log('Source projection preserves prose, code values and plain-source semantics while removing preview markup and decoding native transport once.');
}finally{await rm(temporary,{recursive:true,force:true});}
