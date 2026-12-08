"use client";

import { memo, useContext, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type MouseEvent as ReactMouseEvent } from "react";

import {useRecommendationExposure} from "../lib/recommendation-exposure";
import { api } from "../lib/api";
import { clock, since } from "../lib/format";
import { isTyping,textScale } from "../lib/keys";
import type { AgentView, BackendInfo, DiagramEdit, Entry, EntryKind, ModelInfo, TaskItem, QuoteAnchor, QuoteThread } from "../lib/types";
import { DiagramComposer } from "./composer/DiagramComposer";
import { Attachments } from "./composer/Attachments";
import { FileReviewProvider, ReviewFileButton, ReviewImage } from "./FileReview";
import { GitReview } from "./GitReview";
import { preloadReview, reviewEndpoint } from "../lib/reviews";
import { Code } from "./Code";
import { Copyable } from "./Copyable";
import { Sketch, type SketchHandle } from "./composer/Sketch";
import { acceptsFileDrop, useUploads } from "../lib/uploads";
import { DRAFT_CHANGED, draftFor, keepDraft, diffsFor, keepDiffs, type DiffQuote } from "../lib/drafts";
import {acceptsInboxDrop,inboxDrop,inboxQuoteKey} from "../lib/inbox-context";
import {acceptsTaskDrop,taskDrop,taskQuoteKey} from "../lib/task-context";
import { speak, useDictation } from "../lib/dictation";
import { withoutFillers } from "../lib/fillers";
import { usePinnedMessages } from "../lib/pinned-messages";
import DiffAttachment from "./DiffAttachment";
import { TagEditor, tagChange } from "./Tags";
import { Icon, type IconName } from "./Icon";
import { Markdown, ReviewLinks, QuoteLinks } from "./Markdown";
import {ConversationPublication,ReviewQuoteMenus,type ReviewQuoteAction} from "./FocusContext";
import { QuoteDiscussion } from "./QuoteDiscussion";
import { SplitAction } from "./SplitAction";
import { CoordinationTitles } from "./FocusContext";
import {DetailContext} from "../lib/presentation";
import { ConditionDetails } from "./ConditionDetails";
import {WorkingBubbles} from "./WorkingBubbles";

/// What the person said needs no label: it is the one that sits on the
/// right, in its own tint.
const FOLD_SENTENCES = 5;

/// Folds a long message of yours (typically dictated) to three lines so it doesn't fill the screen; click to read it all.
function LongMessage({ text, children }: { text: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  if ((text.match(/[.!?](\s|$)/g)?.length ?? 0) <= FOLD_SENTENCES) return <>{children}</>;
  return <div className="min-w-0 flex-1 cursor-pointer" title={open ? "Fold" : "Unfold"} onClick={event => { if (!window.getSelection()?.toString() && !(event.target as HTMLElement).closest("a,button")) setOpen(!open); }}>
    <div className={open ? "" : "line-clamp-3"}>{children}</div>
  </div>;
}

const MINE: EntryKind[] = ["you", "received"];

const TAG: Partial<Record<EntryKind, { label: string; tone: string }>> = {
  commentary: { label: "checking", tone: "text-faint" },
  coordination: { label: "Internal update", tone: "text-faint" },
  asked: { label: "asked", tone: "text-hold border-hold" },
  forked: { label: "forked", tone: "text-merge border-merge" },
  forkedFrom: { label: "parent", tone: "text-merge border-merge" },
  merged: { label: "merged", tone: "text-merge border-merge" },
  mergedInto: { label: "merged", tone: "text-merge border-merge" },
  notice: { label: "note", tone: "text-faint" },
};

type TimelineItem = { entry: Entry; before?:Entry[]; after?:Entry[] } | { tools: Entry[] };
/** Three ways to tell an agent something: say it, redraw the architecture, or mark up a picture. */
type Mode = "type" | "diagram" | "draw";

const MODES: { mode: Mode; label: string; icon: IconName }[] = [
  { mode: "type", label: "Type", icon: "text" },
  { mode: "diagram", label: "Diagram", icon: "diagram" },
  { mode: "draw", label: "Draw", icon: "pen" },
];

const PLACEHOLDER: Record<Mode, string> = {
  type: "Message",
  diagram: "Anything the agent should know about this change",
  draw: "What should change here?",
};

/** `…\n\nAttached: a.png, b.png` is how the daemon records sent images. */
function splitAttached(text: string): { body: string; names: string[] } {
  const match = text.match(/(?:^|\n\n)Attached: (.+)$/);
  if (!match || match.index === undefined) return { body: text, names: [] };
  return {
    body: text.slice(0, match.index),
    names: match[1].split(", ").map((name) => name.trim()).filter(Boolean),
  };
}
/// Quote the selection or the clicked message, and react to that message.
type LineMenu = { text: string; entry: number | null; reaction: string; slackUrl: string; x: number; y: number; anchor: QuoteAnchor | null; diff?:ReviewQuoteAction };
type SelectedQuote = Pick<LineMenu, "text" | "anchor">;

function quoteAnchor(row: Element | null, entryId: number | null): QuoteAnchor | null {
  const content = row?.querySelector(".message-markdown");
  const selection = window.getSelection();
  if (!content || entryId === null || !selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!content.contains(range.startContainer) || !content.contains(range.endContainer)) return null;
  const prefix = range.cloneRange();
  prefix.selectNodeContents(content); prefix.setEnd(range.startContainer, range.startOffset);
  const start = prefix.toString().length;
  const end = start + range.toString().length;
  const text = content.textContent?.slice(start, end) ?? "";
  return text.trim() ? { entryId, start, end, text } : null;
}

function selectedText(node: HTMLElement | null): string {
  const selection = window.getSelection();
  if (!node || !selection?.rangeCount || selection.isCollapsed) return "";
  const range = selection.getRangeAt(0).cloneRange();
  if (!range.intersectsNode(node)) return "";
  const bounds = document.createRange();
  bounds.selectNodeContents(node);
  if (range.compareBoundaryPoints(Range.START_TO_START, bounds) < 0) {
    range.setStart(bounds.startContainer, bounds.startOffset);
  }
  if (range.compareBoundaryPoints(Range.END_TO_END, bounds) > 0) {
    range.setEnd(bounds.endContainer, bounds.endOffset);
  }
  return range.toString().trim();
}

const REACTIONS: { key: string; icon: IconName; label: string }[] = [
  { key: "up", icon: "thumbUp", label: "Thumbs up" },
  { key: "down", icon: "thumbDown", label: "Thumbs down" },
];

function isDelegation(entry: Entry): boolean {
  return entry.kind === "notice" && entry.detail.startsWith("agent_") && entry.text.startsWith("Delegated ") && entry.text.endsWith(` to ${entry.detail}`);
}

function delegatedFork(entry: Entry | undefined, entries: Entry[]): Entry | undefined {
  return entry?.kind === "forked" ? entries.find(item => isDelegation(item) && item.detail === entry.detail) : undefined;
}

function compactTimeline(entries: Entry[],attached=false): TimelineItem[] {
  const items: TimelineItem[] = [];
  const delegated = new Set(entries.filter(isDelegation).map(entry => entry.detail));
  for (const entry of entries) {
    if (entry.kind === "forked" && delegated.has(entry.detail)) continue;
    if (entry.kind !== "worked" && entry.kind !== "commentary" && !isFleetCheck(entry)) {
      items.push({ entry });
      continue;
    }
    const last = items.at(-1);
    if (last && "tools" in last) last.tools.push(entry);
    else items.push({ tools: [entry] });
  }
  if(!attached)return items.map(item => "tools" in item && item.tools.length === 1 && isFleetCheck(item.tools[0]) ? { entry: item.tools[0] } : item);
  const messages:TimelineItem[]=[];let leading:Entry[]=[];
  for(const item of items){
    if("tools" in item){const previous=messages.at(-1);if(previous&&"entry" in previous)previous.after=item.tools;else leading.push(...item.tools);}
    else {messages.push({...item,before:leading.length?leading:undefined});leading=[];}
  }
  if(leading.length)messages.push({tools:leading});
  return messages;
}

function isFleetCheck(entry: Entry) {
  return entry.kind === "notice" && entry.text === "Focus checked the fleet";
}

function minute(at: number) {
  return clock(at).slice(0, 5);
}

const preciseTime=new Intl.DateTimeFormat(undefined,{dateStyle:"full",timeStyle:"long"});

function TimelineTime({at,previousAt,className="",from}:{at:number;previousAt?:number;className?:string;from?:number}) {
  const enabled=useContext(DetailContext).timestamps;
  const date=new Date(at*1000),previous=previousAt===undefined?undefined:new Date(previousAt*1000);
  const show=!previous||date.toDateString()!==previous.toDateString()||minute(at)!==minute(previousAt!);
  const label=from===undefined||from===at?preciseTime.format(date):`${preciseTime.format(new Date(from*1000))} to ${preciseTime.format(date)}`;
  return <time data-message-time data-time-visible={enabled&&show} dateTime={date.toISOString()} title={label} aria-label={label}
    className={enabled?`tnum min-h-[1.5em] shrink-0 text-[10.5px] text-mid ${className}`:"sr-only"}>
    <span className={show?undefined:"opacity-0"}>{minute(at)}</span>
  </time>;
}

/**
 * Inside one agent: what came in and what it did, on one timeline, with a
 * box at the bottom that writes straight into it.
 *
 * The compose box is the thing that makes a surface co-equal. Typing here
 * reaches the agent exactly as a Slack reply would, and the answer comes back
 * in both places.
 */
export function AgentPanel({
  view,
  onEarlier,
  can,
  onBack,
  onSay,
  onTask,
  correcting,
  onCorrect,
  onStopCorrecting,
  onInterrupt,
  onFork,
  paneActions,
  onForkBeside,
  onMerge,
  onOpenAgent,
  onRename,
  archived,
  onArchive,
  busy,
  focusEntry,
  onEntryFocused,
  verbose,
  onSendDiagram,
  onCreateDiagram,
  say,
  tags,
  knownTags,
  onTag,
  onReact,
  models,
  onModel,
  globalAutorun,
  onAutorun,
  initialPreview,
  paneHandle,
  quoteThreads,
  onThreadsChanged,
}: {
  view: AgentView;
  onEarlier: () => Promise<void>;
  /** The card's latest message while the full history arrives. */
  initialPreview?: string;
  paneHandle?: ReactNode;
  quoteThreads: QuoteThread[];
  onThreadsChanged: () => void;
  /// What this agent's harness can do.
  can: BackendInfo;
  onBack: () => void;
  onSay: (text: string, images: File[], queued: boolean, diffs: DiffQuote[], requestId: string) => Promise<boolean>;
  /// Put what is in the composer on the task list instead of saying it.
  onTask: (text: string, images: File[]) => Promise<boolean>;
  /// Work you said "not yet" to: what you type next is the correction.
  correcting: TaskItem | null;
  onCorrect: (text: string, images: File[], queued: boolean, taskId?: string) => Promise<boolean>;
  onStopCorrecting: () => void;
  /** Draw instead of describe: the edits become the message. */
  onSendDiagram: (edits: DiagramEdit[], note: string, queued: boolean) => void;
  onCreateDiagram: (about: string) => void;
  say: (text: string) => void;
  tags: string[];
  knownTags: string[];
  onTag: (change: { add?: string[]; remove?: string[]; set?: string[] }) => void;
  /// An empty reaction clears whatever was there.
  onReact: (entry: number, reaction: string) => void;
  /// Every model configured, so the picker can show the ones this
  /// session's harness can actually run.
  models: ModelInfo[];
  onModel: (model: string) => void;
  globalAutorun: boolean;
  onAutorun: (enabled: boolean | null) => Promise<void>;
  onInterrupt: () => void;
  /// Branch this session and read the branch here, in this pane.
  onFork: () => void;
  paneActions?: ReactNode;
  /// Branch it and put the branch in a pane of its own, beside this one.
  onForkBeside: () => void;
  /// Put another session beside this one, without branching it.
  onMerge: (() => void) | null;
  onOpenAgent: (id: string) => void;
  onRename: (name: string) => void;
  archived: boolean;
  onArchive: (archived: boolean) => void;
  busy: boolean;
  focusEntry: number | null;
  onEntryFocused: (entry: number) => void;
  /// Keep the call the agent is making now in view, rather than behind its
  /// toggle with the rest.
  verbose: boolean;
}) {
  const detail=useContext(DetailContext);
  const openAgentHandler=useRef(onOpenAgent);
  useLayoutEffect(()=>{openAgentHandler.current=onOpenAgent;},[onOpenAgent]);
  const openAgent=useCallback((id:string)=>openAgentHandler.current(id),[]);
  const recommendationElement = useRef<HTMLElement>(null);
  const [changingAutorun, setChangingAutorun] = useState(false);
  const changeAutorun = async (enabled: boolean | null) => {
    setChangingAutorun(true);
    try { await onAutorun(enabled); }
    finally { setChangingAutorun(false); }
  };
  const [draft, setDraft] = useState(() => draftFor(view.agent.id));
  const [talking, setTalking] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const spoken = useRef(0);
  const shown = useRef("");
  const showHeard = (heard: string) => {
    const text = withoutFillers(heard), old = shown.current;
    shown.current = text;
    setDraft(current => [old && current.endsWith(old) ? current.slice(0, -old.length).trimEnd() : current, text].filter(Boolean).join(" "));
  };
  const voice = useDictation(heard => {
    const text = withoutFillers(heard);
    showHeard(talking ? "" : heard);
    shown.current = "";
    if (text && talking) sayImmediately(text, [], working);
  }, speaking, showHeard);
  const talk = (on: boolean) => {
    spoken.current = view.timeline.findLast(entry => entry.kind === "said")?.id ?? 0;
    if (!on) { speechSynthesis.cancel(); setSpeaking(false); }
    setTalking(on);
    voice.setListening(on);
  };
  // In voice mode each new reply is read aloud, and the microphone waits until it is done.
  useEffect(() => {
    const reply = talking ? view.timeline.findLast(entry => entry.kind === "said") : undefined;
    if (!reply || reply.id <= spoken.current) return;
    spoken.current = reply.id;
    setSpeaking(true);
    speak(reply.text, () => setSpeaking(false));
  }, [talking, view.timeline]);
  const [diffs, drawDiffs] = useState(() => diffsFor(view.agent.id));
  const setDiffs=useCallback((change:DiffQuote[]|((current:DiffQuote[])=>DiffQuote[]))=>{
    const next=typeof change==="function"?change(diffsFor(view.agent.id)):change;
    keepDiffs(view.agent.id,next);drawDiffs(next);
  },[view.agent.id]);
  const composed = [...diffs.map(quote => quote.text.trim()), draft.trim()].filter(Boolean).join("\n\n");
  const [reviewingGit, setReviewingGit] = useState<boolean | null>(null);
  const [reviewId, setReviewId] = useState<string | null>(null);
  const [pending, setPending] = useState<Entry[]>([]);
  const retrySubmission = useRef<{ signature: string; requestId: string } | null>(null);
  const nextPending = useRef(0);
  const pictures = useUploads(view.agent.id);
  const pinned = usePinnedMessages(view.agent.id, say);
  const sendingPin = useRef<string | null>(null);
  const [pinPending, setPinPending] = useState<string | null>(null);
  const [draggingImages, setDraggingImages] = useState(false);
  const [draggingInbox,setDraggingInbox]=useState(false),[inboxDropError,setInboxDropError]=useState("");
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [quoteMenu, setQuoteMenu] = useState<LineMenu | null>(null);
  const selectedQuote = useRef<SelectedQuote | null>(null);
  const [discussion, setDiscussion] = useState<{ thread: QuoteThread; rect: DOMRect; ready?: Promise<QuoteThread> } | null>(null);
  const threadKey = JSON.stringify(quoteThreads);
  const threadData = useMemo(() => JSON.parse(threadKey) as QuoteThread[], [threadKey]);
  const closeDiscussion = useCallback(() => setDiscussion(null), []);
  const openDiscussion = useCallback((id: string, rect: DOMRect) => {
    const thread = threadData.find(thread => thread.agentId === id);
    if (thread) setDiscussion({ thread, rect });
  }, [threadData]);
  const quoteLinkValues = useMemo(() => new Map(threadData.map(thread => [thread.entryId, {
    threads: threadData.filter(other => other.entryId === thread.entryId), open: openDiscussion,
  }])), [threadData, openDiscussion]);
  const openingThreads = useRef(new Map<string, Promise<QuoteThread>>());
  const startDiscussion = (thread: QuoteThread, rect: DOMRect) => {
    const ready = openingThreads.current.get(thread.agentId) ?? api.quoteThread(thread.parentId, thread).then(({ agent }) => {
      const actual = { ...thread, agentId: agent.id };
      keepDraft(agent.id, draftFor(thread.agentId)); keepDraft(thread.agentId, "");
      onThreadsChanged();
      return actual;
    }).finally(() => openingThreads.current.delete(thread.agentId));
    openingThreads.current.set(thread.agentId, ready);
    setDiscussion({ thread, rect, ready });
  };
  const menu = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<Mode>("type");
  const [edits, setEdits] = useState<DiagramEdit[]>([]);
  const [sketchReady, setSketchReady] = useState(false);
  const sketch = useRef<SketchHandle>(null);
  const { agent } = view;
  useEffect(() => {
    const reveal = () => {
      const query = new URLSearchParams(window.location.search);
      const review = query.get("review");
      if (query.get("agent") !== agent.id) return;
      setReviewingGit(!!review);
      if (review) {
        setReviewId(review);
        setMode("type");
      }
    };
    reveal();
    window.addEventListener("popstate", reveal);
    return () => window.removeEventListener("popstate", reveal);
  }, [agent.id]);
  const closeReview = () => {
    setReviewingGit(false);
    const url = new URL(window.location.href);
    if (url.searchParams.get("agent") === agent.id && url.searchParams.has("review")) {
      url.searchParams.delete("review");
      window.history.replaceState(null, "", url);
    }
  };
  const latestReview = view.timeline.findLast(entry => entry.kind === "review");
  useEffect(() => {
    if (latestReview) preloadReview(reviewEndpoint(agent.id, latestReview.detail));
  }, [agent.id, latestReview?.detail]);
  const entriesRef = useRef(view.timeline);
  entriesRef.current = view.timeline;
  const timeline = useRef<HTMLDivElement>(null);
  const timelineBody = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const loadingEarlier = useRef(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const historyAnchor = useRef<{ height: number; top: number; entry?: string; y?: number } | null>(null);
  const loadEarlier = async () => {
    const node = timeline.current;
    if (!node || !view.hasEarlier || loadingEarlier.current) return;
    loadingEarlier.current = true;
    setHistoryLoading(true);
    following.current = false;
    try {
      await onEarlier();
      const entry = [...node.querySelectorAll<HTMLElement>("[data-entry]")].find(entry => entry.getBoundingClientRect().top >= node.getBoundingClientRect().top);
      historyAnchor.current = { height: node.scrollHeight, top: node.scrollTop, entry: entry?.dataset.entry, y: entry?.getBoundingClientRect().top };
    } catch (error) {
      say(error instanceof Error ? error.message : String(error));
    } finally {
      loadingEarlier.current = false;
      setHistoryLoading(false);
    }
  };
  useLayoutEffect(() => {
    const node = timeline.current;
    const anchor = historyAnchor.current;
    if (node && anchor) {
      const entry = anchor.entry ? node.querySelector<HTMLElement>(`[data-entry="${anchor.entry}"]`) : null;
      node.scrollTop = entry && anchor.y !== undefined
        ? node.scrollTop + (entry.getBoundingClientRect().top - anchor.y) / (node.getBoundingClientRect().height / node.offsetHeight)
        : anchor.top + node.scrollHeight - anchor.height;
      historyAnchor.current = null;
    }
  }, [view.timeline]);

  const previousAgent = useRef(agent.id);
  const [highlightedEntry, setHighlightedEntry] = useState<number | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  // Native context menus can change Selection before DOM pointer events.
  // Keep the completed range until the reader starts another interaction.
  useEffect(() => {
    selectedQuote.current = null;
    const remember = () => {
      if (selectedQuote.current) return;
      const text = selectedText(timeline.current);
      if (!text) return;
      const start = window.getSelection()?.getRangeAt(0).startContainer;
      const row = (start instanceof Element ? start : start?.parentElement)?.closest("[data-entry]") ?? null;
      selectedQuote.current = { text, anchor: quoteAnchor(row, row ? Number(row.getAttribute("data-entry")) : null) };
    };
    const pointer = (event: PointerEvent) => {
      if ((event.button === 0 && !event.ctrlKey) || !timeline.current?.contains(event.target as Node)) selectedQuote.current = null;
    };
    const finishSelection = () => { selectedQuote.current = null; remember(); };
    const release = (event: PointerEvent) => {
      if (event.button === 0 && !event.ctrlKey && timeline.current?.contains(event.target as Node)) finishSelection();
    };
    document.addEventListener("selectionchange", remember);
    document.addEventListener("pointerdown", pointer, true);
    document.addEventListener("pointerup", release);
    document.addEventListener("keyup", finishSelection);
    return () => {
      document.removeEventListener("selectionchange", remember);
      document.removeEventListener("pointerdown", pointer, true);
      document.removeEventListener("pointerup", release);
      document.removeEventListener("keyup", finishSelection);
    };
  }, [agent.id]);
  const renameCancelled = useRef(false);
  const optimistic = useMemo(() => {
    const unmatched = [...pending];
    for (const entry of view.timeline) {
      const at = unmatched.findIndex((item) => entry.requestId === item.requestId);
      if (at >= 0) unmatched.splice(at, 1);
    }
    return unmatched;
  }, [pending, view.timeline]);
  useRecommendationExposure(agent.status === "complete" && optimistic.length === 0 ? view.nextActions?.recommendationId : undefined, recommendationElement);
  const items = useMemo(() => compactTimeline([...view.timeline, ...optimistic],detail.toolCalls==="messages"), [view.timeline, optimistic,detail.toolCalls]);
  const reviewTitles = useMemo(() => JSON.stringify(view.timeline.filter(entry => entry.kind === "review")
    .map(entry => [entry.detail, entry.text])), [view.timeline]);
  const reviewLinks = useMemo(() => ({
    titles: new Map<string, string>(JSON.parse(reviewTitles)),
    open: (id: string) => { setReviewId(id); setReviewingGit(true); setMode("type"); },
  }), [reviewTitles]);

  const [previousTimeline, setPreviousTimeline] = useState(view.timeline);
  if (previousTimeline !== view.timeline) {
    setPreviousTimeline(view.timeline);
    if (pending.length !== optimistic.length) setPending(optimistic);
  }

  useEffect(() => keepDraft(agent.id, draft), [agent.id, draft]);
  useEffect(() => {
    const receive = (event: Event) => {
      if ((event as CustomEvent<string>).detail === agent.id) { setDraft(draftFor(agent.id)); setDiffs(diffsFor(agent.id)); }
    };
    window.addEventListener(DRAFT_CHANGED, receive);
    return () => window.removeEventListener(DRAFT_CHANGED, receive);
  }, [agent.id]);

  /// Every question you asked, in order, so a question can lead to the one
  /// before or after it without reading everything in between.
  const asked = useMemo(
    () => view.timeline.filter((entry) => MINE.includes(entry.kind)).map((entry) => entry.id),
    [view.timeline],
  );

  /// Reading somewhere other than the tail, so streamed output stops
  /// dragging the view back down.
  const jumpTo = useCallback((id: number) => {
    following.current = false;
    const targetId = delegatedFork(entriesRef.current.find(entry => entry.id === id), entriesRef.current)?.id ?? id;
    const target=timeline.current?.querySelector<HTMLElement>(`[data-entry="${targetId}"]`);
    target?.closest("details")?.setAttribute("open", "");
    target?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, []);

  const renderNotice = useCallback((entry: Entry,previousAt?:number) => <Message entry={entry} previousAt={previousAt} focused={entry.id === highlightedEntry} asked={asked} onJump={jumpTo} onOpenAgent={openAgent} />, [highlightedEntry, asked, jumpTo, openAgent]);

  const tail = view.timeline.at(-1);
  const tailRevision = `${tail?.id ?? ""}:${tail?.text ?? ""}:${tail?.detail ?? ""}:${tail?.output ?? ""}`;

  const pin = useCallback(() => {
    const node = timeline.current;
    if (node && following.current && !menu.current && !selectedText(node) && node.scrollHeight - node.clientHeight - node.scrollTop > 1) {
      node.scrollTo({ top: node.scrollHeight });
    }
  }, []);

  // Follow streamed updates while the reader is at the tail. Scrolling up
  // opts out until they return to the bottom; switching agents starts fresh.
  useEffect(() => {
    if (previousAgent.current !== agent.id) {
      previousAgent.current = agent.id;
      following.current = true;
      setHighlightedEntry(null);
    }
    const targetId = delegatedFork(view.timeline.find(entry => entry.id === focusEntry), view.timeline)?.id ?? focusEntry;
    const target = targetId
      ? timeline.current?.querySelector<HTMLElement>(`[data-entry="${targetId}"]`)
      : null;
    if (target) {
      following.current = false;
      setHighlightedEntry(targetId);
      target.closest("details")?.setAttribute("open", "");
      target.scrollIntoView({ block: "center" });
      onEntryFocused(focusEntry!);
    } else pin();
  }, [tailRevision, agent.id, focusEntry, pin, onEntryFocused]);

  // A picture or a drawn diagram arrives after the scroll that revealed it,
  // and grows the timeline under the reader. Keep following the tail.
  useEffect(() => {
    const body = timelineBody.current;
    if (!body) return;
    const observer = new ResizeObserver(pin);
    observer.observe(body);
    return () => observer.disconnect();
  }, [agent.id, pin]);

  useEffect(() => {
    const input = composer.current;
    if (!input) return;
    const resize=()=>{
      input.style.height="0px";
      input.style.height=`${Math.min(input.scrollHeight,160)}px`;
      input.style.overflowY=input.scrollHeight>160?"auto":"hidden";
      pin();
    };
    resize();const unsubscribe=textScale.subscribe(resize);let width=-1,frame=0;
    const observer=new ResizeObserver(([entry])=>{if(entry.contentRect.width!==width){width=entry.contentRect.width;cancelAnimationFrame(frame);frame=requestAnimationFrame(resize);}});
    observer.observe(input);
    return()=>{unsubscribe();observer.disconnect();cancelAnimationFrame(frame);};
  }, [draft, diffs, pictures.uploads, pictures.error, pin]);

  /// Deliveries already explicitly requested, including idle sends and queued work.
  const sayImmediately = (text: string, images: File[], queued: boolean, restoreText = text, restoreDiffs: DiffQuote[] = []) => {
    const signature = JSON.stringify([agent.id, text, images.map(file => [file.name, file.size, file.type, file.lastModified]), queued, restoreDiffs]);
    const requestId = retrySubmission.current?.signature === signature ? retrySubmission.current.requestId : crypto.randomUUID();
    const id = --nextPending.current;
    const shown = images.length > 0
      ? [text, `Attached: ${images.map((image) => image.name).join(", ")}`].filter(Boolean).join("\n\n")
      : text;
    const entry: Entry = {
      id, agentId: agent.id, at: Date.now() / 1000, kind: "you", text: shown,
      detail: restoreDiffs.length ? `diff-attachments:${JSON.stringify(restoreDiffs)}` : "", output: "", origin: "", reaction: "", requestId,
    };
    setPending((current) => [...current, entry]);
    void onSay(text, images, queued, restoreDiffs, entry.requestId!).then((accepted) => {
      if (accepted) {
        if (retrySubmission.current?.requestId === requestId) retrySubmission.current = null;
        return;
      }
      retrySubmission.current = { signature, requestId };
      setPending((current) => current.filter((item) => item.id !== id));
      setDraft((current) => current ? `${restoreText}\n${current}` : restoreText);
      setDiffs(current => [...restoreDiffs, ...current]);
      pictures.add(images);
    });
  };

  const sendPinned = async (message = pinned.messages[0], queued = false) => {
    if (!message || busy || sendingPin.current) return;
    sendingPin.current = message.id; setPinPending(message.id);
    try {
      if (message.edits) await api.sendDiagram(agent.id, message.edits, message.text, queued);
      else if (message.correction) { if (!await onCorrect(message.text, message.files, queued, message.correction)) return; }
      else if (!await onSay(message.text, message.files, queued, message.diffs, message.id)) return;
      void pinned.remove(message.id);
    } catch (error) { say(error instanceof Error ? error.message : String(error)); }
    finally { sendingPin.current = null; setPinPending(null); }
  };

  const sendDrawn = async (queued: boolean) => {
    if (busy) return;
    const text = composed;
    if (mode === "diagram") {
      if (edits.length === 0) return;
      onSendDiagram(edits, text, queued);
      setEdits([]);
    } else {
      const picture = await sketch.current?.export();
      if (!picture) return;
      sayImmediately(text, [picture, ...pictures.files], queued, draft, diffs);
      pictures.clear();
      sketch.current?.clear();
    }
    setDraft("");
    setDiffs([]);
    // Back to the timeline, where what was just sent shows up.
    setMode("type");
  };

  const working = agent.status === "working";

  const canSend =
    mode === "type"
      ? !!correcting || draft.trim().length > 0 || diffs.length > 0 || pictures.uploads.length > 0 || pinned.messages.length > 0
      : mode === "diagram"
        ? edits.length > 0
        : sketchReady;

  const send = (queued = false) => {
    if (mode !== "type") {
      void sendDrawn(queued);
      return;
    }
    const text = composed;
    if (!correcting && !text && pictures.uploads.length === 0 && pinned.messages.length > 0) {
      void sendPinned(undefined, queued);
      return;
    }
    if ((!correcting && !text && pictures.uploads.length === 0) || busy) return;
    // What you just said is what you want to see, wherever you had scrolled
    // to before saying it.
    following.current = true;
    setDraft("");
    setDiffs([]);
    const sent = pictures.files;
    if (correcting) onCorrect(text, sent, queued);
    else sayImmediately(text, sent, queued, draft, diffs);
    pictures.clear();
  };

  // Arguing with finished work puts your hands in the box it is argued in.
  useEffect(() => {
    if (correcting) composer.current?.focus();
  }, [correcting]);

  /// The same thing you would have said, kept as work to do instead.
  /// The same thing you would have said, kept as work instead -- including
  /// a drawing, which until now only existed at the moment it was sent.
  const toTask = async () => {
    if (busy) return;
    const text = composed;
    const drawn = mode === "draw" ? await sketch.current?.export() : null;
    const filed = [...(drawn ? [drawn] : []), ...pictures.files];
    if (!text && filed.length === 0) return;
    setDraft("");
    setDiffs([]);
    const saving = onTask(text, filed);
    pictures.clear();
    if (drawn) {
      sketch.current?.clear();
      setMode("type");
    }
    if (!await saving) {
      setDraft((current) => current ? `${draft}\n${current}` : draft);
      setDiffs(current => [...diffs, ...current]);
      pictures.add(filed);
    }
  };

  // Drawing leaves the focus on the canvas, so tab is caught here as well
  // as in the message box: after a sketch, that is where your hands are.
  //
  // Attached once, and reading what it needs through a ref. Re-attaching on
  // every render loses the very key it is here for: the page's own handler
  // runs first, React flushes that render inside the same keydown, and a
  // listener removed mid-dispatch is not called.
  const drawTab = useRef<() => void>(() => {});
  useEffect(() => {
    drawTab.current = () => {
      if (mode === "draw") void toTask();
    };
  });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || event.shiftKey || isTyping(event.target)) return;
      event.preventDefault();
      drawTab.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const finishRename = () => {
    const name = nameDraft.trim();
    setRenaming(false);
    if (name && name !== agent.name) onRename(name);
  };

  const quoteSelection = () => {
    if (!quoteMenu) return;
    if(quoteMenu.diff)quoteMenu.diff.send();
    else {
      const quote = quoteMenu.text.split("\n").map((line) => `> ${line}`).join("\n");
      setDraft((current) => `${current}${current ? "\n\n" : ""}${quote}\n\n`);
    }
    setQuoteMenu(null);
    window.requestAnimationFrame(() => composer.current?.focus());
  };

  const openQuoteMenu=useCallback((event:ReactMouseEvent,diff?:ReviewQuoteAction)=>{
    if ((event.target as Element).closest("a[href]")) return;
    const selected=selectedQuote.current;selectedQuote.current=null;
    const row=(event.target as HTMLElement).closest("[data-entry]"),id=row?Number(row.getAttribute("data-entry")):null;
    const entry=id!==null&&Number.isFinite(id)?id:null,line=view.timeline.find(line=>line.id===entry);
    const text=diff?diff.quote.rows.map(row=>row.text).join('\n'):selected?.text||selectedText(timeline.current)||line?.text.trim()||"";
    if(!text&&entry===null)return;
    event.preventDefault();
    setQuoteMenu({diff,anchor:selected?selected.anchor:quoteAnchor(row,entry),text,entry,reaction:line?.reaction??"",slackUrl:line?.slackUrl??"",
      x:Math.max(8,Math.min(event.clientX,window.innerWidth-(entry===null?38:190)-8)),y:Math.max(8,Math.min(event.clientY,window.innerHeight-46))});
  },[view.timeline]);

  const renderedTimeline=useMemo(()=>items.map((item, at) => {
              const previous=items[at-1];
              const previousAt=previous&&("tools" in previous?previous.tools.at(-1)!.at:previous.after?.at(-1)?.at??previous.entry.at);
              const last=at===items.length-1;
              const activity=last&&working&&detail.currentCallPreview?agent.activity:undefined;
              if ("tools" in item) {
                return <ToolGroup key={`tools-${item.tools[0].id}`} entries={item.tools} showLatest={verbose && at === items.length - 1}
                  compact={detail.toolCalls==="messages"} working={last&&working} activity={activity} previousAt={previousAt} renderNotice={renderNotice} />;
              }

              const entry = item.entry;
              const message=()=>{
              if (entry.kind === "you" && entry.detail.startsWith("review-approval:")) {
                const approval = JSON.parse(entry.detail.slice("review-approval:".length)) as { id: string; title: string; commit: string; branch: string; base: string };
                return <div key={entry.id} data-entry={entry.id} role="region" aria-label="Publication approval" className="flex gap-3 border-b border-hair py-3">
                  <TimelineTime at={entry.at} previousAt={previousAt} />
                  <button aria-label={`Review approved change ${approval.title}`} onClick={() => { setReviewId(approval.id); setReviewingGit(true); setMode("type"); }} className="flex w-full cursor-pointer items-center gap-3 text-left hover:bg-band">
                    <Icon name="tick" />
                    <span className="min-w-0 flex-1 font-semibold">PR approved: {approval.title}</span>
                    <Icon name="external" size={14} />
                  </button>
                </div>;
              }
              if (entry.kind === "review") return <div key={entry.id} data-entry={entry.id} className="flex gap-3 border-b border-hair py-3">
                <TimelineTime at={entry.at} previousAt={previousAt} />
                <button aria-label={`Review ${entry.text}`} onClick={() => { setReviewId(entry.detail); setReviewingGit(true); setMode("type"); }}
                  className="flex w-full cursor-pointer items-center gap-3 text-left hover:bg-band">
                  <Icon name="diff" />
                  <span className="min-w-0 flex-1"><span className="block font-semibold">{entry.text}</span><span className="text-[12px] text-faint">Local change · Review before publication</span></span>
                  <Icon name="external" size={14} />
                </button>
              </div>;
              return (
                <QuoteLinks.Provider key={entry.id} value={quoteLinkValues.get(entry.id) ?? null}><Message
                  key={entry.id}
                  entry={entry}
                  previousAt={previousAt}
                  focused={entry.id === (focusEntry ?? highlightedEntry)}
                  asked={asked}
                  onJump={jumpTo}
                  onOpenAgent={openAgent}
                /></QuoteLinks.Provider>
              );
              };
              return <div key={entry.id} data-message-block>
                {item.before&&<ToolGroup entries={item.before} compact showLatest={false} previousAt={previousAt} renderNotice={renderNotice}/>}
                {message()}
                {item.after&&<ToolGroup entries={item.after} compact showLatest={verbose&&last} working={last&&working} activity={activity} previousAt={entry.at} renderNotice={renderNotice}/>}
                {last&&working&&!item.after&&<div data-message-activity className="flex items-center gap-2 py-1 text-[11.5px] text-faint"><WorkingBubbles/>{activity&&<span data-current-activity className="min-w-0 whitespace-pre-wrap break-words">{activity}</span>}</div>}
              </div>;
            }), [items,verbose,working,detail,agent.activity,renderNotice,focusEntry,highlightedEntry,asked,jumpTo,openAgent,quoteLinkValues]);

  return (
    <FileReviewProvider agent={agent.id}><ReviewLinks.Provider value={reviewLinks}>
    <section
      data-agent-panel
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      onDragOver={(event) => {
        if(acceptsInboxDrop(event.dataTransfer)||acceptsTaskDrop(event.dataTransfer)){event.preventDefault();event.dataTransfer.dropEffect="copy";setDraggingInbox(true);return;}
        if (!acceptsFileDrop(event.dataTransfer)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        setDraggingImages(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDraggingImages(false);
          setDraggingInbox(false);
        }
      }}
      onDrop={(event) => {
        if(acceptsInboxDrop(event.dataTransfer)||acceptsTaskDrop(event.dataTransfer)){
          event.preventDefault();event.stopPropagation();setDraggingInbox(false);setInboxDropError("");
          try{const task=acceptsTaskDrop(event.dataTransfer),quote=task?taskDrop(event.dataTransfer):inboxDrop(event.dataTransfer),key=task?taskQuoteKey:inboxQuoteKey;setDiffs(current=>current.some(saved=>key(saved)===key(quote))?current:[...current,quote]);}
          catch(error){setInboxDropError(error instanceof Error?error.message:"Could not attach the source.");}
          return;
        }
        if (!acceptsFileDrop(event.dataTransfer)) return;
        event.preventDefault();
        setDraggingImages(false);
        void pictures.addFromDrop(event.dataTransfer);
      }}
    >
      {/* One row, whatever the width: what cannot fit is cut, not wrapped,
          because a header that grows downwards takes the conversation's
          space to say what it already said. */}
      {/* Nothing here overflows -- the parts that could truncate themselves --
          and a menu dropping out of a button needs to be allowed out. */}
      <div data-pane-header className="relative z-20 flex min-h-[var(--bar)] shrink-0 flex-wrap items-center gap-x-[10px] gap-y-1 border-b border-rule py-1 pl-3 text-[14px]">
        {paneHandle}
        <button
          type="button"
          onClick={onBack}
          className="cursor-pointer text-[13px] text-mid hover:text-ink"
          aria-label="back to the fleet"
          title="Back to fleet"
        >
          <Icon name="back" />
        </button>
        {renaming ? (
          <input
            autoFocus
            value={nameDraft}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => setNameDraft(event.target.value)}
            onBlur={() => {
              if (renameCancelled.current) {
                renameCancelled.current = false;
                setRenaming(false);
              } else {
                finishRename();
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") finishRename();
              if (event.key === "Escape") {
                renameCancelled.current = true;
                event.currentTarget.blur();
              }
            }}
            aria-label="session title"
            className="min-w-32 border-b border-edge bg-transparent px-0 py-1 text-[1em] font-semibold outline-none focus:border-ink"
            style={{ width: `${Math.min(Math.max(nameDraft.length + 1, 12), 42)}ch` }}
          />
        ) : (
          <button
            type="button"
            onClick={() => {
              setNameDraft(agent.name);
              setRenaming(true);
            }}
            className={`max-w-[40%] shrink-0 cursor-text truncate text-[1em] font-semibold hover:underline ${agent.status === "working" ? "text-ok" : agent.status === "stalled" ? "text-hold" : ""}`}
            title="rename"
            data-pane-title
          >
            {agent.name}
          </button>
        )}
        {/* It gives up its width first, but never all of it: what an agent
            is doing now is the thing this line is for. */}
        <span className="min-w-[86px] flex-1 truncate text-[1em] text-faint">
          {agent.status} {since(agent.updatedAt)} · {agent.backend} ·{" "}
          {/* The model was printed here as a fact about the session. It is a
              decision about the session, and the place you read it is the
              place you would go to change it. */}
          <select
            value={agent.model}
            onChange={(event) => onModel(event.target.value)}
            aria-label="model"
            title="Model"
            className="cursor-pointer appearance-none bg-transparent text-[1em] text-faint underline decoration-dotted underline-offset-2 hover:text-ink"
          >
            {models.filter((option) => option.backend === agent.backend).length === 0 && (
              <option value={agent.model}>{agent.model}</option>
            )}
            {models
              .filter((option) => option.backend === agent.backend)
              .map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
          </select>{" "}
          · {view.delivery}
        </span>

        <span className="flex max-w-[45%] shrink-0 items-center overflow-hidden">
          <TagEditor
            tags={tags}
            known={knownTags}
            busy={busy}
            onAdd={(tag) => onTag(tagChange(tag))}
            onRemove={(tag) => onTag({ remove: [tag] })}
          />
        </span>


        <span className="flex shrink-0 items-center self-stretch border-l border-rule">
        {agent.permalink && (
          <a
            href={agent.permalink}
            target="_blank"
            rel="noreferrer"
            aria-label="open in Slack"
            title="Open in Slack"
            className="flex h-[var(--cell)] w-[var(--cell)] items-center justify-center border-r border-rule text-mid hover:text-ink"
          >
            <Icon name="external" size={14} />
          </a>
        )}
        <button
          type="button"
          onClick={() => onArchive(!archived)}
          disabled={busy || (!archived && agent.status === "working")}
          aria-label={archived ? "restore session" : "archive session"}
          title={!archived && agent.status === "working" ? "Stop the active turn first" : archived ? "Restore session" : "Archive session"}
          className="flex h-[var(--cell)] w-[var(--cell)] cursor-pointer items-center justify-center border-r border-rule text-mid hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Icon name={archived ? "restore" : "archive"} size={14} />
        </button>
        {reviewId && <button aria-label="Open change review" title="Open change review" aria-pressed={reviewingGit === true}
          onClick={() => { if (reviewingGit) closeReview(); else setReviewingGit(true); setMode("type"); }}
          className="flex cursor-pointer items-center justify-center px-3 text-mid hover:text-ink">
          <Icon name="diff" size={14} />
        </button>}
        <SplitAction label="Conversation autorun" icon="play" pressed={view.autorun ?? globalAutorun} disabled={changingAutorun}
          hint={`Autorun ${view.autorun ?? globalAutorun ? "on" : "off"}${view.autorun == null ? " · using global setting" : " · this conversation"}`}
          onClick={() => void changeAutorun(!(view.autorun ?? globalAutorun))}
          menu={[
            {label: "Use global setting", icon: view.autorun == null ? "tick" : "settings", checked: view.autorun == null, onClick: () => void changeAutorun(null)},
            {label: "Autorun on", icon: view.autorun === true ? "tick" : "play", checked: view.autorun === true, onClick: () => void changeAutorun(true)},
            {label: "Autorun off", icon: view.autorun === false ? "tick" : "stop", checked: view.autorun === false, onClick: () => void changeAutorun(false)},
          ]} />
        <SplitAction
          label={can.fork ? "Fork in chat" : `${agent.backend} cannot fork a session`}
          icon="fork"
          onClick={onFork}
          disabled={busy || !can.fork}
          menu={[{ label: "Fork to separate thread", icon: "split", onClick: onForkBeside }]}
        />
        {paneActions}
        {onMerge && (
          <button
            type="button"
            onClick={onMerge}
            disabled={busy || view.forkMerge?.state === "queued" || !can.merge}
            aria-label="merge into parent"
            title={
              !can.merge
                ? `${agent.backend} cannot fold a fork back in`
                : view.forkMerge?.state === "queued"
                  ? "Merge queued"
                  : "Merge into parent"
            }
            className="flex h-[var(--cell)] w-[var(--cell)] cursor-pointer items-center justify-center border-r border-rule text-merge hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Icon name={view.forkMerge?.state === "queued" ? "queue" : "merge"} size={14} />
          </button>
        )}
        <button
          type="button"
          onClick={onInterrupt}
          disabled={busy || agent.status !== "working"}
          aria-label="stop the turn"
          title="Stop the turn"
          className="flex h-[var(--cell)] w-[var(--cell)] cursor-pointer items-center justify-center text-ink disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Icon name="stop" size={14} />
        </button>
        </span>
      </div>

      {reviewId && <div hidden={!reviewingGit} className="flex min-h-0 flex-1 flex-col"><GitReview key={reviewId} agentId={agent.id} reviewId={reviewId} onRevised={setReviewId} active={reviewingGit === true} onClose={closeReview} onQuote={quote => {
        setDiffs(current => [...current, quote]);
        setMode("type");
        closeReview();
        window.requestAnimationFrame(() => composer.current?.focus());
      }} /></div>}
      {mode === "diagram" && (
        <DiagramComposer
          agentId={agent.id}
          edits={edits}
          onEdits={setEdits}
          onCreate={(about) => {
            onCreateDiagram(about);
            setMode("type");
          }}
          say={say}
          busy={busy}
        />
      )}
      {mode === "draw" && <Sketch ref={sketch} onChange={setSketchReady} say={say} />}

      <ReviewQuoteMenus.Provider value={openQuoteMenu}><div
        ref={timeline}
        hidden={mode !== "type" || reviewingGit === true}
        onPointerDown={(event) => {
          if ((event.target as Element).closest("a[href]")) return;
          if ((event.button === 2 || (event.button === 0 && event.ctrlKey)) && selectedQuote.current) event.preventDefault();
        }}
        onContextMenu={openQuoteMenu}
        onScroll={(event) => {
          const node = event.currentTarget;
          following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
          if (node.scrollTop < 80) void loadEarlier();
        }}
        onWheel={() => setQuoteMenu(null)}
        onTouchMove={() => setQuoteMenu(null)}
        data-transcript
        className="quiet-scroll min-h-0 flex-1 overflow-y-auto px-[var(--pane-x)] py-2"
      >
        <div ref={timelineBody}>
          {view.hasEarlier && <button type="button" disabled={historyLoading} onClick={() => void loadEarlier()} className="mb-3 cursor-pointer text-[12px] text-faint hover:text-ink">{historyLoading ? "Loading earlier messages…" : "Load earlier messages"}</button>}
          {initialPreview !== undefined && optimistic.length === 0 ? (
            <Markdown>{initialPreview}</Markdown>
          ) : items.length === 0 ? (
            <p className="text-[13px] text-faint">Nothing on the timeline yet.</p>
          ) : (
            renderedTimeline
          )}
          {agent.status === "complete" && optimistic.length === 0 && view.nextActions && (
            <section ref={recommendationElement} aria-label="Suggested next steps" role="group" className="next-choices">
              <h3>Next</h3>
              <div>
                {view.nextActions.actions.map(action => <button key={action.message} type="button" aria-label={action.label} title={action.message}
                  disabled={busy} onClick={() => sayImmediately(action.message, [], false)}
                  className="cursor-pointer text-left hover:bg-wash focus-visible:outline-2 focus-visible:outline-ink disabled:opacity-40">
                  <span>{action.label}</span><span>{action.message}</span>
                </button>)}
              </div>
            </section>
          )}
        </div>
      </div></ReviewQuoteMenus.Provider>

      {quoteMenu && (
        <div
          role="group"
          aria-label="message actions"
          autoFocus
          tabIndex={-1}
          ref={(node) => {
            menu.current = node;
            node?.focus({ preventScroll: true });
          }}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Escape") setQuoteMenu(null);
          }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              setQuoteMenu(null);
            }
          }}
          onPointerDown={(event) => event.preventDefault()}
          style={{ left: quoteMenu.x, top: quoteMenu.y }}
          className="fixed z-40 flex border border-edge bg-card text-ink shadow-[0_8px_24px_rgba(33,29,25,0.16)] outline-none"
        >
          {quoteMenu.text && (
            <button
              type="button"
              onClick={quoteSelection}
              aria-label={quoteMenu.diff?quoteMenu.diff.wholeFile?"Quote file into chat":"Quote diff into chat":"quote reply"}
              title={quoteMenu.diff?quoteMenu.diff.wholeFile?"Quote file into chat":"Quote diff into chat":"Quote reply"}
              className="flex h-9 w-9 cursor-pointer items-center justify-center hover:bg-wash"
            >
              <Icon name="quote" />
            </button>
          )}
          {quoteMenu.anchor && <button type="button" aria-label="quote into thread" title="Quote into thread"
            disabled={busy || !can.fork} className="flex h-9 w-9 cursor-pointer items-center justify-center hover:bg-wash disabled:opacity-30"
            onClick={() => {
              const anchor = quoteMenu.anchor!;
              const thread = { ...anchor, agentId: `quote:${agent.id}:${anchor.entryId}:${anchor.start}:${anchor.end}`, parentId: agent.id };
              const rect = new DOMRect(quoteMenu.x, quoteMenu.y, 0, 0);
              setQuoteMenu(null); window.getSelection()?.removeAllRanges();
              startDiscussion(thread, rect);
            }}><Icon name="thread" /></button>}
          {quoteMenu.slackUrl && (
            <a
              href={quoteMenu.slackUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="open in Slack"
              title="Open in Slack"
              onClick={() => setQuoteMenu(null)}
              className="flex h-9 w-9 items-center justify-center hover:bg-wash"
            >
              <Icon name="external" />
            </a>
          )}
          {quoteMenu.entry !== null &&
            REACTIONS.map((choice) => {
              const on = quoteMenu.reaction === choice.key;
              return (
                <button
                  key={choice.key}
                  type="button"
                  // The same one again takes it back, so a misclick costs
                  // one more click rather than a trip to a menu.
                  onClick={() => {
                    onReact(quoteMenu.entry as number, on ? "" : choice.key);
                    setQuoteMenu(null);
                  }}
                  aria-label={choice.label}
                  aria-pressed={on}
                  title={choice.label}
                  className={`flex h-9 w-9 cursor-pointer items-center justify-center hover:bg-wash ${
                    on ? "bg-band text-ink" : "text-mid"
                  }`}
                >
                  <Icon name={choice.icon} size={14} />
                </button>
              );
            })}
        </div>
      )}

      <footer
        className={`flex shrink-0 flex-col border-t ${
          draggingImages ? "border-drop bg-wash" : "border-rule bg-card"
        }`}
      >
        {pinned.saving && <span aria-label="Saving pinned messages" className="sr-only">Saving</span>}
        {pinned.messages.length > 0 && <ol aria-label="Pinned messages" className="quiet-scroll max-h-48 overflow-auto px-[var(--pane-x)] py-2">
          {pinned.messages.map(message => <li key={message.id} data-pinned-message={message.id} className="flex items-center gap-2 py-1 text-[12px] text-mid">
            <div className="min-w-0 flex-1"><p className="line-clamp-3 whitespace-pre-wrap">{message.text || (message.edits ? "Drawn change" : "Attached files")}</p>{message.files.length > 0 && <p className="truncate text-[11px] text-faint">{message.files.map(file => file.name).join(", ")}</p>}</div>
            <button type="button" aria-label="Send pinned message now" title="Send now" disabled={busy || pinPending !== null} onClick={() => void sendPinned(message)} className="cursor-pointer p-1 text-mid hover:text-ink disabled:opacity-30"><Icon name="arrowUp" size={16} /></button>
            <button type="button" aria-label="Discard pinned message" title="Discard" disabled={pinPending !== null} onClick={() => pinned.remove(message.id)} className="cursor-pointer p-1 text-faint hover:text-ink disabled:opacity-30"><Icon name="discard" size={14} /></button>
          </li>)}
        </ol>}
        {mode !== "type" && (
          <div className="flex items-center gap-2 px-[var(--pane-x)] pt-[6px] text-[11.5px] text-faint">
            <Icon name={MODES.find((option) => option.mode === mode)?.icon ?? "pen"} size={13} />
            {MODES.find((option) => option.mode === mode)?.label}
            {mode === "diagram" && edits.length > 0 && (
              <span className="tnum text-[10.5px] text-ok">{edits.length}</span>
            )}
            <button
              type="button"
              onClick={() => setMode("type")}
              className="cursor-pointer text-faint hover:text-ink"
            >
              back to typing
            </button>
          </div>
        )}
        {correcting && (
          <div className="flex items-center gap-2 px-[var(--pane-x)] pt-[6px] text-[11.5px] text-faint">
            <Icon name="quote" size={13} />
            <span className="min-w-0 flex-1 truncate text-mid">Not yet: {correcting.text}</span>
            <button
              type="button"
              onClick={onStopCorrecting}
              title="Say it to the agent instead"
              className="cursor-pointer px-1 hover:text-ink"
            >
              ×
            </button>
          </div>
        )}
        <Attachments
          uploads={pictures.uploads}
          error={pictures.error}
          dragging={draggingImages}
          onDrop={pictures.drop}
          onReplace={pictures.replace}
          onNote={text => setDraft(current => [current, text].filter(Boolean).join("\n\n"))}
        />
        {draggingInbox&&<p role="status" className="px-3 py-1 text-[12px] text-mid">Drop to attach source</p>}
        {inboxDropError&&<p role="alert" className="px-3 py-1 text-[12px] text-remove">{inboxDropError}</p>}
        <div className="px-3">{diffs.map((quote, index) => <DiffAttachment key={index} quote={quote} onRemove={() => setDiffs(current => current.filter((_, at) => at !== index))} />)}</div>
        {(voice.error || voice.status) && <p role={voice.error ? "alert" : "status"} className={`px-3 py-1 text-[12px] break-words ${voice.error ? "text-remove" : "text-mid"}`}>{voice.error || voice.status}</p>}
        <div data-composer-row className="flex items-stretch">
          <input
            ref={picker}
            type="file"
            multiple
            className="hidden"
            onChange={(event) => {
              pictures.add(Array.from(event.target.files ?? []));
              event.target.value = "";
            }}
          />
          <SplitAction
            label="Attach files"
            icon="attach"
            onClick={() => picker.current?.click()}
            disabled={busy}
            from="left"
            menu={MODES.filter((option) => option.mode !== "type").map((option) => ({
              label: option.label,
              icon: option.icon,
              onClick: () => setMode(option.mode),
            }))}
            up
          />
          {voice.supported && <SplitAction label={voice.error ? "Retry microphone" : voice.listening ? "Stop listening" : "Dictate"} icon="mic" onClick={() => { if (voice.error) voice.setListening(true); else if (talking) talk(false); else voice.setListening(!voice.listening); }} pressed={voice.listening} menu={[{ label: talking ? "End voice mode" : "Voice mode", icon: "mic", onClick: () => talk(!talking) }]} up from="left" />}
          <textarea
            ref={composer}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onPaste={(event) => {
              const files = Array.from(event.clipboardData.files);
              if (files.length > 0) {
                event.preventDefault();
                pictures.add(files);
              }
            }}
            onKeyDown={(event) => {
              // Enter sends immediately; Shift+Enter keeps a newline.
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                send();
              }
              // Tab saves correction feedback on the task; otherwise it files a new task.
              if (event.key === "Tab" && !event.shiftKey && mode !== "diagram") {
                event.preventDefault();
                if (correcting) send(true);
                else void toTask();
              }
            }}
            rows={1}
            data-composer
            placeholder={correcting ? "What is still wrong?" : mode === "type" ? "" : PLACEHOLDER[mode]}
            className="min-h-[var(--cell)] min-w-0 flex-1 resize-none overflow-y-hidden border-x border-rule bg-paper px-3 py-[8px] text-[var(--said)] leading-[1.35] outline-none placeholder:text-faint"
          />
          {mode === "type" ? (
            <SplitAction
              label="Send message"
              hint="Send message"
              icon="send"
              onClick={() => send()}
              disabled={busy || !canSend}
              menu={[
                ...(working
                  ? [{ label: "Queue after this turn", icon: "queue" as const, onClick: () => send(true) }]
                  : []),
                { label: "Add to the task list", icon: "tasks" as const, onClick: () => void toTask() },
              ]}
              up
            />
          ) : (
            // A drawing is made at the moment it is sent, so there is
            // nothing yet to put on the task list.
            <SplitAction
              label={mode === "diagram" ? "Send the change" : "Send the picture"}
              hint={mode === "diagram" ? "Send the change" : "Send the picture"}
              icon="send"
              onClick={() => send()}
              disabled={busy || !canSend}
              menu={[
                ...(working
                  ? [
                      {
                        label: "Queue after this turn",
                        icon: "queue" as const,
                        onClick: () => send(true),
                      },
                    ]
                  : []),
                // A drawn change is an edit to a file, and a task cannot
                // carry one; a picture it can.
                ...(mode === "draw"
                  ? [{ label: "Add to the task list", icon: "tasks" as const, onClick: () => void toTask() }]
                  : []),
              ]}
              up
            />
          )}
        </div>
      </footer>
    </section>
    {discussion && <QuoteDiscussion key={discussion.thread.agentId} thread={discussion.thread} ready={discussion.ready} onRetry={() => startDiscussion(discussion.thread, discussion.rect)} rect={discussion.rect} onClose={closeDiscussion} onChanged={onThreadsChanged} onOpen={id => { onOpenAgent(id); closeDiscussion(); }} siblings={threadData.filter(thread => thread.entryId === discussion.thread.entryId && thread.start < discussion.thread.end && thread.end > discussion.thread.start)} onSwitch={thread => setDiscussion({ thread, rect: discussion.rect })} canMerge={can.merge} />}
    </ReviewLinks.Provider></FileReviewProvider>
  );
}

/**
 * Something you sent. A drawn diagram change shows as the diagram, and a
 * picture as the picture, with the words the agent got one click away.
 */
/// One tool call, whole: when it ran, what it ran, and whatever it printed.
///
/// Collapsed activity represents its latest entry; expansion restores each source time.
const ToolGroup = memo(function ToolGroup({ entries, showLatest, renderNotice, previousAt,compact=false,working=false,activity }: { entries: Entry[]; showLatest: boolean; previousAt?:number;compact?:boolean;working?:boolean;activity?:string; renderNotice: (entry: Entry,previousAt?:number) => ReactNode }) {
  const times=useContext(DetailContext).timestamps;
  const [open, setOpen] = useState(false);
  const [latestOpen,setLatestOpen]=useState(true);
  const [outputs, setOutputs] = useState<Record<string, string>>({});
  const loaded = useRef(new Map<number, Entry>());
  const pending = useRef(new Set<number>());
  const controllers = useRef(new Set<AbortController>());
  useEffect(() => () => { for (const controller of controllers.current) controller.abort(); }, []);
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  const checks = entries.filter(isFleetCheck).length;
  const background = checks > 0 || entries.some(entry => entry.kind === "commentary");
  const activities = entries.length - checks;
  const latest = showLatest && !background ? entries.at(-1) : null;
  const folded = latest ? entries.slice(0, -1) : entries;
  const visible = useMemo(() => open ? entries : latest&&latestOpen ? entries.slice(-1) : [], [entries, open, latest,latestOpen]);
  useEffect(() => {
    const wanted = new Set(visible.filter(entry => entry.outputDeferred).map(entry => entry.id));
    for (const id of loaded.current.keys()) if (!wanted.has(id)) loaded.current.delete(id);
    setOutputs(current => Object.fromEntries(Object.entries(current).filter(([id]) => wanted.has(Number(id)))));
    // A refreshed page replaces entry objects; unrelated live events preserve them.
    const deferred = visible.filter(entry => entry.outputDeferred && loaded.current.get(entry.id) !== entry && !pending.current.has(entry.id));
    setError("");
    if (!deferred.length) return;
    const controller = new AbortController();
    controllers.current.add(controller);
    for (const entry of deferred) pending.current.add(entry.id);
    void api.toolOutputs(deferred[0].agentId, deferred[0].id, deferred.at(-1)!.id, controller.signal).then(saved => {
      if (controller.signal.aborted) return;
      if (deferred.some(entry => !(entry.id in saved))) throw new Error("Tool output is no longer available");
      for (const entry of deferred) loaded.current.set(entry.id, entry);
      setOutputs(current => ({ ...current, ...saved }));
    }).catch(error => { if (!controller.signal.aborted) setError(String(error)); }).finally(() => {
      controllers.current.delete(controller);
      for (const entry of deferred) pending.current.delete(entry.id);
    });
  }, [visible, attempt]);
  const tool = (entry: Entry,index:number) => {
    if(!open&&entry!==latest)return <div key={entry.id} data-entry={entry.id} />;
    const prior=open?(entries[index-1]?.at??previousAt):(folded.at(-1)?.at??previousAt);
    return entry.kind==="worked"?<ToolCall key={entry.id} entry={entry} previousAt={prior} output={outputs[entry.id]} />:<div key={entry.id}>{renderNotice(entry,prior)}</div>;
  };
  return <div data-message-activity={compact?"":undefined} data-tool-row={compact?undefined:""} className={compact?"py-1":"border-b border-hair py-2"}>
    {folded.length > 0 && <details className="group" data-fleet-checks={background ? "" : undefined} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-faint marker:content-none hover:text-mid">
        {!compact&&(open?<span data-message-time aria-hidden="true" className={times?"shrink-0 text-[10.5px] opacity-0":"sr-only"}>{minute(folded.at(-1)!.at)}</span>:<TimelineTime at={folded.at(-1)!.at} previousAt={previousAt} from={folded[0].at} />)}
        <span className="w-2 text-center group-open:rotate-90">›</span>
        <span>{background ? `${checks ? `${checks} fleet ${checks === 1 ? "check" : "checks"}` : "Fleet activity"}${activities ? ` · ${activities} activity ${activities === 1 ? "item" : "items"}` : ""}` : `${folded.length} tool ${folded.length === 1 ? "call" : "calls"}`}</span>
        {working&&!latest&&<WorkingBubbles/>}
        {activity&&!latest&&<span data-current-activity className="min-w-0 basis-full whitespace-pre-wrap break-words text-mid">{activity}</span>}
      </summary>
      {(open || background) && <div className="mt-1 flex flex-col">{folded.map(tool)}</div>}
    </details>}
    {latest && <details open={latestOpen} onToggle={event=>setLatestOpen(event.currentTarget.open)} data-latest-tool>
      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-faint marker:content-none"><span>{latestOpen?"⌄":"›"}</span><span>Latest tool output</span>{working&&<WorkingBubbles/>}{activity&&<span data-current-activity className="min-w-0 basis-full whitespace-pre-wrap break-words text-mid">{activity}</span>}</summary>
      {latestOpen&&<div className="flex flex-col">{tool(latest,entries.length-1)}</div>}
    </details>}
    {error && <p role="alert" className="text-[12px] text-remove">{error} <button className="cursor-pointer underline" onClick={() => retry(value => value + 1)}>Retry</button></p>}
  </div>;
});

function ToolCall({ entry, output, previousAt }: { entry: Entry; output?: string; previousAt?:number }) {
  const printed = entry.outputDeferred ? output : entry.output;
  return (
    <div data-entry={entry.id} className="flex gap-3 border-t border-hair py-[7px] text-[11.5px] leading-[1.45] text-mid">
      <TimelineTime at={entry.at} previousAt={previousAt} />
      <div className="min-w-0 flex-1">
        {(entry.text !== "Command" || !entry.detail) && <span className="mr-2 text-faint">{entry.text}</span>}
        {(["List conversations", "Read conversation", "Send agent message"].includes(entry.text)) ? <details>
          <summary className="cursor-pointer text-faint">Details</summary>
          <pre className="quiet-scroll max-h-64 overflow-auto whitespace-pre-wrap">{entry.detail}{printed ? `\n${printed}` : ""}</pre>
        </details> : <>{entry.detail&&<div className="break-words whitespace-pre-wrap">
          <Code text={entry.detail} />
        </div>}
        {entry.outputDeferred && printed === undefined && <p className="mt-2 text-faint">Loading output…</p>}
        {printed && (
          <Copyable>
            <pre className="quiet-scroll mt-2 max-h-64 overflow-auto bg-band p-2 font-mono text-[11px] leading-[1.4] text-ink whitespace-pre-wrap">
              {printed}
            </pre>
          </Copyable>
        )}</>}
      </div>
    </div>
  );
}

/// Anything anyone said: the words, and whatever came with them.
function Said({ text, detail, owner }: { text: string; detail: string; owner:{agentId:string;entryId:number} }) {
  const diffs: DiffQuote[] = detail.startsWith("diff-attachments:") ? JSON.parse(detail.slice("diff-attachments:".length)) : [];
  for (const quote of diffs) text = text.slice(quote.text.trim().length).trimStart();
  const { body, names } = splitAttached(text);
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      {diffs.map((quote, index) => <DiffAttachment key={index} quote={quote} owner={owner} />)}
      {body.trim() && (body.includes("```mermaid") ? <DiagramMessage text={body} /> : <Markdown>{body}</Markdown>)}
      {names.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {names.map((name) => (
            <Attached key={name} name={name} />
          ))}
        </div>
      )}
    </div>
  );
}

function CoordinationSource({origin, onOpen, fallback="Source agent"}: {origin: string; onOpen: (id: string) => void; fallback?:string}) {
  const label = useContext(CoordinationTitles).get(origin) ?? fallback;
  return <button type="button" data-coordination-source={origin} title={`Open ${label}`} aria-label={`Open ${label}`}
    onClick={event => {event.stopPropagation(); onOpen(origin);}}
    className="max-w-[min(100%,40vw)] cursor-pointer truncate text-mid hover:text-ink sm:max-w-[min(100%,16rem)]">{label}</button>;
}

// Audit details are protocol metadata. Human and agent messages retain their original content.
function InterfaceAction({entry,previousAt,focused,onOpen}: {entry:Entry;previousAt?:number;focused:boolean;onOpen:(id:string)=>void}) {
  let label=entry.text,targets:string[]=[];
  try{
    const payload=JSON.parse(entry.detail),action=payload?.action;
    if(action&&typeof action==="object"&&["route","route_manual"].includes(action.action)){
      targets=Array.isArray(action.targets)&&action.targets.length>0&&action.targets.every((id:unknown)=>typeof id==="string")?action.targets:typeof action.target==="string"?[action.target]:[];
      label=targets.length?"Context queued for":"Context queued";
    }
  }catch{}
  return <div data-entry={entry.id} data-interface-action className={`border-b border-hair py-[var(--row-y)] text-[10.5px] text-faint ${focused?"bg-band":""}`}>
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      <TimelineTime at={entry.at} previousAt={previousAt}/><span>{label}</span>
      {[...new Set(targets)].map(id=><CoordinationSource key={id} origin={id} onOpen={onOpen} fallback="Conversation"/>)}
      {entry.detail&&<details className="group contents">
        <summary aria-label="Technical details" title="Technical details" className="cursor-pointer list-none marker:content-none"><span aria-hidden="true" className="inline-block group-open:rotate-90">›</span></summary>
        <pre className="quiet-scroll max-h-64 min-w-0 basis-full overflow-auto whitespace-pre-wrap break-words pl-[46px]"><Code text={entry.detail} language="json"/></pre>
      </details>}
    </div>
  </div>;
}

/// One message, drawn once.
///
/// Typing in the composer changes state on the panel, and without this
/// every keystroke re-rendered every message in the conversation --
/// Markdown and all -- which is what made a long session feel slow to type
/// in. The entry objects are stable between renders, so memo holds.
const Message = memo(function Message({
  entry,
  previousAt,
  focused,
  asked,
  onJump,
  onOpenAgent,
}: {
  entry: Entry;
  previousAt?:number;
  focused: boolean;
  /// The ids of every question asked, so a question can point at its
  /// neighbours.
  asked: number[];
  onJump: (id: number) => void;
  onOpenAgent: (id: string) => void;
}) {
  const tag = TAG[entry.kind];
  const mine = MINE.includes(entry.kind);
  // The daemon stores the delegated worker in both its notice and detail.
  // Keep that ID for navigation instead of repeating it as visible text.
  const workerSuffix = ` to ${entry.detail}`;
  const delegated = isDelegation(entry);
  if(entry.kind==="audit")return <InterfaceAction entry={entry} previousAt={previousAt} focused={focused} onOpen={onOpenAgent}/>;
  const fold = entry.kind === "coordination";
  const content = (
        <div
          key={entry.id}
          data-entry={fold ? undefined : entry.id}
          className={[
            fold ? "flex min-w-0 pt-2 text-mid [&_*]:text-mid" : "flex items-start gap-3 border-b border-hair py-[var(--row-y)] last:border-b-0",
            // The whole row, so what you said is found by running
            // your eye down the column rather than reading it.
            mine ? "group -mx-[var(--pane-x)] bg-mine px-[var(--pane-x)]" : "",
            focused ? "bg-band" : "",
          ].join(" ")}
        >
          {!fold && <TimelineTime at={entry.at} previousAt={previousAt} className="pt-[3px]" />}
          <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
            <div className="flex min-w-0 items-start gap-2 text-[var(--said)] leading-[1.55] break-words">
              {tag && !fold && (
                <span className={`flex max-w-[45%] shrink-0 flex-wrap items-baseline gap-x-2 pt-[2px] text-[10.5px] ${tag.tone}`}>
                  <span>{tag.label}</span>
                  {entry.kind === "coordination" && entry.origin && <CoordinationSource origin={entry.origin} onOpen={onOpenAgent} />}
                </span>
              )}
              <LongMessage text={entry.kind === "you" ? entry.text : ""}><ConversationPublication.Provider value={{before:entry.id,results:entry.sourceResults}}><Said text={delegated ? entry.text.slice(0, -workerSuffix.length) : entry.text} detail={entry.detail} owner={{agentId:entry.agentId,entryId:entry.id}} /></ConversationPublication.Provider></LongMessage>
              {delegated && <button type="button" onClick={() => onOpenAgent(entry.detail)}
                aria-label="Open delegated conversation" title="Open delegated conversation"
                className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center text-faint hover:text-ink">
                <Icon name="open" size={13} />
              </button>}
            </div>
            {entry.kind === "notice" && <ConditionDetails output={entry.output} />}
            {entry.reaction && (
              <span className="flex items-center text-mid">
                <Icon name={entry.reaction === "down" ? "thumbDown" : "thumbUp"} size={12} />
              </span>
            )}
            {entry.origin && entry.kind !== "coordination" && <span className="text-[11px] text-ok">← {entry.origin}</span>}
            {(["forked", "forkedFrom", "merged", "mergedInto"] as EntryKind[]).includes(entry.kind) && entry.detail ? (
              <button
                type="button"
                onClick={() => onOpenAgent(entry.detail)}
                aria-label={entry.kind === "merged" ? "open source session" : entry.kind === "mergedInto" ? "open destination session" : entry.kind === "forked" ? "open child session" : "open parent session"}
                title={entry.kind === "merged" ? "Open source session" : entry.kind === "mergedInto" ? "Open destination session" : entry.kind === "forked" ? "Open child session" : "Open parent session"}
                className="flex h-6 w-6 cursor-pointer items-center justify-center text-merge"
              >
                <Icon name="open" size={13} />
              </button>
            ) : entry.detail && !delegated && !entry.detail.startsWith("diff-attachments:") ? (
              <span className="text-[11px] text-faint">{entry.detail}</span>
            ) : null}
          </div>
          {mine && asked.length > 1 && (
            <span className="flex shrink-0 items-center gap-[2px] opacity-0 transition-opacity group-hover:opacity-100">
              {(
                [
                  ["the question before this", asked[asked.indexOf(entry.id) - 1], "rotate-180"],
                  ["the question after this", asked[asked.indexOf(entry.id) + 1], ""],
                ] as const
              ).map(([label, to, turn]) => (
                <button
                  key={label}
                  type="button"
                  disabled={to === undefined}
                  onClick={() => to !== undefined && onJump(to)}
                  aria-label={label}
                  title={label}
                  className={`flex h-6 w-6 cursor-pointer items-center justify-center text-faint hover:text-ink disabled:cursor-default disabled:opacity-25 ${turn}`}
                >
                  <Icon name="chevronDown" size={12} />
                </button>
              ))}
            </span>
          )}
        </div>
      );
  return fold ? <details data-entry={entry.id} data-internal-update className={`group border-b border-hair py-[var(--row-y)] ${focused ? "bg-band" : ""}`}>
    <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 text-[10.5px] text-faint marker:content-none hover:text-mid">
      <TimelineTime at={entry.at} previousAt={previousAt} className="mr-1" />
      <span aria-hidden="true" className="w-2 text-center group-open:rotate-90">›</span><span>Internal update</span>
      {entry.origin && <CoordinationSource origin={entry.origin} onOpen={onOpenAgent} />}
    </summary>
    <div className="min-w-0 pl-[46px]">{content}</div>
  </details> : content;
});

/// Preview media inline; offer other artifacts as downloads.
function Attached({ name }: { name: string }) {
  const [missing, setMissing] = useState(false);
  const url = `/api/attachments/${encodeURIComponent(name)}`;
  const shape = "max-h-64 max-w-[min(520px,100%)] rounded-[3px] border border-rule";
  if (missing) return <span className="text-[12px] text-faint">{name}</span>;
  if (/\.(mp4|m4v|webm|mov)$/i.test(name)) {
    return (
      <video
        src={url}
        controls
        preload="metadata"
        title={name}
        onError={() => setMissing(true)}
        className={shape}
      />
    );
  }
  if (!/\.(png|jpe?g|gif|webp|svg)$/i.test(name)) {
    const label = name.startsWith("art_") ? name.slice(name.indexOf("-") + 1) : name;
    return (
      <span className="inline-flex items-center"><a href={url} download={label} title="Download file" className="flex items-center gap-2 text-[13px] text-ink underline underline-offset-2">
        <Icon name="attach" />
        {label}
      </a><ReviewFileButton url={url} /></span>
    );
  }
  return (
    <ReviewImage src={url} alt={name} onError={() => setMissing(true)} className={shape} />
  );
}

function DiagramMessage({ text }: { text: string }) {
  const source = text.match(/```mermaid\n([\s\S]*?)```/)?.[1] ?? "";
  // The boxes this change added, coloured the way the editor showed them.
  const added = [...text.matchAll(/^- New component `(\w+)`/gm)].map((match) => match[1]).join(",");
  const [svg, setSvg] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.renderDiagram(source, added ? added.split(",") : []).then(
      (drawn) => live && setSvg(drawn.svg),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [source, added]);
  const lines = text.split("\n");
  const changes = lines.filter((line) => line.startsWith("- ")).map((line) => line.slice(2));
  const firstChange = lines.findIndex((line) => line.startsWith("- "));
  const note = lines.slice(1, firstChange < 0 ? 1 : firstChange).join("\n").trim();
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <span className="flex items-center gap-2 text-[13px] text-mid">
        <Icon name="diagram" size={14} />
        Drew a change to the architecture
      </span>
      {note && <Markdown>{note}</Markdown>}
      <ul className="flex flex-col gap-[2px] text-[13.5px] leading-[1.45]">
        {changes.map((change, index) => (
          <li key={index} className="flex gap-2">
            <span className="text-ok">+</span>
            <span className="min-w-0">
              <Markdown>{change}</Markdown>
            </span>
          </li>
        ))}
      </ul>
      {svg && (
        <div
          className="max-w-[560px] rounded-[3px] border border-rule bg-[#fbf9f6] [&>svg]:h-auto [&>svg]:w-full"
          dangerouslySetInnerHTML={{ __html: svg.replace(/^<\?xml[^>]*>\s*/, "") }}
        />
      )}
      <details className="text-[12.5px] text-mid">
        <summary className="cursor-pointer text-faint hover:text-mid">What the agent was told</summary>
        <div className="mt-2 text-[13px]">
          <Markdown>{text}</Markdown>
        </div>
      </details>
    </div>
  );
}
