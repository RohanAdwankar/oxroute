use super::*;
use crate::presentation::{Mutation, Saved, State, KEY};

impl Store {
    pub fn presentation(&self) -> Result<State> {
        let raw=self.get(KEY)?;let initialized=raw.is_some();
        let saved=raw.map(|value|serde_json::from_str::<Saved>(&value)).transpose()?.unwrap_or_default();
        State::new(saved,initialized)
    }

    pub fn change_presentation(&self, mutation: Mutation) -> Result<State> {
        self.with(|conn|{
            let tx=conn.unchecked_transaction()?;
            let raw:Option<String>=tx.query_row("SELECT value FROM kv WHERE key=?1",[KEY],|row|row.get(0)).optional()?;
            let initialized=raw.is_some();
            let mut saved=raw.map(|value|serde_json::from_str::<Saved>(&value)).transpose()?.unwrap_or_default();
            match mutation {
                Mutation::Initialize { mut values } => {
                    values.retain(|key,_|!saved.values.contains_key(key));
                    if values.is_empty()&&initialized {tx.commit()?;return State::new(saved,true);}
                    saved.patch(values)?;
                },
                Mutation::Set { values } => {anyhow::ensure!(!values.is_empty(),"Choose at least one detail setting");saved.patch(values)?;}
                Mutation::Profile { name } => {
                    let values=if name=="personal" {saved.personal_default.clone().context("No personal default is saved")?} else {crate::presentation::profiles().remove(name.as_str()).context("Choose minimum, default, maximum or personal")?};
                    saved.values=serde_json::to_value(values)?.as_object().expect("settings object").clone();
                },
                Mutation::SaveDefault => saved.personal_default=Some(saved.current()?),
            }
            saved.revision=saved.revision.checked_add(1).context("Settings revision exhausted")?;
            tx.execute("INSERT INTO kv(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",params![KEY,serde_json::to_string(&saved)?])?;
            tx.commit()?;State::new(saved,true)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::presentation::{ToolOutput, Values};
    fn fields(value:serde_json::Value)->serde_json::Map<String,serde_json::Value>{value.as_object().unwrap().clone()}

    #[test]
    fn profiles_overrides_and_personal_defaults_have_one_authority()->Result<()> {
        let store=Store::in_memory()?;assert!(!store.presentation()?.initialized);assert!(store.get(KEY)?.is_none(),"Reading never initializes preferences");
        let migrated=store.change_presentation(Mutation::Initialize{values:fields(serde_json::json!({"toolOutput":"latest"}))})?;
        assert_eq!(migrated.values.tool_output,ToolOutput::Latest);assert_eq!(migrated.profile,"custom");
        store.change_presentation(Mutation::Profile{name:"default".into()})?;
        let custom=store.change_presentation(Mutation::Set{values:fields(serde_json::json!({"timestamps":false,"currentCallPreview":true}))})?;
        assert!(!custom.values.timestamps&&custom.values.current_call_preview);assert_eq!(custom.profile,"custom");
        store.change_presentation(Mutation::SaveDefault)?;
        let maximum=store.change_presentation(Mutation::Profile{name:"maximum".into()})?;assert_eq!(maximum.profile,"maximum");
        let restored=store.change_presentation(Mutation::Profile{name:"personal".into()})?;assert_eq!(restored.values,custom.values);assert!(restored.matches_personal_default);
        let later=store.change_presentation(Mutation::Initialize{values:fields(serde_json::json!({"timestamps":true}))})?;assert_eq!(later.values,custom.values,"A late browser migration cannot overwrite current server choices");assert_eq!(later.revision,restored.revision);
        assert!(restored.revision>maximum.revision&&maximum.revision>custom.revision);
        let before=store.get(KEY)?;
        for patch in [serde_json::json!({"timestamps":true,"sourcePolicy":"changed"}),serde_json::json!({"navigation":"invalid"}),serde_json::json!({"timestamps":"false"})] {assert!(store.change_presentation(Mutation::Set{values:fields(patch)}).is_err());assert_eq!(store.get(KEY)?,before,"Invalid bundles are atomic");}
        let default=store.change_presentation(Mutation::Profile{name:"default".into()})?;assert_eq!(default.values,Values::default());assert_eq!(default.personal_default,Some(custom.values));
        Ok(())
    }

    #[test]
    fn detail_values_and_saved_default_survive_reopen()->Result<()> {
        let root=std::env::temp_dir().join(crate::model::new_id("detail-settings"));std::fs::create_dir_all(&root)?;let path=root.join("state.sqlite3");
        let store=Store::open(&path)?;let expected=store.change_presentation(Mutation::Profile{name:"minimum".into()})?.values;store.change_presentation(Mutation::SaveDefault)?;drop(store);
        let reopened=Store::open(&path)?.presentation()?;assert_eq!(reopened.values,expected);assert_eq!(reopened.personal_default,Some(expected));assert_eq!(reopened.profile,"minimum");
        std::fs::remove_dir_all(root)?;Ok(())
    }

    #[test]
    fn migrating_known_values_preserves_unrelated_explicit_overrides()->Result<()> {
        let store=Store::in_memory()?;
        store.change_presentation(Mutation::Set{values:fields(serde_json::json!({"timestamps":false}))})?;
        let merged=store.change_presentation(Mutation::Initialize{values:fields(serde_json::json!({"timestamps":true,"toolOutput":"latest"}))})?;
        assert!(!merged.values.timestamps);assert_eq!(merged.values.tool_output,ToolOutput::Latest);
        let repeated=store.change_presentation(Mutation::Initialize{values:fields(serde_json::json!({"toolOutput":"collapsed"}))})?;
        assert_eq!(repeated.values,merged.values);assert_eq!(repeated.revision,merged.revision);
        Ok(())
    }
}
