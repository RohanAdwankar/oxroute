use anyhow::{bail, Context, Result};
use oxroute_core::presentation::Mutation;
use serde_json::{Map, Value};
use crate::client::Client;

pub const USAGE: &str = "  oxroute [--server URL] settings list\n  oxroute [--server URL] settings set KEY VALUE\n  oxroute [--server URL] settings profile NAME\n  oxroute [--server URL] settings save-default\n\nProfiles: minimum, default, maximum, personal.\nList returns the authoritative keys, choices, current values and saved default.";

pub async fn run(client: &Client, args: &[String]) -> Result<()> {
    let args=args.iter().map(String::as_str).collect::<Vec<_>>();
    if args.is_empty()||matches!(args[0],"help"|"-h"|"--help") {println!("{USAGE}");return Ok(());}
    let result=match args.as_slice() {
        ["list"]=>client.settings().await?,
        ["set",key,value]=>{
            let view=client.settings().await?;
            let field=view["fields"].as_array().context("Missing settings schema")?.iter().find(|field|field["key"].as_str()==Some(key)).with_context(||format!("Unknown detail setting: {key}"))?;
            let value=match field["kind"].as_str() {
                Some("boolean")=>Value::Bool(value.parse().context("Use true or false")?),
                Some("choice")=>{
                    anyhow::ensure!(field["choices"].as_array().is_some_and(|choices|choices.iter().any(|choice|choice["value"].as_str()==Some(value))),"Choose a value listed by settings list");
                    Value::String((*value).into())
                },
                _=>bail!("Unsupported settings schema"),
            };
            client.change_settings(Mutation::Set{values:Map::from_iter([((*key).into(),value)])}).await?
        },
        ["profile",name]=>client.change_settings(Mutation::Profile{name:(*name).into()}).await?,
        ["save-default"]=>client.change_settings(Mutation::SaveDefault).await?,
        _=>bail!("{USAGE}"),
    };
    println!("{}",serde_json::to_string_pretty(&result)?);
    Ok(())
}
