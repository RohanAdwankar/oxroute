"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { Agent } from "../lib/types";
import { Icon } from "./Icon";
import { ControlHint } from "./ControlHint";
import { terminalFontScale, textScale } from "../lib/keys";

export interface TerminalInfo { id: string; name: string; pending: string[]; granted: string[]; agentId?: string; sharedShell?: boolean; following?: boolean; followAgentId?: string }
export async function terminalApi<T>(path: string, body?: object, method = "POST", signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api/terminals${path}`, { signal, ...(body ? { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : { cache: "no-store" }) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}
export function TerminalPane({ id, agents, handle, paneActions, onEnd }: { id: string; agents: Agent[]; handle: ReactNode; paneActions?: ReactNode; onEnd: () => void }) {
  const host = useRef<HTMLDivElement>(null);
  const [info, setInfo] = useState<TerminalInfo>({ id, name: "Terminal", pending: [], granted: [] });
  const [error, setError] = useState("");
  const [streamError, setStreamError] = useState("");
  const token = useCallback(() => localStorage.getItem(`oxroute.terminal.${id}`) ?? "", [id]);
  const decide = (agentId: string, allow: boolean) => terminalApi<TerminalInfo>(`/${id}/consent`, { controller: token(), agentId, allow }).then(setInfo).catch(error => setError(String(error)));
  useEffect(() => {
    let live = true;
    const controller = new AbortController();
    let dispose = () => {};
    void (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]);
      if (!live || !host.current) return;
      const style = getComputedStyle(host.current);
      const terminal = new Terminal({ cursorBlink: true, fontSize: 13, fontFamily: "monospace", theme: { background: style.backgroundColor, foreground: style.color }, scrollback: 1000 });
      const history = new Terminal({ fontSize: 13, fontFamily: "monospace", convertEol: true, scrollback: 1000 });
      const liveElement = document.createElement("div"), historyElement = document.createElement("div");
      liveElement.className = "h-full";
      historyElement.className = "absolute inset-1";
      historyElement.style.visibility = "hidden";
      host.current.style.position = "relative";
      host.current.append(liveElement, historyElement);
      const palette = () => {
        const style = getComputedStyle(host.current!);
        terminal.options.theme = { background: style.backgroundColor, foreground: style.color, cursor: style.color, cursorAccent: style.backgroundColor,
          selectionBackground: style.color, selectionInactiveBackground: style.color, selectionForeground: style.backgroundColor };
        history.options.theme = terminal.options.theme;
      };
      palette();
      const theme = new MutationObserver(palette);
      theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
      const fit = new FitAddon();
      terminal.loadAddon(fit);
      terminal.open(liveElement);
      history.open(historyElement);
      let sending = Promise.resolve();
      const enqueue = (path: string, body: object) => {
        sending = sending.then(async () => { if (live) await terminalApi(path, body, "POST", controller.signal); })
          .catch(error => { if (live) setError(String(error)); });
        return sending;
      };
      const send = (data: string) => token() && enqueue(`/${id}/input`, { controller: token(), data });
      let pendingInput = "";
      let writing = false;
      const flushInput = async () => {
        if (writing) return;
        writing = true;
        try {
          while (live && pendingInput) {
            const data = pendingInput;
            pendingInput = "";
            await send(data);
          }
        } finally { writing = false; }
      };
      // Read history once, then let xterm scroll locally while the live screen keeps updating.
      let browsing = false, historyReady = false, loadingHistory = false, pendingScroll = 0, generation = 0;
      const returnLive = () => {
        generation++;
        browsing = historyReady = false;
        historyElement.style.visibility = "hidden";
        liveElement.style.visibility = "visible";
        terminal.focus();
      };
      historyElement.addEventListener("paste", event => {
        if (!event.clipboardData) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        returnLive();
        terminal.paste(event.clipboardData.getData("text/plain"));
      }, true);
      const historyInput = history.onData(data => { returnLive(); pendingInput += data; void flushInput(); });
      const historyScroll = history.onScroll(y => { if (historyReady && y === history.buffer.active.baseY) returnLive(); });
      const openHistory = async () => {
        loadingHistory = true;
        const current = generation;
        try {
          const snapshot = await terminalApi<{ text: string; alternate: boolean }>(`/${id}/history`, undefined, "GET", controller.signal);
          if (!live || current !== generation) return;
          if (snapshot.alternate) {
            const key = pendingScroll < 0 ? "A" : "B";
            void send(`\x1b${terminal.modes.applicationCursorKeysMode ? "O" : "["}${key}`.repeat(Math.abs(pendingScroll)));
            return;
          }
          if (pendingScroll >= 0) return;
          history.options.scrollback = Math.max(1000, snapshot.text.split("\n").length);
          history.resize(terminal.cols, terminal.rows);
          history.reset();
          await new Promise<void>(resolve => history.write(snapshot.text.trimEnd(), resolve));
          if (!live || current !== generation) return;
          history.scrollToBottom();
          history.scrollLines(pendingScroll);
          browsing = historyReady = true;
          liveElement.style.visibility = "hidden";
          historyElement.style.visibility = "visible";
          history.focus();
        } catch (error) { if (live) setError(String(error)); }
        finally { pendingScroll = 0; loadingHistory = false; }
      };
      terminal.attachCustomWheelEventHandler(event => {
        if (terminal.buffer.active.type !== "alternate" || terminal.modes.mouseTrackingMode !== "none" || !event.deltaY || event.ctrlKey) return true;
        event.preventDefault();
        if (event.deltaY > 0 && !loadingHistory) return false;
        const unit = event.deltaMode === 2 ? terminal.rows : event.deltaMode === 1 ? 1 : 1 / (terminal.options.fontSize! * 1.2);
        pendingScroll += Math.sign(event.deltaY) * Math.max(1, Math.round(Math.abs(event.deltaY) * unit));
        if (!loadingHistory) void openHistory();
        return false;
      });
      let replaying = true;
      let userInput = false;
      const markInput = () => { if (loadingHistory && !browsing) generation++; userInput = true; setTimeout(() => { userInput = false; }, 0); };
      const inputEvents = ["keydown", "keypress", "input", "paste"];
      const element = host.current;
      for (const event of inputEvents) element.addEventListener(event, markInput, true);
      const input = terminal.onData(data => { if (!replaying || userInput) { pendingInput += data; void flushInput(); } });
      const binary = terminal.onBinary(data => {
        if (replaying && !userInput) return;
        if (pendingInput) { const text = pendingInput; pendingInput = ""; void send(text); }
        if (token()) void enqueue(`/${id}/input`, { controller: token(), data, binary: true });
      });
      const resize = () => {
        // Keep xterm's mouse coordinates unzoomed and scale its font instead.
        const scale = Number(getComputedStyle(element.parentElement!).zoom);
        element.style.zoom = String(1 / scale);
        terminal.options.fontSize = history.options.fontSize = 13 * scale * Number(terminalFontScale.get()) / 100 * Number(textScale.get()) / 100;
        fit.fit();
        history.resize(terminal.cols, terminal.rows);
        if (token()) void terminalApi(`/${id}/resize`, { controller: token(), rows: terminal.rows, cols: terminal.cols }).catch(error => setStreamError(String(error)));
      };
      const unsubscribeFont = terminalFontScale.subscribe(resize);
      const unsubscribeText = textScale.subscribe(resize);
      const observer = new ResizeObserver(resize);
      observer.observe(host.current);
      observer.observe(host.current.parentElement!);
      let after = 0;
      let timer: ReturnType<typeof setTimeout>;
      const poll = async () => {
        try {
          const result = await terminalApi<{ terminal: TerminalInfo; bytes: number[]; end: number; reset: boolean }>(`/${id}?after=${after}&wait=true`, undefined, "GET", controller.signal);
          if (!live) return;
          if (result.terminal.agentId && !token()) {
            const owner = await terminalApi<{ controller: string }>(`/${id}/claim`, {}, "POST", controller.signal);
            if (!live) return;
            localStorage.setItem(`oxroute.terminal.${id}`, owner.controller);
            void terminalApi(`/${id}/resize`, { controller: owner.controller, rows: terminal.rows, cols: terminal.cols }).catch(error => setStreamError(String(error)));
          }
          setInfo(current => JSON.stringify(current) === JSON.stringify(result.terminal) ? current : result.terminal);
          if (result.reset) { replaying = true; terminal.reset(); }
          if (result.bytes.length) await new Promise<void>(resolve => terminal.write(new Uint8Array(result.bytes), resolve));
          replaying = false;
          setStreamError("");
          after = result.end;
          if (live) timer = setTimeout(poll, 0);
        } catch (error) { if (live) { setStreamError(String(error)); timer = setTimeout(poll, 200); } }
      };
      void poll();
      dispose = () => { clearTimeout(timer); theme.disconnect(); observer.disconnect(); unsubscribeFont(); unsubscribeText(); input.dispose(); binary.dispose(); historyInput.dispose(); historyScroll.dispose(); terminal.dispose(); history.dispose(); liveElement.remove(); historyElement.remove(); for (const event of inputEvents) element.removeEventListener(event, markInput, true); };
    })().catch(error => setError(String(error)));
    return () => { live = false; controller.abort(); dispose(); };
  }, [id, token]);
  const name = (id: string) => agents.find(agent => agent.id === id)?.name ?? "Conversation";
  return <section data-terminal-pane={id} className="flex min-h-0 min-w-0 flex-1 flex-col bg-paper text-ink">
    <header data-pane-header className="flex min-h-[var(--bar)] shrink-0 items-center gap-2 border-b border-rule px-2">
      {handle}<Icon name="terminal" size={14} /><span data-pane-title className="min-w-0 flex-1 truncate text-[13px]">{info.name}</span>
      {paneActions}
      {info.sharedShell && <button type="button" aria-label="Follow agent" aria-pressed={!!info.following} title={info.following ? "Agent priority · click for user priority" : "User priority · click to follow agent"} className={`cursor-pointer ${info.following ? "text-ink" : "text-faint hover:text-ink"}`} onClick={() => void terminalApi<TerminalInfo>(`/${id}/follow`, { controller: token(), enabled: !info.following }).then(info => { setInfo(info); setError(""); }).catch(error => setError(String(error)))}><Icon name="thread" size={14} /></button>}
      {info.granted.length > 0 && <span className="flex min-w-0 max-w-[45%] items-center gap-2 overflow-x-auto" onFocusCapture={event => (event.target as HTMLElement).scrollIntoView({ block: "nearest", inline: "nearest" })}>{info.granted.map(agent => <ControlHint key={agent} text={`${name(agent)} can write. Delink revokes this conversation’s access.`}>
        <button type="button" aria-label={`Delink ${name(agent)}`} className="cursor-pointer text-[12px] text-faint hover:text-ink" onClick={() => void decide(agent, false)}>Delink</button>
      </ControlHint>)}</span>}
      <button title="End terminal session" aria-label="End terminal session" className="cursor-pointer text-faint hover:text-ink" onClick={() => {
        if (confirm("End this terminal session and its running shell?")) void terminalApi(`/${id}`, { controller: token() }, "DELETE").then(onEnd).catch(error => setError(String(error)));
      }}><Icon name="stop" size={13} /></button>
    </header>
    {info.pending.map(agent => <div key={agent} role="alertdialog" aria-label="Terminal access request" className="flex flex-wrap items-center gap-2 bg-card px-3 py-2 text-[12px]">
      <span>{name(agent)} would like to write to this terminal.</span>
      <button className="cursor-pointer font-semibold" onClick={() => void decide(agent, true)}>Allow</button>
      <button className="cursor-pointer" onClick={() => void decide(agent, false)}>Deny</button>
    </div>)}
    {(error || streamError) && <p role="alert" className="px-2 text-[12px] text-hold">{error || streamError}</p>}
    <div ref={host} aria-label="Interactive terminal" className="min-h-0 flex-1 overflow-hidden bg-paper p-1 text-ink" />
  </section>;
}
