use super::*;
use serde::{Deserialize,Serialize};

/// Local context delivery, independent of source response/disposition state.
#[derive(Clone,Debug,Serialize,Deserialize)]
#[serde(rename_all="camelCase")]
pub struct InboxContextSubmission { pub agent_id:String, pub entry_id:i64 }

#[derive(Deserialize)]
struct Member { id:String, revision:i64 }
#[derive(Deserialize)]
struct QuotedSource { id:String, revision:i64, source:String, #[serde(default)] members:Vec<Member> }

pub(super) fn consume(c:&Connection,agent:&str,entry:i64,detail:&str)->Result<()> {
    let Some(raw)=detail.strip_prefix("diff-attachments:") else {return Ok(())};
    let Ok(quotes)=serde_json::from_str::<Vec<serde_json::Value>>(raw) else {return Ok(())};
    for quote in quotes {
        let Some(value)=quote.get("inbox") else {continue};
        let Ok(source)=serde_json::from_value::<QuotedSource>(value.clone()) else {continue};
        let primary=Member{id:source.id.clone(),revision:source.revision};
        for member in source.members.into_iter().chain(std::iter::once(primary)) {
            c.execute("INSERT INTO inbox_context_submissions(signal_id,revision,agent_id,entry_id)
                SELECT s.id,s.revision,?1,?2 FROM signals s JOIN signals root ON root.id=?3
                WHERE s.id=?4 AND s.revision=?5 AND root.source=?6 AND s.source=root.source AND s.conversation=root.conversation AND s.thread_key=root.thread_key
                ON CONFLICT(signal_id,revision) DO UPDATE SET agent_id=excluded.agent_id,entry_id=excluded.entry_id WHERE excluded.entry_id>inbox_context_submissions.entry_id",
                params![agent,entry,source.id,member.id,member.revision,source.source])?;
        }
    }
    Ok(())
}

pub(super) fn backfill(c:&Connection)->Result<()> {
    if c.query_row("SELECT EXISTS(SELECT 1 FROM kv WHERE key='inbox-context-submissions-backfilled')",[],|r|r.get::<_,bool>(0))? {return Ok(())}
    let tx=c.unchecked_transaction()?;
    {
        let mut query=tx.prepare("SELECT e.id,e.agent_id,e.detail FROM entries_search JOIN entries e ON e.id=entries_search.rowid WHERE entries_search MATCH 'detail : \"diff-attachments:\"' AND e.kind='you' AND e.detail LIKE 'diff-attachments:%' ORDER BY e.id")?;
        for row in query.query_map([],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?)))? {
            let (entry,agent,detail)=row?;consume(&tx,&agent,entry,&detail)?;
        }
    }
    tx.execute("INSERT INTO kv VALUES('inbox-context-submissions-backfilled','true')",[])?;
    tx.commit()?;Ok(())
}

impl Store {
    pub(super) fn inbox_context_from(c:&Connection,id:&str,revision:i64)->Result<Option<InboxContextSubmission>> {
        Ok(c.query_row("SELECT agent_id,entry_id FROM inbox_context_submissions WHERE signal_id=?1 AND revision=?2",params![id,revision],|r|Ok(InboxContextSubmission{agent_id:r.get(0)?,entry_id:r.get(1)?})).optional()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn signal(id:&str,thread:&str,at:f64)->Signal {Signal{id:id.into(),source:crate::inbox::OUTLOOK.into(),conversation:"mailbox".into(),thread_key:thread.into(),external_id:id.into(),author:"source-author".into(),text:"Retained source request".into(),at,label:"Source context".into(),attachments:vec![],root:true}}
    fn quote(item:&InboxItem,members:serde_json::Value)->String {format!("diff-attachments:{}",serde_json::json!([{"inbox":{"id":item.signal.id,"revision":item.revision,"source":item.signal.source,"members":members}}]))}
    #[test]
    fn accepted_context_is_revision_scoped_and_independent_of_response_state()->Result<()> {
        let store=Store::in_memory()?;store.set("inbox-dm:workspace:direct","true")?;
        let first=Signal{source:crate::inbox::SLACK.into(),conversation:"workspace:reader:direct".into(),..signal("first","thread",1.0)};
        let other=Signal{id:"other".into(),external_id:"other".into(),thread_key:"separate".into(),at:2.0,..first.clone()};
        store.import_inbox(&first,"")?;store.import_inbox(&other,"")?;
        let item=store.inbox_item(&first.id)?.unwrap();
        let draft=InboxAction{targets:vec![],members:vec![],request_id:uuid::Uuid::new_v4().to_string(),revision:item.revision,context_revision:item.context_revision,action:"save_draft".into(),target:None,recommendation_id:None,draft:None};
        store.save_inbox_action(&first.id,&draft,"coordinator",Some("Retained source reply draft"),None)?;
        store.with(|c|{c.execute("INSERT INTO tasks(id,text,status,created_at,updated_at) VALUES('retained','Independent work','incomplete',1,1)",[])?;Ok(())})?;
        let detail=quote(&item,serde_json::json!([{"id":other.id,"revision":0}]));
        let entry=store.accept_user_entry("destination",3.0,"Submitted source context",&detail,"request")?.unwrap();
        assert!(store.accept_user_entry("destination",4.0,"Submitted source context",&detail,"request")?.is_none());
        let delivered=store.inbox_item(&first.id)?.unwrap();let receipt=delivered.context_submission.unwrap();
        assert_eq!(receipt.entry_id,entry.id);assert_eq!(receipt.agent_id,"destination");
        assert_eq!(delivered.state,InboxState::Waiting);let review=delivered.review.unwrap();assert_eq!(review.state,item.review.unwrap().state);assert_eq!(review.draft.as_deref(),Some("Retained source reply draft"));
        assert!(store.inbox_item(&other.id)?.unwrap().context_submission.is_none(),"Unrelated source scope cannot be consumed by a quoted member ID");
        assert!(store.inbox_destination(&first)?.is_none());
        store.read(|c|{assert_eq!(c.query_row("SELECT status FROM tasks WHERE id='retained'",[],|r|r.get::<_,String>(0))?,"incomplete");Ok(())})?;
        let later=Signal{id:"later".into(),external_id:"later".into(),at:5.0,..first.clone()};store.import_inbox(&later,"")?;
        let (groups,_,_)=store.inbox_snapshot(100)?;
        assert!(groups.iter().find(|i|i.signal.thread_key=="thread").unwrap().context_submission.is_none(),"A new member retains its own context decision");
        let current=store.inbox_item(&later.id)?.unwrap();store.accept_user_entry("destination",5.5,"Submit remaining source context",&quote(&current,serde_json::json!([])),"later-request")?;
        let groups=store.inbox_snapshot(100)?.0;assert!(groups.iter().find(|i|i.signal.thread_key=="thread").unwrap().context_submission.is_some(),"A group retires after every pending member was explicitly submitted");
        let mut revised=first.clone();revised.text="Revised source request".into();store.import_inbox(&revised,"")?;
        assert!(store.inbox_item(&first.id)?.unwrap().context_submission.is_none());
        store.accept_user_entry("destination",6.0,"Stale quote",&detail,"stale-request")?;
        assert!(store.inbox_item(&first.id)?.unwrap().context_submission.is_none(),"A stale quote never consumes the edited source");
        Ok(())
    }
    #[test]
    fn historical_context_backfills_once_and_reopen_survives_restart()->Result<()> {
        let root=std::env::temp_dir().join(crate::model::new_id("context-history"));std::fs::create_dir_all(&root)?;let path=root.join("state.sqlite3");
        let store=Store::open(&path)?;let source=signal("incoming","thread",1.0);store.import_inbox(&source,"")?;
        let item=store.inbox_item(&source.id)?.unwrap();let detail=quote(&item,serde_json::json!([]));
        store.add_entry("destination",2.0,EntryKind::You,"Historical submitted context",&detail,"")?;
        store.with(|c|{c.execute("DELETE FROM kv WHERE key='inbox-context-submissions-backfilled'",[])?;Ok(())})?;
        drop(store);let store=Store::open(&path)?;let item=store.inbox_item(&source.id)?.unwrap();assert!(item.context_submission.is_some());
        let action=InboxAction{targets:vec![],members:vec![],request_id:uuid::Uuid::new_v4().to_string(),revision:item.revision,context_revision:item.context_revision,action:"reopen".into(),target:None,recommendation_id:None,draft:None};
        store.save_inbox_action(&source.id,&action,"coordinator",None,None)?;
        drop(store);let store=Store::open(&path)?;assert!(store.inbox_item(&source.id)?.unwrap().context_submission.is_none());
        store.read(|c|{assert_eq!(c.query_row("SELECT count(*) FROM entries WHERE detail=?1",[&detail],|r|r.get::<_,usize>(0))?,1);Ok(())})?;
        drop(store);std::fs::remove_dir_all(root)?;Ok(())
    }
    #[test]
    fn clearing_pending_arrivals_preserves_submitted_source_obligations()->Result<()> {
        let store=Store::in_memory()?;
        for id in 0..3 {store.put_signal(&Signal{source:"fixture".into(),..signal(&id.to_string(),&id.to_string(),id as f64)})?;}
        let item=store.inbox_item("0")?.unwrap();
        store.accept_user_entry("destination",4.0,"Submitted context",&quote(&item,serde_json::json!([])),"request")?;
        let (page,through,waiting)=store.inbox_snapshot(1)?;assert_eq!(waiting,2);assert!(page[0].context_submission.is_none());
        assert_eq!(store.clear_inbox("clear",through,"coordinator")?,2);
        assert_eq!(store.inbox_item("0")?.unwrap().state,InboxState::Waiting);
        assert_eq!(store.inbox_snapshot(100)?.2,0);
        Ok(())
    }
}
