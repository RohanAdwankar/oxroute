"use client";
import {useContext,useEffect,useRef,useState} from "react";
import {EmbeddedReviews,ConversationCards,ConversationReferences} from "./FocusContext";
import {GitReview} from "./GitReview";
import {Icon} from "./Icon";

/** A review is as tall as a screen whether or not it is drawn, so only the ones in view need their diff in the page. */
function useInView<T extends HTMLElement>(active:boolean) {
  const ref=useRef<T>(null),[near,setNear]=useState(false);
  useEffect(()=>{
    const element=ref.current;
    if(!active||!element)return;
    let root:HTMLElement|null=element.parentElement;
    while(root&&!/(auto|scroll)/.test(getComputedStyle(root).overflowY))root=root.parentElement;
    const observer=new IntersectionObserver(([entry])=>setNear(entry.isIntersecting),{root,rootMargin:"100% 0px"});
    observer.observe(element);
    return()=>observer.disconnect();
  },[active]);
  return [ref,near&&active] as const;
}

export function FocusReview({id,initiallyExpanded=true}:{id:string;initiallyExpanded?:boolean}) {
  const context=useContext(EmbeddedReviews);
  const [expanded,setExpanded]=useState(initiallyExpanded),[revision,setRevision]=useState(id);
  const [body,near]=useInView<HTMLDivElement>(expanded);
  const owner=context?.owners.get(id);
  if(!owner||!context)return null;
  return <section data-focus-review={id} aria-label={`Review from ${owner.name}`} className="my-3 min-w-0 bg-paper">
    <button type="button" aria-label={`${expanded?"Collapse":"Expand"} review from ${owner.name}`} aria-expanded={expanded} onClick={()=>setExpanded(value=>!value)} className="flex w-full cursor-pointer items-center gap-2 py-2 text-left text-[12px] text-mid"><Icon name="diff"/>Change review · {owner.name}</button>
    {expanded&&<div ref={body} className="flex h-[65vh] min-h-64 flex-col overflow-hidden">{near&&<ConversationCards.Provider value={null}><ConversationReferences.Provider value={null}><EmbeddedReviews.Provider value={null}><GitReview key={revision} agentId={owner.id} reviewId={revision} active onRevised={setRevision} onClose={()=>setExpanded(false)} onQuote={quote=>{context.quote(quote);setExpanded(false);}}/></EmbeddedReviews.Provider></ConversationReferences.Provider></ConversationCards.Provider>}</div>}
  </section>;
}
