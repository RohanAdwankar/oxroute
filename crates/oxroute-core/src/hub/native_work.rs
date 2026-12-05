//! Typed native work operations; delivery remains under the existing Focus policy.
use super::*;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Command {
    action: Option<String>,
    task_id: Option<String>,
    text: Option<String>,
    status: Option<TaskStatus>,
    blocked_by_task_id: Option<String>,
    parent_task_id: Option<String>,
    note: Option<String>,
    owner_id: Option<String>,
    offset: Option<usize>,
    limit: Option<usize>,
    operation_id: Option<String>,
    source: Option<Origin>,
    delegation: Option<Delegation>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Origin {
    agent_id: String,
    request_entry_id: i64,
    revision_entry_id: Option<i64>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Delegation {
    target_id: String,
    text: String,
    #[serde(default)]
    urgent: bool,
    title: Option<String>,
}

fn bounded<'a>(value: Option<&'a str>, label: &str, max: usize) -> Result<&'a str> {
    let value = value.context(format!("{label} is required"))?;
    anyhow::ensure!(
        !value.trim().is_empty() && value.chars().count() <= max,
        "{label} must contain 1–{max} characters"
    );
    Ok(value)
}
fn payload(name: &str, arguments: &Value) -> Result<Value> {
    let mut arguments = arguments
        .as_object()
        .context("arguments must be an object")?
        .clone();
    arguments.remove("operationId");
    Ok(json!({"tool":name,"arguments":arguments}))
}

impl Hub {
    pub async fn call_native_work(
        self: &Arc<Self>,
        sender: &str,
        name: &str,
        arguments: Value,
        runtime_key: Option<&str>,
    ) -> Result<Value> {
        anyhow::ensure!(
            self.store.agent(sender)?.is_some() && !self.store.agent_archived(sender)?,
            "agent is unavailable"
        );
        let allowed: &[&str] = match name {
            "manage_tasks" => &[
                "action",
                "taskId",
                "text",
                "status",
                "blockedByTaskId",
                "parentTaskId",
                "note",
                "ownerId",
                "offset",
                "limit",
                "operationId",
                "source",
            ],
            "task_notes" => &[
                "action",
                "taskId",
                "text",
                "offset",
                "limit",
                "operationId",
                "source",
            ],
            "track_and_delegate" => &[
                "taskId",
                "text",
                "parentTaskId",
                "note",
                "delegation",
                "operationId",
                "source",
            ],
            _ => anyhow::bail!("unknown native work tool"),
        };
        anyhow::ensure!(
            arguments
                .as_object()
                .context("arguments must be an object")?
                .keys()
                .all(|key| allowed.contains(&key.as_str())),
            "unexpected native work argument"
        );
        let command: Command = serde_json::from_value(arguments.clone())?;
        let task_id = command.task_id.as_deref().unwrap_or("");
        let tasks = self.store.tasks()?;
        let task = tasks.iter().find(|t| t.id == task_id);
        let offset = command.offset.unwrap_or(0);
        let limit = command.limit.unwrap_or(10).clamp(1, 25);
        let page = |rows: Vec<Value>| {
            let mut budget = 64000usize;
            let total = rows.len();
            let mut output = Vec::new();
            for row in rows.into_iter().skip(offset).take(limit) {
                let bytes = row.to_string().len();
                if bytes > budget {
                    break;
                }
                budget -= bytes;
                output.push(row);
            }
            json!({"status":"completed","nextOffset":(offset+output.len()<total).then_some(offset+output.len()),"records":output})
        };
        match (name, command.action.as_deref()) {
            ("manage_tasks", Some("receipt")) => {
                let id = bounded(command.operation_id.as_deref(), "operationId", 128)?;
                let receipt = self.store.native_work_receipt(sender, id, None)?;
                let request = self.store.native_work_request(sender, id)?;
                let original: Command = serde_json::from_value(request["arguments"].clone())?;
                if let Some(delegation) = &original.delegation {
                    let delivery =
                        self.native_work_delivery_receipt(sender, id, &receipt, delegation);
                    return self.store.native_work_delivery(
                        sender,
                        id,
                        &delivery,
                        delivery_status(&delivery),
                    );
                }
                return Ok(receipt);
            }
            ("manage_tasks", Some("list")) => {
                return Ok(page(
                    tasks
                        .iter()
                        .filter(|t| t.agent_id == command.owner_id.as_deref().unwrap_or(sender))
                        .map(task_summary)
                        .collect(),
                ))
            }
            ("manage_tasks", Some("get")) => {
                return Ok(
                    json!({"status":"completed","task":task_summary(task.context("no such task")?)}),
                )
            }
            ("task_notes", Some("list")) => {
                task.context("no such task")?;
                return Ok(page(
                    self.store
                        .task_notes()?
                        .iter()
                        .filter(|n| n.task_id == task_id)
                        .map(|n| {
                            let mut value = serde_json::to_value(n).unwrap();
                            if n.text.chars().count() > 4000 {
                                value["text"] =
                                    json!(n.text.chars().take(1000).collect::<String>());
                                value["truncated"] = json!(true);
                            }
                            value
                        })
                        .collect(),
                ));
            }
            ("manage_tasks", Some("create" | "update"))
            | ("task_notes", Some("add"))
            | ("track_and_delegate", None) => {}
            _ => anyhow::bail!("unknown native work action"),
        }
        anyhow::ensure!(
            command.owner_id.is_none() && command.offset.is_none() && command.limit.is_none(),
            "read filters do not apply to mutations"
        );
        if let Some(source) = &command.source {
            let entries = self
                .store
                .timeline_context(&source.agent_id, source.request_entry_id)?;
            anyhow::ensure!(
                entries
                    .iter()
                    .any(|e| e.id == source.request_entry_id && e.kind == EntryKind::You),
                "source request must name an actual human entry in its conversation"
            );
            if let Some(revision) = source.revision_entry_id {
                anyhow::ensure!(
                    self.store
                        .timeline_context(&source.agent_id, revision)?
                        .iter()
                        .any(|e| e.id == revision && e.kind == EntryKind::You),
                    "source revision must name an actual human entry"
                );
            }
        }
        if let Some(delegation) = &command.delegation {
            anyhow::ensure!(
                name == "track_and_delegate",
                "delegation belongs to track_and_delegate"
            );
            let focus = self
                .focus_agent_id()?
                .context("open Focus before internal coordination")?;
            anyhow::ensure!(
                sender == focus || delegation.target_id == focus,
                "internal coordination must involve Focus"
            );
            anyhow::ensure!(sender != delegation.target_id, "choose another agent");
            bounded(Some(&delegation.text), "delegation text", 16000)?;
            anyhow::ensure!(
                delegation.title.is_none() || sender == focus,
                "only Focus may supply a recipient title"
            );
            if let Some(title) = &delegation.title {
                bounded(Some(title), "title", 160)?;
            }
        } else {
            anyhow::ensure!(name != "track_and_delegate", "delegation is required");
        }
        let payload = payload(name, &arguments)?;
        let mut receipt = if let Some(id) = &command.operation_id {
            self.store.native_work_receipt(sender, id, Some(&payload))?
        } else {
            self.store.native_work_prepare(sender,runtime_key.context("runtime call identity missing; use the configured native runtime or resume a saved operationId")?,&payload,if name=="manage_tasks" && command.action.as_deref()==Some("update") {task}else{None})?
        };
        let id = receipt["operationId"]
            .as_str()
            .context("operation has no identity")?
            .to_string();
        if receipt["tracking"]["status"] != "saved" {
            let create = name == "manage_tasks" && command.action.as_deref() == Some("create")
                || name == "track_and_delegate" && task_id.is_empty();
            let mut next = if create {
                anyhow::ensure!(task_id.is_empty(), "create does not reuse taskId");
                let text = bounded(command.text.as_deref(), "task text", 500)?.trim();
                let at = now();
                TaskItem {
                    id: new_id("task"),
                    text: text.into(),
                    status: TaskStatus::Incomplete,
                    agent_id: sender.into(),
                    parent_task_id: command.parent_task_id.clone().unwrap_or_default(),
                    blocked_by_task_id: String::new(),
                    position: tasks.iter().map(|t| t.position).fold(-1.0, f64::max) + 1.0,
                    images: vec![],
                    created_at: at,
                    updated_at: at,
                }
            } else {
                task.context("no such task; reuse requires an explicit taskId")?
                    .clone()
            };
            let update = name == "manage_tasks" && command.action.as_deref() == Some("update");
            if update {
                if let Some(text) = &command.text {
                    next.text = bounded(Some(text), "task text", 500)?.trim().into();
                }
                if let Some(status) = command.status {
                    anyhow::ensure!(
                        status != TaskStatus::Complete,
                        "only a person marks a task complete; use done"
                    );
                    if status != next.status {
                        bounded(command.note.as_deref(), "status-change note", 4000)?;
                    }
                    next.status = status;
                }
                if let Some(parent) = &command.parent_task_id {
                    next.parent_task_id = parent.clone();
                }
                if let Some(blocker) = &command.blocked_by_task_id {
                    next.blocked_by_task_id = blocker.clone();
                } else if next.status != TaskStatus::Blocked {
                    next.blocked_by_task_id.clear();
                }
                next.updated_at = now();
            } else {
                anyhow::ensure!(
                    command.status.is_none() && command.blocked_by_task_id.is_none(),
                    "status changes require update"
                );
                anyhow::ensure!(
                    create
                        || (name == "task_notes" || command.text.is_none())
                            && command.parent_task_id.is_none(),
                    "explicit reuse leaves the task unchanged"
                );
            }
            if create || update && task.is_some_and(|old| old.parent_task_id != next.parent_task_id)
            {
                validate_task_parent(&tasks, &next.id, &next.parent_task_id)?;
            }
            if create
                || update
                    && task.is_some_and(|old| {
                        old.status != next.status
                            || old.blocked_by_task_id != next.blocked_by_task_id
                    })
            {
                validate_task_dependency(&tasks, &next.id, next.status, &next.blocked_by_task_id)?;
            }
            let note_text = if name == "task_notes" {
                command.text.as_deref()
            } else {
                command.note.as_deref()
            };
            if name == "task_notes" || name == "track_and_delegate" {
                bounded(note_text, "note", 4000)?;
            }
            let note = note_text
                .map(|text| {
                    bounded(Some(text), "note", 4000).map(|text| TaskNote {
                        id: new_id("note"),
                        task_id: next.id.clone(),
                        text: text.trim().into(),
                        agent_id: sender.into(),
                        at: now(),
                    })
                })
                .transpose()?;
            receipt = self.store.native_work_track(
                sender,
                &id,
                &next,
                if update { task } else { None },
                create,
                note.as_ref(),
            )?;
            self.emit(Event::Sync);
        }
        if let Some(delegation) = &command.delegation {
            // This UUID is persisted before dispatch. Existing delivery code binds its full payload.
            let message = delegation.text.as_str();
            let accepted = self
                .bound_native_delivery(sender, &id, &receipt, delegation)
                .ok()
                .is_some_and(|d| {
                    matches!(
                        d["state"].as_str(),
                        Some("accepted" | "steered" | "unconfirmed")
                    )
                });
            let result = if accepted {
                Ok(())
            } else {
                self.send_focus_message(
                    sender,
                    &delegation.target_id,
                    &message,
                    &id,
                    delegation.urgent,
                    delegation.title.as_deref(),
                )
                .await
            };
            let mut delivery = self.native_work_delivery_receipt(sender, &id, &receipt, delegation);
            if let Err(error) = result {
                delivery["error"] = json!(error.to_string());
            }
            let status = delivery_status(&delivery);
            receipt = self
                .store
                .native_work_delivery(sender, &id, &delivery, status)?;
        }
        receipt["meaning"]=json!("Saved tracking is separate from internal delivery. Delivery acceptance is neither completed work nor human approval.");
        Ok(receipt)
    }
    fn bound_native_delivery(
        &self,
        sender: &str,
        id: &str,
        receipt: &Value,
        delegation: &Delegation,
    ) -> Result<Value> {
        anyhow::ensure!(
            receipt["tracking"]["task"]["id"].is_string(),
            "saved tracking has no task"
        );
        self.store.verify_focus_message(
            id,
            sender,
            &delegation.target_id,
            &delegation.text,
            delegation.urgent,
            delegation.title.as_deref().map(str::trim),
        )?;
        self.focus_message_delivery(id, &delegation.target_id)
    }

    fn native_work_delivery_receipt(
        &self,
        sender: &str,
        id: &str,
        receipt: &Value,
        delegation: &Delegation,
    ) -> Value {
        let mut delivery = self
            .bound_native_delivery(sender, id, receipt, delegation)
            .unwrap_or_else(|error| json!({"state":"not_accepted","error":error.to_string()}));
        delivery["requestId"] = json!(id);
        delivery["targetId"] = json!(delegation.target_id);
        delivery
    }
}

fn task_summary(task: &TaskItem) -> Value {
    let mut text = task.text.chars();
    let summary: String = text.by_ref().take(500).collect();
    json!({"id":task.id,"text":summary,"truncated":text.next().is_some(),"status":task.status,"agentId":task.agent_id,"parentTaskId":task.parent_task_id,"blockedByTaskId":task.blocked_by_task_id,"updatedAt":task.updated_at})
}

fn delivery_status(delivery: &Value) -> &'static str {
    match delivery["state"].as_str() {
        Some("queued") => "queued",
        Some("unconfirmed") => "unconfirmed",
        Some("accepted" | "steered") => "accepted",
        _ => "partial",
    }
}
