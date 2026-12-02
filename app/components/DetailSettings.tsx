"use client";
import type {usePresentation} from "../lib/presentation";
import {Icon} from "./Icon";

export function DetailSettings({detail}:{detail:ReturnType<typeof usePresentation>}){
  const {view,state,change,error,pending}=detail;
  const apply=(mutation:Parameters<typeof change>[0])=>{void change(mutation).catch(()=>{});};
  return <fieldset className="detail-settings mb-5 border-b border-hair pb-4" style={{containerType:"inline-size"}} disabled={pending||!view}>
    <legend className="mb-2 text-[13px] font-semibold">Information detail</legend>
    <div className="mb-3 flex items-center gap-2 text-[12.5px]">
      <select aria-label="Detail profile" value={state?.profile??"default"} onChange={event=>apply({action:"profile",name:event.target.value})} className="min-w-0 flex-1 bg-transparent py-1">
        {state?.profile==="custom"&&<option value="custom" disabled>Customized detail</option>}
        {Object.keys(view?.profiles??{}).map(name=><option key={name} value={name}>{name[0].toUpperCase()+name.slice(1)} detail</option>)}
      </select>
      <button type="button" aria-label="Save personal default" title="Save personal default" onClick={()=>apply({action:"save-default"})} className="cursor-pointer p-2 disabled:opacity-40"><Icon name="pin" size={14}/></button>
      <button type="button" aria-label="Use personal default" title="Use personal default" disabled={!state?.personalDefault||pending} onClick={()=>apply({action:"profile",name:"personal"})} className="cursor-pointer p-2 disabled:opacity-40"><Icon name="refresh" size={14}/></button>
    </div>
    {state?.matchesPersonalDefault&&<p className="mb-2 text-[11px] text-faint">Personal default applied</p>}
    {view?.fields.map(field=><label key={field.key} className="detail-field flex items-center justify-between gap-3 py-1 text-[12.5px]">
      {field.label}
      {field.kind==="boolean"?<input type="checkbox" aria-label={field.label} checked={Boolean(state?.values[field.key])} onChange={event=>apply({action:"set",values:{[field.key]:event.target.checked}})}/>:<select aria-label={field.label} value={String(state?.values[field.key])} onChange={event=>apply({action:"set",values:{[field.key]:event.target.value}})} className="max-w-[55%] bg-transparent py-1">{field.choices?.map(choice=><option key={choice.value} value={choice.value}>{choice.label}</option>)}</select>}
    </label>)}
    {error&&<p role="alert" className="text-[12px] text-remove">{error}</p>}
  </fieldset>;
}
