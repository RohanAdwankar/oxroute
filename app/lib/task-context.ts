import type {DragEvent} from "react";
import type {DiffQuote} from "./drafts";
import type {Agent,TaskItem,TaskNote,TaskStatus} from "./types";

const mime="application/x-oxroute-task",path="Task context";
export const acceptsTaskDrop=(transfer:DataTransfer)=>transfer.types.includes(mime);
export const isTaskQuote=(quote:DiffQuote)=>quote.path===path&&!!quote.reference?.taskId;
export const taskQuoteKey=(quote:DiffQuote)=>isTaskQuote(quote)?JSON.stringify([quote.reference!.taskId,quote.text]):undefined;

export type TaskDragContext={notes:TaskNote[];owner?:string;parent?:string;blocker?:string};
export const taskDragContext=(task:TaskItem,tasks:TaskItem[],notes:TaskNote[],agents:Pick<Agent,"id"|"name">[]):TaskDragContext=>({notes:notes.filter(note=>note.taskId===task.id).toSorted((a,b)=>a.at-b.at),owner:agents.find(agent=>agent.id===task.agentId)?.name,parent:tasks.find(item=>item.id===task.parentTaskId)?.text,blocker:tasks.find(item=>item.id===task.blockedByTaskId)?.text});
const statuses:Record<TaskStatus,string>={incomplete:"Incomplete",done:"Done, for review",complete:"Complete",blocked:"Blocked",waiting_for_human:"Waiting for human"};

export function startTaskDrag(event:DragEvent,task:TaskItem,context:TaskDragContext){
  const body=[task.text,`Status: ${statuses[task.status]}`,`Assignment: ${task.agentId?context.owner||"Assigned conversation":"Unassigned"}`,
    task.parentTaskId&&`Parent task: ${context.parent||"Linked task"}`,task.blockedByTaskId&&`Blocked by: ${context.blocker||"Linked task"}`,
    ...task.images.map(file=>`Attachment: ${file}`),...context.notes.map(note=>`Note (${new Date(note.at*1000).toISOString()}):\n${note.text}`),
  ].filter(Boolean).join("\n\n");
  const quote:DiffQuote={path,reference:{taskId:task.id,agentId:task.agentId,title:task.text},rows:[{text:body,old:null,next:null}],
    text:["Attached task context",`Task: ${task.id}`,`Task updated: ${task.updatedAt}`,task.agentId&&`Source conversation: ${task.agentId}`,task.parentTaskId&&`Parent task reference: ${task.parentTaskId}`,task.blockedByTaskId&&`Blocker task reference: ${task.blockedByTaskId}`,body].filter(Boolean).join("\n\n")};
  event.dataTransfer.effectAllowed="copy";event.dataTransfer.setData(mime,JSON.stringify(quote));
}

export function taskDrop(transfer:DataTransfer):DiffQuote{
  const quote=JSON.parse(transfer.getData(mime));
  if(!quote||typeof quote!=="object"||quote.path!==path||typeof quote.text!=="string"||!quote.reference||typeof quote.reference.taskId!=="string"||!quote.reference.taskId||typeof quote.reference.agentId!=="string"||typeof quote.reference.title!=="string"||!Array.isArray(quote.rows)||quote.rows.length!==1||typeof quote.rows[0]?.text!=="string")throw new Error("Could not attach the task. Drag it again.");
  return {path,text:quote.text,reference:{taskId:quote.reference.taskId,agentId:quote.reference.agentId,title:quote.reference.title},rows:[{text:quote.rows[0].text,old:null,next:null}]};
}
