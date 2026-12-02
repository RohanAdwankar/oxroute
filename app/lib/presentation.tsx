"use client";

import {createContext,useCallback,useEffect,useRef,useState} from "react";
import {api} from "./api";

export type DetailValues={navigation:"all"|"focus";timestamps:boolean;toolCalls:"rows"|"messages";currentCallPreview:boolean;toolOutput:"collapsed"|"latest";activeAgents:boolean};
export type DetailState={revision:number;values:DetailValues;personalDefault:DetailValues|null;initialized:boolean;profile:string;matchesPersonalDefault:boolean};
export type DetailView={state:DetailState;fields:{key:keyof DetailValues;label:string;kind:"boolean"|"choice";choices?:{value:string;label:string}[]}[];profiles:Record<string,DetailValues>};
export type DetailMutation={action:"set"|"initialize";values:Partial<DetailValues>}|{action:"profile";name:string}|{action:"save-default"};
export const normalDetail:DetailValues={navigation:"all",timestamps:true,toolCalls:"rows",currentCallPreview:false,toolOutput:"collapsed",activeAgents:false};
export const DetailContext=createContext(normalDetail);

export function usePresentation(snapshot?:DetailState){
  const [view,setView]=useState<DetailView|null>(null),[error,setError]=useState(""),[pending,setPending]=useState(0);
  const tail=useRef(Promise.resolve());
  const accept=useCallback((next:DetailView)=>setView(current=>current&&current.state.revision>next.state.revision?current:next),[]);
  useEffect(()=>{if(snapshot)setView(current=>current&&snapshot.revision>=current.state.revision?{...current,state:snapshot}:current);},[snapshot]);
  const change=useCallback((mutation:DetailMutation)=>{
    setPending(count=>count+1);setError("");
    const operation=tail.current.then(async()=>{const next=await api.changePresentation(mutation);accept(next);return next;});
    tail.current=operation.then(()=>{},()=>{});
    return operation.catch(error=>{setError(String(error));throw error;}).finally(()=>setPending(count=>count-1));
  },[accept]);
  useEffect(()=>{
    let live=true;
    void api.presentation().then(async next=>{
      const legacy=localStorage.getItem("oxroute.verbose");
      if(legacy==="on"||legacy==="off"){
        next=await api.changePresentation({action:"initialize",values:{toolOutput:legacy==="on"?"latest":"collapsed"}});
        if(localStorage.getItem("oxroute.verbose")===legacy)localStorage.removeItem("oxroute.verbose");
      }
      if(live)accept(next);
    }).catch(error=>{if(live)setError(String(error));});
    return()=>{live=false;};
  },[accept]);
  const state=snapshot&&(!view||snapshot.revision>view.state.revision)?snapshot:view?.state??snapshot;
  return {view,state,values:state?.values??normalDetail,change,error,pending:pending>0};
}
