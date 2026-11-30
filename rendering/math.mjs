import {fromMarkdown} from 'mdast-util-from-markdown';
import {FindTeX} from 'mathjax-full/js/input/tex/FindTeX.js';

const finder=new FindTeX({inlineMath:[['$','$'],['\\(','\\)']],displayMath:[['$$','$$'],['\\[','\\]']],processEscapes:true,processRefs:false});
export const texOptions={packages:['base','ams','newcommand','noundefined']};

export function mathParts(source){
 const literals=[];
 const visit=node=>{
  if(['code','inlineCode','html','link','image','definition'].includes(node.type))literals.push([node.position.start.offset,node.position.end.offset]);
  else node.children?.forEach(visit);
 };
 visit(fromMarkdown(source));
 const parts=[];
 const plain=text=>{if(!text)return;const last=parts.at(-1);if(last&&last.math===undefined)last.text+=text;else parts.push({text});};
 const scan=text=>{
  let offset=0;
  for(const item of finder.findMath([text])){
   if(item.display===null)continue;
   plain(text.slice(offset,item.start.n));
   parts.push({text:text.slice(item.start.n,item.end.n),math:item.math,display:item.display});offset=item.end.n;
  }
  plain(text.slice(offset));
 };
 let offset=0;
 for(const [start,end] of literals){scan(source.slice(offset,start));plain(source.slice(start,end));offset=end;}
 scan(source.slice(offset));
 return parts;
}

export const normalizeMath=source=>mathParts(source).map(part=>part.math===undefined?part.text:part.display?'\n$$\n'+part.math+'\n$$\n':'$'+part.math+'$').join('');
