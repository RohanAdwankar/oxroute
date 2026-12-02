//! Shared information-detail values, bundles and client metadata.
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

pub(crate) const KEY: &str = "presentation-settings";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Navigation { All, Focus }
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolCalls { Rows, Messages }
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolOutput { Collapsed, Latest }

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Values {
    pub navigation: Navigation,
    pub timestamps: bool,
    pub tool_calls: ToolCalls,
    pub current_call_preview: bool,
    pub tool_output: ToolOutput,
    pub active_agents: bool,
}
impl Default for Values {
    fn default() -> Self {
        Self { navigation: Navigation::All, timestamps: true, tool_calls: ToolCalls::Rows, current_call_preview: false, tool_output: ToolOutput::Collapsed, active_agents: false }
    }
}
impl Values {
    pub(crate) fn patch(&mut self, changes: Map<String, Value>) -> Result<()> {
        let mut value = serde_json::to_value(&*self)?;
        let fields = value.as_object_mut().expect("settings object");
        for (key, value) in changes {
            anyhow::ensure!(fields.contains_key(&key), "Unknown detail setting: {key}");
            fields.insert(key, value);
        }
        *self = serde_json::from_value(value).context("Invalid detail setting value")?;
        Ok(())
    }
}

pub fn profiles() -> BTreeMap<&'static str, Values> {
    let normal = Values::default();
    [
        ("minimum", Values { navigation: Navigation::Focus, timestamps: false, tool_calls: ToolCalls::Messages, ..normal.clone() }),
        ("default", normal.clone()),
        ("maximum", Values { current_call_preview: true, tool_output: ToolOutput::Latest, active_agents: true, ..normal }),
    ].into()
}

#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Saved {
    pub revision: u64,
    pub values: Map<String, Value>,
    pub personal_default: Option<Values>,
}
impl Saved {
    pub(crate) fn current(&self) -> Result<Values> {
        let mut values=Values::default();values.patch(self.values.clone())?;Ok(values)
    }
    pub(crate) fn patch(&mut self, changes: Map<String, Value>) -> Result<()> {
        self.current()?.patch(changes.clone())?;self.values.extend(changes);Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub revision: u64,
    pub values: Values,
    pub personal_default: Option<Values>,
    pub initialized: bool,
    pub profile: String,
    pub matches_personal_default: bool,
}
impl Default for State {
    fn default() -> Self { Self::new(Saved::default(), false).expect("Default detail settings") }
}
impl State {
    pub(crate) fn new(saved: Saved, initialized: bool) -> Result<Self> {
        let values=saved.current()?;
        let profile = profiles().into_iter().find(|(_, candidate)| candidate == &values).map(|(name, _)| name).unwrap_or("custom").into();
        let matches_personal_default = saved.personal_default.as_ref().is_some_and(|candidate| candidate == &values);
        Ok(Self { revision: saved.revision, values, personal_default: saved.personal_default, initialized, profile, matches_personal_default })
    }
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Mutation {
    Set { values: Map<String, Value> },
    Profile { name: String },
    SaveDefault,
    Initialize { values: Map<String, Value> },
}

#[derive(Serialize)]
pub struct View {
    pub state: State,
    pub fields: Value,
    pub profiles: BTreeMap<&'static str, Values>,
}
impl View {
    pub fn new(state: State) -> Self {
        Self { state, profiles: profiles(), fields: json!([
            {"key":"navigation","label":"Visible navigation","kind":"choice","choices":[{"value":"all","label":"All navigation"},{"value":"focus","label":"Focus only"}]},
            {"key":"timestamps","label":"Message times","kind":"boolean"},
            {"key":"toolCalls","label":"Tool placement","kind":"choice","choices":[{"value":"rows","label":"Separate rows"},{"value":"messages","label":"With messages"}]},
            {"key":"currentCallPreview","label":"Current activity","kind":"boolean"},
            {"key":"toolOutput","label":"Latest output","kind":"choice","choices":[{"value":"collapsed","label":"Collapsed output"},{"value":"latest","label":"Latest output"}]},
            {"key":"activeAgents","label":"Working agents","kind":"boolean"}
        ]) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn metadata_and_bundles_match_the_typed_values() -> Result<()> {
        let view=View::new(State::default());let fields=view.fields.as_array().unwrap();
        let keys:std::collections::BTreeSet<_>=fields.iter().map(|field|field["key"].as_str().unwrap()).collect();
        for values in view.profiles.values() {
            let json=serde_json::to_value(values)?;
            assert_eq!(json.as_object().unwrap().keys().map(String::as_str).collect::<std::collections::BTreeSet<_>>(),keys);
            for field in fields {let value=&json[field["key"].as_str().unwrap()];if field["kind"]=="boolean" {assert!(value.is_boolean());}else{assert!(field["choices"].as_array().unwrap().iter().any(|choice|&choice["value"]==value));}}
        }
        assert_eq!(profiles()["minimum"].navigation,Navigation::Focus);assert!(!profiles()["minimum"].timestamps);
        assert!(profiles()["maximum"].active_agents&&profiles()["maximum"].current_call_preview);
        Ok(())
    }
}
