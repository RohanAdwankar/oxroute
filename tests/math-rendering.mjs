import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {mathParts,normalizeMath} from '../rendering/math.mjs';

const source=String.raw`Before \(a^2+b^2=c^2\), then $$\frac{u}{v}$$ and $z$.

\[\sum_{k=1}^{n} k\]

Literal \$7, unmatched $ and `+'`$code$ \\(literal\\)`'+String.raw`.

~~~tex
\[literal\]
~~~

    $indented$

[Literal $link$](https://example.test/)`;
const parts=mathParts(source);
assert.equal(parts.map(part=>part.text).join(''),source,'Source partitions round-trip without edits');
assert.equal(parts.filter(part=>part.math!==undefined).length,4,'Only delimited prose math is selected');
const normalized=normalizeMath(source);assert.ok(normalized.includes('~~~tex\n\\[literal\\]\n~~~'));assert.ok(normalized.includes('`$code$ \\(literal\\)`'));assert.ok(normalized.includes('[Literal $link$]'));
const directory=await mkdtemp(join(tmpdir(),'equation-rendering-'));
const renderer=process.env.TEST_MATH_RENDERER||'rendering/render.mjs';
try{
 const result=spawnSync(process.execPath,[renderer],{input:JSON.stringify({text:source,directory}),encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);const rendered=JSON.parse(result.stdout);
 assert.equal(rendered.map(part=>part.text).join(''),source);assert.equal(rendered.filter(part=>part.file).length,4);
 for(const part of rendered.filter(candidate=>candidate.file)){const png=await readFile(part.file);assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');}
 if(process.env.MATH_EVIDENCE)await writeFile(resolve(process.env.MATH_EVIDENCE),await readFile(rendered.find(part=>part.file).file));
 const invalid=spawnSync(process.execPath,[renderer],{input:JSON.stringify({text:String.raw`Retain \[\frac{\] source`,directory}),encoding:'utf8'});
 assert.equal(invalid.status,0);assert.equal(JSON.parse(invalid.stdout).map(part=>part.text).join(''),String.raw`Retain \[\frac{\] source`);
 console.log('Shared math parsing, source round-trip, code/literal preservation, deterministic PNG generation and malformed-source retention pass.');
}finally{await rm(directory,{recursive:true,force:true});}
