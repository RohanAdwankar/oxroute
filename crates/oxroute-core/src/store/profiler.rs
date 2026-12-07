//! Read-only request traces. Runtime activity is an overlap observation, not effort attribution.
use super::Store;
use anyhow::Result;
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const TAIL_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DevelopmentTrace {
    pub outcome_id: String,
    pub title: String,
    pub origin_agent_id: String,
    pub source_agent_id: String,
    pub initial_request_entry_id: i64,
    pub revision_entry_ids: Vec<i64>,
    pub contributors: Vec<TraceContributor>,
    pub milestones: Vec<TraceMilestone>,
    pub waits: Vec<TraceWait>,
    pub assessment: String,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TraceContributor {
    pub agent_id: String,
    pub role: String,
    pub evidence_entry_ids: Vec<i64>,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TraceMilestone {
    pub kind: String,
    pub evidence_entry_id: i64,
    pub explanation: String,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TraceWait {
    pub kind: String,
    pub start_entry_id: i64,
    pub end_entry_id: Option<i64>,
    pub explanation: String,
}

#[derive(Deserialize)]
struct RuntimeRecord {
    timestamp: Value,
    payload: RuntimePayload,
}
#[derive(Deserialize)]
struct RuntimePayload {
    #[serde(rename = "type", default)]
    kind: String,
    turn_id: Option<String>,
    started_at: Option<Value>,
    completed_at: Option<Value>,
    call_id: Option<String>,
    name: Option<String>,
}

#[derive(Clone, Default)]
struct Runtime {
    turns: Vec<(f64, f64, String)>,
    tools: Vec<(f64, f64, String)>,
    malformed: usize,
    read_failed: bool,
    tail_only: bool,
    available: bool,
    durable_turns: usize,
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
    let mut reader = BufReader::new(file.take(metadata.len() - offset));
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
    loop {
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => {
                result.read_failed = true;
                break;
            }
        }
        let record = serde_json::from_str::<RuntimeRecord>(&line);
        line.clear();
        let Ok(record) = record else {
            result.malformed += 1;
            continue;
        };
        let Some(at) = timestamp(&record.timestamp) else {
            continue;
        };
        let payload = &record.payload;
        let event = payload.kind.as_str();
        let turn = payload.turn_id.as_deref().unwrap_or("");
        if event == "task_started" {
            starts.insert(
                turn.to_owned(),
                payload
                    .started_at
                    .as_ref()
                    .and_then(timestamp)
                    .unwrap_or(at),
            );
        }
        if event == "task_complete" {
            let start = payload
                .started_at
                .as_ref()
                .and_then(timestamp)
                .or_else(|| starts.remove(turn));
            let end = payload
                .completed_at
                .as_ref()
                .and_then(timestamp)
                .unwrap_or(at);
            if let Some(start) = start.filter(|start| *start <= end) {
                result.turns.push((start, end, turn.to_owned()));
            }
        }
        if matches!(event, "function_call" | "custom_tool_call") {
            if let Some(id) = payload.call_id.as_deref() {
                calls.insert(
                    id.to_owned(),
                    (
                        at,
                        payload
                            .name
                            .as_deref()
                            .unwrap_or("Tool operation")
                            .to_owned(),
                    ),
                );
            }
        }
        if matches!(event, "function_call_output" | "custom_tool_call_output") {
            if let Some((start, name)) = payload.call_id.as_deref().and_then(|id| calls.remove(id))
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
    fn development_runtime(
        &self,
        agent: &str,
        mut native: Runtime,
        start: f64,
        end: f64,
    ) -> Result<Runtime> {
        let recorded = self.with(|c| {
            if !c.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='development_turns')", [], |r| r.get::<_, bool>(0))? {
                return Ok(Vec::new());
            }
            let mut query = c.prepare("SELECT started_at,finished_at,artifact_dir FROM development_turns WHERE agent_id=?1 AND started_at<?3 AND finished_at>?2 AND finished_at>=started_at ORDER BY started_at")?;
            let turns = query.query_map(params![agent,start,end], |r| Ok((r.get::<_, f64>(0)?,r.get::<_, f64>(1)?,r.get::<_, String>(2)?)))?.collect::<std::result::Result<Vec<_>,_>>()?;
            Ok(turns)
        })?;
        native.durable_turns = recorded.len();
        native.turns.extend(recorded);
        Ok(native)
    }

    pub fn record_development_trace(
        &self,
        actor: &str,
        trace: &DevelopmentTrace,
        expected_revision: Option<i64>,
        at: f64,
    ) -> Result<Value> {
        anyhow::ensure!(
            trace.title.split_whitespace().count() >= 2
                && trace.title.split_whitespace().count() <= 4
                && trace.title.len() <= 160,
            "trace title must contain two to four words"
        );
        anyhow::ensure!(
            !trace.outcome_id.is_empty()
                && trace.outcome_id.len() <= 2000
                && trace.assessment.len() <= 4000,
            "invalid trace description"
        );
        anyhow::ensure!(
            trace.revision_entry_ids.len() <= 20
                && trace.contributors.len() <= 20
                && trace.milestones.len() <= 20
                && trace.waits.len() <= 20,
            "trace collection exceeds limit"
        );
        anyhow::ensure!(
            serde_json::to_vec(trace)?.len() <= 64000,
            "trace payload exceeds limit"
        );
        let trace_id = format!(
            "{}:{}:{}",
            trace.source_agent_id, trace.outcome_id, trace.initial_request_entry_id
        );
        self.with(|c|{
            let focus:String=c.query_row("SELECT value FROM kv WHERE key='focus.agent'",[],|r|r.get(0))?;
            anyhow::ensure!(actor==focus,"only Focus may reconcile request traces");
            let entry=|id:i64|->Result<(String,f64,String,bool,bool)>{Ok(c.query_row("SELECT agent_id,at,kind,length(trim(text))>0,length(trim(detail))>0 AND length(trim(output))>0 FROM entries WHERE id=?1",[id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)))?)};
            let human=|record:&(String,f64,String,bool,bool)|matches!(record.2.as_str(),"you"|"received")&&record.3;
            let result=|record:&(String,f64,String,bool,bool)|record.2=="said"&&record.3||record.2=="worked"&&record.4;
            let observed=|record:&(String,f64,String,bool,bool)|match record.2.as_str(){"worked"=>record.4,"said"|"coordination"|"you"|"received"=>record.3,_=>false};
            let initial=entry(trace.initial_request_entry_id)?;
            anyhow::ensure!(initial.0==trace.origin_agent_id&&human(&initial),"initial request must cite its actual owning human entry");
            anyhow::ensure!(c.query_row("SELECT EXISTS(SELECT 1 FROM agents WHERE id=?1)",[&trace.source_agent_id],|r|r.get::<_,bool>(0))?,"source owner conversation does not exist");
            anyhow::ensure!(trace.contributors.iter().any(|actor|actor.agent_id==trace.source_agent_id&&actor.role=="implementation"),"source owner requires accepted implementation evidence");
            for revision in &trace.revision_entry_ids {let record=entry(*revision)?;anyhow::ensure!(human(&record)&&record.1>=initial.1&&[trace.origin_agent_id.as_str(),trace.source_agent_id.as_str(),focus.as_str()].contains(&record.0.as_str()),"invalid request revision");}
            let mut agents=std::collections::BTreeSet::from([trace.source_agent_id.clone(),focus.clone()]);
            let mut declared_agents=std::collections::BTreeSet::new();
            for contributor in &trace.contributors {
                anyhow::ensure!(declared_agents.insert(contributor.agent_id.clone()),"each contributor requires one unambiguous role per trace");
                anyhow::ensure!(matches!(contributor.role.as_str(),"implementation"|"review"|"coordination")&&!contributor.evidence_entry_ids.is_empty()&&contributor.evidence_entry_ids.len()<=20,"invalid trace contributor");
                let exists:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM agents WHERE id=?1)",[&contributor.agent_id],|r|r.get(0))?;
                anyhow::ensure!(exists,"contributor conversation does not exist");
                for id in &contributor.evidence_entry_ids {let record=entry(*id)?;anyhow::ensure!(record.0==contributor.agent_id&&record.1>=initial.1&&observed(&record),"contributor evidence ownership or chronology mismatch");}
                agents.insert(contributor.agent_id.clone());
            }
            for milestone in &trace.milestones {let record=entry(milestone.evidence_entry_id)?;anyhow::ensure!(matches!(milestone.kind.as_str(),"deployment"|"result"|"verification")&&result(&record)&&record.1>=initial.1&&agents.contains(&record.0)&&!milestone.explanation.trim().is_empty()&&milestone.explanation.len()<=2000,"milestone requires eligible source-owned result evidence and explanation");}
            for wait in &trace.waits {
                let start=entry(wait.start_entry_id)?;
                anyhow::ensure!(matches!(wait.kind.as_str(),"human"|"queue"|"external")&&start.1>=initial.1&&agents.contains(&start.0)&&!wait.explanation.trim().is_empty()&&wait.explanation.len()<=2000,"invalid waiting evidence");
                if wait.kind=="human" {anyhow::ensure!(start.2=="said"&&start.3,"human wait must start with an actual agent question");}else{anyhow::ensure!(observed(&start),"wait start evidence is empty");}
                if let Some(id)=wait.end_entry_id {let end=entry(id)?;anyhow::ensure!(end.1>=start.1,"wait end precedes start");if wait.kind=="human" {anyhow::ensure!(human(&end)&&[trace.origin_agent_id.as_str(),trace.source_agent_id.as_str(),focus.as_str()].contains(&end.0.as_str()),"human wait requires an actual relevant human reply");}else{anyhow::ensure!(observed(&end)&&agents.contains(&end.0),"invalid wait end evidence");}}
            }
            let previous=c.query_row("SELECT data,revision FROM development_requests WHERE trace_id=?1",[&trace_id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?))).optional()?;
            let serialized=serde_json::to_string(trace)?;
            if let Some((data,revision))=&previous {if serde_json::from_str::<DevelopmentTrace>(data)?==*trace{return Ok(json!({"traceId":trace_id,"revision":revision,"saved":true,"unchanged":true}));}}
            anyhow::ensure!(previous.as_ref().map(|(_,revision)|*revision)==expected_revision,"trace revision changed; inspect current record before updating");
            let revision=previous.map(|(_,revision)|revision+1).unwrap_or(1);
            let changed=c.execute("INSERT INTO development_requests(trace_id,data,revision,updated_at) VALUES(?1,?2,?3,?4) ON CONFLICT(trace_id) DO UPDATE SET data=excluded.data,revision=excluded.revision,updated_at=excluded.updated_at WHERE development_requests.revision=?5",params![trace_id,serialized,revision,at,expected_revision])?;
            anyhow::ensure!(changed==1,"trace revision changed during reconciliation");
            Ok(json!({"traceId":trace_id,"revision":revision,"saved":true,"unchanged":false}))
        })
    }
    pub fn begin_development_turn(
        &self,
        agent: &str,
        artifact: &str,
        trigger: &str,
        at: f64,
    ) -> Result<()> {
        self.with(|c| {
            c.execute("INSERT OR IGNORE INTO development_turns(artifact_dir,agent_id,source_context_entry_id,trigger_kind,started_at) VALUES(?1,?2,COALESCE((SELECT MAX(id) FROM entries WHERE agent_id=?2 AND kind IN ('you','received')),0),?3,?4)",params![artifact,agent,trigger,at])?;
            Ok(())
        })
    }

    pub fn finish_development_turn(&self, artifact: &str, outcome: &str, at: f64) -> Result<()> {
        self.with(|c| {
            c.execute("UPDATE development_turns SET finished_at=?2,outcome=?3 WHERE artifact_dir=?1 AND finished_at IS NULL AND started_at<=?2",params![artifact,at,outcome])?;
            Ok(())
        })
    }

    pub fn reconciled_development_traces(&self, since: f64, now: f64) -> Result<Value> {
        let records=self.with(|c|{
            if !c.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='development_requests')",[],|r|r.get::<_,bool>(0))?{return Ok(None);}
            let mut statement=c.prepare("SELECT data,revision FROM development_requests WHERE updated_at>=?1 AND updated_at<=?2 ORDER BY updated_at DESC LIMIT 200")?;
            let records=statement.query_map([since,now],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?)))?.collect::<std::result::Result<Vec<_>,_>>()?;
            Ok(Some(records))
        })?;
        let Some(records) = records else {
            return Ok(json!({"available":false,"requests":[]}));
        };
        let mut rows = Vec::new();
        let mut runtimes = BTreeMap::new();
        for (data, revision) in records {
            let trace: DevelopmentTrace = serde_json::from_str(&data)?;
            let (start,revision_at,milestones,waits,actors,focus_id)=self.with(|c|{
                let at=|id:i64|->Result<f64>{Ok(c.query_row("SELECT at FROM entries WHERE id=?1",[id],|r|r.get(0))?)};
                let start=at(trace.initial_request_entry_id)?;
                let revision_at=trace.revision_entry_ids.iter().map(|id|at(*id)).collect::<Result<Vec<_>>>()?.into_iter().fold(start,f64::max);
                let milestones=trace.milestones.iter().map(|m|Ok(json!({"kind":m.kind,"at":at(m.evidence_entry_id)?,"evidenceEntryId":m.evidence_entry_id,"explanation":m.explanation}))).collect::<Result<Vec<_>>>()?;
                let waits=trace.waits.iter().map(|w|Ok(json!({"kind":w.kind,"start":at(w.start_entry_id)?,"end":w.end_entry_id.map(&at).transpose()?,"startEntryId":w.start_entry_id,"endEntryId":w.end_entry_id,"explanation":w.explanation}))).collect::<Result<Vec<_>>>()?;
                let focus_id:String=c.query_row("SELECT value FROM kv WHERE key='focus.agent'",[],|r|r.get(0))?;
                let contributors=trace.contributors.clone();
                let actors=contributors.into_iter().map(|actor|{let(name,backend,session)=c.query_row("SELECT name,backend,session_id FROM agents WHERE id=?1",[&actor.agent_id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?)))?;Ok((actor,name,backend,session))}).collect::<Result<Vec<_>>>()?;
                Ok((start,revision_at,milestones,waits,actors,focus_id))
            })?;
            let deployment = milestones
                .iter()
                .filter(|m| m["kind"] == "deployment")
                .filter_map(|m| m["at"].as_f64())
                .filter(|at| *at >= revision_at)
                .min_by(f64::total_cmp);
            let end = deployment.unwrap_or(now).max(start);
            let notification=self.with(|c|Ok(c.query_row("SELECT MIN(e.at) FROM focus_updates u JOIN entries e ON e.id=u.entry_id WHERE u.source_agent=?1 AND u.outcome_id=?2 AND u.kind='completion' AND e.at>=?3",params![trace.source_agent_id,trace.outcome_id,end],|r|r.get::<_,Option<f64>>(0))?))?;
            let mut work = Vec::new();
            let mut coordination = Vec::new();
            let mut lanes = Vec::new();
            for (actor, name, backend, session) in actors {
                let data = runtimes.entry(session.clone()).or_insert_with(|| {
                    if backend == "codex" {
                        runtime(&session)
                    } else {
                        Runtime::default()
                    }
                });
                let data = self.development_runtime(&actor.agent_id, data.clone(), start, end)?;
                let turns = clipped(&data.turns, start, end);
                if actor.role == "coordination" {
                    coordination.extend(turns.clone());
                } else {
                    work.extend(turns.clone());
                }
                lanes.push(json!({"label":format!("{} · {}",actor.role,name),"agentId":actor.agent_id,"turns":turns.into_iter().map(|(a,b,id)|json!({"start":a,"end":b,"turnId":id})).collect::<Vec<_>>(),"tools":clipped(&data.tools,start,end).into_iter().map(|(a,b,name)|json!({"start":a,"end":b,"name":name})).collect::<Vec<_>>(),"runtimeAvailable":data.available||data.durable_turns>0,"nativeRuntimeAvailable":data.available,"durableTurnObservations":data.durable_turns,"tailOnly":data.tail_only,"excludedRecords":data.malformed,"readFailed":data.read_failed}));
            }
            let source_title = self.with(|c| {
                Ok(c.query_row(
                    "SELECT name FROM agents WHERE id=?1",
                    [&trace.source_agent_id],
                    |r| r.get::<_, String>(0),
                )?)
            })?;
            rows.push(json!({"id":format!("{}:{}:{}",trace.source_agent_id,trace.outcome_id,trace.initial_request_entry_id),"curated":true,"traceRevision":revision,"trace":trace,"outcome":trace.outcome_id,"title":trace.title,"qualification":if deployment.is_some(){"deployed"}else{"deployment_unverified"},"requestEntryId":trace.initial_request_entry_id,"sourceAgentId":trace.source_agent_id,"sourceTitle":source_title,"requestedAt":start,"revisionAt":revision_at,"evidenceAt":end,"notifiedAt":notification.unwrap_or(end),"notificationMeasured":notification.is_some(),"evidenceEntryIds":milestones.iter().filter_map(|m|m["evidenceEntryId"].as_i64()).collect::<Vec<_>>(),"milestones":milestones,"waits":waits,"segments":partition(start,end,&work,&coordination),"lanes":lanes,"focusAgentId":focus_id}));
        }
        Ok(
            json!({"available":true,"requests":rows,"scope":"Latest 200 explicitly reconciled request traces updated in this interval. Open traces remain pending; gaps remain unclassified. Milestone times are retained source-record times, with their source explanations."}),
        )
    }

    pub fn development_profile(&self, since: f64, now: f64) -> Result<Value> {
        let (rows, sessions, focus_id) = self.with(|c| {
            let mut query=c.prepare("SELECT u.source_agent,u.outcome_id,u.qualification,u.payload,e.id,e.at FROM focus_updates u JOIN entries e ON e.id=u.entry_id WHERE u.kind='completion' AND e.at>=?1 AND e.at<=?2 AND u.superseded_by IS NULL ORDER BY e.at DESC LIMIT 100")?;
            let rows=query.query_map(params![since,now],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?,r.get::<_,i64>(4)?,r.get::<_,f64>(5)?)))?.collect::<std::result::Result<Vec<_>,_>>()?;
            let mut query=c.prepare("SELECT id,session_id FROM agents WHERE backend='codex'")?;
            let sessions=query.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?)))?.collect::<std::result::Result<BTreeMap<_,_>,_>>()?;
            let focus_id=c.query_row("SELECT value FROM kv WHERE key='focus.agent'",[],|r|r.get::<_,String>(0)).unwrap_or_default();
            Ok((rows,sessions,focus_id))
        })?;
        let forward=self.with(|c| {
            let available=c.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='development_turns')",[],|r|r.get::<_,bool>(0))?;
            if !available { return Ok(json!({"available":false,"observations":[]})); }
            let mut query=c.prepare("SELECT d.agent_id,d.source_context_entry_id,d.trigger_kind,d.started_at,d.finished_at,d.outcome,a.name FROM development_turns d JOIN agents a ON a.id=d.agent_id WHERE d.started_at<=?2 AND (d.finished_at IS NULL OR d.finished_at>=?1) ORDER BY d.started_at DESC LIMIT 2000")?;
            let observations=query.query_map([since,now],|r|Ok(json!({"agentId":r.get::<_,String>(0)?,"sourceContextEntryId":r.get::<_,i64>(1)?,"triggerKind":r.get::<_,String>(2)?,"startedAt":r.get::<_,f64>(3)?,"finishedAt":r.get::<_,Option<f64>>(4)?,"outcome":r.get::<_,Option<String>>(5)?,"sourceTitle":r.get::<_,String>(6)?})))?.collect::<std::result::Result<Vec<_>,_>>()?;
            Ok(json!({"available":true,"observations":observations}))
        })?;
        let focus_runtime = sessions
            .get(&focus_id)
            .map(|s| runtime(s))
            .unwrap_or_default();
        let mut profiles = Vec::new();
        let mut owner_runtimes = BTreeMap::new();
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
            let owner_runtime = owner_runtimes
                .entry(agent.clone())
                .or_insert_with(|| sessions.get(&agent).map(|s| runtime(s)).unwrap_or_default())
                .clone();
            let owner_runtime = self.development_runtime(&agent, owner_runtime, start, notified)?;
            let focus_runtime =
                self.development_runtime(&focus_id, focus_runtime.clone(), start, notified)?;
            let owner = clipped(&owner_runtime.turns, start, evidence_at);
            let focus = clipped(&focus_runtime.turns, start, evidence_at);
            let segments = partition(start, evidence_at, &owner, &focus);
            let title = outcome.split('-').collect::<Vec<_>>().join(" ");
            let lanes=[("Outcome owner",&agent,&owner_runtime),("Focus coordinator",&focus_id,&focus_runtime)].into_iter().map(|(label,id,data)|json!({"label":label,"agentId":id,"turns":clipped(&data.turns,start,notified).into_iter().map(|(a,b,turn)|json!({"start":a,"end":b,"turnId":turn})).collect::<Vec<_>>(),"tools":clipped(&data.tools,start,notified).into_iter().map(|(a,b,name)|json!({"start":a,"end":b,"name":name})).collect::<Vec<_>>(),"runtimeAvailable":data.available||data.durable_turns>0,"nativeRuntimeAvailable":data.available,"durableTurnObservations":data.durable_turns,"tailOnly":data.tail_only,"excludedRecords":data.malformed,"readFailed":data.read_failed})).collect::<Vec<_>>();
            let source_title = self.with(|c| {
                Ok(
                    c.query_row("SELECT name FROM agents WHERE id=?1", [&agent], |r| {
                        r.get::<_, String>(0)
                    })
                    .unwrap_or_else(|_| "Outcome owner".into()),
                )
            })?;
            profiles.push(json!({"id":notification_id,"outcome":outcome,"title":title,"qualification":qualification,"requestEntryId":request_id,"sourceAgentId":agent,"sourceTitle":source_title,"requestedAt":start,"evidenceAt":evidence_at,"notifiedAt":notified,"evidenceEntryIds":results.iter().map(|(id,_)|id).collect::<Vec<_>>(),"segments":segments,"lanes":lanes}));
        }
        let mut response = json!({"generatedAt":now,"since":since,"requests":profiles,"omitted":omitted,"scope":"Latest 100 current structured completion outcomes published in the selected interval. Revisions are separate measurements. Unpublished and untracked requests are outside this cohort.","definitions":{"endpoint":"First retained owner result cited by the completion. This is result evidence time, not an independently observed deployment timestamp. Qualification distinguishes prepared, validated and live.","activity":"Completed native and durable turn observations overlapping the request window in the owning conversation and Focus. Includes tools and waiting inside turns; unrelated work can overlap. These spans do not prove request-specific implementation effort.","gaps":"Unclassified means no matching completed turn observation in retained native logs or durable timing, not proof that nothing happened. Genuine user waits and idle time are not inferred from gaps or stale task status.","parallel":"Parallel wall time is counted once. Agent-turn totals are separate and can exceed elapsed time.","coordination":"Focus turn and tool overlap is shown separately from owner activity. Tool wall time includes execution and transport; model computation and round-trip delay cannot be separated from these logs."}});
        response["forwardTelemetry"] = forward;
        response["reconciledTraces"] = self.reconciled_development_traces(since, now)?;
        Ok(response)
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
