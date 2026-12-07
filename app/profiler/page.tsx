"use client";

import {useEffect, useState} from "react";
import styles from "./profiler.module.css";

type Span={start:number;end:number;category?:string;name?:string;turnId?:string};
type Lane={label:string;agentId:string;turns:Span[];tools:Span[];runtimeAvailable:boolean;nativeRuntimeAvailable:boolean;durableTurnObservations:number;tailOnly:boolean;excludedRecords:number;readFailed:boolean};
type Trace={id:string|number;outcome:string;title:string;qualification:string;requestEntryId:number;sourceAgentId:string;sourceTitle:string;requestedAt:number;evidenceAt:number;notifiedAt:number;evidenceEntryIds:number[];segments:Span[];lanes:Lane[];curated?:boolean;revisionAt?:number;notificationMeasured?:boolean;trace?:{assessment:string};milestones?:{kind:string;at:number;evidenceEntryId:number;explanation:string}[];waits?:{kind:string;start:number;end:number|null;explanation:string}[]};
type ForwardTurn={agentId:string;sourceTitle:string;sourceContextEntryId:number;triggerKind:string;startedAt:number;finishedAt:number|null;outcome:string|null};
type Profile={datasetQualification?:string;generatedAt:number;since:number;requests:Trace[];reconciledTraces:{available:boolean;requests:Trace[];scope?:string};forwardTelemetry:{available:boolean;observations:ForwardTurn[]};omitted:number;scope:string;definitions:Record<string,string>};
const categories:Record<string,string>={owner:"Contributor sessions active",coordination:"Coordinator sessions active",parallel:"Both actor groups active",unclassified:"Unclassified time"};
const waitLabels:Record<string,string>={human:"Recorded human waits",queue:"Recorded queue waits",external:"Recorded external waits"};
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
 const [days,setDays]=useState(1),[scope,setScope]=useState("all"),[selected,setSelected]=useState<string|number|null>(null),[qualification,setQualification]=useState("all"),[view,setView]=useState("requests");
 const [refresh,setRefresh]=useState(0);
 useEffect(()=>{const controller=new AbortController();setError("");fetch(`/api/development-profile?since=${Date.now()/1000-days*86400}`,{signal:controller.signal}).then(async response=>{if(!response.ok)throw Error(await response.text());return response.json();}).then(setProfile).catch(e=>{if(!controller.signal.aborted)setError(String(e));});return()=>controller.abort();},[days,refresh]);
 const cohort=profile?(view==="requests"?profile.reconciledTraces.requests:profile.requests):[];
 const owners=[...new Map(cohort.map(row=>[row.sourceAgentId,row.sourceTitle])).entries()];
 const rows=cohort.filter(row=>(scope==="all"||row.sourceAgentId===scope)&&(qualification==="all"||row.qualification===qualification)).sort((a,b)=>(b.evidenceAt-b.requestedAt)-(a.evidenceAt-a.requestedAt));
 const current=rows.find(row=>row.id===selected)??rows[0];
 const leadTimes=rows.filter(row=>view==="historical"||row.qualification==="deployed").map(row=>row.evidenceAt-row.requestedAt).sort((a,b)=>a-b);
 const median=leadTimes.length?(leadTimes[Math.floor((leadTimes.length-1)/2)]+leadTimes[Math.floor(leadTimes.length/2)])/2:0;
 const overall=rows.reduce((n,row)=>n+row.evidenceAt-row.requestedAt,0);
 const unclassified=rows.reduce((n,row)=>n+total(row.segments.filter(s=>s.category==="unclassified")),0);
 const title=(row:Trace)=>row.title.split(" ").slice(0,4).join(" ");
 return <main className={styles.main}>
  <header className={styles.header}><div><a href="/">← Oxroute home</a><h1>Development speed profiler</h1><p>{view==="requests"?"Initial request → recorded deployment or open observation":"Request revision → retained result → Focus notification"}</p></div><button onClick={()=>setRefresh(n=>n+1)}>Refresh traces</button></header>
  <div className={styles.controls}>
   <label>Cohort view <select value={view} onChange={e=>{setView(e.target.value);setScope("all");setQualification("all");}}><option value="requests">Reconciled requests</option><option value="historical">Historical result evidence</option></select></label>
   <label>Time window <select value={days} onChange={e=>setDays(Number(e.target.value))}><option value={1}>Last 24 hours</option><option value={7}>Last 7 days</option><option value={30}>Last 30 days</option></select></label>
   <label>Conversation scope <select value={scope} onChange={e=>setScope(e.target.value)}><option value="all">All owning conversations</option>{owners.map(([id,label])=><option key={id} value={id}>{label}</option>)}</select></label>
   <label>Result qualification <select value={qualification} onChange={e=>setQualification(e.target.value)}><option value="all">All qualifications</option>{view==="requests"?<><option value="deployed">Recorded deployments</option><option value="deployment_unverified">Open or unverified</option></>:<><option value="live">Live outcome reports</option><option value="validated">Validated results</option><option value="prepared">Prepared results</option></>}</select></label>
  </div>
  {error&&<p role="alert" className={styles.error}>{error}</p>}
  {!profile&&!error&&<p role="status">Reading retained request and runtime evidence…</p>}
  {profile&&<>
   <section className={styles.metrics} aria-label="Cohort summary"><div><b>{rows.length}</b><span>{view==="requests"?"Reconciled requests":"Included outcomes"}</span></div><div><b>{leadTimes.length?duration(median):"Unmeasured"}</b><span>{view==="requests"?"Median deployment latency":"Median result latency"}</span></div><div><b>{view==="requests"?rows.filter(r=>r.qualification==="deployment_unverified").length:leadTimes.length?duration(Math.max(...leadTimes)):"Unmeasured"}</b><span>{view==="requests"?"Open deployment traces":"Longest result latency"}</span></div><div><b>{overall?`${Math.round(unclassified/overall*100)}%`:"Unmeasured"}</b><span>Unclassified wall time</span></div></section>
   <p className={styles.scope}>{view==="requests"?(profile.reconciledTraces.scope??"No reconciled request ledger is available in this data source."):profile.scope} {profile.omitted>0&&`${profile.omitted} historical records excluded because request anchors could not be established.`} Data read {date(profile.generatedAt)}.</p>
   {profile.datasetQualification&&<p className={styles.scope}>{profile.datasetQualification}</p>}
   <p className={styles.warning}>{view==="historical"?"Partial historical view: initial-request grouping, deployment timestamps, contributing reviewer lanes, awaiting you and confirmed idle remain unmeasured. ":"Reconciled traces cite inspected initial requests, contributors and milestones. Deployment time is the retained deployment-record time; outcome verification remains separate. "}Activity bars show completed conversation turns, including tool waits and potentially unrelated work. Unclassified intervals do not prove inactivity.</p>
   <div className={styles.legend}>{Object.entries(categories).map(([key,label])=><span key={key}><i className={styles[key]}/>{label}</span>)}</div>
   <div className={styles.layout}>
    <section aria-label="Request timelines" className={styles.requests}><h2>Request timelines</h2>
     {rows.length===0&&<p>No matching {view==="requests"?"reconciled request traces":"structured completion outcomes"} in this interval. Historical result evidence is available in the cohort selector.</p>}
     {rows.map(row=>{const elapsed=row.evidenceAt-row.requestedAt;return <button key={row.id} className={`${styles.request} ${current?.id===row.id?styles.selected:""}`} onClick={()=>setSelected(row.id)} aria-pressed={current?.id===row.id}>
      <span className={styles.rowHeading}><strong>{title(row)}</strong><b>{duration(elapsed)}</b></span>
      <span className={styles.track} aria-label={`${title(row)} activity timeline`}>{row.segments.map((span,i)=><span key={i} className={styles[span.category??"unclassified"]} style={{left:`${(span.start-row.requestedAt)/(elapsed||1)*100}%`,width:`${(span.end-span.start)/(elapsed||1)*100}%`}} title={`${categories[span.category??"unclassified"]}: ${duration(span.end-span.start)}; ${date(span.start)}`}/>)}</span>
      <span className={styles.rowMeta}>{date(row.requestedAt)} · {row.qualification.replace("_"," ")}{(!row.curated||row.notificationMeasured===true)&&` · notification +${duration(row.notifiedAt-row.evidenceAt)}`}</span>
     </button>;})}
    </section>
    {current&&<section className={styles.detail} aria-label="Selected request"><h2>{title(current)}</h2>
     <p><a href={`/#agent/${current.sourceAgentId}`}>Open {current.sourceTitle} context</a></p>
     <dl className={styles.facts}><div><dt>{current.curated?"Initial request":"Request revision"}</dt><dd>{date(current.requestedAt)}</dd></div>{current.curated&&<div><dt>Latest request revision</dt><dd>{date(current.revisionAt!)}</dd></div>}<div><dt>{current.curated?(current.qualification==="deployed"?"Deployment record":"Open through"):"First cited result"}</dt><dd>{date(current.evidenceAt)}</dd></div><div><dt>Focus notification</dt><dd>{current.curated&&current.notificationMeasured!==true?"Unmeasured":date(current.notifiedAt)}</dd></div><div><dt>{current.curated?(current.qualification==="deployed"?"Deployment latency":"Elapsed request age"):"Result latency"}</dt><dd>{duration(current.evidenceAt-current.requestedAt)}</dd></div></dl>
     {current.trace&&<p>{current.trace.assessment}</p>}
     {current.milestones&&current.milestones.length>0&&<><h3>Recorded milestones</h3><ol>{[...current.milestones].sort((a,b)=>a.at-b.at).map(m=><li key={`${m.kind}-${m.evidenceEntryId}`}><strong>{m.kind==="deployment"?"Deployment command":m.kind==="verification"?"Verification report":"Owner result"}: {date(m.at)}</strong><p>{m.explanation}</p></li>)}</ol></>}
     <h3>Elapsed breakdown</h3><div className={styles.breakdown}>{Object.entries(categories).map(([key,label])=><div key={key}><span>{label}</span><b>{duration(total(current.segments.filter(s=>s.category===key)))}</b></div>)}{Object.entries(waitLabels).map(([kind,label])=><div key={kind}><span>{label}</span><b>{current.waits?.some(w=>w.kind===kind)?duration(union(current.waits.filter(w=>w.kind===kind).map(w=>({start:Math.max(current.requestedAt,w.start),end:Math.min(current.evidenceAt,w.end??current.evidenceAt)})).filter(w=>w.start<w.end))):"Unmeasured"}</b></div>)}<div><span>Confirmed idle time</span><b>Unmeasured</b></div></div>
     {current.waits?.map((wait,i)=><p className={styles.rowMeta} key={i}>{wait.kind} wait: {date(wait.start)} → {wait.end?date(wait.end):"open"}. {wait.explanation} Waits may overlap conversation activity.</p>)}
     <h3>Agent activity lanes</h3>
     {current.lanes.map(lane=>{const elapsed=(current.curated?current.evidenceAt:current.notifiedAt)-current.requestedAt;return <div key={lane.label} className={styles.lane}>
      <div className={styles.rowHeading}><a href={`/#agent/${lane.agentId}`}>{lane.label}</a><b>{duration(union(lane.turns))}</b></div>
      <div className={styles.laneTrack}>{lane.turns.map((span,i)=><span key={i} className={lane.label.startsWith("Focus")?styles.coordination:styles.owner} style={{left:`${(span.start-current.requestedAt)/(elapsed||1)*100}%`,width:`${(span.end-span.start)/(elapsed||1)*100}%`}} title={`Completed turn: ${duration(span.end-span.start)}; ${date(span.start)}`}/>)}</div>
      <div className={styles.toolTrack}>{lane.tools.map((span,i)=><span key={i} style={{left:`${(span.start-current.requestedAt)/(elapsed||1)*100}%`,width:`${Math.max(.2,(span.end-span.start)/(elapsed||1)*100)}%`}} title={`${span.name}: ${duration(span.end-span.start)}`}/>)}</div>
      <p className={styles.rowMeta}>{lane.runtimeAvailable?`${lane.turns.length} completed turn observations ${current.curated?(current.qualification==="deployed"?"through deployment":"through observation"):"through notification"}; ${lane.durableTurnObservations} durable observations. ${lane.nativeRuntimeAvailable?`${duration(toolTime(lane))} recorded tool wall time; ${duration(Math.max(0,union(lane.turns)-toolTime(lane)))} unattributed turn remainder.`:"Native tool timing unavailable."} ${lane.tailOnly?"Native log tail only; earlier activity may be missing.":""}`:"Completed turn history unavailable."} {lane.readFailed&&"Runtime read incomplete. "} {lane.excludedRecords>0&&`${lane.excludedRecords} unusable runtime records excluded.`}</p>
     </div>;})}
     <p className={styles.rowMeta}>Native and durable turn observations may overlap; lane durations count their union once. Tool time and recorded waits are inside elapsed time and are not added again. Live qualification records a live outcome report, including artifact updates. Deployment timing is unmeasured without an evidence-bound deployment milestone.</p>
     <details><summary>Evidence identifiers</summary><p>Human revision: {current.requestEntryId}. Owner results: {current.evidenceEntryIds.join(", ")}. Focus result: {current.id}.</p></details>
    </section>}
   </div>
   <section className={styles.definitions}><h2>Forward timing coverage</h2><p>{profile.forwardTelemetry.available?`${profile.forwardTelemetry.observations.length} durable turn observations in the selected interval. These are session observations, not classified requests.`:"Durable turn telemetry is not active in this data source. Historical native-log coverage is shown above."}</p>{profile.forwardTelemetry.observations.filter(turn=>turn.finishedAt===null).map(turn=><p key={`${turn.agentId}-${turn.startedAt}`}><a href={`/#agent/${turn.agentId}`}>{turn.sourceTitle}</a>: open turn since {date(turn.startedAt)}; request attribution pending.</p>)}</section>
   <details className={styles.definitions}><summary>Measurement definitions</summary>{Object.entries(profile.definitions).map(([key,value])=><p key={key}><strong>{key}:</strong> {value}</p>)}</details>
  </>}
 </main>;
}
