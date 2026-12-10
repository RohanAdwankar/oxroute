//! Gmail is hidden from agents until the user grants a time-boxed window; Focus can be given a standing one.

use std::collections::{BTreeMap, BTreeSet};

use super::*;

const KEY: &str = "gmail-access";
const COMMAND: &str = "gmail-access:";
const WINDOW_SECONDS: f64 = 7200.;

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GmailRequest {
    pub id: String,
    pub agent_id: String,
    pub reason: String,
    pub at: f64,
    /// When the request last appeared in Slack, so a re-ask can bring back a card that was never shown.
    #[serde(default)]
    pub shown: f64,
}

/// Pending requests, the expiry of each agent's two hour window, and the agents the user has given standing access.
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct GmailAccess {
    pub requests: Vec<GmailRequest>,
    pub grants: BTreeMap<String, f64>,
    #[serde(default)]
    pub standing: BTreeSet<String>,
}

impl Hub {
    pub fn gmail_access(&self) -> Result<GmailAccess> {
        let mut access: GmailAccess = match self.store.get(KEY)? {
            Some(raw) => serde_json::from_str(&raw)?,
            None => GmailAccess::default(),
        };
        let current = now();
        access.grants.retain(|_, expires| *expires > current);
        Ok(access)
    }

    pub fn gmail_allowed(&self, agent_id: &str) -> bool {
        self.gmail_access().is_ok_and(|access| access.grants.contains_key(agent_id) || access.standing.contains(agent_id))
    }

    fn change_gmail_access<T>(&self, change: impl FnOnce(&mut GmailAccess) -> T) -> Result<T> {
        let _held = self.gmail_lock.lock().unwrap();
        let mut access = self.gmail_access()?;
        let out = change(&mut access);
        self.store.set(KEY, &serde_json::to_string(&access)?)?;
        self.emit(Event::Sync);
        Ok(out)
    }

    /// Ask for a window. An agent with a request already waiting gets that one back, and its card returns to Slack if it has not been there lately.
    pub async fn request_gmail_access(&self, agent_id: &str, reason: &str) -> Result<GmailRequest> {
        anyhow::ensure!(self.store.agent(agent_id)?.is_some(), "no such agent");
        anyhow::ensure!(!self.gmail_allowed(agent_id), "Gmail access is already granted");
        let (request, announce) = self.change_gmail_access(|access| {
            let current = now();
            if let Some(existing) = access.requests.iter_mut().find(|request| request.agent_id == agent_id) {
                let stale = existing.shown < current - 600.;
                if stale { existing.shown = current; }
                return (existing.clone(), stale);
            }
            let request = GmailRequest { id: uuid::Uuid::new_v4().to_string(), agent_id: agent_id.into(), reason: reason.trim().chars().take(500).collect(), at: current, shown: current };
            access.requests.push(request.clone());
            (request, true)
        })?;
        if announce {
            self.record(agent_id, EntryKind::Notice, "Requested Gmail access; waiting for approval in the inbox.", "", "");
            if let Err(error) = self.show_gmail_request(&request).await {
                tracing::warn!(%error, "could not show the Gmail request in Slack");
            }
        }
        Ok(request)
    }

    /// Only the user decides; approval opens a two hour window for that agent.
    pub async fn decide_gmail_access(self: &Arc<Self>, id: &str, approve: bool, always: bool) -> Result<()> {
        let focus = self.focus_agent_id()?;
        let request = self.change_gmail_access(|access| {
            let at = access.requests.iter().position(|request| request.id == id)?;
            if always && focus.as_deref() != Some(access.requests[at].agent_id.as_str()) { return Some(Err(anyhow::anyhow!("only Focus can be given standing access"))); }
            let request = access.requests.remove(at);
            match (approve, always) {
                (true, true) => { access.standing.insert(request.agent_id.clone()); }
                (true, false) => { access.grants.insert(request.agent_id.clone(), now() + WINDOW_SECONDS); }
                _ => {}
            }
            Some(Ok(request))
        })?.context("no such request")??;
        let text = if approve && always { "Gmail access is granted until the user revokes it. It is read-only; read it only for the work you were asked to do." } else if approve { "Gmail access is granted for the next 2 hours. Read it only for the work you asked about; it ends automatically." } else { "Gmail access was declined." };
        self.say_to_annotated(&request.agent_id, text, vec![], true, "gmail-access", "").await
    }

    async fn show_gmail_request(&self, request: &GmailRequest) -> Result<()> {
        let Some(target) = self.home_target(&request.agent_id).await.filter(|target| target.source == crate::source::slack::SOURCE) else { return Ok(()) };
        let Some(source) = self.source(&target.source) else { return Ok(()) };
        let name = self.store.agent(&request.agent_id)?.map_or_else(|| "An agent".into(), |agent| agent.name);
        let reason = if request.reason.is_empty() { String::new() } else { format!(": {}", request.reason) };
        let button = |choice: &str| format!("{COMMAND}{choice}:{}", request.id);
        let (allow, always, decline) = (button("allow"), button("always"), button("decline"));
        let mut choices = vec![("Allow 2 hours", allow.as_str())];
        if self.focus_agent_id()?.as_deref() == Some(request.agent_id.as_str()) { choices.push(("Always allow", always.as_str())); }
        choices.push(("Decline", decline.as_str()));
        source.choice_buttons(&target, &format!("{name} asks to read Gmail{reason}"), &choices).await
    }

    /// A button click arrives as a command from the Slack owner; anything else is not ours.
    pub(super) async fn gmail_command(self: &Arc<Self>, name: &str) -> Option<String> {
        let (choice, id) = name.strip_prefix(COMMAND)?.split_once(':')?;
        let (approve, always) = (choice != "decline", choice == "always");
        Some(match self.decide_gmail_access(id, approve, always).await {
            Ok(()) if always => "Gmail allowed until you revoke it.".into(),
            Ok(()) if approve => "Gmail allowed for 2 hours.".into(),
            Ok(()) => "Gmail access declined.".into(),
            Err(_) => "This request was already decided.".into(),
        })
    }

    pub fn revoke_gmail_access(&self, agent_id: &str) -> Result<()> {
        self.change_gmail_access(|access| (access.grants.remove(agent_id), access.standing.remove(agent_id))).map(|_| ())
    }
}
