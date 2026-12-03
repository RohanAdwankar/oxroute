import {useLayoutEffect,useRef,type Dispatch,type RefObject,type SetStateAction} from "react";

export function usePaneCollapse(key:string,legacy?:string){
  const collapsed=useRef(false);
  useLayoutEffect(()=>{
    try {const saved=localStorage.getItem(key);collapsed.current=saved===null?Boolean(legacy&&localStorage.getItem(legacy)==="false"):saved==="true";}catch{}
  },[key,legacy]);
  return collapsed;
}

export function useAutomaticPane(contents:readonly string[],ready:boolean,collapsed:RefObject<boolean>,setOpen:Dispatch<SetStateAction<boolean>>,enabled=true){
  const previous=useRef<Set<string>|null>(null);
  const key=JSON.stringify([...contents].sort());
  useLayoutEffect(()=>{
    if(!ready||!enabled){previous.current=null;return;}
    const next=new Set<string>(JSON.parse(key)),prior=previous.current;
    if(collapsed.current)setOpen(false);
    else if(!next.size){if(!prior||prior.size)setOpen(false);}
    else if(!prior||[...next].some(id=>!prior.has(id)))setOpen(true);
    previous.current=next;
  },[key,ready,enabled,collapsed,setOpen]);
}
