//! Durable state. SQLite, because it survives a restart and a VM reboot and
//! needs no server next to it.
//!
//! Calls stay synchronous for the hub and TUI. A multithreaded Tokio runtime
//! hands off its HTTP worker before waiting on SQLite or its mutex. Persistent
//! stores use a separate read-only WAL connection for review metadata reads.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, atomic::{AtomicBool, Ordering}};

use anyhow::{Context, Result};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Row};

use crate::model::{
    Agent, AgentStatus, Attachment, Backend, Binding, Entry, EntryKind, InboxItem, InboxState,
    SearchDestination, SearchGroup, Signal, Target, TaskItem, TaskNote, TaskStatus, QuoteThread,
};
use crate::tags::Board;

mod focus;
mod fork_merges;
pub use fork_merges::ForkMerge;
mod native_work;
mod profiler;
pub use profiler::{DevelopmentTrace,TraceContributor,TraceMilestone,TraceWait};
mod dm_inbox;
mod inbox_display;
mod inbox_arrivals;
mod inbox_clear;
mod presentation;
mod conditions;
pub(crate) use conditions::ConditionObservation;
mod inbox_context;
pub use inbox_context::InboxContextSubmission;
mod inbox_review;
mod inbox_threads;
mod slack_invocations;
pub use inbox_threads::{InboxDestination,InboxGroup,InboxMember,InboxHistory,InboxHistoryMessage};
pub use inbox_review::{InboxReview,InboxAction,InboxRoute,InboxScope};
pub(crate) use inbox_display::SlackName;
mod intake;
pub use intake::{IntakePolicy,IntakeMode,IntakeArrival};
mod focus_updates;
mod task_priorities;
pub use task_priorities::{TaskPriority, TaskPriorityOrder, TaskPriorityState, ReviewPriorityState, DecisionReference};
pub use focus_updates::{FocusUpdate,PublicationOrigin};
pub use focus::{FocusEventBatch, FocusTurnEvent, FocusInboxItem, FocusInboxUpdate, FocusInboxSnapshot};

#[derive(Debug, Clone)]
pub struct FocusMessage {pub id:String,pub sender:String,pub target:String,pub text:String,pub urgent:bool}

const SCHEMA: &str = concat!(include_str!("store/development-profile.sql"),r#"
CREATE TABLE IF NOT EXISTS native_work_operations (
 id TEXT PRIMARY KEY, actor TEXT NOT NULL, runtime_key TEXT NOT NULL, payload TEXT NOT NULL, receipt TEXT NOT NULL,
 UNIQUE(actor,runtime_key)
);
CREATE TABLE IF NOT EXISTS native_work_task_bases (
 operation_id TEXT PRIMARY KEY REFERENCES native_work_operations(id), snapshot TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_priorities (
 task_id TEXT PRIMARY KEY, basis TEXT NOT NULL, details TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS focus_updates (
 request_id TEXT PRIMARY KEY, focus_id TEXT NOT NULL, source_agent TEXT NOT NULL, outcome_id TEXT NOT NULL,
 source_request INTEGER NOT NULL, focus_cycle INTEGER NOT NULL, kind TEXT NOT NULL, qualification TEXT NOT NULL,
 entry_id INTEGER NOT NULL UNIQUE, payload TEXT NOT NULL, receipt TEXT NOT NULL, revision TEXT NOT NULL, superseded_by TEXT
);
CREATE INDEX IF NOT EXISTS focus_updates_entries ON focus_updates(focus_id,entry_id);
CREATE INDEX IF NOT EXISTS focus_updates_outcomes ON focus_updates(focus_id,source_agent,outcome_id,revision,kind,qualification);
CREATE TABLE IF NOT EXISTS focus_update_receipts (request_id TEXT PRIMARY KEY, focus_id TEXT NOT NULL, payload TEXT NOT NULL, receipt TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS slack_inbox_messages (
 conversation TEXT NOT NULL, channel TEXT NOT NULL, owner TEXT NOT NULL, ts TEXT NOT NULL, at REAL NOT NULL, revision TEXT NOT NULL,
 activity REAL NOT NULL, thread TEXT NOT NULL, sender TEXT NOT NULL, human INTEGER NOT NULL, text TEXT NOT NULL,
 PRIMARY KEY(conversation,ts)
);
CREATE INDEX IF NOT EXISTS slack_inbox_replies ON slack_inbox_messages(conversation,sender,at);
CREATE TABLE IF NOT EXISTS focus_inbox (
 source TEXT NOT NULL, item_id TEXT NOT NULL, data TEXT NOT NULL, updated_at REAL NOT NULL,
 PRIMARY KEY(source,item_id)
);
CREATE TABLE IF NOT EXISTS focus_turn_events (
 id TEXT PRIMARY KEY, focus_id TEXT NOT NULL, agent_id TEXT NOT NULL,
 outcome TEXT NOT NULL, at REAL NOT NULL, receipt TEXT, payload TEXT
);
CREATE INDEX IF NOT EXISTS focus_turn_events_queue ON focus_turn_events(focus_id,receipt,at);
CREATE TABLE IF NOT EXISTS focus_messages (
 id TEXT PRIMARY KEY, sender TEXT NOT NULL, target TEXT NOT NULL, text TEXT NOT NULL, accepted INTEGER NOT NULL DEFAULT 0, urgent INTEGER NOT NULL DEFAULT 0, title TEXT
);

CREATE TABLE IF NOT EXISTS agents (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    backend       TEXT NOT NULL,
    model         TEXT NOT NULL,
    session_id    TEXT NOT NULL DEFAULT '',
    cwd           TEXT NOT NULL DEFAULT '',
    status        TEXT NOT NULL DEFAULT 'complete',
    activity      TEXT NOT NULL DEFAULT '',
    permalink     TEXT NOT NULL DEFAULT '',
    last_activity REAL NOT NULL DEFAULT 0,
    updated_at    REAL NOT NULL DEFAULT 0,
    stall_reason  TEXT,
    stall_alerted INTEGER NOT NULL DEFAULT 0,
    archived      INTEGER NOT NULL DEFAULT 0,
    pinned        INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS bindings (
    source       TEXT NOT NULL,
    conversation TEXT NOT NULL,
    thread_key   TEXT NOT NULL,
    agent_id     TEXT NOT NULL,
    PRIMARY KEY (source, conversation, thread_key)
);
CREATE INDEX IF NOT EXISTS bindings_agent ON bindings (agent_id);

CREATE TABLE IF NOT EXISTS pane_links (
    child_id TEXT PRIMARY KEY,
    parent_id TEXT NOT NULL
);

-- A task keeps its identity and approval state when delegated to a fork.
CREATE TABLE IF NOT EXISTS task_forks (
    task_id TEXT PRIMARY KEY,
    child_id TEXT NOT NULL UNIQUE,
    parent_id TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quote_threads (
    child_id TEXT PRIMARY KEY,
    thread TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS signals (
    id           TEXT PRIMARY KEY,
    source       TEXT NOT NULL,
    conversation TEXT NOT NULL,
    thread_key   TEXT NOT NULL,
    external_id  TEXT NOT NULL,
    author       TEXT NOT NULL DEFAULT '',
    label        TEXT NOT NULL DEFAULT '',
    text         TEXT NOT NULL DEFAULT '',
    attachments  TEXT NOT NULL DEFAULT '[]',
    at           REAL NOT NULL,
    root         INTEGER NOT NULL DEFAULT 0,
    state        TEXT NOT NULL DEFAULT 'waiting',
    outcome      TEXT NOT NULL DEFAULT '',
    agent_ids    TEXT NOT NULL DEFAULT '[]',
    revision     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS signals_at ON signals (at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS signals_external
    ON signals (source, conversation, external_id);
CREATE TABLE IF NOT EXISTS suppressed_intake_events (id TEXT PRIMARY KEY, reason TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS inbox_dismissals (
    request_id TEXT PRIMARY KEY,
    through_sequence INTEGER NOT NULL,
    entry_id INTEGER NOT NULL,
    count INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS inbox_context_submissions (
    signal_id TEXT NOT NULL REFERENCES signals(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    agent_id TEXT NOT NULL,
    entry_id INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
    PRIMARY KEY(signal_id,revision)
);
CREATE TABLE IF NOT EXISTS inbox_arrivals (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    signal_id TEXT NOT NULL UNIQUE,
    message_id TEXT NOT NULL,
    dismissed_by INTEGER
);
CREATE TABLE IF NOT EXISTS inbox_messages (
    source TEXT NOT NULL, conversation TEXT NOT NULL, external_id TEXT NOT NULL,
    thread_key TEXT NOT NULL, author TEXT NOT NULL, text TEXT NOT NULL, at REAL NOT NULL,
    PRIMARY KEY(source, conversation, external_id)
);
CREATE INDEX IF NOT EXISTS inbox_thread_messages ON inbox_messages(source,conversation,thread_key,at DESC,external_id DESC);
CREATE TABLE IF NOT EXISTS slack_threads (
    conversation TEXT NOT NULL, thread TEXT NOT NULL, checkpoint TEXT NOT NULL,
    oldest TEXT NOT NULL DEFAULT '', latest TEXT NOT NULL DEFAULT '', cursor TEXT NOT NULL DEFAULT '',
    checked REAL NOT NULL DEFAULT 0, available INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY(conversation,thread)
);

CREATE TABLE IF NOT EXISTS entries (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL,
    at       REAL NOT NULL,
    kind     TEXT NOT NULL,
    text     TEXT NOT NULL DEFAULT '',
    detail   TEXT NOT NULL DEFAULT '',
    output   TEXT NOT NULL DEFAULT '',
    item_id  TEXT NOT NULL DEFAULT '',
    origin   TEXT NOT NULL DEFAULT '',
    reaction TEXT NOT NULL DEFAULT '',
    reaction_sent INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS entries_agent ON entries (agent_id, id);

CREATE TABLE IF NOT EXISTS active_turns (
    agent_id     TEXT PRIMARY KEY,
    session_id   TEXT NOT NULL,
    turn_id      TEXT NOT NULL DEFAULT '',
    artifact_dir TEXT NOT NULL,
    target       TEXT NOT NULL DEFAULT 'null',
    started_at   REAL NOT NULL DEFAULT 0
);

-- Answers produced by a side question, waiting to be folded into the main
-- session before its next turn.
CREATE TABLE IF NOT EXISTS pending_context (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL,
    ordinal  TEXT NOT NULL,
    question TEXT NOT NULL,
    answer   TEXT NOT NULL,
    UNIQUE (agent_id, ordinal)
);

CREATE TABLE IF NOT EXISTS tasks (
    id                 TEXT PRIMARY KEY,
    text               TEXT NOT NULL,
    status             TEXT NOT NULL DEFAULT 'incomplete',
    blocked_by_task_id TEXT NOT NULL DEFAULT '',
    agent_id           TEXT NOT NULL DEFAULT '',
    position           REAL NOT NULL DEFAULT 0,
    images             TEXT NOT NULL DEFAULT '[]',
    created_at         REAL NOT NULL,
    updated_at         REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS task_notes (
    id       TEXT PRIMARY KEY,
    task_id  TEXT NOT NULL,
    text     TEXT NOT NULL,
    agent_id TEXT NOT NULL DEFAULT '',
    at       REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS task_notes_by_task ON task_notes (task_id, at);
CREATE TABLE IF NOT EXISTS kv (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS task_completion_reopened AFTER UPDATE OF status ON tasks
WHEN NEW.status='incomplete' AND OLD.status!='incomplete'
BEGIN
 INSERT INTO kv(key,value) VALUES('task-reopened-entry:' || NEW.id,(SELECT CAST(COALESCE(MAX(id),0) AS TEXT) FROM entries))
 ON CONFLICT(key) DO UPDATE SET value=excluded.value;
END;


CREATE TABLE IF NOT EXISTS tags (
    agent_id TEXT NOT NULL,
    tag      TEXT NOT NULL,
    PRIMARY KEY (agent_id, tag)
);
CREATE INDEX IF NOT EXISTS tags_tag ON tags (tag);

CREATE TABLE IF NOT EXISTS recommendations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    domain TEXT NOT NULL,
    owner TEXT NOT NULL,
    context TEXT NOT NULL,
    offered TEXT NOT NULL,
    prompt_revision INTEGER NOT NULL,
    shown INTEGER NOT NULL DEFAULT 0,
    actual TEXT,
    trained_revision INTEGER
);
CREATE INDEX IF NOT EXISTS recommendation_feedback ON recommendations (domain, trained_revision, shown);
CREATE TABLE IF NOT EXISTS recommendation_prompts (
    domain TEXT NOT NULL,
    revision INTEGER NOT NULL,
    guidance TEXT NOT NULL,
    created_at REAL NOT NULL,
    PRIMARY KEY (domain, revision)
);

CREATE TABLE IF NOT EXISTS boards (
    id         TEXT PRIMARY KEY,
    spec       TEXT NOT NULL,
    created_at REAL NOT NULL
);
"#);

pub struct Store {
    conn: Mutex<Connection>,
    reader: Option<Mutex<Connection>>,
    path: PathBuf,
}

/// Cancels one search without interrupting later users of the connection.
#[derive(Clone, Default)]
pub struct SearchCancellation(Arc<AtomicBool>);

impl SearchCancellation {
    fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::Acquire)
    }

    pub fn cancel(&self) {
        self.0.store(true, Ordering::Release);
    }

    fn register<'a>(&self, connection: &'a Connection) -> Result<SearchRegistration<'a>> {
        anyhow::ensure!(!self.is_cancelled(), "search cancelled");
        let cancellation = self.clone();
        connection.progress_handler(1000, Some(move || cancellation.is_cancelled()));
        Ok(SearchRegistration(connection))
    }
}

struct SearchRegistration<'a>(&'a Connection);
impl Drop for SearchRegistration<'_> {
    fn drop(&mut self) {
        self.0.progress_handler(0, None::<fn() -> bool>);
    }
}

fn record_audit(conn: &Connection, actor: &str, text: &str, detail: &str, request: &str) -> Result<i64> {
    conn.execute("INSERT INTO entries(agent_id,at,kind,text,detail,item_id) VALUES(?1,?2,?3,?4,?5,?6)",params![actor,crate::model::now(),EntryKind::Audit.as_str(),text,detail,request])?;
    Ok(conn.last_insert_rowid())
}

fn migrate(conn: &Connection) -> Result<()> {
    conn.execute("INSERT OR IGNORE INTO inbox_arrivals(signal_id,message_id) SELECT id,external_id FROM signals WHERE source!='slack-inbox'",[])?;
    // Repair admitted legacy refresh times from the durable provider message, without a new arrival.
    conn.execute("UPDATE signals AS s SET at=m.at FROM inbox_messages m,inbox_arrivals a WHERE a.signal_id=s.id AND s.source='slack-inbox' AND m.source=s.source AND m.conversation=s.conversation AND m.external_id=s.external_id AND s.at!=m.at",[])?;
    conn.execute("UPDATE signals SET thread_key=COALESCE((SELECT CASE WHEN m.thread='' THEN m.ts ELSE m.thread END FROM slack_inbox_messages m WHERE m.conversation=signals.conversation AND m.ts=signals.external_id),CASE WHEN thread_key='conversation' THEN external_id ELSE thread_key END) WHERE source='slack-inbox' AND external_id!='conversation' AND (thread_key='conversation' OR EXISTS(SELECT 1 FROM slack_inbox_messages m WHERE m.conversation=signals.conversation AND m.ts=signals.external_id AND signals.thread_key!=CASE WHEN m.thread='' THEN m.ts ELSE m.thread END))",[])?;
    conn.execute("UPDATE inbox_messages SET thread_key=COALESCE((SELECT CASE WHEN m.thread='' THEN m.ts ELSE m.thread END FROM slack_inbox_messages m WHERE m.conversation=inbox_messages.conversation AND m.ts=inbox_messages.external_id),CASE WHEN thread_key='conversation' THEN external_id ELSE thread_key END) WHERE source='slack-inbox' AND thread_key='conversation'",[])?;
    conn.execute("INSERT OR IGNORE INTO bindings(source,conversation,thread_key,agent_id) SELECT source,conversation,thread_key,MIN(json_extract(agent_ids,'$[0]')) FROM signals WHERE source='slack-inbox' AND state='done' AND external_id!='conversation' AND json_array_length(agent_ids)>0 GROUP BY source,conversation,thread_key HAVING COUNT(DISTINCT json_extract(agent_ids,'$[0]'))=1",[])?;
    conn.execute("CREATE INDEX IF NOT EXISTS inbox_messages_thread ON inbox_messages(source,conversation,thread_key,at DESC)",[])?;
    conn.execute("CREATE INDEX IF NOT EXISTS signals_source_thread ON signals(source,conversation,thread_key,at DESC)",[])?;
    Store::reconcile_intake_exclusions(conn)?;
    // Exact unresolved source revisions remain visible after internal coordination.
    conn.execute_batch("DROP VIEW IF EXISTS inbox_attention; DROP VIEW IF EXISTS inbox_focus_attention;
CREATE VIEW inbox_focus_attention AS
SELECT s.id,CASE WHEN json_extract(f.data,'$.state') IN ('response_needed','investigating','drafted') THEN 'response_needed' ELSE json_extract(f.data,'$.state') END AS state,json_extract(f.data,'$.summary') AS reason,json_extract(f.data,'$.resolutionEntries') AS resolution_entries
FROM signals s JOIN slack_inbox_messages m ON s.source='slack-inbox' AND m.conversation=s.conversation AND m.ts=s.external_id AND m.text=s.text
JOIN focus_inbox f ON f.source='slack' AND f.item_id=m.channel||':'||m.ts AND json_extract(f.data,'$.revision')=m.revision
LEFT JOIN kv reviewed ON reviewed.key='focus-inbox-reviewed:'||f.source||':'||f.item_id AND reviewed.value=m.revision
WHERE (json_extract(f.data,'$.state')='response_needed' AND reviewed.value IS NOT NULL) OR json_extract(f.data,'$.state') IN ('investigating','drafted') OR (json_extract(f.data,'$.state') IN ('resolved','no_response_needed') AND
((json_array_length(json_extract(f.data,'$.resolutionEntries'))>0 AND NOT EXISTS(SELECT 1 FROM json_each(f.data,'$.resolutionEntries') proof LEFT JOIN entries e ON e.id=proof.value WHERE e.id IS NULL OR e.kind NOT IN ('you','said') OR length(e.text)=0) AND EXISTS(SELECT 1 FROM json_each(f.data,'$.resolutionEntries') proof JOIN entries e ON e.id=proof.value WHERE e.at>=m.activity)) OR EXISTS(SELECT 1 FROM entries e WHERE e.id=json_extract(f.data,'$.dismissedBy') AND e.kind='you' AND e.at>=m.activity)));")?;
    conn.execute_batch("CREATE VIEW inbox_attention AS SELECT s.id,CASE WHEN s.state!='waiting' THEN 'routed' WHEN json_extract(r.value,'$.revision')=s.revision AND (json_extract(r.value,'$.resolvedBy') IS NOT NULL OR json_extract(r.value,'$.resolvedActionId') IS NOT NULL) THEN json_extract(r.value,'$.state') WHEN f.state IS NOT NULL THEN f.state WHEN json_extract(r.value,'$.revision')=s.revision AND json_extract(r.value,'$.state') IN ('answered','no_response_needed') THEN json_extract(r.value,'$.state') WHEN json_extract(r.value,'$.revision')=s.revision AND json_extract(r.value,'$.state')='response_needed' AND json_extract(r.value,'$.contextRevision')=COALESCE((SELECT CAST(value AS INTEGER) FROM kv WHERE key='inbox-context-revision:'||s.source||':'||s.conversation),0) THEN 'response_needed' WHEN json_extract(a.value,'$.attention') IN ('response_needed','no_response_needed','answered') THEN json_extract(a.value,'$.attention') WHEN s.source IN ('slack-inbox','outlook-inbox','gmail-inbox') THEN 'unreviewed' ELSE 'response_needed' END AS state FROM signals s LEFT JOIN kv r ON r.key='inbox-review:'||s.id LEFT JOIN kv a ON a.key='routing-advice:'||s.id LEFT JOIN inbox_focus_attention f ON f.id=s.id")?;
    conn.execute("DELETE FROM kv WHERE key LIKE 'routing-advice:%' AND (json_type(value,'$.attention') IS NULL OR (json_extract(value,'$.attention') IN ('answered','no_response_needed') AND COALESCE(json_array_length(json_extract(value,'$.evidenceMessageIds')),0)=0))",[])?;
    conn.execute("UPDATE kv SET value=json_set(value,'$.state','unreviewed','$.reason','') WHERE key LIKE 'inbox-review:%' AND json_extract(value,'$.resolvedBy') IS NULL AND json_extract(value,'$.resolvedActionId') IS NULL AND json_extract(value,'$.state') IN ('answered','no_response_needed') AND COALESCE(json_array_length(json_extract(value,'$.evidenceMessageIds')),0)=0",[])?;
    let event_columns=conn.prepare("PRAGMA table_info(focus_turn_events)")?.query_map([],|row|row.get::<_,String>(1))?.collect::<rusqlite::Result<Vec<_>>>()?;
    if !event_columns.iter().any(|column|column=="payload") {conn.execute("ALTER TABLE focus_turn_events ADD COLUMN payload TEXT",[])?;}
    let has_revision=conn.prepare("PRAGMA table_info(signals)")?.query_map([],|row|row.get::<_,String>(1))?.collect::<rusqlite::Result<Vec<_>>>()?.iter().any(|column|column=="revision");
    if !has_revision {conn.execute("ALTER TABLE signals ADD COLUMN revision INTEGER NOT NULL DEFAULT 0",[])?;}
    let turn_columns=conn.prepare("PRAGMA table_info(active_turns)")?.query_map([],|row|row.get::<_,String>(1))?.collect::<rusqlite::Result<Vec<_>>>()?;
    if !turn_columns.iter().any(|column|column=="started_at") {conn.execute("ALTER TABLE active_turns ADD COLUMN started_at REAL NOT NULL DEFAULT 0",[])?;}
    Store::refresh_response_context(conn)?;
    Store::refresh_response_policy(conn)?;
    if !conn.query_row("SELECT EXISTS(SELECT 1 FROM kv WHERE key='slack-thread-recovery')",[],|row|row.get::<_,bool>(0))? {
        // Older DM rows lost provider root IDs when grouped; probe those candidates once.
        conn.execute("INSERT OR IGNORE INTO slack_threads(conversation,thread,checkpoint) SELECT conversation,CASE WHEN thread_key='conversation' THEN external_id ELSE thread_key END,COALESCE((SELECT value FROM kv WHERE key='inbox-thread-cursor:'||m.conversation||':'||CASE WHEN m.thread_key='conversation' THEN m.external_id ELSE m.thread_key END),?1) FROM inbox_messages m WHERE source='slack-inbox'",[format!("{:.6}",crate::model::now()-7.0*86400.0)])?;
        conn.execute("DELETE FROM kv WHERE key GLOB 'inbox-thread-cursor:*'",[])?;
        conn.execute("INSERT INTO kv VALUES ('slack-thread-recovery','true')",[])?;
    }
    // Existing titles have no provenance. Preserve them once; new cards record it explicitly.
    if !conn.query_row("SELECT EXISTS(SELECT 1 FROM kv WHERE key = 'title-provenance')", [], |row| row.get::<_, bool>(0))? {
        conn.execute("INSERT OR IGNORE INTO kv (key, value) SELECT 'manual-title:' || id, 'true' FROM agents WHERE name NOT IN ('New agent', 'session', '')", [])?;
        conn.execute("INSERT INTO kv (key, value) VALUES ('title-provenance', 'true')", [])?;
    }
    conn.execute("INSERT OR IGNORE INTO kv (key, value) VALUES ('next-action-suggestions', 'true')", [])?;
    // Split the old shared switch once, preserving its existing behavior.
    conn.execute("INSERT OR IGNORE INTO kv (key, value) VALUES ('next-action-mode', COALESCE((SELECT value FROM kv WHERE key = 'mode'), 'ask'))", [])?;
    // Reviews retain publication identity; Git owns the diff content.
    conn.execute("UPDATE kv SET value = json_remove(value, '$.snapshot.files')
        WHERE key GLOB 'review:*' AND json_valid(value)
        AND json_type(value, '$.snapshot.files') IS NOT NULL", [])?;
    let focus_columns=conn.prepare("PRAGMA table_info(focus_messages)")?.query_map([],|r|r.get::<_,String>(1))?.collect::<rusqlite::Result<Vec<_>>>()?;
    if !focus_columns.iter().any(|column|column=="urgent") {conn.execute("ALTER TABLE focus_messages ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0",[])?;}
    if !focus_columns.iter().any(|column|column=="title") {conn.execute("ALTER TABLE focus_messages ADD COLUMN title TEXT",[])?;}
    let mut statement = conn.prepare("PRAGMA table_info(agents)")?;
    let agent_columns = statement
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(statement);
    if !agent_columns.iter().any(|column| column == "archived") {
        conn.execute("ALTER TABLE agents ADD COLUMN archived INTEGER NOT NULL DEFAULT 0", [])?;
    }
    if !agent_columns.iter().any(|column| column == "pinned") {
        conn.execute("ALTER TABLE agents ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0", [])?;
    }

    let mut statement = conn.prepare("PRAGMA table_info(entries)")?;
    let columns = statement
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(statement);
    if !columns.iter().any(|column| column == "output") {
        conn.execute("ALTER TABLE entries ADD COLUMN output TEXT NOT NULL DEFAULT ''", [])?;
    }
    if !columns.iter().any(|column| column == "slack_url") {
        conn.execute("ALTER TABLE entries ADD COLUMN slack_url TEXT NOT NULL DEFAULT ''", [])?;
    }
    if !columns.iter().any(|column| column == "item_id") {
        conn.execute("ALTER TABLE entries ADD COLUMN item_id TEXT NOT NULL DEFAULT ''", [])?;
    }
    if !columns.iter().any(|column| column == "reaction") {
        conn.execute("ALTER TABLE entries ADD COLUMN reaction TEXT NOT NULL DEFAULT ''", [])?;
    }
    if !columns.iter().any(|column| column == "reaction_sent") {
        conn.execute(
            "ALTER TABLE entries ADD COLUMN reaction_sent INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    conn.execute(
        "CREATE INDEX IF NOT EXISTS entries_item ON entries (agent_id, item_id)",
        [],
    )?;

    let mut statement = conn.prepare("PRAGMA table_info(tasks)")?;
    let task_columns = statement
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(statement);
    if !task_columns.iter().any(|column| column == "status") {
        conn.execute("ALTER TABLE tasks ADD COLUMN status TEXT NOT NULL DEFAULT 'incomplete'", [])?;
        if task_columns.iter().any(|column| column == "done") {
            conn.execute("UPDATE tasks SET status = CASE done WHEN 1 THEN 'complete' ELSE 'incomplete' END", [])?;
        }
    }
    if !task_columns.iter().any(|column| column == "blocked_by_task_id") {
        conn.execute("ALTER TABLE tasks ADD COLUMN blocked_by_task_id TEXT NOT NULL DEFAULT ''", [])?;
    }
    if !task_columns.iter().any(|column| column == "parent_task_id") {
        conn.execute("ALTER TABLE tasks ADD COLUMN parent_task_id TEXT NOT NULL DEFAULT ''", [])?;
    }
    if !task_columns.iter().any(|column| column == "images") {
        conn.execute("ALTER TABLE tasks ADD COLUMN images TEXT NOT NULL DEFAULT '[]'", [])?;
    }
    if !task_columns.iter().any(|column| column == "position") {
        conn.execute("ALTER TABLE tasks ADD COLUMN position REAL NOT NULL DEFAULT 0", [])?;
        // Whatever order the list was read in is the order it had, so that
        // is the order it keeps rather than shuffling on first sight.
        conn.execute(
            "UPDATE tasks SET position = (
                 SELECT COUNT(*) FROM tasks AS earlier
                 WHERE earlier.updated_at > tasks.updated_at
                    OR (earlier.updated_at = tasks.updated_at AND earlier.id < tasks.id)
             )",
            [],
        )?;
    }
    let message_index="CREATE INDEX entries_messages ON entries (agent_id, id DESC) WHERE kind IN ('received', 'said', 'asked', 'you', 'coordination') AND text != ''";
    let existing:Option<String>=conn.query_row("SELECT sql FROM sqlite_master WHERE type='index' AND name='entries_messages'",[],|row|row.get(0)).optional()?;
    if existing.as_deref()!=Some(message_index) {
        conn.execute("DROP INDEX IF EXISTS entries_messages",[])?;
        conn.execute(message_index,[])?;
    }
    conn.execute("CREATE INDEX IF NOT EXISTS entries_forks ON entries (agent_id, detail) WHERE kind = 'forked-from'", [])?;
    if !conn.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name = 'entries_search')", [], |row| row.get::<_, bool>(0))? {
        let transaction = conn.unchecked_transaction()?;
        transaction.execute_batch("CREATE TABLE entry_search_content (
                id INTEGER PRIMARY KEY, agent_id TEXT NOT NULL, at REAL NOT NULL, kind TEXT NOT NULL,
                text TEXT NOT NULL, detail TEXT NOT NULL, origin TEXT NOT NULL);
            INSERT INTO entry_search_content SELECT id, agent_id, at, kind, text, detail, origin FROM entries;
            CREATE VIRTUAL TABLE entries_search USING fts5(text, detail, origin, content='entry_search_content', content_rowid='id', tokenize='trigram');
            INSERT INTO entries_search(entries_search) VALUES ('rebuild');
            CREATE TRIGGER entries_search_insert AFTER INSERT ON entries BEGIN
                INSERT INTO entry_search_content VALUES (new.id, new.agent_id, new.at, new.kind, new.text, new.detail, new.origin);
                INSERT INTO entries_search(rowid, text, detail, origin) VALUES (new.id, new.text, new.detail, new.origin);
            END;
            CREATE TRIGGER entries_search_delete AFTER DELETE ON entries BEGIN
                INSERT INTO entries_search(entries_search, rowid, text, detail, origin) VALUES ('delete', old.id, old.text, old.detail, old.origin);
                DELETE FROM entry_search_content WHERE id = old.id;
            END;
            CREATE TRIGGER entries_search_update AFTER UPDATE OF text, detail, origin, agent_id, at, kind ON entries
            WHEN old.text IS NOT new.text OR old.detail IS NOT new.detail OR old.origin IS NOT new.origin OR old.agent_id IS NOT new.agent_id OR old.at IS NOT new.at OR old.kind IS NOT new.kind BEGIN
                INSERT INTO entries_search(entries_search, rowid, text, detail, origin) VALUES ('delete', old.id, old.text, old.detail, old.origin);
                UPDATE entry_search_content SET agent_id = new.agent_id, at = new.at, kind = new.kind, text = new.text, detail = new.detail, origin = new.origin WHERE id = old.id;
                INSERT INTO entries_search(rowid, text, detail, origin) VALUES (new.id, new.text, new.detail, new.origin);
            END;")?;
        transaction.commit()?;
    }
    // Preserve recency order without sorting full message bodies for every query.
    conn.execute("CREATE INDEX IF NOT EXISTS entry_search_recent ON entry_search_content (at DESC, id DESC)", [])?;
    conn.execute("DROP INDEX IF EXISTS tasks_agent", [])?;
    conn.execute(
        "CREATE INDEX tasks_agent ON tasks (agent_id, status, updated_at DESC)",
        [],
    )?;
    conn.execute("UPDATE entries SET kind='audit' WHERE kind='you' AND (id IN (SELECT entry_id FROM inbox_dismissals) OR (item_id<>'' AND EXISTS(SELECT 1 FROM kv WHERE key='inbox-action-audit:'||entries.item_id AND json_extract(CASE WHEN json_valid(value) THEN value END,'$.actor')=entries.agent_id)))", [])?;
    Ok(())
}

#[derive(Debug, Clone)]
pub struct ActiveTurn {
    pub agent_id: String,
    pub session_id: String,
    pub turn_id: String,
    pub artifact_dir: PathBuf,
    pub target: Option<Target>,
}

#[derive(Debug)]
pub struct SlackThread {
    pub thread: String,
    pub checkpoint: String,
    pub oldest: String,
    pub latest: String,
    pub cursor: String,
    pub available: bool,
}

impl Store {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("creating {}", parent.display()))?;
        }
        let conn = Connection::open(&path)
            .with_context(|| format!("opening {}", path.display()))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "busy_timeout", 30_000)?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.execute_batch(SCHEMA)?;
        migrate(&conn)?;
        conn.execute_batch(include_str!("store/task-graph.sql"))?;
        inbox_context::backfill(&conn)?;
        let reader = if let Some(path) = conn.path().filter(|path| !path.is_empty()) {
            let reader = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            reader.pragma_update(None, "busy_timeout", 30_000)?;
            Some(Mutex::new(reader))
        } else { None };
        Ok(Store { conn: Mutex::new(conn), reader, path })
    }

    pub fn in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(SCHEMA)?;
        migrate(&conn)?;
        conn.execute_batch(include_str!("store/task-graph.sql"))?;
        inbox_context::backfill(&conn)?;
        Ok(Store {
            conn: Mutex::new(conn),
            reader: None,
            path: PathBuf::from(":memory:"),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn connection<T, F: FnOnce(&Connection) -> Result<T>>(conn: &Mutex<Connection>, f: F) -> Result<T> {
        let work = || {
            let started = std::time::Instant::now();
            let guard = conn.lock().map_err(|_| anyhow::anyhow!("store poisoned"))?;
            let wait_ms = started.elapsed().as_secs_f64() * 1000.0;
            let executing = std::time::Instant::now();
            let result = f(&guard);
            let execute_ms = executing.elapsed().as_secs_f64() * 1000.0;
            drop(guard);
            if wait_ms + execute_ms >= 250.0 {
                tracing::warn!(operation = std::any::type_name::<F>(), wait_ms, execute_ms, "slow database operation");
            }
            result
        };
        // block_in_place is defined only on multithreaded runtimes. Synchronous
        // and single-threaded callers retain the same synchronous Store API.
        if tokio::runtime::Handle::try_current().is_ok_and(|handle|
            handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread) {
            tokio::task::block_in_place(work)
        } else { work() }
    }

    fn with<T>(&self, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        Self::connection(&self.conn, f)
    }

    fn read<T>(&self, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        Self::connection(self.reader.as_ref().unwrap_or(&self.conn), f)
    }

    // -- agents ----------------------------------------------------------

    pub fn save_agent(&self, agent: &Agent) -> Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO agents (id, name, backend, model, session_id, cwd, status,
                                     activity, permalink, last_activity, updated_at,
                                     stall_reason, stall_alerted, pinned)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
                 ON CONFLICT (id) DO UPDATE SET
                    name = excluded.name, backend = excluded.backend,
                    model = excluded.model, session_id = excluded.session_id,
                    cwd = excluded.cwd, status = excluded.status,
                    activity = excluded.activity, permalink = excluded.permalink,
                    last_activity = excluded.last_activity,
                    updated_at = excluded.updated_at,
                    stall_reason = excluded.stall_reason,
                    stall_alerted = excluded.stall_alerted,
                    pinned = excluded.pinned",
                params![
                    agent.id,
                    agent.name,
                    agent.backend.as_str(),
                    agent.model,
                    agent.session_id,
                    agent.cwd,
                    agent.status.as_str(),
                    agent.activity,
                    agent.permalink,
                    agent.last_activity,
                    agent.updated_at,
                    agent.stall_reason,
                    agent.stall_alerted as i64,
                    agent.pinned as i64,
                ],
            )?;
            Ok(())
        })
    }

    /// A retried creation must never overwrite a card that has since been used.
    pub fn create_agent(&self, agent: &Agent) -> Result<Agent> {
        self.with(|c| {
            c.execute(
                "INSERT INTO agents (id, name, backend, model, cwd, last_activity, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT (id) DO NOTHING",
                params![agent.id, agent.name, agent.backend.as_str(), agent.model, agent.cwd, agent.last_activity, agent.updated_at],
            )?;
            Ok(c.query_row("SELECT * FROM agents WHERE id = ?1", params![agent.id], read_agent)?)
        })
    }

    pub fn agent(&self, id: &str) -> Result<Option<Agent>> {
        self.with(|c| {
            Ok(c.query_row("SELECT * FROM agents WHERE id = ?1", params![id], read_agent)
                .optional()?)
        })
    }

    pub fn agent_by_session(&self, backend: Backend, session_id: &str) -> Result<Option<Agent>> {
        self.with(|c| {
            Ok(c.query_row(
                "SELECT * FROM agents WHERE backend = ?1 AND session_id = ?2 LIMIT 1",
                params![backend.as_str(), session_id],
                read_agent,
            )
            .optional()?)
        })
    }

    /// Every session remains visible until explicitly archived.
    pub fn unarchived_agents(&self) -> Result<Vec<Agent>> {
        self.list_agents(None)
    }

    /// Everything unfinished, plus the most recent finished ones.
    ///
    /// The cap exists because the dashboard is a single message and a list
    /// that grows forever stops being a dashboard.
    pub fn agents(&self, completed_limit: usize) -> Result<Vec<Agent>> {
        self.list_agents(Some(completed_limit))
    }

    fn list_agents(&self, completed_limit: Option<usize>) -> Result<Vec<Agent>> {
        self.with(|c| {
            let mut out = Vec::new();
            let mut live =
                c.prepare("SELECT * FROM agents WHERE archived = 0 AND status != 'complete'")?;
            for row in live.query_map([], read_agent)? {
                out.push(row?);
            }
            let mut done = c.prepare(
                "SELECT * FROM (
                    SELECT * FROM agents WHERE status = 'complete'
                    ORDER BY pinned DESC, updated_at DESC LIMIT ?1
                 ) WHERE archived = 0",
            )?;
            for row in done.query_map(params![completed_limit.map(|limit| limit as i64).unwrap_or(-1)], read_agent)? {
                out.push(row?);
            }
            out.sort_by(|a, b| {
                b.pinned
                    .cmp(&a.pinned)
                    .then(a.status
                    .rank()
                    .cmp(&b.status.rank()))
                    .then(b.updated_at.total_cmp(&a.updated_at))
            });
            Ok(out)
        })
    }

    pub fn archived_agents(&self) -> Result<Vec<Agent>> {
        self.with(|c| {
            let mut statement =
                c.prepare("SELECT * FROM agents WHERE archived = 1 ORDER BY updated_at DESC")?;
            let mut agents = Vec::new();
            for row in statement.query_map([], read_agent)? {
                agents.push(row?);
            }
            Ok(agents)
        })
    }

    pub fn set_agent_archived(&self, id: &str, archived: bool, complete_tasks: bool) -> Result<()> {
        anyhow::ensure!(archived || !complete_tasks, "cannot complete tasks when restoring a session");
        self.with(|c| {
            let transaction = c.unchecked_transaction()?;
            let changed = transaction.execute(
                "UPDATE agents SET archived = ?2 WHERE id = ?1",
                params![id, archived as i64],
            )?;
            anyhow::ensure!(changed == 1, "no such agent");
            if complete_tasks {
                let ids = {
                    let mut query = transaction.prepare("SELECT id FROM tasks WHERE agent_id = ?1 AND status != 'complete'")?;
                    let ids = query.query_map([id], |row| row.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
                    ids
                };
                let at = crate::model::now();
                for task in ids {
                    transaction.execute("UPDATE tasks SET status = 'complete', blocked_by_task_id = '', updated_at = ?2 WHERE id = ?1", params![task, at])?;
                    transaction.execute("INSERT INTO task_notes (id, task_id, text, agent_id, at) VALUES (?1, ?2, 'Marked complete when archiving the assigned agent.', '', ?3)", params![crate::model::new_id("note"), task, at])?;
                }
            }
            transaction.commit()?;
            Ok(())
        })
    }

    /// Empty clears it. Nothing validates the word here: the surfaces agree
    /// on `up` and `down`, and a row that holds something else is a row that
    /// simply shows nothing.
    pub fn set_entry_reaction(&self, entry_id: i64, reaction: &str) -> Result<Option<String>> {
        self.with(|c| {
            // Changing your mind makes it unsent again: the agent heard the
            // thumbs up, and now it should hear that it became a thumbs down.
            Ok(c.query_row(
                "UPDATE entries SET reaction = ?2, reaction_sent = 0 WHERE id = ?1
                 RETURNING agent_id",
                params![entry_id, reaction], |row| row.get(0),
            ).optional()?)
        })
    }

    /// Reactions this agent has not been told about yet, oldest first, as
    /// `(reaction, the line it sits on)`.
    pub fn pending_reactions(&self, agent_id: &str) -> Result<Vec<(String, String)>> {
        self.with(|c| {
            let mut stmt = c.prepare(
                "SELECT reaction, text FROM entries
                 WHERE agent_id = ?1 AND reaction <> '' AND reaction_sent = 0
                 ORDER BY id",
            )?;
            let mut out = Vec::new();
            for row in stmt.query_map(params![agent_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })? {
                out.push(row?);
            }
            Ok(out)
        })
    }

    pub fn mark_reactions_sent(&self, agent_id: &str) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE entries SET reaction_sent = 1
                 WHERE agent_id = ?1 AND reaction <> '' AND reaction_sent = 0",
                params![agent_id],
            )?;
            Ok(())
        })
    }

    pub fn set_agent_pinned(&self, id: &str, pinned: bool) -> Result<()> {
        self.with(|c| {
            let changed = c.execute(
                "UPDATE agents SET pinned = ?2 WHERE id = ?1",
                params![id, pinned as i64],
            )?;
            anyhow::ensure!(changed == 1, "no such agent");
            Ok(())
        })
    }

    pub fn set_agent_status(&self, id: &str, status: AgentStatus, at: f64) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE agents SET status = ?2, updated_at = ?3, last_activity = ?3,
                    stall_reason = NULL, stall_alerted = 0
                 WHERE id = ?1",
                params![id, status.as_str(), at],
            )?;
            Ok(())
        })
    }

    pub fn touch_agent(&self, id: &str, activity: Option<&str>, at: f64) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE agents SET status = 'working', stall_reason = NULL, stall_alerted = 0,
                    last_activity = ?2, updated_at = ?2,
                    activity = COALESCE(?3, activity)
                 WHERE id = ?1 AND status != 'complete'",
                params![id, at, activity],
            )?;
            Ok(())
        })
    }

    pub fn rename_agent(&self, id: &str, name: &str) -> Result<()> {
        self.with(|c| {
            c.execute("UPDATE agents SET name = ?2 WHERE id = ?1", params![id, name])?;
            Ok(())
        })
    }

    pub fn manual_title(&self, id: &str, name: &str) -> Result<()> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            tx.execute("INSERT OR REPLACE INTO kv (key, value) VALUES ('manual-title:' || ?1, 'true')", params![id])?;
            tx.execute("UPDATE agents SET name = ?2 WHERE id = ?1", params![id, name])?;
            tx.commit()?;
            Ok(())
        })
    }

    pub fn generated_title(&self, id: &str, name: &str) -> Result<bool> {
        self.with(|c| Ok(c.execute("UPDATE agents SET name = ?2 WHERE id = ?1
            AND NOT EXISTS (SELECT 1 FROM kv WHERE key = 'manual-title:' || ?1)
            AND NOT EXISTS (SELECT 1 FROM kv WHERE key = 'automatic-titles' AND value = 'false')", params![id, name])? > 0))
    }

    pub fn set_agent_session(&self, id: &str, session_id: &str) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE agents SET session_id = ?2 WHERE id = ?1",
                params![id, session_id],
            )?;
            Ok(())
        })
    }

    pub fn set_agent_model(&self, id: &str, model: &str) -> Result<()> {
        self.with(|c| {
            c.execute("UPDATE agents SET model = ?2 WHERE id = ?1", params![id, model])?;
            Ok(())
        })
    }

    pub fn set_agent_permalink(&self, id: &str, permalink: &str) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE agents SET permalink = ?2 WHERE id = ?1",
                params![id, permalink],
            )?;
            Ok(())
        })
    }

    pub fn tasks(&self) -> Result<Vec<TaskItem>> {
        self.with(|c| {
            let mut statement = c.prepare(
                "SELECT id, text, status, blocked_by_task_id, agent_id, position, images,
                        created_at, updated_at, parent_task_id
                 FROM tasks ORDER BY position, created_at",
            )?;
            let mut tasks = statement
                .query_map([], |row| {
                    let status: String = row.get(2)?;
                    Ok(TaskItem {
                        id: row.get(0)?,
                        text: row.get(1)?,
                        status: TaskStatus::parse(&status).map_err(|error| {
                            rusqlite::Error::FromSqlConversionFailure(
                                2,
                                rusqlite::types::Type::Text,
                                error.into(),
                            )
                        })?,
                        parent_task_id: row.get(9)?,
                        blocked_by_task_id: row.get(3)?,
                        agent_id: row.get(4)?,
                        position: row.get(5)?,
                        images: serde_json::from_str(&row.get::<_, String>(6)?)
                            .unwrap_or_default(),
                        created_at: row.get(7)?,
                        updated_at: row.get(8)?,
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let priorities = task_priorities::states(c,false)?;
            tasks.sort_by_key(|task| priorities.get(&task.id).is_some_and(|state| state.stale));
            Ok(tasks)
        })
    }

    /// A human approves one task and its entire subtree in one transaction.
    pub fn approve_task_tree(&self, id: &str) -> Result<Vec<String>> {
        self.with(|c| {
            let transaction = c.unchecked_transaction()?;
            let ids = {
                let mut query = transaction.prepare("WITH RECURSIVE tree(id) AS (
                    SELECT id FROM tasks WHERE id = ?1 UNION
                    SELECT tasks.id FROM tasks JOIN tree ON tasks.parent_task_id = tree.id
                ) SELECT id FROM tree")?;
                let ids = query.query_map([id], |row| row.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
                ids
            };
            anyhow::ensure!(!ids.is_empty(), "no such task");
            let at = crate::model::now();
            for task in &ids {
                if transaction.execute("UPDATE tasks SET status = 'complete', blocked_by_task_id = '', updated_at = ?2 WHERE id = ?1 AND status != 'complete'", params![task, at])? > 0 {
                    transaction.execute("INSERT INTO task_notes (id, task_id, text, agent_id, at) VALUES (?1, ?2, ?3, '', ?4)",
                        params![crate::model::new_id("note"), task, format!("Approved with task {id} and all its subtasks."), at])?;
                }
            }
            transaction.commit()?;
            Ok(ids)
        })
    }

    pub fn task_notes(&self) -> Result<Vec<TaskNote>> {
        self.with(|c| {
            let mut statement = c.prepare(
                "SELECT id, task_id, text, agent_id, at FROM task_notes ORDER BY at",
            )?;
            let notes = statement
                .query_map([], |row| {
                    Ok(TaskNote {
                        id: row.get(0)?,
                        task_id: row.get(1)?,
                        text: row.get(2)?,
                        agent_id: row.get(3)?,
                        at: row.get(4)?,
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(notes)
        })
    }

    pub fn save_task_note(&self, note: &TaskNote) -> Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO task_notes (id, task_id, text, agent_id, at)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![note.id, note.task_id, note.text, note.agent_id, note.at],
            )?;
            Ok(())
        })
    }

    pub fn save_task(&self, task: &TaskItem) -> Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO tasks (id, text, status, blocked_by_task_id, agent_id, position,
                     images, created_at, updated_at, parent_task_id)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                 ON CONFLICT(id) DO UPDATE SET text = excluded.text, status = excluded.status,
                     blocked_by_task_id = excluded.blocked_by_task_id, parent_task_id = excluded.parent_task_id,
                     position = excluded.position, images = excluded.images,
                     agent_id = excluded.agent_id, updated_at = excluded.updated_at",
                params![
                    task.id,
                    task.text,
                    task.status.as_str(),
                    task.blocked_by_task_id,
                    task.agent_id,
                    task.position,
                    serde_json::to_string(&task.images)?,
                    task.created_at,
                    task.updated_at,
                    task.parent_task_id,
                ],
            )?;
            Ok(())
        })
    }

    /// Compare the full inspected row; timestamps alone are not mutation versions.
    fn task_matches(c:&Connection,expected:&TaskItem)->Result<bool> {
        Ok(c.query_row("SELECT text=?2 AND status=?3 AND blocked_by_task_id=?4 AND agent_id=?5 AND position=?6 AND json(images)=json(?7) AND created_at=?8 AND updated_at=?9 AND parent_task_id=?10 FROM tasks WHERE id=?1",params![expected.id,expected.text,expected.status.as_str(),expected.blocked_by_task_id,expected.agent_id,expected.position,serde_json::to_string(&expected.images)?,expected.created_at,expected.updated_at,expected.parent_task_id],|row|row.get(0)).optional()?.unwrap_or(false))
    }

    pub fn save_task_checked(&self,task:&TaskItem,expected:&TaskItem)->Result<()> {
        self.with(|c| {
            let tx=c.unchecked_transaction()?;
            anyhow::ensure!(task.id==expected.id && Self::task_matches(&tx,expected)?,"task changed since inspection; inspect it before a new operation");
            tx.execute("UPDATE tasks SET text=?1,status=?2,blocked_by_task_id=?3,agent_id=?4,position=?5,images=?6,updated_at=?7,parent_task_id=?8 WHERE id=?9",params![task.text,task.status.as_str(),task.blocked_by_task_id,task.agent_id,task.position,serde_json::to_string(&task.images)?,task.updated_at,task.parent_task_id,task.id])?;
            tx.commit()?;Ok(())
        })
    }

    /// Claim an existing open task once, without overwriting concurrent edits.
    pub fn assign_task_fork(&self, task: &str, parent: &str, child: &str) -> Result<bool> {
        self.with(|c| {
            let transaction = c.unchecked_transaction()?;
            let changed = transaction.execute(
                "UPDATE tasks SET agent_id = ?3, updated_at = ?4 WHERE id = ?1
                 AND agent_id = ?2 AND status = 'incomplete'
                 AND NOT EXISTS (SELECT 1 FROM task_forks WHERE task_id = ?1)",
                params![task, parent, child, crate::model::now()],
            )?;
            if changed == 1 {
                transaction.execute(
                    "WITH RECURSIVE descendants(id) AS (
                        SELECT id FROM tasks WHERE parent_task_id = ?1
                        UNION SELECT t.id FROM tasks t JOIN descendants d ON t.parent_task_id = d.id
                    ) UPDATE tasks SET agent_id = ?3, updated_at = ?4
                      WHERE id IN (SELECT id FROM descendants) AND agent_id = ?2",
                    params![task, parent, child, crate::model::now()],
                )?;
                transaction.execute("INSERT INTO task_forks (task_id, parent_id, child_id) VALUES (?1, ?2, ?3)", params![task, parent, child])?;
            }
            transaction.commit()?;
            Ok(changed == 1)
        })
    }

    pub fn task_forks(&self) -> Result<Vec<(String, String, String)>> {
        self.read(|c| {
            let mut statement = c.prepare("SELECT task_id, parent_id, child_id FROM task_forks")?;
            let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }

    pub fn agent_archived(&self, agent: &str) -> Result<bool> {
        self.read(|c| Ok(c.query_row("SELECT archived FROM agents WHERE id = ?1", params![agent], |row| row.get(0)).optional()?.unwrap_or(true)))
    }

    pub fn last_answer(&self, agent: &str) -> Result<Option<Entry>> {
        self.read(|c| Ok(c.query_row("SELECT id, agent_id, at, kind, text, detail, output, origin, reaction, slack_url, item_id FROM entries WHERE agent_id = ?1
            AND (kind = 'said' OR (kind = 'notice' AND detail = 'task-worker-error'))
            AND id > COALESCE((SELECT MAX(id) FROM entries WHERE agent_id = ?1 AND kind = 'forked-from'), 0)
            ORDER BY id DESC LIMIT 1",
            params![agent], read_entry).optional()?))
    }

    pub fn delete_task(&self, id: &str) -> Result<()> {
        self.with(|c| {
            let transaction = c.unchecked_transaction()?;
            transaction.execute(
                "UPDATE tasks SET status = 'incomplete', blocked_by_task_id = '', updated_at = ?2
                 WHERE blocked_by_task_id = ?1",
                params![id, crate::model::now()],
            )?;
            transaction.execute(
                "UPDATE tasks SET parent_task_id = (SELECT parent_task_id FROM tasks WHERE id = ?1), updated_at = ?2 WHERE parent_task_id = ?1",
                params![id, crate::model::now()],
            )?;
            transaction.execute("DELETE FROM task_notes WHERE task_id = ?1", params![id])?;
            anyhow::ensure!(
                transaction.execute("DELETE FROM tasks WHERE id = ?1", params![id])? == 1,
                "no such task"
            );
            transaction.commit()?;
            Ok(())
        })
    }

    /// Mark an agent stalled. Returns whether this is worth telling someone
    /// about, so a stall that is already on screen does not ping twice.
    pub fn stall_agent(&self, id: &str, reason: &str, at: f64) -> Result<bool> {
        self.with(|c| {
            let existing: Option<(String, Option<String>, i64)> = c
                .query_row(
                    "SELECT status, stall_reason, stall_alerted FROM agents WHERE id = ?1",
                    params![id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?;
            let Some((status, previous, alerted)) = existing else {
                return Ok(false);
            };
            if status == "complete" {
                return Ok(false);
            }
            let fresh = status != "stalled" || alerted == 0;
            // A system error is the more useful explanation, so it overwrites
            // a vaguer one; anything else leaves the first reason standing.
            let stored = if status != "stalled" || reason == "system error" {
                reason.to_string()
            } else {
                previous.unwrap_or_else(|| reason.to_string())
            };
            c.execute(
                "UPDATE agents SET status = 'stalled', stall_reason = ?2, updated_at = ?3,
                    stall_alerted = 1 WHERE id = ?1",
                params![id, stored, at],
            )?;
            Ok(fresh)
        })
    }

    /// Stall everything that has gone quiet past the cutoff, and say which.
    pub fn stall_inactive(&self, cutoff: f64, at: f64, reason: &str) -> Result<Vec<Agent>> {
        self.with(|c| {
            let mut stmt = c.prepare(
                "SELECT * FROM agents WHERE status = 'working' AND last_activity <= ?1",
            )?;
            let mut out = Vec::new();
            for row in stmt.query_map(params![cutoff], read_agent)? {
                out.push(row?);
            }
            c.execute(
                "UPDATE agents SET status = 'stalled', stall_reason = ?1, updated_at = ?2,
                    stall_alerted = 1
                 WHERE status = 'working' AND last_activity <= ?3",
                params![reason, at, cutoff],
            )?;
            Ok(out)
        })
    }

    /// On startup nothing is really running, whatever the database says.
    pub fn recover(&self, at: f64) -> Result<Vec<Agent>> {
        self.with(|c| {
            let mut stmt = c.prepare(
                "SELECT * FROM agents WHERE status = 'working'
                 AND id NOT IN (SELECT agent_id FROM active_turns)",
            )?;
            let mut out = Vec::new();
            for row in stmt.query_map([], read_agent)? {
                out.push(row?);
            }
            c.execute(
                "UPDATE agents SET status = 'stalled', stall_reason = 'oxroute restarted',
                    updated_at = ?1, stall_alerted = 1 WHERE status = 'working'
                    AND id NOT IN (SELECT agent_id FROM active_turns)",
                params![at],
            )?;
            Ok(out)
        })
    }

    pub fn save_active_turn(&self, turn: &ActiveTurn) -> Result<()> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            tx.execute(
                "INSERT OR REPLACE INTO active_turns
                 (agent_id, session_id, turn_id, artifact_dir, target, started_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    turn.agent_id,
                    turn.session_id,
                    turn.turn_id,
                    turn.artifact_dir.to_string_lossy(),
                    serde_json::to_string(&turn.target)?,
                    crate::model::now(),
                ],
            )?;
            tx.execute("DELETE FROM kv WHERE key GLOB 'fork-admission:*' AND json_extract(value,'$.agent')=?1 AND json_extract(value,'$.stage')='starting'", [&turn.agent_id])?;
            tx.commit()?;
            Ok(())
        })
    }

    pub fn set_active_turn_id(&self, agent_id: &str, turn_id: &str) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE active_turns SET turn_id = ?2 WHERE agent_id = ?1",
                params![agent_id, turn_id],
            )?;
            Ok(())
        })
    }

    pub fn active_turns(&self) -> Result<Vec<ActiveTurn>> {
        self.with(|c| {
            let mut stmt = c.prepare(
                "SELECT agent_id, session_id, turn_id, artifact_dir, target FROM active_turns",
            )?;
            let mut turns = Vec::new();
            for row in stmt.query_map([], |row| {
                let target: String = row.get(4)?;
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    PathBuf::from(row.get::<_, String>(3)?),
                    target,
                ))
            })? {
                let (agent_id, session_id, turn_id, artifact_dir, target) = row?;
                turns.push(ActiveTurn {
                    agent_id,
                    session_id,
                    turn_id,
                    artifact_dir,
                    target: serde_json::from_str(&target)?,
                });
            }
            Ok(turns)
        })
    }

    /// When each running turn began; zero for a turn saved before this was recorded.
    pub fn turn_starts(&self) -> Result<Vec<(String, f64)>> {
        self.read(|c| {
            let mut stmt = c.prepare("SELECT agent_id, started_at FROM active_turns")?;
            let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        })
    }

    pub fn clear_active_turn(&self, agent_id: &str) -> Result<()> {
        self.with(|c| {
            c.execute("DELETE FROM active_turns WHERE agent_id = ?1", params![agent_id])?;
            Ok(())
        })
    }

    // -- bindings --------------------------------------------------------

    pub fn bind(&self, source: &str, conversation: &str, thread_key: &str, agent_id: &str)
        -> Result<()>
    {
        self.with(|c| {
            c.execute(
                "INSERT INTO bindings VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT (source, conversation, thread_key)
                 DO UPDATE SET agent_id = excluded.agent_id",
                params![source, conversation, thread_key, agent_id],
            )?;
            Ok(())
        })
    }

    pub fn bound_agent(&self, source: &str, conversation: &str, thread_key: &str)
        -> Result<Option<String>>
    {
        self.with(|c| {
            Ok(c.query_row(
                "SELECT agent_id FROM bindings
                 WHERE source = ?1 AND conversation = ?2 AND thread_key = ?3",
                params![source, conversation, thread_key],
                |r| r.get(0),
            )
            .optional()?)
        })
    }

    /// Cut a conversation loose from its agent, returning what it was on.
    /// This is `clean`: the thread stays, the session does not.
    pub fn unbind(&self, source: &str, conversation: &str, thread_key: &str)
        -> Result<Option<String>>
    {
        self.with(|c| {
            let existing: Option<String> = c
                .query_row(
                    "SELECT agent_id FROM bindings
                     WHERE source = ?1 AND conversation = ?2 AND thread_key = ?3",
                    params![source, conversation, thread_key],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(agent_id) = existing else { return Ok(None) };
            c.execute(
                "DELETE FROM bindings WHERE source = ?1 AND conversation = ?2 AND thread_key = ?3",
                params![source, conversation, thread_key],
            )?;
            c.execute("DELETE FROM pending_context WHERE agent_id = ?1", params![agent_id])?;
            Ok(Some(agent_id))
        })
    }

    pub fn bindings_for(&self, agent_id: &str) -> Result<Vec<Binding>> {
        self.with(|c| {
            let mut stmt = c.prepare("SELECT * FROM bindings WHERE agent_id = ?1")?;
            let mut out = Vec::new();
            for row in stmt.query_map(params![agent_id], |r| {
                Ok(Binding {
                    source: r.get(0)?,
                    conversation: r.get(1)?,
                    thread_key: r.get(2)?,
                    agent_id: r.get(3)?,
                })
            })? {
                out.push(row?);
            }
            Ok(out)
        })
    }

    pub fn fork_parent(&self, agent_id: &str) -> Result<Option<String>> {
        self.with(|c| {
            Ok(c.query_row(
                "SELECT detail FROM entries
                 WHERE agent_id = ?1 AND kind = 'forked-from'
                 ORDER BY id DESC LIMIT 1",
                params![agent_id],
                |row| row.get(0),
            )
            .optional()?)
        })
    }

    pub fn link_pane(&self, child_id: &str, parent_id: &str) -> Result<()> {
        self.with(|c| {
            c.execute("INSERT INTO pane_links (child_id, parent_id) VALUES (?1, ?2)", params![child_id, parent_id])?;
            Ok(())
        })
    }

    pub fn save_quote_thread(&self, thread: &QuoteThread) -> Result<()> {
        self.with(|c| {
            c.execute("INSERT INTO quote_threads (child_id, thread) VALUES (?1, ?2)", params![thread.agent_id, serde_json::to_string(thread)?])?;
            Ok(())
        })
    }

    pub fn quote_thread(&self, agent_id: &str) -> Result<Option<QuoteThread>> {
        self.with(|c| {
            let json: Option<String> = c.query_row("SELECT thread FROM quote_threads WHERE child_id = ?1", [agent_id], |row| row.get(0)).optional()?;
            json.map(|json| Ok(serde_json::from_str(&json)?)).transpose()
        })
    }

    pub fn quote_threads(&self) -> Result<Vec<QuoteThread>> {
        self.with(|c| {
            let mut statement = c.prepare("SELECT q.thread FROM quote_threads q JOIN agents a ON a.id = q.child_id WHERE a.archived = 0")?;
            let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
            rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
        })
    }

    pub fn pane_links(&self) -> Result<HashMap<String, String>> {
        self.with(|c| {
            let mut stmt = c.prepare(
                "SELECT p.child_id, p.parent_id FROM pane_links p
                 JOIN agents child ON child.id = p.child_id AND child.archived = 0
                 JOIN agents parent ON parent.id = p.parent_id AND parent.archived = 0",
            )?;
            let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
            Ok(rows.collect::<rusqlite::Result<HashMap<_, _>>>()?)
        })
    }

    pub fn fork_children(&self, agent_id: &str) -> Result<Vec<String>> {
        self.with(|c| {
            let mut statement = c.prepare(
                "SELECT e.agent_id FROM entries e JOIN agents a ON a.id = e.agent_id
                 WHERE e.kind = 'forked-from' AND e.detail = ?1 AND a.archived = 0
                   AND e.id = (SELECT MAX(last.id) FROM entries last
                               WHERE last.agent_id = e.agent_id AND last.kind = 'forked-from')",
            )?;
            let children = statement
                .query_map(params![agent_id], |row| row.get(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(children)
        })
    }

    // -- signals / inbox -------------------------------------------------

    pub fn remember_slack_thread(&self,conversation:&str,thread:&str)->Result<()> {
        self.with(|c| {c.execute("INSERT OR IGNORE INTO slack_threads(conversation,thread,checkpoint) VALUES (?1,?2,?3)",params![conversation,thread,format!("{:.6}",crate::model::now()-7.0*86400.0)])?;Ok(())})
    }

    pub fn slack_recovery(&self,account_prefix:&str,limit:usize)->Result<Vec<(String,SlackThread)>> {
        self.with(|c| {let mut query=c.prepare("SELECT conversation,thread,checkpoint,oldest,latest,cursor,available FROM slack_threads WHERE substr(conversation,1,length(?1))=?1 AND available=1 ORDER BY checked,conversation,thread LIMIT ?2")?;let rows=query.query_map(params![account_prefix,limit as i64],|r|Ok((r.get(0)?,SlackThread {thread:r.get(1)?,checkpoint:r.get(2)?,oldest:r.get(3)?,latest:r.get(4)?,cursor:r.get(5)?,available:r.get(6)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;Ok(rows)})
    }

    pub fn save_slack_thread(&self,conversation:&str,state:&SlackThread)->Result<()> {
        self.with(|c| {c.execute("UPDATE slack_threads SET checkpoint=?3,oldest=?4,latest=?5,cursor=?6,checked=?7,available=?8 WHERE conversation=?1 AND thread=?2",params![conversation,state.thread,state.checkpoint,state.oldest,state.latest,state.cursor,crate::model::now(),state.available])?;Ok(())})
    }

    pub fn inbox_label(&self,source:&str,conversation:&str)->Result<Option<String>> {
        self.with(|c| Ok(c.query_row("SELECT label FROM signals WHERE source=?1 AND conversation=?2 ORDER BY at DESC LIMIT 1",params![source,conversation],|row|row.get(0)).optional()?))
    }

    fn put_inbox_context(c:&Connection,signal:&Signal)->Result<usize> {
        let changed=c.execute("INSERT INTO inbox_messages VALUES (?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(source,conversation,external_id) DO UPDATE SET text=excluded.text,author=excluded.author,thread_key=excluded.thread_key WHERE text!=excluded.text OR author!=excluded.author OR thread_key!=excluded.thread_key",params![signal.source,signal.conversation,signal.external_id,signal.thread_key,signal.author,signal.text,signal.at])?;
        if changed>0 {
            c.execute("INSERT INTO kv(key,value) VALUES(?1,1) ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1",[format!("inbox-context-revision:{}:{}",signal.source,signal.conversation)])?;
            c.execute("DELETE FROM kv WHERE key IN (SELECT 'routing-advice:'||id FROM signals WHERE source=?1 AND conversation=?2)",params![signal.source,signal.conversation])?;
            c.execute("UPDATE kv SET value=json_set(value,'$.state','unreviewed','$.reason','') WHERE key IN (SELECT 'inbox-review:'||id FROM signals WHERE source=?1 AND conversation=?2) AND json_extract(value,'$.resolvedBy') IS NULL AND json_extract(value,'$.resolvedActionId') IS NULL AND EXISTS(SELECT 1 FROM json_each(kv.value,'$.evidenceMessageIds') WHERE json_each.value=?3)",params![signal.source,signal.conversation,signal.external_id])?;
        }
        Ok(changed)
    }

    pub fn cache_inbox_context(&self,signal:&Signal)->Result<()> {
        self.with(|c|Self::put_inbox_context(c,signal).map(|_|()))
    }

    /// Persist source messages and refresh one waiting row per thread atomically.
    pub fn import_inbox(&self, signal: &Signal, url: &str) -> Result<Option<String>> {
        self.with(|c| {
            let tx=c.unchecked_transaction()?;
            if signal.source==crate::inbox::SLACK {return Self::import_slack_arrival(tx,signal,url);}
            let fresh=!tx.query_row("SELECT EXISTS(SELECT 1 FROM inbox_messages WHERE source=?1 AND conversation=?2 AND external_id=?3)",params![signal.source,signal.conversation,signal.external_id],|r|r.get::<_,bool>(0))?;
            let changed=Self::put_inbox_context(&tx,signal)?;
            if Self::intake_excluded_from(&tx,signal)?{tx.commit()?;return Ok(None);}
            if !fresh && tx.query_row("SELECT EXISTS(SELECT 1 FROM signals s JOIN inbox_arrivals a ON a.signal_id=s.id WHERE s.source=?1 AND s.conversation=?2 AND s.thread_key=?3 AND a.dismissed_by IS NOT NULL)",params![signal.source,signal.conversation,signal.thread_key],|r|r.get::<_,bool>(0))? {tx.commit()?;return Ok(None);}
            if changed==0 {return Ok(None);}
            let id:Option<String>=tx.query_row("SELECT id FROM signals WHERE source=?1 AND conversation=?2 AND thread_key=?3",params![signal.source,signal.conversation,signal.thread_key],|r|r.get(0)).optional()?;
            let id=id.unwrap_or_else(||signal.id.clone());
            let mut statement=tx.prepare("SELECT author,text,at FROM inbox_messages WHERE source=?1 AND conversation=?2 AND thread_key=?3 ORDER BY at,external_id")?;
            let messages=statement.query_map(params![signal.source,signal.conversation,signal.thread_key],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,f64>(2)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            drop(statement);
            let text=messages.iter().map(|(author,text,_)|format!("{author}: {text}")).collect::<Vec<_>>().join("\n\n");
            let at=messages.last().map(|(_,_,at)|*at).unwrap_or(signal.at);
            tx.execute("INSERT INTO signals(id,source,conversation,thread_key,external_id,author,label,text,at,root) VALUES (?1,?2,?3,?4,?4,?5,?6,?7,?8,1) ON CONFLICT(id) DO UPDATE SET text=excluded.text,author=excluded.author,label=CASE WHEN excluded.label='' THEN signals.label ELSE excluded.label END,at=excluded.at,state='waiting',outcome='',agent_ids='[]',revision=signals.revision+1",params![id,signal.source,signal.conversation,signal.thread_key,signal.author,signal.label,text,at])?;
            tx.execute("INSERT INTO kv(key,value) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",params![format!("inbox-url:{id}"),url])?;
            if fresh {Self::advance_arrival(&tx,&id,&signal.external_id)?;}
            tx.execute("DELETE FROM kv WHERE key=?1",[format!("routing-advice:{id}")])?;
            tx.commit()?;
            Ok(Some(id))
        })
    }

    pub fn pending_imports(&self)->Result<Vec<String>> {
        self.with(|c| {let mut query=c.prepare("SELECT id FROM signals WHERE source IN ('outlook-inbox','slack-inbox','gmail-inbox') AND state='waiting' AND EXISTS(SELECT 1 FROM inbox_arrivals a WHERE a.signal_id=signals.id) AND EXISTS(SELECT 1 FROM inbox_attention v WHERE v.id=signals.id AND v.state IN ('unreviewed','response_needed')) AND NOT EXISTS(SELECT 1 FROM kv WHERE key='routing-advice:'||signals.id) AND NOT EXISTS(SELECT 1 FROM kv WHERE key='inbox-review:'||signals.id AND json_extract(value,'$.revision')=signals.revision AND (json_extract(value,'$.resolvedBy') IS NOT NULL OR json_extract(value,'$.state') IN ('answered','no_response_needed') OR (json_extract(value,'$.state')='response_needed' AND json_extract(value,'$.contextRevision')=COALESCE((SELECT CAST(value AS INTEGER) FROM kv WHERE key='inbox-context-revision:'||signals.source||':'||signals.conversation),0)))) ORDER BY at DESC")?;let rows=query.query_map([],|r|r.get(0))?.collect::<rusqlite::Result<Vec<_>>>()?;Ok(rows)})
    }

    pub fn save_routing_advice(&self,id:&str,expected:i64,context:&serde_json::Value,choice:crate::recommendations::RoutePrediction,revision:i64)->Result<Option<crate::recommendations::RoutingAdvice>> {
        self.with(|c| {
            let tx=c.unchecked_transaction()?;
            let current:Option<(i64,String)>=tx.query_row("SELECT revision,state FROM signals WHERE id=?1",[id],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
            if current!=Some((expected,"waiting".into())) {return Ok(None);}
            let source_revision:i64=tx.query_row("SELECT COALESCE((SELECT CAST(value AS INTEGER) FROM kv WHERE key='inbox-context-revision:'||s.source||':'||s.conversation),0) FROM signals s WHERE id=?1",[id],|r|r.get(0))?;
            if source_revision!=context["contextRevision"].as_i64().unwrap_or(0) {return Ok(None);}
            let signal=tx.query_row("SELECT * FROM signals WHERE id=?1",[id],read_item)?.signal;
            Self::validate_response_evidence(&tx,&signal,&choice.attention,&choice.evidence_message_ids)?;
            tx.execute("INSERT INTO recommendations(domain,owner,context,offered,prompt_revision) VALUES (?1,?2,?3,?4,?5)",params![crate::recommendations::ROUTING,id,context.to_string(),serde_json::to_string(&choice)?,revision])?;
            let advice=crate::recommendations::RoutingAdvice {recommendation_id:tx.last_insert_rowid(),choice};
            tx.execute("INSERT INTO kv(key,value) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",params![format!("routing-advice:{id}"),serde_json::to_string(&advice)?])?;
            let saved:Option<String>=tx.query_row("SELECT value FROM kv WHERE key=?1",[format!("inbox-review:{id}")],|r|r.get(0)).optional()?;
            let mut review=saved.map(|s|serde_json::from_str::<InboxReview>(&s)).transpose()?.unwrap_or_default();
            if review.revision!=expected||!review.human_resolved() {
                review.revision=expected;review.context_revision=source_revision;review.state=advice.choice.attention.clone();review.reason=advice.choice.reason.clone();review.evidence_message_ids=advice.choice.evidence_message_ids.clone();review.resolved_by=None;review.resolved_action_id=None;
                tx.execute("INSERT INTO kv(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",params![format!("inbox-review:{id}"),serde_json::to_string(&review)?])?;
            }
            tx.commit()?;Ok(Some(advice))
        })
    }

    /// Record an arriving signal. `false` means we have seen it before, which
    /// happens whenever a source redelivers rather than because of a bug.
    pub fn put_signal(&self, signal: &Signal) -> Result<bool> {
        self.with(|c| {
            let changed = c.execute(
                "INSERT INTO signals (id, source, conversation, thread_key, external_id,
                                      author, label, text, attachments, at, root, state,
                                      outcome, agent_ids)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'waiting', '', '[]')
                 ON CONFLICT (source, conversation, external_id) DO NOTHING",
                params![
                    signal.id,
                    signal.source,
                    signal.conversation,
                    signal.thread_key,
                    signal.external_id,
                    signal.author,
                    signal.label,
                    signal.text,
                    serde_json::to_string(&signal.attachments)?,
                    signal.at,
                    signal.root as i64,
                ],
            )?;
            if changed>0 {Self::advance_arrival(c,&signal.id,&signal.external_id)?;}
            Ok(changed > 0)
        })
    }

    pub fn resolve_signal(
        &self,
        id: &str,
        outcome: &str,
        agent_ids: &[String],
    ) -> Result<()> {
        self.with(|c| {
            c.execute(
                "UPDATE signals SET state = 'done', outcome = ?2, agent_ids = ?3 WHERE id = ?1",
                params![id, outcome, serde_json::to_string(agent_ids)?],
            )?;
            Ok(())
        })
    }

    pub fn inbox_version(&self,id:&str)->Result<Option<(InboxItem,i64)>> {
        let mut item=self.with(|c| Ok(c.query_row("SELECT * FROM signals WHERE id=?1",[id],|row|Ok((read_item(row)?,row.get("revision")?))).optional()?))?;
        if let Some((item,_))=&mut item {self.decorate_inbox(std::slice::from_mut(item),true)?;}Ok(item)
    }

    pub fn routing_text(&self,signal:&Signal,budget:usize)->Result<String> {
        Ok(serde_json::to_string(&self.routing_context(signal,budget)?)?)
    }

    pub fn routing_context(&self,signal:&Signal,budget:usize)->Result<serde_json::Value> {
        self.read(|c|{
            let mut seen=HashSet::new();let mut messages=Vec::new();
            let owners=Self::inbox_users_from(c,signal)?;
            let mut context=serde_json::json!({"threadKey":(signal.thread_key!="conversation").then_some(&signal.thread_key),"threadMessages":[],"conversationMessages":[]});
            let header=serde_json::to_string(&context)?.chars().count();
            // Retain exact-thread replies and endpoints alongside neighboring conversation context.
            for (condition,order,limit,share) in [
                ("thread_key=?3","at DESC,external_id DESC",12,40usize),
                ("thread_key=?3","at,external_id",4,15),
                ("at>=?4","at,external_id",24,30),
                ("at<?4","at DESC,external_id DESC",4,10),
                ("1=1","at DESC,external_id DESC",4,5),
            ] {
                let sql=format!("SELECT external_id,author,text,at,thread_key FROM inbox_messages WHERE source=?1 AND conversation=?2 AND (source='slack-inbox' OR thread_key=?3) AND (?4 IS NOT NULL) AND {condition} ORDER BY {order} LIMIT {limit}");
                let mut query=c.prepare(&sql)?;let mut rows=query.query(params![signal.source,signal.conversation,signal.thread_key,signal.at])?;
                let mut remaining=budget.saturating_sub(header)*share/100;
                while remaining>0 {
                    let Some(row)=rows.next()? else{break};let id:String=row.get(0)?;if seen.contains(&id){continue;}
                    let author:String=row.get(1)?;let text:String=row.get(2)?;let at:f64=row.get(3)?;let thread:String=row.get(4)?;
                    let mut record=serde_json::json!({"messageId":id,"author":author,"at":at,"isAuthenticatedUser":owners.iter().any(|owner|owner.eq_ignore_ascii_case(&author)),"threadKey":(thread!="conversation").then_some(thread),"text":""});
                    let mut length=text.chars().count().min(remaining);
                    loop {
                        record["text"]=crate::recommendations::recent_text(&text,length).into();
                        let used=serde_json::to_string(&record)?.chars().count()+1;
                        if used<=remaining {remaining-=used;seen.insert(id.clone());messages.push((at,id,record));break;}
                        if length==0 {break;}
                        length=length.saturating_sub(used-remaining);
                    }
                }
            }
            messages.sort_by(|a,b|a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
            let (thread,conversation):(Vec<_>,Vec<_>)=messages.into_iter().map(|(_,_,record)|record).partition(|record|record["threadKey"].as_str()==Some(signal.thread_key.as_str()));
            context["threadMessages"]=thread.into();context["conversationMessages"]=conversation.into();Ok(context)
        })
    }

    pub fn inbox_item(&self, id: &str) -> Result<Option<InboxItem>> {
        let mut item=self.with(|c| {
            Ok(c.query_row("SELECT * FROM signals WHERE id = ?1", params![id], read_item)
                .optional()?)
        })?;
        if let Some(item)=&mut item {self.decorate_inbox(std::slice::from_mut(item),true)?;}Ok(item)
    }

    pub fn inbox(&self, limit: usize) -> Result<Vec<InboxItem>> {
        Ok(self.inbox_snapshot(limit)?.0)
    }

    // -- timeline --------------------------------------------------------

    pub fn add_entry(
        &self,
        agent_id: &str,
        at: f64,
        kind: EntryKind,
        text: &str,
        detail: &str,
        origin: &str,
    ) -> Result<Entry> {
        self.add_entry_full(agent_id, at, kind, text, detail, "", "", origin)
    }

    pub fn add_work_entry(
        &self,
        agent_id: &str,
        at: f64,
        text: &str,
        detail: &str,
        output: &str,
        item_id: &str,
    ) -> Result<Entry> {
        self.add_entry_full(
            agent_id,
            at,
            EntryKind::Worked,
            text,
            detail,
            output,
            item_id,
            "",
        )
    }

    /// A transport retry acknowledges the original submission without delivering it twice.
    pub fn accept_user_entry(&self, agent_id: &str, at: f64, text: &str, detail: &str, request_id: &str) -> Result<Option<Entry>> {
        self.with(|c| {
            let transaction = rusqlite::Transaction::new_unchecked(c, rusqlite::TransactionBehavior::Immediate)?;
            if !request_id.is_empty() && transaction.query_row(
                "SELECT EXISTS(SELECT 1 FROM entries WHERE agent_id=?1 AND item_id=?2 AND kind='you')",
                params![agent_id, request_id], |row| row.get::<_, bool>(0),
            )? { return Ok(None); }
            let entry = transaction.query_row(
                "INSERT INTO entries (agent_id, at, kind, text, detail, item_id)
                 VALUES (?1, ?2, 'you', ?3, ?4, ?5)
                 RETURNING id, agent_id, at, kind, text, detail, output, origin, reaction, slack_url, item_id",
                params![agent_id, at, text, detail, request_id], read_entry,
            )?;
            task_priorities::consume_quotes(&transaction,&entry)?;
            inbox_context::consume(&transaction,&entry.agent_id,entry.id,&entry.detail)?;
            transaction.commit()?;
            Ok(Some(entry))
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn add_entry_full(
        &self, agent_id: &str, at: f64, kind: EntryKind, text: &str,
        detail: &str, output: &str, item_id: &str, origin: &str,
    ) -> Result<Entry> {
        self.with(|c| Self::insert_entry(c, agent_id, at, kind, text, detail, output, item_id, origin))
    }

    #[allow(clippy::too_many_arguments)]
    fn insert_entry(
        c: &Connection, agent_id: &str, at: f64, kind: EntryKind, text: &str,
        detail: &str, output: &str, item_id: &str, origin: &str,
    ) -> Result<Entry> {
        c.execute(
            "INSERT INTO entries (agent_id, at, kind, text, detail, output, item_id, origin)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![agent_id, at, kind.as_str(), text, detail, output, item_id, origin],
        )?;
        Ok(Entry {
            request_id: if matches!(kind, EntryKind::You | EntryKind::Coordination) { item_id.to_string() } else { String::new() },
            id: c.last_insert_rowid(),
            agent_id: agent_id.to_string(),
            at,
            kind,
            text: text.to_string(),
            detail: detail.to_string(),
            output: output.to_string(),
            origin: origin.to_string(),
            slack_url: String::new(),
            reaction: String::new(),
        })
    }

    pub fn set_work_output(
        &self,
        agent_id: &str,
        item_id: &str,
        output: &str,
    ) -> Result<Option<Entry>> {
        self.with(|c| {
            let id = c
                .query_row(
                    "SELECT id FROM entries
                     WHERE agent_id = ?1 AND item_id = ?2 AND kind = 'worked'
                     ORDER BY id DESC LIMIT 1",
                    params![agent_id, item_id],
                    |row| row.get::<_, i64>(0),
                )
                .optional()?;
            let Some(id) = id else { return Ok(None) };
            c.execute("UPDATE entries SET output = ?2 WHERE id = ?1", params![id, output])?;
            Ok(c
                .query_row(
                    "SELECT id, agent_id, at, kind, text, detail, output, origin, reaction, slack_url, item_id
                     FROM entries WHERE id = ?1",
                    params![id],
                    read_entry,
                )
                .optional()?)
        })
    }

    pub fn copy_timeline(&self, from: &str, to: &str) -> Result<()> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            tx.execute(
                "INSERT INTO entries (agent_id, at, kind, text, detail, output, item_id, origin, reaction, reaction_sent, slack_url)
                 SELECT ?2, at, kind, text, detail, output, item_id, origin, reaction, reaction_sent, slack_url
                 FROM entries WHERE agent_id = ?1 ORDER BY id",
                params![from, to],
            )?;
            tx.execute("INSERT INTO pending_context(agent_id,ordinal,question,answer) SELECT ?2,ordinal,question,answer FROM pending_context WHERE agent_id=?1", params![from,to])?;
            tx.commit()?;
            Ok(())
        })
    }

    pub fn timeline_bytes(&self, agent: &str) -> Result<u64> {
        self.read(|c| Ok(c.query_row(
            "SELECT COALESCE(SUM(length(CAST(text AS BLOB)) + length(CAST(detail AS BLOB))
                + length(CAST(output AS BLOB)) + 256), 0) FROM entries WHERE agent_id = ?1",
            params![agent], |row| row.get(0),
        )?))
    }

    /// A fork retains the exact review references copied into its timeline.
    pub fn has_review(&self, agent_id: &str, review_id: &str) -> Result<bool> {
        self.read(|c| Ok(c.query_row(
            "SELECT EXISTS(SELECT 1 FROM entries WHERE agent_id = ?1 AND kind = 'review' AND detail = ?2)",
            params![agent_id, review_id], |row| row.get(0),
        )?))
    }

    /// The most recent line on an agent's timeline.
    pub fn timeline(&self, agent_id: &str, limit: usize) -> Result<Vec<Entry>> {
        self.timeline_before(agent_id, limit, None)
    }

    pub fn latest_entry_id(&self, agent: &str) -> Result<Option<i64>> {
        self.read(|c| Ok(c.query_row("SELECT MAX(id) FROM entries WHERE agent_id = ?1", [agent], |row| row.get(0))?))
    }

    /// Recent conversational context without materializing unrelated tool output.
    pub fn recent_messages(&self, agent: &str, limit: usize) -> Result<Vec<Entry>> {
        self.read(|c| {
            let mut query = c.prepare("SELECT id, agent_id, at, kind, text, detail, output, origin, reaction, slack_url, item_id FROM
                (SELECT * FROM entries WHERE agent_id = ?1 AND kind IN ('said', 'you', 'received') ORDER BY id DESC LIMIT ?2) ORDER BY id")?;
            let entries = query.query_map(params![agent, limit.min(20)], read_entry)?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(entries)
        })
    }

    /// Only the neighboring entries needed by a search preview.
    pub fn cited_entries(&self, ids: &[i64]) -> Result<Vec<Entry>> {
        anyhow::ensure!(!ids.is_empty() && ids.len() <= 10 && ids.iter().all(|id| *id > 0), "cite between one and ten entries");
        self.read(|c| {
            let mut query = c.prepare("SELECT id,agent_id,at,kind,text,detail,output,origin,reaction,slack_url,item_id FROM entries WHERE id IN (SELECT value FROM json_each(?1)) ORDER BY id")?;
            let entries = query.query_map([serde_json::to_string(ids)?], read_entry)?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(entries)
        })
    }

    pub fn timeline_context(&self, agent_id: &str, entry: i64) -> Result<Vec<Entry>> {
        self.read(|c| {
            let mut statement = c.prepare("SELECT id, agent_id, at, kind, text, detail, output, origin, reaction, slack_url, item_id FROM entries
                WHERE id IN (SELECT id FROM entries WHERE agent_id = ?1 AND id <= ?2 ORDER BY id DESC LIMIT 6)
                   OR id IN (SELECT id FROM entries WHERE agent_id = ?1 AND id > ?2 ORDER BY id LIMIT 6)
                ORDER BY id")?;
            let entries = statement.query_map(params![agent_id, entry], read_entry)?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(entries)
        })
    }

    pub fn timeline_before(&self, agent_id: &str, limit: usize, before: Option<i64>) -> Result<Vec<Entry>> {
        Ok(self.timeline_page(agent_id, limit, before, false)?.into_iter().map(|(entry, _)| entry).collect())
    }

    /// Keep folded tool output off the initial page without losing timeline entries.
    pub fn timeline_page(&self, agent_id: &str, limit: usize, before: Option<i64>, compact: bool) -> Result<Vec<(Entry, bool)>> {
        self.read(|c| {
            let mut stmt = c.prepare(
                "SELECT id, agent_id, at, kind, text, detail,
                        CASE WHEN ?4 AND kind = 'worked' THEN '' ELSE output END,
                        origin, reaction, slack_url, item_id,
                        ?4 AND kind = 'worked' AND length(output) > 0 FROM entries
                 WHERE agent_id = ?1 AND id < ?3 ORDER BY id DESC LIMIT ?2",
            )?;
            let mut out = Vec::new();
            for row in stmt.query_map(params![agent_id, limit as i64, before.unwrap_or(i64::MAX), compact], |row| Ok((read_entry(row)?, row.get(11)?)))? {
                out.push(row?);
            }
            out.reverse();
            Ok(out)
        })
    }

    pub fn tool_outputs(&self, agent_id: &str, first: i64, last: i64) -> Result<HashMap<i64, String>> {
        self.read(|c| {
            let mut stmt = c.prepare("SELECT id, output FROM entries WHERE agent_id = ?1 AND id BETWEEN ?2 AND ?3 AND kind = 'worked'")?;
            let outputs = stmt.query_map(params![agent_id, first, last], |row| Ok((row.get(0)?, row.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
            Ok(outputs)
        })
    }

    pub fn set_entry_slack_url(&self, id: i64, url: &str) -> Result<()> {
        self.with(|c| {
            c.execute("UPDATE entries SET slack_url = ?2 WHERE id = ?1", params![id, url])?;
            Ok(())
        })
    }

    pub fn message_entry(&self, agent_id: &str, kind: EntryKind, text: &str) -> Result<Option<Entry>> {
        self.with(|c| {
            Ok(c.query_row(
                "SELECT id, agent_id, at, kind, text, detail, output, origin, reaction, slack_url, item_id
                 FROM entries WHERE agent_id = ?1 AND kind = ?2 AND text = ?3 ORDER BY id DESC LIMIT 1",
                params![agent_id, kind.as_str(), text], read_entry,
            ).optional()?)
        })
    }

    /// The newest human-facing line for each agent. Tool work is deliberately
    /// excluded so fleet cards stay about the conversation.
    pub fn message_previews(&self) -> Result<HashMap<String, String>> {
        self.read(|c| {
            // Walk the covering agent index, then fetch only each latest message.
            // Reading every historical text here stalls all snapshot consumers.
            let mut stmt = c.prepare(
                "SELECT e.agent_id, e.text
                 FROM (SELECT DISTINCT agent_id FROM entries) owners
                 JOIN entries e ON e.id = (
                     SELECT id FROM entries WHERE agent_id = owners.agent_id
                     AND kind IN ('received', 'said', 'asked', 'you', 'coordination') AND text != ''
                     ORDER BY id DESC LIMIT 1
                 )",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
    }

    /// Search every timeline, collapsing rows copied through a fork into one
    /// result with a destination for each branch that contains it.
    /// How well a hit answers the words you typed.
    ///
    /// You are looking for the session where something was said, so a
    /// message outranks the output of a command that happened to print the
    /// same word, and a whole word outranks a fragment of a longer one. A
    /// hit counts once however often it repeats: a long log is not a better
    /// answer than a sentence.
    fn relevance(query: &str, group: &SearchGroup) -> i64 {
        let query = query.to_lowercase();
        let has = |hay: &str| i64::from(hay.to_lowercase().contains(&query));
        let whole = |hay: &str| {
            i64::from(
                hay.to_lowercase()
                    .split(|c: char| !c.is_alphanumeric())
                    .any(|word| word == query),
            )
        };
        let spoken = matches!(
            group.kind,
            EntryKind::You | EntryKind::Said | EntryKind::Asked | EntryKind::Received | EntryKind::Coordination
        );
        4 * whole(&group.text) + 2 * has(&group.text)
            + whole(&group.detail)
            + has(&group.detail)
            + has(&group.origin)
            + if spoken { 3 } else { 0 }
    }

    pub fn search(&self, query: &str, limit: usize) -> Result<Vec<SearchGroup>> {
        self.search_cancellable(query, limit, &SearchCancellation::default())
    }

    pub fn search_cancellable(&self, query: &str, limit: usize, cancellation: &SearchCancellation) -> Result<Vec<SearchGroup>> {
        let query = query.trim();
        if query.is_empty() {
            return Ok(vec![]);
        }
        // Trigrams constrain literal substrings of three characters or more.
        // Shorter queries still search every entry with the same semantics.
        let phrase = (query.chars().count() >= 3).then(|| format!("\"{}\"", query.replace('"', "\"\"")));
        let candidates = if phrase.is_some() {
            "s.id IN (SELECT rowid FROM entries_search WHERE entries_search MATCH ?2) AND"
        } else { "" };
        let started = std::time::Instant::now();
        // Interactive searches must not occupy the ordinary state-read connection.
        let reader = if self.reader.is_some() {
            let connection = Connection::open_with_flags(&self.path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            connection.pragma_update(None, "busy_timeout", 30_000)?;
            Some(Mutex::new(connection))
        } else { None };
        let result = Self::connection(reader.as_ref().unwrap_or(&self.conn), |c| {
            let _registration = cancellation.register(c)?;
            let mut graph: HashMap<String, HashSet<String>> = HashMap::new();
            let mut links = c.prepare(
                "SELECT agent_id, detail FROM entries WHERE kind = 'forked-from'",
            )?;
            for link in links.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })? {
                let (child, parent) = link?;
                graph.entry(child.clone()).or_default().insert(parent.clone());
                graph.entry(parent).or_default().insert(child);
            }

            let mut family = HashMap::new();
            for start in graph.keys() {
                if family.contains_key(start) {
                    continue;
                }
                let mut stack = vec![start.clone()];
                let mut members = HashSet::new();
                while let Some(agent) = stack.pop() {
                    if !members.insert(agent.clone()) {
                        continue;
                    }
                    stack.extend(graph.get(&agent).into_iter().flatten().cloned());
                }
                let id = members.iter().min().cloned().unwrap_or_default();
                for member in members {
                    family.insert(member, id.clone());
                }
            }

            let mut stmt = c.prepare(&format!(
                "SELECT s.id, s.agent_id, a.name, s.at, s.kind, s.text, s.detail, s.origin
                 FROM entry_search_content s INDEXED BY entry_search_recent JOIN agents a ON a.id = s.agent_id
                 WHERE {candidates} (instr(lower(s.text), lower(?1)) > 0
                    OR instr(lower(s.detail), lower(?1)) > 0
                    OR instr(lower(s.origin), lower(?1)) > 0)
                 ORDER BY s.at DESC, s.id DESC
                 LIMIT ?3",
            ))?;
            let rows = stmt.query_map(params![query, phrase, (limit * 20) as i64], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, f64>(3)?,
                    EntryKind::parse(&row.get::<_, String>(4)?),
                    row.get::<_, String>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, String>(7)?,
                ))
            })?;

            let mut groups: Vec<SearchGroup> = vec![];
            let mut grouped: HashMap<_, usize> = HashMap::new();
            for row in rows {
                anyhow::ensure!(!cancellation.is_cancelled(), "search cancelled");
                let (entry_id, agent_id, agent_name, at, kind, text, detail, origin) = row?;
                let key = (
                    family.get(&agent_id).unwrap_or(&agent_id).clone(),
                    at.to_bits(),
                    kind.as_str(),
                    text.clone(),
                    detail.clone(),
                    origin.clone(),
                );
                if let Some(index) = grouped.get(&key).copied() {
                    groups[index].destinations.push(SearchDestination {
                        agent_id,
                        agent_name,
                        entry_id,
                    });
                } else {
                    grouped.insert(key, groups.len());
                    groups.push(SearchGroup {
                        at,
                        kind,
                        text,
                        detail,
                        origin,
                        destinations: vec![SearchDestination {
                            agent_id,
                            agent_name,
                            entry_id,
                        }],
                    });
                }
            }
            // The best match first, not merely the newest: you are looking
            // for the session where something was said, and the words you
            // remember are the evidence for which one that is.
            // Stable sorting keeps the existing newest-first order for ties.
            groups.sort_by_cached_key(|group| std::cmp::Reverse(if cancellation.is_cancelled() { 0 } else { Self::relevance(query, group) }));
            anyhow::ensure!(!cancellation.is_cancelled(), "search cancelled");
            groups.truncate(limit);
            Ok(groups)
        });
        tracing::debug!(query_chars=query.chars().count(),cancelled=cancellation.is_cancelled(),elapsed_ms=started.elapsed().as_secs_f64()*1000.0,"session search finished");
        result
    }

    // -- side answers waiting to be folded in ----------------------------

    pub fn queue_context(
        &self,
        agent_id: &str,
        ordinal: &str,
        question: &str,
        answer: &str,
    ) -> Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO pending_context (agent_id, ordinal, question, answer)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT (agent_id, ordinal) DO UPDATE SET answer = excluded.answer",
                params![agent_id, ordinal, question, answer],
            )?;
            Ok(())
        })
    }

    /// Save an immutable import with its timeline link and optional pending delivery.
    pub fn add_merge_context(&self, target: &str, source: &str, title: &str, question: &str, context: &str, pending: bool) -> Result<Entry> {
        self.with(|c| {
            let transaction = c.unchecked_transaction()?;
            let key = crate::model::new_id("merge-context");
            transaction.execute("INSERT INTO kv (key, value) VALUES (?1, ?2)", params![key, serde_json::to_string(&(question, context))?])?;
            if pending {
                transaction.execute("INSERT INTO pending_context (agent_id, ordinal, question, answer) VALUES (?1, ?2, ?3, ?4)", params![target, key, question, context])?;
            }
            transaction.execute("INSERT INTO entries (agent_id, at, kind, text, detail, item_id) VALUES (?1, ?2, 'merged', ?3, ?4, ?5)",
                params![target, crate::model::now(), title, source, key])?;
            let entry = transaction.query_row("SELECT id, agent_id, at, kind, text, detail, output, origin, reaction, slack_url, item_id FROM entries WHERE id = ?1",
                params![transaction.last_insert_rowid()], read_entry)?;
            transaction.commit()?;
            Ok(entry)
        })
    }

    pub fn merged_context(&self, agent_id: &str, after: i64) -> Result<Vec<(String, String)>> {
        self.with(|c| {
            let mut statement = c.prepare("SELECT kv.value FROM entries e JOIN kv ON kv.key = e.item_id WHERE e.agent_id = ?1 AND e.kind = 'merged' AND e.id > ?2 ORDER BY e.id")?;
            let values = statement.query_map(params![agent_id, after], |row| row.get::<_, String>(0))?;
            values.map(|value| Ok(serde_json::from_str(&value?)?)).collect()
        })
    }

    pub fn pending_context(&self, agent_id: &str) -> Result<Vec<(i64, String, String)>> {
        self.with(|c| {
            let mut stmt = c.prepare(
                "SELECT id, question, answer FROM pending_context
                 WHERE agent_id = ?1 ORDER BY CAST(ordinal AS REAL), id",
            )?;
            let mut out = Vec::new();
            for row in stmt.query_map(params![agent_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })? {
                out.push(row?);
            }
            Ok(out)
        })
    }

    pub fn clear_context(&self, ids: &[i64]) -> Result<()> {
        self.with(|c| {
            for id in ids {
                c.execute("DELETE FROM pending_context WHERE id = ?1", params![id])?;
            }
            Ok(())
        })
    }

    // -- tags ------------------------------------------------------------

    pub fn tags(&self, agent_id: &str) -> Result<Vec<String>> {
        self.with(|c| {
            let mut statement =
                c.prepare("SELECT tag FROM tags WHERE agent_id = ?1 ORDER BY tag")?;
            let tags = statement
                .query_map(params![agent_id], |row| row.get(0))?
                .collect::<rusqlite::Result<Vec<String>>>()?;
            Ok(tags)
        })
    }

    /// Every tagged session's tags, for drawing a board in one read.
    pub fn all_tags(&self) -> Result<HashMap<String, Vec<String>>> {
        self.with(|c| {
            let mut statement = c.prepare("SELECT agent_id, tag FROM tags ORDER BY agent_id, tag")?;
            let mut out: HashMap<String, Vec<String>> = HashMap::new();
            for row in statement.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })? {
                let (agent, tag) = row?;
                out.entry(agent).or_default().push(tag);
            }
            Ok(out)
        })
    }

    /// Replace a session's tags with exactly these. The caller has already
    /// normalised them; see [`crate::tags::change`].
    pub fn set_tags(&self, agent_id: &str, tags: &[String]) -> Result<()> {
        self.with(|c| {
            let transaction = c.unchecked_transaction()?;
            transaction.execute("DELETE FROM tags WHERE agent_id = ?1", params![agent_id])?;
            for tag in tags {
                transaction.execute(
                    "INSERT OR IGNORE INTO tags (agent_id, tag) VALUES (?1, ?2)",
                    params![agent_id, tag],
                )?;
            }
            transaction.commit()?;
            Ok(())
        })
    }

    pub fn recommendation(&self, domain: &str, owner: &str, context: &serde_json::Value, offered: &serde_json::Value, revision: i64) -> Result<i64> {
        self.with(|c| {
            c.execute("INSERT INTO recommendations (domain, owner, context, offered, prompt_revision) VALUES (?1, ?2, ?3, ?4, ?5)", params![domain, owner, context.to_string(), offered.to_string(), revision])?;
            Ok(c.last_insert_rowid())
        })
    }

    pub fn show_recommendation(&self, id: i64) -> Result<Option<String>> {
        self.with(|c| {
            c.execute("UPDATE recommendations SET shown = 1 WHERE id = ?1", [id])?;
            Ok(c.query_row("SELECT domain FROM recommendations WHERE id = ?1", [id], |r| r.get(0)).optional()?)
        })
    }

    pub fn choose_recommendation(&self, id: i64, owner: &str, actual: &serde_json::Value) -> Result<bool> {
        self.with(|c| Ok(c.execute("UPDATE recommendations SET actual = ?3 WHERE id = ?1 AND owner = ?2 AND actual IS NULL", params![id, owner, actual.to_string()])? > 0))
    }

    pub fn recommendation_stats(&self) -> Result<HashMap<String, crate::recommendations::FeedbackStats>> {
        self.read(|c| {
            let mut query = c.prepare("SELECT domain,offered,actual FROM recommendations WHERE shown=1 AND actual IS NOT NULL")?;
            let rows = query.query_map([], |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?)))?;
            let mut stats = HashMap::<String, crate::recommendations::FeedbackStats>::new();
            for row in rows {
                let (domain,offered,actual) = row?;
                let actual:serde_json::Value = serde_json::from_str(&actual)?;
                let matched = if domain == crate::recommendations::NEXT {
                    actual["selected"].as_u64().is_some()
                } else {
                    let offered:serde_json::Value = serde_json::from_str(&offered)?;
                    let destinations = |value:&serde_json::Value| value["agentIds"].as_array().map(|ids| ids.iter().filter_map(|id|id.as_str()).map(str::to_owned).collect::<std::collections::BTreeSet<_>>()).unwrap_or_default();
                    offered["action"] == actual["action"] && (offered["action"] != "existing" || destinations(&offered) == destinations(&actual))
                };
                let item = stats.entry(domain).or_default();
                item.decisions += 1; item.matched += usize::from(matched);
            }
            Ok(stats)
        })
    }

    pub fn recommendation_guidance(&self, domain: &str) -> Result<crate::recommendations::Guidance> {
        self.with(|c| Ok(c.query_row("SELECT revision, guidance FROM recommendation_prompts WHERE domain = ?1 ORDER BY revision DESC LIMIT 1", [domain], |r| Ok(crate::recommendations::Guidance {revision:r.get(0)?, guidance:r.get(1)?})).optional()?.unwrap_or(crate::recommendations::Guidance {revision:0, guidance:String::new()})))
    }

    pub fn recommendation_feedback(&self, domain: &str) -> Result<Vec<crate::recommendations::Feedback>> {
        self.with(|c| {
            let mut statement = c.prepare("SELECT id, context, offered, actual FROM recommendations WHERE domain = ?1 AND shown = 1 AND actual IS NOT NULL AND trained_revision IS NULL ORDER BY id LIMIT 8")?;
            let rows = statement.query_map([domain], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            rows.into_iter().map(|(id,context,offered,actual)| Ok(crate::recommendations::Feedback {id,context:serde_json::from_str(&context)?,offered:serde_json::from_str(&offered)?,actual:serde_json::from_str(&actual)?})).collect()
        })
    }

    pub fn save_recommendation_guidance(&self, domain: &str, previous: i64, guidance: &str, feedback: &[crate::recommendations::Feedback]) -> Result<()> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let current: i64 = tx.query_row("SELECT COALESCE(MAX(revision),0) FROM recommendation_prompts WHERE domain = ?1", [domain], |r| r.get(0))?;
            anyhow::ensure!(current == previous, "recommendation guidance changed");
            let revision = previous + 1;
            tx.execute("INSERT INTO recommendation_prompts VALUES (?1, ?2, ?3, ?4)", params![domain,revision,guidance,crate::model::now()])?;
            for item in feedback { tx.execute("UPDATE recommendations SET trained_revision = ?2 WHERE id = ?1 AND domain = ?3 AND trained_revision IS NULL", params![item.id,revision,domain])?; }
            tx.commit()?;
            Ok(())
        })
    }

    // -- boards ----------------------------------------------------------

    /// Boards in the order they were made, which is the order of the tabs.
    pub fn boards(&self) -> Result<Vec<Board>> {
        self.with(|c| {
            let mut statement = c.prepare("SELECT spec FROM boards ORDER BY created_at, id")?;
            let specs = statement
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            // A board that no longer parses is skipped rather than taking
            // every other board down with it.
            Ok(specs
                .iter()
                .filter_map(|spec| serde_json::from_str(spec).ok())
                .collect())
        })
    }

    pub fn board(&self, id: &str) -> Result<Option<Board>> {
        Ok(self.boards()?.into_iter().find(|board| board.id == id))
    }

    pub fn save_board(&self, board: &Board) -> Result<()> {
        let spec = serde_json::to_string(board)?;
        self.with(|c| {
            c.execute(
                "INSERT INTO boards (id, spec, created_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(id) DO UPDATE SET spec = excluded.spec",
                params![board.id, spec, board.created_at],
            )?;
            Ok(())
        })
    }

    pub fn delete_board(&self, id: &str) -> Result<()> {
        self.with(|c| {
            anyhow::ensure!(
                c.execute("DELETE FROM boards WHERE id = ?1", params![id])? == 1,
                "no such board"
            );
            Ok(())
        })
    }

    // -- scratch ---------------------------------------------------------

    pub fn client_failures(&self) -> Result<Vec<serde_json::Value>> {
        self.read(|c| {
            let mut statement = c.prepare("SELECT value FROM kv WHERE key GLOB 'client-failure:*' ORDER BY json_extract(value, '$.at') DESC LIMIT 100")?;
            let values = statement.query_map([], |row| row.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
            values.into_iter().map(|value| Ok(serde_json::from_str(&value)?)).collect()
        })
    }

    pub fn has_human_message(&self,agent:&str)->Result<bool> {
        self.read(|c|Ok(c.query_row("SELECT EXISTS(SELECT 1 FROM entries WHERE agent_id=?1 AND kind IN ('you','received'))",[agent],|row|row.get(0))?))
    }
    pub fn last_human_entry(&self, agent: &str) -> Result<i64> {
        self.read(|c| Ok(c.query_row("SELECT COALESCE(MAX(id),0) FROM entries WHERE agent_id=?1 AND kind IN ('you','received')", [agent], |row| row.get(0))?))
    }
    pub fn last_focus_wake(&self) -> Result<Option<f64>> {
        self.read(|c|Ok(c.query_row("SELECT MAX(CAST(substr(key,12) AS REAL)) FROM kv WHERE key GLOB 'focus-wake:*'",[],|row|row.get(0))?))
    }
    pub fn enqueue_focus_message(&self,id:&str,sender:&str,target:&str,text:&str,urgent:bool,title:Option<&str>)->Result<Option<Entry>> {
        self.with(|c|{
            let tx=c.unchecked_transaction()?;
            let inserted=tx.execute("INSERT OR IGNORE INTO focus_messages(id,sender,target,text,urgent,title) VALUES (?1,?2,?3,?4,?5,?6)",params![id,sender,target,text,urgent,title])? > 0;
            let same=tx.query_row("SELECT sender=?2 AND target=?3 AND text=?4 AND urgent=?5 AND title IS ?6 FROM focus_messages WHERE id=?1",params![id,sender,target,text,urgent,title],|row|row.get::<_,bool>(0))?;
            anyhow::ensure!(same,"requestId was already used for another message");
            if inserted {if let Some(title)=title {tx.execute("UPDATE agents SET name=?2 WHERE id=?1 AND NOT EXISTS(SELECT 1 FROM kv WHERE key='manual-title:'||?1)",params![target,title])?;}}
            let entry=if inserted {Some(tx.query_row("INSERT INTO entries(agent_id,at,kind,text,item_id,origin) VALUES(?1,?2,'coordination',?3,?4,?5) RETURNING id,agent_id,at,kind,text,detail,output,origin,reaction,slack_url,item_id",params![target,crate::model::now(),text,id,sender],read_entry)?)} else {None};
            tx.commit()?;Ok(entry)
        })
    }
    pub fn pending_focus_messages(&self)->Result<Vec<FocusMessage>> {
        self.read(|c|{let mut q=c.prepare("SELECT id,sender,target,text,urgent FROM focus_messages WHERE accepted=0 ORDER BY rowid")?;
            let rows=q.query_map([],|row|Ok(FocusMessage{id:row.get(0)?,sender:row.get(1)?,target:row.get(2)?,text:row.get(3)?,urgent:row.get(4)?}))?.collect::<rusqlite::Result<Vec<_>>>()?;Ok(rows)})
    }
    /// Queue-time versions come from immutable entry order, not message claims.
    pub fn focus_message_context(&self, id: &str) -> Result<Option<serde_json::Value>> {
        self.read(|c| {
            let queued = c.query_row("SELECT e.id,e.at,m.sender,m.target,m.text,m.urgent,m.title FROM focus_messages m JOIN entries e ON e.item_id=m.id AND e.agent_id=m.target AND e.origin=m.sender AND e.kind='coordination' WHERE m.id=?1", [id], |row| Ok((row.get::<_,i64>(0)?,row.get::<_,f64>(1)?,row.get::<_,String>(2)?,row.get::<_,String>(3)?,row.get::<_,String>(4)?,row.get::<_,bool>(5)?,row.get::<_,Option<String>>(6)?))).optional()?;
            let Some((entry,at,sender,target,text,urgent,title)) = queued else {return Ok(None)};
            let version = |agent: &str| -> Result<serde_json::Value> {
                let human = |before: i64| -> Result<i64> {Ok(c.query_row("SELECT COALESCE(MAX(id),0) FROM entries WHERE agent_id=?1 AND id<?2 AND kind IN ('you','received')",params![agent,before],|row|row.get(0))?)};
                let prior = human(entry)?;
                let current = human(i64::MAX)?;
                Ok(serde_json::json!({"agentId":agent,"humanEntryAtQueue":prior,"humanEntryNow":current,"humanContextAdvanced":current>prior}))
            };
            let mut context=serde_json::json!({"requestId":id,"queuedEntryId":entry,"queuedAt":at,"source":version(&sender)?,"recipient":version(&target)?,"authority":"internal_context_only"});
            if let Some((payload,receipt))=c.query_row("SELECT payload,receipt FROM native_work_operations WHERE id=?1 AND actor=?2",params![id,sender],|row|Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?))).optional()? {
                let payload:serde_json::Value=serde_json::from_str(&payload)?;let receipt:serde_json::Value=serde_json::from_str(&receipt)?;
                let delegation=&payload["arguments"]["delegation"];
                let title_matches=delegation["title"].as_str().map(str::trim)==title.as_deref();
                if payload["tool"]=="track_and_delegate" && delegation["targetId"]==target && delegation["text"]==text && delegation["urgent"].as_bool().unwrap_or(false)==urgent && title_matches && receipt["tracking"]["status"]=="saved" {
                    let mut tracking=serde_json::json!({"taskId":receipt["tracking"]["task"]["id"]});
                    if let Some(source)=payload["arguments"].get("source") {tracking["source"]=source.clone();}
                    context["tracking"]=tracking;
                }
            }
            Ok(Some(context))
        })
    }
    pub fn begin_focus_steering(&self,id:&str,session:&str,turn:&str)->Result<bool> {
        let data=serde_json::json!({"state":"unconfirmed","threadId":session,"turnId":turn,"reason":"Runtime acceptance is unconfirmed; inspect evidence before retrying. This request is not automatically replayed."});
        self.with(|c|Ok(c.execute("INSERT OR IGNORE INTO kv(key,value) SELECT ?1,?2 WHERE EXISTS(SELECT 1 FROM focus_messages WHERE id=?3 AND urgent=1 AND accepted=0)",params![format!("focus-steering:{id}"),data.to_string(),id])?==1))
    }

    pub fn confirm_focus_steering(&self,id:&str)->Result<()> {
        self.with(|c| {let tx=c.unchecked_transaction()?;
            tx.execute("UPDATE kv SET value=json_set(value,'$.state','steered','$.reason','Runtime accepted internal context for the active turn') WHERE key=?1",[format!("focus-steering:{id}")])?;
            tx.execute("INSERT OR REPLACE INTO kv(key,value) VALUES(?1,'steered')",[format!("focus-delivered:{id}")])?;
            tx.execute("UPDATE focus_messages SET accepted=1 WHERE id=?1",[id])?;tx.commit()?;Ok(())})
    }

    /// Delivery status is meaningful only for the immutable, fully matching request.
    pub fn verify_focus_message(&self,id:&str,sender:&str,target:&str,text:&str,urgent:bool,title:Option<&str>)->Result<()> {
        self.read(|c| {
            let matches=c.query_row("SELECT sender=?2 AND target=?3 AND text=?4 AND urgent=?5 AND title IS ?6 FROM focus_messages WHERE id=?1",params![id,sender,target,text,urgent,title],|row|row.get::<_,bool>(0)).optional()?;
            anyhow::ensure!(matches==Some(true),"saved delivery does not match the operation sender and payload");
            Ok(())
        })
    }

    pub fn focus_message_delivery(&self,id:&str)->Result<serde_json::Value> {
        self.read(|c| {let (accepted,urgent):(bool,bool)=c.query_row("SELECT accepted OR EXISTS(SELECT 1 FROM kv WHERE key='focus-delivered:'||id),urgent FROM focus_messages WHERE id=?1",[id],|r|Ok((r.get(0)?,r.get(1)?)))?;
            let steering:Option<String>=c.query_row("SELECT value FROM kv WHERE key=?1",[format!("focus-steering:{id}")],|r|r.get(0)).optional()?;
            let mut delivery=steering.map(|s|serde_json::from_str::<serde_json::Value>(&s)).transpose()?.unwrap_or_else(||serde_json::json!({"state":if accepted {"accepted"}else{"queued"}}));
            delivery["urgent"]=serde_json::json!(urgent);Ok(delivery)})
    }

    pub fn finish_focus_message(&self,id:&str)->Result<()> {self.with(|c|{c.execute("UPDATE focus_messages SET accepted=1 WHERE id=?1",[id])?;Ok(())})}

    pub fn agent_tool_token(&self, agent: &str) -> Result<String> {
        self.with(|c| {
            let key=format!("agent-tool-token:{agent}");
            c.execute("INSERT OR IGNORE INTO kv(key,value) VALUES(?1,?2)", params![key,uuid::Uuid::new_v4().to_string()])?;
            Ok(c.query_row("SELECT value FROM kv WHERE key=?1",[key],|row|row.get(0))?)
        })
    }

    pub fn get(&self, key: &str) -> Result<Option<String>> {
        self.read(|c| {
            Ok(c.query_row("SELECT value FROM kv WHERE key = ?1", params![key], |r| r.get(0))
                .optional()?)
        })
    }

    pub fn review_refs(&self) -> Result<HashMap<String, Vec<String>>> {
        self.read(|c| {
            let mut statement = c.prepare("SELECT json_extract(value, '$.agentId'), json_extract(value, '$.id') FROM kv
                WHERE key GLOB 'review:*' AND json_type(value, '$.agentId') = 'text' AND json_type(value, '$.id') = 'text' ORDER BY rowid DESC")?;
            let mut reviews: HashMap<String, Vec<String>> = HashMap::new();
            for row in statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))? {
                let (agent, id) = row?;
                reviews.entry(agent).or_default().push(id);
            }
            Ok(reviews)
        })
    }

    /// Last accepted revision of this publication target, across conversations.
    pub fn last_approved_review(&self, repository: &str, remote: &str, branch: &str, base: &str) -> Result<Option<String>> {
        self.read(|c| Ok(c.query_row(
            "SELECT value FROM kv WHERE key GLOB 'review:*'
             AND json_extract(value, '$.approvedAt') IS NOT NULL
             AND json_extract(value, '$.snapshot.repository') = ?1
             AND json_extract(value, '$.snapshot.remoteUrl') = ?2
             AND json_extract(value, '$.snapshot.branch') = ?3
             AND json_extract(value, '$.snapshot.baseRef') = ?4
             ORDER BY json_extract(value, '$.approvedAt') DESC LIMIT 1",
            params![repository, remote, branch, base], |row| row.get(0),
        ).optional()?))
    }

    /// Capture a proposal and its conversation card atomically.
    pub fn add_review(&self, agent_id: &str, id: &str, title: &str, data: &str) -> Result<Entry> {
        self.with(|c| {
            let transaction = c.unchecked_transaction()?;
            transaction.execute("INSERT INTO kv (key, value) VALUES (?1, ?2)", params![format!("review:{id}"), data])?;
            transaction.execute("INSERT INTO entries (agent_id, at, kind, text, detail) VALUES (?1, ?2, 'review', ?3, ?4)",
                params![agent_id, crate::model::now(), title, id])?;
            let entry = transaction.query_row("SELECT id, agent_id, at, kind, text, detail, output, origin, reaction, slack_url, item_id FROM entries WHERE id = ?1",
                params![transaction.last_insert_rowid()], read_entry)?;
            transaction.commit()?;
            Ok(entry)
        })
    }

    /// Feedback, its human entry and local delivery are committed together.
    pub fn record_review_feedback(&self, id:&str, before:&str, after:&str, agent:&str, request:&str, message:(&str,&str)) -> Result<Option<Entry>> {
        self.with(|c| {
            let tx=c.unchecked_transaction()?;
            let existing=tx.query_row("SELECT id,agent_id,at,kind,text,detail,output,origin,reaction,slack_url,item_id FROM entries WHERE agent_id=?1 AND item_id=?2 AND kind='you'",params![agent,request],read_entry).optional()?;
            if let Some(entry)=existing {
                anyhow::ensure!(entry.text==message.0&&entry.detail==message.1,"requestId already belongs to different feedback");
                return Ok(None);
            }
            let decision=task_priorities::review_states(&tx,true)?.get(id).and_then(|state|state.state.decision_revision.clone()).map(|revision|DecisionReference{id:id.into(),revision});
            anyhow::ensure!(tx.execute("UPDATE kv SET value=?3 WHERE key=?1 AND value=?2",params![format!("review:{id}"),before,after])?==1,"Review changed; refresh and retry your feedback");
            let entry=tx.query_row("INSERT INTO entries(agent_id,at,kind,text,detail,item_id) VALUES(?1,?2,'you',?3,?4,?5) RETURNING id,agent_id,at,kind,text,detail,output,origin,reaction,slack_url,item_id",params![agent,crate::model::now(),message.0,message.1,request],read_entry)?;
            if let Some(reference)=decision {task_priorities::consume_decision(&tx,&entry,&reference)?;}
            let epoch:Option<String>=tx.query_row("SELECT value FROM kv WHERE key=?1",[format!("quiet-stop:{agent}")],|row|row.get(0)).optional()?;
            tx.execute("INSERT INTO kv(key,value) VALUES(?1,?2)",params![format!("review-feedback-pending:{request}"),serde_json::to_string(&(&entry,epoch))?])?;
            tx.commit()?;Ok(Some(entry))
        })
    }

    pub fn finish_review_feedback(&self,request:&str)->Result<()> {
        self.with(|c| {c.execute("DELETE FROM kv WHERE key=?1 AND EXISTS(SELECT 1 FROM kv WHERE key=?2)",params![format!("review-feedback-pending:{request}"),format!("review-feedback-receipt:{request}")])?;Ok(())})
    }

    /// Only one request may claim a revision's approval notification.
    pub fn replace_value(&self, key: &str, before: &str, after: &str) -> Result<bool> {
        self.with(|c| Ok(c.execute("UPDATE kv SET value = ?3 WHERE key = ?1 AND value = ?2", params![key, before, after])? == 1))
    }

    pub fn values_with_prefix(&self, prefix: &str) -> Result<Vec<String>> {
        self.read(|c| {
            let mut query = c.prepare("SELECT value FROM kv WHERE substr(key, 1, length(?1)) = ?1 ORDER BY key")?;
            let values = query.query_map([prefix], |row| row.get(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(values)
        })
    }

    pub fn set(&self, key: &str, value: &str) -> Result<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO kv VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = ?2",
                params![key, value],
            )?;
            Ok(())
        })
    }
}

fn read_agent(row: &Row<'_>) -> rusqlite::Result<Agent> {
    Ok(Agent {
        id: row.get("id")?,
        name: row.get("name")?,
        backend: Backend::parse(&row.get::<_, String>("backend")?).unwrap_or(Backend::Codex),
        model: row.get("model")?,
        session_id: row.get("session_id")?,
        cwd: row.get("cwd")?,
        status: AgentStatus::parse(&row.get::<_, String>("status")?),
        activity: row.get("activity")?,
        permalink: row.get("permalink")?,
        last_activity: row.get("last_activity")?,
        updated_at: row.get("updated_at")?,
        stall_reason: row.get("stall_reason")?,
        stall_alerted: row.get::<_, i64>("stall_alerted")? != 0,
        pinned: row.get::<_, i64>("pinned")? != 0,
    })
}

fn read_item(row: &Row<'_>) -> rusqlite::Result<InboxItem> {
    let attachments: Vec<Attachment> =
        serde_json::from_str(&row.get::<_, String>("attachments")?).unwrap_or_default();
    let agent_ids: Vec<String> =
        serde_json::from_str(&row.get::<_, String>("agent_ids")?).unwrap_or_default();
    Ok(InboxItem {
        revision:row.get("revision")?,context_revision:0,review:None,destination:None,group:None,context_submission:None,
        display: None,
        signal: Signal {
            id: row.get("id")?,
            source: row.get("source")?,
            conversation: row.get("conversation")?,
            thread_key: row.get("thread_key")?,
            external_id: row.get("external_id")?,
            author: row.get("author")?,
            label: row.get("label")?,
            text: row.get("text")?,
            attachments,
            at: row.get("at")?,
            root: row.get::<_, i64>("root")? != 0,
        },
        state: InboxState::parse(&row.get::<_, String>("state")?),
        outcome: row.get("outcome")?,
        agent_ids,
        suggested: None,
        recommendation: None,
        source_url: None,
    })
}

fn read_entry(row: &Row<'_>) -> rusqlite::Result<Entry> {
    Ok(Entry {
        request_id: if matches!(row.get::<_, String>(3)?.as_str(), "you" | "coordination") { row.get(10)? } else { String::new() },
        id: row.get(0)?,
        agent_id: row.get(1)?,
        at: row.get(2)?,
        kind: EntryKind::parse(&row.get::<_, String>(3)?),
        text: row.get(4)?,
        detail: row.get(5)?,
        output: row.get(6)?,
        origin: row.get(7)?,
        reaction: row.get(8)?,
        slack_url: row.get(9)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::now;

    // A stalled writer is released even if the runtime under test is starved.
    fn hold_writer(store: std::sync::Arc<Store>) -> (std::sync::mpsc::Sender<()>, std::thread::JoinHandle<bool>) {
        let (ready, started) = std::sync::mpsc::channel();
        let (release, held) = std::sync::mpsc::channel();
        let holder = std::thread::spawn(move || store.with(|_| {
            ready.send(()).unwrap();
            Ok(held.recv_timeout(std::time::Duration::from_secs(1)).is_err())
        }).unwrap());
        started.recv().unwrap();
        (release, holder)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn contended_database_calls_leave_async_workers_available() {
        use std::sync::{Arc, atomic::{AtomicUsize, Ordering}};
        let store = Arc::new(Store::in_memory().unwrap());
        let (release, holder) = hold_writer(store.clone());
        let started = Arc::new(AtomicUsize::new(0));
        let mut readers = Vec::new();
        for _ in 0..2 {
            let store = store.clone();
            let started = started.clone();
            readers.push(tokio::spawn(async move {
                started.fetch_add(1, Ordering::SeqCst);
                store.tasks().unwrap()
            }));
        }
        while started.load(Ordering::SeqCst) < 2 { tokio::task::yield_now().await; }
        // This stands in for a health request that does not use the database.
        tokio::spawn(async {}).await.unwrap();
        let _ = release.send(());
        let rescued = holder.join().unwrap();
        for reader in readers { reader.await.unwrap(); }
        assert!(!rescued, "Database contention starved an unrelated async request");
    }

    #[test]
    fn splitting_routing_settings_preserves_the_old_value_only_once() {
        for mode in ["ask", "auto"] {
            let conn = Connection::open_in_memory().unwrap();
            conn.execute_batch(SCHEMA).unwrap();
            conn.execute("INSERT INTO kv (key, value) VALUES ('mode', ?1)", [mode]).unwrap();
            migrate(&conn).unwrap();
            let next = || conn.query_row("SELECT value FROM kv WHERE key = 'next-action-mode'", [], |row| row.get::<_, String>(0)).unwrap();
            assert_eq!(next(), mode);
            assert_eq!(conn.query_row("SELECT value FROM kv WHERE key = 'next-action-suggestions'", [], |row| row.get::<_, String>(0)).unwrap(), "true");
            conn.execute("UPDATE kv SET value = 'false' WHERE key = 'next-action-suggestions'", []).unwrap();
            conn.execute("UPDATE kv SET value = ?1 WHERE key = 'mode'", [if mode == "auto" { "ask" } else { "auto" }]).unwrap();
            migrate(&conn).unwrap();
            assert_eq!(next(), mode);
            assert_eq!(conn.query_row("SELECT value FROM kv WHERE key = 'next-action-suggestions'", [], |row| row.get::<_, String>(0)).unwrap(), "false");
        }
    }

    #[test]
    fn review_catalog_includes_all_owners_and_survives_reopen() {
        let path = std::env::temp_dir().join(format!("oxroute-{}.sqlite3", uuid::Uuid::new_v4()));
        let store = Store::open(&path).unwrap();
        for (agent, id) in [("first", "older"), ("first", "newer"), ("unopened", "other")] {
            store.add_review(agent, id, "Change", &serde_json::json!({"id":id,"agentId":agent}).to_string()).unwrap();
        }
        drop(store);
        let store = Store::open(&path).unwrap();
        let refs = store.review_refs().unwrap();
        assert_eq!(refs["first"], vec!["newer", "older"]);
        assert_eq!(refs["unopened"], vec!["other"]);
        drop(store);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn preview_and_review_metadata_reads_do_not_wait_for_the_writer_connection() {
        let path = std::env::temp_dir().join(format!("oxroute-{}.sqlite3", uuid::Uuid::new_v4()));
        let store = std::sync::Arc::new(Store::open(&path).unwrap());
        store.set("metadata", "committed snapshot").unwrap();
        store.add_entry("conversation", 1.0, EntryKind::Said, "Latest answer", "", "").unwrap();
        let (release, holder) = hold_writer(store.clone());
        let value = store.get("metadata").unwrap();
        assert!(!store.has_review("absent", "absent").unwrap());
        assert_eq!(store.message_previews().unwrap().get("conversation").map(String::as_str), Some("Latest answer"));
        let _ = release.send(());
        let rescued = holder.join().unwrap();
        assert_eq!(value.as_deref(), Some("committed snapshot"));
        assert!(!rescued, "Metadata reads waited for a contended writer");
        drop(store);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn merged_context_survives_delivery_forking_and_reopening() {
        let path = std::env::temp_dir().join(format!("{}.sqlite3", crate::model::new_id("merge-store")));
        {
            let store = Store::open(&path).unwrap();
            store.add_merge_context("target", "source", "Context imported", "Compare options", "The comparison", true).unwrap();
            let ids = store.pending_context("target").unwrap().iter().map(|(id, _, _)| *id).collect::<Vec<_>>();
            store.clear_context(&ids).unwrap();
            store.copy_timeline("target", "fork").unwrap();
        }
        let store = Store::open(&path).unwrap();
        assert!(store.pending_context("target").unwrap().is_empty());
        for id in ["target", "fork"] {
            assert_eq!(store.merged_context(id, 0).unwrap(), vec![("Compare options".into(), "The comparison".into())]);
        }
        drop(store);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn review_migration_removes_patch_content_and_preserves_metadata() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(SCHEMA).unwrap();
        let review = serde_json::json!({ "approvedAt": 1, "snapshot": {
            "headCommit": "revision", "files": [{ "path": "example", "patch": "content" }]
        }});
        conn.execute("INSERT INTO kv VALUES ('review:example', ?1)", [review.to_string()]).unwrap();
        conn.execute("INSERT INTO kv VALUES ('unrelated', ?1)", [review.to_string()]).unwrap();
        migrate(&conn).unwrap();
        let saved: String = conn.query_row("SELECT value FROM kv WHERE key = 'review:example'", [], |r| r.get(0)).unwrap();
        let mut expected = review.clone();
        expected["snapshot"].as_object_mut().unwrap().remove("files");
        assert_eq!(serde_json::from_str::<serde_json::Value>(&saved).unwrap(), expected);
        let untouched: String = conn.query_row("SELECT value FROM kv WHERE key = 'unrelated'", [], |r| r.get(0)).unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&untouched).unwrap(), review);
        migrate(&conn).unwrap();
    }

    #[test]
    fn slack_recovery_migrates_existing_roots_and_checkpoints_once() {
        for grouping in ["conversation","123.000001"] {
            let conn=Connection::open_in_memory().unwrap();conn.execute_batch(SCHEMA).unwrap();
            conn.execute("INSERT INTO inbox_messages VALUES ('slack-inbox','team:owner:channel','123.000001',?1,'sender','Original context',123.0)",[grouping]).unwrap();
            conn.execute("INSERT INTO kv VALUES ('inbox-thread-cursor:team:owner:channel:123.000001','124.000002')",[]).unwrap();
            conn.execute("ALTER TABLE signals DROP COLUMN revision",[]).unwrap();
            migrate(&conn).unwrap();migrate(&conn).unwrap();
            let (count,checkpoint):(i64,String)=conn.query_row("SELECT COUNT(*),MIN(checkpoint) FROM slack_threads",[],|row|Ok((row.get(0)?,row.get(1)?))).unwrap();
            assert_eq!(count,1);assert_eq!(checkpoint,"124.000002");
            conn.execute("INSERT INTO signals(id,source,conversation,thread_key,external_id,at,revision) VALUES ('item','slack-inbox','team:owner:channel','thread','external',1,0)",[]).unwrap();
        }
    }

    #[test]
    fn routing_advice_cannot_overwrite_a_newer_thread_revision_even_after_text_reverts() {
        for source in [crate::inbox::OUTLOOK,crate::inbox::SLACK] {
            let store=Store::in_memory().unwrap();
            store.set("inbox-dm:workspace:direct","1").unwrap();
            let mut signal=Signal {id:crate::model::new_id("sig"),source:source.into(),conversation:"workspace:owner:direct".into(),thread_key:"thread".into(),external_id:"message".into(),author:"sender".into(),label:"Subject".into(),text:"Initial context".into(),attachments:vec![],at:1.0,root:true};
            store.import_inbox(&signal,"").unwrap();let (item,revision)=store.inbox_version(&signal.id).unwrap().unwrap();
            signal.text="Updated context".into();store.import_inbox(&signal,"").unwrap();
            signal.text=if source==crate::inbox::SLACK {item.signal.text.clone()}else{item.signal.text.strip_prefix("sender: ").unwrap().into()};store.import_inbox(&signal,"").unwrap();
            let choice=crate::recommendations::RoutePrediction {evidence_message_ids:vec![],attention:"response_needed".into(),action:"spawn".into(),agent_ids:vec![],reason:"New work".into()};
            assert!(store.save_routing_advice(&signal.id,revision,&serde_json::json!({}),choice.clone(),0).unwrap().is_none());
            let (current_item,current)=store.inbox_version(&signal.id).unwrap().unwrap();assert!(current>revision);
            assert!(store.save_routing_advice(&signal.id,current,&serde_json::json!({"contextRevision":current_item.context_revision}),choice,0).unwrap().is_some());
        }
    }

    #[test]
    fn recommendation_statistics_count_only_presented_choices_per_domain() {
        let store = Store::in_memory().unwrap();
        let next = crate::recommendations::NEXT;
        let routing = crate::recommendations::ROUTING;
        for (domain, offered, actual, shown) in [
            (next, serde_json::json!([]), serde_json::json!({"selected":0}), true),
            (next, serde_json::json!([]), serde_json::json!({"selected":null}), true),
            (next, serde_json::json!([]), serde_json::json!({"selected":0}), false),
            (routing, serde_json::json!({"action":"existing","agentIds":["a","b"]}), serde_json::json!({"action":"existing","agentIds":["b","a"]}), true),
            (routing, serde_json::json!({"action":"spawn"}), serde_json::json!({"action":"existing","agentIds":["a"]}), true),
        ] {
            let id = store.recommendation(domain, "owner", &serde_json::json!({}), &offered, 0).unwrap();
            if shown { store.show_recommendation(id).unwrap(); }
            store.choose_recommendation(id, "owner", &actual).unwrap();
        }
        let silent = store.recommendation(next, "owner", &serde_json::json!({}), &serde_json::json!([]), 0).unwrap();
        store.show_recommendation(silent).unwrap();
        let stats = store.recommendation_stats().unwrap();
        for domain in [next, routing] {
            assert_eq!(stats[domain].decisions, 2);
            assert_eq!(stats[domain].matched, 1);
        }
    }

    #[test]
    fn recommendation_feedback_is_presented_unique_and_domain_scoped() {
        let store = Store::in_memory().unwrap();
        let next = crate::recommendations::NEXT;
        let routing = crate::recommendations::ROUTING;
        let context = serde_json::json!({"subject":"Compare storage options"});
        let late = store.recommendation(next, "late", &context, &serde_json::json!(["Inspect"]), 0).unwrap();
        let first = store.recommendation(next, "one", &context, &serde_json::json!(["Compare", "Inspect", "Explain"]), 0).unwrap();
        let second = store.recommendation(next, "two", &context, &serde_json::json!(["Summarize"]), 0).unwrap();
        assert!(store.recommendation_feedback(next).unwrap().is_empty());
        assert!(!store.choose_recommendation(first, "other", &serde_json::json!("Alternative")).unwrap());
        store.choose_recommendation(first, "one", &serde_json::json!("Show measurements")).unwrap();
        assert!(store.recommendation_feedback(next).unwrap().is_empty(), "Unseen predictions are not learning evidence");
        store.show_recommendation(first).unwrap();
        assert!(!store.choose_recommendation(first, "one", &serde_json::json!("Duplicate retry")).unwrap());
        let feedback = store.recommendation_feedback(next).unwrap();
        store.save_recommendation_guidance(next, 0, "Prefer measurable follow-ups", &feedback).unwrap();
        assert!(store.recommendation_feedback(next).unwrap().is_empty());
        assert_eq!(store.recommendation_guidance(routing).unwrap().revision, 0);
        store.show_recommendation(second).unwrap();
        store.choose_recommendation(second, "two", &serde_json::json!("Give context")).unwrap();
        assert_eq!(store.recommendation_feedback(next).unwrap()[0].id, second);
        assert_eq!(store.recommendation_guidance(next).unwrap().revision, 1);
        assert!(store.save_recommendation_guidance(next, 0, "Stale writer", &feedback).is_err());
        let second_feedback = store.recommendation_feedback(next).unwrap();
        store.save_recommendation_guidance(next, 1, "Prefer concise context", &second_feedback).unwrap();
        store.choose_recommendation(late, "late", &serde_json::json!("Compare measurements")).unwrap();
        store.show_recommendation(late).unwrap();
        assert_eq!(store.recommendation_feedback(next).unwrap()[0].id, late, "Late choices on older predictions are not lost behind a cursor");
    }

    #[test]
    fn explicit_title_and_disabled_setting_win_over_generated_titles() {
        let store = Store::in_memory().unwrap();
        for id in ["first", "second"] {
            store.create_agent(&agent(id)).unwrap();
            assert!(store.generated_title(id, "A generated title").unwrap());
            store.manual_title(id, "My chosen title").unwrap();
            assert!(!store.generated_title(id, "A late result").unwrap());
            assert_eq!(store.agent(id).unwrap().unwrap().name, "My chosen title");
        }
        store.create_agent(&agent("third")).unwrap();
        store.set("automatic-titles", "false").unwrap();
        assert!(!store.generated_title("third", "A late result").unwrap());
    }

    fn agent(id: &str) -> Agent {
        Agent {
            id: id.into(),
            name: id.into(),
            backend: Backend::Codex,
            model: "sol".into(),
            session_id: String::new(),
            cwd: "/tmp".into(),
            status: AgentStatus::Working,
            activity: String::new(),
            permalink: String::new(),
            last_activity: now(),
            updated_at: now(),
            stall_reason: None,
            stall_alerted: false,
            pinned: false,
        }
    }

    #[test]
    fn an_agent_survives_a_round_trip() {
        let store = Store::in_memory().unwrap();
        store.save_agent(&agent("a1")).unwrap();
        let back = store.agent("a1").unwrap().unwrap();
        assert_eq!(back.backend, Backend::Codex);
        assert_eq!(back.status, AgentStatus::Working);
    }

    #[test]
    fn retrying_creation_preserves_existing_agent_and_messages() {
        let store = Store::in_memory().unwrap();
        let initial = agent("retry");
        store.create_agent(&initial).unwrap();
        store.rename_agent(&initial.id, "Used card").unwrap();
        store.set_agent_session(&initial.id, "running-session").unwrap();
        store.add_entry(&initial.id, now(), EntryKind::You, "Compare the available options", "", "").unwrap();
        let retried = store.create_agent(&initial).unwrap();
        assert_eq!(retried.name, "Used card");
        assert_eq!(retried.session_id, "running-session");
        assert_eq!(store.timeline(&initial.id, 10).unwrap().len(), 1);
    }

    #[test]
    fn a_search_answers_with_the_best_match_rather_than_the_newest() {
        let store = Store::in_memory().unwrap();
        store.save_agent(&agent("a1")).unwrap();
        let old = now() - 100.0;
        store
            .add_entry(&agent("a1").id, old, EntryKind::You, "the ferry timetable changed", "", "")
            .unwrap();
        store
            .add_entry(
                &agent("a1").id,
                now(),
                EntryKind::You,
                "booked the ferryboat museum instead",
                "",
                "",
            )
            .unwrap();

        // Both contain the letters; only one is about the thing.
        let found = store.search("ferry", 10).unwrap();
        assert_eq!(found.len(), 2);
        assert!(
            found[0].text.contains("timetable"),
            "the whole word should win over a fragment of a longer one",
        );
    }

    #[test]
    fn a_search_answers_with_what_was_said_before_what_a_command_printed() {
        let store = Store::in_memory().unwrap();
        store.save_agent(&agent("a1")).unwrap();
        // A log that says it many times, and a person who said it once.
        store
            .add_entry(
                &agent("a1").id,
                now(),
                EntryKind::Worked,
                "Bash",
                "ferry ferry ferry ferry",
                "",
            )
            .unwrap();
        store
            .add_entry(&agent("a1").id, now() - 50.0, EntryKind::You, "book the ferry", "", "")
            .unwrap();

        let found = store.search("ferry", 10).unwrap();
        assert_eq!(found[0].text, "book the ferry", "a person outranks a transcript");
    }

    #[test]
    fn archiving_can_complete_only_the_assigned_tasks_atomically() {
        let store = Store::in_memory().unwrap();
        for id in ["owner", "other"] { store.save_agent(&agent(id)).unwrap(); }
        let task = |id: &str, owner: &str, status, parent: &str| TaskItem {
            id: id.into(), text: format!("Task {id}"), status, agent_id: owner.into(),
            parent_task_id: parent.into(), blocked_by_task_id: if status == TaskStatus::Blocked { "foreign".into() } else { String::new() },
            position: 2.0, images: vec!["evidence.png".into()], created_at: 1.0, updated_at: 1.0,
        };
        store.save_task(&task("open", "owner", TaskStatus::Incomplete, "")).unwrap();
        store.save_task(&task("foreign", "other", TaskStatus::Incomplete, "open")).unwrap();
        for (id, status) in [("done", TaskStatus::Done), ("waiting", TaskStatus::WaitingForHuman), ("blocked", TaskStatus::Blocked), ("signed", TaskStatus::Complete)] {
            store.save_task(&task(id, "owner", status, "")).unwrap();
        }
        store.save_task(&task("unassigned", "", TaskStatus::Incomplete, "open")).unwrap();
        let before = serde_json::to_value(store.tasks().unwrap()).unwrap();
        store.set_agent_archived("owner", true, false).unwrap();
        assert_eq!(serde_json::to_value(store.tasks().unwrap()).unwrap(), before);
        store.set_agent_archived("owner", false, false).unwrap();
        store.with(|c| { c.execute_batch("CREATE TRIGGER fail_archive BEFORE UPDATE ON tasks WHEN old.id = 'waiting' BEGIN SELECT RAISE(ABORT, 'storage failure'); END;")?; Ok(()) }).unwrap();
        assert!(store.set_agent_archived("owner", true, true).is_err());
        assert!(store.archived_agents().unwrap().is_empty());
        assert_eq!(serde_json::to_value(store.tasks().unwrap()).unwrap(), before);
        assert!(store.task_notes().unwrap().is_empty());
        store.with(|c| { c.execute_batch("DROP TRIGGER fail_archive")?; Ok(()) }).unwrap();
        store.set_agent_archived("owner", true, true).unwrap();
        assert_eq!(store.archived_agents().unwrap()[0].id, "owner");
        for task in store.tasks().unwrap() {
            let original = before.as_array().unwrap().iter().find(|old| old["id"] == task.id).unwrap();
            if task.agent_id == "owner" {
                assert_eq!(task.status, TaskStatus::Complete);
                assert!(task.blocked_by_task_id.is_empty());
                assert_eq!(serde_json::to_value((&task.text, &task.agent_id, &task.parent_task_id, &task.images, task.position, task.created_at)).unwrap(),
                    serde_json::json!([original["text"], original["agentId"], original["parentTaskId"], original["images"], original["position"], original["createdAt"]]));
            } else { assert_eq!(&serde_json::to_value(task).unwrap(), original); }
        }
        assert_eq!(store.task_notes().unwrap().len(), 4);
        store.set_agent_archived("owner", true, true).unwrap();
        assert_eq!(store.task_notes().unwrap().len(), 4);
        assert!(store.set_agent_archived("owner", false, true).is_err());
    }

    #[test]
    fn fleet_sessions_remain_visible_until_explicitly_archived() {
        let store = Store::in_memory().unwrap();
        for count in [12, 23] {
            for index in 0..count {
                let mut item = agent(&format!("session-{index}"));
                item.status = AgentStatus::Complete;
                item.updated_at = index as f64;
                store.save_agent(&item).unwrap();
            }
            assert_eq!(store.unarchived_agents().unwrap().len(), count);
            assert!(store.archived_agents().unwrap().is_empty());
        }
        store.set_agent_archived("session-0", true, false).unwrap();
        assert_eq!(store.unarchived_agents().unwrap().len(), 22);
        assert_eq!(store.archived_agents().unwrap().len(), 1);
        store.set_agent_archived("session-0", false, false).unwrap();
        assert_eq!(store.unarchived_agents().unwrap().len(), 23);
    }

    #[test]
    fn archiving_hides_a_session_without_deleting_it() {
        let store = Store::in_memory().unwrap();
        let mut archived = agent("archived");
        archived.status = AgentStatus::Complete;
        store.save_agent(&archived).unwrap();

        store.set_agent_archived(&archived.id, true, false).unwrap();
        assert!(store.agents(20).unwrap().is_empty());
        assert_eq!(store.archived_agents().unwrap()[0].id, archived.id);
        assert!(store.agent(&archived.id).unwrap().is_some());

        store.set_agent_archived(&archived.id, false, false).unwrap();
        assert_eq!(store.agents(20).unwrap()[0].id, archived.id);
        assert!(store.archived_agents().unwrap().is_empty());
    }

    #[test]
    fn archiving_a_visible_session_does_not_backfill_old_history() {
        let store = Store::in_memory().unwrap();
        for (id, updated_at) in [("old", 1.0), ("middle", 2.0), ("new", 3.0)] {
            let mut item = agent(id);
            item.status = AgentStatus::Complete;
            item.updated_at = updated_at;
            store.save_agent(&item).unwrap();
        }

        assert_eq!(
            store.agents(2).unwrap().iter().map(|agent| agent.id.as_str()).collect::<Vec<_>>(),
            vec!["new", "middle"]
        );
        store.set_agent_archived("new", true, false).unwrap();
        assert_eq!(
            store.agents(2).unwrap().iter().map(|agent| agent.id.as_str()).collect::<Vec<_>>(),
            vec!["middle"]
        );
    }

    #[test]
    fn shared_tasks_can_be_created_edited_assigned_and_deleted() {
        let store = Store::in_memory().unwrap();
        let mut task = TaskItem {
            id: "task-1".into(),
            text: "draft release notes".into(),
            status: TaskStatus::Incomplete,
            parent_task_id: String::new(),
            blocked_by_task_id: String::new(),
            agent_id: String::new(),
            position: 0.0,
            images: vec![],
            created_at: 1.0,
            updated_at: 1.0,
        };
        store.save_task(&task).unwrap();
        assert_eq!(store.tasks().unwrap()[0].text, "draft release notes");

        task.text = "publish release notes".into();
        task.status = TaskStatus::Complete;
        task.agent_id = "agent-1".into();
        task.updated_at = 2.0;
        store.save_task(&task).unwrap();
        let saved = store.tasks().unwrap().pop().unwrap();
        assert_eq!(saved.text, "publish release notes");
        assert_eq!(saved.status, TaskStatus::Complete);
        assert_eq!(saved.agent_id, "agent-1");

        store.delete_task(&task.id).unwrap();
        assert!(store.tasks().unwrap().is_empty());
    }

    #[test]
    fn tags_replace_as_a_set_and_read_back_per_session_and_all_at_once() {
        let store = Store::in_memory().unwrap();
        let tags = |t: &[&str]| t.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        store.set_tags("a", &tags(&["stage:idea", "priority:p2"])).unwrap();
        store.set_tags("b", &tags(&["stage:building"])).unwrap();
        store.set_tags("a", &tags(&["stage:eval"])).unwrap();
        assert_eq!(store.tags("a").unwrap(), ["stage:eval"]);
        let all = store.all_tags().unwrap();
        assert_eq!(all["b"], ["stage:building"]);
        assert_eq!(all.len(), 2);
    }

    #[test]
    fn boards_keep_their_order_and_their_settings() {
        let store = Store::in_memory().unwrap();
        let board = |id: &str, at: f64| Board {
            id: id.into(),
            name: id.into(),
            columns: "stage".into(),
            column_order: vec!["idea".into()],
            rows: "project".into(),
            row_order: vec![],
            filters: vec!["priority".into()],
            selected: vec![],
            sort: String::new(),
            created_at: at,
            updated_at: at,
        };
        store.save_board(&board("second", 2.0)).unwrap();
        store.save_board(&board("first", 1.0)).unwrap();
        let mut renamed = board("first", 1.0);
        renamed.name = "Ideas".into();
        store.save_board(&renamed).unwrap();
        let ids: Vec<_> = store.boards().unwrap().into_iter().map(|b| b.id).collect();
        assert_eq!(ids, ["first", "second"]);
        assert_eq!(store.board("first").unwrap().unwrap().name, "Ideas");
        store.delete_board("second").unwrap();
        assert!(store.delete_board("second").is_err());
        assert_eq!(store.boards().unwrap().len(), 1);
    }

    #[test]
    fn approving_a_subtree_is_atomic_scoped_and_idempotent() {
        let store = Store::in_memory().unwrap();
        let task = |id: &str, parent: &str, status| TaskItem {
            id: id.into(), text: format!("Work {id}"), status, parent_task_id: parent.into(),
            blocked_by_task_id: if status == TaskStatus::Blocked { "external".into() } else { String::new() },
            agent_id: format!("owner-{id}"), position: 3.0, images: vec!["evidence.png".into()], created_at: 1.0, updated_at: 1.0,
        };
        store.save_task(&task("external", "", TaskStatus::Incomplete)).unwrap();
        for item in [task("ancestor", "", TaskStatus::Done), task("parent", "ancestor", TaskStatus::Done),
            task("child", "parent", TaskStatus::WaitingForHuman), task("nested", "child", TaskStatus::Blocked),
            task("open", "parent", TaskStatus::Incomplete), task("signed", "parent", TaskStatus::Complete),
            task("unrelated", "", TaskStatus::Done)] { store.save_task(&item).unwrap(); }
        let before = store.tasks().unwrap();
        store.with(|c| { c.execute_batch("CREATE TRIGGER fail_approval BEFORE UPDATE ON tasks WHEN old.id = 'nested' BEGIN SELECT RAISE(ABORT, 'simulated storage failure'); END;")?; Ok(()) }).unwrap();
        assert!(store.approve_task_tree("parent").is_err());
        assert_eq!(serde_json::to_value(store.tasks().unwrap()).unwrap(), serde_json::to_value(&before).unwrap());
        assert!(store.task_notes().unwrap().is_empty());
        store.with(|c| { c.execute_batch("DROP TRIGGER fail_approval")?; Ok(()) }).unwrap();
        let ids = store.approve_task_tree("parent").unwrap();
        assert_eq!(ids.len(), 5);
        for item in store.tasks().unwrap() {
            let original = before.iter().find(|old| old.id == item.id).unwrap();
            assert_eq!((&item.text, &item.parent_task_id, &item.agent_id, &item.images, item.position, item.created_at),
                (&original.text, &original.parent_task_id, &original.agent_id, &original.images, original.position, original.created_at));
            assert_eq!(item.status, if ids.contains(&item.id) { TaskStatus::Complete } else { original.status });
            if ids.contains(&item.id) { assert!(item.blocked_by_task_id.is_empty()); }
        }
        assert_eq!(store.task_notes().unwrap().len(), 4, "Previously signed tasks keep their existing history");
        store.approve_task_tree("parent").unwrap();
        assert_eq!(store.task_notes().unwrap().len(), 4, "Retrying does not duplicate sign-off notes");
        assert!(store.approve_task_tree("missing").is_err());
    }

    #[test]
    fn history_pages_are_ordered_disjoint_and_scoped_to_the_agent() {
        let store = Store::in_memory().unwrap();
        for id in ["one", "two"] { store.save_agent(&agent(id)).unwrap(); }
        let mut expected = Vec::new();
        for at in 0..17 {
            let entry = store.add_entry("one", at as f64, EntryKind::You, "message", "", "").unwrap();
            expected.push(entry.id);
            store.add_entry("two", at as f64, EntryKind::Said, "other conversation", "", "").unwrap();
        }
        let mut before = None;
        let mut recovered = Vec::new();
        loop {
            let page = store.timeline_before("one", 4, before).unwrap();
            if page.is_empty() { break; }
            assert!(page.windows(2).all(|pair| pair[0].id < pair[1].id));
            assert!(page.iter().all(|entry| entry.agent_id == "one" && before.is_none_or(|id| entry.id < id)));
            before = Some(page[0].id);
            recovered.splice(0..0, page.into_iter().map(|entry| entry.id));
        }
        assert_eq!(recovered, expected);
    }

    #[test]
    fn compact_pages_preserve_history_and_recover_complete_scoped_output() {
        let store = Store::in_memory().unwrap();
        for id in ["one", "two"] { store.save_agent(&agent(id)).unwrap(); }
        let mut expected = HashMap::new();
        for at in 0..9 {
            if at % 3 == 0 {
                store.add_entry("one", at as f64, EntryKind::Said, "message", "message details", "").unwrap();
            } else {
                let output = if at % 4 == 0 { String::new() } else { "Δ diagnostic output\n".repeat(1000) };
                let entry = store.add_work_entry("one", at as f64, "summary", "command details", &output, "").unwrap();
                expected.insert(entry.id, output);
            }
            store.add_work_entry("two", at as f64, "other", "", "private output", "").unwrap();
        }
        let full = store.timeline("one", 100).unwrap();
        let mut before = None;
        let mut recovered = Vec::new();
        loop {
            let page = store.timeline_page("one", 4, before, true).unwrap();
            if page.is_empty() { break; }
            before = Some(page[0].0.id);
            for (entry, deferred) in &page {
                let original = full.iter().find(|item| item.id == entry.id).unwrap();
                assert_eq!(entry.text, original.text);
                assert_eq!(entry.detail, original.detail);
                assert_eq!(*deferred, entry.kind == EntryKind::Worked && !original.output.is_empty());
                assert_eq!(entry.output, if entry.kind == EntryKind::Worked { "" } else { &original.output });
            }
            recovered.splice(0..0, page.into_iter().map(|(entry, _)| entry.id));
        }
        assert_eq!(recovered, full.iter().map(|entry| entry.id).collect::<Vec<_>>());
        assert_eq!(store.tool_outputs("one", full[0].id, full.last().unwrap().id).unwrap(), expected);
    }

    #[test]
    fn deleting_a_blocker_releases_its_dependents() {
        let store = Store::in_memory().unwrap();
        let task = |id: &str, status, blocker: &str| TaskItem {
            id: id.into(),
            text: id.into(),
            status,
            parent_task_id: String::new(),
            blocked_by_task_id: blocker.into(),
            agent_id: String::new(),
            position: 0.0,
            images: vec![],
            created_at: 1.0,
            updated_at: 1.0,
        };
        store.save_task(&task("first", TaskStatus::Incomplete, "")).unwrap();
        store.save_task(&task("second", TaskStatus::Blocked, "first")).unwrap();

        store.delete_task("first").unwrap();
        let second = store.tasks().unwrap().pop().unwrap();
        assert_eq!(second.status, TaskStatus::Incomplete);
        assert!(second.blocked_by_task_id.is_empty());
    }

    #[test]
    fn existing_boolean_tasks_migrate_to_statuses() {
        let path = std::env::temp_dir().join(format!("oxroute-{}.sqlite3", uuid::Uuid::new_v4()));
        let legacy = Connection::open(&path).unwrap();
        legacy.execute_batch(
            "CREATE TABLE tasks (
                id TEXT PRIMARY KEY, text TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0,
                agent_id TEXT NOT NULL DEFAULT '', created_at REAL NOT NULL, updated_at REAL NOT NULL
            );
            INSERT INTO tasks VALUES ('open', 'open', 0, '', 1, 1);
            INSERT INTO tasks VALUES ('done', 'done', 1, '', 1, 1);",
        ).unwrap();
        drop(legacy);

        let store = Store::open(&path).unwrap();
        let mut tasks = store.tasks().unwrap();
        assert!(tasks.iter().all(|task| task.parent_task_id.is_empty()));
        let child = tasks.iter_mut().find(|task| task.id == "open").unwrap();
        child.parent_task_id = "done".into();
        store.save_task(child).unwrap();
        drop(store);
        let store = Store::open(&path).unwrap();
        assert_eq!(store.tasks().unwrap().iter().find(|task| task.id == "open").unwrap().parent_task_id, "done");
        let statuses: HashMap<_, _> = store.tasks().unwrap().into_iter()
            .map(|task| (task.id, task.status))
            .collect();
        assert_eq!(statuses["open"], TaskStatus::Incomplete);
        assert_eq!(statuses["done"], TaskStatus::Complete);
        drop(store);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn a_reaction_survives_a_reread_and_a_fork_and_clears_when_taken_back() {
        let store = Store::in_memory().unwrap();
        for id in ["parent", "child"] {
            store.save_agent(&agent(id)).unwrap();
        }
        let line = store
            .add_entry("parent", 1.0, EntryKind::Said, "the answer", "", "")
            .unwrap();
        let untouched = store
            .add_entry("parent", 2.0, EntryKind::Said, "another", "", "")
            .unwrap();
        assert_eq!(line.reaction, "");

        store.set_entry_reaction(line.id, "up").unwrap();
        let timeline = store.timeline("parent", 20).unwrap();
        assert_eq!(timeline[0].reaction, "up");
        // Only the line you pointed at.
        assert_eq!(timeline[1].reaction, "");

        // A second opinion replaces the first rather than joining it.
        store.set_entry_reaction(line.id, "down").unwrap();
        assert_eq!(store.timeline("parent", 20).unwrap()[0].reaction, "down");

        // A fork reads the same history, so it reads the same reactions.
        store.copy_timeline("parent", "child").unwrap();
        assert_eq!(store.timeline("child", 20).unwrap()[0].reaction, "down");

        store.set_entry_reaction(line.id, "").unwrap();
        assert_eq!(store.timeline("parent", 20).unwrap()[0].reaction, "");
        let _ = untouched;
    }

    #[test]
    fn a_reaction_rides_along_with_the_next_message_and_only_once() {
        let store = Store::in_memory().unwrap();
        store.save_agent(&agent("a")).unwrap();
        let line = store
            .add_entry("a", 1.0, EntryKind::Said, "the answer", "", "")
            .unwrap();

        assert!(store.pending_reactions("a").unwrap().is_empty());

        store.set_entry_reaction(line.id, "down").unwrap();
        assert_eq!(
            store.pending_reactions("a").unwrap(),
            vec![("down".to_string(), "the answer".to_string())]
        );

        // Saying something delivers it, and saying something else does not
        // deliver it again.
        store.mark_reactions_sent("a").unwrap();
        assert!(store.pending_reactions("a").unwrap().is_empty());
        store.mark_reactions_sent("a").unwrap();
        assert!(store.pending_reactions("a").unwrap().is_empty());

        // Changing your mind is news again.
        store.set_entry_reaction(line.id, "up").unwrap();
        assert_eq!(
            store.pending_reactions("a").unwrap(),
            vec![("up".to_string(), "the answer".to_string())]
        );

        // Taking it back entirely leaves nothing to announce.
        store.set_entry_reaction(line.id, "").unwrap();
        assert!(store.pending_reactions("a").unwrap().is_empty());
    }

    #[test]
    fn message_links_belong_to_one_entry_and_survive_forks() {
        let store = Store::in_memory().unwrap();
        for id in ["parent", "child"] { store.save_agent(&agent(id)).unwrap(); }
        let linked = store.add_entry("parent", 1.0, EntryKind::Received, "a message", "", "").unwrap();
        store.add_entry("parent", 2.0, EntryKind::Said, "another message", "", "").unwrap();
        let url = "https://workspace.slack.com/archives/C123/p1234567890123456";
        store.set_entry_slack_url(linked.id, url).unwrap();
        assert_eq!(store.message_entry("parent", EntryKind::Received, "a message").unwrap().unwrap().slack_url, url);
        store.copy_timeline("parent", "child").unwrap();
        let copied = store.timeline("child", 10).unwrap();
        assert_eq!(copied[0].slack_url, url);
        assert!(copied[1].slack_url.is_empty());
    }

    #[test]
    fn pinned_sessions_sort_before_every_other_card() {
        let store = Store::in_memory().unwrap();
        let mut working = agent("working");
        working.updated_at = 20.0;
        let mut pinned = agent("pinned");
        pinned.status = AgentStatus::Complete;
        pinned.updated_at = 10.0;
        store.save_agent(&working).unwrap();
        store.save_agent(&pinned).unwrap();

        store.set_agent_pinned(&pinned.id, true).unwrap();
        let agents = store.agents(20).unwrap();
        assert_eq!(agents[0].id, pinned.id);
        assert!(agents[0].pinned);

        store.set_agent_pinned(&pinned.id, false).unwrap();
        assert_eq!(store.agents(20).unwrap()[0].id, working.id);
    }

    #[test]
    fn an_existing_timeline_gains_tool_output_columns() {
        let path = std::env::temp_dir().join(format!("oxroute-{}.sqlite3", uuid::Uuid::new_v4()));
        let legacy = Connection::open(&path).unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE entries (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    agent_id TEXT NOT NULL,
                    at REAL NOT NULL,
                    kind TEXT NOT NULL,
                    text TEXT NOT NULL DEFAULT '',
                    detail TEXT NOT NULL DEFAULT '',
                    origin TEXT NOT NULL DEFAULT ''
                );",
            )
            .unwrap();
        drop(legacy);

        let store = Store::open(&path).unwrap();
        let entry = store
            .add_work_entry("a1", now(), "Command", "printf ok", "ok", "item-1")
            .unwrap();
        assert_eq!(entry.output, "ok");
        drop(store);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn an_existing_agent_database_gains_archive_and_pin_state() {
        let path = std::env::temp_dir().join(format!("oxroute-{}.sqlite3", uuid::Uuid::new_v4()));
        let legacy = Connection::open(&path).unwrap();
        legacy
            .execute_batch(
                "CREATE TABLE agents (
                    id TEXT PRIMARY KEY, name TEXT NOT NULL, backend TEXT NOT NULL,
                    model TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '',
                    cwd TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'complete',
                    activity TEXT NOT NULL DEFAULT '', permalink TEXT NOT NULL DEFAULT '',
                    last_activity REAL NOT NULL DEFAULT 0, updated_at REAL NOT NULL DEFAULT 0,
                    stall_reason TEXT, stall_alerted INTEGER NOT NULL DEFAULT 0
                );
                INSERT INTO agents (id, name, backend, model) VALUES ('a1', 'old', 'codex', 'sol');",
            )
            .unwrap();
        drop(legacy);

        let store = Store::open(&path).unwrap();
        assert_eq!(store.agents(20).unwrap()[0].id, "a1");
        store.set_agent_pinned("a1", true).unwrap();
        assert!(store.agent("a1").unwrap().unwrap().pinned);
        store.set_agent_archived("a1", true, false).unwrap();
        assert_eq!(store.archived_agents().unwrap()[0].id, "a1");
        drop(store);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn a_stored_model_survives_open() {
        let path = std::env::temp_dir().join(format!("oxroute-{}.sqlite3", uuid::Uuid::new_v4()));
        let legacy = Connection::open(&path).unwrap();
        legacy.execute_batch(SCHEMA).unwrap();
        legacy
            .execute(
                "INSERT INTO agents
                 (id, name, backend, model, status, stall_reason, stall_alerted)
                 VALUES ('a1', 'old', 'codex', 'chosen-model', 'complete', NULL, 0)",
                [],
            )
            .unwrap();
        drop(legacy);

        let store = Store::open(&path).unwrap();
        let stored = store.agent("a1").unwrap().unwrap();
        assert_eq!(stored.model, "chosen-model");
        assert_eq!(stored.status, AgentStatus::Complete);
        assert_eq!(stored.stall_reason, None);
        assert!(!stored.stall_alerted);
        drop(store);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn a_binding_routes_a_thread_back_to_its_agent() {
        let store = Store::in_memory().unwrap();
        store.save_agent(&agent("a1")).unwrap();
        store.bind("slack", "D1", "111.0", "a1").unwrap();
        assert_eq!(
            store.bound_agent("slack", "D1", "111.0").unwrap().as_deref(),
            Some("a1")
        );
        assert_eq!(store.unbind("slack", "D1", "111.0").unwrap().as_deref(), Some("a1"));
        assert_eq!(store.bound_agent("slack", "D1", "111.0").unwrap(), None);
    }

    #[test]
    fn a_redelivered_signal_is_not_a_second_signal() {
        let store = Store::in_memory().unwrap();
        let signal = Signal {
            id: "s1".into(),
            source: "slack".into(),
            conversation: "D1".into(),
            thread_key: "111.0".into(),
            external_id: "111.0".into(),
            author: "U1".into(),
            label: String::new(),
            text: "hello".into(),
            attachments: vec![],
            at: now(),
            root: true,
        };
        assert!(store.put_signal(&signal).unwrap());
        let again = Signal { id: "s2".into(), ..signal };
        assert!(!store.put_signal(&again).unwrap());
        assert_eq!(store.inbox(10).unwrap().len(), 1);
    }

    #[test]
    fn a_stall_alerts_once_and_a_system_error_overrides_the_reason() {
        let store = Store::in_memory().unwrap();
        store.save_agent(&agent("a1")).unwrap();
        assert!(store.stall_agent("a1", "no activity", now()).unwrap());
        assert!(!store.stall_agent("a1", "no activity", now()).unwrap());
        store.stall_agent("a1", "system error", now()).unwrap();
        assert_eq!(
            store.agent("a1").unwrap().unwrap().stall_reason.as_deref(),
            Some("system error")
        );
    }

    #[test]
    fn a_restart_stalls_whatever_claimed_to_be_running() {
        let store = Store::in_memory().unwrap();
        store.save_agent(&agent("a1")).unwrap();
        assert_eq!(store.recover(now()).unwrap().len(), 1);
        assert_eq!(store.agent("a1").unwrap().unwrap().status, AgentStatus::Stalled);
        assert!(store.recover(now()).unwrap().is_empty());
    }

    #[test]
    fn the_agent_list_keeps_everything_live_and_caps_what_is_finished() {
        let store = Store::in_memory().unwrap();
        for i in 0..4 {
            let mut a = agent(&format!("live{i}"));
            a.status = AgentStatus::Working;
            store.save_agent(&a).unwrap();
            let mut d = agent(&format!("done{i}"));
            d.status = AgentStatus::Complete;
            d.updated_at = now() + i as f64;
            store.save_agent(&d).unwrap();
        }
        let listed = store.agents(2).unwrap();
        assert_eq!(listed.len(), 6);
        assert!(listed[..4].iter().all(|a| a.status == AgentStatus::Working));
    }

    #[test]
    fn message_previews_ignore_tool_work() {
        let store = Store::in_memory().unwrap();
        store.save_agent(&agent("a1")).unwrap();
        store
            .add_entry("a1", 1.0, EntryKind::Received, "check the deploy", "", "")
            .unwrap();
        store
            .add_entry("a1", 2.0, EntryKind::Worked, "Bash", "kubectl get pods", "")
            .unwrap();

        assert_eq!(
            store.message_previews().unwrap().get("a1").map(String::as_str),
            Some("check the deploy")
        );
    }

    #[test]
    fn previews_select_the_last_nonempty_conversation_entry_for_every_timeline() {
        let store = Store::in_memory().unwrap();
        for (index, kind) in [EntryKind::Received, EntryKind::Said, EntryKind::Asked, EntryKind::You].into_iter().enumerate() {
            let id = format!("timeline-{index}");
            // Timelines without agent records, including imported history, still have previews.
            store.add_entry(&id, 100.0, EntryKind::Said, "Earlier answer", "", "").unwrap();
            store.add_entry(&id, 1.0, kind, "Newest inserted answer", "", "").unwrap();
            store.add_entry(&id, 200.0, EntryKind::Worked, "Tool output", "", "").unwrap();
            store.add_entry(&id, 300.0, EntryKind::Said, "", "", "").unwrap();
        }
        store.add_entry("tools-only", 1.0, EntryKind::Worked, "No conversation", "", "").unwrap();
        let previews = store.message_previews().unwrap();
        assert_eq!(previews.len(), 4);
        for text in previews.values() { assert_eq!(text, "Newest inserted answer"); }
    }

    #[test]
    fn indexed_search_preserves_literal_substrings_through_timeline_changes() {
        let store = Store::in_memory().unwrap();
        for id in ["first", "second"] { store.save_agent(&agent(id)).unwrap(); }
        let values = ["alphabet", "100% coverage", "a_b and aXb", "Mixed CASE", "quoted \"value\"", "foo.bar [abc] x:y", "汉字串 and résumé", "OR NEAR *", "needle moved"];
        for (at, value) in values.iter().enumerate() {
            store.add_entry("first", at as f64, EntryKind::Said, value, value, value).unwrap();
        }
        let verify = || {
            for query in ["a", "ab", "pha", "100%", "a_b", "mixed", "\"value\"", "foo.", "[abc]", "x:y", "汉字串", "rés", "OR", "NEAR", "needle", "missing"] {
                let expected = store.with(|c| {
                    let mut statement = c.prepare("SELECT id FROM entries WHERE instr(lower(text),lower(?1)) > 0 OR instr(lower(detail),lower(?1)) > 0 OR instr(lower(origin),lower(?1)) > 0 ORDER BY id")?;
                    let ids = statement.query_map([query], |row| row.get::<_, i64>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
                    Ok(ids)
                }).unwrap();
                let mut actual = store.search(query, 100).unwrap().into_iter().flat_map(|group| group.destinations.into_iter().map(|destination| destination.entry_id)).collect::<Vec<_>>();
                actual.sort();
                assert_eq!(actual, expected, "Literal substring: {query}");
            }
        };
        verify();
        store.with(|c| { c.execute("UPDATE entries SET text = 'changed needle', detail = '', origin = '', at = 1000, kind = 'worked' WHERE text = 'alphabet'", [])?; Ok(()) }).unwrap();
        assert_eq!(store.search("changed needle", 10).unwrap()[0].kind, EntryKind::Worked);
        assert_eq!(store.search("changed needle", 10).unwrap()[0].at, 1000.0);
        store.copy_timeline("first", "second").unwrap();
        verify();
        store.with(|c| { c.execute("DELETE FROM entries WHERE agent_id = 'first' AND text LIKE '%needle%'", [])?; Ok(()) }).unwrap();
        verify();
    }

    #[test]
    fn search_reads_do_not_wait_for_ordinary_reads() {
        let path = std::env::temp_dir().join(crate::model::new_id("search-reader"));
        let store = Arc::new(Store::open(&path).unwrap());
        store.save_agent(&agent("owner")).unwrap();
        store.add_entry("owner", 1.0, EntryKind::Said, "Retained sample", "", "").unwrap();
        let reader = store.reader.as_ref().unwrap().lock().unwrap();
        let (send, receive) = std::sync::mpsc::channel();
        let searching = store.clone();
        let worker = std::thread::spawn(move || send.send(searching.search("sample", 10).unwrap()).unwrap());
        let result = receive.recv_timeout(std::time::Duration::from_secs(2));
        drop(reader);
        worker.join().unwrap();
        assert_eq!(result.unwrap().len(), 1, "Interactive search has an independent read connection");
        drop(store);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn search_cancellation_is_scoped_to_its_registered_read() {
        let cancellation = SearchCancellation::default();
        let token = cancellation.clone();
        let (started, ready) = std::sync::mpsc::channel();
        let (resume, resumed) = std::sync::mpsc::channel();
        let (finished, result) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let connection = Connection::open_in_memory().unwrap();
            let registration = token.register(&connection).unwrap();
            started.send(()).unwrap();
            resumed.recv().unwrap();
            let query = connection.query_row("WITH RECURSIVE numbers(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM numbers WHERE n<1000000000) SELECT sum(n) FROM numbers", [], |r| r.get::<_, i64>(0));
            drop(registration);
            finished.send(query.unwrap_err().sqlite_error_code()).unwrap();
            assert_eq!(connection.query_row("SELECT 7", [], |r| r.get::<_, i64>(0)).unwrap(), 7);
        });
        ready.recv().unwrap();
        cancellation.cancel();
        resume.send(()).unwrap();
        assert_eq!(result.recv_timeout(std::time::Duration::from_secs(2)).unwrap(), Some(rusqlite::ErrorCode::OperationInterrupted));
        worker.join().unwrap();
        let store = Store::in_memory().unwrap();
        assert!(store.search_cancellable("sample", 10, &cancellation).is_err());
        assert!(store.search("sample", 10).unwrap().is_empty());
    }

    #[test]
    fn search_context_includes_old_matches_without_unrelated_history() {
        let store = Store::in_memory().unwrap();
        for id in ["owner", "other"] { store.save_agent(&agent(id)).unwrap(); }
        let mut ids = Vec::new();
        for at in 0..650 {
            ids.push(store.add_entry("owner", at as f64, EntryKind::You, "entry", "", "").unwrap().id);
            store.add_entry("other", at as f64, EntryKind::Said, "neighboring session", "", "").unwrap();
        }
        let context = store.timeline_context("owner", ids[20]).unwrap();
        assert!(context.iter().any(|entry| entry.id == ids[20]));
        assert!(context.iter().all(|entry| entry.agent_id == "owner"));
        let at = context.iter().position(|entry| entry.id == ids[20]).unwrap();
        assert!(at > 0 && at + 1 < context.len());
        assert!(context.windows(2).all(|pair| pair[0].id < pair[1].id));
        assert!(context.len() < ids.len() / 2);
        assert!(!store.timeline("owner", 500).unwrap().iter().any(|entry| entry.id == ids[20]));
    }

    #[test]
    fn existing_timelines_are_searchable_after_open_and_reopen() {
        let path = std::env::temp_dir().join(crate::model::new_id("search-migration"));
        {
            let connection = Connection::open(&path).unwrap();
            connection.execute_batch(SCHEMA).unwrap();
            connection.execute("INSERT INTO agents (id,name,backend,model) VALUES ('existing','Existing','codex','test')", []).unwrap();
            connection.execute("INSERT INTO entries (agent_id,at,kind,text) VALUES ('existing',1,'said','Retained conversation')", []).unwrap();
        }
        for _ in 0..2 {
            let store = Store::open(&path).unwrap();
            assert_eq!(store.search("conversation", 10).unwrap()[0].destinations[0].agent_id, "existing");
            store.add_entry("existing", 2.0, EntryKind::Said, "Fresh conversation", "", "").unwrap();
            assert!(!store.search("Fresh", 10).unwrap().is_empty());
        }
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn search_stacks_inherited_fork_history_without_merging_other_sessions() {
        let store = Store::in_memory().unwrap();
        for id in ["parent", "child", "grandchild", "unrelated"] {
            store.save_agent(&agent(id)).unwrap();
        }

        store
            .add_entry("parent", 1.0, EntryKind::Received, "shared needle", "", "")
            .unwrap();
        store.copy_timeline("parent", "child").unwrap();
        store
            .add_entry(
                "child",
                2.0,
                EntryKind::ForkedFrom,
                "Forked from session",
                "parent",
                "",
            )
            .unwrap();
        store
            .add_entry("child", 3.0, EntryKind::Said, "branch needle", "", "")
            .unwrap();
        store.copy_timeline("child", "grandchild").unwrap();
        store
            .add_entry(
                "grandchild",
                4.0,
                EntryKind::ForkedFrom,
                "Forked from session",
                "child",
                "",
            )
            .unwrap();
        store
            .add_entry("unrelated", 1.0, EntryKind::Received, "shared needle", "", "")
            .unwrap();

        let results = store.search("NEEDLE", 20).unwrap();
        assert_eq!(results.len(), 3);
        let shared = results
            .iter()
            .find(|result| result.text == "shared needle" && result.destinations.len() == 3)
            .unwrap();
        assert_eq!(
            shared
                .destinations
                .iter()
                .map(|destination| destination.agent_id.as_str())
                .collect::<HashSet<_>>(),
            HashSet::from(["parent", "child", "grandchild"])
        );
        assert!(results
            .iter()
            .any(|result| result.text == "branch needle" && result.destinations.len() == 2));
        assert!(results.iter().any(|result| {
            result.text == "shared needle"
                && result.destinations.len() == 1
                && result.destinations[0].agent_id == "unrelated"
        }));
    }
    #[test]
    fn recent_context_keeps_messages_separate_from_work_and_other_agents() {
        let store = Store::in_memory().unwrap();
        for i in 0..12 {
            store.add_entry("selected", i as f64, EntryKind::Said, &format!("message {i}"), "", "").unwrap();
            store.add_entry("selected", i as f64, EntryKind::Worked, "work", "", "").unwrap();
            store.add_entry("other", i as f64, EntryKind::You, "unrelated", "", "").unwrap();
        }
        let messages = store.recent_messages("selected", 4).unwrap();
        assert_eq!(messages.iter().map(|e| e.text.clone()).collect::<Vec<_>>(), (8..12).map(|i| format!("message {i}")).collect::<Vec<_>>());
        assert_eq!(store.timeline("selected", 100).unwrap().len(), 24);
    }

}
