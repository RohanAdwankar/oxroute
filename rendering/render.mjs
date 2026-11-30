import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {mathjax} from 'mathjax-full/js/mathjax.js';
import {TeX} from 'mathjax-full/js/input/tex.js';
import {SVG} from 'mathjax-full/js/output/svg.js';
import {liteAdaptor} from 'mathjax-full/js/adaptors/liteAdaptor.js';
import {RegisterHTMLHandler} from 'mathjax-full/js/handlers/html.js';
import 'mathjax-full/js/input/tex/AllPackages.js';
import {Resvg} from '@resvg/resvg-js';
import {mathParts,texOptions} from './math.mjs';

let input='';for await(const chunk of process.stdin)input+=chunk;
const {text,directory}=JSON.parse(input);
const adaptor=liteAdaptor();RegisterHTMLHandler(adaptor);
const document=mathjax.document('',{InputJax:new TeX(texOptions),OutputJax:new SVG({fontCache:'none'})});
const parts=mathParts(text);let serial=0;
for(const part of parts){
 if(part.math===undefined)continue;
 const result=document.convert(part.math,{display:part.display,em:20,ex:10,containerWidth:1000});
 const svg=adaptor.tags(result,'svg')[0];
 if(!svg||adaptor.tags(result,'mjx-merror').length||adaptor.outerHTML(result).includes('data-mml-node="merror"'))continue;
 adaptor.setAttribute(svg,'color','black');
 const file=join(directory,'equation-'+(++serial)+'.png');
 const image=new Resvg(adaptor.outerHTML(svg),{fitTo:{mode:'zoom',value:2},background:'white'}).render().asPng();
 await writeFile(file,image);part.file=file;
}
process.stdout.write(JSON.stringify(parts));
