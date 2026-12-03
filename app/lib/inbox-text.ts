import {fromMarkdown} from "mdast-util-from-markdown";

// Project source formatting for display without changing retained evidence or routed context.
export function sourceText(source:string,text:string):string {
  return source==="slack-inbox"?text.replaceAll("&lt;","<").replaceAll("&gt;",">").replaceAll("&amp;","&"):text;
}

export function sourceSegments(source:string,text:string):{code:boolean;text:string}[] {
  // Native Slack fences can start immediately before code, including a truncated final block.
  return source==="slack-inbox"?text.split("```").map((text,index)=>({code:index%2===1,text})):[{code:false,text}];
}

type TextNode={type:string;value?:string;alt?:string|null;children?:TextNode[]};
export function sourcePreview(source:string,text:string):string {
  if(source!=="slack-inbox")return text;
  const plain=(node:TextNode):string=>{
    if(node.value!=null)return ["code","inlineCode"].includes(node.type)?sourceText(source,node.value):node.value;
    return node.alt??node.children?.map(plain).join(" ")??"";
  };
  return sourceSegments(source,text).map(part=>part.code?sourceText(source,part.text):plain(fromMarkdown(part.text))).join(" ");
}
