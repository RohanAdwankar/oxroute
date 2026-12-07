//! One interface over the coding agents (Claude Code, Codex) that run your work.
//!
//! The lifecycle is a small lifecycle, with optional active-turn steering:
//!
//! ```text
//! open        attach to a session, or make one
//! start       run a turn
//! interrupt   stop a turn without losing the session
//! steer       add internal context without stopping a turn, when supported
//! events      a stream of what it is doing
//! ```
//!
//! Everything else -- the wire format, whether the model is Claude or GPT,
//! how approvals work -- belongs to the harness. Nothing above this module
//! imports a concrete one.

pub mod claude;
pub mod codex;
pub mod rpc;
mod types;

pub use types::{new_id, Backend, ConversationLine, NativeSession, TurnInput};

use anyhow::Result;
use async_trait::async_trait;
use serde_json::Value;


/// What a harness can actually do, declared rather than discovered.
#[derive(Debug, Clone, Copy)]
pub struct Capabilities {
    /// Branch a session's history into a new one.
    pub fork: bool,
    /// Splice turns into a session's history without running them.
    pub inject: bool,
    /// Reattach to a session after oxroute restarts.
    pub resume: bool,
    /// Add internal context to an active turn without stopping its tools.
    pub steer: bool,
}

/// How a session should be opened.
#[derive(Debug, Clone)]
pub struct SessionSpec {
    pub model: String,
    pub cwd: String,
    /// Resume this session instead of opening a new one.
    pub resume: Option<String>,
    /// Vanishes when the turn ends; used for side questions.
    pub ephemeral: bool,
    pub native_tools: Option<NativeTools>,
    /// Extra environment for the runtime process, set when it is spawned.
    pub env: Vec<(String, String)>,
}

#[derive(Clone)]
pub struct NativeTools {
    pub url: String,
    pub token: String,
}

impl std::fmt::Debug for NativeTools {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {f.debug_struct("NativeTools").field("url", &self.url).finish_non_exhaustive()}
}

#[derive(Debug, Clone)]
pub struct RecoveredTurn {
    pub id: String,
    pub status: String,
    pub items: Vec<Value>,
}

/// What a harness tells us, in oxroute's vocabulary rather than its own.
#[derive(Debug, Clone)]
pub enum HarnessEvent {
    /// A turn is running. `turn_id` identifies it for interruption.
    TurnStarted { session: String, turn_id: String },
    /// Raw item activity, kept untranslated because the progress view wants
    /// the harness's own detail and a lowest common denominator would throw
    /// away the thing that makes it worth watching.
    Item { session: String, item: Value },
    /// Text meant for a person. `final_answer` distinguishes the answer from
    /// the commentary a model emits along the way.
    Message {
        session: String,
        text: String,
        final_answer: bool,
    },
    /// A file the agent wants handed back.
    Artifact { session: String, path: String },
    TurnFinished { session: String, status: String },
    /// The harness renamed the session itself.
    Named { session: String, name: String },
    /// This session is wedged. Distinct from a turn that merely failed.
    SessionError { session: String, message: String },
    /// The Codex transport disconnected. Reconcile durable turns before failing them.
    Down { message: String },
}

impl HarnessEvent {
    pub fn session(&self) -> Option<&str> {
        match self {
            HarnessEvent::TurnStarted { session, .. }
            | HarnessEvent::Item { session, .. }
            | HarnessEvent::Message { session, .. }
            | HarnessEvent::Artifact { session, .. }
            | HarnessEvent::TurnFinished { session, .. }
            | HarnessEvent::Named { session, .. }
            | HarnessEvent::SessionError { session, .. } => Some(session),
            HarnessEvent::Down { .. } => None,
        }
    }
}

#[async_trait]
pub trait Harness: Send + Sync {
    fn backend(&self) -> Backend;
    fn capabilities(&self) -> Capabilities;

    /// Everything this harness is doing. The hub subscribes once at startup
    /// and folds the stream into its own.
    fn events(&self) -> tokio::sync::broadcast::Receiver<HarnessEvent>;

    /// Open or reattach to a session. Returns the harness's own handle for it.
    async fn open(&self, spec: &SessionSpec) -> Result<String>;

    /// Run a turn. Returns the turn id.
    async fn start(&self, session: &str, inputs: Vec<TurnInput>) -> Result<String>;

    async fn interrupt(&self, session: &str, turn_id: &str) -> Result<()>;

    async fn steer(&self, _session:&str, _turn_id:&str, _inputs:Vec<TurnInput>, _request:&str)->Result<()> {
        anyhow::bail!("{} does not support active-turn steering",self.backend())
    }


    /// Branch a session. `exclude_turns` copies the setup but not the history,
    /// which is what a side question wants.
    async fn fork(
        &self,
        session: &str,
        spec: &SessionSpec,
        exclude_turns: bool,
    ) -> Result<String> {
        let _ = (session, spec, exclude_turns);
        anyhow::bail!("{} cannot fork a session", self.backend())
    }

    /// Splice a question and its answer into history without running a turn.
    async fn inject(&self, session: &str, exchanges: &[(String, String)]) -> Result<()> {
        let _ = (session, exchanges);
        anyhow::bail!("{} cannot inject history", self.backend())
    }

    /// Tell the harness what to call this session, where it keeps its own name.
    async fn set_name(&self, session: &str, name: &str) -> Result<()> {
        let _ = (session, name);
        Ok(())
    }

    /// Stop watching a session. Best-effort tidying, never fatal.
    async fn release(&self, session: &str) -> Result<()> {
        let _ = session;
        Ok(())
    }

    /// Reattach to a turn that outlived oxroute and return its current state.
    async fn recover(&self, _session: &str, _spec: &SessionSpec) -> Result<Option<RecoveredTurn>> {
        Ok(None)
    }

    /// Search sessions that exist in the harness's native history.
    async fn search_sessions(&self, _query: &str, _limit: usize) -> Result<Vec<NativeSession>> {
        Ok(vec![])
    }

    /// Resolve one native session again at import time rather than trusting
    /// metadata supplied by a browser.
    async fn find_session(&self, _session: &str) -> Result<Option<NativeSession>> {
        Ok(None)
    }

    async fn session_preview(&self, _session: &str, _limit: usize) -> Result<Vec<ConversationLine>> {
        Ok(vec![])
    }

    /// Card metadata uses a small model independently of turn and routing models.
    async fn metadata(&self, prompt: &str, schema: Value, cwd: &str) -> Result<String> {
        self.oneshot(prompt, schema, cwd).await
    }

    /// Ask the harness to answer a one-shot prompt on a throwaway session.
    /// Used for naming; a harness that cannot do it cheaply should say so.
    async fn oneshot(&self, _prompt: &str, _schema: Value, _cwd: &str) -> Result<String> {
        anyhow::bail!("{} has no cheap one-shot path", self.backend())
    }
}
