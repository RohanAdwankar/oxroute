"use client";

import { Fragment, useEffect, useMemo, useRef, useState } from "react";

import { clip, clock, flatten } from "../lib/format";
import {attention, type InboxRow} from "../lib/inbox";
import type { Agent, InboxItem } from "../lib/types";
import { Icon } from "./Icon";
import {api} from "../lib/api";
import {startInboxDrag} from "../lib/inbox-context";
import {ConversationLink} from "./ConversationLink";
import {sourcePreview,sourceSegments,sourceText} from "../lib/inbox-text";

function SourceText({source,text}: {source:string;text:string}) {
  const parts=useMemo(()=>sourceSegments(source,text),[source,text]);
  return <>{parts.map((part,index)=>part.code?<pre key={index} tabIndex={0} aria-label="Source code"
    onKeyDown={event=>{if(["ArrowDown","ArrowUp","PageDown","PageUp","Home","End"," "].includes(event.key))event.stopPropagation();}}
    className="quiet-scroll my-2 max-w-full overflow-auto whitespace-pre-wrap break-words tnum text-[.95em]">
    <code>{sourceText(source,part.text)}</code>
  </pre>:<span key={index}>{sourceText(source,part.text)}</span>)}</>;
}

/**
 * The sidebar, and the whole point of the interface.
 *
 * Two groups: what is waiting on a decision, and what has already been
 * settled. An item is one decision, so the list never grows a second kind of
 * control -- you open it, and the main column asks where it goes.
 */
export function Inbox({
  items,
  connectors,
  rows,
  onShowDone,
  agents,
  selected,
  onSelect,
  onAction,
  onClear,
  onRefresh,
  busy,
  waitingCount,
  cursor,
  active,
  onCollapse,
}: {
  items: InboxItem[];
  connectors?: {source: string; configured: boolean; lastSync: number | null; error: string | null;partial?:boolean}[];
  /// The column as it is drawn; the cursor counts these.
  rows: InboxRow[];
  onShowDone: () => void;
  agents: Agent[];
  selected: string | null;
  onSelect: (item: InboxItem) => void;
  onAction:(item:InboxItem,action:string,draft?:string)=>Promise<NonNullable<InboxItem["review"]>>;
  onClear: () => void;
  onRefresh: () => Promise<void>;
  waitingCount?: number;
  busy: boolean;
  /// Which row the keyboard is on, as an index into `rows`.
  cursor: number;
  /// True when the keyboard is driving this column.
  active: boolean;
  onCollapse: () => void;
}) {
  const waiting = waitingCount ?? items.filter(item=>attention(item)==="response_needed").length;
  const unreviewed=items.filter(item=>attention(item)==="unreviewed").length;
  const incomplete=connectors?.some(source=>source.configured&&(source.partial||source.error));
  const name = (id: string) => agents.find((a) => a.id === id)?.name || "Existing conversation";
  const [refreshing, setRefreshing] = useState(false);
  const sourceStatus = connectors?.filter(source => source.configured).map(source => `${source.source === "outlook-inbox" ? "Outlook" : "Slack"}: ${source.error ? `${source.partial ? "partial sync: " : ""}${source.error}` : source.lastSync ? "synced" : "loading"}`).join("\n");
  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try { await onRefresh(); } finally { setRefreshing(false); }
  };

  return (
    <aside className="flex h-full w-full flex-col bg-card">
      <div data-inbox-header className="flex min-w-0 min-h-[var(--bar)] shrink-0 flex-wrap items-center gap-y-1 border-b border-rule px-[18px] py-1">
        <span className="min-w-0 max-w-full text-[14px] font-semibold [overflow-wrap:anywhere]">Inbox</span>
        <span className="min-w-1 flex-1" />
        <span className="min-w-0 max-w-full text-[11.5px] text-faint [overflow-wrap:anywhere]">
          {waiting ? `${waiting} waiting` : unreviewed ? `${unreviewed} to review` : incomplete ? "sync incomplete" : "all clear"}
        </span>
        <button type="button" onClick={() => void refresh()} disabled={refreshing} aria-label="Refresh inbox" aria-busy={refreshing} title={["Refresh inbox", sourceStatus].filter(Boolean).join("\n")} className="ml-3 cursor-pointer text-faint hover:text-ink disabled:cursor-default disabled:opacity-50"><span className={refreshing ? "block animate-spin motion-reduce:animate-none" : "block"}><Icon name="refresh" size={14} /></span></button>
        <button type="button" onClick={onClear} disabled={busy || !items.some(item=>item.state==="waiting"&&!item.contextSubmission)} aria-label="Clear all inbox arrivals" title="Clear all" className="ml-3 cursor-pointer text-faint hover:text-ink disabled:cursor-default disabled:opacity-30"><Icon name="discard" size={14} /></button>
        <button
          type="button"
          onClick={onCollapse}
          aria-label={selected ? "Exit routing" : "collapse inbox"}
          title={selected ? "Exit routing (Escape)" : "collapse inbox"}
          className="ml-3 cursor-pointer text-[18px] leading-none text-faint hover:text-ink"
        >
          <Icon name="collapse" size={18} />
        </button>
      </div>

      <div data-inbox-scroll className="quiet-scroll min-w-0 flex-1 overflow-x-hidden overflow-y-auto">
        {items.length === 0 && (
          <p className="px-[18px] py-6 text-[11.5px] text-faint">
            New incoming messages and direct mentions appear here.
          </p>
        )}

        {rows.map((row, index) =>
          row.kind === "band" ? (
            <Band
              key="done"
              label={`Handled · ${row.count}`}
              focused={active && index === cursor}
              onClick={onShowDone}
            />
          ) : (
            <Fragment key={row.item.group?.key??row.item.signal.id}>
              {(index===0||rows[index-1].kind!=="item"||attention((rows[index-1] as {kind:"item";item:InboxItem}).item)!==attention(row.item))&&<Band label={attention(row.item)==="response_needed"?"Waiting on you":attention(row.item)==="unreviewed"?"To review":"Handled"} strong/>}
              <Row
                item={row.item}
                selected={selected === row.item.signal.id||Boolean(row.item.group?.members.some(member=>member.id===selected))}
                focused={active && index === cursor}
                onSelect={onSelect}
                onAction={onAction}
                busy={busy}
                targetAvailable={Boolean(row.item.suggested&&agents.some(agent=>agent.id===row.item.suggested))}
                name={name}
              />
            </Fragment>
          ),
        )}
      </div>
    </aside>
  );
}

function Band({
  label,
  strong,
  focused,
  onClick,
}: {
  label: string;
  strong?: boolean;
  focused?: boolean;
  onClick?: () => void;
}) {
  const skin = `w-full border-y border-rule bg-band px-[18px] py-2 text-left first:border-t-0 ${
    focused ? "border-l-[3px] border-l-ink pl-[15px]" : ""
  }`;
  const text = `text-[11px] ${strong ? "text-ink" : "text-faint"}`;
  if (!onClick) {
    return (
      <div className={skin}>
        <span className={text}>{label}</span>
      </div>
    );
  }
  return (
    <button
      type="button"
      onClick={onClick}
      title="Show or hide what is settled"
      className={`${skin} cursor-pointer hover:text-ink`}
    >
      <span className={text}>{label}</span>
    </button>
  );
}

function Row({item,selected,focused,onSelect,onAction,busy,targetAvailable,name}: {
  item:InboxItem;selected:boolean;focused:boolean;busy:boolean;targetAvailable:boolean;
  onSelect:(item:InboxItem)=>void;
  onAction:(item:InboxItem,action:string,draft?:string)=>Promise<NonNullable<InboxItem["review"]>>;
  name:(id:string)=>string;
}) {
  const waiting=item.state==="waiting",status=attention(item),{signal}=item;
  const preview=useMemo(()=>clip(flatten(sourcePreview(signal.source,item.display?.preview??signal.text)),130),[signal.source,signal.text,item.display?.preview]);
  const storageId=item.group?.key??signal.id,storedDraft=item.group?.draft??item.review?.draft;
  const draftContextRevision=item.group?item.group.draftContextRevision:item.review?.draftContextRevision;
  const [historyOpen,setHistoryOpen]=useState(false),[history,setHistory]=useState<Awaited<ReturnType<typeof api.inboxHistory>>["messages"]>([]),[hasEarlier,setHasEarlier]=useState(false),[historyBusy,setHistoryBusy]=useState(false);
  const row=useRef<HTMLDivElement>(null),dirty=useRef(false),acting=useRef(false);
  const [pendingAction,setPendingAction]=useState(""),[error,setError]=useState("");
  const pending=Boolean(pendingAction);
  const [draft,setDraft]=useState(storedDraft??""),[draftOpen,setDraftOpen]=useState(Boolean(storedDraft));
  useEffect(()=>{if(selected)row.current?.scrollIntoView({block:"start"});else if(focused)row.current?.scrollIntoView({block:"nearest"});},[focused,selected]);
  useEffect(()=>{
    const local=localStorage.getItem(`oxroute.inboxDraft:${storageId}`);
    if(local!==null){setDraft(local);setDraftOpen(true);dirty.current=local!==(storedDraft??"");}
  },[storageId]);
  useEffect(()=>{if(!dirty.current&&storedDraft!=null){setDraft(storedDraft);setDraftOpen(true);localStorage.setItem(`oxroute.inboxDraft:${storageId}`,storedDraft);}},[storedDraft,storageId]);
  const loadHistory=async(earlier=false,signal?:AbortSignal)=>{
    setHistoryBusy(true);
    try{
      const result=await api.inboxHistory(item.signal.id,earlier?history[0]:undefined,signal);if(signal?.aborted)return;
      setHistory(previous=>{const merged=new Map(previous.map(message=>[message.id,message]));for(const message of result.messages)merged.set(message.id,message);return [...merged.values()].sort((a,b)=>a.at-b.at||a.id.localeCompare(b.id));});
      if(earlier||history.length===0)setHasEarlier(result.hasEarlier);
    }catch(error){if(!signal?.aborted)setError(error instanceof Error?error.message:"Could not load thread");}
    finally{if(!signal?.aborted)setHistoryBusy(false);}
  };
  useEffect(()=>{if(!historyOpen)return;const controller=new AbortController();void loadHistory(false,controller.signal);return()=>controller.abort();},[historyOpen,item.contextRevision,storageId]);
  const act=async(action:string,text?:string)=>{
    const routingAction=action==="route"||action==="route_new";
    if(routingAction&&acting.current)return;
    if(routingAction)acting.current=true;
    setPendingAction(action);setError("");
    try{const result=await onAction(item,action,text);if(action==="draft"||action==="save_draft"){dirty.current=false;if(result.draft!=null){setDraft(result.draft);localStorage.setItem(`oxroute.inboxDraft:${storageId}`,result.draft);}}}
    catch(error){setError(error instanceof Error?error.message:"Could not update Inbox item");}
    finally{if(routingAction)acting.current=false;setPendingAction("");}
  };
  const creating=waiting&&!item.destination&&item.recommendation?.action==="spawn";
  const routing=pendingAction==="route"||pendingAction==="route_new";
  const footer=routing?(creating?"Creating conversation…":"Routing context…"):status==="context_submitted"?(item.pendingSubmission?"Sending context":"Context submitted"):status==="resolved"?"Resolved":status==="answered"?"Answered in source":status==="no_response_needed"?"No response needed":waiting?item.suggested?`${item.destination?.blocked?"Paused · ":item.destination?"↳ ":"→ "}${name(item.suggested)}`:item.recommendation?.action==="spawn"?"→ New agent":item.recommendation?.action==="discard"?"→ Dismiss":"not routed yet":item.outcome||"done";
  const submitted=waiting&&item.contextSubmission;
  const submissionStatus=status==="context_submitted"?(item.review?.state==="response_needed"?" · Reply pending":""):` · ${footer}`;
  const canRoute=waiting&&(creating||targetAvailable)&&!item.destination?.blocked;
  const disabled=busy||pending;
  const actionClass="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center text-faint hover:text-ink disabled:cursor-default disabled:opacity-30";
  return <div ref={row} data-inbox-item data-inbox-attention={status} data-inbox-thread={item.group?.key} aria-current={selected||focused} className={["group min-w-0 w-full border-b border-hair border-l-[3px] py-[13px] pr-[18px] pl-[15px]",selected?"border-l-ink bg-wash":focused?"border-l-edge bg-wash/60":"border-l-transparent hover:bg-paper"].join(" ")}>
    <button type="button" draggable onDragStart={event=>startInboxDrag(event,item)} onClick={()=>onSelect(item)} aria-label="Open Inbox item" title="Open or drag source" className="flex min-w-0 w-full cursor-pointer flex-col gap-[5px] text-left">
      <span className="flex min-w-0 max-w-full flex-wrap items-center gap-[7px]">
        <time dateTime={new Date((item.group?.latestAt??signal.at)*1000).toISOString()} title={new Date((item.group?.latestAt??signal.at)*1000).toLocaleString()} className="max-w-full shrink-0 tnum text-[9.5px] text-faint [overflow-wrap:anywhere]">{new Date((item.group?.latestAt??signal.at)*1000).toDateString()===new Date().toDateString()?clock(item.group?.latestAt??signal.at):new Date((item.group?.latestAt??signal.at)*1000).toLocaleDateString(undefined,{month:"short",day:"numeric"})}</time>
        <span className="max-w-full shrink-0 tnum border border-rule px-[5px] text-[9.5px] text-mid [overflow-wrap:anywhere]">{signal.source==="outlook-inbox"?"Outlook":signal.source==="slack-inbox"?"Slack":signal.source}</span>
        {(item.display?.label??signal.label)&&<span title={item.display?.label??signal.label} className="min-w-0 max-w-full truncate tnum text-[9.5px] text-faint">{item.display?.label??signal.label}</span>}
      </span>
      {!selected&&<span className={`min-w-0 max-w-full break-words [overflow-wrap:anywhere] text-[11.5px] leading-[1.4] ${waiting?"text-ink":"text-faint"}`}>{signal.text?preview:`${signal.attachments.length} attachment(s)`}</span>}
    </button>
    {selected&&<div tabIndex={0} aria-label="Selected source message" onKeyDown={event=>{if(["ArrowDown","ArrowUp","PageDown","PageUp","Home","End"," "].includes(event.key))event.stopPropagation();}} className="my-3 whitespace-pre-wrap text-[13px] leading-relaxed [overflow-wrap:anywhere]"><SourceText source={signal.source} text={item.display?.preview??signal.text}/>{!signal.text&&`${signal.attachments.length} attachment(s)`}</div>}
    <div aria-live="polite" className="mt-1 flex min-w-0 items-center gap-1">
      {Boolean(item.group&&item.group.historyCount>1)&&<button type="button" aria-label="Show thread history" aria-expanded={historyOpen} title="Thread history" onClick={()=>setHistoryOpen(open=>!open)} className="flex shrink-0 cursor-pointer items-center gap-1 text-[10px] text-faint"><Icon name="thread" size={12}/>{item.group!.historyCount}</button>}
      {submitted?<ConversationLink id={submitted.agentId} entry={submitted.entryId} title={`Context in ${name(submitted.agentId)}`} aria-label={`Context in ${name(submitted.agentId)}${submissionStatus}`} className="min-w-0 flex-1 truncate text-left tnum text-[10px] text-faint">Context sent{submissionStatus}</ConversationLink>:<button type="button" onClick={()=>onSelect(item)} title={item.suggested?`${item.destination?"Confirmed":"Suggested"} destination: ${name(item.suggested)}. Open routing options.`:item.review?.reason||item.recommendation?.reason||"Open routing options"} className={`min-w-0 flex-1 cursor-pointer truncate text-left tnum text-[10px] ${waiting&&!item.destination&&["response_needed","unreviewed"].includes(status)?"text-hold":"text-faint"}`}>{footer}</button>}
      <div className="flex shrink-0 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
        <button type="button" disabled={disabled||!canRoute} aria-busy={routing} onClick={()=>void act(creating?"route_new":"route")} aria-label={creating?"Create new agent":canRoute?`Route to ${name(item.suggested!)}`:"Route to suggested conversation"} title={routing?footer:creating?"Create and open conversation":canRoute?`Route to ${name(item.suggested!)}`:"Choose a conversation"} className={actionClass}><span className={routing?"animate-spin":""}><Icon name={routing?"refresh":"send"} size={13}/></span></button>
        <button type="button" disabled={disabled} onClick={()=>{setDraftOpen(true);void act("draft");}} aria-label={draft?"Regenerate inline response":"Generate inline response"} title="Draft a response here" className={actionClass}><Icon name="refresh" size={13}/></button>
        <button type="button" disabled={busy} onClick={()=>void act(status==="resolved"?"reopen":"resolve")} aria-label={status==="resolved"?"Review again":"Mark resolved"} title={status==="resolved"?"Review again":item.group?`Resolve ${item.group.members.length} messages`:"Mark resolved"} className={actionClass}><Icon name={status==="resolved"?"restore":"tick"} size={13}/></button>
      </div>
    </div>
    {historyOpen&&<div aria-label="Thread history" className="quiet-scroll mt-2 max-h-52 overflow-y-auto">
      {hasEarlier&&<button type="button" aria-label="Earlier messages" title="Earlier messages" disabled={historyBusy} onClick={()=>void loadHistory(true)} className={actionClass}><Icon name="arrowUp" size={13}/></button>}
      {history.map(message=><div key={message.id} className="mb-2 min-w-0 text-[11px] leading-relaxed [overflow-wrap:anywhere]">
        <div className="flex items-center gap-2 text-[9px] text-faint"><time dateTime={new Date(message.at*1000).toISOString()}>{new Date(message.at*1000).toLocaleString()}</time><span className="min-w-0 flex-1 truncate">{message.author}</span>{message.sourceUrl&&<a href={message.sourceUrl} target="_blank" rel="noreferrer" aria-label="Open thread source" title="Open source"><Icon name="external" size={11}/></a>}</div>
        <div className="whitespace-pre-wrap"><SourceText source={signal.source} text={message.text}/></div>
      </div>)}
      {historyBusy&&<span className="text-[10px] text-faint">Loading history…</span>}
    </div>}
    {draftOpen&&draftContextRevision!=null&&draftContextRevision!==item.contextRevision&&<p className="mt-1 text-[10px] text-faint">Draft from earlier context</p>}
    {draftOpen&&<textarea readOnly={pending} aria-label="Local Inbox response" placeholder={pending?"Generating response…":"Local draft"} value={draft} onChange={event=>{dirty.current=true;setDraft(event.target.value);localStorage.setItem(`oxroute.inboxDraft:${storageId}`,event.target.value);}} onBlur={()=>{if(dirty.current&&!pending)void act("save_draft",draft);}} className="mt-2 block min-h-20 max-h-48 w-full min-w-0 resize-y bg-transparent text-[12px] leading-relaxed outline-none [overflow-wrap:anywhere]"/>}
    {error&&<p role="alert" className="mt-1 break-words text-[11px] text-mid">{error}</p>}
  </div>;
}
