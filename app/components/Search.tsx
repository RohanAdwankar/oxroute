"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { api } from "../lib/api";
import { clock } from "../lib/format";
import type { Agent, ConversationLine, NativeSession, SearchGroup } from "../lib/types";
import { Icon } from "./Icon";
import { Markdown } from "./Markdown";

type Choice =
  | { key: string; type: "card"; card: Agent }
  | { key: string; type: "managed"; result: SearchGroup }
  | { key: string; type: "native"; session: NativeSession };

/// The part of an entry that actually contains what you typed. A row that
/// says "Bash" tells you nothing; the command it ran might be the thing you
/// remember.
function matched(query: string, ...parts: (string | undefined)[]): string {
  const wanted = query.trim().toLowerCase();
  const present = parts.filter((part): part is string => Boolean(part));
  return present.find((part) => part.toLowerCase().includes(wanted)) ?? present[0] ?? "";
}

export function Search({ cards, onOpen, onContinue, onVisibility }: {
  cards: Agent[];
  onOpen: (agent: string, entry: number) => void;
  onContinue: (agent: string) => void;
  onVisibility: (open: boolean) => void;
}) {
  const [mode, setMode] = useState<"context" | "cards">("context");
  const [query, setQuery] = useState("");
  const [managedResult, setManagedResult] = useState<{query: string; hits: SearchGroup[]}>({query: "", hits: []});
  const [nativeResult, setNativeResult] = useState<{query: string; hits: NativeSession[]}>({query: "", hits: []});
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState(0);
  const [preview, setPreview] = useState<{ key: string; lines: ConversationLine[] }>({ key: "", lines: [] });
  const [continuing, setContinuing] = useState<string | null>(null);
  const [error, setError] = useState("");
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const request = useRef(0);
  const previewRequest = useRef(0);
  const term = query.trim();
  // Keep only proven literal matches while authoritative results are pending.
  const managed = useMemo(() => managedResult.query === term ? managedResult.hits
    : managedResult.hits.filter(hit => [hit.text, hit.detail, hit.origin].some(text => text.includes(term))), [managedResult, term]);
  const other = useMemo(() => nativeResult.query === term ? nativeResult.hits
    : nativeResult.hits.filter(hit => [hit.name, hit.preview].some(text => text.includes(term))), [nativeResult, term]);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);
  const choices = useMemo<Choice[]>(() => mode === "cards"
    ? cards.filter(card => query.trim() && card.name.toLowerCase().includes(query.trim().toLowerCase())).sort((a, b) => b.updatedAt - a.updatedAt).map(card => ({key: `card:${card.id}`, type: "card", card}))
    : [
    ...managed.map((result) => ({
      key: `managed:${result.destinations[0]?.agentId}:${result.destinations[0]?.entryId}`,
      type: "managed" as const,
      result,
    })),
    ...other.map((session) => ({
      key: `native:${session.backend}:${session.sessionId}`,
      type: "native" as const,
      session,
    })),
  ], [mode, cards, query, managed, other]);
  const choice = choices[selected];
  useEffect(() => onVisibility(open), [open, onVisibility]);

  useEffect(() => {
    const term = query.trim();
    if (!open || !term || mode !== "context") return;
    const controller = new AbortController();
    const current = ++request.current;
    const timer = window.setTimeout(() => {
      // Stored results and native discovery arrive independently.
      api.search(term, controller.signal).then((hits) => {
        if (controller.signal.aborted || request.current !== current) return;
        setManagedResult({query: term, hits});
        setSelected(0);
        setLoading(false);
      }, (reason) => {
        if (controller.signal.aborted || request.current !== current) return;
        setError(reason instanceof Error ? reason.message : String(reason));
        setLoading(false);
      });
      api.searchNative(term, controller.signal).then((sessions) => {
        if (!controller.signal.aborted && request.current === current) setNativeResult({query: term, hits: sessions});
      }, () => {});
    }, 150);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [query, open, mode]);

  useEffect(() => {
    if (!open || !choice) return;
    const current = ++previewRequest.current;
    const controller = new AbortController();
    const load = choice.type === "native"
      ? api.nativePreview(choice.session.backend, choice.session.sessionId, controller.signal)
      : (choice.type === "card" ? api.recentMessages(choice.card.id, controller.signal)
        : api.searchContext(choice.result.destinations[0].agentId, choice.result.destinations[0].entryId, controller.signal)).then(entries => entries.map(item => ({
          role: item.kind === "said" ? "agent" : item.kind === "worked" ? "work" : "you",
          text: matched(query, item.text, item.detail, item.output),
        })));
    load.then(
      (lines) => !controller.signal.aborted && previewRequest.current === current && setPreview({ key: choice.key, lines }),
      () => !controller.signal.aborted && previewRequest.current === current && setPreview({ key: choice.key, lines: [] }),
    );
    return () => controller.abort();
  }, [choice, query, open, mode]);

  const activate = async (target: Choice | undefined) => {
    if (!target) return;
    if (target.type === "card") { setOpen(false); onOpen(target.card.id, 0); return; }
    if (target.type === "managed") {
      const destination = target.result.destinations[0];
      setOpen(false);
      onOpen(destination.agentId, destination.entryId);
      return;
    }
    setContinuing(target.session.sessionId);
    setError("");
    try {
      const agent = await api.continueSession(target.session.backend, target.session.sessionId);
      setOpen(false);
      onContinue(agent.id);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setContinuing(null);
    }
  };
  const changeMode = (value: typeof mode) => {
    request.current++;
    setMode(value); setSelected(0); setManagedResult({query: "", hits: []}); setNativeResult({query: "", hits: []}); setError("");
    setLoading(value === "context" && Boolean(query.trim()));
  };

  return (
    <div ref={container} className="flex shrink-0 items-stretch" onKeyDown={event => {
      if (event.key === "Escape" && open) {
        event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus();
      }
    }}>
      <button ref={trigger} type="button" aria-label="Search sessions" title="Search context · right-click for card titles" aria-expanded={open}
        onClick={() => {changeMode("context"); setOpen(current => !current);}}
        onContextMenu={event => {event.preventDefault(); changeMode("cards"); setOpen(true);}}
        className="flex h-[var(--cell)] w-[var(--cell)] cursor-pointer items-center justify-center border-r border-rule text-faint hover:text-ink">
        <Icon name="search" size={14} />
      </button>
      {open && <div role="dialog" aria-label="Session search" className="fixed top-[calc(var(--bar)+8px)] right-[5vw] left-[5vw] z-50 flex max-h-[calc(100%_-_var(--bar)_-_24px)] flex-col overflow-hidden border border-edge bg-card shadow-md">
      <div className="flex min-h-[var(--bar)] shrink-0">
      <div role="group" aria-label="Search mode" className="flex shrink-0 items-stretch text-[11px]">
        {([ ["context", "Conversation content", "text"], ["cards", "Card titles", "board"] ] as const).map(([value,label,icon]) => <button key={value} type="button" aria-label={label} title={label} aria-pressed={mode === value} onClick={() => changeMode(value)} className={`cursor-pointer px-3 ${mode === value ? "bg-band text-ink" : "text-faint"}`}><Icon name={icon} size={14} /></button>)}
      </div>
      <input key={mode} autoFocus
        type="search"
        value={query}
        onChange={(event) => {
          const value = event.target.value;
          setQuery(value);
          setSelected(0);
          setLoading(mode === "context" && Boolean(value.trim()));
          setError("");
          if (!value.trim()) {
            request.current += 1;
            setManagedResult({query: "", hits: []});
            setNativeResult({query: "", hits: []});
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setSelected((current) => Math.min(current + 1, Math.max(choices.length - 1, 0)));
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            setSelected((current) => Math.max(current - 1, 0));
          } else if (event.key === "Enter") {
            event.preventDefault();
            void activate(choice);
          }
        }}
        placeholder={mode === "cards" ? "Search card titles" : "Search conversation content"}
        aria-label={mode === "cards" ? "search card titles" : "search all sessions"}
        className="tnum min-w-0 w-full bg-card px-4 text-[12px] outline-none placeholder:text-faint focus:bg-paper"
      />
      <button type="button" aria-label="Close search" title="Close search" className="cursor-pointer px-3 text-faint hover:text-ink" onClick={() => { setOpen(false); trigger.current?.focus(); }}>×</button>
      </div>
      {query.trim() && (
        <div className="flex h-[min(72vh,720px)] min-h-0 flex-col overflow-hidden border-t border-rule sm:flex-row">
          <div className="quiet-scroll h-[42%] w-full shrink-0 overflow-y-auto border-b border-rule sm:h-auto sm:w-[42%] sm:border-r sm:border-b-0">
            {choices.length === 0 ? (
              <p className="px-4 py-4 text-[12px] text-faint">
                {loading ? "Searching…" : error || (mode === "cards" ? "No card titles match." : "No conversation matches.")}
              </p>
            ) : (
              <>
                {mode === "cards" && choices.map((item, index) => item.type === "card" && <ResultRow key={item.key} selected={selected === index} time={item.card.updatedAt} title={item.card.name} detail="" action="Open" onSelect={() => setSelected(index)} onActivate={() => void activate(item)} />)}
                {managed.length > 0 && <Band>Oxroute sessions</Band>}
                {managed.map((result, index) => (
                  <ResultRow
                    key={choices[index].key}
                    selected={selected === index}
                    time={result.at}
                    title={matched(query, result.text, result.detail, result.origin)}
                    detail={`${result.destinations[0].agentName}${result.destinations.length > 1 ? ` · ${result.destinations.length} forks` : ""}`}
                    action="Open"
                    onSelect={() => setSelected(index)}
                    onActivate={() => void activate(choices[index])}
                  />
                ))}
                {other.length > 0 && <Band>Other sessions</Band>}
                {other.map((session, offset) => {
                  const index = managed.length + offset;
                  return <ResultRow
                    key={choices[index].key}
                    selected={selected === index}
                    time={session.updatedAt}
                    title={session.name || session.preview || "Untitled session"}
                    detail={`${session.backend} · ${session.cwd || "folder unavailable"}`}
                    action={continuing === session.sessionId ? "Starting…" : "Continue"}
                    disabled={continuing !== null}
                    onSelect={() => setSelected(index)}
                    onActivate={() => void activate(choices[index])}
                  />;
                })}
              </>
            )}
          </div>

          <div className="quiet-scroll flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto bg-paper">
            <div className="sticky top-0 border-b border-rule bg-card px-5 py-3">
              <span className="text-[12px] font-semibold">Conversation preview</span>
              {choice && <span className="ml-3 text-[11px] text-faint">
                {choice.type === "card" ? choice.card.name : choice.type === "managed"
                  ? choice.result.destinations[0].agentName
                  : choice.session.name || choice.session.backend}
              </span>}
            </div>
            <div className="flex flex-col px-5 py-2">
              {choice && preview.key !== choice.key ? (
                <p className="py-4 text-[12px] text-faint">Loading context…</p>
              ) : preview.lines.length === 0 ? (
                <p className="py-4 text-[12px] text-faint">No conversation context available.</p>
              ) : preview.lines.map((line, index) => {
                const hit = line.text.toLowerCase().includes(query.trim().toLowerCase());
                return (
                <div
                  key={`${line.role}:${index}`}
                  ref={(node) => {
                    if (hit) node?.scrollIntoView({ block: "center" });
                  }}
                  className={`flex gap-3 border-b border-hair py-3 last:border-b-0 ${
                    hit ? "bg-mine" : ""
                  }`}
                >
                  <span className={`w-10 shrink-0 pt-0.5 text-[10.5px] ${line.role === "agent" ? "text-ok" : "text-faint"}`}>
                    {line.role}
                  </span>
                  <div className="min-w-0 text-[13px] leading-[1.5] text-ink">
                    <Markdown>{line.text}</Markdown>
                  </div>
                </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
      </div>}
    </div>
  );
}

function Band({ children }: { children: React.ReactNode }) {
  return <div className="border-b border-rule bg-band px-4 py-2 text-[11px] text-faint">{children}</div>;
}

function ResultRow({ selected, time, title, detail, action, disabled, onSelect, onActivate }: {
  selected: boolean;
  time: number;
  title: string;
  detail: string;
  action: string;
  disabled?: boolean;
  onSelect: () => void;
  onActivate: () => void;
}) {
  return (
    <div
      onMouseEnter={onSelect}
      onClick={onSelect}
      className={`flex items-start gap-3 border-b border-hair px-4 py-3 ${selected ? "bg-wash" : "hover:bg-paper"}`}
    >
      <span className="tnum w-[48px] shrink-0 pt-px text-[10.5px] text-faint">
        {time > 0 ? clock(time) : ""}
      </span>
      <span className="min-w-0 flex-1">
        <span className="line-clamp-2 text-[12.5px] leading-[1.4]">{title}</span>
        <span className="mt-1 block truncate text-[10.5px] text-faint">{detail}</span>
      </span>
      <button
        type="button"
        disabled={disabled}
        aria-label={action}
        title={action}
        onClick={(event) => {
          event.stopPropagation();
          onActivate();
        }}
        className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center text-mid hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
      >
        <Icon name={action === "Open" ? "open" : "play"} size={14} />
      </button>
    </div>
  );
}
