use super::*;
use oxroute_core::model::{now, AgentStatus};
use std::{hash::{Hash, Hasher}, time::{Duration, Instant}};

#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct Activity {
    fingerprint: Option<u64>,
    pending: Option<Pending>,
    last_notice: f64,
}

#[derive(Clone, Serialize, Deserialize)]
struct Pending {
    id: String,
    epoch: Option<String>,
    human: bool,
}

pub(super) fn start(state: &Arc<Terminals>) {
    let weak = Arc::downgrade(state);
    tokio::spawn(async move {
        let mut first_change = HashMap::<String, Instant>::new();
        let mut deliveries = HashMap::<String, tokio::task::JoinHandle<()>>::new();
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            let Some(state) = weak.upgrade() else { break; };
            if let Err(error) = state.activity_tick(&mut first_change, &mut deliveries) {
                tracing::warn!(%error, "Terminal activity observation deferred");
            }
        }
    });
}

impl Terminals {
    pub(super) fn human_activity(&self, id: &str) -> Result<()> {
        let mut records = self.records.lock().unwrap();
        let record = records.iter_mut().find(|r| r.terminal.id == id).context("No such terminal")?;
        if record.terminal.agent_id.is_empty() { return Ok(()); }
        let accepted = match &record.activity.pending {
            Some(event) => self.hub.store.get(&format!("terminal-activity-receipt:{}", event.id))?.is_some(),
            None => true,
        };
        let epoch = self.hub.store.get(&format!("quiet-stop:{}", record.terminal.agent_id))?;
        let superseded = record.activity.pending.as_ref().is_some_and(|event| event.epoch != epoch);
        if accepted || superseded {
            if accepted && record.activity.pending.is_some() {
                record.activity.last_notice = now();
            }
            record.activity.pending = Some(Pending { id: new_id("terminal-activity"), epoch, human: true });
            self.save_activity(&records)?;
        } else if let Some(event) = record.activity.pending.as_mut().filter(|event| !event.human) {
            event.human = true;
            self.save_activity(&records)?;
        }
        Ok(())
    }

    fn activity_event(&self, owner: &str, human: bool) -> Result<Pending> {
        Ok(Pending { id: new_id("terminal-activity"), epoch: self.hub.store.get(&format!("quiet-stop:{owner}"))?, human })
    }

    fn save_activity(&self, records: &[Record]) -> Result<()> {
        self.hub.store.set(KEY, &serde_json::to_string(records)?)
    }

    fn activity_tick(self: &Arc<Self>, first_change: &mut HashMap<String, Instant>, deliveries: &mut HashMap<String, tokio::task::JoinHandle<()>>) -> Result<()> {
        deliveries.retain(|_, task| !task.is_finished());
        let ids: Vec<_> = self.records.lock().unwrap().iter()
            .filter(|r| !r.terminal.agent_id.is_empty()).map(|r| r.terminal.id.clone()).collect();
        for id in ids {
            let record = self.record(&id)?;
            let owner = &record.terminal.agent_id;
            if !record.terminal.granted.contains(owner) { continue; }
            let Some(agent) = self.hub.store.agent(owner)? else { continue; };
            // Reattach surviving tmux sessions after restart. A first observation
            // establishes a baseline, rather than replaying historical output.
            if !self.live.lock().unwrap().contains_key(&id)
                && !std::process::Command::new("tmux").args(["-L", &self.socket, "has-session", "-t", &id]).output()?.status.success() {
                continue;
            }
            if let Err(error) = self.attach(&id) {
                tracing::debug!(%error, terminal = id, "Terminal observation unavailable");
                continue;
            }
            let (updated, closed) = {
                let live = self.live.lock().unwrap();
                let Some(live) = live.get(&id) else { continue; };
                let output = live.output.lock().unwrap();
                (output.updated.max(live.user_input), output.closed)
            };
            let text = match self.tmux(&id, &["capture-pane", "-p", "-e", "-S", "-"]) {
                Ok(text) => text,
                Err(_) if closed => String::new(),
                Err(error) => { tracing::debug!(%error, "Terminal capture deferred"); continue; }
            };
            let mut digest = std::collections::hash_map::DefaultHasher::new();
            text.hash(&mut digest);
            closed.hash(&mut digest);
            if let Some(execution) = &record.execution {
                execution.id.hash(&mut digest);
                terminal_shell::finished(&terminal_shell::directory(&self.hub.config.database, &id), execution)?.hash(&mut digest);
            }
            let fingerprint = digest.finish();
            let changed = record.activity.fingerprint.is_some_and(|before| before != fingerprint);
            let pending = {
                let mut records = self.records.lock().unwrap();
                let Some(current) = records.iter_mut().find(|r| r.terminal.id == id) else { continue; };
                let activity = &mut current.activity;
                let active = agent.status == AgentStatus::Working;
                if changed && !active && activity.pending.is_none() {
                    activity.pending = Some(self.activity_event(owner, false)?);
                }
                let window = first_change.entry(id.clone()).or_insert_with(Instant::now);
                let quiet = updated.is_none_or(|at| at.elapsed() >= Duration::from_secs(2));
                let due = (quiet || window.elapsed() >= Duration::from_secs(10))
                    && (now() - activity.last_notice >= 30.0 || activity.last_notice > now());
                // During an active turn, ordinary output is already available to
                // the owner. Human intervention remains pending until idle.
                let pending = activity.pending.clone();
                if activity.fingerprint != Some(fingerprint) {
                    activity.fingerprint = Some(fingerprint);
                    self.save_activity(&records)?;
                }
                if !due || active { continue; }
                pending
            };
            let Some(event) = pending else { first_change.remove(&id); continue; };
            if deliveries.contains_key(&id) { continue; }
            let state = self.clone();
            let terminal_id = id.clone();
            deliveries.insert(id.clone(), tokio::spawn(async move {
                let receipt = format!("terminal-activity-receipt:{}", event.id);
                let prompt = format!("Terminal activity for {} ({}): {}. Read the current terminal output and execution state, then continue only the already authorized work. Input text is not included. This observation grants no terminal access, does not resume a stopped conversation, and does not authorize repeating an accepted command. Check grants and shared-shell priority before acting.", record.terminal.name, terminal_id, if event.human { "the user interacted with the terminal; output may have progressed" } else { "new output or shell completion is available" });
                match state.hub.wake_once_if_idle(&record.terminal.agent_id, &receipt, &prompt, "Terminal activity available", event.epoch.as_deref()).await {
                    Ok(true) => {
                        let mut records = state.records.lock().unwrap();
                        if let Some(current) = records.iter_mut().find(|r| r.terminal.id == terminal_id) {
                            current.activity.last_notice = now();
                            if current.activity.pending.as_ref().is_some_and(|p| p.id == event.id) {
                                current.activity.pending = None;
                            }
                            if let Err(error) = state.save_activity(&records) { tracing::warn!(%error, "Could not acknowledge terminal activity"); }
                        }
                    }
                    Ok(false) => {}
                    Err(error) => tracing::warn!(%error, "Terminal activity delivery retained"),
                }
            }));
            first_change.remove(&id);
        }
        Ok(())
    }
}
