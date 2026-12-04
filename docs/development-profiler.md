# Development Speed Profiler

The read-only profiler at `/profiler` measures request revisions against retained structured completion evidence. It does not change tasks, permissions, source messages, or deployment state.

## Measurement Boundaries

The initial cohort contains the latest 100 current structured completions notified in a selected interval of up to 30 days. Each record binds the actual human revision to its source-owned result records and Focus notification. Prepared, validated and live qualifications remain separate. The first cited result timestamp is a result-evidence bound, not an independently observed deployment timestamp. Unpublished requests and requests without structured completion records are outside this cohort; the interface states that scope explicitly.

Completed Codex turns are reconstructed from native `task_started`/`task_complete` events. Tool calls and outputs are paired by invocation identity. Runtime history reads are limited to the last 64 MiB of each current native session and cached for one minute. Tail truncation, unavailable histories and malformed records are surfaced. Open turns are not credited as completed work. Turn overlap is a conversation-activity observation, not proof of request-specific work or model computation. Focus activity and tool intervals are shown independently from the outcome owner. Tool wall time includes transport and execution.

Mutually exclusive owner, Focus, parallel and unclassified segments partition the request-to-result window exactly once. Agent turn totals and tool interval unions remain separate from that wall-time denominator. User waiting and confirmed idle require positive historical state evidence; gaps and old waiting statuses do not establish either. Current history does not support a reliable allocation between model computation, round trips and tool execution, nor a complete fleet SLA. The interface reports these limits rather than assigning gaps to the user or to inactivity.

## Coordination Efficiency

Coordinator administration is a first-class cost, distinct from implementation. Batch compatible small operations, consume native structured receipts directly, and send one necessary handoff with the relevant evidence. Avoid duplicate note/readback cycles and separate round trips solely to generate identifiers when the same authorized operation can provide them. Preserve required source inspection, evidence validation, consent and independent review. Record observable tool and coordinator intervals separately; never classify bookkeeping as productive implementation or as waiting for the user.
