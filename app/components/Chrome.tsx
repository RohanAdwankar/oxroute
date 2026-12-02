"use client";

import type { Mode, Snapshot } from "../lib/types";
import { Icon, type IconName } from "./Icon";
import { Search } from "./Search";
import { SplitAction } from "./SplitAction";
import { useContext,useEffect, useState, type ReactNode } from "react";
import {DetailContext} from "../lib/presentation";

/** Global input routing and next-action continuation are independent. */
export function Chrome({
  snapshot,
  notice,
  onMode,
  onNextActionMode,
  onNextActionSuggestions,
  inboxOpen,
  onInbox,
  tasksOpen,
  onTasks,
  onSettings,
  activeBoard,
  onBoard,
  onNewAgent,
  onSearchVisibility,
  onSearchOpen,
  onSearchContinue,
  panes,
  scaleKey,
  tabs,
}: {
  snapshot: Snapshot;
  notice: string | null;
  onMode: (mode: Mode) => void;
  onNextActionMode: (mode: Mode) => void;
  onNextActionSuggestions: (enabled: boolean) => void;
  inboxOpen: boolean;
  onInbox: () => void;
  tasksOpen: boolean;
  onTasks: () => void;
  onSettings: () => void;
  activeBoard: string | null;
  onBoard: (id: string | null) => void;
  onNewAgent: () => void;
  onSearchVisibility: (open: boolean) => void;
  onSearchOpen: (agent: string, entry: number) => void;
  onSearchContinue: (agent: string) => void;
  scaleKey: string;
  panes?: ReactNode;
  tabs?: ReactNode;
}) {
  const minimal=useContext(DetailContext).navigation==="focus";
  const [scale, setScale] = useState(1);
  useEffect(() => {
    const update = () => {
      const panels = Array.from(document.querySelectorAll<HTMLElement>("[data-agent-panel], [data-terminal-pane]"))
        .filter(panel => panel.getBoundingClientRect().width > 0);
      setScale(Math.min(1, ...panels.map(panel => Number(getComputedStyle(panel).zoom) || 1)));
    };
    const resize = new ResizeObserver(update);
    for (const pane of document.querySelectorAll("[data-agent-pane]")) resize.observe(pane);
    const settings = new MutationObserver(update);
    settings.observe(document.documentElement, { attributes: true, attributeFilter: ["data-scale-panes", "style"] });
    update();
    return () => { resize.disconnect(); settings.disconnect(); };
  }, [scaleKey]);
  return (
    <header data-app-header style={{ zoom: scale }} className="flex min-h-[var(--bar)] shrink-0 flex-wrap items-center border-b border-rule bg-card">
      {!minimal&&<><div className="flex items-stretch" role="group" aria-label="Input routing">
        <ModeButton
          label="Ask me before routing inputs"
          icon="ask"
          active={snapshot.mode === "ask"}
          onClick={() => onMode("ask")}
        />
        <ModeButton
          label="Route inputs automatically"
          icon="auto"
          active={snapshot.mode === "auto"}
          onClick={() => onMode("auto")}
        />
      </div>

      <SplitAction label="Continue next actions automatically" icon="play" from="left"
        pressed={snapshot.nextActionMode === "auto"}
        onClick={() => onNextActionMode(snapshot.nextActionMode === "auto" ? "ask" : "auto")}
        menu={[{ label: "Suggest next actions", icon: snapshot.nextActionSuggestions ? "tick" : "stop",
          checked: snapshot.nextActionSuggestions, onClick: () => onNextActionSuggestions(!snapshot.nextActionSuggestions) }]} />

      <Cell
        onClick={onInbox}
        pressed={inboxOpen}
        label="Show or hide the inbox"
        icon="inbox"
      />
      <Cell onClick={onTasks} pressed={tasksOpen} label="Show or hide tasks" icon="tasks" /></>}
      <Cell onClick={onSettings} label="Settings" icon="settings" />
      {!minimal&&panes}

      {!minimal&&<><nav className="flex items-stretch" aria-label="boards">
        <Cell
          onClick={() => onBoard(null)}
          pressed={activeBoard === null}
          label="Show the fleet"
          icon="home"
        />
        <Cell onClick={() => onBoard(activeBoard ?? snapshot.boards[0]?.id ?? "boards")} pressed={activeBoard !== null} label="Show boards" icon="board" />
        <Cell onClick={onNewAgent} label="New agent" icon="plus" />
      </nav>

      <Search cards={[...snapshot.agents, ...snapshot.archived]} onVisibility={onSearchVisibility} onOpen={onSearchOpen} onContinue={onSearchContinue} /></>}

      <div className="flex min-w-0 flex-1 basis-48 items-stretch">{tabs}</div>

      {notice && (
        <span className="min-w-0 flex-1 basis-[180px] truncate text-[12.5px] text-merge" role="status">
          {notice}
        </span>
      )}
    </header>
  );
}

/**
 * One square in the top bar.
 *
 * The bar is a strip of cells sharing their edges rather than a row of
 * chips on a background: fewer outlines, less air, and nothing to align.
 * Every one says what it does on hover, because an icon alone does not.
 */
function Cell({
  onClick,
  pressed,
  label,
  icon,
}: {
  onClick: () => void;
  pressed?: boolean;
  label: string;
  icon: IconName;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={pressed}
      aria-label={label}
      title={label}
      className={[
        "flex h-[var(--cell)] w-[var(--cell)] cursor-pointer items-center justify-center border-r border-rule transition-colors",
        pressed ? "bg-wash text-ink" : "text-faint hover:text-ink",
      ].join(" ")}
    >
      <Icon name={icon} size={14} />
    </button>
  );
}

function ModeButton({
  label,
  icon,
  active,
  onClick,
}: {
  label: string;
  icon: IconName;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      aria-label={label}
      title={label}
      className={[
        "flex h-[var(--cell)] w-[var(--cell)] cursor-pointer items-center justify-center border-r border-rule transition-colors",
        active ? "bg-wash text-ink" : "text-faint hover:text-ink",
      ].join(" ")}
    >
      <Icon name={icon} />
    </button>
  );
}
