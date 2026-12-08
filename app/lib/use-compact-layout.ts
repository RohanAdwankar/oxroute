"use client";

import {useCallback,useSyncExternalStore} from "react";
import {textScale} from "./keys";

// Browser zoom and compact controls must use the same layout footprint.
export function useCompactLayout(minimumWidth:number){
 const subscribe=useCallback((changed:()=>void)=>{
  window.addEventListener("resize",changed);
  const unsubscribe=textScale.subscribe(changed);
  return()=>{window.removeEventListener("resize",changed);unsubscribe();};
 },[]);
 const compact=useCallback(()=>window.innerWidth<=minimumWidth*Math.min(1,Number(textScale.get())/100),[minimumWidth]);
 return useSyncExternalStore(subscribe,compact,()=>false);
}
