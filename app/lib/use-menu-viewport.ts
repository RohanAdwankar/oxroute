"use client";
import {useLayoutEffect,type RefObject} from "react";

/** Keep anchored and fixed menus readable inside the current viewport. */
export function useMenuViewport(ref:RefObject<HTMLElement|null>,open:boolean|object|null,anchor?:()=>HTMLElement|null,align:"left"|"right"="left"){
  useLayoutEffect(()=>{
    const node=ref.current;if(!open||!node)return;
    const original={left:node.style.left,top:node.style.top,width:node.style.width,minWidth:node.style.minWidth,maxWidth:node.style.maxWidth,maxHeight:node.style.maxHeight,overflow:node.style.overflow,overflowWrap:node.style.overflowWrap,translate:node.style.translate};
    const viewport=window.visualViewport;
    const fit=()=>{
      node.style.translate="none";
      node.style.minWidth=original.minWidth;
      const style=getComputedStyle(node),minimum=parseFloat(style.minWidth)||0;
      let scale=1;
      for(let parent:HTMLElement|null=node;parent;parent=parent.parentElement)scale*=Number(getComputedStyle(parent).zoom);
      if(!Number.isFinite(scale)||scale<=0)return;
      const left=viewport?.offsetLeft??0,top=viewport?.offsetTop??0;
      const width=viewport?.width??innerWidth,height=viewport?.height??innerHeight;
      node.style.width="max-content";
      node.style.minWidth=`${Math.min(minimum,(width-8)/scale)}px`;
      node.style.maxWidth=`${(width-8)/scale}px`;
      node.style.maxHeight=`${(height-8)/scale}px`;
      node.style.overflow="auto";node.style.overflowWrap="anywhere";
      const control=anchor?.();
      if(control?.isConnected){
        const bounds=control.getBoundingClientRect();
        node.style.left=`${(align==="right"?bounds.right-node.getBoundingClientRect().width:bounds.left)/scale}px`;
        node.style.top=`${bounds.bottom/scale}px`;
      }
      const box=node.getBoundingClientRect();
      const x=Math.max(left+4-box.left,Math.min(0,left+width-4-box.right));
      const y=Math.max(top+4-box.top,Math.min(0,top+height-4-box.bottom));
      node.style.translate=`${x/scale}px ${y/scale}px`;
    };
    fit();const resize=new ResizeObserver(fit);resize.observe(node);
    for(let parent=node.parentElement;parent;parent=parent.parentElement)resize.observe(parent);
    for(let parent=anchor?.()??null;parent;parent=parent.parentElement)resize.observe(parent);
    window.addEventListener("resize",fit);window.addEventListener("scroll",fit,true);
    viewport?.addEventListener("resize",fit);viewport?.addEventListener("scroll",fit);
    return()=>{resize.disconnect();window.removeEventListener("resize",fit);window.removeEventListener("scroll",fit,true);viewport?.removeEventListener("resize",fit);viewport?.removeEventListener("scroll",fit);Object.assign(node.style,original);};
  },[ref,open,anchor,align]);
}
