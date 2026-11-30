import type {DragEvent} from "react";
import type {DiffQuote,InboxSource} from "./drafts";
import type {InboxItem} from "./types";

const mime="application/x-oxroute-inbox";
export const acceptsInboxDrop=(transfer:DataTransfer)=>transfer.types.includes(mime);
export function isInboxSource(value:unknown):value is InboxSource {
  if(!value||typeof value!=="object")return false;const source=value as InboxSource;
  return [source.id,source.source,source.label].every(value=>typeof value==="string")&&[source.revision,source.contextRevision].every(Number.isSafeInteger)&&(source.url===undefined||typeof source.url==="string")&&Array.isArray(source.members)&&source.members.every(member=>member&&typeof member.id==="string"&&Number.isSafeInteger(member.revision));
}
export function inboxSourceHref(value?:string){
  try{const url=new URL(value??"");if(["http:","https:"].includes(url.protocol))return value;}catch{ /* Keep source context readable without an invalid link. */ }
}
const quote=(inbox:InboxSource,body:string):DiffQuote=>({inbox,path:"Inbox source",rows:[{text:body,old:null,next:null}],text:[
  `Inbox source: ${inbox.source}`,`Source item: ${inbox.id}`,`Source revision: ${inbox.revision}`,`Context revision: ${inbox.contextRevision}`,
  `Source label: ${inbox.label}`,inbox.url&&`Source link: ${inbox.url}`,inbox.members.length&&`Source members: ${JSON.stringify(inbox.members)}`,`Source message:\n${body}`,
].filter(Boolean).join("\n")});

export function startInboxDrag(event:DragEvent,item:InboxItem){
  const inbox:InboxSource={id:item.signal.id,revision:item.revision??0,contextRevision:item.contextRevision??0,source:item.signal.source,label:item.display?.label||item.signal.label||"Inbox source",url:item.sourceUrl,members:item.group?.members.map(({id,revision})=>({id,revision}))??[]};
  const body=[item.signal.text,...item.signal.attachments.map(file=>`Attachment: ${file.name}\n${file.url}`)].join("\n\n");
  event.dataTransfer.effectAllowed="copy";event.dataTransfer.setData(mime,JSON.stringify({inbox,body}));
}

export function inboxDrop(transfer:DataTransfer):DiffQuote {
  const {inbox,body}=JSON.parse(transfer.getData(mime));
  if(typeof body!=="string"||!isInboxSource(inbox))throw new Error("Could not attach the Inbox source. Drag the item again.");
  return quote(inbox,body);
}

export const inboxQuoteKey=(quote:DiffQuote)=>quote.inbox&&JSON.stringify([quote.inbox.id,quote.inbox.revision,quote.inbox.contextRevision,quote.inbox.members]);
