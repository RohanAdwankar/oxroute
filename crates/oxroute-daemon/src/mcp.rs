//! Remote MCP endpoint (streamable HTTP, JSON responses) so Claude custom connectors can talk to Focus.
//! It runs on its own listener serving only `/mcp`, so a public tunnel never exposes the rest of the API.
use axum::{extract::State, http::{header, HeaderMap, StatusCode}, response::{IntoResponse, Response}, routing::post, Json, Router};
use serde_json::{json, Value};
use std::sync::Arc;

struct Mcp {token: String, api: String, focus: String, http: reqwest::Client}

pub async fn serve(listen: String, token: String, api: String, focus: String) -> anyhow::Result<()> {
    let state = Arc::new(Mcp {token, api, focus, http: reqwest::Client::new()});
    let app = Router::new().route("/mcp", post(handle)).with_state(state);
    tracing::info!("mcp listening on http://{listen}/mcp");
    axum::serve(tokio::net::TcpListener::bind(&listen).await?, app).await?;
    Ok(())
}

async fn handle(State(mcp): State<Arc<Mcp>>, headers: HeaderMap, Json(request): Json<Value>) -> Response {
    let bearer = headers.get(header::AUTHORIZATION).and_then(|value| value.to_str().ok()).and_then(|value| value.strip_prefix("Bearer "));
    if bearer != Some(mcp.token.as_str()) {return StatusCode::UNAUTHORIZED.into_response();}
    let Some(id) = request.get("id").cloned() else {return StatusCode::ACCEPTED.into_response();};
    let params = &request["params"];
    let result = match request["method"].as_str().unwrap_or_default() {
        "initialize" => Ok(json!({"protocolVersion": params["protocolVersion"].as_str().unwrap_or("2025-06-18"), "capabilities": {"tools": {}}, "serverInfo": {"name": "oxroute-focus", "version": "0.1.0"}})),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({"tools": tools()})),
        "tools/call" => Ok(match call(&mcp, params["name"].as_str().unwrap_or_default(), &params["arguments"]).await {
            Ok(text) => json!({"content": [{"type": "text", "text": text}]}),
            Err(error) => json!({"isError": true, "content": [{"type": "text", "text": error.to_string()}]}),
        }),
        method => Err(json!({"code": -32601, "message": format!("unknown method {method}")})),
    };
    Json(match result {
        Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
        Err(error) => json!({"jsonrpc": "2.0", "id": id, "error": error}),
    }).into_response()
}

fn tools() -> Value {
    json!([
        {"name": "send_to_focus", "description": "Send a message to the user's Oxroute Focus coordinator, as the user. Returns immediately; read the answer with read_focus.",
         "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]}},
        {"name": "read_focus", "description": "Read the latest messages in the Focus conversation, oldest first.",
         "inputSchema": {"type": "object", "properties": {"limit": {"type": "integer", "description": "number of messages, default 10"}}}},
        {"name": "decision_queue", "description": "List the decisions currently waiting on the user: the action needed, why, and the owning conversation.",
         "inputSchema": {"type": "object", "properties": {}}},
    ])
}

async fn call(mcp: &Mcp, name: &str, arguments: &Value) -> anyhow::Result<String> {
    match name {
        "send_to_focus" => {
            let text = arguments["text"].as_str().filter(|text| !text.trim().is_empty()).ok_or_else(|| anyhow::anyhow!("text is required"))?;
            mcp.http.post(format!("{}/api/say", mcp.api)).json(&json!({"agent": mcp.focus, "text": text, "queued": true, "requestId": uuid_like()})).send().await?.error_for_status()?;
            Ok("sent".into())
        }
        "read_focus" => {
            let limit = arguments["limit"].as_u64().unwrap_or(10) as usize;
            let conversation: Value = mcp.http.get(format!("{}/api/agents/{}", mcp.api, mcp.focus)).send().await?.error_for_status()?.json().await?;
            let messages: Vec<_> = conversation["timeline"].as_array().into_iter().flatten().filter(|entry| matches!(entry["kind"].as_str(), Some("you" | "said"))).collect();
            Ok(messages[messages.len().saturating_sub(limit)..].iter().map(|entry| format!("{}: {}", if entry["kind"] == "you" {"user"} else {"focus"}, entry["text"].as_str().unwrap_or_default())).collect::<Vec<_>>().join("\n\n"))
        }
        "decision_queue" => {
            let state: Value = mcp.http.get(format!("{}/api/focus/task-priorities", mcp.api)).send().await?.error_for_status()?.json().await?;
            let mut decisions: Vec<_> = state["priorities"].as_object().into_iter().chain(state["reviews"].as_object()).flatten()
                .filter(|(_, item)| item["needsReview"] == true || item["recommendation"]["nextActor"] == "human")
                .filter(|(_, item)| item["recommendation"].is_object())
                .map(|(id, item)| (item["position"].as_f64().unwrap_or(f64::MAX), format!("{}\nwhy: {}\nid: {id}", item["recommendation"]["nextAction"].as_str().unwrap_or_default(), item["recommendation"]["humanReason"].as_str().unwrap_or_default()))).collect();
            decisions.sort_by(|a, b| a.0.total_cmp(&b.0));
            Ok(if decisions.is_empty() {"no decisions waiting".into()} else {decisions.into_iter().map(|(_, text)| text).collect::<Vec<_>>().join("\n\n")})
        }
        _ => anyhow::bail!("unknown tool {name}"),
    }
}

fn uuid_like() -> String {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_nanos());
    format!("mcp-{nanos:x}")
}
