use anyhow::Result;
use rusqlite::{Connection, OpenFlags};
use std::{collections::BTreeSet, path::Path, sync::Mutex};

const PROFILE_SCHEMA: &str =
    include_str!("../../../crates/oxroute-core/src/store/development-profile.sql");

struct Store {
    conn: Mutex<Connection>,
}
impl Store {
    fn with<T>(&self, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let connection = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("database lock poisoned"))?;
        f(&connection)
    }
}
#[path = "../../../crates/oxroute-core/src/store/profiler.rs"]
mod profiler;

fn main() -> Result<()> {
    let arguments: Vec<String> = std::env::args().collect();
    anyhow::ensure!(
        arguments.len() == 3 || arguments.len() == 4,
        "expected database, private output and optional annotation paths"
    );
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_secs_f64();
    let connection = if let Some(path) = arguments.get(3) {
        let traces: Vec<profiler::DevelopmentTrace> =
            serde_json::from_slice(&std::fs::read(path)?)?;
        let connection = Connection::open_in_memory()?;
        let source = std::fs::canonicalize(&arguments[1])?;
        connection.execute(
            "ATTACH DATABASE ?1 AS source",
            [format!("file:{}?mode=ro", source.display())],
        )?;
        connection.execute_batch("CREATE TABLE agents AS SELECT id,name,backend,session_id FROM source.agents; CREATE TABLE kv AS SELECT key,value FROM source.kv WHERE key='focus.agent';")?;
        connection.execute("CREATE TABLE focus_updates AS SELECT u.* FROM source.focus_updates u JOIN source.entries e ON e.id=u.entry_id WHERE e.at>=?1",[now-86400.])?;
        let mut ids = BTreeSet::new();
        {
            let mut query = connection.prepare("SELECT entry_id,payload FROM focus_updates")?;
            let records =
                query.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
            for record in records {
                let (id, payload) = record?;
                ids.insert(id);
                let value: serde_json::Value = serde_json::from_str(&payload)?;
                for field in [
                    "sourceRequestEntryId",
                    "revisionEntryId",
                    "sourceContextEntryId",
                ] {
                    if let Some(id) = value[field].as_i64() {
                        ids.insert(id);
                    }
                }
                if let Some(values) = value["evidenceEntryIds"].as_array() {
                    ids.extend(values.iter().filter_map(serde_json::Value::as_i64));
                }
            }
        }
        for trace in &traces {
            ids.insert(trace.initial_request_entry_id);
            ids.extend(&trace.revision_entry_ids);
            for actor in &trace.contributors {
                ids.extend(&actor.evidence_entry_ids);
            }
            for milestone in &trace.milestones {
                ids.insert(milestone.evidence_entry_id);
            }
            for wait in &trace.waits {
                ids.insert(wait.start_entry_id);
                ids.extend(wait.end_entry_id);
            }
        }
        let identifiers = ids
            .into_iter()
            .map(|id| id.to_string())
            .collect::<Vec<_>>()
            .join(",");
        connection.execute_batch(&format!("CREATE TABLE entries AS SELECT id,agent_id,at,kind,text,detail,output FROM source.entries WHERE id IN({identifiers}); DETACH DATABASE source;"))?;
        connection.execute_batch(PROFILE_SCHEMA)?;
        let store = Store {
            conn: Mutex::new(connection),
        };
        let actor = store.with(|c| {
            Ok(
                c.query_row("SELECT value FROM kv WHERE key='focus.agent'", [], |r| {
                    r.get::<_, String>(0)
                })?,
            )
        })?;
        for trace in traces {
            store.record_development_trace(&actor, &trace, None, now)?;
        }
        store
            .conn
            .into_inner()
            .map_err(|_| anyhow::anyhow!("fixture database lock poisoned"))?
    } else {
        Connection::open_with_flags(Path::new(&arguments[1]), OpenFlags::SQLITE_OPEN_READ_ONLY)?
    };
    let store = Store {
        conn: Mutex::new(connection),
    };
    let mut result = store.development_profile(now - 86400., now)?;
    result["datasetQualification"] = serde_json::json!(if arguments.len() == 4 {
        "Isolated source snapshot with separately validated trace annotations; this is not the production profiler endpoint."
    } else {
        "Read-only source snapshot; this is not the production profiler endpoint."
    });
    std::fs::write(&arguments[2], serde_json::to_vec(&result)?)?;
    println!(
        "{}",
        serde_json::json!({"requests":result["requests"].as_array().map(Vec::len),"omitted":result["omitted"]})
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn trace_store() -> Result<Store> {
        let connection = Connection::open_in_memory()?;
        connection.execute_batch("CREATE TABLE agents(id TEXT,name TEXT,backend TEXT,session_id TEXT); INSERT INTO agents VALUES('focus','Coordination owner','test',''),('owner','Implementation owner','test',''),('reviewer','Independent reviewer','test',''); CREATE TABLE kv(key TEXT,value TEXT); INSERT INTO kv VALUES('focus.agent','focus'); CREATE TABLE entries(id INTEGER,agent_id TEXT,at REAL,kind TEXT,text TEXT,detail TEXT,output TEXT); INSERT INTO entries VALUES(10,'focus',100,'you','Change requested','',''),(11,'focus',120,'you','Scope clarified','',''),(12,'owner',125,'said','Work accepted','',''),(13,'owner',160,'worked','','apply revision','application succeeded'),(14,'owner',170,'said','Result prepared','',''),(15,'owner',130,'said','Choose required scope','',''),(16,'focus',140,'you','Use the requested scope','',''),(17,'owner',150,'coordination','Internal acknowledgment','',''),(18,'owner',155,'worked','','start tool',''),(19,'focus',180,'you','A later correction','',''); CREATE TABLE focus_updates(source_agent TEXT,outcome_id TEXT,kind TEXT,entry_id INTEGER);")?;
        connection.execute_batch(PROFILE_SCHEMA)?;
        Ok(Store {
            conn: Mutex::new(connection),
        })
    }
    fn sample_trace() -> profiler::DevelopmentTrace {
        profiler::DevelopmentTrace {
            outcome_id: "change-alpha".into(),
            title: "Change Alpha".into(),
            origin_agent_id: "focus".into(),
            source_agent_id: "owner".into(),
            initial_request_entry_id: 10,
            revision_entry_ids: vec![11],
            contributors: vec![profiler::TraceContributor {
                agent_id: "owner".into(),
                role: "implementation".into(),
                evidence_entry_ids: vec![12],
            }],
            milestones: vec![profiler::TraceMilestone {
                kind: "deployment".into(),
                evidence_entry_id: 13,
                explanation: "Actual apply operation succeeded".into(),
            }],
            waits: vec![profiler::TraceWait {
                kind: "human".into(),
                start_entry_id: 15,
                end_entry_id: Some(16),
                explanation: "An explicit scope choice was answered".into(),
            }],
            assessment: "Evidence-bound timing; idle coverage remains unmeasured".into(),
        }
    }
    #[test]
    fn trace_retries_preserve_revision_and_reject_stale_updates() -> Result<()> {
        let store = trace_store()?;
        let mut trace = sample_trace();
        assert_eq!(
            store.record_development_trace("focus", &trace, None, 200.)?["revision"],
            1
        );
        assert_eq!(
            store.record_development_trace("focus", &trace, None, 210.)?["unchanged"],
            true
        );
        trace.assessment = "Updated evidence assessment".into();
        assert!(
            store
                .record_development_trace("focus", &trace, None, 220.)
                .is_err()
        );
        assert_eq!(
            store.record_development_trace("focus", &trace, Some(1), 220.)?["revision"],
            2
        );
        assert!(
            store
                .record_development_trace("owner", &trace, Some(2), 230.)
                .is_err()
        );
        Ok(())
    }
    #[test]
    fn traces_require_actual_humans_and_eligible_result_evidence() -> Result<()> {
        let store = trace_store()?;
        for invalid in [17, 18] {
            let mut trace = sample_trace();
            trace.milestones[0].evidence_entry_id = invalid;
            assert!(
                store
                    .record_development_trace("focus", &trace, None, 200.)
                    .is_err()
            );
        }
        let mut trace = sample_trace();
        trace.waits[0].end_entry_id = Some(17);
        assert!(
            store
                .record_development_trace("focus", &trace, None, 200.)
                .is_err()
        );
        trace = sample_trace();
        trace.origin_agent_id = "owner".into();
        assert!(
            store
                .record_development_trace("focus", &trace, None, 200.)
                .is_err()
        );
        trace = sample_trace();
        trace.contributors.push(trace.contributors[0].clone());
        assert!(
            store
                .record_development_trace("focus", &trace, None, 200.)
                .is_err()
        );
        Ok(())
    }
    #[test]
    fn trace_identity_and_reopens_preserve_initial_request() -> Result<()> {
        let store = trace_store()?;
        let first = sample_trace();
        store.record_development_trace("focus", &first, None, 200.)?;
        let mut second = first.clone();
        second.outcome_id = "change-beta".into();
        second.title = "Change Beta".into();
        second.revision_entry_ids.push(19);
        store.record_development_trace("focus", &second, None, 200.)?;
        let value = store.reconciled_development_traces(0., 210.)?;
        let rows = value["requests"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert_ne!(rows[0]["id"], rows[1]["id"]);
        assert_eq!(
            rows.iter()
                .find(|r| r["outcome"] == "change-alpha")
                .unwrap()["qualification"],
            "deployed"
        );
        let reopened = rows.iter().find(|r| r["outcome"] == "change-beta").unwrap();
        assert_eq!(reopened["qualification"], "deployment_unverified");
        assert_eq!(reopened["requestedAt"], 100.);
        assert_eq!(reopened["milestones"].as_array().unwrap().len(), 1);
        Ok(())
    }
    #[test]
    fn durable_turn_timing_retains_first_observations() -> Result<()> {
        let connection = Connection::open_in_memory()?;
        connection.execute_batch("CREATE TABLE entries(id INTEGER,agent_id TEXT,kind TEXT); INSERT INTO entries VALUES(11,'owner','you'),(12,'owner','coordination');")?;
        connection.execute_batch(PROFILE_SCHEMA)?;
        let store = Store {
            conn: Mutex::new(connection),
        };
        store.begin_development_turn("owner", "turn-a", "User", 100.)?;
        store.begin_development_turn("owner", "turn-a", "Automatic", 200.)?;
        store.finish_development_turn("turn-a", "completed", 90.)?;
        store.finish_development_turn("turn-a", "completed", 300.)?;
        store.finish_development_turn("turn-a", "failed", 400.)?;
        let result=store.with(|c|Ok(c.query_row("SELECT source_context_entry_id,trigger_kind,started_at,finished_at,outcome FROM development_turns",[],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,f64>(2)?,r.get::<_,f64>(3)?,r.get::<_,String>(4)?)))?))?;
        assert_eq!(result, (11, "User".into(), 100., 300., "completed".into()));
        Ok(())
    }

    #[test]
    fn recorded_turns_cover_request_windows_without_native_logs() -> Result<()> {
        let store = trace_store()?;
        store.record_development_trace("focus", &sample_trace(), None, 200.)?;
        store.with(|c| {
            c.execute_batch("INSERT INTO development_turns VALUES('first','owner',10,'User',90,145,'completed'),('overlap','owner',10,'Automatic',140,190,'completed'),('open','owner',10,'User',100,NULL,NULL),('unrelated','reviewer',10,'User',100,160,'completed');")?;
            Ok(())
        })?;
        let value = store.reconciled_development_traces(0., 210.)?;
        let row = &value["requests"][0];
        let lane = &row["lanes"][0];
        assert_eq!(lane["runtimeAvailable"], true);
        assert_eq!(lane["nativeRuntimeAvailable"], false);
        assert_eq!(lane["durableTurnObservations"], 2);
        assert_eq!(lane["tools"], serde_json::json!([]));
        assert_eq!(lane["turns"][0]["start"], 100.);
        assert_eq!(lane["turns"][1]["end"], 160.);
        let elapsed: f64 = row["segments"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["end"].as_f64().unwrap() - s["start"].as_f64().unwrap())
            .sum();
        assert_eq!(elapsed, 60.);
        assert!(
            row["segments"]
                .as_array()
                .unwrap()
                .iter()
                .all(|s| s["category"] == "owner")
        );
        Ok(())
    }

    #[test]
    fn forward_coverage_includes_turns_crossing_the_window_start() -> Result<()> {
        let store = trace_store()?;
        store.with(|c| {
            c.execute_batch("ALTER TABLE focus_updates ADD COLUMN qualification TEXT; ALTER TABLE focus_updates ADD COLUMN payload TEXT; ALTER TABLE focus_updates ADD COLUMN superseded_by TEXT; INSERT INTO development_turns VALUES('closed','owner',10,'User',90,130,'completed'),('open','owner',10,'Automatic',80,NULL,NULL),('past','owner',10,'User',50,99,'completed'),('future','owner',10,'User',250,NULL,NULL);")?;
            Ok(())
        })?;
        let value = store.development_profile(100., 200.)?;
        let observations = value["forwardTelemetry"]["observations"]
            .as_array()
            .unwrap();
        assert_eq!(observations.len(), 2);
        assert!(
            observations
                .iter()
                .all(|o| o["startedAt"].as_f64().unwrap() < 100.)
        );
        assert_eq!(
            observations
                .iter()
                .filter(|o| o["finishedAt"].is_null())
                .count(),
            1
        );
        Ok(())
    }
}
