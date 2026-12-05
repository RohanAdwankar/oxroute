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

impl Store {
    pub fn native_work_prepare(
        &self,
        actor: &str,
        runtime_key: &str,
        payload: &Value,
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
            } else if let Some(previous)=previous {
                anyhow::ensure!(previous.agent_id==task.agent_id,"task updates must preserve existing ownership");
                let changed=tx.execute("UPDATE tasks SET text=?1,status=?2,blocked_by_task_id=?3,parent_task_id=?4,updated_at=?5 WHERE id=?6 AND agent_id=?7 AND updated_at=?8",params![task.text,task.status.as_str(),task.blocked_by_task_id,task.parent_task_id,task.updated_at,task.id,previous.agent_id,previous.updated_at])?;
                anyhow::ensure!(changed==1,"task changed since inspection; inspect it before a new operation");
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
