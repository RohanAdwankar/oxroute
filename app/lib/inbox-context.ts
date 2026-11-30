import type {DragEvent} from "react";
import type {DiffQuote,InboxSource} from "./drafts";
import type {InboxItem} from "./types";

const mime="application/x-oxroute-inbox";
export const acceptsInboxDrop=(transfer:DataTransfer)=>transfer.types.includes(mime);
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
  if(!inbox||typeof body!=="string"||![inbox.id,inbox.source,inbox.label].every(value=>typeof value==="string")||![inbox.revision,inbox.contextRevision].every(Number.isSafeInteger)||(inbox.url!=null&&typeof inbox.url!=="string")||!Array.isArray(inbox.members)||inbox.members.some((member:{id:unknown;revision:unknown})=>!member||typeof member.id!=="string"||!Number.isSafeInteger(member.revision)))throw new Error("Could not attach the Inbox source. Drag the item again.");
  return quote(inbox,body);
}

export const inboxQuoteKey=(quote:DiffQuote)=>quote.inbox&&JSON.stringify([quote.inbox.id,quote.inbox.revision,quote.inbox.contextRevision,quote.inbox.members]);
