CREATE TABLE IF NOT EXISTS development_turns (
 artifact_dir TEXT PRIMARY KEY, agent_id TEXT NOT NULL, source_context_entry_id INTEGER NOT NULL,
 trigger_kind TEXT NOT NULL, started_at REAL NOT NULL, finished_at REAL, outcome TEXT
);
CREATE INDEX IF NOT EXISTS development_turns_agent_time ON development_turns(agent_id,started_at);
CREATE TABLE IF NOT EXISTS development_requests (
 trace_id TEXT PRIMARY KEY, data TEXT NOT NULL, revision INTEGER NOT NULL, updated_at REAL NOT NULL
);
