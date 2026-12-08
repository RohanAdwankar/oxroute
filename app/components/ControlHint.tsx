"use client";

import { cloneElement, useCallback, useId, useRef, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { useMenuViewport } from "../lib/use-menu-viewport";

export function ControlHint({ text, children, disabled = false }: { text: string; disabled?: boolean; children: ReactElement<{ "aria-describedby"?: string }> }) {
  const id = useId();
  const root = useRef<HTMLSpanElement>(null);
  const hint = useRef<HTMLSpanElement>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const control = useCallback(() => root.current, []);
  useMenuViewport(hint, !disabled && anchor, control);
  const show = () => setAnchor(root.current!.getBoundingClientRect());
  return <span ref={root} className="inline-flex shrink-0" onMouseEnter={show}
    onMouseLeave={() => { if (!root.current?.contains(document.activeElement)) setAnchor(null); }}
    onFocus={show} onBlur={() => { if (!root.current?.matches(":hover")) setAnchor(null); }}
    onKeyDown={event => { if (event.key === "Escape") setAnchor(null); }}>
    {cloneElement(children, { "aria-describedby": [children.props["aria-describedby"], id].filter(Boolean).join(" ") })}
    {!disabled && anchor && createPortal(<span ref={hint} id={id} role="tooltip" className="pointer-events-none fixed z-[110] max-w-[min(18rem,80vw)] bg-card px-2 py-1 text-[11px] text-ink shadow-md" style={{left: anchor.left, top: anchor.bottom}}>{text}</span>, document.body)}
  </span>;
}
