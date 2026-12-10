// Mirrors of the daemon's wire types. The Rust side renames to camelCase on
// serialization, so these are the shapes as they arrive, not as they are
// declared. `crates/oxroute-core/src/model.rs` is the source of truth; a test
// there pins the field names these depend on.

export type Backend = "codex" | "claude-code";
export type Delivery = "start" | "restart";
export type AgentStatus = "working" | "stalled" | "complete";
export type InboxState = "waiting" | "done";
export type EntryKind =
  | "coordination"
  | "received"
  | "said"
  | "commentary"
  | "worked"
  | "asked"
  | "you"
  | "audit"
  | "forked"
  | "forkedFrom"
  | "merged"
  | "mergedInto"
  | "notice"
  | "review";
export type Mode = "ask" | "auto";

export interface Attachment {
  id: string;
  name: string;
  mimetype: string;
  url: string;
}

export interface Signal {
  id: string;
  source: string;
  conversation: string;
  threadKey: string;
  externalId: string;
  author: string;
  label: string;
  text: string;
  attachments: Attachment[];
  at: number;
  root: boolean;
}

export interface Agent {
  id: string;
  name: string;
  backend: Backend;
  model: string;
  sessionId: string;
  cwd: string;
  status: AgentStatus;
  activity: string;
  permalink: string;
  lastActivity: number;
  updatedAt: number;
  stallReason: string | null;
  stallAlerted: boolean;
  pinned: boolean;
}

/** `done` is the agent's claim; `complete` is a person agreeing with it. */
export type TaskStatus = "incomplete" | "done" | "complete" | "waiting_for_human" | "blocked";

export interface TaskItem {
  id: string;
  text: string;
  status: TaskStatus;
  parentTaskId: string;
  blockedByTaskId: string;
  agentId: string;
  createdAt: number;
  updatedAt: number;
  /** Pictures that came with it, as names under the attachments route. */
  images: string[];
}

export interface InboxItem {
  pendingSubmission?:boolean;
  contextSubmission?:{agentId:string;entryId:number}|null;
  revision?: number;
  contextRevision?: number;
  destination?:{agentId:string;blocked:boolean};
  group?:{key:string;latestAt:number;historyCount:number;draft:string|null;draftContextRevision?:number|null;members:{id:string;revision:number;at:number;preview:string;state:string;attention:string;sourceUrl?:string}[]};
  review?: {revision:number;contextRevision?:number;draftRevision?:number|null;draftContextRevision?:number|null;state:string;reason:string;draft:string|null;resolvedBy:number|null;resolvedActionId?:string|null};
  display?: {label: string; text: string; preview?: string};
  sourceUrl?: string;
  signal: Signal;
  state: InboxState;
  outcome: string;
  agentIds: string[];
  /** The agent this thread is already wired to. Pre-ticked when routing. */
  suggested: string | null;
  recommendation?: {attention?:string;recommendationId: number; action: "existing" | "spawn" | "discard"; agentIds: string[]; reason: string};
}

export type InboxActionItem=Pick<InboxItem,"revision"|"contextRevision"|"destination">&{
  suggested?:InboxItem["suggested"];
  signal:Pick<Signal,"id">;
  group?:{members:{id:string;revision:number}[]};
  recommendation?:{recommendationId:number};
};

export interface Entry {
  sourceResults?: Record<string,number>;
  requestId?: string;
  id: number;
  agentId: string;
  at: number;
  kind: EntryKind;
  text: string;
  detail: string;
  output: string;
  outputDeferred?: boolean;
  origin: string;
  slackUrl?: string;
  /// "up", "down", or "" for none.
  reaction: string;
}

export interface SearchDestination {
  agentId: string;
  agentName: string;
  entryId: number;
}

export interface SearchGroup {
  at: number;
  kind: EntryKind;
  text: string;
  detail: string;
  origin: string;
  destinations: SearchDestination[];
}

export interface NativeSession {
  backend: Backend;
  sessionId: string;
  name: string;
  preview: string;
  cwd: string;
  model: string;
  updatedAt: number;
}

export interface ConversationLine {
  role: string;
  text: string;
}

export interface ModelInfo {
  alias: string;
  id: string;
  label: string;
  backend: Backend;
}

/** Why a task is where it is. */
export interface TaskNote {
  id: string;
  taskId: string;
  text: string;
  /** The agent that wrote it; empty when a person did. */
  agentId: string;
  at: number;
}

export interface Snapshot {
  presentation?:import("./presentation").DetailState;
  reviews?: Record<string, string[]>;
  mode: Mode;
  nextActionMode: Mode;
  nextActionSuggestions: boolean;
  automaticTitles: boolean;
  automaticTags: boolean;
  recommendationLearning: boolean;
  /** What a new agent gets when nobody picks. Matches a `ModelInfo.id`. */
  focusAgentId?: string | null;
  defaultModel: string;
  artifactRoot: string;
  agents: Agent[];
  archived: Agent[];
  messages: Record<string, string>;
  /** Child pane -> parent pane for forks that stay in the same chat. */
  paneLinks: Record<string, string>;
  quoteThreads?: QuoteThread[];
  inbox: InboxItem[];
  inboxClearThrough?: number;
  inboxWaiting?: number;
  inboxConnectors?: {source: string; configured: boolean; lastSync: number | null; error: string | null}[];
  tasks: TaskItem[];
  taskNotes: TaskNote[];
  taskNotesDeferred?: boolean;
  taskPriorities?: Record<string, { decisionRevision?:string; basis: string; position: number; stale: boolean; needsReview: boolean; recommendation: { taskId?: string; reviewId?: string; evidenceEntryIds: number[]; nextAction: string; reason: string; humanReason?: string; unblocks?: string; nextActor: "human" | "agent" | "other" } | null }>;
  reviewPriorities?: Record<string, NonNullable<Snapshot["taskPriorities"]>[string] & {id: string; agentId: string; title: string}>;
  /** Agent id -> its tags. */
  tags: Record<string, string[]>;
  /** Every board, in tab order. */
  boards: Board[];
  sources: string[];
  models: ModelInfo[];
  backends: BackendInfo[];
}

/** What a harness can do, so the UI never has to name backends itself. */
export interface BackendInfo {
  backend: Backend;
  fork: boolean;
  merge: boolean;
}

// -- tags and boards -------------------------------------------------------

/**
 * A saved arrangement of sessions by their tags. `columns` and `rows` are
 * tag keys; with both set the board is a grid. See `crates/oxroute-core/src/tags.rs`.
 */
export interface Board {
  id: string;
  name: string;
  columns: string;
  columnOrder: string[];
  rows: string;
  rowOrder: string[];
  /** Keys offered as filters. */
  filters: string[];
  /** Tags a card must have: any within a key, all across keys. */
  selected: string[];
  /** A key to sort cards by; empty for most recent first. */
  sort: string;
  createdAt: number;
  updatedAt: number;
}

export interface BoardRow {
  /** Null is the row of sessions without the row key. */
  value: string | null;
  /** Agent ids per cell, lined up with `Arranged.columns`. */
  cells: string[][];
}

export interface Workstream {
  outcome: string;
  owner: string;
  blocker: string;
  nextAction: string;
  target: string;
  estimateDays: number | null;
  stageStartedAt: number | null;
  followUpAt: number | null;
  sources: string[];
}

export interface Arranged {
  workstreams?: Record<string, Workstream>;
  board: Board;
  /** Column values; null is the column of sessions without the key. */
  columns: (string | null)[];
  rows: BoardRow[];
  sessions: Record<string, Agent>;
  /** Every key in use, with its values. */
  values: Record<string, string[]>;
  /** Bare tags in use. */
  plain: string[];
  shown: number;
  total: number;
}

export interface CodeRef {
  file: string;
  lines: string | null;
  symbol: string | null;
}

export interface DiagramNode {
  id: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  code: CodeRef | null;
  change: "added" | "renamed" | null;
}

export interface DiagramEdge {
  from: string;
  to: string;
  label: string | null;
  added: boolean;
}

/** An agent's architecture diagram, as the composer draws it. */
export type DiagramPayload =
  | { exists: false; file: string; modified: number }
  | {
      exists: true;
      file: string;
      modified: number;
      svg: string;
      width: number;
      height: number;
      nodes: DiagramNode[];
      edges: DiagramEdge[];
      /** Boxes a pending edit takes away. */
      removed: string[];
    };

/** A pending change to a diagram, held here until it is applied. */
export type DiagramEdit =
  | { op: "addNode"; id: string; label: string }
  | { op: "addEdge"; from: string; to: string; label?: string }
  | { op: "rename"; id: string; label: string }
  | { op: "removeNode"; id: string }
  | { op: "removeEdge"; from: string; to: string };

export interface AgentView {
  archived?: boolean;
  forkMerge?: { childId: string; parentId: string; state: "queued" | "done" | "failed"; error: string | null } | null;
  autorun?: boolean | null;
  nextActions?: { recommendationId?: number; entryId: number; actions: { label: string; message: string }[] } | null;
  hasEarlier?: boolean;
  agent: Agent;
  timeline: Entry[];
  delivery: Delivery;
}

export interface FocusData {
  suggestions: {agent: Agent; nextActions: NonNullable<AgentView["nextActions"]>}[];
  feedback: Record<string, {decisions: number; matched: number}>;
}

export interface QuoteAnchor {
  entryId: number;
  start: number;
  end: number;
  text: string;
}
export interface QuoteThread extends QuoteAnchor {
  agentId: string;
  parentId: string;
}

export type DaemonEvent =
  | { type: "sync" }
  | { type: "signalReceived"; signal: Signal }
  | { type: "inboxChanged"; item: InboxItem }
  | { type: "agentChanged"; agent: Agent }
  | { type: "timeline"; entry: Entry }
  | { type: "reaction"; agentId: string; entryId: number; reaction: string }
  | { type: "progress"; agentId: string; text: string }
  | { type: "turnStarted"; agentId: string }
  | { type: "turnFinished"; agentId: string; status: string }
  | { type: "notice"; text: string };

/** Pending Gmail requests and the expiry (unix seconds) of each agent's active grant. */
export type GmailAccess = { access: { requests: {id: string; agentId: string; reason: string; at: number}[]; grants: Record<string, number>; standing: string[] }; focusAgentId: string | null };
