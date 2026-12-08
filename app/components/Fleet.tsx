"use client";

import {useRecommendationExposure} from "../lib/recommendation-exposure";
import { useEffect, useRef, useState, type ReactNode } from "react";

import {api} from "../lib/api";
import { clip, since } from "../lib/format";
import { Icon } from "./Icon";
import { Markdown } from "./Markdown";
import { TagChip } from "./Tags";
import type { Agent, InboxItem, ModelInfo } from "../lib/types";

const DOT: Record<string, string> = {
  working: "bg-ok",
  stalled: "bg-hold",
  complete: "bg-[#c9c1b5]",
};

/**
 * The main column.
 *
 * With nothing selected it is the fleet. With a signal selected it is the
 * same fleet with ticks, because "which agents does this go to" and "what is
 * running" are the same question asked twice.
 */
export function Fleet({
  agents,
  archivedCount,
  showArchived,
  onShowArchived,
  models,
  defaultModel,
  messages,
  tags,
  routing,
  ticked,
  onToggle,
  onOpen,
  onPin,
  onSend,
  onSpawn,
  onDiscard,
  busy,
  renderActions,
  paneActions,
  onArchive,
}: {
  agents: Agent[];
  archivedCount: number;
  showArchived: boolean;
  onShowArchived: () => void;
  models: ModelInfo[];
  defaultModel: string;
  messages: Record<string, string>;
  tags: Record<string, string[]>;
  routing: InboxItem | null;
  /// The name of the session a companion is being picked for, if one is.
  ticked: Set<string>;
  onToggle: (id: string) => void;
  onOpen: (id: string) => void;
  onPin: (id: string, pinned: boolean) => void;
  onSend: () => void;
  onSpawn: (model: string) => void;
  onDiscard: () => void;
  busy: boolean;
  renderActions?: (agent: Agent) => ReactNode;
  paneActions?: ReactNode;
  onArchive?: (agent: Agent, archived: boolean) => void;
}) {
  // Which model a new agent gets. It also picks the harness, since a model
  // belongs to exactly one.
  const recommendationElement = useRef<HTMLDivElement>(null);
  useRecommendationExposure(routing?.recommendation?.recommendationId, recommendationElement);
  const [context,setContext]=useState<{id:string;text?:string;error?:string}|null>(null);
  const [contextRetry,setContextRetry]=useState(0);
  const contextId=routing&&["outlook-inbox","slack-inbox"].includes(routing.signal.source)?routing.signal.id:null;
  const contextKey=routing?.group?.key??contextId;
  useEffect(()=>{
    if(!contextId||routing?.display?.text)return;
    let live=true;setContext(current=>current?.id===contextKey?{id:contextKey!,text:current.text}:{id:contextKey!});
    api.inboxItem(contextId).then(item=>{if(live)setContext({id:contextKey!,text:item.display?.text||item.signal.text});},()=>{if(live)setContext(current=>({id:contextKey!,text:current?.id===contextKey?current.text:undefined,error:"Could not load conversation."}));});
    return()=>{live=false;};
  },[contextKey,routing?.contextRevision,contextRetry]);
  const contextText=routing?.display?.text||(context?.id===contextKey?context.text:undefined);
  const [model, setModel] = useState("");
  const chosen = model || defaultModel || models[0]?.id || "";
  const [order,setOrder]=useState<string[]|null>(null);
  const roster=agents.map(agent=>agent.id).join(",");
  useEffect(()=>{if(order===null&&agents.length)setOrder(agents.map(agent=>agent.id));},[roster,order,agents]);
  const visible=order??agents.map(agent=>agent.id);
  const byId=new Map(agents.map(agent=>[agent.id,agent]));
  const arrivals=agents.filter(agent=>!visible.includes(agent.id));
  const shown=routing?agents:visible.flatMap(id=>byId.has(id)?[byId.get(id)!]:[]);

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div ref={recommendationElement} className="flex min-h-[var(--bar)] shrink-0 items-center gap-3 border-b border-rule px-[var(--pane-x)]">
        {routing ? (
          <>
            <span className="shrink-0 text-[12px] text-faint">Send this to</span>
            {routing.sourceUrl && <a href={routing.sourceUrl} target="_blank" rel="noreferrer" aria-label="Open source message" title="Open source message" className="text-faint hover:text-ink"><Icon name="external" size={14} /></a>}
            <span className="truncate text-[14px]">
              {routing.signal.text
                ? `“${clip(routing.display?.preview ?? routing.signal.text, 120)}”`
                : `${routing.signal.attachments.length} attachment(s)`}
            </span>
            {routing.recommendation?.action === "discard" ? <button type="button" disabled={busy} onClick={onDiscard} aria-label="Dismiss" title={routing.recommendation.reason} className="ml-auto shrink-0 cursor-pointer text-[11.5px] text-faint hover:text-ink disabled:cursor-default disabled:opacity-40">Dismiss</button> : routing.recommendation && <span className="ml-auto truncate text-[11.5px] text-faint" title={routing.recommendation.reason} aria-label="Suggested route">
              {routing.recommendation.action === "existing" ? routing.recommendation.agentIds.map(id => agents.find(agent => agent.id === id)?.name ?? "Conversation").join(", ") : "New agent"}
            </span>}
          </>
        ) : (
          <>
            <span className="text-[15px] font-semibold">{showArchived ? "Archived" : "Fleet"}</span>
            <span className="text-[12.5px] text-faint">
              {shown.length === 0
                ? showArchived ? "empty" : "nothing running"
                : `${shown.length} agent${shown.length === 1 ? "" : "s"}`}
            </span>
            <span className="flex-1" />
        {arrivals.length>0&&<button type="button" aria-label={`Show ${arrivals.length} new cards`} onClick={()=>setOrder([...arrivals.map(agent=>agent.id),...visible])} className="cursor-pointer bg-card px-2 py-1 text-[12px] text-ink">↑ {arrivals.length} new {arrivals.length===1?"card":"cards"}</button>}
            <button
              type="button"
              onClick={onShowArchived}
              aria-label={showArchived ? "back to fleet" : `show ${archivedCount} archived sessions`}
              title={showArchived ? "Back to fleet" : `Archived sessions (${archivedCount})`}
              className="flex h-8 w-8 cursor-pointer items-center justify-center text-mid hover:text-ink"
            >
              <Icon name={showArchived ? "back" : "archive"} />
            </button>
          </>
        )}
        {paneActions}
      </div>

      {routing && ["outlook-inbox", "slack-inbox"].includes(routing.signal.source) && <div aria-label="Conversation context" className="quiet-scroll min-w-0 max-h-[35vh] shrink-0 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere] border-b border-rule px-7 py-3 text-[13px] leading-relaxed">{contextText??(context?.id===contextKey&&context.error?"":"Loading conversation…")}{context?.id===contextKey&&context.error&&<span role="alert"> {context.error} <button type="button" aria-label="Retry conversation context" title="Retry" onClick={()=>setContextRetry(value=>value+1)}><Icon name="refresh" size={14}/></button></span>}</div>}
      <div className="quiet-scroll min-h-0 flex-1 overflow-y-auto px-7 py-[26px]">
        {shown.length === 0 ? (
          <p className="max-w-[46ch] text-[13px] leading-relaxed text-faint">
            {showArchived
              ? "No archived sessions."
              : "No agents yet. Message the Slack app, or pick something in the inbox and start an agent for it."}
          </p>
        ) : (
          <div
            className="grid content-start gap-5"
            style={{
              gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 334px), 1fr))",
            }}
          >
            {shown.map((agent) => (
              <Card
                key={agent.id}
                agent={agent}
                preview={messages[agent.id]}
                tags={tags[agent.id] ?? []}
                routing={routing !== null}
                ticked={ticked.has(agent.id)}
                suggested={routing?.suggested === agent.id || !!routing?.recommendation?.agentIds.includes(agent.id)}
                onToggle={() => onToggle(agent.id)}
                onOpen={() => onOpen(agent.id)}
                onPin={() => onPin(agent.id, !agent.pinned)}
                actions={!routing&&!showArchived?renderActions?.(agent):null}
                onArchive={!routing&&onArchive?()=>onArchive(agent,!showArchived):undefined}
                archived={showArchived}
              />
            ))}
          </div>
        )}
      </div>

      {routing && (
        <footer className="flex shrink-0 items-center gap-3 border-t border-rule bg-card px-7 py-4">
          <button
            type="button"
            disabled={busy || ticked.size === 0}
            onClick={onSend}
            aria-label={ticked.size === 0 ? "pick an agent" : `send to ${ticked.size} agent${ticked.size === 1 ? "" : "s"}`}
            title={ticked.size === 0 ? "Pick an agent" : `Send to ${ticked.size} agent${ticked.size === 1 ? "" : "s"}`}
            className="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-[3px] bg-ink text-paper disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Icon name="send" />
          </button>
          <span className="flex min-w-0 items-stretch">
            <button
              type="button"
              disabled={busy || !chosen}
              onClick={() => onSpawn(chosen)}
              aria-label="start a new agent"
              title="Start a new agent"
              className="relative flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-l-[3px] border border-edge text-ink disabled:opacity-40"
            >
              <Icon name="plus" />
            </button>
            <select
              value={chosen}
              onChange={(event) => setModel(event.target.value)}
              disabled={busy}
              aria-label="model for the new agent"
              className="tnum min-w-0 cursor-pointer rounded-r-[3px] border border-l-0 border-edge bg-wash px-3 text-[12.5px] text-ink outline-none disabled:opacity-40"
            >
              {models.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label} · {option.backend}
                </option>
              ))}
            </select>
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={onDiscard}
            aria-label="discard"
            title="Discard"
            className="relative flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-[3px] border border-rule text-mid hover:text-ink disabled:opacity-40"
          >
            <Icon name="discard" />
          </button>
        </footer>
      )}
    </section>
  );
}

function Card({
  agent,
  preview,
  tags,
  routing,
  ticked,
  suggested,
  onToggle,
  onOpen,
  onPin,
  actions,
  onArchive,
  archived,
}: {
  agent: Agent;
  preview?: string;
  tags: string[];
  routing: boolean;
  ticked: boolean;
  suggested: boolean;
  onToggle: () => void;
  onOpen: () => void;
  onPin: () => void;
  actions?: ReactNode;
  onArchive?: () => void;
  archived: boolean;
}) {
  // While routing, the agents this could go to stay bright and the rest
  // recede, so a large fleet is still readable at a glance.
  const dimmed = routing && !ticked && !suggested;

  return (
    <article data-home-card={agent.id} onClick={event=>{if(!routing&&!(event.target as Element).closest("a,button,input,textarea,select,[data-home-actions],[data-quote-thread]")&&!window.getSelection()?.toString())onOpen();}}
      style={{contentVisibility:"auto",containIntrinsicSize:"auto 300px"}}
      className={[
        "group relative flex max-h-[min(60vh,32rem)] min-h-[140px] w-full flex-col bg-card px-[19px] py-[17px] transition-opacity",
        ticked ? "outline outline-1 outline-ink" : "",
        dimmed ? "opacity-[0.42]" : "opacity-100",
      ].join(" ")}
    >
      <div className="flex min-w-0 shrink-0 items-center gap-[8px]">
        <span
          className={`h-2 w-2 shrink-0 rounded-full ${DOT[agent.status] ?? DOT.complete}`}
        />
        <button
          type="button"
          onClick={onOpen}
          title={`Open ${agent.name}`}
          className="min-w-[60px] flex-1 cursor-pointer truncate text-left text-[14.5px] font-semibold leading-tight hover:underline"
        >
          {agent.name}
        </button>
        <span className="shrink-0 whitespace-nowrap text-[11.5px] text-faint" title={agent.backend}>
          {agent.status} {since(agent.updatedAt)}
        </span>
        {tags.length > 0 && (
          <div className="flex max-w-[80px] min-w-0 gap-[4px] overflow-hidden" title={tags.join(", ")}>
            {tags.map((tag) => <TagChip key={tag} tag={tag} quiet />)}
          </div>
        )}
        {!routing && (
          <button
            type="button"
            onClick={onPin}
            aria-pressed={agent.pinned}
            aria-label={agent.pinned ? `unpin ${agent.name}` : `pin ${agent.name}`}
            title={agent.pinned ? "Unpin" : "Pin"}
            className={`flex h-7 w-7 cursor-pointer items-center justify-center opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100 ${agent.pinned ? "text-ink" : "text-faint hover:text-mid"}`}
          >
            <Icon name="pin" size={14} />
          </button>
        )}
        {!routing&&onArchive&&<button type="button" aria-label={`${archived?"Restore":"Archive"} ${agent.name}`} title={archived?"Restore conversation":"Archive conversation"} disabled={!archived&&agent.status==="working"} onClick={onArchive} className="cursor-pointer text-faint hover:text-ink disabled:cursor-default disabled:opacity-40"><Icon name={archived?"restore":"archive"} size={14}/></button>}
        {routing && (
          <button
            type="button"
            role="checkbox"
            aria-checked={ticked}
            aria-label={`send to ${agent.name}`}
            title={ticked ? `Do not send to ${agent.name}` : `Send to ${agent.name}`}
            onClick={onToggle}
            className={[
              "flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[3px]",
              ticked ? "bg-ink text-paper" : "border-[1.5px] border-edge",
            ].join(" ")}
          >
            {ticked && (
              <Icon name="tick" size={12} />
            )}
          </button>
        )}
      </div>

      <div data-card-scroll className="no-scrollbar min-h-0 overflow-y-auto overflow-x-hidden">
      <div className="mt-[12px] max-h-[3lh] overflow-hidden line-clamp-3 text-[13px] leading-[1.55] text-mid">
        <Markdown>{preview || agent.stallReason || agent.model}</Markdown>
      </div>
      {actions}
      </div>
    </article>
  );
}
