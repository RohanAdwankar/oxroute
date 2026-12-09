"use client";

import {createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type ImgHTMLAttributes} from "react";
import {createPortal} from "react-dom";
import {Icon} from "./Icon";
import {MarkupTools, MarkupInput, MARKUP_INK, MARKUP_DEFAULT, type MarkupStyle, type MarkupTool} from "./MarkupTools";

export const FileReviews = createContext<((url: string) => void) | null>(null);
const imageExtensions = ["png", "jpg", "jpeg", "gif", "webp", "svg"];
const extensions = new Set([...imageExtensions, "pdf", "pptx", "txt", "md", "csv", "tsv", "json", "yaml", "yml", "log", "rs", "py", "js", "ts", "tsx", "html", "css", "sh", "toml", "xml"]);
export function savedReview(url: string) {return url.startsWith("/api/agents/") && url.split("/").length === 6 && url.split("/")[4] === "file-reviews";}
function imageReview(url: string) {
  const parts = url.split("/");
  const review = parts.slice(0, 6).join("/");
  return parts.length === 8 && parts[6] === "pages" && parts[7] === "1" && savedReview(review) ? review : "";
}
function fileLocation(url: string, base = "http://localhost") {
  try {
    const parsed = new URL(url, base);
    const file = parsed.pathname === "/api/artifacts" ? parsed.searchParams.get("path") ?? "" : decodeURIComponent(parsed.pathname);
    return {parsed, file};
  } catch { return null; }
}
export function reviewable(url: string) {
  if (imageReview(url)) return true;
  const location = fileLocation(url);
  return !!location && (location.parsed.pathname === "/api/artifacts" || location.parsed.pathname.startsWith("/api/attachments/")) &&
    extensions.has(location.file.split(".").at(-1)?.toLowerCase() ?? "");
}
export function ReviewFileButton({url}: {url: string}) {
  const open = useContext(FileReviews);
  return open && reviewable(url) ? <button type="button" onClick={event => {event.stopPropagation(); open(url);}} className="cursor-pointer px-2 text-xs text-mid hover:text-ink" title="Review submitted file">Review</button> : null;
}

export function ReviewImage({src, alt, ...props}: ImgHTMLAttributes<HTMLImageElement>) {
  const open = useContext(FileReviews);
  const interactive = open && typeof src === "string" && reviewable(src);
  // Keep the image itself focusable so linked Markdown images do not nest buttons.
  // eslint-disable-next-line @next/next/no-img-element
  return <img {...props} src={src} alt={alt} role={interactive ? "button" : undefined} tabIndex={interactive ? 0 : undefined}
    title={interactive ? "Enlarge and annotate" : props.title} style={interactive ? {...props.style, cursor: "zoom-in"} : props.style}
    onClick={interactive ? event => {event.preventDefault(); event.stopPropagation(); open(src);} : props.onClick}
    onKeyDown={interactive ? event => {if (event.key === "Enter" || event.key === " ") {event.preventDefault(); event.stopPropagation(); open(src);}} : props.onKeyDown} />;
}

type Point = [number, number];
type Annotation = {style?: MarkupStyle; page: number; quote: string; region: [number, number, number, number] | null; strokes: Point[][]; comment?: string; labels?: {at: Point; text: string}[]};
const isMark = (note: Annotation) => note.quote === "Drawing" && (note.region !== null || note.strokes.length > 0 || !!note.labels?.length);
type Review = {agentId: string; id: string; name: string; extension: string; sha256: string; pages: number; frameTimes?: number[]; text: string | null; status: string; feedback: string; annotations: Annotation[]};
async function response<T>(request: Promise<Response>): Promise<T> {
  const result = await request;
  if (!result.ok) throw new Error(await result.text());
  return result.json();
}
export function FileReviewProvider({agent, children}: {agent: string; children: ReactNode}) {
  const [url, setUrl] = useState("");
  return <FileReviews.Provider value={setUrl}>{children}{url && createPortal(<FileReview key={url} agent={agent} url={url} close={() => setUrl("")} />, document.body)}</FileReviews.Provider>;
}

type LocalImage = {file: File; apply: (file: File, text: string) => void};
export function DraftImageReview({file, url, close, apply}: LocalImage & {url: string; close: () => void}) {
  return createPortal(<FileReview agent="" url={url} close={close} local={{file, apply}} />, document.body);
}

function FileReview({agent, url, close, local}: {agent: string; url: string; close: () => void; local?: LocalImage}) {
  const [review, setReview] = useState<Review | null>(() => local ? {agentId:"",id:crypto.randomUUID(),name:local.file.name,extension:"png",sha256:"",pages:1,text:null,status:"pending",feedback:"",annotations:[]} : null), [error, setError] = useState("");
  const [page, setPage] = useState(1), [tool, setTool] = useState<MarkupTool | "select">("select"), [busy, setBusy] = useState(false);
  const [size, setSize] = useState({width: 1100, height: 700});
  const [typing, setTyping] = useState<{at: Point; value: string; style: MarkupStyle} | null>(null);
  const [annotationState, setAnnotationState] = useState<{notes: Annotation[]; history: Annotation[][]; active: number | null}>({notes: [], history: [], active: null});
  const {notes, active} = annotationState;
  const setActive = useCallback((active: number | null) => setAnnotationState(current => ({...current, active})), []);
  const setNotes = useCallback((update: Annotation[] | ((notes: Annotation[]) => Annotation[])) => setAnnotationState(current => ({...current, notes: typeof update === "function" ? update(current.notes) : update})), []);
  const [marker, setMarker] = useState<MarkupStyle>(MARKUP_DEFAULT);
  const gestureStyle = useRef<MarkupStyle>(MARKUP_DEFAULT);
  const draw = tool !== "select";
  const [text, setText] = useState("");
  const [gesture, setGesture] = useState<Point[]>([]);
  const gesturePoints = useRef<Point[]>([]), drawingPointer = useRef<number | null>(null);
  const surface = useRef<SVGSVGElement>(null);
  const [menu, setMenu] = useState<{x: number; y: number; quote: string} | null>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const manualHeight = useRef(0), fittedHeight = useRef(0);
  useLayoutEffect(() => {
    const editor = field.current, pane = editor?.parentElement, layout = pane?.parentElement;
    if (!editor || !pane || !layout) return;
    const fit = () => {
      const style = getComputedStyle(pane), stacked = getComputedStyle(layout).flexDirection === "column";
      const siblings = [...pane.children].filter(node => node !== editor) as HTMLElement[];
      const overhead = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) + parseFloat(style.rowGap) * siblings.length + siblings.reduce((sum, node) => sum + node.offsetHeight, 0);
      const available = Math.max(0, layout.clientHeight * (stacked ? .6 : 1) - overhead);
      editor.style.minHeight = `${Math.min(144, available)}px`;
      editor.style.maxHeight = `${available}px`;
      editor.style.height = "0px";
      editor.style.height = `${Math.min(available, Math.max(144, manualHeight.current, editor.scrollHeight))}px`;
      fittedHeight.current = editor.offsetHeight;
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(layout);
    for (const node of pane.children) if (node !== editor) observer.observe(node);
    return () => observer.disconnect();
  }, [text, active, notes, review]);
  const requestId = useRef(crypto.randomUUID());
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    return () => previous?.focus();
  }, []);
  const base = review ? `/api/agents/${encodeURIComponent(review.agentId)}/file-reviews/${review.id}` : "";
  useEffect(() => {
    if (local) return;
    const controller = new AbortController();
    const locationInfo = fileLocation(url, location.origin);
    if (!locationInfo) { setError("Could not open that file URL."); return; }
    const {parsed, file} = locationInfo, attachment = parsed.pathname.startsWith("/api/attachments/");
    const path = attachment ? file.slice("/api/attachments/".length) : parsed.searchParams.get("path");
    const existing = savedReview(url) ? url : imageReview(url);
    response<Review>(existing ? fetch(existing, {signal: controller.signal}) : fetch(`/api/agents/${encodeURIComponent(agent)}/file-reviews`, {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({path, attachment}), signal: controller.signal})).then(value => {
      let draft: {notes: Annotation[]; text: string} | null = null;
      try {draft = JSON.parse(sessionStorage.getItem(`oxroute.fileReview.${value.id}`) ?? "null");} catch {}
      setReview(value); setNotes(draft?.notes ?? value.annotations); setText(draft?.text ?? value.feedback);
    }).catch(reason => {if (!controller.signal.aborted) setError(String(reason));});
    return () => controller.abort();
  }, [agent, url, setNotes, local]);
  useEffect(() => {if (review && !local) sessionStorage.setItem(`oxroute.fileReview.${review.id}`, JSON.stringify({notes, text}));}, [review, notes, text, local]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault(); event.stopPropagation();
      if (typing) setTyping(null); else if (menu) setMenu(null); else close();
    };
    document.addEventListener("keydown", escape, true);
    return () => document.removeEventListener("keydown", escape, true);
  }, [menu, typing, close]);
  const originalName = fileLocation(url)?.file.split("/").at(-1) ?? "";
  const previewImage = !!imageReview(url) || reviewable(url) && imageExtensions.includes(originalName.split(".").at(-1)?.toLowerCase() ?? "");
  const isImage = review ? imageExtensions.includes(review.extension) : previewImage;
  const frames = review?.frameTimes?.length ?? 0;
  const pageLabel = (number: number) => frames ? `Frame ${number} (${review!.frameTimes![number-1].toFixed(2)}s)` : `Page ${number}`;
  const pageNotes = notes.filter(note => note.page === page);
  const point = useCallback((event: {clientX: number; clientY: number}): Point => {
    const bounds = surface.current!.getBoundingClientRect();
    return [Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)), Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height))];
  }, []);
  const changeNotes = useCallback((update: Annotation[] | ((notes: Annotation[]) => Annotation[])) => setAnnotationState(current => ({...current, history: [...current.history, current.notes], notes: typeof update === "function" ? update(current.notes) : update})), []);
  const addComment = useCallback((note: Annotation) => {
    setAnnotationState(current => ({notes: [...current.notes, note], history: [...current.history, current.notes], active: current.notes.length})); setMenu(null);
    field.current?.focus();
  }, []);
  const mark = useCallback((strokes: Point[][] = [], labels: NonNullable<Annotation["labels"]> = [], style: MarkupStyle = gestureStyle.current) => {
    changeNotes(current => {
      const index = current.length - 1, last = current[index];
      const append = last?.page === page && last.quote === "Drawing" && !last.region && (last.style ?? MARKUP_DEFAULT).color === style.color && (last.style ?? MARKUP_DEFAULT).width === style.width;
      return !append ? [...current, {page, quote: "Drawing", region: null, strokes, labels, style}] : current.map((note, i) => i === index ? {...note, strokes: [...note.strokes, ...strokes], labels: [...(note.labels ?? []), ...labels]} : note);
    });
  }, [page, changeNotes]);
  function commitText() {if (typing?.value.trim()) mark([], [{at: typing.at, text: typing.value.trim()}], typing.style); setTyping(null);}
  function quote() {
    if (menu) addComment({page: review?.pages ? page : 0, quote: menu.quote, region: null, strokes: []});
  }
  const finish = useCallback((event: PointerEvent) => {
    if (drawingPointer.current !== event.pointerId) return;
    drawingPointer.current = null;
    const points = gesturePoints.current, end = point(event), start = points[0]; gesturePoints.current = []; setGesture([]);
    if (!start) return;
    const area: Annotation["region"] = [Math.min(start[0], end[0]), Math.min(start[1], end[1]), Math.abs(start[0]-end[0]), Math.abs(start[1]-end[1])];
    if (tool === "select") {if (area[2] > .003 && area[3] > .003) addComment({page, quote: "Selected area", region: area, strokes: []});}
    else if (tool === "box") changeNotes(current => [...current, {page, quote: "Drawing", region: area, strokes: [], style: gestureStyle.current}]);
    else if (tool === "arrow") {
      const {width, height} = size;
      const angle = Math.atan2((end[1]-start[1])*height, (end[0]-start[0])*width), head = Math.max(15, width*.02) * gestureStyle.current.width;
      const tip = (angle: number): Point => [Math.max(0, Math.min(1, end[0]-head*Math.cos(angle)/width)), Math.max(0, Math.min(1, end[1]-head*Math.sin(angle)/height))];
      mark([[start, end], [tip(angle-.45), end, tip(angle+.45)]]);
    } else mark([[...points, end]]);
  }, [point, tool, page, size, addComment, changeNotes, mark]);
  useEffect(() => {
    const move = (event: PointerEvent) => {
      if (drawingPointer.current !== event.pointerId || event.buttons === 0) return;
      const next = point(event);
      gesturePoints.current = tool === "pen" ? [...gesturePoints.current, next] : [gesturePoints.current[0], next];
      setGesture(gesturePoints.current);
    };
    const cancel = () => {drawingPointer.current = null; gesturePoints.current = []; setGesture([]);};
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
    return () => {window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", finish); window.removeEventListener("pointercancel", cancel); window.removeEventListener("blur", cancel);};
  }, [tool, point, finish]);
  async function decide(status: "approved" | "changes_requested" | "replied") {
    if (!review) return;
    setBusy(true); setError("");
    try {
      const form = new FormData();
      form.append("decision", JSON.stringify({status, text, annotations: notes, requestId: requestId.current}));
      const marked = notes.some(note => note.region || note.strokes.length || note.labels?.length);
      const feedback = [text, ...notes.flatMap((note,index) => note.comment?.trim() ? [`Selection ${index+1}: ${note.comment}`] : [])].filter(part => part.trim()).join("\n\n");
      if (local && !marked) {local.apply(local.file, feedback); close(); return;}
      for (const number of new Set(isImage && !frames ? marked ? [1] : [] : notes.map(note => note.page).filter(Boolean))) {
        const picture = new Image(); picture.src = local ? url : `${base}/pages/${number}`; await picture.decode();
        const canvas = document.createElement("canvas"); canvas.width = picture.naturalWidth; canvas.height = picture.naturalHeight;
        const context = canvas.getContext("2d")!; context.drawImage(picture, 0, 0); context.strokeStyle = MARKUP_INK; context.lineWidth = 3;
        for (const [index, note] of notes.entries()) {
          if (note.page !== number) continue;
          const style = note.style ?? MARKUP_DEFAULT;
          context.strokeStyle = style.color; context.lineWidth = 3 * style.width;
          if (note.region) {const [x, y, w, h] = note.region; context.strokeRect(x * canvas.width, y * canvas.height, w * canvas.width, h * canvas.height); if (note.quote !== "Drawing") {context.font = "600 20px system-ui"; context.fillStyle = style.color; context.fillText(String(index+1), x*canvas.width+4, y*canvas.height+24);}}
          for (const stroke of note.strokes) {context.beginPath(); stroke.forEach(([x,y], i) => i ? context.lineTo(x * canvas.width, y * canvas.height) : context.moveTo(x * canvas.width, y * canvas.height)); context.stroke();}
          for (const label of note.labels ?? []) {const font = Math.max(16, Math.round(canvas.width/55)); context.font = `600 ${font}px system-ui, sans-serif`; context.fillStyle = style.color; context.fillText(label.text, label.at[0]*canvas.width, label.at[1]*canvas.height);}
        }
        const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error("Could not capture annotation")), "image/png"));
        if (local) {
          const name = local.file.name, dot = name.lastIndexOf(".");
          local.apply(new File([blob], `${dot > 0 ? name.slice(0,dot) : name}-annotated.png`, {type:"image/png"}), feedback);
          close(); return;
        }
        form.append("files", blob, `review-${review.id.slice(0, 12)}-page-${number}.png`);
      }
      const value = await response<Review>(fetch(`${base}/decision`, {method: "POST", body: form}));
      setReview(value); requestId.current = crypto.randomUUID(); sessionStorage.removeItem(`oxroute.fileReview.${review.id}`); if (isImage) close();
    } catch (reason) {setError(String(reason));} finally {setBusy(false);}
  }
  return <div ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-label={isImage ? "Image preview" : "File review"} className="fixed inset-0 z-[100] flex flex-col bg-paper text-ink" onKeyDown={event => {event.stopPropagation(); const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0; if (frames && step && !(event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement)) {event.preventDefault(); setPage(current => Math.max(1, Math.min(frames, current + step)));}}} onContextMenu={event => event.stopPropagation()}>
    <header className="flex shrink-0 items-center gap-4 bg-band px-5 py-3 text-sm"><strong className="min-w-0 flex-1 truncate">{review?.name ?? (previewImage ? originalName : "Preparing file review…")}</strong>{review && <><span aria-live="polite">{review.status === "replied" ? "Reply sent" : isImage && review.status === "pending" ? "" : review.status.replaceAll("_", " ")}</span><a href={local ? url : `${base}/original`} download={review.name} aria-label="Download original" title="Download original"><Icon name="attach" /></a></>}<button type="button" aria-label="Close file review" onClick={close} className="cursor-pointer px-2">×</button></header>
    {error && <p role="alert" className="px-5 py-2 text-hold">{error}</p>}
    {!review && previewImage && <div className="min-h-0 flex-1 overflow-auto p-5">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={url} alt="Image preview" className="mx-auto block h-auto w-full max-w-[1100px]" />
    </div>}
    {review && <><div className="flex min-h-0 flex-1 flex-col md:flex-row"><main className="flex min-h-0 min-w-0 flex-1 flex-col">
      {review.pages > 0 && <div className="flex shrink-0 flex-wrap items-center gap-4 px-5 py-2 text-xs">{(!isImage || frames > 0) && <><button disabled={page === 1} onClick={() => {setPage(page - 1);}}>Previous</button>{frames > 0 && <input type="range" aria-label="Frame" min={1} max={frames} value={page} onChange={event => setPage(Number(event.target.value))} className="w-48 accent-ink" />}<span>{pageLabel(page)} of {review.pages}</span><button disabled={page === review.pages} onClick={() => {setPage(page + 1);}}>Next</button></>}<MarkupTools marker={marker} onMarker={setMarker} select tool={tool} onTool={setTool} empty={!notes.some(note => note.page === page)}
        onUndo={() => setAnnotationState(current => {
          const previous = current.history.at(-1), index = current.notes.findLastIndex(note => note.page === page);
          return {active: null, history: current.history.slice(0,-1), notes: previous ?? current.notes.flatMap((note,i) => i !== index ? [note] : note.labels?.length ? [{...note,labels:note.labels.slice(0,-1)}] : note.strokes.length ? [{...note,strokes:note.strokes.slice(0,-1)}] : [])};
        })}
        onClear={() => {changeNotes(current => current.filter(note => note.page !== page)); setActive(null);}} />
        <span className="text-faint">{tool === "select" ? "Select an area to comment" : tool === "text" ? "Click to add text" : "Draw directly on the page"}</span></div>}
      <div className="min-h-0 flex-1 overflow-auto p-5" onClick={() => setMenu(null)}>
        {review.text !== null ? <pre className="whitespace-pre-wrap break-words font-mono text-sm" onContextMenu={event => {const selected = window.getSelection()?.toString(); if (selected) {event.preventDefault(); setMenu({x: event.clientX, y: event.clientY, quote: selected});}}}>{review.text}</pre> : <div className="relative mx-auto w-full max-w-[1100px] bg-white">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img key={page} src={local ? url : `${base}/pages/${page}`} alt={`${frames ? "GIF frame" : "Document page"} ${page}`} onLoad={event => setSize({width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight})} className="block h-auto w-full" onError={() => setError("Could not render this page. Reopen the review to retry.")} />
          <svg ref={surface} aria-label="Document annotations" className="absolute inset-0 h-full w-full touch-none" viewBox="0 0 1 1" preserveAspectRatio="none" style={{cursor: tool === "text" ? "text" : draw ? "crosshair" : "default"}}
            onPointerDown={event => {if (event.button !== 0) return; gestureStyle.current = marker; if (tool === "text") {event.preventDefault(); commitText(); setTyping({at: point(event), value: "", style: marker}); return;} event.preventDefault(); drawingPointer.current = event.pointerId; gesturePoints.current = [point(event)]; setGesture(gesturePoints.current); setMenu(null);}}
            >

            {pageNotes.map((note, i) => <g key={i}>{note.region && <rect x={note.region[0]} y={note.region[1]} width={note.region[2]} height={note.region[3]} fill="transparent" stroke={(note.style ?? MARKUP_DEFAULT).color} strokeWidth={.002 * (note.style ?? MARKUP_DEFAULT).width} />}{note.strokes.map((stroke, j) => <polyline key={j} points={stroke.map(p => p.join(",")).join(" ")} fill="none" stroke={(note.style ?? MARKUP_DEFAULT).color} strokeWidth={.002 * (note.style ?? MARKUP_DEFAULT).width} />)}{[...(note.labels ?? []), ...(note.region && note.quote !== "Drawing" ? [{at: [note.region[0]+.004, Math.min(1,note.region[1]+.03)] as Point, text: String(notes.indexOf(note)+1)}] : [])].map((label,j) => <text key={`text-${j}`} transform={`translate(${label.at[0]} ${label.at[1]}) scale(${1/size.width} ${1/size.height})`} fill={(note.style ?? MARKUP_DEFAULT).color} fontSize={Math.max(16, Math.round(size.width/55))} fontWeight="600">{label.text}</text>)}</g>)}

            {gesture.length > 1 && (tool === "pen" || tool === "arrow" ? <polyline points={gesture.map(p => p.join(",")).join(" ")} fill="none" stroke={gestureStyle.current.color} strokeWidth={.002 * gestureStyle.current.width} /> : <rect x={Math.min(gesture[0][0], gesture.at(-1)![0])} y={Math.min(gesture[0][1], gesture.at(-1)![1])} width={Math.abs(gesture[0][0]-gesture.at(-1)![0])} height={Math.abs(gesture[0][1]-gesture.at(-1)![1])} fill={tool === "select" ? "#4b80b522" : "transparent"} stroke={tool === "select" ? "#4b80b5" : gestureStyle.current.color} strokeWidth={tool === "select" ? .002 : .002 * gestureStyle.current.width} />)}
          </svg>
          {typing && <MarkupInput value={typing.value} onChange={value => setTyping({...typing, value})} onCommit={commitText} onCancel={() => setTyping(null)} style={{left: `${typing.at[0]*100}%`, top: `${typing.at[1]*100}%`, color: typing.style.color, borderColor: typing.style.color}} />}
        </div>}
      </div>
    </main><aside className="flex min-h-0 w-full shrink-0 flex-col gap-3 bg-band p-5 md:w-80"><button type="button" aria-label="General feedback" className="text-left text-sm" onClick={() => setActive(null)}>{active === null ? isImage ? "Reply" : "Review feedback" : "Comment on selection"}</button>
      <div className="min-h-0 max-h-52 overflow-auto text-xs">{notes.map((note, i) => !isMark(note) && <div key={i} className="mb-3 flex gap-2"><button className={`min-w-0 flex-1 text-left ${active === i ? "text-ink" : "text-mid"}`} onClick={() => {setActive(i); if (note.page) setPage(note.page); field.current?.focus();}}>{note.page ? `${pageLabel(note.page)}: ` : ""}{note.region ? `Selection ${i+1}` : note.quote}{note.comment && <span className="mt-1 block">{note.comment}</span>}</button><button aria-label={`Remove annotation ${i+1}`} onClick={() => {changeNotes(current => current.filter((_, n) => n !== i)); setActive(null);}}>×</button></div>)}</div>
      <textarea ref={field} aria-label={active === null ? "File review feedback" : "Selection comment"} placeholder={active !== null ? "Comment on this selection…" : isImage ? "Add a reply…" : "What should change?"} value={active === null ? text : notes[active]?.comment ?? ""} onChange={event => {const value=event.target.value; if (active === null) setText(value); else setNotes(current => current.map((note,i) => i === active ? {...note,comment:value} : note));}} onPointerUp={() => {if (field.current && field.current.offsetHeight !== fittedHeight.current) manualHeight.current = field.current.offsetHeight;}} className="w-full shrink-0 resize-y overflow-auto bg-paper p-3 text-sm outline-none" /><div className="flex justify-end gap-2">
      <button type="button" aria-label={local ? "Apply image annotations" : isImage ? "Send image reply" : "Request revision"} title={busy ? "Saving" : local ? "Apply annotations" : isImage ? "Send reply" : "Request revision"} aria-busy={busy} disabled={busy || (!isImage && !text.trim() && !notes.some(note => note.comment?.trim()))} onClick={() => void decide(isImage ? "replied" : "changes_requested")} className="flex h-9 w-9 cursor-pointer items-center justify-center bg-paper disabled:opacity-40"><span className={busy ? "animate-spin" : ""}><Icon name={busy ? "refresh" : local ? "tick" : isImage ? "send" : "pen"} /></span></button>
      {!isImage && <button type="button" aria-label="Approve this version" title="Approve" aria-busy={busy} disabled={busy} onClick={() => void decide("approved")} className="flex h-9 w-9 cursor-pointer items-center justify-center bg-ink text-paper disabled:opacity-40"><Icon name="tick" /></button>}
    </div>{!local && <p className="break-all text-[10px] text-faint" title={review.sha256}>Revision {review.sha256.slice(0, 12)}</p>}</aside></div></>}
    {menu && <button type="button" role="menuitem" className="fixed z-[110] cursor-pointer bg-ink px-4 py-2 text-sm text-paper" style={{left: Math.min(menu.x, window.innerWidth-210), top: Math.min(menu.y, window.innerHeight-50)}} onClick={quote}>Quote selected text</button>}
  </div>;
}
