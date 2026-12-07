use super::*;
use crate::store::ConditionObservation;

/// Storage incidents follow typed causes, including contextual error chains.
fn storage_cause(error: &(dyn std::error::Error + 'static)) -> Option<&'static str> {
    if let Some(rusqlite::Error::SqliteFailure(code, _)) = error.downcast_ref::<rusqlite::Error>() {
        if code.code == rusqlite::ErrorCode::DiskFull {
            return Some("database");
        }
    }
    #[cfg(unix)]
    if let Some(error) = error.downcast_ref::<std::io::Error>() {
        match error.raw_os_error() {
            Some(libc::ENOSPC) => return Some("filesystem"),
            Some(libc::EDQUOT) => return Some("quota"),
            _ => {}
        }
    }
    None
}

pub(super) fn storage_failure_kind(error: &anyhow::Error) -> Option<&'static str> {
    error.chain().find_map(storage_cause)
}

impl Hub {
    pub(super) fn storage_condition(
        &self,
        agent: &str,
        source: &str,
        kind: Option<&str>,
        text: &str,
        detail: &str,
    ) -> Result<bool> {
        let _events = self.condition_events.lock().map_err(|_| anyhow::anyhow!("condition event serialization failed"))?;
        let observation = ConditionObservation {
            source,
            kind: kind.unwrap_or(""),
            text,
            detail,
            at: now(),
        };
        let Some(update) = self.store.observe_condition(
            agent,
            "storage",
            kind.map(|_| "unavailable"),
            observation,
        )?
        else {
            return Ok(false);
        };
        self.emit(Event::Timeline {
            entry: Box::new(update.entry),
        });
        if let Some(entry) = update.recovery {
            self.emit(Event::Timeline {
                entry: Box::new(entry),
            });
        }
        Ok(update.transition)
    }

    pub(super) fn clear_fork_condition(&self, agent: &str, text: &str, detail: &str) {
        if let Err(error) = self.storage_condition(agent, "task-forks", None, text, detail) {
            tracing::error!(%error, "could not retain task fork recovery");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn storage_events_follow_durable_observation_order() -> Result<()> {
        let root = std::env::temp_dir().join(new_id("condition-events"));
        std::fs::create_dir_all(&root)?;
        let config_path = root.join("config.toml");
        std::fs::write(&config_path, "owner=\"fixture\"\n")?;
        let hub = Hub::new(Config::load_from(&config_path)?, Store::open(&root.join("state.sqlite3"))?);
        let mut events = hub.subscribe();
        let barrier = Arc::new(std::sync::Barrier::new(16));
        let workers = (0..16).map(|index| {
            let hub = hub.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                for _ in 0..32 {
                    hub.storage_condition("fixture-owner", if index % 2 == 0 {"allocation"} else {"retention"}, Some("filesystem"), "Operation paused", "")?;
                    std::thread::yield_now();
                }
                Ok::<_, anyhow::Error>(())
            })
        }).collect::<Vec<_>>();
        for worker in workers {worker.join().unwrap()?;}
        for expected in 1..=512 {
            let Event::Timeline {entry} = events.try_recv()? else {panic!("Expected a condition update")};
            let output: serde_json::Value = serde_json::from_str(&entry.output)?;
            assert_eq!(output["count"], expected, "Event order must preserve durable observation order across producers");
        }
        assert!(events.try_recv().is_err());
        hub.storage_condition("fixture-owner", "allocation", None, "Operation resumed", "")?;
        hub.storage_condition("fixture-owner", "retention", None, "Operation resumed", "")?;
        let updates = std::iter::from_fn(|| events.try_recv().ok()).collect::<Vec<_>>();
        assert_eq!(updates.len(), 3, "Both recovery updates precede the final recovery notice");
        let Event::Timeline {entry} = &updates[1] else {panic!("Expected final condition update")};
        let output: serde_json::Value = serde_json::from_str(&entry.output)?;
        assert!(output["observations"].as_array().unwrap().iter().all(|item| item["recoveredAt"].is_number()));
        std::fs::remove_dir_all(root)?;
        Ok(())
    }

    #[test]
    fn storage_identity_uses_error_codes_and_preserves_other_failures() {
        let database: anyhow::Error = rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_FULL),
            Some("Allocation refused".into()),
        )
        .into();
        assert_eq!(
            storage_failure_kind(&database.context("Retaining output")),
            Some("database")
        );
        #[cfg(unix)]
        assert_eq!(
            storage_failure_kind(
                &anyhow::Error::from(std::io::Error::from_raw_os_error(libc::ENOSPC))
                    .context("Writing output")
            ),
            Some("filesystem")
        );
        assert_eq!(
            storage_failure_kind(&anyhow::anyhow!(
                "Storage-related words alone are not typed evidence"
            )),
            None
        );
        assert_eq!(
            storage_failure_kind(
                &std::io::Error::from(std::io::ErrorKind::PermissionDenied).into()
            ),
            None
        );
    }
}
