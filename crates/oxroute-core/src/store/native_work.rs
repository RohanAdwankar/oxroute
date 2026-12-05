//! Atomic saved work stages, separate from retryable internal delivery.
use super::*;
use serde_json::{json, Value};

fn saved(c: &Connection, actor: &str, id: &str) -> Result<(String, Value)> {
    let (payload, receipt): (String, String) = c
        .query_row(
            "SELECT payload,receipt FROM native_work_operations WHERE actor=?1 AND id=?2",
            params![actor, id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .context("no such operation for this agent")?;
    Ok((payload, serde_json::from_str(&receipt)?))
}

// Private CAS snapshots store float bits, avoiding decimal parser rounding in equality guards.
fn encode_basis(task: &TaskItem) -> Result<String> {
    let mut value = serde_json::to_value(task)?;
    for (key, bits) in [
        ("position", task.position.to_bits()),
        ("createdAt", task.created_at.to_bits()),
        ("updatedAt", task.updated_at.to_bits()),
    ] {
        value[key] = json!(bits);
    }
    Ok(value.to_string())
}
fn decode_basis(snapshot: &str) -> Result<TaskItem> {
    let mut value: Value = serde_json::from_str(snapshot)?;
    for key in ["position", "createdAt", "updatedAt"] {
        let bits = value[key]
            .as_u64()
            .context("original task snapshot has an invalid float representation")?;
        value[key] = json!(f64::from_bits(bits));
    }
    Ok(serde_json::from_value(value)?)
}

impl Store {
    pub fn native_work_prepare(
        &self,
        actor: &str,
        runtime_key: &str,
        payload: &Value,
        basis: Option<&TaskItem>,
    ) -> Result<Value> {
        anyhow::ensure!(
            !runtime_key.is_empty() && runtime_key.len() <= 2048,
            "runtime call identity is required"
        );
        let payload = payload.to_string();
        self.with(|c| {
            let tx=c.unchecked_transaction()?;
            if let Some((old,receipt))=tx.query_row("SELECT payload,receipt FROM native_work_operations WHERE actor=?1 AND runtime_key=?2",params![actor,runtime_key],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).optional()? {
                anyhow::ensure!(old==payload,"operation identity conflicts with its original payload");
                return Ok(serde_json::from_str(&receipt)?);
            }
            let id=uuid::Uuid::new_v4().to_string();
            let mut receipt=json!({"operationId":id,"status":"prepared","tracking":{"status":"pending"},"delivery":{"state":"not_requested"}});
            if let Some(source)=serde_json::from_str::<Value>(&payload)?["arguments"].get("source") {receipt["source"]=source.clone();}
            tx.execute("INSERT INTO native_work_operations(id,actor,runtime_key,payload,receipt) VALUES(?1,?2,?3,?4,?5)",params![id,actor,runtime_key,payload,receipt.to_string()])?;
            if let Some(basis)=basis {tx.execute("INSERT INTO native_work_task_bases(operation_id,snapshot) VALUES(?1,?2)",params![id,encode_basis(basis)?])?;}
            tx.commit()?;
            Ok(receipt)
        })
    }

    pub fn native_work_receipt(
        &self,
        actor: &str,
        id: &str,
        payload: Option<&Value>,
    ) -> Result<Value> {
        self.read(|c| {
            let (old, receipt) = saved(c, actor, id)?;
            anyhow::ensure!(
                payload.is_none_or(|p| p.to_string() == old),
                "operation identity conflicts with its original payload"
            );
            Ok(receipt)
        })
    }

    pub fn native_work_request(&self, actor: &str, id: &str) -> Result<Value> {
        self.read(|c| Ok(serde_json::from_str(&saved(c, actor, id)?.0)?))
    }

    /// Task mutation, author-correct note and verified saved-record receipt commit together.
    pub fn native_work_track(
        &self,
        actor: &str,
        id: &str,
        task: &TaskItem,
        previous: Option<&TaskItem>,
        create: bool,
        note: Option<&TaskNote>,
    ) -> Result<Value> {
        self.with(|c| {
            let tx=c.unchecked_transaction()?;
            let (_,mut receipt)=saved(&tx,actor,id)?;
            if receipt["tracking"]["status"]=="saved" {return Ok(receipt);}
            if create {
                anyhow::ensure!(task.agent_id==actor,"new task belongs to its authenticated creator");
                tx.execute("INSERT INTO tasks(id,text,status,blocked_by_task_id,agent_id,position,images,created_at,updated_at,parent_task_id) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",params![task.id,task.text,task.status.as_str(),task.blocked_by_task_id,task.agent_id,task.position,serde_json::to_string(&task.images)?,task.created_at,task.updated_at,task.parent_task_id])?;
            } else if previous.is_some() {
                let snapshot:String=tx.query_row("SELECT snapshot FROM native_work_task_bases WHERE operation_id=?1",[id],|row|row.get(0)).optional()?.context("original task inspection is unavailable; inspect the task before a new operation")?;
                let basis=decode_basis(&snapshot)?;
                anyhow::ensure!(basis.id==task.id && basis.agent_id==task.agent_id && Self::task_matches(&tx,&basis)?,"task changed since the original inspection; inspect it before a new operation");
                tx.execute("UPDATE tasks SET text=?1,status=?2,blocked_by_task_id=?3,parent_task_id=?4,updated_at=?5 WHERE id=?6",params![task.text,task.status.as_str(),task.blocked_by_task_id,task.parent_task_id,task.updated_at,task.id])?;
            }
            let task_json:String=tx.query_row("SELECT json_object('id',id,'text',text,'status',status,'agentId',agent_id,'parentTaskId',parent_task_id,'blockedByTaskId',blocked_by_task_id,'updatedAt',updated_at) FROM tasks WHERE id=?1",[&task.id],|r|r.get(0)).optional()?.context("task no longer exists")?;
            let mut task_value=serde_json::from_str::<Value>(&task_json)?;
            let full_text=task_value["text"].as_str().unwrap_or_default();
            if full_text.len()>2000 {
                let preview=full_text.chars().take(500).collect::<String>();
                task_value["text"]=json!(preview);task_value["truncated"]=json!(true);
            }
            let mut tracking=json!({"status":"saved","task":task_value});
            if let Some(note)=note {
                anyhow::ensure!(note.agent_id==actor && note.task_id==task.id,"note author and task must match the operation");
                tx.execute("INSERT INTO task_notes(id,task_id,text,agent_id,at) VALUES(?1,?2,?3,?4,?5)",params![note.id,note.task_id,note.text,note.agent_id,note.at])?;
                let note_json:String=tx.query_row("SELECT json_object('id',id,'taskId',task_id,'text',text,'agentId',agent_id,'at',at) FROM task_notes WHERE id=?1",[&note.id],|r|r.get(0))?;
                let readback:TaskNote=serde_json::from_str(&note_json)?;
                anyhow::ensure!(readback.id==note.id && readback.task_id==task.id && readback.agent_id==actor && readback.text==note.text,"saved note verification failed");
                tracking["note"]=serde_json::to_value(readback)?;
            }
            receipt["tracking"]=tracking;
            receipt["status"]=json!("saved");
            tx.execute("UPDATE native_work_operations SET receipt=?1 WHERE id=?2 AND actor=?3",params![receipt.to_string(),id,actor])?;
            tx.commit()?;
            Ok(receipt)
        })
    }

    pub fn native_work_delivery(
        &self,
        actor: &str,
        id: &str,
        delivery: &Value,
        status: &str,
    ) -> Result<Value> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let (_, mut receipt) = saved(&tx, actor, id)?;
            receipt["delivery"] = delivery.clone();
            receipt["status"] = json!(status);
            tx.execute(
                "UPDATE native_work_operations SET receipt=?1 WHERE actor=?2 AND id=?3",
                params![receipt.to_string(), actor, id],
            )?;
            tx.commit()?;
            Ok(receipt)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn task(id: &str) -> TaskItem {
        TaskItem {
            id: id.into(),
            text: "Tracked outcome".into(),
            status: TaskStatus::Incomplete,
            parent_task_id: String::new(),
            blocked_by_task_id: String::new(),
            agent_id: "source".into(),
            position: 1.0,
            images: vec![],
            created_at: 1.0,
            updated_at: 1.0,
        }
    }
    fn apply_native(store: &Store, next: &TaskItem, previous: &TaskItem) -> Result<Value> {
        let operation = store.native_work_prepare(
            "source",
            &next.id,
            &json!({"task":next.id}),
            Some(previous),
        )?;
        store.native_work_track(
            "source",
            operation["operationId"].as_str().unwrap(),
            next,
            Some(previous),
            false,
            None,
        )
    }
    #[test]
    fn task_graph_guard_serializes_mixed_writers() {
        for native_first in [true, false] {
            for parent in [true, false] {
                let store = Store::in_memory().unwrap();
                let first = task("first");
                let second = task("second");
                store.save_task(&first).unwrap();
                store.save_task(&second).unwrap();
                let mut forward = first.clone();
                let mut backward = second.clone();
                if parent {
                    forward.parent_task_id = second.id.clone();
                    backward.parent_task_id = first.id.clone();
                } else {
                    forward.status = TaskStatus::Blocked;
                    forward.blocked_by_task_id = second.id.clone();
                    backward.status = TaskStatus::Blocked;
                    backward.blocked_by_task_id = first.id.clone();
                }
                if native_first {
                    apply_native(&store, &forward, &first).unwrap();
                    assert!(store.save_task_checked(&backward, &second).is_err());
                } else {
                    store.save_task_checked(&forward, &first).unwrap();
                    assert!(apply_native(&store, &backward, &second).is_err());
                }
                assert!(
                    store.save_task(&backward).is_err(),
                    "all Store graph writes use the same transactional invariant"
                );
                let current = store.tasks().unwrap();
                let second = current.iter().find(|t| t.id == second.id).unwrap();
                assert!(second.parent_task_id.is_empty() && second.blocked_by_task_id.is_empty());
            }
        }
    }
    #[test]
    fn task_snapshot_guard_preserves_same_timestamp_changes() {
        let store = Store::in_memory().unwrap();
        let previous = task("retained");
        store.save_task(&previous).unwrap();
        let mut approved = previous.clone();
        approved.status = TaskStatus::Complete;
        approved.text = "Approved outcome".into();
        approved.agent_id = "assigned-owner".into();
        store.save_task(&approved).unwrap();
        let mut stale = previous.clone();
        stale.status = TaskStatus::Done;
        assert!(apply_native(&store, &stale, &previous).is_err());
        assert!(store.save_task_checked(&stale, &previous).is_err());
        let mut retry = approved.clone();
        retry.status = TaskStatus::Done;
        assert!(
            apply_native(&store, &retry, &approved).is_err(),
            "the same pending operation cannot adopt a newer inspection basis"
        );
        let current = &store.tasks().unwrap()[0];
        assert_eq!(current.status, TaskStatus::Complete);
        assert_eq!(current.agent_id, approved.agent_id);
        assert_eq!(current.text, approved.text);
    }
}

#[cfg(test)]
mod migration_tests {
    use super::*;
    #[test]
    fn task_graph_install_preserves_existing_rows_and_unrelated_edits() {
        let path = std::env::temp_dir().join(crate::model::new_id("task-graph-store"));
        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(SCHEMA).unwrap();
            migrate(&c).unwrap();
            c.execute("INSERT INTO tasks(id,text,status,created_at,updated_at,parent_task_id) VALUES('retained','Retained source','incomplete',1,1,'missing-source')",[]).unwrap();
        }
        let store = Store::open(&path).unwrap();
        let before = store.tasks().unwrap()[0].clone();
        assert_eq!(before.parent_task_id, "missing-source");
        let mut edited = before.clone();
        edited.text = "Updated source label".into();
        store.save_task_checked(&edited, &before).unwrap();
        assert_eq!(
            store.tasks().unwrap()[0].parent_task_id,
            before.parent_task_id,
            "unrelated edits retain historical data"
        );
        let mut repaired = edited.clone();
        repaired.parent_task_id.clear();
        store.save_task_checked(&repaired, &edited).unwrap();
        assert!(store.tasks().unwrap()[0].parent_task_id.is_empty());
        drop(store);
        std::fs::remove_file(path).unwrap();
    }
}

#[cfg(test)]
mod retry_tests {
    use super::*;
    #[test]
    fn failed_update_keeps_original_basis_across_restart() {
        let path = std::env::temp_dir().join(crate::model::new_id("native-basis-store"));
        let make = |id: &str, parent: &str| TaskItem {
            id: id.into(),
            text: "Tracked outcome".into(),
            status: TaskStatus::Incomplete,
            parent_task_id: parent.into(),
            blocked_by_task_id: String::new(),
            agent_id: "source".into(),
            position: 1.0,
            images: vec![],
            created_at: 1.0,
            updated_at: 1.0,
        };
        let previous = make("primary", "");
        let other = make("related", "primary");
        let payload = json!({"tool":"manage_tasks","arguments":{"action":"update","taskId":previous.id,"status":"done","parentTaskId":other.id}});
        let operation = {
            let store = Store::open(&path).unwrap();
            store.save_task(&previous).unwrap();
            store.save_task(&other).unwrap();
            let receipt = store
                .native_work_prepare("source", "retained-intention", &payload, Some(&previous))
                .unwrap();
            let mut invalid = previous.clone();
            invalid.status = TaskStatus::Done;
            invalid.parent_task_id = other.id.clone();
            assert!(store
                .native_work_track(
                    "source",
                    receipt["operationId"].as_str().unwrap(),
                    &invalid,
                    Some(&previous),
                    false,
                    None
                )
                .is_err());
            receipt["operationId"].as_str().unwrap().to_string()
        };
        let store = Store::open(&path).unwrap();
        store.approve_task_tree(&previous.id).unwrap();
        let mut current = store
            .tasks()
            .unwrap()
            .into_iter()
            .find(|t| t.id == previous.id)
            .unwrap();
        current.agent_id = "assigned-owner".into();
        current.text = "Approved revised outcome".into();
        store.save_task(&current).unwrap();
        let mut repaired = other;
        repaired.parent_task_id.clear();
        store.save_task(&repaired).unwrap();
        drop(store);
        let store = Store::open(&path).unwrap();
        let repeated = store
            .native_work_prepare("source", "retained-intention", &payload, Some(&current))
            .unwrap();
        assert_eq!(repeated["operationId"], operation);
        let mut retry = current.clone();
        retry.status = TaskStatus::Done;
        retry.parent_task_id = repaired.id.clone();
        assert!(store
            .native_work_track("source", &operation, &retry, Some(&current), false, None)
            .is_err());
        let saved = store
            .tasks()
            .unwrap()
            .into_iter()
            .find(|t| t.id == current.id)
            .unwrap();
        assert_eq!(saved.status, TaskStatus::Complete);
        assert_eq!(saved.agent_id, current.agent_id);
        assert_eq!(saved.text, current.text);
        let fresh = store
            .native_work_prepare(
                "source",
                "new-inspected-intention",
                &payload,
                Some(&current),
            )
            .unwrap();
        store
            .native_work_track(
                "source",
                fresh["operationId"].as_str().unwrap(),
                &retry,
                Some(&current),
                false,
                None,
            )
            .unwrap();
        drop(store);
        std::fs::remove_file(path).unwrap();
    }
}

#[cfg(test)]
mod precision_tests {
    use super::*;
    #[test]
    fn original_basis_preserves_fractional_database_values() {
        let store = Store::in_memory().unwrap();
        let at = crate::model::now();
        for index in 0..64 {
            let original = TaskItem {
                id: format!("fractional-{index}"),
                text: "Tracked outcome".into(),
                status: TaskStatus::Incomplete,
                parent_task_id: String::new(),
                blocked_by_task_id: String::new(),
                agent_id: "source".into(),
                position: 1.0 / (index + 3) as f64,
                images: vec![],
                created_at: at,
                updated_at: at + (index as f64) / 1000000.0,
            };
            store.save_task(&original).unwrap();
            let receipt = store
                .native_work_prepare(
                    "source",
                    &original.id,
                    &json!({"taskId":original.id}),
                    Some(&original),
                )
                .unwrap();
            let mut next = original.clone();
            next.text = "Updated outcome".into();
            store
                .native_work_track(
                    "source",
                    receipt["operationId"].as_str().unwrap(),
                    &next,
                    Some(&original),
                    false,
                    None,
                )
                .unwrap();
            let mut dependency = next.clone();
            dependency.id = format!("dependency-{index}");
            dependency.parent_task_id = next.id.clone();
            store.save_task(&dependency).unwrap();
            let retry = store
                .native_work_prepare(
                    "source",
                    &format!("retry-{index}"),
                    &json!({"taskId":next.id,"parentTaskId":dependency.id}),
                    Some(&next),
                )
                .unwrap();
            let mut linked = next.clone();
            linked.parent_task_id = dependency.id.clone();
            assert!(store
                .native_work_track(
                    "source",
                    retry["operationId"].as_str().unwrap(),
                    &linked,
                    Some(&next),
                    false,
                    None
                )
                .is_err());
            dependency.parent_task_id.clear();
            store.save_task(&dependency).unwrap();
            store
                .native_work_track(
                    "source",
                    retry["operationId"].as_str().unwrap(),
                    &linked,
                    Some(&next),
                    false,
                    None,
                )
                .unwrap();
        }
    }
}
