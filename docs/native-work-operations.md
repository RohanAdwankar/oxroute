# Native work operations

The authenticated per-agent MCP endpoint exposes `manage_tasks`, `task_notes` and
`track_and_delegate` alongside the existing coordination tools. Current conversation
and server identity come from the runtime configuration. Existing HTTP and CLI
operations remain available.

`track_and_delegate` takes either an explicit `taskId` or a new task's `text`, a
`note`, and an already-authorized `delegation`. New tasks belong to the caller;
explicit reuse preserves the selected task's owner, status and text. Optional
`source` identifies the actual human request and revision in their originating
conversation. No source is inferred from recent activity or a matching title.

The returned `operationId` identifies a durable operation. Task mutation, note and
verified record readback commit together. Delivery has a separate saved receipt
and uses the existing payload-bound Focus message queue. A delivery error returns
`partial` with the saved tracking intact. Resume that `operationId` with identical
arguments; accepted tracking and accepted or unconfirmed delivery are not replayed.
A new runtime invocation with identical content remains a distinct intention.

Acceptance and receipt refresh verify the saved sender, recipient, text, urgency
and title against the original operation. Delegation preserves the complete declared
text; the matching task and explicit source references travel in queue context.
Text bounds count Unicode characters, with separate bounded response pages.

SQLite validates changed task links inside every write transaction, including
existing HTTP, CLI and UI paths. Updates compare the complete inspected task row;
matching timestamps alone cannot overwrite a concurrent approval or assignment.
The original update snapshot persists before validation and remains fixed across
failed attempts and restarts. A changed task requires a new operation after inspection.
Installing the graph guards preserves existing rows and unrelated metadata edits.

Retry identity comes from Codex's MCP thread, turn and call metadata, or Claude's
native tool-use metadata plus the harness's session header. JSON-RPC request IDs
and payload equality are never used to infer intention identity. Operation identity
is scoped to the authenticated caller and rejects changed payloads. Clients lacking
runtime identity may read records and resume an existing operation receipt.

Task and note reads are paginated with bounded output. Saved notes include their
actual ID, task, agent author and exact text. `done` remains awaiting human approval;
these tools cannot mark a task `complete`. Delegation still requires Focus at one
end, retains stopped-recipient queues, and grants no external communication or
additional permission. A queued, accepted or unconfirmed receipt describes delivery,
not finished work or human approval.

## Runtime checks

The daemon tests use isolated SQLite stores and loopback HTTP. The selected-runtime
tests run the actual executable against deterministic local provider responses with
an empty environment and isolated home. No hosted inference credentials are used.

```sh
cargo test -p oxroute-daemon native_work_runtime_restart_and_partial_delivery_recovery
OXROUTE_TEST_CODEX=/path/to/codex cargo test -p oxroute-daemon native_work_installed_codex_mcp_metadata -- --ignored
OXROUTE_TEST_CLAUDE=/path/to/claude cargo test -p oxroute-daemon native_work_installed_claude_mcp_metadata -- --ignored
```

The runtime fixtures verify one model tool round trip returns a saved task,
verified agent note and stopped-recipient delivery receipt. The restart test checks
stable receipt recovery, distinct identical intentions, conflicting retries,
explicit reuse, ownership, authentication and human-only approval boundaries.
