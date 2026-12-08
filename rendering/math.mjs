import {fromMarkdown} from 'mdast-util-from-markdown';
import {FindTeX} from 'mathjax-full/js/input/tex/FindTeX.js';

const finder=new FindTeX({inlineMath:[['$','$']],displayMath:[['$$','$$']],processEscapes:true,processRefs:false});
const explicit=new FindTeX({inlineMath:[['\\(','\\)']],displayMath:[['\\[','\\]']],processEnvironments:false,processEscapes:true,processRefs:false});
export const texOptions={packages:['base','ams','newcommand','noundefined']};

export function mathParts(source,escapeCurrency=false){
 const literals=[];
 const visit=node=>{
  if(['code','inlineCode','html','link','image','definition'].includes(node.type))literals.push([node.position.start.offset,node.position.end.offset]);
  else node.children?.forEach(visit);
 };
 visit(fromMarkdown(source));
 const parts=[];
 const plain=text=>{if(!text)return;const last=parts.at(-1);if(last&&last.math===undefined)last.text+=text;else parts.push({text});};
 const dollars=text=>{
  let offset=0;
  while(offset<text.length){
   const base=offset;let retry=false;
   for(const item of finder.findMath([text.slice(base)])){
    if(item.display===null)continue;
    const start=base+item.start.n,end=base+item.end.n,body=item.math;
    const numeric=/^[+−-]?(?:\d|\.\d)/.test(body),amount=numeric&&!body.includes('\\');
    const nextAmount=/^[+−-]?(?:\d|\.\d)/.test(text.slice(end));
    const laterDelimiter=text.indexOf('$',end)!==-1;
    const currency=!item.display&&text[start]==='$'&&(
     !numeric&&/^\s/.test(body)!==/\s$/.test(body)||
     nextAmount&&/^\s/.test(body)&&/\p{L}{2}/u.test(body)&&!body.includes('\\')||
     amount&&(/[\s+*/,:_\p{Pd}\p{Ps}−]$/u.test(body)&&nextAmount||
      /\S/.test(text[end]??'')&&/\s$/.test(body)&&/\p{L}{2}/u.test(body)&&laterDelimiter||
      /[+*/−-]\s*$/.test(body)&&laterDelimiter)
    );
    if(currency){
     // Reconsider the next delimiter so a later formula remains independent.
     plain(text.slice(offset,start)+(escapeCurrency?'\\$':'$'));offset=start+1;retry=true;break;
    }
    plain(text.slice(offset,start));
    parts.push({text:text.slice(start,end),math:body,display:item.display});offset=end;
   }
   if(!retry){plain(text.slice(offset));break;}
  }
 };
 // Explicit delimiters take precedence over ambiguous currency spans.
 const scan=text=>{
  let offset=0;
  for(const item of explicit.findMath([text])){
   if(item.display===null)continue;
   dollars(text.slice(offset,item.start.n));
   parts.push({text:text.slice(item.start.n,item.end.n),math:item.math,display:item.display});offset=item.end.n;
  }
  dollars(text.slice(offset));
 };
 let offset=0;
 for(const [start,end] of literals){scan(source.slice(offset,start));plain(source.slice(start,end));offset=end;}
 scan(source.slice(offset));
 return parts;
}

export const normalizeMath=source=>mathParts(source,true).map(part=>part.math===undefined?part.text:part.display?'\n$$\n'+part.math+'\n$$\n':'$'+part.math+'$').join('');
