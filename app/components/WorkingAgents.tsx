"use client";
import type {Agent} from "../lib/types";
import {WorkingBubbles} from "./WorkingBubbles";

export function WorkingAgents({agents,onOpen}:{agents:Agent[];onOpen:(id:string)=>void}){
  const working=agents.filter(agent=>agent.status==="working");
  return <aside data-working-agents aria-label="Working agents" className="quiet-scroll w-56 max-w-[38vw] shrink-0 overflow-y-auto border-l border-hair px-3 py-3 text-[12px]">
    <h2 className="mb-2 flex items-center gap-2 font-semibold">Working agents <span className="text-faint">{working.length}</span></h2>
    {!working.length&&<p className="text-faint">No active turns</p>}
    {working.map(agent=><button key={agent.id} type="button" onClick={()=>onOpen(agent.id)} className="mb-3 block w-full cursor-pointer break-words text-left hover:bg-band" aria-label={`Open ${agent.name||"Working conversation"}`}>
      <span className="flex items-start gap-2"><WorkingBubbles/><span className="min-w-0 font-semibold">{agent.name||"Working conversation"}</span></span>
      <span className="mt-1 block whitespace-pre-wrap break-words text-faint">{agent.activity||"Turn in progress"}</span>
    </button>)}
  </aside>;
}
