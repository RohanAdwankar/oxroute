use super::*;
use crate::store::ForkMerge;

pub(super) struct Admission {
    _guard: tokio::sync::OwnedRwLockReadGuard<()>,
    store: Arc<Store>,
    key: String,
    agent: String,
}
impl Admission {
    pub(super) fn starting(&self) -> Result<()> {
        self.store
            .save_fork_admission(&self.key, &self.agent, "starting")
    }
}
impl Drop for Admission {
    fn drop(&mut self) {
        if let Err(error) = self.store.clear_fork_admission(&self.key) {
            tracing::warn!(%error, "conversation admission cleanup deferred");
        }
    }
}

impl Hub {
    pub(super) async fn admit(&self, agent: &str, stage: &str) -> Result<Admission> {
        let guard = self.admission_for(agent).read_owned().await;
        let key = format!("fork-admission:{}", new_id("operation"));
        self.store.save_fork_admission(&key, agent, stage)?;
        Ok(Admission {
            _guard: guard,
            store: self.store.clone(),
            key,
            agent: agent.into(),
        })
    }

    pub(super) fn admission_for(&self, agent: &str) -> Arc<tokio::sync::RwLock<()>> {
        self.admissions
            .lock()
            .unwrap()
            .entry(agent.into())
            .or_insert_with(|| Arc::new(tokio::sync::RwLock::new(())))
            .clone()
    }

    pub(super) fn context_boundary(&self, agent: &str) -> Arc<AsyncMutex<()>> {
        self.context_boundaries
            .lock()
            .unwrap()
            .entry(agent.into())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }

    fn merge_pair(&self, child_id: &str) -> Result<(Agent, Agent)> {
        let child = self.store.agent(child_id)?.context("no such agent")?;
        anyhow::ensure!(
            self.store.fork_children(child_id)?.is_empty(),
            "merge or archive this fork's child panes first"
        );
        let parent_id = self
            .store
            .fork_parent(child_id)?
            .context("this session is not a fork")?;
        let parent = self
            .store
            .agent(&parent_id)?
            .context("the parent session no longer exists")?;
        anyhow::ensure!(
            parent.backend == child.backend,
            "a fork can only merge into the same backend"
        );
        anyhow::ensure!(
            self.harness(parent.backend).capabilities().inject,
            "this backend cannot merge forks"
        );
        anyhow::ensure!(
            self.store
                .timeline(child_id, usize::MAX)?
                .iter()
                .any(|entry| entry.kind == EntryKind::ForkedFrom && entry.detail == parent.id),
            "the direct fork point is missing"
        );
        Ok((parent, child))
    }

    /// Accepted operations wait on durable intent rather than stopping active
    /// work. Revalidate and collect results only after both conversations settle.
    pub async fn merge(self: &Arc<Self>, child_id: &str) -> Result<Agent> {
        let (parent, _) = self.merge_pair(child_id)?;
        self.store.request_fork_merge(child_id, &parent.id)?;
        self.emit(Event::Sync);
        self.dispatch_fork_merges().await?;
        if let Some(saved) = self.store.fork_merge(child_id)? {
            anyhow::ensure!(
                saved.state != "failed",
                "{}",
                saved.error.as_deref().unwrap_or("Fork merge failed")
            );
        }
        Ok(parent)
    }

    pub async fn dispatch_fork_merges(self: &Arc<Self>) -> Result<()> {
        for raw in self.store.values_with_prefix("fork-merge:")? {
            let intent: ForkMerge = serde_json::from_str(&raw)?;
            if intent.state != "queued" {
                continue;
            }
            let mut ids = [&intent.child_id, &intent.parent_id];
            ids.sort();
            let first = self.lock_for(ids[0]).await;
            let second = self.lock_for(ids[1]).await;
            let first_admission = self.admission_for(ids[0]);
            let second_admission = self.admission_for(ids[1]);
            let Ok(_first_admission) = first_admission.try_write_owned() else {
                continue;
            };
            let Ok(_second_admission) = second_admission.try_write_owned() else {
                continue;
            };
            let Ok(_first) = first.try_lock_owned() else {
                continue;
            };
            let Ok(_second) = second.try_lock_owned() else {
                continue;
            };
            if self
                .store
                .fork_merge(&intent.child_id)?
                .is_none_or(|saved| saved.state != "queued")
            {
                continue;
            }
            if let Err(error) = self.finish_merge(&intent) {
                let mut failed = intent.clone();
                failed.state = "failed".into();
                failed.error = Some(error.to_string());
                self.store.set(
                    &format!("fork-merge:{}", intent.child_id),
                    &serde_json::to_string(&failed)?,
                )?;
                for id in [&intent.child_id, &intent.parent_id] {
                    self.record(
                        id,
                        EntryKind::Notice,
                        &format!("Fork merge failed: {error}"),
                        "",
                        "",
                    );
                }
                self.emit(Event::Sync);
            }
        }
        Ok(())
    }

    fn finish_merge(&self, intent: &ForkMerge) -> Result<()> {
        let (parent, child) = self.merge_pair(&intent.child_id)?;
        anyhow::ensure!(
            parent.id == intent.parent_id,
            "the merge destination changed"
        );
        if child.status == AgentStatus::Working || parent.status == AgentStatus::Working {
            return Ok(());
        }
        let timeline = self.store.timeline(&child.id, usize::MAX)?;
        let fork_at = timeline
            .iter()
            .rposition(|entry| entry.kind == EntryKind::ForkedFrom && entry.detail == parent.id)
            .context("the direct fork point is missing")?;
        let after = timeline[fork_at].id.max(intent.after_entry);
        let mut exchanges = self.store.merged_context(&child.id, after)?;
        let mut pending: Option<(String, Vec<String>)> = None;
        for entry in timeline.iter().filter(|entry| entry.id > after) {
            match entry.kind {
                EntryKind::Received | EntryKind::You => {
                    if let Some((question, answers)) = pending.take() {
                        exchanges.push((question, answers.join("\n\n")));
                    }
                    pending = Some((self.with_quote_context(&child.id, &entry.text)?, Vec::new()));
                }
                EntryKind::Said | EntryKind::Commentary => {
                    if let Some((_, answers)) = &mut pending {
                        answers.push(entry.text.clone());
                    }
                }
                _ => {}
            }
        }
        if let Some((question, answers)) = pending {
            exchanges.push((question, answers.join("\n\n")));
        }
        let context = exchanges
            .iter()
            .map(|(q, a)| format!("User:\n{q}\n\nAssistant:\n{a}"))
            .collect::<Vec<_>>()
            .join("\n\n");
        // Existing pending-context delivery folds this import into the next
        // parent turn. No non-idempotent harness write precedes the transaction.
        if self.store.finish_fork_merge(
            intent,
            timeline.last().map_or(after, |entry| entry.id),
            &format!("Context imported from fork {} ({})", child.name, child.id),
            &context,
        )? {
            self.emit(Event::Sync);
        }
        Ok(())
    }

    pub(super) fn recover_fork_admissions(&self) -> Result<()> {
        for raw in self.store.values_with_prefix("fork-admission:")? {
            let admission: serde_json::Value = serde_json::from_str(&raw)?;
            let agent = admission["agent"]
                .as_str()
                .context("missing admission owner")?;
            if admission["stage"] == "interrupted" {
                continue;
            }
            for raw in self.store.values_with_prefix("fork-merge:")? {
                let mut intent: ForkMerge = serde_json::from_str(&raw)?;
                if intent.state == "queued"
                    && (intent.child_id == agent || intent.parent_id == agent)
                {
                    intent.state = "failed".into();
                    intent.error = Some("A queued conversation operation was interrupted. Resume that conversation before retrying the merge.".into());
                    self.store.set(
                        &format!("fork-merge:{}", intent.child_id),
                        &serde_json::to_string(&intent)?,
                    )?;
                    for id in [&intent.child_id, &intent.parent_id] {
                        self.record(
                            id,
                            EntryKind::Notice,
                            &format!("Fork merge failed: {}", intent.error.as_deref().unwrap()),
                            "",
                            "",
                        );
                    }
                }
            }
            self.store.save_fork_admission(
                admission["key"].as_str().context("missing admission key")?,
                agent,
                "interrupted",
            )?;
        }
        Ok(())
    }

    pub(super) fn watch_fork_merges(self: &Arc<Self>) {
        let hub = self.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(std::time::Duration::from_millis(500));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tick.tick().await;
                if let Err(error) = hub.dispatch_fork_merges().await {
                    tracing::warn!(%error, "fork merge dispatch failed");
                }
            }
        });
    }
}
