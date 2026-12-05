# Terminal Activity

Owned terminal panes notify their conversation when human input or new output needs attention. Existing terminal grants and shared-shell priority still govern input; a notice grants no access and never repeats a command.

- Human input creates a durable, coalesced observation containing no input text. Passwords and other stdin are excluded from wake payloads.
- Ordinary output observed during an active owner turn establishes the current baseline. Human intervention remains pending until the owner is idle.
- Notices wait for two seconds of quiet input/output, or ten seconds of continuous activity, and are limited to one per terminal every thirty seconds.
- Persisted observations, output fingerprints and accepted-turn receipts prevent restart replay. Live terminal content stays in the existing terminal storage, not in observation metadata.
- Background notices cannot cross a human stop or wake an archived conversation. A revoked owner grant pauses observation delivery. Surviving tmux sessions reattach; observation never recreates a missing shell.

The notice directs the owner to read current output and execution state. Output arrival is not proof of command success; only an actual exit status establishes completion.

Terminal request failures identify input, output, resize, history, access, priority or session operations. Recovery clears only the matching operation's error. A lost input response leaves delivery unconfirmed: successful polling preserves terminal output without replaying accepted input.
