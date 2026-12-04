use super::*;
use serde::{Deserialize,Serialize};

/// Local response assessment is independent of routing, source history and task completion.
#[derive(Clone,Debug,Default,Serialize,Deserialize)]
#[serde(rename_all="camelCase")]
pub struct InboxReview {
    pub revision:i64,
    #[serde(default)]
    pub context_revision:i64,
    #[serde(default)]
    pub draft_revision:Option<i64>,
    #[serde(default)]
    pub draft_context_revision:Option<i64>,
    pub state:String,
    pub reason:String,
    #[serde(default)]
    pub evidence_message_ids:Vec<String>,
    #[serde(default)]
    pub resolution_entries:Vec<i64>,
    pub draft:Option<String>,
    pub resolved_by:Option<i64>,
    #[serde(default)]
    pub resolved_action_id:Option<String>,
}
impl InboxReview {
    pub fn human_resolved(&self)->bool {self.resolved_by.is_some()||self.resolved_action_id.is_some()}
}

impl Store {
    pub(super) fn refresh_response_policy(c:&Connection)->Result<()> {
        let tx=c.unchecked_transaction()?;
        let saved:Option<String>=tx.query_row("SELECT value FROM kv WHERE key='inbox-assessment-policy'",[],|r|r.get(0)).optional()?;
        if saved.as_deref()==Some(crate::recommendations::RESPONSE_GUIDANCE) {return Ok(());}
        // A corrected semantic policy must reach retained automatic assessments too.
        tx.execute("DELETE FROM kv WHERE key LIKE 'routing-advice:%'",[])?;
        tx.execute("UPDATE kv SET value=json_set(value,'$.state','unreviewed','$.reason','') WHERE key LIKE 'inbox-review:%' AND json_extract(value,'$.resolvedBy') IS NULL AND json_extract(value,'$.resolvedActionId') IS NULL",[])?;
        tx.execute("INSERT INTO kv(key,value) VALUES('inbox-assessment-policy',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[crate::recommendations::RESPONSE_GUIDANCE])?;
        tx.commit()?;Ok(())
    }
    pub(super) fn decorate_inbox_review(c:&Connection,item:&mut InboxItem)->Result<()> {
        item.context_revision=c.query_row("SELECT COALESCE((SELECT CAST(value AS INTEGER) FROM kv WHERE key=?1),0)",[format!("inbox-context-revision:{}:{}",item.signal.source,item.signal.conversation)],|r|r.get(0))?;
        let saved:Option<String>=c.query_row("SELECT value FROM kv WHERE key=?1",[format!("inbox-review:{}",item.signal.id)],|r|r.get(0)).optional()?;
        let mut review=saved.map(|s|serde_json::from_str::<InboxReview>(&s)).transpose()?.unwrap_or_default();
        if review.revision!=item.revision||!(review.human_resolved()||matches!(review.state.as_str(),"answered"|"no_response_needed")||(review.state=="response_needed"&&review.context_revision==item.context_revision)) {
            let advice:Option<String>=c.query_row("SELECT value FROM kv WHERE key=?1",[format!("routing-advice:{}",item.signal.id)],|r|r.get(0)).optional()?;
            let advice=advice.map(|s|serde_json::from_str::<crate::recommendations::RoutingAdvice>(&s)).transpose()?;
            review.state=if item.state==InboxState::Done {"routed".into()}else if let Some(advice)=&advice {advice.choice.attention.clone()}else if crate::inbox::imported(&item.signal.source) {"unreviewed".into()}else{"response_needed".into()};
            review.reason=advice.map(|a|a.choice.reason).unwrap_or_default();review.resolved_by=None;review.resolved_action_id=None;
        }
        if !review.human_resolved() {
            let triage=c.query_row("SELECT state,reason,resolution_entries FROM inbox_focus_attention WHERE id=?1",[&item.signal.id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?))).optional()?;
            if let Some((state,reason,entries))=triage {review.state=state;review.reason=reason;review.resolution_entries=entries.map(|s|serde_json::from_str(&s)).transpose()?.unwrap_or_default();}
        }
        review.revision=item.revision;item.review=Some(review);Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn arrivals_and_stale_predictions_cannot_claim_an_unanswered_obligation()->Result<()> {
        for (owner,sender) in [("reader-a","source-a"),("reader-b","source-b")] {
            let store=Store::in_memory()?;store.set("inbox-dm:workspace:direct","true")?;
            let incoming=Signal{id:"incoming".into(),source:crate::inbox::SLACK.into(),conversation:format!("workspace:{owner}:direct"),thread_key:"100".into(),external_id:"101".into(),author:sender.into(),text:"Source request with retained context".into(),at:101.0,label:"Source conversation".into(),attachments:vec![],root:true};
            store.import_inbox(&incoming,"")?;let (item,revision)=store.inbox_version(&incoming.id)?.unwrap();
            assert_eq!(item.review.unwrap().state,"unreviewed");assert_eq!(store.inbox_snapshot(100)?.2,0);
            let context=serde_json::json!({"contextRevision":item.context_revision});
            let choice=|attention:&str|crate::recommendations::RoutePrediction{evidence_message_ids:if attention=="answered"{vec!["102".into()]}else{vec![]},attention:attention.into(),action:"spawn".into(),agent_ids:vec![],reason:"Source-grounded assessment".into()};
            store.save_routing_advice(&incoming.id,revision,&context,choice("response_needed"),0)?;
            assert_eq!(store.inbox_snapshot(100)?.2,1);
            let reply=Signal{id:"reply".into(),external_id:"102".into(),author:owner.into(),text:"Relevant later owner source reply".into(),at:102.0,..incoming.clone()};
            store.import_inbox(&reply,"")?;
            assert_eq!(store.inbox_item(&incoming.id)?.unwrap().review.unwrap().state,"unreviewed","New context requires semantic reinspection, never guessed resolution");
            assert!(store.save_routing_advice(&incoming.id,revision,&context,choice("response_needed"),0)?.is_none(),"A late pre-reply prediction cannot restore a stale obligation");
            let updated=store.inbox_item(&incoming.id)?.unwrap();
            store.save_routing_advice(&incoming.id,revision,&serde_json::json!({"contextRevision":updated.context_revision}),choice("answered"),0)?;
            assert_eq!(store.inbox_snapshot(100)?.2,0);assert_eq!(store.inbox_item(&incoming.id)?.unwrap().state,InboxState::Waiting,"Response status never completes routing or tasks");
            let last=store.inbox_item(&incoming.id)?.unwrap().context_revision;store.import_inbox(&reply,"")?;
            assert_eq!(store.inbox_item(&incoming.id)?.unwrap().context_revision,last,"Identical refreshes do not invalidate source context or its response assessment");
        }Ok(())
    }
}

#[derive(Clone,Debug,Serialize,Deserialize)]
#[serde(rename_all="camelCase",deny_unknown_fields)]
pub struct InboxScope {pub id:String,pub revision:i64}
#[derive(Clone,Debug,Serialize,Deserialize)]
#[serde(rename_all="camelCase",deny_unknown_fields)]
pub struct InboxAction {
    #[serde(default)]
    pub members:Vec<InboxScope>,
    pub request_id:String,
    pub revision:i64,
    pub context_revision:i64,
    pub action:String,
    pub target:Option<String>,
    #[serde(default)]
    pub targets:Vec<String>,
    pub recommendation_id:Option<i64>,
    pub draft:Option<String>,
}
#[derive(Serialize,Deserialize)]
#[serde(rename_all="camelCase")]
pub struct InboxRoute {
    pub request_id:String,
    pub target:String,
    pub text:String,
    #[serde(default)]
    pub quiet_epoch:Option<String>,
}
impl Store {
    pub fn inbox_action_receipt(&self,id:&str,action:&InboxAction)->Result<bool> {
        let expected=serde_json::json!({"signal":id,"action":action}).to_string();
        match self.get(&format!("inbox-action:{}",action.request_id))? {
            Some(saved)=>{anyhow::ensure!(saved==expected,"requestId already belongs to another action");Ok(true)},None=>Ok(false)
        }
    }
    /// A click updates only its current source revision; it cannot mutate external state or tasks.
    pub fn save_inbox_action(&self,id:&str,action:&InboxAction,actor:&str,draft:Option<&str>,route_text:Option<&str>)->Result<()> {
        self.with(|c|{
            let tx=c.unchecked_transaction()?;
            let key=format!("inbox-action:{}",action.request_id);
            let payload=serde_json::json!({"signal":id,"action":action}).to_string();
            if let Some(saved)=tx.query_row("SELECT value FROM kv WHERE key=?1",[&key],|r|r.get::<_,String>(0)).optional()? {anyhow::ensure!(saved==payload,"requestId already belongs to another action");return Ok(());}
            let mut item=tx.query_row("SELECT * FROM signals WHERE id=?1",[id],read_item)?;
            Self::decorate_inbox_review(&tx,&mut item)?;
            anyhow::ensure!(item.revision==action.revision,"Source message changed; inspect its current revision");
            if action.action=="draft" {anyhow::ensure!(item.context_revision==action.context_revision,"Source conversation changed; refresh before acting");}
            let scope=if action.members.is_empty() {vec![InboxScope{id:id.into(),revision:action.revision}]}else{action.members.clone()};
            anyhow::ensure!(scope.len()<=5000&&scope.iter().any(|m|m.id==id),"Invalid group snapshot");
            let mut seen=HashSet::new();let mut members=Vec::new();
            for scope in scope {
                anyhow::ensure!(seen.insert(scope.id.clone()),"Duplicate group member");
                let mut member=tx.query_row("SELECT * FROM signals WHERE id=?1",[&scope.id],read_item)?;
                anyhow::ensure!(member.revision==scope.revision,"A source message changed; inspect the current group");
                anyhow::ensure!(member.signal.source==item.signal.source&&member.signal.conversation==item.signal.conversation&&member.signal.thread_key==item.signal.thread_key,"Group members must belong to one verified source thread");
                Self::decorate_inbox_review(&tx,&mut member)?;members.push(member);
            }
            let mut review=item.review.clone().unwrap_or_default();
            if matches!(action.action.as_str(),"route"|"route_manual") {
                anyhow::ensure!(item.state==InboxState::Waiting&&!Self::intake_excluded_from(&tx,&item.signal)?,"Source is no longer available for routing");
                let target=action.target.as_deref().context("Choose an existing suggested conversation")?;
                anyhow::ensure!(tx.query_row("SELECT EXISTS(SELECT 1 FROM agents WHERE id=?1 AND archived=0)",[target],|r|r.get::<_,bool>(0))?,"Suggested conversation is unavailable");
                if action.action!="route_manual" {if let Some(bound)=Self::inbox_destination_from(&tx,&item.signal)? {
                    anyhow::ensure!(!bound.blocked&&bound.agent_id==target,"Confirmed destination changed or is unavailable");
                } else {
                    let raw:String=tx.query_row("SELECT value FROM kv WHERE key=?1",[format!("routing-advice:{id}")],|r|r.get(0)).context("Prediction changed; refresh before routing")?;
                    let advice:crate::recommendations::RoutingAdvice=serde_json::from_str(&raw)?;
                    anyhow::ensure!(item.context_revision==action.context_revision&&Some(advice.recommendation_id)==action.recommendation_id&&advice.choice.action=="existing"&&advice.choice.agent_ids.first().is_some_and(|a|a==target),"Prediction changed; inspect the current target");
                }}
                tx.execute("INSERT INTO bindings(source,conversation,thread_key,agent_id) VALUES(?1,?2,?3,?4) ON CONFLICT(source,conversation,thread_key) DO UPDATE SET agent_id=excluded.agent_id",params![item.signal.source,item.signal.conversation,item.signal.thread_key,target])?;
                let fresh=members.iter().filter(|m|m.state==InboxState::Waiting).collect::<Vec<_>>();
                let targets=if action.targets.is_empty() {vec![target.to_owned()]}else{action.targets.clone()};
                anyhow::ensure!(targets.first().is_some_and(|t|t==target)&&targets.iter().collect::<HashSet<_>>().len()==targets.len(),"Invalid target selection");
                if action.action=="route" {anyhow::ensure!(targets.len()==1,"A prediction selects one exact destination");}
                for target in &targets {
                    anyhow::ensure!(tx.query_row("SELECT EXISTS(SELECT 1 FROM agents WHERE id=?1 AND archived=0)",[target],|r|r.get::<_,bool>(0))?,"Selected conversation is unavailable");
                    let quiet_epoch=tx.query_row("SELECT value FROM kv WHERE key=?1",[format!("quiet-stop:{target}")],|r|r.get::<_,String>(0)).optional()?;
                    let queued=InboxRoute{request_id:format!("{}:{target}",action.request_id),target:target.into(),quiet_epoch,text:format!("{}\n\nAccepted incoming messages:\n{}",route_text.context("Internal source context is required")?,fresh.iter().map(|m|format!("[{}] {}: {}",m.review.as_ref().map(|r|r.state.as_str()).unwrap_or("unreviewed"),m.signal.id,m.signal.text)).collect::<Vec<_>>().join("\n\n"))};
                    tx.execute("INSERT INTO kv(key,value) VALUES(?1,?2)",params![format!("inbox-route:{}",queued.request_id),serde_json::to_string(&queued)?])?;
                }
                for member in fresh {tx.execute("UPDATE signals SET state='done',outcome='routed internally',agent_ids=?2 WHERE id=?1",params![member.signal.id,serde_json::to_string(&targets)?])?;}
            }
            let detail=serde_json::json!({"signal":id,"action":action});
            let audit=serde_json::json!({"actor":actor,"at":crate::model::now(),"signal":id,"action":action});
            tx.execute("INSERT INTO kv(key,value) VALUES(?1,?2)",params![format!("inbox-action-audit:{}",action.request_id),audit.to_string()])?;
            if !matches!(action.action.as_str(),"resolve"|"reopen") {
                record_audit(&tx,actor,match action.action.as_str(){"draft"=>"Generate local Inbox draft","save_draft"=>"Edit local Inbox draft",_=>"Route Inbox item internally"},&detail.to_string(),&action.request_id)?;
            }
            match action.action.as_str() {
                "resolve"|"reopen"=>{
                    for mut member in members {
                        Self::decorate_inbox_review(&tx,&mut member)?;
                        let mut changed=member.review.unwrap_or_default();changed.state=if action.action=="resolve" {"resolved"}else{"unreviewed"}.into();
                        changed.reason=if action.action=="resolve" {"Marked resolved by you"}else{""}.into();changed.resolved_by=None;changed.resolved_action_id=(action.action=="resolve").then(||action.request_id.clone());
                        tx.execute("INSERT INTO kv(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",params![format!("inbox-review:{}",member.signal.id),serde_json::to_string(&changed)?])?;
                        if action.action=="reopen" {
                            tx.execute("DELETE FROM kv WHERE key=?1",[format!("routing-advice:{}",member.signal.id)])?;
                            tx.execute("DELETE FROM inbox_context_submissions WHERE signal_id=?1 AND revision=?2",params![member.signal.id,member.revision])?;
                        }
                        if member.signal.id==id {review=changed;}
                    }
                },
                "draft"|"save_draft"=>{let text=draft.context("Local draft is required")?;anyhow::ensure!(text.len()<=16000,"Draft is too long");review.draft=Some(text.into());review.draft_revision=Some(action.revision);review.draft_context_revision=Some(action.context_revision);},
                "route"|"route_manual"=>{},_=>anyhow::bail!("Invalid Inbox action")
            }
            tx.execute("INSERT INTO kv(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",params![format!("inbox-review:{id}"),serde_json::to_string(&review)?])?;
            tx.execute("INSERT INTO kv(key,value) VALUES(?1,?2)",params![key,payload])?;
            tx.commit()?;Ok(())
        })
    }
    pub fn inbox_review(&self,id:&str)->Result<InboxReview> {
        self.read(|c|{let mut item=c.query_row("SELECT * FROM signals WHERE id=?1",[id],read_item)?;Self::decorate_inbox_review(c,&mut item)?;Ok(item.review.unwrap_or_default())})
    }
    pub fn finish_inbox_route(&self,id:&str)->Result<()> {self.with(|c|{c.execute("DELETE FROM kv WHERE key=?1",[format!("inbox-route:{id}")])?;Ok(())})}
}

#[cfg(test)]
mod action_tests {
    use super::*;
    #[test]
    fn local_actions_are_revision_bound_durable_and_do_not_resolve_tasks()->Result<()> {
        for owner in ["reader-a","reader-b"] {
            let root=std::env::temp_dir().join(crate::model::new_id("inbox-action"));std::fs::create_dir_all(&root)?;let path=root.join("state.sqlite3");
            let store=Store::open(&path)?;store.set("inbox-dm:workspace:direct","true")?;
            let mut signal=Signal{id:"incoming".into(),source:crate::inbox::SLACK.into(),conversation:format!("workspace:{owner}:direct"),thread_key:"conversation".into(),external_id:"100".into(),author:"source-author".into(),text:"Current source request".into(),at:100.0,label:"Source".into(),attachments:vec![],root:true};
            store.import_inbox(&signal,"https://example.test/source")?;
            store.with(|c|{c.execute("INSERT INTO tasks(id,text,status,created_at,updated_at) VALUES('retained','Retained work','waiting_for_human',1,1)",[])?;Ok(())})?;
            let item=store.inbox_item(&signal.id)?.unwrap();
            let action=|kind:&str|InboxAction{targets:vec![],members:vec![],request_id:uuid::Uuid::new_v4().to_string(),revision:item.revision,context_revision:item.context_revision,action:kind.into(),target:None,recommendation_id:None,draft:None};
            let saved=action("save_draft");store.save_inbox_action(&signal.id,&saved,"",Some("Retained local draft"),None)?;
            let resolved=action("resolve");store.save_inbox_action(&signal.id,&resolved,owner,None,None)?;store.save_inbox_action(&signal.id,&resolved,owner,None,None)?;
            let audit:serde_json::Value=serde_json::from_str(&store.get(&format!("inbox-action-audit:{}",resolved.request_id))?.unwrap())?;
            assert_eq!(audit["actor"],owner);assert_eq!(audit["signal"],signal.id);assert_eq!(audit["action"]["revision"],item.revision);assert!(audit["at"].as_f64().unwrap()>0.0);
            assert_eq!(store.inbox_review(&signal.id)?.resolved_action_id.as_deref(),Some(resolved.request_id.as_str()));
            assert_eq!(store.inbox_review(&signal.id)?.state,"resolved");assert_eq!(store.inbox_review(&signal.id)?.draft.as_deref(),Some("Retained local draft"));
            assert_eq!(store.inbox_item(&signal.id)?.unwrap().state,InboxState::Waiting,"Resolve never closes routing/source/task state");
            assert!(store.inbox_action_receipt(&signal.id,&resolved)?);
            let mut collision=resolved.clone();collision.action="draft".into();assert!(store.inbox_action_receipt(&signal.id,&collision).is_err());
            let mut later=signal.clone();later.external_id="101".into();later.author=owner.into();later.text="Later source context".into();later.at=101.0;store.import_inbox(&later,"")?;
            assert_eq!(store.inbox_review(&signal.id)?.state,"resolved","An unrelated new message cannot undo an explicit per-message resolution");
            assert!(store.save_inbox_action(&signal.id,&action("draft"),"",Some("Stale generated text"),None).is_err());
            assert_eq!(store.inbox_review(&signal.id)?.draft.as_deref(),Some("Retained local draft"));
            drop(store);let store=Store::open(&path)?;assert_eq!(store.inbox_review(&signal.id)?.state,"resolved");
            let current=store.inbox_item(&signal.id)?.unwrap();let mut reopen=action("reopen");reopen.context_revision=current.context_revision;store.save_inbox_action(&signal.id,&reopen,"",None,None)?;
            assert_eq!(store.inbox_review(&signal.id)?.state,"unreviewed");
            signal.text="Revised incoming source request".into();store.import_inbox(&signal,"")?;
            assert!(store.save_inbox_action(&signal.id,&action("resolve"),"",None,None).is_err(),"A stale click cannot resolve a revised message");
            store.read(|c|{assert_eq!(c.query_row("SELECT count(*) FROM agents",[],|r|r.get::<_,usize>(0))?,0,"Local actions never create a conversation");assert_eq!(c.query_row("SELECT status FROM tasks WHERE id='retained'",[],|r|r.get::<_,String>(0))?,"waiting_for_human");assert_eq!(c.query_row("SELECT count(*) FROM entries WHERE item_id=?1",[&resolved.request_id],|r|r.get::<_,usize>(0))?,0,"A local disposition never inserts a chat entry");assert_eq!(c.query_row("SELECT count(*) FROM kv WHERE key=?1",[format!("inbox-action-audit:{}",resolved.request_id)],|r|r.get::<_,usize>(0))?,1,"A retried click retains one native audit receipt");Ok(())})?;
            drop(store);std::fs::remove_dir_all(root)?;
        }Ok(())
    }
}

impl Store {
    pub fn inbox_authenticated_users(&self,signal:&Signal)->Result<Vec<String>> {self.read(|c|Self::inbox_users_from(c,signal))}
    pub(super) fn inbox_users_from(c:&Connection,signal:&Signal)->Result<Vec<String>> {
        if signal.source==crate::inbox::SLACK {return Ok(signal.conversation.split(':').nth(1).map(|s|vec![s.to_owned()]).unwrap_or_default());}
        let saved:Option<String>=c.query_row("SELECT value FROM kv WHERE key=?1",[format!("source-account:outlook:{}",signal.conversation)],|r|r.get(0)).optional()?;
        Ok(saved.map(|s|serde_json::from_str(&s)).transpose()?.unwrap_or_default())
    }
    pub(super) fn validate_response_evidence(c:&Connection,signal:&Signal,state:&str,evidence:&[String])->Result<()> {
        anyhow::ensure!(evidence.len()<=20,"Too many response evidence records");
        if state=="response_needed" {return Ok(());}
        anyhow::ensure!(!evidence.is_empty(),"A terminal response assessment requires retained source evidence");
        anyhow::ensure!(state!="no_response_needed"||evidence.contains(&signal.external_id),"No-response assessment must cite the exact incoming source message");
        let parts=signal.conversation.split(':').collect::<Vec<_>>();
        let direct=if signal.source==crate::inbox::SLACK&&parts.len()==3 {c.query_row("SELECT EXISTS(SELECT 1 FROM kv WHERE key=?1)",[format!("inbox-dm:{}:{}",parts[0],parts[2])],|r|r.get::<_,bool>(0))?}else{false};
        let owners=Self::inbox_users_from(c,signal)?;let mut answered=false;
        let activity=c.query_row("SELECT activity FROM slack_inbox_messages WHERE conversation=?1 AND ts=?2",params![signal.conversation,signal.external_id],|r|r.get::<_,f64>(0)).optional()?.unwrap_or(signal.at);
        for id in evidence {
            let record=c.query_row("SELECT author,at,thread_key FROM inbox_messages WHERE source=?1 AND conversation=?2 AND external_id=?3",params![signal.source,signal.conversation,id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,f64>(1)?,r.get::<_,String>(2)?))).optional()?.context("Response evidence is outside the retained source conversation")?;
            anyhow::ensure!(record.2==signal.thread_key||direct,"Response evidence belongs to a different source thread");
            answered|=record.1>activity&&owners.iter().any(|owner|owner.eq_ignore_ascii_case(&record.0));
        }
        anyhow::ensure!(state!="answered"||answered,"An answer requires a later authenticated-user source reply");
        Ok(())
    }
}

#[cfg(test)]
mod evidence_tests {
    use super::*;
    #[test]
    fn changed_assessment_policy_rechecks_automatic_results_without_new_arrivals()->Result<()> {
        let store=Store::in_memory()?;store.set("inbox-dm:workspace:direct","true")?;
        let signal=Signal{id:"incoming".into(),source:crate::inbox::SLACK.into(),conversation:"workspace:reader:direct".into(),thread_key:"100".into(),external_id:"100".into(),author:"sender".into(),text:"Current source content".into(),at:100.0,label:"Source conversation".into(),attachments:vec![],root:true};
        store.import_inbox(&signal,"")?;let item=store.inbox_item(&signal.id)?.unwrap();
        let choice=crate::recommendations::RoutePrediction{attention:"no_response_needed".into(),evidence_message_ids:vec!["100".into()],action:"discard".into(),agent_ids:vec![],reason:"Retained automatic assessment".into()};
        store.save_routing_advice(&signal.id,item.revision,&serde_json::json!({"contextRevision":item.context_revision}),choice,0)?;
        let mut saved=store.inbox_review(&signal.id)?;saved.draft=Some("Retained draft".into());store.set(&format!("inbox-review:{}",signal.id),&serde_json::to_string(&saved)?)?;
        let boundary=store.inbox_snapshot(100)?.1;
        store.with(Store::refresh_response_policy)?;
        assert_eq!(store.inbox_review(&signal.id)?.state,"no_response_needed","An unchanged policy retains the completed automatic assessment");
        store.set("inbox-assessment-policy","Earlier semantic guidance")?;store.with(Store::refresh_response_policy)?;
        assert_eq!(store.inbox_review(&signal.id)?.state,"unreviewed");
        assert!(store.get(&format!("routing-advice:{}",signal.id))?.is_none(),"A stale cached recommendation cannot block reinspection");
        assert_eq!(store.inbox_review(&signal.id)?.draft.as_deref(),Some("Retained draft"));
        assert_eq!(store.inbox_snapshot(100)?.1,boundary,"Policy maintenance never imports old history as a new arrival");
        assert_eq!(store.inbox_item(&signal.id)?.unwrap().signal.at,signal.at);
        let item=store.inbox_item(&signal.id)?.unwrap();
        let action=InboxAction{members:vec![],request_id:"explicit-resolution".into(),revision:item.revision,context_revision:item.context_revision,action:"resolve".into(),target:None,targets:vec![],recommendation_id:None,draft:None};
        store.save_inbox_action(&signal.id,&action,"reader",None,None)?;
        store.set("inbox-assessment-policy","Another semantic revision")?;store.with(Store::refresh_response_policy)?;
        assert_eq!(store.inbox_review(&signal.id)?.state,"resolved","Policy changes preserve explicit human dispositions");
        assert_eq!(store.inbox_review(&signal.id)?.draft.as_deref(),Some("Retained draft"));
        Ok(())
    }
    #[test]
    fn unresolved_exact_source_reviews_override_automated_dispositions()->Result<()> {
        for state in ["response_needed","investigating","drafted"] {
            let store=Store::in_memory()?;store.set("inbox-dm:workspace:direct","true")?;
            let conversation="workspace:reader:direct";
            let mut raw=serde_json::json!({"ts":"100","user":"sender","text":"Revised source requirement"});
            store.observe_slack_dm(conversation,&raw,101.0)?;
            let mut signal=Signal{id:"incoming".into(),source:crate::inbox::SLACK.into(),conversation:conversation.into(),thread_key:"100".into(),external_id:"100".into(),author:"sender".into(),text:"Revised source requirement".into(),at:100.0,label:"Source conversation".into(),attachments:vec![],root:true};
            store.import_inbox(&signal,"")?;
            let item=store.inbox_item(&signal.id)?.unwrap();
            store.save_inbox_assessment(&signal.id,item.revision,item.context_revision,"no_response_needed","Automated source assessment",&["100".into()])?;
            assert_eq!(store.inbox_review(&signal.id)?.state,"no_response_needed","Collection alone never creates a response obligation");
            let mut review=store.inbox_review(&signal.id)?;review.draft=Some("Retained local draft".into());
            store.set(&format!("inbox-review:{}",signal.id),&serde_json::to_string(&review)?)?;
            let mut triage=store.focus_inbox(Some("slack"),Some("direct:100"))?.items.remove(0);
            let destination:Agent=serde_json::from_value(serde_json::json!({"id":"existing-worker","name":"Source review","backend":"codex","model":"fixture","cwd":"/work","status":"working","lastActivity":101.0,"updatedAt":101.0}))?;
            store.create_agent(&destination)?;
            triage.state=state.into();triage.summary="Source requirement remains outstanding".into();triage.conversation_id=Some("existing-worker".into());
            store.update_focus_inbox(&super::super::FocusInboxUpdate{items:vec![triage],..Default::default()},102.0)?;
            let projected=store.inbox_item(&signal.id)?.unwrap();
            assert_eq!(projected.review.as_ref().unwrap().state,"response_needed");
            assert_eq!(projected.review.as_ref().unwrap().draft.as_deref(),Some("Retained local draft"));
            assert_eq!(projected.state,InboxState::Waiting,"Internal routing metadata does not complete source work");
            assert_eq!(store.inbox_snapshot(100)?.2,1);
            let resolve=InboxAction{members:vec![],request_id:"explicit-resolution".into(),revision:projected.revision,context_revision:projected.context_revision,action:"resolve".into(),target:None,targets:vec![],recommendation_id:None,draft:None};
            store.save_inbox_action(&signal.id,&resolve,"reader",None,None)?;
            assert_eq!(store.inbox_review(&signal.id)?.state,"resolved","An explicit human disposition takes precedence");
            raw["text"]=serde_json::json!("Further source revision");raw["edited"]=serde_json::json!({"ts":"103"});
            store.observe_slack_dm(conversation,&raw,104.0)?;signal.text="Further source revision".into();store.import_inbox(&signal,"")?;
            assert_eq!(store.inbox_review(&signal.id)?.state,"unreviewed","A prior source revision cannot classify a later edit");
        }Ok(())
    }
    #[test]
    fn reviewed_source_evidence_projects_without_closing_work()->Result<()> {
        for (owner,sender) in [("reader-a","source-a"),("reader-b","source-b")] {
            let store=Store::in_memory()?;let conversation=format!("workspace:{owner}:direct");store.set("inbox-dm:workspace:direct","true")?;
            let raw=serde_json::json!({"ts":"100","thread_ts":"100","user":sender,"text":"Source observation"});store.observe_slack_dm(&conversation,&raw,110.0)?;
            let signal=Signal{id:"incoming".into(),source:crate::inbox::SLACK.into(),conversation:conversation.clone(),thread_key:"100".into(),external_id:"100".into(),author:sender.into(),text:"Source observation".into(),at:100.0,label:"Source conversation".into(),attachments:vec![],root:true};store.import_inbox(&signal,"")?;
            let item=store.inbox_item(&signal.id)?.unwrap();
            assert!(store.save_inbox_assessment(&signal.id,item.revision,item.context_revision,"answered","Reply is required",&["100".into()]).is_err(),"An incoming participant is not a later owner answer");
            assert!(store.save_inbox_assessment(&signal.id,item.revision,item.context_revision,"no_response_needed","Context only",&["missing".into()]).is_err(),"Missing source evidence cannot suppress an obligation");
            store.save_inbox_assessment(&signal.id,item.revision,item.context_revision,"no_response_needed","Source statement asks nothing further",&["100".into()])?;
            assert_eq!(store.inbox_review(&signal.id)?.evidence_message_ids,vec!["100"]);
            store.cache_inbox_context(&Signal{text:"Edited source observation".into(),..signal.clone()})?;assert_eq!(store.inbox_review(&signal.id)?.state,"unreviewed","Changed cited evidence requires fresh semantic inspection");store.cache_inbox_context(&signal)?;
            let entry=store.add_entry("coordinator",111.0,EntryKind::Said,"Source context reviewed against the current request","","")?.id;
            let mut triage=store.focus_inbox(Some("slack"),Some("direct:100"))?.items.remove(0);triage.state="resolved".into();triage.summary="Current source review establishes resolution".into();triage.resolution_entries=vec![entry];
            store.update_focus_inbox(&super::super::FocusInboxUpdate{items:vec![triage],..Default::default()},112.0)?;
            let projected=store.inbox_item(&signal.id)?.unwrap();assert_eq!(projected.review.unwrap().state,"resolved");assert_eq!(projected.state,InboxState::Waiting,"Source routing and tasks remain independent");assert_eq!(store.inbox_snapshot(100)?.2,0);
            let mut edited=raw.clone();edited["text"]=serde_json::json!("Changed source request");edited["edited"]=serde_json::json!({"ts":"113"});store.observe_slack_dm(&conversation,&edited,114.0)?;
            store.import_inbox(&Signal{text:"Changed source request".into(),..signal.clone()},"")?;
            assert_eq!(store.inbox_review(&signal.id)?.state,"unreviewed","A stale disposition cannot suppress an edited request");
        }Ok(())
    }
}

impl Store {
    pub(super) fn refresh_response_context(c:&Connection)->Result<()> {
        let tx=c.unchecked_transaction()?;
        if tx.query_row("SELECT EXISTS(SELECT 1 FROM kv WHERE key='structured-response-context')",[],|r|r.get::<_,bool>(0))? {return Ok(());}
        // Reassess incomplete automatic conclusions made without source reply relationships.
        let ids=tx.prepare("SELECT s.id FROM signals s JOIN inbox_attention a ON a.id=s.id LEFT JOIN kv r ON r.key='inbox-review:'||s.id WHERE s.source='slack-inbox' AND s.state='waiting' AND a.state IN ('unreviewed','response_needed') AND json_extract(r.value,'$.resolvedBy') IS NULL AND json_extract(r.value,'$.resolvedActionId') IS NULL")?.query_map([],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        for id in ids {
            tx.execute("DELETE FROM kv WHERE key=?1",[format!("routing-advice:{id}")])?;
            tx.execute("UPDATE kv SET value=json_set(value,'$.state','unreviewed','$.contextRevision',-1,'$.reason','','$.evidenceMessageIds',json('[]')) WHERE key=?1",[format!("inbox-review:{id}")])?;
        }
        tx.execute("INSERT INTO kv(key,value) VALUES('structured-response-context','1')",[])?;
        tx.commit()?;Ok(())
    }
}

#[cfg(test)]
mod context_tests {
    use super::*;
    #[test]
    fn reply_context_retains_source_relationships_and_budget()->Result<()> {
        for root in ["request-a","request-b"] {
            let store=Store::in_memory()?;
            let signal=Signal{id:root.into(),source:crate::inbox::SLACK.into(),conversation:"workspace:owner:direct".into(),thread_key:root.into(),external_id:root.into(),author:"source".into(),text:"Requested information".into(),at:100.0,label:"Source conversation".into(),attachments:vec![],root:true};
            store.import_inbox(&signal,"")?;
            for (id,thread,author,text,at) in [("neighbor","other-root","source","Separate question",101.0),("reply",root,"owner","Requested details",103.0),("other-reply","other-root","owner","Unrelated answer",104.0)] {
                let mut message=signal.clone();message.external_id=id.into();message.thread_key=thread.into();message.author=author.into();message.text=text.into();message.at=at;store.import_inbox(&message,"")?;
            }
            let context=store.routing_context(&signal,12000)?;
            assert_eq!(context["threadMessages"].as_array().unwrap().iter().find(|m|m["messageId"]=="reply").unwrap()["threadKey"],root);
            assert_eq!(context["conversationMessages"].as_array().unwrap().iter().find(|m|m["messageId"]=="other-reply").unwrap()["threadKey"],"other-root");
            for key in ["threadMessages","conversationMessages"] {assert!(context[key].as_array().unwrap().windows(2).all(|p|p[0]["at"].as_f64()<p[1]["at"].as_f64()));}
            assert_eq!(context["threadMessages"].as_array().unwrap().iter().find(|m|m["messageId"]=="reply").unwrap()["isAuthenticatedUser"],true);
            for budget in [256,1000,12000] {assert!(store.routing_text(&signal,budget)?.chars().count()<=budget);}
        }Ok(())
    }
    #[test]
    fn representation_refresh_preserves_drafts_terminal_and_manual_dispositions()->Result<()> {
        let store=Store::in_memory()?;store.slack_arrival_cutoff(Some(1.0))?;store.set("inbox-dm:workspace:direct","1")?;
        let cases=[("pending","response_needed",false),("answered","answered",false),("context","no_response_needed",false),("manual","resolved",true)];
        for (id,_,_) in cases {
            let signal=Signal{id:id.into(),source:crate::inbox::SLACK.into(),conversation:"workspace:owner:direct".into(),thread_key:id.into(),external_id:id.into(),author:"source".into(),text:"Retained source".into(),at:100.0,label:"Source conversation".into(),attachments:vec![],root:true};store.import_inbox(&signal,"")?;
        }
        for (id,state,manual) in cases {
            let stored=store.inbox_item(id)?.unwrap();
            store.set(&format!("inbox-review:{id}"),&serde_json::json!({"revision":stored.revision,"contextRevision":stored.context_revision,"state":state,"reason":"Retained assessment","evidenceMessageIds":[id],"draft":"Retained draft","resolvedBy":manual.then_some(1)}).to_string())?;
            store.set(&format!("routing-advice:{id}"),&serde_json::json!({"recommendationId":1,"attention":state,"action":"spawn","agentIds":[],"reason":"Retained advice","evidenceMessageIds":[id]}).to_string())?;
        }
        store.with(|c|{c.execute("DELETE FROM kv WHERE key='structured-response-context'",[])?;Store::refresh_response_context(c)})?;
        for item in store.inbox(100)? {
            let review=store.inbox_review(&item.signal.id)?;
            assert_eq!(review.draft.as_deref(),Some("Retained draft"));assert_eq!(item.state,InboxState::Waiting);
            if item.signal.thread_key=="pending" {assert_eq!(review.state,"unreviewed");assert!(store.get(&format!("routing-advice:{}",item.signal.id))?.is_none());}
            else {assert_ne!(review.state,"unreviewed");assert!(store.get(&format!("routing-advice:{}",item.signal.id))?.is_some());}
        }
        assert_eq!(store.inbox(100)?.len(),4);
        store.with(|c|{c.execute("UPDATE kv SET value=json_set(value,'$.state','response_needed') WHERE key='inbox-review:pending'",[])?;Store::refresh_response_context(c)})?;
        assert!(store.get("inbox-review:pending")?.unwrap().contains("response_needed"),"The representation upgrade runs once, never resetting fresh assessments");Ok(())
    }
}
