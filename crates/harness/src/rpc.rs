//! A child process that speaks newline-delimited JSON on stdin and stdout.
//!
//! Both harnesses are this shape -- `codex app-server` and `claude -p
//! --output-format stream-json` -- so the plumbing lives here once. Reading
//! happens on its own task, because the alternative is blocking the whole
//! router on an agent that has gone quiet.

use std::process::Stdio;

use anyhow::{Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::mpsc;
use tokio_tungstenite::{connect_async_with_config, tungstenite::{protocol::WebSocketConfig, Message}};

/// Variables that tell a coding agent it is already inside one.
///
/// oxroute is very often started from a session of the very thing it is about
/// to spawn, and the agents refuse to nest: Claude Code exits outright rather
/// than launching inside another Claude Code session.
const NESTING: &[&str] = &["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_SANDBOX"];

/// Secrets that belong to oxroute and have no business in a child's
/// environment, where a model could read them back out. Besides these two,
/// anything oxroute names for its own connectors or credentials is held back;
/// `OXROUTE_URL` and `OXROUTE_AGENT_ID`, which agents use, are not.
const WITHHELD: &[&str] = &["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN"];

fn withheld(name: &str) -> bool {
    WITHHELD.contains(&name)
        || name.strip_prefix("OXROUTE_").is_some_and(|rest| {
            ["SLACK_", "GMAIL_", "MCP_"].iter().any(|prefix| rest.starts_with(prefix))
                || ["TOKEN", "SECRET", "PASSWORD", "KEY"].iter().any(|word| rest.contains(word))
        })
}

pub struct JsonChild {
    child: Child,
    writes: mpsc::UnboundedSender<String>,
}

/// A reconnectable newline-free JSON peer over WebSocket.
///
/// Unlike [`JsonChild`], this owns no process. The app-server can therefore
/// outlive whichever oxroute daemon happens to be connected to it.
pub struct JsonSocket {
    writes: mpsc::UnboundedSender<String>,
}

impl JsonSocket {
    pub async fn connect(url: &str) -> Result<(Self, mpsc::UnboundedReceiver<Result<Value, String>>)> {
        let mut attempts = 0;
        let socket = loop {
            // The local protocol carries complete histories and tool output.
            // WebSocket frame boundaries must not impose content limits.
            match connect_async_with_config(url, Some(WebSocketConfig {
                max_message_size: None,
                max_frame_size: None,
                ..WebSocketConfig::default()
            }), false).await {
                Ok((socket, _)) => break socket,
                Err(error) => {
                    attempts += 1;
                    if attempts >= 100 {
                        return Err(error)
                        .with_context(|| format!("connecting to Codex app-server at {url}"));
                    }
                }
            }
            // The sidecar and router start together. Bound the readiness wait
            // without teaching normal request failures to retry themselves.
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        };
        let mut socket = socket;
        let (writes, mut pending) = mpsc::unbounded_channel::<String>();
        let (lines, rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            let reason = loop {
                tokio::select! {
                    text = pending.recv() => {
                        let Some(text) = text else { break "client disconnected".to_string() };
                        if let Err(error) = socket.send(Message::Text(text)).await {
                            break error.to_string();
                        }
                    }
                    frame = socket.next() => match frame {
                        Some(Ok(message @ (Message::Text(_) | Message::Binary(_)))) => {
                            if let Some(value) = message.into_text().ok().and_then(|text| serde_json::from_str(&text).ok()) {
                                if lines.send(Ok(value)).is_err() { break "client disconnected".to_string() }
                            }
                        },
                        Some(Ok(Message::Close(frame))) => break format!("peer closed the connection: {frame:?}"),
                        Some(Ok(_)) => {},
                        Some(Err(error)) => break error.to_string(),
                        None => break "connection ended without a close frame".to_string(),
                    }
                }
            };
            let _ = lines.send(Err(format!("Codex app-server connection lost: {reason}")));
        });
        Ok((JsonSocket { writes }, rx))
    }

    pub fn send(&self, value: &Value) -> Result<()> {
        self.writes
            .send(serde_json::to_string(value)?)
            .map_err(|_| anyhow::anyhow!("the Codex app-server connection has closed"))
    }
}

impl JsonChild {
    /// Spawn `argv` and start pumping. Every parsed line arrives on the
    /// returned receiver; a `None` means the process has gone.
    pub fn spawn(
        argv: &[String],
        cwd: Option<&str>,
        env: &[(String, String)],
    ) -> Result<(Self, mpsc::UnboundedReceiver<Value>)> {
        let (program, args) = argv
            .split_first()
            .context("a command needs at least a program name")?;

        let mut command = Command::new(program);
        command
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .envs(env.iter().map(|(k, v)| (k, v)));
        if let Some(dir) = cwd.filter(|d| !d.is_empty()) {
            command.current_dir(dir);
        }
        for name in NESTING.iter().map(|name| name.to_string()).chain(std::env::vars().map(|(name, _)| name).filter(|name| withheld(name))) {
            command.env_remove(name);
        }

        let mut child = command
            .spawn()
            .with_context(|| format!("spawning {program}"))?;

        let mut stdin = child.stdin.take().context("child stdin was not piped")?;
        let stdout = child.stdout.take().context("child stdout was not piped")?;
        let stderr = child.stderr.take().context("child stderr was not piped")?;

        let (writes, mut pending) = mpsc::unbounded_channel::<String>();
        tokio::spawn(async move {
            while let Some(line) = pending.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
                if stdin.flush().await.is_err() {
                    break;
                }
            }
        });

        let (lines, rx) = mpsc::unbounded_channel::<Value>();
        let program_name = program.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }
                match serde_json::from_str::<Value>(line) {
                    // Not every line is ours: banners, warnings, progress bars.
                    Err(_) => tracing::debug!(target: "oxroute::rpc", %program_name, line, "unparsed"),
                    Ok(value) => {
                        if lines.send(value).is_err() {
                            break;
                        }
                    }
                }
            }
        });

        let program_name = program.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                if !line.trim().is_empty() {
                    tracing::debug!(target: "oxroute::rpc", %program_name, line, "stderr");
                }
            }
        });

        Ok((JsonChild { child, writes }, rx))
    }

    pub fn send(&self, value: &Value) -> Result<()> {
        let mut line = serde_json::to_string(value)?;
        line.push('\n');
        self.writes
            .send(line)
            .map_err(|_| anyhow::anyhow!("the child process has gone away"))?;
        Ok(())
    }

    pub async fn shutdown(&mut self) {
        // Closing stdin is the polite ask; both harnesses exit on EOF.
        drop(std::mem::replace(&mut self.writes, mpsc::unbounded_channel().0));
        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), self.child.wait()).await;
        let _ = self.child.start_kill();
    }
}

/// Environment for a child, with oxroute's own secrets and nesting markers
/// taken out. Exposed for callers that build a command themselves.
pub fn child_env() -> Vec<(String, String)> {
    std::env::vars()
        .filter(|(k, _)| !NESTING.contains(&k.as_str()) && !withheld(k))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[cfg(unix)]
    async fn a_child_loses_oxroute_credentials_and_keeps_the_rest() {
        let held = ["OXROUTE_MCP_TOKEN", "OXROUTE_SLACK_APP_TOKEN", "OXROUTE_SLACK_ANYTHING", "OXROUTE_GMAIL_TOKEN_FILE", "OXROUTE_NEW_CONNECTOR_SECRET", "SLACK_BOT_TOKEN"];
        let kept = ["OXROUTE_URL", "OXROUTE_AGENT_ID", "OXROUTE_LOG", "UNRELATED_SETTING"];
        for name in held.iter().chain(&kept) { unsafe { std::env::set_var(name, "present") }; }
        let names = held.iter().chain(&kept).map(|name| format!("\\\"{name}\\\":\\\"${{{name}-absent}}\\\"")).collect::<Vec<_>>().join(",");
        let script = format!("echo \"{{{names}}}\"");
        let (_child, mut lines) = JsonChild::spawn(&["sh".into(), "-c".into(), script], None, &[("OXROUTE_SPAWN_ONLY".into(), "present".into())]).unwrap();
        let seen = lines.recv().await.unwrap();
        for name in held { assert_eq!(seen[name], "absent", "{name} reached the child"); }
        for name in kept { assert_eq!(seen[name], "present", "{name} was removed"); }
    }

    #[tokio::test]
    async fn socket_preserves_large_protocol_messages_and_reports_disconnects() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            for size in [20 << 20, 65 << 20] {
                let message = serde_json::json!({"output":"z".repeat(size)}).to_string();
                socket.send(Message::Text(message)).await.unwrap();
            }
            socket.close(None).await.unwrap();
        });
        let (_socket, mut messages) = JsonSocket::connect(&url).await.unwrap();
        for size in [20 << 20, 65 << 20] {
            let value = messages.recv().await.unwrap().unwrap();
            assert_eq!(value["output"].as_str().unwrap().len(), size);
        }
        let error = messages.recv().await.unwrap().unwrap_err();
        assert!(error.contains("peer closed the connection"), "{error}");
        assert!(!error.contains("app-server exited"));
        server.await.unwrap();
    }
}
