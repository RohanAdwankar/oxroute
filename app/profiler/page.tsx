"use client";

import {useEffect, useState} from "react";
import styles from "./profiler.module.css";

type Span={start:number;end:number;category?:string;name?:string;turnId?:string};
type Lane={label:string;agentId:string;turns:Span[];tools:Span[];runtimeAvailable:boolean;tailOnly:boolean;malformedRecords:number};
type Trace={id:number;outcome:string;title:string;qualification:string;requestEntryId:number;sourceAgentId:string;requestedAt:number;evidenceAt:number;notifiedAt:number;evidenceEntryIds:number[];segments:Span[];lanes:Lane[]};
type Profile={generatedAt:number;since:number;requests:Trace[];omitted:number;scope:string;definitions:Record<string,string>};
const categories:Record<string,string>={owner:"Owner session active",coordination:"Focus session active",parallel:"Both sessions active",unclassified:"Unclassified time"};
const duration=(s:number)=>s<60?`${s.toFixed(1)}s`:s<3600?`${Math.floor(s/60)}m ${Math.round(s%60)}s`:`${Math.floor(s/3600)}h ${Math.floor(s%3600/60)}m`;
const date=(at:number)=>new Date(at*1000).toLocaleString();
const total=(spans:Span[])=>spans.reduce((n,s)=>n+s.end-s.start,0);
const union=(spans:Span[])=>{
 const ordered=[...spans].sort((a,b)=>a.start-b.start);let end=-Infinity,sum=0;
 for(const span of ordered){sum+=Math.max(0,span.end-Math.max(end,span.start));end=Math.max(end,span.end);}return sum;
};
const toolTime=(lane:Lane)=>union(lane.tools.flatMap(tool=>lane.turns.map(turn=>({start:Math.max(tool.start,turn.start),end:Math.min(tool.end,turn.end)})).filter(span=>span.start<span.end)));

export default function DevelopmentProfiler(){
 const [profile,setProfile]=useState<Profile|null>(null),[error,setError]=useState("");
 const [days,setDays]=useState(1),[scope,setScope]=useState("all"),[selected,setSelected]=useState<number|null>(null),[qualification,setQualification]=useState("live");
 const [refresh,setRefresh]=useState(0);
 useEffect(()=>{const controller=new AbortController();setError("");fetch(`/api/development-profile?since=${Date.now()/1000-days*86400}`,{signal:controller.signal}).then(async response=>{if(!response.ok)throw Error(await response.text());return response.json();}).then(setProfile).catch(e=>{if(!controller.signal.aborted)setError(String(e));});return()=>controller.abort();},[days,refresh]);
 const rows=(profile?.requests??[]).filter(row=>(scope==="all"||row.outcome.startsWith(scope))&&(qualification==="all"||row.qualification===qualification)).sort((a,b)=>(b.evidenceAt-b.requestedAt)-(a.evidenceAt-a.requestedAt));
 const current=rows.find(row=>row.id===selected)??rows[0];
 const leadTimes=rows.map(row=>row.evidenceAt-row.requestedAt).sort((a,b)=>a-b);
 const median=leadTimes.length?(leadTimes[Math.floor((leadTimes.length-1)/2)]+leadTimes[Math.floor(leadTimes.length/2)])/2:0;
 const overall=rows.reduce((n,row)=>n+row.evidenceAt-row.requestedAt,0);
 const unclassified=rows.reduce((n,row)=>n+total(row.segments.filter(s=>s.category==="unclassified")),0);
 const title=(row:Trace)=>row.title.split(" ").slice(0,4).join(" ");
 return <main className={styles.main}>
  <header className={styles.header}><div><a href="/">← Oxroute home</a><h1>Development speed profiler</h1><p>Request → retained result evidence → Focus notification</p></div><button onClick={()=>setRefresh(n=>n+1)}>Refresh traces</button></header>
  <div className={styles.controls}>
   <label>Time window <select value={days} onChange={e=>setDays(Number(e.target.value))}><option value={1}>Last 24 hours</option><option value={7}>Last 7 days</option><option value={30}>Last 30 days</option></select></label>
   <label>Outcome scope <select value={scope} onChange={e=>setScope(e.target.value)}><option value="all">All recorded outcomes</option><option value="calculator">Calculator outcomes</option><option value="oxroute">Oxroute named outcomes</option></select></label>
   <label>Result qualification <select value={qualification} onChange={e=>setQualification(e.target.value)}><option value="live">Live reports only</option><option value="all">All qualifications</option><option value="validated">Validated results</option><option value="prepared">Prepared results</option></select></label>
  </div>
  {error&&<p role="alert" className={styles.error}>{error}</p>}
  {!profile&&!error&&<p role="status">Reading retained request and runtime evidence…</p>}
  {profile&&<>
   <section className={styles.metrics} aria-label="Cohort summary"><div><b>{rows.length}</b><span>Included outcomes</span></div><div><b>{duration(median)}</b><span>Median result latency</span></div><div><b>{duration(Math.max(0,...leadTimes))}</b><span>Longest result latency</span></div><div><b>{overall?Math.round(unclassified/overall*100):0}%</b><span>Unclassified wall time</span></div></section>
   <p className={styles.scope}>{profile.scope} {profile.omitted>0&&`${profile.omitted} records excluded because request anchors could not be established.`} Data read {date(profile.generatedAt)}.</p>
   <p className={styles.warning}>Activity bars show completed conversation turns, including tool waits and potentially unrelated work. Blank or unclassified intervals do not prove inactivity. Awaiting you and confirmed idle are unmeasured in this historical cohort.</p>
   <div className={styles.legend}>{Object.entries(categories).map(([key,label])=><span key={key}><i className={styles[key]}/>{label}</span>)}</div>
   <div className={styles.layout}>
    <section aria-label="Request timelines" className={styles.requests}><h2>Request timelines</h2>
     {rows.length===0&&<p>No matching structured completion outcomes in this interval.</p>}
     {rows.map(row=>{const elapsed=row.evidenceAt-row.requestedAt;return <button key={row.id} className={`${styles.request} ${current?.id===row.id?styles.selected:""}`} onClick={()=>setSelected(row.id)} aria-pressed={current?.id===row.id}>
      <span className={styles.rowHeading}><strong>{title(row)}</strong><b>{duration(elapsed)}</b></span>
      <span className={styles.track} aria-label={`${title(row)} activity timeline`}>{row.segments.map((span,i)=><span key={i} className={styles[span.category??"unclassified"]} style={{left:`${(span.start-row.requestedAt)/(elapsed||1)*100}%`,width:`${(span.end-span.start)/(elapsed||1)*100}%`}} title={`${categories[span.category??"unclassified"]}: ${duration(span.end-span.start)}; ${date(span.start)}`}/>)}</span>
      <span className={styles.rowMeta}>{date(row.requestedAt)} · {row.qualification} · notification +{duration(row.notifiedAt-row.evidenceAt)}</span>
     </button>;})}
    </section>
    {current&&<section className={styles.detail} aria-label="Selected request"><h2>{title(current)}</h2>
     <p><a href={`/#agent/${current.sourceAgentId}`}>Open outcome context</a></p>
     <dl className={styles.facts}><div><dt>Request revision</dt><dd>{date(current.requestedAt)}</dd></div><div><dt>First cited result</dt><dd>{date(current.evidenceAt)}</dd></div><div><dt>Focus notification</dt><dd>{date(current.notifiedAt)}</dd></div><div><dt>Result latency</dt><dd>{duration(current.evidenceAt-current.requestedAt)}</dd></div></dl>
     <h3>Elapsed breakdown</h3><div className={styles.breakdown}>{Object.entries(categories).map(([key,label])=><div key={key}><span>{label}</span><b>{duration(total(current.segments.filter(s=>s.category===key)))}</b></div>)}<div><span>Awaiting your input</span><b>Unmeasured</b></div><div><span>Confirmed idle time</span><b>Unmeasured</b></div></div>
     <h3>Agent activity lanes</h3>
     {current.lanes.map(lane=>{const elapsed=current.notifiedAt-current.requestedAt;return <div key={lane.label} className={styles.lane}>
      <div className={styles.rowHeading}><a href={`/#agent/${lane.agentId}`}>{lane.label}</a><b>{duration(union(lane.turns))}</b></div>
      <div className={styles.laneTrack}>{lane.turns.map((span,i)=><span key={i} className={lane.label.startsWith("Focus")?styles.coordination:styles.owner} style={{left:`${(span.start-current.requestedAt)/(elapsed||1)*100}%`,width:`${(span.end-span.start)/(elapsed||1)*100}%`}} title={`Completed turn: ${duration(span.end-span.start)}; ${date(span.start)}`}/>)}</div>
      <div className={styles.toolTrack}>{lane.tools.map((span,i)=><span key={i} style={{left:`${(span.start-current.requestedAt)/(elapsed||1)*100}%`,width:`${Math.max(.2,(span.end-span.start)/(elapsed||1)*100)}%`}} title={`${span.name}: ${duration(span.end-span.start)}`}/>)}</div>
      <p className={styles.rowMeta}>{lane.runtimeAvailable?`${lane.turns.length} completed turns through notification; ${duration(toolTime(lane))} tool wall time; ${duration(Math.max(0,union(lane.turns)-toolTime(lane)))} non-tool turn remainder. ${lane.tailOnly?"Native log tail only; earlier activity may be missing.":""}`:"Native runtime history unavailable."} {lane.malformedRecords>0&&`${lane.malformedRecords} malformed runtime records excluded.`}</p>
     </div>;})}
     <p className={styles.rowMeta}>Turn totals can overlap across agents. Tool time is inside turn time and is not added again. Live qualification records a reported deployment; exact deployment timing requires a deployment event.</p>
     <details><summary>Evidence identifiers</summary><p>Human revision: {current.requestEntryId}. Owner results: {current.evidenceEntryIds.join(", ")}. Focus result: {current.id}.</p></details>
    </section>}
   </div>
   <details className={styles.definitions}><summary>Measurement definitions</summary>{Object.entries(profile.definitions).map(([key,value])=><p key={key}><strong>{key}:</strong> {value}</p>)}</details>
  </>}
 </main>;
}
