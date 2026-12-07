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
