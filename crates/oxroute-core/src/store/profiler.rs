//! Read-only request traces. Runtime activity is an overlap observation, not effort attribution.
use super::Store;
use anyhow::Result;
use rusqlite::params;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    io::{BufRead, BufReader, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const TAIL_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Clone, Default)]
struct Runtime {
    turns: Vec<(f64, f64, String)>,
    tools: Vec<(f64, f64, String)>,
    malformed: usize,
    tail_only: bool,
    available: bool,
}

fn timestamp(value: &Value) -> Option<f64> {
    value.as_f64().or_else(|| {
        value
            .as_str()
            .and_then(|v| OffsetDateTime::parse(v, &Rfc3339).ok())
            .map(|v| v.unix_timestamp_nanos() as f64 / 1e9)
    })
}

fn session_path(root: &Path, session: &str) -> Option<PathBuf> {
    for year in fs::read_dir(root).ok()?.flatten() {
        if !year.file_type().ok()?.is_dir() {
            continue;
        }
        for month in fs::read_dir(year.path()).ok()?.flatten() {
            if !month.file_type().ok()?.is_dir() {
                continue;
            }
            for day in fs::read_dir(month.path()).ok()?.flatten() {
                if !day.file_type().ok()?.is_dir() {
                    continue;
                }
                for file in fs::read_dir(day.path()).ok()?.flatten() {
                    if file.file_type().ok()?.is_file()
                        && file
                            .file_name()
                            .to_str()
                            .is_some_and(|n| n.ends_with(&format!("-{session}.jsonl")))
                    {
                        return Some(file.path());
                    }
                }
            }
        }
    }
    None
}

fn read_runtime(path: &Path) -> Runtime {
    let Ok(mut file) = fs::File::open(path) else {
        return Runtime::default();
    };
    let Ok(metadata) = file.metadata() else {
        return Runtime::default();
    };
    let offset = metadata.len().saturating_sub(TAIL_BYTES);
    if file.seek(SeekFrom::Start(offset)).is_err() {
        return Runtime::default();
    }
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    if offset > 0 {
        let _ = reader.read_line(&mut line);
        line.clear();
    }
    let mut result = Runtime {
        available: true,
        tail_only: offset > 0,
        ..Runtime::default()
    };
    let mut starts = BTreeMap::new();
    let mut calls = BTreeMap::new();
    while reader.read_line(&mut line).unwrap_or(0) > 0 {
        let record = serde_json::from_str::<Value>(&line);
        line.clear();
        let Ok(record) = record else {
            result.malformed += 1;
            continue;
        };
        let Some(at) = timestamp(&record["timestamp"]) else {
            continue;
        };
        let payload = &record["payload"];
        let event = payload["type"].as_str().unwrap_or("");
        let turn = payload["turn_id"].as_str().unwrap_or("");
        if event == "task_started" {
            starts.insert(
                turn.to_owned(),
                timestamp(&payload["started_at"]).unwrap_or(at),
            );
        }
        if event == "task_complete" {
            let start = timestamp(&payload["started_at"]).or_else(|| starts.remove(turn));
            let end = timestamp(&payload["completed_at"]).unwrap_or(at);
            if let Some(start) = start.filter(|start| *start <= end) {
                result.turns.push((start, end, turn.to_owned()));
            }
        }
        if matches!(event, "function_call" | "custom_tool_call") {
            if let Some(id) = payload["call_id"].as_str() {
                calls.insert(
                    id.to_owned(),
                    (
                        at,
                        payload["name"]
                            .as_str()
                            .unwrap_or("Tool operation")
                            .to_owned(),
                    ),
                );
            }
        }
        if matches!(event, "function_call_output" | "custom_tool_call_output") {
            if let Some((start, name)) = payload["call_id"].as_str().and_then(|id| calls.remove(id))
            {
                if start <= at {
                    result.tools.push((start, at, name));
                }
            }
        }
    }
    result
}

fn runtime(session: &str) -> Runtime {
    static CACHE: OnceLock<Mutex<BTreeMap<String, (std::time::Instant, Runtime)>>> =
        OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(BTreeMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some((at, value)) = guard.get(session) {
            if at.elapsed().as_secs() < 60 {
                return value.clone();
            }
        }
    }
    let root = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|p| PathBuf::from(p).join(".codex")));
    let result = root
        .and_then(|root| session_path(&root.join("sessions"), session))
        .map(|path| read_runtime(&path))
        .unwrap_or_default();
    if let Ok(mut guard) = cache.lock() {
        guard.insert(
            session.to_owned(),
            (std::time::Instant::now(), result.clone()),
        );
    }
    result
}

fn clipped(spans: &[(f64, f64, String)], start: f64, end: f64) -> Vec<(f64, f64, String)> {
    spans
        .iter()
        .filter_map(|(a, b, id)| {
            let a = a.max(start);
            let b = b.min(end);
            (a < b).then(|| (a, b, id.clone()))
        })
        .collect()
}

fn partition(
    start: f64,
    end: f64,
    owner: &[(f64, f64, String)],
    focus: &[(f64, f64, String)],
) -> Vec<Value> {
    let mut boundaries = vec![start, end];
    for (a, b, _) in owner.iter().chain(focus) {
        boundaries.extend([*a, *b]);
    }
    boundaries.sort_by(f64::total_cmp);
    boundaries.dedup();
    boundaries
        .windows(2)
        .filter(|w| w[0] < w[1])
        .map(|w| {
            let owner_active = owner.iter().any(|(a, b, _)| *a < w[1] && *b > w[0]);
            let focus_active = focus.iter().any(|(a, b, _)| *a < w[1] && *b > w[0]);
            let category = match (owner_active, focus_active) {
                (true, true) => "parallel",
                (true, false) => "owner",
                (false, true) => "coordination",
                _ => "unclassified",
            };
            json!({"start":w[0],"end":w[1],"category":category})
        })
        .collect()
}

impl Store {
    pub fn development_profile(&self, since: f64, now: f64) -> Result<Value> {
        let (rows, sessions, focus_id) = self.with(|c| {
            let mut query=c.prepare("SELECT u.source_agent,u.outcome_id,u.qualification,u.payload,e.id,e.at FROM focus_updates u JOIN entries e ON e.id=u.entry_id WHERE u.kind='completion' AND e.at>=?1 AND u.superseded_by IS NULL ORDER BY e.at DESC LIMIT 100")?;
            let rows=query.query_map(params![since],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?,r.get::<_,i64>(4)?,r.get::<_,f64>(5)?)))?.collect::<std::result::Result<Vec<_>,_>>()?;
            let mut query=c.prepare("SELECT id,session_id FROM agents WHERE backend='codex'")?;
            let sessions=query.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?)))?.collect::<std::result::Result<BTreeMap<_,_>,_>>()?;
            let focus_id=c.query_row("SELECT value FROM kv WHERE key='focus.agent'",[],|r|r.get::<_,String>(0)).unwrap_or_default();
            Ok((rows,sessions,focus_id))
        })?;
        let focus_runtime = sessions
            .get(&focus_id)
            .map(|s| runtime(s))
            .unwrap_or_default();
        let mut profiles = Vec::new();
        let mut omitted = 0;
        for (agent, outcome, qualification, payload, notification_id, notified) in rows {
            let Ok(payload) = serde_json::from_str::<Value>(&payload) else {
                omitted += 1;
                continue;
            };
            let request_id = payload["revisionEntryId"]
                .as_i64()
                .filter(|id| *id > 0)
                .or_else(|| {
                    payload["sourceRequestEntryId"]
                        .as_i64()
                        .filter(|id| *id > 0)
                });
            let Some(request_id) = request_id else {
                omitted += 1;
                continue;
            };
            let anchors = self.with(|c| {
                let request = c.query_row(
                    "SELECT at,kind FROM entries WHERE id=?1",
                    [request_id],
                    |r| Ok((r.get::<_, f64>(0)?, r.get::<_, String>(1)?)),
                )?;
                let mut results = Vec::new();
                if let Some(ids) = payload["evidenceEntryIds"].as_array() {
                    for id in ids.iter().filter_map(Value::as_i64) {
                        if let Ok(at) = c.query_row(
                            "SELECT at FROM entries WHERE id=?1 AND agent_id=?2",
                            params![id, agent],
                            |r| r.get::<_, f64>(0),
                        ) {
                            results.push((id, at));
                        }
                    }
                }
                Ok((request, results))
            });
            let Ok(((start, kind), results)) = anchors else {
                omitted += 1;
                continue;
            };
            if !matches!(kind.as_str(), "you" | "received") || start > notified {
                omitted += 1;
                continue;
            }
            let evidence_at = results
                .iter()
                .map(|(_, at)| *at)
                .filter(|at| *at >= start)
                .fold(notified, f64::min);
            let owner_runtime = sessions.get(&agent).map(|s| runtime(s)).unwrap_or_default();
            let owner = clipped(&owner_runtime.turns, start, evidence_at);
            let focus = clipped(&focus_runtime.turns, start, evidence_at);
            let segments = partition(start, evidence_at, &owner, &focus);
            let title = outcome.split('-').collect::<Vec<_>>().join(" ");
            let lanes=[("Outcome owner",&agent,&owner_runtime),("Focus coordinator",&focus_id,&focus_runtime)].into_iter().map(|(label,id,data)|json!({"label":label,"agentId":id,"turns":clipped(&data.turns,start,notified).into_iter().map(|(a,b,turn)|json!({"start":a,"end":b,"turnId":turn})).collect::<Vec<_>>(),"tools":clipped(&data.tools,start,notified).into_iter().map(|(a,b,name)|json!({"start":a,"end":b,"name":name})).collect::<Vec<_>>(),"runtimeAvailable":data.available,"tailOnly":data.tail_only,"malformedRecords":data.malformed})).collect::<Vec<_>>();
            profiles.push(json!({"id":notification_id,"outcome":outcome,"title":title,"qualification":qualification,"requestEntryId":request_id,"sourceAgentId":agent,"requestedAt":start,"evidenceAt":evidence_at,"notifiedAt":notified,"evidenceEntryIds":results.iter().map(|(id,_)|id).collect::<Vec<_>>(),"segments":segments,"lanes":lanes}));
        }
        Ok(
            json!({"generatedAt":now,"since":since,"requests":profiles,"omitted":omitted,"scope":"Latest 100 current structured completion outcomes published in the selected interval. Revisions are separate measurements. Unpublished and untracked requests are outside this cohort.","definitions":{"endpoint":"First retained owner result cited by the completion. This is result evidence time, not an independently observed deployment timestamp. Qualification distinguishes prepared, validated and live.","activity":"Completed native turns overlapping the request window in the owning conversation and Focus. Includes tools and waiting inside turns; unrelated work can overlap. These spans do not prove request-specific implementation effort.","gaps":"Unclassified means no matching completed turn in the retained native-log tail, not proof that nothing happened. Genuine user waits and idle time are not inferred from gaps or stale task status.","parallel":"Parallel wall time is counted once. Agent-turn totals are separate and can exceed elapsed time.","coordination":"Focus turn and tool overlap is shown separately from owner activity. Tool wall time includes execution and transport; model computation and round-trip delay cannot be separated from these logs."}}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parallel_activity_partitions_elapsed_once() {
        let segments = partition(0., 10., &[(1., 7., "a".into())], &[(4., 9., "b".into())]);
        assert_eq!(
            segments
                .iter()
                .map(|s| s["end"].as_f64().unwrap() - s["start"].as_f64().unwrap())
                .sum::<f64>(),
            10.
        );
        assert_eq!(
            segments
                .iter()
                .filter(|s| s["category"] == "parallel")
                .count(),
            1
        );
        assert_eq!(
            segments
                .iter()
                .filter(|s| s["category"] == "unclassified")
                .count(),
            2
        );
    }
    #[test]
    fn clipping_excludes_unrelated_time() {
        assert_eq!(
            clipped(&[(0., 4., "a".into()), (7., 12., "b".into())], 3., 8.),
            vec![(3., 4., "a".into()), (7., 8., "b".into())]
        );
    }
}
