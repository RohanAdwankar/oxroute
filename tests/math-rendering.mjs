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
for(const text of [
 'Budget $4.75 hosting + $9.20 equipment + $2 support.',
 'Prices $18, $27 and $36.',
 'About $65 for an adult ($30 application and $35 acceptance).',
 'Tickets: $12 for a child (€5 fee, $7 entry) and $40 for seniors ($15 pass and $25 meal).',
 'Range $8-$14; daily $2/day +$6 reserve.',
 'Tap the **$ Amount** box, then **Continue**; it shows **$115.61** available and $3,134.80 in cash.',
 'Open the **$ Total** field and enter **$40**, then confirm the **$ Tip** box shows $6.',
 'Enter the amount in the $ Cash field, then check that **$12** and **$7.50** match.',
]){
 const pieces=mathParts(text);assert.equal(pieces.map(part=>part.text).join(''),text);
 assert.equal(pieces.filter(part=>part.math!==undefined).length,0,'Ordinary amounts retain literal currency');
}
for(const body of ['x+1','2x+1'])assert.deepEqual(mathParts(`Budget $7 hosting then $${body}$ and $12 support.`).filter(part=>part.math!==undefined).map(part=>part.math),[body],'Numeric and symbolic formulas retain exact identity beside amounts');
for(const text of [
 'Budget $7 for $x^2$ and $12 for \\(y+1\\).',
 'Budget $7 hosting then $x+1$ and $12 support.',
]){
 assert.equal(mathParts(text).filter(part=>part.math!==undefined).length,text.includes('y+1')?2:1,'Currency does not consume a later math opener');
}
for(const text of ['Pay $65 for an adult ($30 fee and $35 tax) but $x^2$ is math.','Fee $5 for a child ($3 and $2) plus $a+b$.']){
 const found=mathParts(text).filter(part=>part.math!==undefined).map(part=>part.math);
 assert.equal(found.length,1,'Currency in prose never pairs into math beside real math');assert.ok(/^(x\^2|a\+b)$/.test(found[0]));
}
for(const expression of ['$ 2 + 3 $','$x+2$','$$2+3$$',String.raw`\(2+3\)`])assert.equal(mathParts(expression).filter(part=>part.math!==undefined).length,1,'Math not opened by a digit remains supported');
for(const text of ['That saves about **$850** ($596 federal, $252 California), assuming a move.','Costs: **$5**, _$6_, ($7), [$8] and **($9 and $10)**.','Totals $2+3, $4x and $5.']){
 const pieces=mathParts(text);assert.equal(pieces.map(part=>part.text).join(''),text);
 assert.equal(pieces.filter(part=>part.math!==undefined).length,0,'A dollar before a digit is currency inside markdown markers and parentheses');
}
for(const text of ['Saves **$850** ($596 and $252) with $x^2$ and $$a+b$$.','($3) then **$4**, $\\alpha$ and \\(y\\) cost $5.'])assert.equal(mathParts(text).filter(part=>part.math!==undefined).length,text.includes('alpha')?2:2,'Real math beside bold and parenthesised amounts');
// Currency ranges use Unicode separators and formatting boundaries, not math closers.
for(const separator of ['-', '–', '—', '−']) {
 const text=`- **$1.25M${separator}$2.75M per unit** planned\n- **$3.50M${separator}$6.25M per unit** installed`;
 const selected=mathParts(text);assert.equal(selected.map(part=>part.text).join(''),text);
 assert.equal(selected.filter(part=>part.math!==undefined).length,0,'Formatted amount ranges remain one literal prose stream');
}
for(const next of ['.45','+.45','-3.75','−3.75'])for(const separator of ['–',' + ',' / ']){
 const text=`Allocation $1.25${separator}$${next} per period.`;
 assert.deepEqual(mathParts(text),[{text}],'Amount boundaries use the same numeric grammar on both sides');
}
for(const body of ['x^2','a+b'])for(const joiner of [' + ','+',' for ']){
 const text=`Cost $7${joiner}$${body}$ today.`;
 assert.deepEqual(mathParts(text).filter(part=>part.math!==undefined).map(part=>part.math),[body],'Currency never consumes the genuine formula opener');
}
for(const expression of ['$2+3$','$-2+3$','$2x+1$','$2!$3','$2$3','$2)$3']) {
 assert.equal(mathParts(expression).filter(part=>part.math!==undefined).length,1,'Complete numeric inline math remains supported');
}
for(const expression of ['$2+3$','$2 x$','$2 x $','$ 2 + 3 $','$2xy$3','$2 cost$3','$2 cost $now',String.raw`$2 \mathrm{cost} $`,String.raw`$2 \mathrm{cost} $3`])assert.equal(mathParts(expression).filter(part=>part.math!==undefined).length,1,'Numeric inline math remains supported');
for(const expression of ['3 x ','5 y '])for(const tail of [' and $z^2$.','; reserve $9.']){
 const text=`Compute $${expression}$${tail}`;
 assert.deepEqual(mathParts(text).filter(part=>part.math!==undefined).map(part=>part.math),tail.includes('z^2')?[expression,'z^2']:[expression],'Completed numeric math remains independent of later prose, currency or math');
}
const parts=mathParts(source);
for(const formula of [String.raw`\(r^2+1\)`,String.raw`\[\frac{r}{s}\]`])for(const amount of ['4.25M','1,240']){
 const text=`**Allocation:** $${amount} + $0. Retain ${formula}. **Reserve:** $2.`;
 const selected=mathParts(text);assert.equal(selected.map(part=>part.text).join(''),text);
 assert.deepEqual(selected.filter(part=>part.math!==undefined).map(part=>part.text),[formula],'Explicit formulas remain independent of surrounding currency');
}
for(const formula of [String.raw`$$\begin{aligned} a&=b\\c&=d\end{aligned}$$`,String.raw`\begin{equation} a=b\end{equation}`])assert.equal(mathParts(formula).filter(part=>part.math!==undefined).length,1,'TeX environments retain their outer delimiters');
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
 const mixed='Budget $8 hosting + $13 equipment, retaining $z^2$ inline.';
 const currency=spawnSync(process.execPath,[renderer],{input:JSON.stringify({text:mixed,directory}),encoding:'utf8'});
 assert.equal(currency.status,0,currency.stderr);const monetary=JSON.parse(currency.stdout);
 assert.equal(monetary.map(part=>part.text).join(''),mixed);assert.equal(monetary.filter(part=>part.file).length,1,'PNG conversion renders only genuine math beside currency');
 const invalid=spawnSync(process.execPath,[renderer],{input:JSON.stringify({text:String.raw`Retain \[\frac{\] source`,directory}),encoding:'utf8'});
 assert.equal(invalid.status,0);assert.equal(JSON.parse(invalid.stdout).map(part=>part.text).join(''),String.raw`Retain \[\frac{\] source`);
 console.log('Shared math parsing, source round-trip, code/literal preservation, deterministic PNG generation and malformed-source retention pass.');
}finally{await rm(directory,{recursive:true,force:true});}
