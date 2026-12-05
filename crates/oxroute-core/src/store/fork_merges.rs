use super::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkMerge {
    pub operation_id: String,
    pub child_id: String,
    pub parent_id: String,
    pub state: String,
    pub error: Option<String>,
    #[serde(default)]
    pub after_entry: i64,
    #[serde(default)]
    pub through_entry: i64,
}

impl Store {
    pub(crate) fn save_fork_admission(&self, key: &str, agent: &str, stage: &str) -> Result<()> {
        self.set(
            key,
            &serde_json::json!({"key":key,"agent":agent,"stage":stage}).to_string(),
        )
    }
    pub(crate) fn clear_interrupted_fork_admissions(&self, agent: &str) -> Result<()> {
        self.with(|c| { c.execute("DELETE FROM kv WHERE key GLOB 'fork-admission:*' AND json_extract(value,'$.agent')=?1 AND json_extract(value,'$.stage')='interrupted'", [agent])?; Ok(()) })
    }
    pub(crate) fn clear_fork_admission(&self, key: &str) -> Result<()> {
        self.with(|c| {
            c.execute("DELETE FROM kv WHERE key=?1", [key])?;
            Ok(())
        })
    }

    pub fn pending_fork_context(&self, agent: &str) -> Result<Vec<i64>> {
        self.with(|c| {
            let mut query = c.prepare("SELECT id FROM pending_context WHERE agent_id=?1 AND ordinal LIKE 'fork-merge-context_%'")?;
            let rows = query.query_map([agent], |row| row.get(0))?.collect::<rusqlite::Result<_>>()?;
            Ok(rows)
        })
    }

    pub fn fork_merge(&self, child: &str) -> Result<Option<ForkMerge>> {
        self.get(&format!("fork-merge:{child}"))?
            .map(|value| Ok(serde_json::from_str(&value)?))
            .transpose()
    }

    pub fn request_fork_merge(&self, child: &str, parent: &str) -> Result<ForkMerge> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let key = format!("fork-merge:{child}");
            let uncertain: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM kv WHERE key GLOB 'fork-admission:*' AND json_extract(value,'$.agent') IN (?1,?2) AND json_extract(value,'$.stage')='interrupted')", params![child,parent], |row| row.get(0))?;
            anyhow::ensure!(!uncertain, "A queued conversation operation was interrupted. Resume that conversation before retrying the merge.");

            let previous: Option<String> = tx.query_row("SELECT value FROM kv WHERE key=?1", [&key], |row| row.get(0)).optional()?;
            let mut after_entry = 0;
            if let Some(value) = previous {
                let saved: ForkMerge = serde_json::from_str(&value)?;
                anyhow::ensure!(saved.parent_id == parent, "the merge destination changed");
                let archived: bool = tx.query_row("SELECT archived FROM agents WHERE id=?1", [child], |row| row.get(0))?;
                if saved.state == "queued" || (saved.state == "done" && archived) { return Ok(saved); }
                after_entry = if saved.state == "done" { saved.through_entry } else { saved.after_entry };
            }
            let intent = ForkMerge { operation_id: crate::model::new_id("fork-merge"), child_id: child.into(), parent_id: parent.into(), state: "queued".into(), error: None, after_entry, through_entry: 0 };
            tx.execute("INSERT OR REPLACE INTO kv(key,value) VALUES(?1,?2)", params![key, serde_json::to_string(&intent)?])?;
            for agent in [child, parent] {
                tx.execute("INSERT INTO entries(agent_id,at,kind,text) VALUES(?1,?2,'notice','Fork merge queued')", params![agent, crate::model::now()])?;
            }
            tx.commit()?;
            Ok(intent)
        })
    }

    /// Import, retire and acknowledge in one commit. A restarted dispatcher
    /// cannot duplicate the import or lose a fork between those operations.
    pub fn finish_fork_merge(
        &self,
        intent: &ForkMerge,
        through: i64,
        question: &str,
        context: &str,
    ) -> Result<bool> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let key = format!("fork-merge:{}", intent.child_id);
            let raw: String = tx.query_row("SELECT value FROM kv WHERE key=?1", [&key], |r| r.get(0))?;
            let mut saved: ForkMerge = serde_json::from_str(&raw)?;
            if saved.state != "queued" || saved.operation_id != intent.operation_id { return Ok(false); }
            anyhow::ensure!(saved.parent_id == intent.parent_id, "the merge destination changed");
            let pair: i64 = tx.query_row("SELECT COUNT(*) FROM agents WHERE id IN (?1,?2)", params![saved.child_id,saved.parent_id], |row| row.get(0))?;
            anyhow::ensure!(pair == 2, "a merge conversation no longer exists");
            let backends: i64 = tx.query_row("SELECT COUNT(DISTINCT backend) FROM agents WHERE id IN (?1,?2)", params![saved.child_id,saved.parent_id], |row| row.get(0))?;
            anyhow::ensure!(backends == 1, "a fork can only merge into the same backend");
            let latest: i64 = tx.query_row("SELECT COALESCE(MAX(id),0) FROM entries WHERE agent_id=?1", [&saved.child_id], |row| row.get(0))?;
            if latest != through { return Ok(false); }

            let parent: String = tx.query_row("SELECT detail FROM entries WHERE agent_id=?1 AND kind='forked-from' ORDER BY id DESC LIMIT 1", [&saved.child_id], |row| row.get(0))?;
            anyhow::ensure!(parent == saved.parent_id, "the merge destination changed");
            let children: i64 = tx.query_row("SELECT COUNT(*) FROM agents a WHERE archived=0 AND EXISTS(SELECT 1 FROM entries e WHERE e.agent_id=a.id AND e.kind='forked-from' AND e.detail=?1 AND e.id=(SELECT MAX(id) FROM entries WHERE agent_id=a.id AND kind='forked-from'))", [&saved.child_id], |row| row.get(0))?;
            anyhow::ensure!(children == 0, "merge or archive this fork's child panes first");
            let context_key = crate::model::new_id("fork-merge-context");
            tx.execute("INSERT INTO kv(key,value) VALUES(?1,?2)", params![context_key, serde_json::to_string(&(question, context))?])?;
            tx.execute("INSERT INTO pending_context(agent_id,ordinal,question,answer) VALUES(?1,?2,?3,?4)", params![saved.parent_id, context_key, question, context])?;
            tx.execute("INSERT INTO entries(agent_id,at,kind,text,detail,item_id) VALUES(?1,?2,'merged','Fork merged',?3,?4)", params![saved.parent_id, crate::model::now(), saved.child_id, context_key])?;
            tx.execute("INSERT INTO entries(agent_id,at,kind,text,detail) VALUES(?1,?2,'merged-into','Merged into parent',?3)", params![saved.child_id, crate::model::now(), saved.parent_id])?;
            tx.execute("UPDATE agents SET archived=1 WHERE id=?1", [&saved.child_id])?;
            saved.state = "done".into();
            saved.through_entry = through;
            tx.execute("UPDATE kv SET value=?2 WHERE key=?1", params![key, serde_json::to_string(&saved)?])?;
            tx.commit()?;
            Ok(true)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stale_completion_cannot_finish_a_restored_forks_new_merge() {
        let store = Store::in_memory().unwrap();
        store
            .with(|c| {
                for id in ["parent", "branch"] {
                    c.execute(
                        "INSERT INTO agents(id,name,backend,model) VALUES(?1,?1,'codex','fixture')",
                        [id],
                    )?;
                }
                Ok(())
            })
            .unwrap();
        store
            .add_entry(
                "branch",
                crate::model::now(),
                EntryKind::ForkedFrom,
                "Parent context",
                "parent",
                "",
            )
            .unwrap();
        let first = store.request_fork_merge("branch", "parent").unwrap();
        let through = store.latest_entry_id("branch").unwrap().unwrap();
        assert!(store
            .finish_fork_merge(&first, through, "First request", "First result")
            .unwrap());
        store.set_agent_archived("branch", false, false).unwrap();
        store
            .add_entry(
                "branch",
                crate::model::now(),
                EntryKind::You,
                "Additional request",
                "",
                "",
            )
            .unwrap();
        let next = store.request_fork_merge("branch", "parent").unwrap();
        let through = store.latest_entry_id("branch").unwrap().unwrap();
        assert!(
            !store
                .finish_fork_merge(&first, through, "Stale request", "Stale result")
                .unwrap(),
            "A delayed worker must not commit a later merge intention"
        );
        assert_eq!(store.fork_merge("branch").unwrap().unwrap().state, "queued");
        assert!(!store.agent_archived("branch").unwrap());
        assert!(store
            .finish_fork_merge(&next, through, "Additional request", "Additional result")
            .unwrap());
        assert_eq!(store.merged_context("parent", 0).unwrap().len(), 2);
    }
}
