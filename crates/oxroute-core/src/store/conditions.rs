use super::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub(crate) struct ConditionObservation<'a> {
    pub source: &'a str,
    pub kind: &'a str,
    pub text: &'a str,
    pub detail: &'a str,
    pub at: f64,
}

pub(crate) struct ConditionUpdate {
    pub entry: Entry,
    pub transition: bool,
    pub recovery: Option<Entry>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ObservationHistory {
    count: u64,
    first_at: f64,
    last_at: f64,
    first_text: String,
    last_text: String,
    first_detail: String,
    last_detail: String,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConditionSource {
    active: bool,
    recovered_at: Option<f64>,
    details: BTreeMap<String, ObservationHistory>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConditionState {
    condition: String,
    entry_id: i64,
    count: u64,
    first_at: f64,
    last_at: f64,
    sources: BTreeMap<String, ConditionSource>,
}

impl Store {
    /// Persist one incident, bounded per-kind observations, and its notification atomically.
    pub(crate) fn observe_condition(
        &self,
        agent: &str,
        operation: &str,
        condition: Option<&str>,
        observation: ConditionObservation<'_>,
    ) -> Result<Option<ConditionUpdate>> {
        anyhow::ensure!(
            !operation.is_empty()
                && !observation.source.is_empty()
                && condition.is_none_or(|value| !value.is_empty()),
            "condition identity is empty"
        );
        self.with(|c| {
            let tx = rusqlite::Transaction::new_unchecked(c, rusqlite::TransactionBehavior::Immediate)?;
            let key = format!("condition-notice:{agent}:{operation}");
            let previous: Option<String> = tx.query_row("SELECT value FROM kv WHERE key=?1", [&key], |row| row.get(0)).optional()?;
            let previous = previous.map(|value| serde_json::from_str::<ConditionState>(&value)).transpose()?;
            let mut recovery = None;
            let (state, transition) = if let Some(condition) = condition {
                let transition = previous.as_ref().is_none_or(|state| state.condition != condition);
                let mut state = match previous.filter(|state| state.condition == condition) {
                    Some(state) => state,
                    None => {
                        let entry = Self::insert_entry(&tx, agent, observation.at, EntryKind::Notice, observation.text, observation.detail, "", "", "")?;
                        ConditionState {condition: condition.into(), entry_id: entry.id, count: 0, first_at: observation.at, last_at: observation.at, sources: BTreeMap::new()}
                    }
                };
                state.count = state.count.saturating_add(1);
                state.last_at = observation.at;
                let source = state.sources.entry(observation.source.into()).or_default();
                source.active = true;
                source.recovered_at = None;
                let detail = source.details.entry(observation.kind.into()).or_insert_with(|| ObservationHistory {count: 0, first_at: observation.at, last_at: observation.at, first_text: observation.text.into(), last_text: observation.text.into(), first_detail: observation.detail.into(), last_detail: observation.detail.into()});
                detail.count = detail.count.saturating_add(1);
                detail.last_at = observation.at;
                detail.last_text = observation.text.into();
                detail.last_detail = observation.detail.into();
                (state, transition)
            } else {
                let Some(mut state) = previous else {return Ok(None)};
                let Some(source) = state.sources.get_mut(observation.source).filter(|source| source.active) else {return Ok(None)};
                source.active = false;
                source.recovered_at = Some(observation.at);
                if !state.sources.values().any(|source| source.active) {
                    recovery = Some(Self::insert_entry(&tx, agent, observation.at, EntryKind::Notice, observation.text, observation.detail, "", "", "")?);
                }
                (state, recovery.is_some())
            };
            let observations = state.sources.iter().flat_map(|(source_id, source)| source.details.iter().map(move |(kind, detail)| serde_json::json!({"source":source_id,"kind":kind,"count":detail.count,"firstAt":detail.first_at,"lastAt":detail.last_at,"firstText":detail.first_text,"lastText":detail.last_text,"firstDetail":detail.first_detail,"lastDetail":detail.last_detail,"recoveredAt":source.recovered_at}))).collect::<Vec<_>>();
            let output = serde_json::json!({"type":"condition","count":state.count,"firstAt":state.first_at,"lastAt":state.last_at,"observations":observations}).to_string();
            if recovery.is_some() {
                tx.execute("DELETE FROM kv WHERE key=?1", [&key])?;
            } else {
                tx.execute("INSERT INTO kv(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", params![key,serde_json::to_string(&state)?])?;
            }
            anyhow::ensure!(tx.execute("UPDATE entries SET output=?1 WHERE id=?2 AND agent_id=?3 AND kind='notice'", params![output,state.entry_id,agent])? == 1, "condition notice no longer exists");
            let entry = tx.query_row("SELECT id,agent_id,at,kind,text,detail,output,origin,reaction,slack_url,item_id FROM entries WHERE id=?1", [state.entry_id], read_entry)?;
            tx.commit()?;
            Ok(Some(ConditionUpdate {entry, transition, recovery}))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};

    fn observation<'a>(
        source: &'a str,
        kind: &'a str,
        text: &'a str,
        at: f64,
    ) -> ConditionObservation<'a> {
        ConditionObservation {
            source,
            kind,
            text,
            detail: "Current work",
            at,
        }
    }

    #[test]
    fn producer_conditions_survive_restart_and_concurrent_checks() -> Result<()> {
        let root = std::env::temp_dir().join(crate::model::new_id("condition-notices"));
        std::fs::create_dir_all(&root)?;
        let path = root.join("state.sqlite3");
        let stores = (0..8)
            .map(|_| Store::open(&path))
            .collect::<Result<Vec<_>>>()?;
        let barrier = Arc::new(Barrier::new(stores.len()));
        let workers = stores
            .into_iter()
            .map(|store| {
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    store
                        .observe_condition(
                            "source-owner",
                            "background-operation",
                            Some("capacity"),
                            observation("allocation", "filesystem", "Operation paused", 1.0),
                        )
                        .unwrap()
                        .unwrap()
                        .transition
                })
            })
            .collect::<Vec<_>>();
        let emitted = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .filter(|emitted| *emitted)
            .count();
        assert_eq!(emitted, 1, "Concurrent retries emit one transition");
        let store = Store::open(&path)?;
        assert_eq!(store.timeline("source-owner", 100)?.len(), 1);
        let update = store
            .observe_condition(
                "source-owner",
                "background-operation",
                Some("capacity"),
                observation("execution", "database", "A different storage detail", 2.0),
            )?
            .unwrap();
        assert!(!update.transition);
        let data: serde_json::Value = serde_json::from_str(&update.entry.output)?;
        assert_eq!(data["count"], 9);
        assert_eq!(data["observations"].as_array().unwrap().len(), 2);
        assert!(
            !store
                .observe_condition(
                    "source-owner",
                    "background-operation",
                    None,
                    observation("allocation", "", "Allocation recovered", 3.0)
                )?
                .unwrap()
                .transition,
            "One producer cannot clear another unresolved source"
        );
        assert_eq!(store.timeline("source-owner", 100)?.len(), 1);
        let recovered = store
            .observe_condition(
                "source-owner",
                "background-operation",
                None,
                observation("execution", "", "Operation recovered", 4.0),
            )?
            .unwrap();
        assert!(recovered.transition && recovered.recovery.is_some());
        let retained: serde_json::Value = serde_json::from_str(&recovered.entry.output)?;
        assert!(
            retained["observations"]
                .as_array()
                .unwrap()
                .iter()
                .all(|detail| detail["recoveredAt"].is_number()),
            "Final recovery refreshes every retained source observation"
        );
        assert!(store
            .observe_condition(
                "source-owner",
                "background-operation",
                None,
                observation("execution", "", "Still available", 5.0)
            )?
            .is_none());
        assert!(
            store
                .observe_condition(
                    "source-owner",
                    "background-operation",
                    Some("capacity"),
                    observation("allocation", "filesystem", "Capacity blocked again", 6.0)
                )?
                .unwrap()
                .transition
        );
        assert_eq!(store.timeline("source-owner", 100)?.len(), 3);
        drop(store);
        std::fs::remove_dir_all(root)?;
        Ok(())
    }

    #[test]
    fn failed_notice_write_does_not_consume_condition_transition() -> Result<()> {
        let store = Store::in_memory()?;
        store.with(|c| Ok(c.execute_batch("CREATE TRIGGER reject_notice BEFORE UPDATE OF output ON entries BEGIN SELECT RAISE(ABORT,'fixture write failure'); END;")?))?;
        assert!(store
            .observe_condition(
                "owner",
                "operation",
                Some("dependency"),
                observation("processing", "connection", "Waiting", 1.0)
            )
            .is_err());
        assert!(store.timeline("owner", 10)?.is_empty());
        store.with(|c| Ok(c.execute_batch("DROP TRIGGER reject_notice;")?))?;
        assert!(
            store
                .observe_condition(
                    "owner",
                    "operation",
                    Some("dependency"),
                    observation("processing", "connection", "Waiting", 2.0)
                )?
                .unwrap()
                .transition
        );
        assert_eq!(store.timeline("owner", 10)?.len(), 1);
        Ok(())
    }
}
