"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, follow } from "../lib/api";
import { draftFor, keepDraft } from "../lib/drafts";
import type { AgentView, QuoteThread } from "../lib/types";
import { Icon } from "./Icon";
import { Markdown } from "./Markdown";

export function QuoteDiscussion({ thread, ready, onRetry, rect, onClose, onChanged, onOpen, siblings, onSwitch, canMerge }: {
  thread: QuoteThread; rect: DOMRect; onClose: () => void; onChanged: () => void; onOpen: (id: string) => void;
  ready?: Promise<QuoteThread>; onRetry: () => void;
  siblings: QuoteThread[]; onSwitch: (thread: QuoteThread) => void; canMerge: boolean;
}) {
  const [actual, setActual] = useState<QuoteThread | null>(ready ? null : thread);
  const id = actual?.agentId;
  const [pending, setPending] = useState<{ text: string; requestId: string }[]>([]);
  useEffect(() => {
    if (!ready) return;
    let live = true; setError("");
    void ready.then(thread => { if (live) setActual(thread); }).catch(error => { if (live) setError(String(error)); });
    return () => { live = false; };
  }, [ready]);
  const [view, setView] = useState<AgentView | null>(null);
  const [draft, setDraft] = useState(() => draftFor(thread.agentId));
  const [busy, setBusy] = useState(false);
  const [awaiting, setAwaiting] = useState<number | null>(null);
  const [error, setError] = useState("");
  const panel = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => keepDraft(id ?? thread.agentId, draft), [id, thread.agentId, draft]);
  useEffect(() => {
    if (!id) return;
    let live = true;
    const load = () => api.agent(id!).then(view => { if (live) setView(view); }).catch(error => { if (live) setError(String(error)); });
    void load();
    const unfollow = follow(event => {
      if (event.type === "timeline" && event.entry.agentId === id) setView(view => view ? { ...view, timeline: view.timeline.some(entry => entry.id === event.entry.id) ? view.timeline.map(entry => entry.id === event.entry.id ? event.entry : entry) : [...view.timeline, event.entry] } : view);
      if (event.type === "agentChanged" && event.agent.id === id) setView(view => view ? { ...view, agent: event.agent } : view);
      if (event.type === "sync" || (event.type === "turnFinished" && event.agentId === id)) void load();
    });
    return () => { live = false; unfollow(); };
  }, [id]);
  useEffect(() => {
    const dismiss = (event: PointerEvent) => { if (!panel.current?.contains(event.target as Node)) onClose(); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape, true);
    return () => { document.removeEventListener("pointerdown", dismiss); document.removeEventListener("keydown", escape, true); };
  }, [onClose]);
  useEffect(() => { scroll.current?.scrollTo({ top: scroll.current.scrollHeight }); }, [view?.timeline.length, pending.length]);
  const replies = view?.timeline.filter(entry => entry.kind === "said" || entry.kind === "notice").length ?? 0;
  useEffect(() => { if (awaiting !== null && (view?.agent.status === "working" || replies > awaiting)) setAwaiting(null); }, [awaiting, replies, view?.agent.status]);
  const run = async (action: () => Promise<unknown>, close = false) => {
    setBusy(true); setError("");
    try { await action(); onChanged(); if (close) onClose(); else setView(await api.agent(id!)); }
    catch (error) { setError(String(error)); }
    finally { setBusy(false); }
  };
  const fork = view?.timeline.findLastIndex(entry => entry.kind === "forkedFrom") ?? -1;
  const entries = view?.timeline.slice(fork + 1).filter(entry => ["you", "received", "said", "notice", "mergedInto"].includes(entry.kind)) ?? [];
  useEffect(() => {
    if (view) setPending(items => items.filter(item => !view.timeline.some(entry => entry.requestId === item.requestId)));
  }, [view]);
  const working = view?.agent.status === "working" || awaiting !== null;
  const merged = view?.forkMerge?.state === "done" && view.archived === true;
  const mergeQueued = view?.forkMerge?.state === "queued";
  return createPortal(<div ref={panel} role="dialog" aria-label="Quoted thread"
    style={{ left: `max(8px, min(${rect.right + 8}px, calc(100vw - 408px)))`, top: `max(8px, min(${rect.top}px, calc(100vh - 428px)))` }}
    className="fixed z-50 flex max-h-[min(420px,calc(100vh-16px))] w-[400px] max-w-[calc(100vw-16px)] flex-col border border-rule bg-paper text-ink shadow-lg">
    <header className="flex h-9 shrink-0 items-center gap-2 border-b border-rule px-3 text-[12px]">
      <span className="min-w-0 flex-1 truncate">Quoted thread{!id ? error ? " · failed" : " · opening" : merged ? " · merged" : mergeQueued ? " · merge queued" : view?.forkMerge?.state === "failed" ? " · merge failed" : working ? " · working" : ""}</span>
      {siblings.length > 1 && <button aria-label="Next quoted discussion" title="Next discussion on this passage" className="cursor-pointer text-faint" onClick={() => onSwitch(siblings[(siblings.findIndex(other => other.agentId === id) + 1) % siblings.length])}>{siblings.findIndex(other => other.agentId === id) + 1}/{siblings.length}</button>}
      <button aria-label="Open full thread" title="Open full thread" disabled={!id} onClick={() => onOpen(id!)} className="cursor-pointer"><Icon name="open" size={13} /></button>
      {id && working && <button aria-label="Stop thread" title="Stop thread" onClick={() => void run(() => api.interrupt(id!))}><Icon name="stop" size={13} /></button>}
      <button aria-label="Merge thread into parent" title={merged ? "Merged into parent" : mergeQueued ? "Merge queued" : "Merge into parent"} disabled={!id || busy || mergeQueued || merged || !canMerge} onClick={() => void run(async () => { const result = await api.merge(id!); if (!result.queued) onClose(); })} className="cursor-pointer disabled:opacity-30"><Icon name="merge" size={13} /></button>
      <button aria-label="Archive thread" title={working ? "Stop the active turn first" : "Archive thread"} disabled={!id || busy || working} onClick={() => void run(() => api.archive(id!, true), true)} className="cursor-pointer disabled:opacity-30"><Icon name="archive" size={13} /></button>
      <button aria-label="Close thread" title="Close thread" onClick={onClose} className="cursor-pointer"><span aria-hidden="true">×</span></button>
    </header>
    <div ref={scroll} className="quiet-scroll min-h-0 max-h-[320px] flex-1 overflow-auto px-3 text-[13px]">
      <blockquote className="my-3 border-l-2 border-rule pl-2 text-mid whitespace-pre-wrap">{thread.text}</blockquote>
      {entries.map(entry => <div key={entry.id} data-thread-entry={entry.id} className={`border-t border-hair py-2 ${entry.kind === "you" ? "bg-mine" : ""}`}><Markdown>{entry.text}</Markdown></div>)}
      {pending.filter(item => !entries.some(entry => entry.requestId === item.requestId)).map(item => <div key={item.requestId} data-pending-reply className="border-t border-hair bg-mine py-2"><Markdown>{item.text}</Markdown><span className="text-[11px] text-faint">Sending…</span></div>)}
      {!entries.length && !pending.length && <p className="text-faint">Start a discussion about this passage.</p>}
    </div>
    {error && <p role="alert" className="px-3 text-[12px] text-remove">{error}{!id && <button className="ml-2 cursor-pointer underline" onClick={onRetry}>Retry opening thread</button>}</p>}
    <form className="flex shrink-0 border-t border-rule" onSubmit={event => {
      event.preventDefault();
      if (!draft.trim() || busy) return;
      const text = draft.trim(), requestId = crypto.randomUUID();
      setPending(items => [...items, { text, requestId }]); setDraft(""); setBusy(true); setError(""); setAwaiting(replies);
      let targetId = id;
      void (async () => {
        const target = actual ?? await ready!;
        targetId = target.agentId;
        await api.say(target.agentId, text, [], false, [], requestId);
        onChanged();
        void api.agent(target.agentId).then(setView).catch(error => setError(String(error)));
      })().catch(error => {
        setPending(items => items.filter(item => item.requestId !== requestId));
        setAwaiting(null); setError(String(error));
        setDraft(current => current ? `${text} ${current}` : text);
        const key = targetId ?? thread.agentId;
        keepDraft(key, [text, draftFor(key)].filter(Boolean).join(" "));
      }).finally(() => setBusy(false));
    }}>
      <input autoFocus aria-label="Reply to quoted thread" placeholder="Discuss this passage…" value={draft} onChange={event => setDraft(event.target.value)} className="min-w-0 flex-1 bg-transparent p-3 text-[13px] outline-none" />
      <button aria-label="Send thread reply" disabled={busy || !draft.trim()} className="px-3 text-faint disabled:opacity-30"><Icon name="send" size={14} /></button>
    </form>
  </div>, document.body);
}
