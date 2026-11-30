import rehypeMathjax from 'rehype-mathjax/svg';

// Fenced code remains literal, including fences whose language is math.
export default function mathPresentation(options){
 const render=rehypeMathjax(options);
 return (tree,file)=>{
  const literals=[];
  const visit=node=>{
   const classes=node.properties?.className;
   if(node.tagName==='code'&&Array.isArray(classes)&&classes.includes('language-math')&&!classes.some(value=>value==='math-inline'||value==='math-display')){
    literals.push([node,classes]);node.properties.className=classes.filter(value=>value!=='language-math');
   }
   node.children?.forEach(visit);
  };
  visit(tree);try{render(tree,file);}finally{for(const [node,classes] of literals)node.properties.className=classes;}
 };
}
