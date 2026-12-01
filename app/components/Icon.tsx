export type IconName =
  | "arrowUp"
  | "archive"
  | "ask"
  | "attach"
  | "auto"
  | "back"
  | "board"
  | "chevronDown"
  | "close"
  | "collapse"
  | "copy"
  | "diagram"
  | "diff"
  | "discard"
  | "expand"
  | "external"
  | "fork"
  | "grip"
  | "home"
  | "inbox"
  | "merge"
  | "mic"
  | "open"
  | "pen"
  | "pin"
  | "play"
  | "plus"
  | "quote"
  | "queue"
  | "refresh"
  | "restore"
  | "review"
  | "send"
  | "scope"
  | "search"
  | "settings"
  | "split"
  | "stop"
  | "tasks"
  | "terminal"
  | "text"
  | "thread"
  | "thumbDown"
  | "thumbUp"
  | "tick";

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  const paths: Record<IconName, React.ReactNode> = {
    diff: <><path d="M3 1h7l3 3v11H3zM10 1v4h3M5 8h6M8 6v4M5 12h6" /></>,
    arrowUp: <path d="M8 14V2M3 7l5-5 5 5" />,
    archive: <><path d="M3 6h10v8H3z" /><path d="M2 3h12v3H2zM6 9h4" /></>,
    ask: <><circle cx="8" cy="8" r="6" /><path d="M6.5 6a1.5 1.5 0 0 1 3 0c0 1.5-1.5 1.5-1.5 3M8 11v.5" /></>,
    mic: <><rect x="6" y="1.5" width="4" height="8" rx="2" /><path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.5" /></>,
    attach: <path d="M6 8.5 10.5 4a2.1 2.1 0 0 1 3 3L7 13.5a3.2 3.2 0 0 1-4.5-4.5L9 2.5" />,
    auto: <><path d="m8 1 1.2 3.8L13 6l-3.8 1.2L8 11 6.8 7.2 3 6l3.8-1.2Z" /><path d="m13 11 .6 1.8 1.4.7-1.4.7L13 16l-.6-1.8-1.4-.7 1.4-.7Z" /></>,
    back: <path d="m10.5 3-5 5 5 5M5.5 8H15" />,
    board: <><rect x="1.5" y="2.5" width="3.5" height="11" rx=".5" /><rect x="6.25" y="2.5" width="3.5" height="7" rx=".5" /><rect x="11" y="2.5" width="3.5" height="9" rx=".5" /></>,
    chevronDown: <path d="m3 6 5 5 5-5" />,
    close: <path d="m4 4 8 8M12 4l-8 8" />,
    collapse: <path d="m10 3-5 5 5 5" />,
    copy: <><rect x="5.5" y="5.5" width="8" height="8" rx="1" /><path d="M10.5 5.5V3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" /></>,
    diagram: <><rect x="1.5" y="2" width="5" height="3.5" rx=".5" /><rect x="9.5" y="2" width="5" height="3.5" rx=".5" /><rect x="5.5" y="10.5" width="5" height="3.5" rx=".5" /><path d="M4 5.5v2.5h8V5.5M8 8v2.5" /></>,
    discard: <><path d="M3 5h10M6 5V3h4v2M5 5l.6 9h4.8l.6-9" /></>,
    expand: <path d="m6 3 5 5-5 5" />,
    external: <><path d="M9 3h4v4M13 3 7 9" /><path d="M12 9v4H3V4h4" /></>,
    fork: <><circle cx="5" cy="3" r="1.5" /><circle cx="11" cy="13" r="1.5" /><circle cx="5" cy="13" r="1.5" /><path d="M5 4.5v7M5 7h3a3 3 0 0 1 3 3v1.5" /></>,
    grip: <><circle cx="8" cy="3" r=".75" /><circle cx="8" cy="8" r=".75" /><circle cx="8" cy="13" r=".75" /></>,
    home: <><path d="m2 7 6-5 6 5M4 6v8h8V6M6.5 14V9h3v5" /></>,
    inbox: <><path d="M2.5 9.5H6l1 2h2l1-2h3.5" /><path d="M4 3h8l2 6.5V13H2V9.5z" /></>,
    merge: <><circle cx="5" cy="3" r="1.5" /><circle cx="11" cy="3" r="1.5" /><circle cx="8" cy="13" r="1.5" /><path d="M5 4.5v2A3.5 3.5 0 0 0 8 10v1.5M11 4.5v2A3.5 3.5 0 0 1 8 10" /></>,
    open: <path d="m6 3 5 5-5 5M2 8h9" />,
    pen: <><path d="M11 2.5 13.5 5 6 12.5l-3.3.8.8-3.3Z" /><path d="m9.5 4 2.5 2.5" /></>,
    pin: <path d="M5 2h6l-1 4 2 2v1H9v5l-1 1-1-1V9H4V8l2-2Z" fill="currentColor" stroke="none" />,
    play: <path d="m5 3 8 5-8 5Z" />,
    plus: <path d="M8 2v12M2 8h12" />,
    thumbUp: <><path d="M5 14V7l3.5-5 .8.5A2 2 0 0 1 10 4.2L9.2 7H13a1.4 1.4 0 0 1 1.3 1.8l-1.2 4.2a1.6 1.6 0 0 1-1.5 1H5Z" /><path d="M5 7H2v7h3" /></>,
    thumbDown: <><path d="M11 2v7l-3.5 5-.8-.5A2 2 0 0 1 6 11.8L6.8 9H3a1.4 1.4 0 0 1-1.3-1.8l1.2-4.2A1.6 1.6 0 0 1 4.4 2H11Z" /><path d="M11 9h3V2h-3" /></>,
    quote: <path d="M3 4h4v4H5a3 3 0 0 1-3 3M10 4h4v4h-2a3 3 0 0 1-3 3" />,
    refresh: <><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" /><path d="M13 1.5v3.5H9.5" /></>,
    queue: <><path d="M5 4h9M5 8h9M5 12h9" /><circle cx="2" cy="4" r=".7" fill="currentColor" stroke="none" /><circle cx="2" cy="8" r=".7" fill="currentColor" stroke="none" /><circle cx="2" cy="12" r=".7" fill="currentColor" stroke="none" /></>,
    review: <><path d="M1.5 8s2.5-4.5 6.5-4.5 6.5 4.5 6.5 4.5-2.5 4.5-6.5 4.5S1.5 8 1.5 8Z" /><path d="m5.5 8 1.7 1.7 3.3-3.4" /></>,
    restore: <><path d="M3 6h10v8H3z" /><path d="M2 3h12v3H2zM8 12V8M6 10l2-2 2 2" /></>,
    scope: <><circle cx="8" cy="8" r="5.5" /><circle cx="8" cy="8" r="1.5" fill="currentColor" stroke="none" /></>,
    search: <><circle cx="6.5" cy="6.5" r="4.5" /><path d="m10 10 4 4" /></>,
    settings: (
      <g transform="scale(.6667)" strokeWidth="2.25">
        <circle cx="12" cy="12" r="3" />
        <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
      </g>
    ),
    send: <path d="m2 2 12 6-12 6 2-6Zm2 6h6" />,
    split: <><rect x="1.5" y="3" width="5.5" height="10" /><rect x="9" y="3" width="5.5" height="10" /></>,
    stop: <rect x="3" y="3" width="10" height="10" rx="1" />,
    tasks: <><path d="M5 4h9M5 8h9M5 12h9" /><circle cx="2" cy="4" r="1" fill="currentColor" stroke="none" /><circle cx="2" cy="8" r="1" fill="currentColor" stroke="none" /><circle cx="2" cy="12" r="1" fill="currentColor" stroke="none" /></>,
    terminal: <><path d="m3 4 4 4-4 4M9 12h4" /></>,
    text: <path d="M3 4h10M3 8h10M3 12h6" />,
    tick: <path d="M3 8.5 6.2 11.5 13 4.5" />,
    thread: <><path d="M2 3h9v7H6l-3 3v-3H2z" /><path d="M8 6h6v6h-2v2l-2-2H8" /></>,
  };

  return (
    <svg
      aria-hidden
      width={size}
      height={size}
      style={{width:`calc(${size}px * var(--ui-scale, 1))`,height:`calc(${size}px * var(--ui-scale, 1))`}}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {paths[name]}
    </svg>
  );
}
