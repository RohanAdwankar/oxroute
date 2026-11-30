"use client";

import {useCallback,useEffect,useRef,useState} from "react";
import {api} from "./api";
import {attention} from "./inbox";
import type {InboxActionItem,InboxItem} from "./types";

type Action={item:InboxActionItem;action:"resolve"|"reopen";requestId:string;order:number;ack?:boolean;error?:string};
const prefix="oxroute.inboxAction:";
const scope=(item:InboxActionItem)=>item.group?.members.length?item.group.members:[{id:item.signal.id,revision:item.revision??0}];
const signature=(item:InboxActionItem,action:string)=>JSON.stringify([action,scope(item).map(({id,revision})=>[id,revision]).sort((a,b)=>String(a[0]).localeCompare(String(b[0])))]);
const state=(action:Action)=>action.action==="resolve"?"resolved":"unreviewed";
function readActions(complain:(error:unknown)=>void=()=>{}):Action[]{
  const saved:Action[]=[];if(typeof window==="undefined")return saved;
  try{for(let i=0;i<localStorage.length;i++){const key=localStorage.key(i);if(!key?.startsWith(prefix))continue;try{
    const value=JSON.parse(localStorage.getItem(key)!),members=value.item?.group?.members;
    if(typeof value.requestId!=="string"||!Number.isFinite(value.order)||typeof value.item?.signal?.id!=="string"||!["resolve","reopen"].includes(value.action)||(value.item.group!=null&&(!Array.isArray(members)||members.some(member=>typeof member.id!=="string"||!Number.isSafeInteger(member.revision)))))throw new Error("Invalid pending Inbox action");
    saved.push(value);
  }catch(error){complain(error);}}}catch(error){complain(error);}
  return saved.sort((a,b)=>a.order-b.order);
}

export function projectInboxActions(items:InboxItem[],actions:Action[]):InboxItem[]{
  const operations=actions.filter(action=>!action.error).map(action=>({action,revisions:new Map(scope(action.item).map(member=>[member.id,member.revision]))}));
  return items.map(original=>operations.reduce((item,{action,revisions})=>{
    const matches=(id:string,revision:number)=>revisions.get(id)===revision;
    if(!scope(item).some(member=>matches(member.id,member.revision)))return item;
    const group=item.group?{...item.group,members:item.group.members.map(member=>member.state==="waiting"&&matches(member.id,member.revision)?{...member,attention:state(action)}:member)}:undefined;
    const pending=group?.members.find(member=>member.attention==="response_needed")??group?.members.find(member=>member.attention==="unreviewed");
    const nextState=group?.members.length?pending?.attention??group.members.find(member=>member.attention==="answered")?.attention??group.members.find(member=>member.attention==="resolved")?.attention??"no_response_needed":state(action);
    return {...item,group,display:pending?{...item.display,label:item.display?.label??item.signal.label,text:item.display?.text??item.signal.text,preview:pending.preview}:item.display,review:{revision:item.revision??0,reason:"",draft:null,resolvedBy:null,...item.review,state:nextState,resolvedActionId:action.action==="resolve"?action.requestId:null}};
  },original));
}

/** Journal the exact click snapshot before removing it; replay only the same idempotent request. */
export function useInboxActions(items:InboxItem[],reload:()=>void,complain:(error:unknown)=>void,ready:boolean){
  const [actions,setActions]=useState<Action[]>(()=>readActions()),records=useRef(actions),running=useRef(false),loaded=useRef(false),leaving=useRef(false);
  const change=useCallback((id:string,value?:Action)=>{
    try{if(value)localStorage.setItem(prefix+id,JSON.stringify(value));else localStorage.removeItem(prefix+id);}
    catch{complain(new Error("The Inbox action can be saved, but this browser could not retain its pending recovery record."));}
    const found=records.current.some(action=>action.requestId===id);
    records.current=value?found?records.current.map(action=>action.requestId===id?value:action):[...records.current,value]:records.current.filter(action=>action.requestId!==id);setActions(records.current);
  },[complain]);
  useEffect(()=>{
    const restore=()=>{
      const saved=readActions(complain);loaded.current=true;records.current=saved;setActions(saved);
      const failed=saved.find(action=>action.error);if(failed)complain(new Error(failed.error));
    };
    restore();const updated=(event:StorageEvent)=>{if(event.key?.startsWith(prefix))restore();},depart=()=>{leaving.current=true;},arrive=()=>{leaving.current=false;restore();};
    window.addEventListener("storage",updated);window.addEventListener("beforeunload",depart);window.addEventListener("pagehide",depart);window.addEventListener("pageshow",arrive);
    return()=>{window.removeEventListener("storage",updated);window.removeEventListener("beforeunload",depart);window.removeEventListener("pagehide",depart);window.removeEventListener("pageshow",arrive);};
  },[complain]);
  useEffect(()=>{
    if(!loaded.current||running.current||leaving.current)return;
    const action=actions.find(action=>!action.ack&&!action.error);if(!action)return;
    running.current=true;
    void api.inboxAction(action.item,action.action,undefined,action.requestId).then(()=>{change(action.requestId,{...action,ack:true});reload();}).catch(error=>{
      if(leaving.current)return;
      const message=error instanceof Error?error.message:"Could not save Inbox action. Try again.";change(action.requestId,{...action,error:message});complain(new Error(message));reload();
    }).finally(()=>{running.current=false;setActions([...records.current]);});
  },[actions,change,complain,reload]);
  useEffect(()=>{
    if(!ready)return;
    const current=new Map<string,{revision:number;state:string;attention:string}>();
    for(const item of items)for(const member of item.group?.members??[{id:item.signal.id,revision:item.revision??0,state:item.state,attention:attention(item)}])current.set(member.id,member);
    const latest=new Map<string,number>();
    for(const action of actions.filter(action=>!action.error))for(const member of scope(action.item)){const key=JSON.stringify([member.id,member.revision]);latest.set(key,Math.max(latest.get(key)??0,action.order));}
    for(const action of actions.filter(action=>action.ack)){
      if(scope(action.item).every(member=>{const observed=current.get(member.id);return !observed||observed.revision!==member.revision||observed.state!=="waiting"||observed.attention===state(action)||(latest.get(JSON.stringify([member.id,member.revision]))??0)>action.order;}))change(action.requestId);
    }
  },[items,actions,change,ready]);
  const act=useCallback(async(item:InboxItem,kind:string,draft?:string)=>{
    if(kind!=="resolve"&&kind!=="reopen"){const review=await api.inboxAction(item,kind,draft);reload();return review;}
    const latest=records.current.findLast(action=>signature(action.item,"scope")===signature(item,"scope"));
    const prior=latest&&!latest.ack&&latest.action===kind?latest:undefined;
    for(const old of records.current.filter(action=>action.error&&action!==prior&&scope(action.item).some(member=>scope(item).some(next=>next.id===member.id))))change(old.requestId);
    const snapshot:InboxActionItem={signal:{id:item.signal.id},revision:item.revision,contextRevision:item.contextRevision,destination:item.destination,suggested:item.suggested,recommendation:item.recommendation?{recommendationId:item.recommendation.recommendationId}:undefined,group:item.group?{members:item.group.members.map(({id,revision})=>({id,revision}))}:undefined};
    const action:Action={item:prior?.item??snapshot,action:kind,requestId:prior?.requestId??crypto.randomUUID(),order:prior?.order??Math.max(Date.now(),...records.current.map(action=>action.order+1))};change(action.requestId,action);
    return projectInboxActions([item],[action])[0].review!;
  },[change,reload]);
  const projected=projectInboxActions(items,actions);
  const count=(list:InboxItem[])=>list.reduce((total,item)=>total+(item.state!=="waiting"?0:item.group?item.group.members.filter(member=>member.attention==="response_needed").length:Number(attention(item)==="response_needed")),0);
  return {items:projected,act,waitingDelta:count(items)-count(projected)};
}
