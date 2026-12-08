"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode, type PointerEvent as ReactPointerEvent } from "react";

interface Viewport { width: number; height: number; generation: number }
const pageSizes = [[960, 600], [1280, 800], [1920, 1080]];
interface PageContext { viewport: Viewport; target: string; document: string; url: string; control: string }
const modifiers = (event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
const pointerButtons = ["left", "right", "middle", "back", "forward"] as const;
export interface BrowserInfo { width?: number; height?: number; context?: PageContext; id: string; name: string; agentId: string; human: boolean; target?: string; tabs?: { id: string; title: string; url: string }[] }
const zoomLevels = ["fit", "0.5", "0.75", "1", "1.25", "1.5", "2"] as const;
interface AgentCursor { x: number; y: number; click: { x: number; y: number; sequence: number; age: number } | null }
type ViewZoom = typeof zoomLevels[number];
function ClickIndicator({ click, viewport }: { click: NonNullable<AgentCursor["click"]>; viewport: Viewport }) {
  const [age] = useState(click.age);
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const timer = setTimeout(() => setVisible(false), Math.max(0, 600 - age));
    return () => clearTimeout(timer);
  }, [age]);
  return visible && <span data-agent-click aria-hidden="true" className="pointer-events-none absolute -ml-3 -mt-3 h-6 w-6 animate-ping rounded-full border-2 border-white bg-black/30 motion-reduce:animate-none" style={{ left: `${click.x / viewport.width * 100}%`, top: `${click.y / viewport.height * 100}%`, animationDuration: "600ms", animationDelay: `${-age}ms`, animationIterationCount: 1, animationFillMode: "forwards" }} />;
}

export async function browserApi<T>(path: string, body?: object, method = "POST", signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api/browsers${path}`, { signal, ...(body ? { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : { cache: "no-store" }) });
  if (!response.ok) throw new Error((await response.json()).error ?? "Browser request failed");
  return response.json();
}

export function BrowserPane({ id, handle, paneActions, onEnd }: { id: string; handle: ReactNode; paneActions?: ReactNode; onEnd: () => void }) {
  const [info, setInfo] = useState<BrowserInfo>();
  const [url, setUrl] = useState("");
  const [image, setImage] = useState<{ url: string; context: PageContext; socket: WebSocket } | null>(null);
  const [loadedContext, setLoadedContext] = useState<PageContext | null>(null);
  const [cursor, setCursor] = useState<AgentCursor | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [zoom, setZoom] = useState<ViewZoom>("fit");
  const controller = useRef("");
  const stream = useRef<WebSocket | null>(null);
  const address = useRef<HTMLInputElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const view = useRef<HTMLDivElement>(null);
  const receipt = useRef(0);
  const displayed = useRef<PageContext | null>(null);
  const incoming = useRef<PageContext | null>(null);
  const currentInfo = useRef<BrowserInfo | undefined>(undefined);
  const lastMove = useRef(0);
  const capturedPointer = useRef<number | null>(null);
  const pressedButtons = useRef(0);
  const human = info?.human ?? false;
  const dimensions = loadedContext?.viewport ?? { width: 1280, height: 800, generation: 0 };
  const pageSize = `${info?.width ?? 1280}x${info?.height ?? 800}`;
  const ready = !!loadedContext && loadedContext.control === info?.context?.control && loadedContext.target === info.context.target && loadedContext.document === info.context.document && loadedContext.url === info.context.url && loadedContext.viewport.width === info.context.viewport.width && loadedContext.viewport.height === info.context.viewport.height && loadedContext.viewport.generation === info.context.viewport.generation;

  useEffect(() => {
    const abort = new AbortController();
    let active = true, timer: ReturnType<typeof setTimeout>, objectUrl = "", retry = 250;
    let socket: WebSocket | null = null;
    const connect = () => {
      if (!active) return;
      let url: URL;
      try { url = new URL(`/api/browsers/${id}/stream`, location.href); }
      catch (error) { setError(String(error)); return; }
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocket(url);
      const current = socket;
      current.binaryType = "blob";
      current.onopen = () => current.send(JSON.stringify({ type: "authenticate", controller: controller.current }));
      stream.current = current;
      current.onmessage = event => {
        if (!active || current !== stream.current) return;
        if (typeof event.data === "string") {
          const message = JSON.parse(event.data);
          if (message.frame) { incoming.current = message.frame; return; }
          if (message.authenticated || message.released) return;
          if (message.receipt) { setError(message.receipt.error ?? ""); return; }
          if (Object.hasOwn(message, "cursor")) {
            const next: AgentCursor | null = message.cursor;
            if (next?.click && next.click.age >= 600) next.click = null;
            setCursor(next); return;
          }
          if (message.error) { setError(message.error); return; }
          const next: BrowserInfo = message.info;
          currentInfo.current = next;
          setInfo(next);
          if (document.activeElement !== address.current) setUrl(next.tabs?.find(tab => tab.id === next.target)?.url ?? "");
        } else {
          if (!incoming.current) { current.close(); return; }
          const nextUrl = URL.createObjectURL(event.data);
          if (objectUrl) URL.revokeObjectURL(objectUrl);
          objectUrl = nextUrl;
          setImage({ url: nextUrl, context: incoming.current, socket: current }); setError(""); retry = 250;
        }
      };
      current.onclose = () => {
        if (!active) return;
        capturedPointer.current = null; pressedButtons.current = 0;
        displayed.current = null; incoming.current = null;
        setLoadedContext(null);
        setCursor(null);
        setError("Browser disconnected. Reconnecting…");
        timer = setTimeout(connect, retry);
        retry = Math.min(retry * 2, 5000);
      };
      current.onerror = () => current.close();
    };
    void browserApi<{ controller: string }>(`/${id}/claim`, {}, "POST", abort.signal).then(result => {
      if (active) {
        let saved: string | null = null;
        try { saved = localStorage.getItem(`oxroute.browser.${id}.zoom`); } catch { /* Storage is optional for view preferences. */ }
        setZoom(zoomLevels.find(value => value === saved) ?? "fit");
        controller.current = result.controller; connect();
      }
    }).catch(error => { if (active) setError(String(error)); });
    return () => {
      active = false; clearTimeout(timer); abort.abort(); socket?.close();
      if (stream.current === socket) stream.current = null;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [id]);

  const send = useCallback((input: object, context = displayed.current) => {
    const socket = stream.current, info = currentInfo.current;
    if (socket?.readyState !== WebSocket.OPEN || !context || !info?.context) { setError("Wait for the current browser view"); return; }
    socket.send(JSON.stringify({ type: "input", id: ++receipt.current, context, ...input }));
  }, []);
  const release = useCallback((pointerOnly = false) => {
    if (!pointerOnly) capturedPointer.current = null;
    pressedButtons.current = 0;
    if (stream.current?.readyState === WebSocket.OPEN) stream.current.send(JSON.stringify({ type: "release", pointerOnly }));
  }, []);
  const forwardPointer = (event: ReactPointerEvent<HTMLDivElement>, move: boolean) => {
    const box = event.currentTarget.getBoundingClientRect();
    const point = { x: (event.clientX - box.left) * dimensions.width / box.width, y: (event.clientY - box.top) * dimensions.height / box.height, modifiers: modifiers(event) };
    const next = capturedPointer.current === event.pointerId ? event.buttons : 0;
    let buttons = pressedButtons.current;
    if (move && (buttons & ~next)) send({ action: "pointerMove", ...point, buttons });
    pointerButtons.forEach((button, index) => {
      const mask = 1 << index;
      if (!((buttons ^ next) & mask)) return;
      const down = !!(next & mask);
      buttons = down ? buttons | mask : buttons & ~mask;
      send({ action: down ? "pointerDown" : "pointerUp", ...point, button, buttons, clickCount: Math.max(1, event.detail) });
    });
    pressedButtons.current = next;
    if (move && event.type === "pointermove") send({ action: "pointerMove", ...point, buttons: next });
  };
  useEffect(() => {
    const hide = () => { if (document.hidden) release(); };
    const blur = () => release();
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", hide);
    return () => { window.removeEventListener("blur", blur); document.removeEventListener("visibilitychange", hide); };
  }, [release]);
  useEffect(() => {
    const screen = viewport.current;
    if (!screen) return;
    const wheel = (event: WheelEvent) => {
      if (!human) return;
      event.preventDefault(); event.stopPropagation();
      const box = screen.getBoundingClientRect();
      send({ action: "scroll", x: (event.clientX - box.left) * dimensions.width / box.width, y: (event.clientY - box.top) * dimensions.height / box.height, deltaX: event.deltaX, deltaY: event.deltaY, modifiers: modifiers(event) });
    };
    screen.addEventListener("wheel", wheel, { passive: false });
    return () => screen.removeEventListener("wheel", wheel);
  }, [human, send, dimensions.width, dimensions.height]);
  const changeZoom = (value: ViewZoom) => {
    setZoom(value);
    try { localStorage.setItem(`oxroute.browser.${id}.zoom`, value); } catch { /* Keep the current view usable without storage. */ }
  };
  const toggle = async () => {
    setBusy(true);
    try {
      const next = await browserApi<BrowserInfo>(`/${id}/control`, { controller: controller.current, human: !human });
      release();
      currentInfo.current = { ...currentInfo.current, ...next };
      setInfo(current => ({ ...current, ...next })); setError("");
      if (next.human) viewport.current?.focus({ preventScroll: true });
    } catch (error) { setError(String(error)); }
    finally { setBusy(false); }
  };
  return <section data-browser-pane={id} className="flex min-h-0 min-w-0 flex-1 flex-col bg-card">
    <header data-pane-header className="flex min-h-[var(--bar)] shrink-0 items-center gap-2 border-b border-rule px-2 text-[12px]">
      {handle}<span data-pane-title>Browser</span>
      <span role="status" className="ml-auto text-faint">{human ? ready ? "You have control" : "Updating view…" : "Agent has control"}</span>
      <button disabled={busy || !info} onClick={() => void toggle()} className="cursor-pointer bg-band px-2 py-1 disabled:opacity-50">{human ? "Resume agent" : "Take control"}</button>
      {paneActions}
      <button aria-label="End browser" title="End browser" className="cursor-pointer px-1 text-faint hover:text-ink" onClick={() => void browserApi(`/${id}`, { controller: controller.current }, "DELETE").then(onEnd).catch(error => setError(String(error)))}>×</button>
    </header>
    {info?.tabs && info.tabs.length > 1 && <div aria-label="Browser tabs" className="flex shrink-0 gap-1 overflow-x-auto p-1 text-[12px]">{info.tabs.map(tab => <button key={tab.id} disabled={!human} aria-pressed={tab.id === info.target} className={`max-w-48 truncate px-2 py-1 disabled:opacity-50 ${tab.id === info.target ? "bg-band" : "text-faint"}`} onClick={() => send({ action: "selectTab", target: tab.id })}>{tab.title || tab.url || "New tab"}</button>)}</div>}
    <form aria-label="Browser navigation" className="relative flex flex-wrap shrink-0 items-center gap-1 border-b border-rule p-1 text-[12px]" onSubmit={event => { event.preventDefault(); if (human && url.trim()) send({ action: "navigate", url: url.includes(":") ? url.trim() : `https://${url.trim()}` }); }}>
      <button type="button" aria-label="Browser back" disabled={!human} className="px-2 disabled:opacity-30" onClick={() => send({ action: "back" })}>←</button>
      <button type="button" aria-label="Browser forward" disabled={!human} className="px-2 disabled:opacity-30" onClick={() => send({ action: "forward" })}>→</button>
      <button type="button" aria-label="Browser reload" disabled={!human} className="px-2 disabled:opacity-30" onClick={() => send({ action: "reload" })}>↻</button>
      <button type="button" aria-label="New browser tab" disabled={!human} className="px-2 disabled:opacity-30" onClick={() => send({ action: "newTab" })}>+</button>
      <select aria-label="Browser view zoom" title="View zoom; use scrollbars to pan" value={zoom} onChange={event => changeZoom(event.target.value as ViewZoom)} className="min-w-0 shrink-0 cursor-pointer bg-band px-1 py-1 text-inherit">
        {zoomLevels.map(value => <option key={value} value={value}>{value === "fit" ? "Fit" : `${Number(value) * 100}%`}</option>)}
      </select>
      <details className="shrink-0">
        <summary aria-label="Browser options" title="Browser options" className="cursor-pointer list-none px-1">⋯</summary>
        <div className="absolute right-0 top-full z-10 w-48 bg-card p-2 shadow-md">
          <label className="flex items-center gap-2">Page size
            <select aria-label="Browser page size" title={human ? "Change the page layout" : "Take control to change page size"} disabled={!human || !ready} value={pageSize} className="min-w-0 flex-1 bg-band p-1" onChange={event => {
              const size = event.target.value === "pane" && view.current ? [Math.max(320, Math.min(3840, Math.round(view.current.clientWidth))), Math.max(200, Math.min(2160, Math.round(view.current.clientHeight)))] : event.target.value.split("x").map(Number);
              send({ action: "resize", width: size[0], height: size[1] });
            }}>
              {!pageSizes.some(([width, height]) => `${width}x${height}` === pageSize) && <option value={pageSize}>{info?.width} × {info?.height}</option>}
              {pageSizes.map(([width, height]) => <option key={width} value={`${width}x${height}`}>{width} × {height}</option>)}
              <option value="pane">Match pane</option>
            </select>
          </label>
        </div>
      </details>
      <input ref={address} aria-label="Browser address" placeholder="Enter a URL" disabled={!human} value={url} onChange={event => setUrl(event.target.value)} className="min-w-32 flex-1 bg-band px-2 py-1 outline-none disabled:opacity-50" />
      <button disabled={!human} className="px-2 disabled:opacity-30">Go</button>
      {(info?.tabs?.length ?? 0) > 1 && <button type="button" aria-label="Close browser tab" disabled={!human} className="px-2 disabled:opacity-30" onClick={() => send({ action: "closeTab", target: info!.target })}>×</button>}
    </form>
    {error && <p role="alert" className="px-2 py-1 text-[12px] text-faint">{error}</p>}
    <div ref={view} data-browser-scroll role="region" aria-label="Browser view" tabIndex={0} className="min-h-0 flex-1 overflow-auto bg-band">
      <div ref={viewport} role="application" aria-label="Browser viewport" tabIndex={human ? 0 : -1} className="relative outline-none" style={{ width: zoom === "fit" ? "100%" : dimensions.width * Number(zoom), aspectRatio: `${dimensions.width} / ${dimensions.height}` }}
        onBlur={() => release()}
        onKeyDown={event => {
          if (!human) return;
          event.stopPropagation(); event.preventDefault();
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "l") { address.current?.focus(); address.current?.select(); return; }
          if (event.key.toLowerCase() === "v" && (event.ctrlKey || event.metaKey)) { const context = displayed.current; void navigator.clipboard.readText().then(text => send({ action: "type", text }, context)).catch(error => setError(String(error))); return; }
          send({ action: "keyDown", key: event.key, code: event.code, virtualKeyCode: event.keyCode, text: event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey ? event.key : event.key === "Enter" ? "\r" : "", modifiers: modifiers(event), repeat: event.repeat });
        }}
        onKeyUp={event => {
          if (!human) return;
          event.stopPropagation(); event.preventDefault();
          send({ action: "keyUp", key: event.key, code: event.code, virtualKeyCode: event.keyCode, modifiers: modifiers(event) });
        }}
        onPaste={event => { if (human) { event.preventDefault(); send({ action: "type", text: event.clipboardData.getData("text/plain") }); } }}
        onContextMenu={event => { if (human) event.preventDefault(); }}
        onPointerDown={event => {
          if (!human) return;
          event.preventDefault(); event.currentTarget.focus({ preventScroll: true }); event.currentTarget.setPointerCapture(event.pointerId);
          capturedPointer.current = event.pointerId;
          forwardPointer(event, false);
        }}
        onPointerUp={event => {
          if (!human || capturedPointer.current !== event.pointerId) return;
          forwardPointer(event, true);
          capturedPointer.current = null;
          if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onPointerCancel={() => { capturedPointer.current = null; release(true); }}
        onLostPointerCapture={event => { if (capturedPointer.current === event.pointerId) { capturedPointer.current = null; release(true); } }}
        onPointerMove={event => {
          if (!human || (Date.now() - lastMove.current < 16 && (capturedPointer.current === event.pointerId ? event.buttons : 0) === pressedButtons.current)) return;
          lastMove.current = Date.now();
          forwardPointer(event, true);
        }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {image ? <img key={image.url} src={image.url} alt="Shared browser screen" onLoad={() => { if (image.socket !== stream.current) return; displayed.current = image.context; setLoadedContext(image.context); if (image.socket.readyState === WebSocket.OPEN) image.socket.send("ack"); }} draggable={false} className="block h-full w-full select-none" /> : <p className="p-4 text-[12px] text-faint">Opening browser…</p>}
        {cursor?.click && !human && <ClickIndicator key={cursor.click.sequence} click={cursor.click} viewport={dimensions} />}
        {cursor && !human && <div data-agent-cursor aria-hidden="true" className="pointer-events-none absolute" style={{ left: `${cursor.x / dimensions.width * 100}%`, top: `${cursor.y / dimensions.height * 100}%` }}>
          <svg width="18" height="24" viewBox="0 0 18 24" className="relative -left-px -top-px" fill="black" stroke="white" strokeWidth="1.5"><path d="M1 1v19l5-5 4 8 3-2-4-8h7Z" /></svg>
        </div>}
      </div>
    </div>
  </section>;
}
