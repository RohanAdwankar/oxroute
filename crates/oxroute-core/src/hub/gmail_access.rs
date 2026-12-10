//! Gmail is hidden from agents until the user grants a time-boxed window.

use std::collections::BTreeMap;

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
}

/// Pending requests and the expiry time of each agent's active grant.
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct GmailAccess {
    pub requests: Vec<GmailRequest>,
    pub grants: BTreeMap<String, f64>,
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
        self.gmail_access().is_ok_and(|access| access.grants.contains_key(agent_id))
    }

    fn change_gmail_access<T>(&self, change: impl FnOnce(&mut GmailAccess) -> T) -> Result<T> {
        let _held = self.gmail_lock.lock().unwrap();
        let mut access = self.gmail_access()?;
        let out = change(&mut access);
        self.store.set(KEY, &serde_json::to_string(&access)?)?;
        self.emit(Event::Sync);
        Ok(out)
    }

    /// Ask for a window. An agent with a request already waiting gets that one back.
    pub async fn request_gmail_access(&self, agent_id: &str, reason: &str) -> Result<GmailRequest> {
        anyhow::ensure!(self.store.agent(agent_id)?.is_some(), "no such agent");
        let request = self.change_gmail_access(|access| {
            if let Some(existing) = access.requests.iter().find(|request| request.agent_id == agent_id) {
                return (existing.clone(), false);
            }
            let request = GmailRequest { id: uuid::Uuid::new_v4().to_string(), agent_id: agent_id.into(), reason: reason.trim().chars().take(500).collect(), at: now() };
            access.requests.push(request.clone());
            (request, true)
        })?;
        if request.1 {
            self.record(agent_id, EntryKind::Notice, "Requested Gmail access for 2 hours; waiting for approval in the inbox.", "", "");
            if let Err(error) = self.show_gmail_request(&request.0).await {
                tracing::warn!(%error, "could not show the Gmail request in Slack");
            }
        }
        Ok(request.0)
    }

    /// Only the user decides; approval opens a two hour window for that agent.
    pub async fn decide_gmail_access(self: &Arc<Self>, id: &str, approve: bool) -> Result<()> {
        let request = self.change_gmail_access(|access| {
            let at = access.requests.iter().position(|request| request.id == id)?;
            let request = access.requests.remove(at);
            if approve {
                access.grants.insert(request.agent_id.clone(), now() + WINDOW_SECONDS);
            }
            Some(request)
        })?.context("no such request")?;
        let text = if approve { "Gmail access is granted for the next 2 hours. Read it only for the work you asked about; it ends automatically." } else { "Gmail access was declined." };
        self.say_to_annotated(&request.agent_id, text, vec![], true, "gmail-access", "").await
    }

    async fn show_gmail_request(&self, request: &GmailRequest) -> Result<()> {
        let Some(target) = self.home_target(&request.agent_id).await.filter(|target| target.source == crate::source::slack::SOURCE) else { return Ok(()) };
        let Some(source) = self.source(&target.source) else { return Ok(()) };
        let name = self.store.agent(&request.agent_id)?.map_or_else(|| "An agent".into(), |agent| agent.name);
        let reason = if request.reason.is_empty() { String::new() } else { format!(": {}", request.reason) };
        let (allow, decline) = (format!("{COMMAND}allow:{}", request.id), format!("{COMMAND}decline:{}", request.id));
        source.choice_buttons(&target, &format!("{name} asks to read Gmail for 2 hours{reason}"), &[("Allow 2 hours", &allow), ("Decline", &decline)]).await
    }

    /// A button click arrives as a command from the Slack owner; anything else is not ours.
    pub(super) async fn gmail_command(self: &Arc<Self>, name: &str) -> Option<String> {
        let (approve, id) = name.strip_prefix(COMMAND)?.split_once(':').map(|(choice, id)| (choice == "allow", id))?;
        Some(match self.decide_gmail_access(id, approve).await {
            Ok(()) if approve => "Gmail allowed for 2 hours.".into(),
            Ok(()) => "Gmail access declined.".into(),
            Err(_) => "This request was already decided.".into(),
        })
    }

    pub fn revoke_gmail_access(&self, agent_id: &str) -> Result<()> {
        self.change_gmail_access(|access| access.grants.remove(agent_id)).map(|_| ())
    }
}
