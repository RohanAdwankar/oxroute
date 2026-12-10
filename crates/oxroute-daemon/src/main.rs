//! The oxroute daemon.
//!
//! It runs the hub and puts an HTTP + SSE API in front of it. The web UI and
//! the TUI are both clients of this API and nothing else, which is what keeps
//! them honestly equivalent: a surface cannot grow a private capability
//! without adding an endpoint everything else can also call.
//!
//! ```text
//! oxrouted             run the daemon
//! oxrouted migrate     import the Slack bot's state, then exit
//! oxrouted doctor      say what is configured and what is missing
//! ```

use std::collections::HashMap;
mod git;
mod documents;
mod presentation;
mod merge_watch;
mod mcp;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Multipart, Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::sse::{Event as SseEvent, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::stream::Stream;
use serde::Deserialize;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::broadcast;

use oxroute_core::config::Mode;
use oxroute_core::hub::Routing;
use oxroute_core::source::slack::SlackSource;
use oxroute_core::{Config, Hub, Store};

mod diagram;
mod terminal;
mod browser;
mod browser_isolation;
mod terminal_shell;
mod agent_tools;

const UPLOAD_BODY_LIMIT: usize = 256 * 1024 * 1024;
const INBOX_LIMIT: usize = 200;
const TIMELINE_LIMIT: usize = 500;
const SEARCH_LIMIT: usize = 200;

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("OXROUTE_LOG")
                .unwrap_or_else(|_| "info".into()),
        )
        .init();

    match std::env::args().nth(1).as_deref() {
        Some("migrate") => migrate(),
        Some("doctor") => doctor(),
        Some("--help" | "-h" | "help") => {
            println!("{}", HELP);
            Ok(())
        }
        Some(other) => {
            eprintln!("unknown command {other}\n\n{HELP}");
            std::process::exit(2);
        }
        None => serve().await,
    }
}

const HELP: &str = "\
oxrouted -- the oxroute daemon

  oxrouted             run the daemon
  oxrouted migrate     import the Slack bot's state, then exit
  oxrouted doctor      say what is configured and what is missing

Configuration is environment variables; see deploy/oxroute.env.example.";

fn migrate() -> Result<()> {
    let config = Config::from_env()?;
    let store = Store::open(&config.database)?;
    let legacy = oxroute_core::migrate::legacy_database()
        .context("found no codex-slack database to import (set CODEX_SLACK_DATABASE)")?;
    let force = std::env::args().any(|a| a == "--force");
    let report = oxroute_core::migrate::import(&store, &legacy, &config.workspace, force)?;
    println!("imported from {}: {report}", legacy.display());
    Ok(())
}

fn doctor() -> Result<()> {
    let config = Config::from_env()?;
    // A bare name is resolved the way the OS will resolve it, so `doctor`
    // does not report a perfectly good PATH install as missing.
    let resolve = |name: &str| -> Option<std::path::PathBuf> {
        let direct = std::path::Path::new(name);
        if direct.is_absolute() {
            return direct.exists().then(|| direct.to_path_buf());
        }
        std::env::var_os("PATH").and_then(|path| {
            std::env::split_paths(&path)
                .map(|dir| dir.join(name))
                .find(|candidate| candidate.is_file())
        })
    };
    let report = |name: &str| match resolve(name) {
        Some(found) => format!("{name} ({})", found.display()),
        None => format!("{name} (MISSING)"),
    };
    println!(
        "config          {}",
        match &config.source {
            Some(path) => path.display().to_string(),
            None => format!(
                "none at {} (using defaults and the environment)",
                oxroute_core::Config::default_path().display()
            ),
        }
    );
    println!("workspace       {}", config.workspace_path().display());
    println!("database        {}", config.database.display());
    println!("codex           {}", report(&config.codex_binary));
    println!("codex server    {}", config.codex_url);
    println!("claude          {}", report(&config.claude_binary));
    println!("owner           {}", config.owner);
    println!("listen          {}", config.listen);
    println!(
        "slack           {}",
        match (&config.slack_app_token, &config.slack_bot_token) {
            (Some(_), Some(_)) => "app + bot token set",
            (None, None) => "not configured (daemon runs without it)",
            _ => "INCOMPLETE: needs both an app token and a bot token",
        }
    );
    println!("default model   {}  [{}]", config.default_model, config.default_backend);
    println!(
        "models          {}",
        config
            .models
            .iter()
            .map(|(alias, c)| format!("{alias}={} [{}]", c.id, c.backend))
            .collect::<Vec<_>>()
            .join(", ")
    );
    println!(
        "diagram         {} (in each agent's directory: {})",
        config.diagram_path,
        config.diagram_for("").display()
    );
    match oxroute_core::migrate::legacy_database() {
        Some(path) => println!("codex-slack     {} (run `oxrouted migrate`)", path.display()),
        None => println!("codex-slack     nothing to import"),
    }
    Ok(())
}

/// Whatever a supervisor uses to say stop. `dev.sh` sends a plain `kill`,
/// which is SIGTERM, so listening only for ctrl-c meant every reload killed
/// the daemon where it stood.
async fn stop_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut term = match signal(SignalKind::terminate()) {
            Ok(term) => term,
            Err(_) => {
                let _ = tokio::signal::ctrl_c().await;
                return;
            }
        };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
}

async fn serve() -> Result<()> {
    let config = Config::from_env()?;
    let store = Store::open(&config.database)
        .with_context(|| format!("opening {}", config.database.display()))?;

    // A migration nobody remembered to run is worse than one that runs
    // itself: the Slack threads simply stop resuming their sessions.
    if let Some(legacy) = oxroute_core::migrate::legacy_database() {
        match oxroute_core::migrate::import(&store, &legacy, &config.workspace, false) {
            Ok(report) if !report.skipped => {
                tracing::info!(from = %legacy.display(), "imported codex-slack state: {report}");
            }
            Ok(_) => {}
            Err(error) => tracing::warn!(%error, "could not import codex-slack state"),
        }
    }

    let listen = config.listen.clone();
    let slack = match (config.slack_app_token.clone(), config.slack_bot_token.clone()) {
        (Some(app), Some(bot)) => Some(Arc::new(SlackSource::new(app, bot, &config.owner))),
        _ => {
            tracing::warn!("slack is not configured; running with no sources");
            None
        }
    };

    let mut hub = Hub::new(config, store);
    if let Some(slack) = &slack {hub.with_source(slack.clone());}
    hub.start().await?;
    if let Some(slack)=slack {
        let source_hub=hub.clone();tokio::spawn(async move {
            match slack.account_metadata().await {
                Ok(account)=>{if let Err(error)=source_hub.store.set("source-account:slack",&account.to_string()) {tracing::warn!(%error,"Source namespace was not saved");}if let Err(error)=source_hub.store.repair_slack_invocation_titles(&account) {tracing::warn!(%error,"Source-proven title repair deferred");}source_hub.emit(oxroute_core::model::Event::Sync);},
                Err(error)=>tracing::warn!(%error,"Source namespace verification deferred; existing source transport is unchanged")
            }
        });
    }
    merge_watch::start(hub.clone());
    // The public connector endpoint exists only when a token is configured.
    if let Ok(token) = std::env::var("OXROUTE_MCP_TOKEN") {
        let mcp_listen = std::env::var("OXROUTE_MCP_LISTEN").unwrap_or_else(|_| "127.0.0.1:8788".into());
        let focus = hub.ensure_focus_agent().await?.id;
        let api = format!("http://{listen}");
        tokio::spawn(async move {if let Err(error) = mcp::serve(mcp_listen, token, api, focus).await {tracing::error!(%error, "mcp endpoint stopped");}});
    }

    let (agent_routes, _) = agent_api();
    let (browser_routes, browsers) = browser::routes(hub.clone())?;
    let app = Router::new()
        .merge(agent_routes)
        .route("/api/health", get(health))
        .route("/api/agents/{id}/file-reviews", post(documents::create))
        .route("/api/agents/{id}/file-reviews/{review}", get(documents::show))
        .route("/api/agents/{id}/file-reviews/{review}/pages/{page}", get(documents::page))
        .route("/api/agents/{id}/file-reviews/{review}/original", get(documents::original))
        .route("/api/agents/{id}/file-reviews/{review}/decision", post(documents::decide))
        .route("/api/agents/{id}/merge-watches", get(merge_watch::list).post(merge_watch::register))
        .route("/api/client-failures", get(client_failures).post(client_failure))
        .route("/api/events", get(events))
        .route("/api/search", get(search))
        .route("/api/agents/{id}/context/{entry}", get(search_context))
        .route("/api/entries", get(cited_entries))
        .route("/api/agents/{id}/messages", get(recent_messages))
        .route("/api/agents/{id}/outputs", get(tool_outputs))
        .route("/api/search/native", get(search_native))
        .route("/api/continue", post(continue_session))
        .route("/api/native-preview", get(native_preview))
        .route("/api/signal", post(ingest))
        .route("/api/route", post(route))
        .route("/api/inbox/clear", post(clear_inbox))
        .route("/api/settings", get(presentation::show).post(presentation::change))
        .route("/api/routing-recommendations/{id}", post(routing_recommendation))
        .route("/api/focus", get(focus_queue))
        .route("/api/development-profile", get(development_profile))
        .route("/api/development-profile/traces", post(record_development_trace))
        .route("/api/focus/agent", post(open_focus))
        .route("/api/focus/batches", post(focus_batch))
        .route("/api/focus/messages", post(focus_message))
        .route("/api/focus/task-priorities", get(task_priorities).put(prioritize_tasks))
        .route("/api/agent-tools/{id}", post(agent_tools::call))
        .route("/api/focus/inbox", get(focus_inbox).put(update_focus_inbox))
        .route("/api/gmail-access", get(gmail_access))
        .route("/api/gmail-access/{id}/decision", post(decide_gmail_access))
        .route("/api/gmail-access/revoke", post(revoke_gmail_access))
        .route("/api/intake/policies",get(intake_policies).put(set_intake_policy))
        .route("/api/intake/{id}",get(intake_item))
        .route("/api/intake/{id}/action",post(inbox_action))
        .route("/api/intake/{id}/thread",get(inbox_thread_history))
        .route("/api/inbox/refresh", post(refresh_inbox))
        .route("/api/say", post(say))
        .route("/api/agents/{id}/reviews/{review}/image", get(review_image))
        .route("/api/agents/{id}/reviews/{review}/context", get(review_context))
        .route("/api/agents/{id}/reviews/{review}/edit", get(review_edit_text).post(edit_review))
        .route("/api/agents/{id}/reviews/{review}/approve", post(approve_review))
        .route("/api/agents/{id}/reviews/{review}/feedback", post(review_feedback))
        .route("/api/say-attachments", post(say_attachments))
        .route("/api/interrupt", post(interrupt))
        .route("/api/fork", post(fork))
        .route("/api/fork-in-chat", post(fork_in_chat))
        .route("/api/merge", post(merge))
        .route("/api/rename", post(rename))
        .route("/api/archive", post(archive))
        .route("/api/pin", post(pin))
        .route("/api/react", post(react))
        .route("/api/tasks/{id}/hand-off", post(hand_off_task))
        .route("/api/tasks/{id}/move", post(move_task))
        .route("/api/tasks/{id}/correction", post(correct_task))
        .route("/api/tasks/{id}/approve-all", post(approve_task_tree))
        .route("/api/task-attachments", post(create_task_with_attachments))
        .route("/api/task-diagram.svg", get(task_diagram))
        .route("/api/mode", post(mode))
        .route("/api/next-action-mode", post(next_action_mode))
        .route("/api/next-action-suggestions", post(next_action_suggestions))
        .route("/api/automatic-titles", post(automatic_titles))
        .route("/api/automatic-tags", post(automatic_tags))
        .route("/api/recommendation-learning", get(recommendation_learning).post(set_recommendation_learning))
        .route("/api/recommendations/{id}/shown", post(recommendation_shown))
        .route("/api/agents/{id}/model", post(change_model))
        .route("/api/agents/{id}/autorun", post(conversation_autorun))
        .route("/api/boards/{id}/move", post(move_card))
        .route("/api/agents/{id}/diagram", get(diagram_view))
        .route("/api/agents/{id}/diagram/preview", post(diagram_preview))
        .route("/api/agents/{id}/diagram/send", post(diagram_send))
        .route("/api/agents/{id}/diagram/create", post(diagram_create))
        .route("/api/diagram/render", post(diagram_render))
        .route("/api/attachments/{name}", get(attachment))
        .route("/api/artifacts", get(artifact))
        // The web UI is served by Next on its own port in development and
        // proxied in production, so anything on this host may call in.
        .layer(DefaultBodyLimit::max(UPLOAD_BODY_LIMIT))
        .layer(tower_http::cors::CorsLayer::permissive())
        .with_state(hub.clone())
        .merge(terminal::routes(hub.clone())?)
        .merge(browser_routes);

    let listener = tokio::net::TcpListener::bind(&listen)
        .await
        .with_context(|| format!("binding {listen}"))?;
    tracing::info!("oxroute listening on http://{listen}");
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            stop_signal().await;
            // A turn cannot be picked up again once this process is gone:
            // the harness dies with it, the work it did stands, and the
            // answer it was about to give is never recorded. So a restart
            // waits for what is running -- which is what makes rebuilding
            // during a turn survivable.
            let running = hub.turns_in_flight().await;
            if running > 0 {
                tracing::info!("waiting for {running} turn(s) to finish before stopping");
            }
            let abandoned = hub.wait_for_turns(Duration::from_secs(180)).await;
            if abandoned > 0 {
                tracing::warn!("stopping with {abandoned} turn(s) still running");
            }
            browsers.shutdown().await;
            tracing::info!("shutting down");
            // Open event streams would otherwise hold the door: the turns
            // are done and every write is already committed.
            std::process::exit(0);
        })
        .await?;
    Ok(())
}


/// Agent command discovery and HTTP registration share these annotations.
fn agent_api() -> (Router<Arc<Hub>>, serde_json::Value) {
    use utoipa_axum::{router::OpenApiRouter, routes};
    let (router, schema) = OpenApiRouter::new()
        .routes(routes!(state)).routes(routes!(agent)).routes(routes!(create_agent))
        .routes(routes!(tasks, create_task)).routes(routes!(update_task, delete_task))
        .routes(routes!(task_notes)).routes(routes!(add_task_note))
        .routes(routes!(tags, change_tags)).routes(routes!(workstream, set_workstream)).routes(routes!(boards, create_board))
        .routes(routes!(request_gmail_access)).routes(routes!(arrange, update_board, delete_board)).routes(routes!(create_review)).routes(routes!(get_review))
        .split_for_parts();
    let schema = serde_json::to_value(schema).expect("OpenAPI is serializable");
    let served = schema.clone();
    let router = router.route("/api/agent-openapi.json", get(move || { let schema = served.clone(); async move { Json(schema) } }));
    (router, schema)
}

type Hubs = State<Arc<Hub>>;

/// Anything that goes wrong becomes a message a surface can show, rather than
/// a bare status a person has to guess at.
struct Failed(anyhow::Error);

impl IntoResponse for Failed {
    fn into_response(self) -> axum::response::Response {
        tracing::warn!(error = ?self.0, "request failed");
        // The whole chain, not the outermost sentence: "reading
        // docs/architecture.mmd" is not a reason, and it is what the person
        // staring at the screen would otherwise be given.
        (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": format!("{:#}", self.0) })),
        )
            .into_response()
    }
}

impl<E: Into<anyhow::Error>> From<E> for Failed {
    fn from(error: E) -> Self {
        Failed(error.into())
    }
}

async fn health() -> Json<serde_json::Value> {
    Json(json!({ "ok": true, "version": env!("CARGO_PKG_VERSION") }))
}

// Browser failures can happen before a request reaches the daemon. Keep their
// correlation metadata independently of chat content and model execution.
#[derive(serde::Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClientFailure {
    id: String, at: f64, path: String, method: String, status: u16,
    agent: String, request_id: String, message: String, version: String, online: bool, browser: String,
}

async fn client_failure(State(hub): Hubs, Json(body): Json<ClientFailure>) -> Result<StatusCode, Failed> {
    let value = serde_json::to_string(&body)?;
    if value.len() > 16_384 || body.id.is_empty() || body.id.len() > 128 {
        return Err(anyhow::anyhow!("invalid client failure").into());
    }
    hub.store.set(&format!("client-failure:{}", body.id), &value)?;
    tracing::warn!(agent = body.agent, request_id = body.request_id, path = body.path, status = body.status, at = body.at, error = body.message, "browser request failed");
    Ok(StatusCode::NO_CONTENT)
}

async fn client_failures(State(hub): Hubs) -> Result<Json<Vec<serde_json::Value>>, Failed> {
    Ok(Json(hub.store.client_failures()?))
}

#[utoipa::path(get, path = "/api/state", operation_id = "state.show", responses((status = 200, body = serde_json::Value)))]
async fn state(State(hub): Hubs, headers: HeaderMap) -> Result<Json<oxroute_core::Snapshot>, Failed> {
    let notes = headers.get("x-oxroute-task-notes").is_none_or(|value| value != "deferred");
    let mut snapshot = hub.snapshot_with_notes(INBOX_LIMIT, notes)?;
    if gmail_hidden(&hub, &headers) { snapshot.inbox.retain(|item| item.signal.source != oxroute_core::inbox::GMAIL); }
    Ok(Json(snapshot))
}

#[derive(Deserialize)]
struct TimelineQuery {
    before: Option<i64>,
}

#[derive(Deserialize)]
struct ProfileQuery { since: Option<f64> }

#[derive(Deserialize)]
#[serde(rename_all="camelCase",deny_unknown_fields)]
struct DevelopmentTraceBody { agent_id:String, trace:oxroute_core::store::DevelopmentTrace, expected_revision:Option<i64> }

async fn record_development_trace(State(hub):Hubs,Json(body):Json<DevelopmentTraceBody>)->Result<Json<serde_json::Value>,Failed>{
    let now=std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs_f64();
    Ok(Json(hub.store.record_development_trace(&body.agent_id,&body.trace,body.expected_revision,now)?))
}

async fn development_profile(State(hub): Hubs, Query(query): Query<ProfileQuery>) -> Result<Json<serde_json::Value>, Failed> {
    let now=std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs_f64();
    let since=query.since.filter(|v|v.is_finite()).unwrap_or(now-86400.).max(now-30.*86400.).min(now);
    let data=tokio::task::spawn_blocking(move||hub.store.development_profile(since,now)).await.map_err(|error|Failed(error.into()))??;
    Ok(Json(data))
}

#[utoipa::path(get, path = "/api/agents/{id}", operation_id = "agents.show", params(("id" = String, Path), ("before" = Option<i64>, Query)), responses((status = 200, body = serde_json::Value)))]
async fn agent(
    State(hub): Hubs,
    Path(id): Path<String>,
    Query(query): Query<TimelineQuery>,
    headers: HeaderMap,
) -> Result<Response, Failed> {
    let agent = hub
        .store
        .agent(&id)?
        .context("no such agent")
        .map_err(Failed)?;
    let compact = headers.get("x-oxroute-compact").is_some_and(|value| value == "1");
    let mut timeline = hub.store.timeline_page(&id, TIMELINE_LIMIT + 1, query.before, compact)?;
    let has_earlier = timeline.len() > TIMELINE_LIMIT;
    if has_earlier { timeline.remove(0); }
    let timeline = timeline.into_iter().map(|(entry, deferred)| {
        let mut value = json!(entry);
        if entry.kind==oxroute_core::model::EntryKind::Said {
            let sources=hub.store.focus_publication_sources(entry.id)?;
            if !sources.is_empty(){value["sourceResults"]=json!(sources);}
        }
        if deferred { value["outputDeferred"] = json!(true); }
        Ok(value)
    }).collect::<anyhow::Result<Vec<_>>>()?;
    Ok(([(header::VARY, "x-oxroute-compact")], Json(json!({
        "agent": agent,
        "timeline": timeline,
        "hasEarlier": has_earlier,
        "autorun": hub.conversation_autorun(&id)?,
        "forkMerge": hub.store.fork_merge(&id)?,
        "archived": hub.store.agent_archived(&id)?,
        "nextActions": if hub.next_action_suggestions() { hub.next_actions(&id)? } else { None },
        "delivery": agent.delivery(),
    }))).into_response())
}

#[derive(Deserialize)]
struct ToolOutputsQuery { first: i64, last: i64 }

#[derive(Deserialize)]
struct AutorunBody { enabled: Option<bool> }

async fn conversation_autorun(State(hub): Hubs, Path(id): Path<String>, Json(body): Json<AutorunBody>) -> Result<Json<serde_json::Value>, Failed> {
    hub.set_conversation_autorun(&id, body.enabled)?;
    Ok(Json(json!({"autorun":hub.conversation_autorun(&id)?})))
}

async fn tool_outputs(State(hub): Hubs, Path(id): Path<String>, Query(query): Query<ToolOutputsQuery>) -> Result<Json<HashMap<i64, String>>, Failed> {
    if query.first <= 0 || query.last < query.first { return Err(anyhow::anyhow!("invalid entry range").into()); }
    Ok(Json(hub.store.tool_outputs(&id, query.first, query.last)?))
}

#[derive(Deserialize, utoipa::ToSchema)]
struct CreateAgentBody {
    id: Option<String>,
    /// First message; the new agent starts working on it.
    message: Option<String>,
}

#[utoipa::path(post, path = "/api/agents", operation_id = "agents.create", request_body = CreateAgentBody, responses((status = 200, body = serde_json::Value)))]
async fn create_agent(State(hub): Hubs, Json(body): Json<CreateAgentBody>) -> Result<Json<oxroute_core::Agent>, Failed> {
    let agent = hub.create_agent(body.id.as_deref())?;
    if let Some(message) = body.message.filter(|message| !message.trim().is_empty()) {
        hub.say_to_annotated(&agent.id, &message, vec![], false, "", "").await?;
    }
    Ok(Json(agent))
}

#[derive(Deserialize)]
struct SearchQuery {
    #[serde(default)]
    q: String,
}

async fn search(
    State(hub): Hubs,
    Query(query): Query<SearchQuery>,
) -> Result<Json<Vec<oxroute_core::SearchGroup>>, Failed> {
    struct CancelOnDrop(oxroute_core::store::SearchCancellation);
    impl Drop for CancelOnDrop {
        fn drop(&mut self) { self.0.cancel(); }
    }
    let cancellation = oxroute_core::store::SearchCancellation::default();
    let _guard = CancelOnDrop(cancellation.clone());
    let results = tokio::task::spawn_blocking(move || {
        hub.store.search_cancellable(&query.q, SEARCH_LIMIT, &cancellation)
    }).await.map_err(anyhow::Error::from)??;
    Ok(Json(results))
}

async fn recent_messages(State(hub): Hubs, Path(id): Path<String>) -> Result<Json<Vec<oxroute_core::model::Entry>>, Failed> {
    hub.store.agent(&id)?.context("No such agent")?;
    Ok(Json(hub.store.recent_messages(&id, 4)?))
}

#[derive(Deserialize)]
struct CitedEntriesQuery { ids: String }

async fn cited_entries(State(hub): Hubs, Query(query): Query<CitedEntriesQuery>) -> Result<Json<Vec<serde_json::Value>>, Failed> {
    let ids = query.ids.split(',').map(str::parse).collect::<std::result::Result<Vec<i64>, _>>().map_err(anyhow::Error::from)?;
    let entries=hub.store.cited_entries(&ids)?;
    let publications=hub.store.cited_publication_kinds(&ids)?;
    Ok(Json(entries.into_iter().map(|entry| {
        let kind=publications.get(&entry.id);let mut value=serde_json::to_value(entry).expect("Entry serializes");
        if let Some(kind)=kind {value["publicationKind"]=serde_json::json!(kind);}
        value
    }).collect()))
}

async fn search_context(State(hub): Hubs, Path((id, entry)): Path<(String, i64)>) -> Result<Json<Vec<oxroute_core::model::Entry>>, Failed> {
    Ok(Json(hub.store.timeline_context(&id, entry)?))
}

/// The harnesses' own sessions, asked for separately so the list you are
/// reading appears while they are still being looked for.
async fn search_native(
    State(hub): Hubs,
    Query(query): Query<SearchQuery>,
) -> Result<Json<Vec<oxroute_core::NativeSession>>, Failed> {
    Ok(Json(hub.search_native(&query.q, SEARCH_LIMIT).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContinueBody {
    backend: oxroute_core::Backend,
    session_id: String,
}

async fn continue_session(
    State(hub): Hubs,
    Json(body): Json<ContinueBody>,
) -> Result<Json<oxroute_core::Agent>, Failed> {
    Ok(Json(hub.continue_session(body.backend, &body.session_id).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativePreviewQuery {
    backend: oxroute_core::Backend,
    session_id: String,
}

async fn native_preview(
    State(hub): Hubs,
    Query(query): Query<NativePreviewQuery>,
) -> Result<Json<Vec<oxroute_core::ConversationLine>>, Failed> {
    Ok(Json(hub.native_preview(query.backend, &query.session_id, 16).await?))
}

/// Everything the hub emits, as it happens.
///
/// A client that falls behind is told to resync rather than being fed a
/// backlog it cannot use: the snapshot is cheap and always correct.
async fn events(State(hub): Hubs) -> Sse<impl Stream<Item = Result<SseEvent, std::convert::Infallible>>> {
    let stream = async_stream::stream! {
        let mut events = hub.subscribe();
        let mut heartbeat = tokio::time::interval(Duration::from_secs(5));
        yield Ok(SseEvent::default().json_data(json!({ "type": "sync" })).unwrap());
        loop {
            tokio::select! {
                _ = heartbeat.tick() => yield Ok(SseEvent::default().event("heartbeat").data("{}")),
                event = events.recv() => match event {
                    Ok(event) => {
                        if let Ok(frame) = SseEvent::default().json_data(&event) {
                            yield Ok(frame);
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        yield Ok(SseEvent::default().json_data(json!({ "type": "sync" })).unwrap());
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    };
    Sse::new(stream)
}

/// A signal pushed in over HTTP.
///
/// This is the seam a webhook source would sit behind, and until one exists
/// it is how you drive oxroute without Slack -- for a local run, for a smoke
/// test on the VM, or for anything that can manage a POST.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SignalBody {
    text: String,
    #[serde(default)]
    source: Option<String>,
    #[serde(default)]
    conversation: Option<String>,
    /// Replies that share a thread key reach the same agent, exactly as a
    /// Slack thread does.
    #[serde(default)]
    thread_key: Option<String>,
    #[serde(default)]
    label: Option<String>,
}

async fn ingest(
    State(hub): Hubs,
    Json(body): Json<SignalBody>,
) -> Result<Json<serde_json::Value>, Failed> {
    if body.text.trim().is_empty() {
        return Err(Failed(anyhow::anyhow!("a signal needs some text")));
    }
    let external_id = oxroute_core::model::new_id("msg");
    let thread_key = body.thread_key.unwrap_or_else(|| external_id.clone());
    let signal = oxroute_core::Signal {
        id: oxroute_core::model::new_id("sig"),
        source: body.source.unwrap_or_else(|| "webhook".into()),
        conversation: body.conversation.unwrap_or_else(|| "default".into()),
        root: thread_key == external_id,
        thread_key,
        external_id,
        author: hub.config.owner.clone(),
        label: body.label.unwrap_or_default(),
        text: body.text,
        attachments: vec![],
        at: oxroute_core::model::now(),
    };
    let id = signal.id.clone();
    hub.accept(signal).await?;
    Ok(Json(json!({ "signal": id })))
}

#[derive(Deserialize)]
struct RouteBody {
    signal: String,
    #[serde(flatten)]
    routing: Routing,
}

#[derive(Default,Deserialize)]
#[serde(rename_all="camelCase")]
struct InboxHistoryQuery {before:Option<String>}
async fn inbox_thread_history(State(hub):Hubs,headers:HeaderMap,Path(id):Path<String>,Query(query):Query<InboxHistoryQuery>)->Result<Json<oxroute_core::store::InboxHistory>,Failed> {
    if gmail_hidden(&hub,&headers) && hub.store.inbox_item(&id)?.is_some_and(|item|item.signal.source==oxroute_core::inbox::GMAIL) {return Err(gmail_off().into())}
    Ok(Json(hub.store.inbox_thread_history(&id,query.before.as_deref())?))
}

async fn inbox_action(State(hub):Hubs,Path(id):Path<String>,Json(body):Json<oxroute_core::store::InboxAction>)->Result<Json<oxroute_core::store::InboxReview>,Failed> {
    hub.inbox_action(&id,&body).await?;Ok(Json(hub.store.inbox_review(&id)?))
}

async fn routing_recommendation(State(hub): Hubs, Path(id): Path<String>) -> Result<Json<Option<oxroute_core::recommendations::RoutingAdvice>>, Failed> {
    Ok(Json(hub.recommend_routing(&id).await?))
}

async fn open_focus(State(hub):Hubs)->Result<Json<oxroute_core::Agent>,Failed> {Ok(Json(hub.open_focus().await?))}
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct FocusMessageBody {agent_id:String,target_id:String,text:String,request_id:String,#[serde(default)] urgent:bool,title:Option<String>}
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct TaskPriorityQuery {task_id:Option<String>}
async fn task_priorities(State(hub): Hubs, axum::extract::Query(query):axum::extract::Query<TaskPriorityQuery>) -> Result<Json<serde_json::Value>, Failed> {
    let tasks:Vec<_>=hub.tasks()?.into_iter().filter(|task|task.status!=oxroute_core::TaskStatus::Complete && query.task_id.as_ref().is_none_or(|id|*id==task.id)).collect();
    let ids:std::collections::HashSet<_>=tasks.iter().map(|task|task.id.as_str()).collect();
    let priorities:std::collections::HashMap<_,_>=hub.store.task_priority_states()?.into_iter().filter(|(id,_)|ids.contains(id.as_str())).collect();
    let notes:Vec<_>=hub.task_notes()?.into_iter().filter(|note|ids.contains(note.task_id.as_str())).collect();
    Ok(Json(serde_json::json!({"tasks":tasks,"priorities":priorities,"reviews":hub.store.review_priority_states(true)?,"notes":notes,"review":hub.store.task_priority_review()?})))
}
#[derive(Deserialize)]
#[serde(rename_all="camelCase",deny_unknown_fields)]
struct TaskPriorityBody {agent_id:String, #[serde(flatten)] order:oxroute_core::store::TaskPriorityOrder}
async fn prioritize_tasks(State(hub):Hubs,Json(body):Json<TaskPriorityBody>)->Result<Json<serde_json::Value>,Failed> {
    Ok(Json(hub.prioritize_tasks(&body.agent_id,&body.order)?))
}
async fn focus_message(State(hub):Hubs,Json(body):Json<FocusMessageBody>)->Result<Json<serde_json::Value>,Failed> {
    hub.send_focus_message(&body.agent_id,&body.target_id,&body.text,&body.request_id,body.urgent,body.title.as_deref()).await?;
    let delivery=hub.focus_message_delivery(&body.request_id,&body.target_id)?;
    Ok(Json(json!({"queued":matches!(delivery["state"].as_str(),Some("queued"|"unconfirmed")),"delivery":delivery})))
}

/// An agent that names itself sees Gmail only while it holds a grant. Callers that name nobody are the user's own interface.
fn gmail_hidden(hub:&Hub,headers:&HeaderMap)->bool {
    headers.get("x-oxroute-agent").and_then(|value|value.to_str().ok()).is_some_and(|agent|!hub.gmail_allowed(agent))
}
fn gmail_off()->anyhow::Error {anyhow::anyhow!("Gmail access is off for this agent; ask with oxroute-agent gmail request --reason TEXT and wait for approval")}
async fn intake_item(State(hub):Hubs,headers:HeaderMap,Path(id):Path<String>)->Result<Json<oxroute_core::model::InboxItem>,Failed> {
    let item=hub.store.inbox_item(&id)?.context("no such intake item")?;
    if item.signal.source==oxroute_core::inbox::GMAIL && gmail_hidden(&hub,&headers) {return Err(gmail_off().into())}
    Ok(Json(item))
}
async fn intake_policies(State(hub):Hubs)->Result<Json<serde_json::Value>,Failed> {
    Ok(Json(json!({"policies":hub.store.intake_policies()?,"connectors":oxroute_core::inbox::statuses(&hub),"defaultMode":"standard","standardIntervalSeconds":1200})))
}
async fn set_intake_policy(State(hub):Hubs,Json(body):Json<oxroute_core::hub::IntakePolicyChoice>)->Result<Json<serde_json::Value>,Failed> {
    hub.set_intake_policy(body).await?;Ok(Json(json!({"saved":true})))
}

async fn gmail_access(State(hub):Hubs)->Result<Json<serde_json::Value>,Failed> {
    Ok(Json(json!({"access":hub.gmail_access()?,"focusAgentId":hub.focus_agent_id()?})))
}
#[derive(Deserialize,utoipa::ToSchema)]
#[serde(rename_all="camelCase")]
struct GmailRequestBody { agent_id:String, #[serde(default)] reason:String }
/// Agents ask here; only the user's decision endpoint opens a window.
#[utoipa::path(post, path = "/api/gmail-access/requests", operation_id = "gmail.request", request_body = GmailRequestBody, responses((status = 200, body = serde_json::Value)))]
async fn request_gmail_access(State(hub):Hubs,Json(body):Json<GmailRequestBody>)->Result<Json<oxroute_core::hub::GmailRequest>,Failed> {
    Ok(Json(hub.request_gmail_access(&body.agent_id,&body.reason).await?))
}
#[derive(Deserialize)]
struct GmailDecisionBody { approve:bool, #[serde(default)] always:bool }
async fn decide_gmail_access(State(hub):Hubs,Path(id):Path<String>,Json(body):Json<GmailDecisionBody>)->Result<Json<serde_json::Value>,Failed> {
    hub.decide_gmail_access(&id,body.approve,body.always).await?;Ok(Json(json!({"saved":true})))
}
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct GmailRevokeBody { agent_id:String }
async fn revoke_gmail_access(State(hub):Hubs,Json(body):Json<GmailRevokeBody>)->Result<Json<serde_json::Value>,Failed> {
    hub.revoke_gmail_access(&body.agent_id)?;Ok(Json(json!({"saved":true})))
}

#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct FocusInboxQuery { source: Option<String>, item_id: Option<String>, #[serde(default)] offset:usize }
async fn focus_inbox(State(hub):Hubs, headers:HeaderMap, axum::extract::Query(query):axum::extract::Query<FocusInboxQuery>) -> Result<Json<oxroute_core::store::FocusInboxSnapshot>,Failed> {
    let mut page=hub.store.focus_inbox_page(query.source.as_deref(),query.item_id.as_deref(),query.offset)?;
    if gmail_hidden(&hub,&headers) {page.items.retain(|item|item.source!="gmail");}
    Ok(Json(page))
}
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct FocusInboxBody { agent_id:String, #[serde(flatten)] update:oxroute_core::store::FocusInboxUpdate }
async fn update_focus_inbox(State(hub):Hubs,Json(body):Json<FocusInboxBody>) -> Result<Json<serde_json::Value>,Failed> {
    hub.update_focus_inbox(&body.agent_id,&body.update)?;
    Ok(Json(json!({"saved":true})))
}

#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct FocusBatchBody { entry_id: i64, agent_ids: Vec<String> }
async fn focus_batch(State(hub):Hubs,Json(body):Json<FocusBatchBody>)->Result<Json<serde_json::Value>,Failed> {
    Ok(Json(json!({"queued":hub.finish_focus_batch(body.entry_id,body.agent_ids).await?})))
}

async fn focus_queue(State(hub): Hubs) -> Result<Json<serde_json::Value>, Failed> {
    let mut suggestions = vec![];
    if hub.next_action_suggestions() {
        for agent in hub.store.unarchived_agents()? {
            if let Some(next) = hub.next_actions(&agent.id)? {
                suggestions.push(json!({"agent":agent,"nextActions":next}));
            }
        }
    }
    Ok(Json(json!({"suggestions":suggestions,"feedback":hub.store.recommendation_stats()?})))
}

#[derive(Deserialize)]
#[serde(rename_all="camelCase",deny_unknown_fields)]
struct ClearInboxBody {request_id:String,through:i64}
async fn clear_inbox(State(hub):Hubs,Json(body):Json<ClearInboxBody>)->Result<Json<oxroute_core::Snapshot>,Failed> {
    hub.clear_inbox(&body.request_id,body.through).await?;
    Ok(Json(hub.snapshot(INBOX_LIMIT)?))
}

async fn route(
    State(hub): Hubs,
    Json(body): Json<RouteBody>,
) -> Result<Json<oxroute_core::Snapshot>, Failed> {
    hub.route(&body.signal, body.routing).await?;
    Ok(Json(hub.snapshot(INBOX_LIMIT)?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SayBody {
    #[serde(default)]
    agent_id: Option<String>,
    agent: String,
    text: String,
    /// Wait for the running turn rather than stopping it.
    #[serde(default)]
    queued: bool,
    #[serde(default)]
    diffs: Vec<DiffQuote>,
    #[serde(default)]
    request_id: String,
}

#[derive(serde::Serialize, Deserialize)]
#[serde(rename_all="camelCase")]
struct QuoteReference { agent_id:String, title:String, #[serde(default,skip_serializing_if="Option::is_none")] context_agent_id:Option<String>, #[serde(default,skip_serializing_if="Option::is_none")] review_id:Option<String>, #[serde(default,skip_serializing_if="Option::is_none")] task_id:Option<String>, #[serde(default,skip_serializing_if="Vec::is_empty")] evidence_entry_ids:Vec<i64> }

#[derive(serde::Serialize, Deserialize)]
struct DiffQuote { #[serde(default,skip_serializing_if="Option::is_none")] inbox:Option<InboxSource>, #[serde(default,skip_serializing_if="Option::is_none")] reference:Option<QuoteReference>, text: String, path: String, rows: Vec<DiffRow>, #[serde(default,skip_serializing_if="Option::is_none")] decision:Option<oxroute_core::store::DecisionReference> }

#[derive(serde::Serialize,Deserialize)]
#[serde(rename_all="camelCase")]
struct InboxSource {id:String,revision:i64,context_revision:i64,source:String,label:String,#[serde(default,skip_serializing_if="Option::is_none")] url:Option<String>,members:Vec<InboxSourceMember>}
#[derive(serde::Serialize,Deserialize)]
struct InboxSourceMember {id:String,revision:i64}

#[derive(serde::Serialize, Deserialize)]
struct DiffRow { text: String, old: Option<u32>, next: Option<u32> }

fn diff_detail(text: &str, diffs: &[DiffQuote]) -> anyhow::Result<String> {
    if diffs.is_empty() { return Ok(String::new()); }
    let serialized = serde_json::to_string(diffs)?;
    anyhow::ensure!(serialized.len() <= 262_144, "Diff attachments are too large");
    let prefix = diffs.iter().map(|diff| diff.text.trim()).collect::<Vec<_>>().join("\n\n");
    anyhow::ensure!(text.starts_with(&prefix), "Diff attachments must match the message");
    Ok(format!("diff-attachments:{serialized}"))
}

#[derive(Deserialize, utoipa::ToSchema)]
struct ReviewBody { repository: String, base: String, remote: String, title: String, description: String }

#[derive(Clone, serde::Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewFeedback { request_id:String, at:f64, reason:String, head_commit:String }

#[derive(Clone, serde::Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChangeReview {
    id: String,
    agent_id: String,
    title: String,
    description: String,
    snapshot: git::Snapshot,
    approved_at: Option<f64>,
    #[serde(default)]
    stale_notified: bool,
    #[serde(default)]
    feedback: Vec<ReviewFeedback>,
}

fn review_record(hub: &Hub, agent_id: &str, id: &str, inherited: bool) -> anyhow::Result<(ChangeReview, String)> {
    let data = hub.store.get(&format!("review:{id}"))?.context("no such review")?;
    let review: ChangeReview = serde_json::from_str(&data)?;
    anyhow::ensure!(review.agent_id == agent_id || (inherited && hub.store.has_review(agent_id, id)?), "Review belongs to another session");
    Ok((review, data))
}

async fn review_response(review: ChangeReview, full: bool) -> anyhow::Result<serde_json::Value> {
    let started = std::time::Instant::now();
    let mut comparison = review.snapshot.clone();
    if full { comparison.review_base_commit = None; }
    let ((files, diff_ms), (current, check_ms)) = tokio::join!(
        async { let start = std::time::Instant::now(); (git::files(&comparison).await, start.elapsed().as_secs_f64() * 1000.0) },
        async { let start = std::time::Instant::now(); (git::current(&review.snapshot).await, start.elapsed().as_secs_f64() * 1000.0) },
    );
    tracing::info!(review = %review.id, diff_ms, check_ms, total_ms = started.elapsed().as_secs_f64() * 1000.0, "review prepared");
    let files = files?;
    let status = if !current.unwrap_or(false) { "stale" }
        else if review.approved_at.is_some() { "approved" } else if !review.feedback.is_empty() { "changes_requested" } else { "pending" };
    let mut response = serde_json::to_value(review).expect("review is serializable");
    response["status"] = json!(status);
    response["full"] = json!(full);
    response["snapshot"]["files"] = serde_json::to_value(files)?;
    Ok(response)
}

// Observations ground queue eligibility; they never approve or replace a review.
async fn observed_review(hub:&Hub,review:ChangeReview,full:bool)->anyhow::Result<serde_json::Value> {
    let key=format!("review-status:{}",review.id);
    let snapshot=serde_json::to_value(&review.snapshot)?;
    let result=review_response(review,full).await;
    let status=result.as_ref().ok().and_then(|body|body["status"].as_str()).unwrap_or("unavailable");
    let observation=json!({"snapshot":snapshot,"status":status}).to_string();
    if hub.store.get(&key)?.as_deref()!=Some(observation.as_str()) {hub.store.set(&key,&observation)?;hub.emit(oxroute_core::model::Event::Sync);}
    result
}

#[utoipa::path(post, path = "/api/agents/{id}/reviews", operation_id = "reviews.create", params(("id" = String, Path)), request_body = ReviewBody, responses((status = 200, body = serde_json::Value)))]
async fn create_review(State(hub): Hubs, Path(agent_id): Path<String>, Json(body): Json<ReviewBody>) -> Result<Json<serde_json::Value>, Failed> {
    hub.store.agent(&agent_id)?.context("no such agent")?;
    if body.title.trim().is_empty() || body.title.len() > 300 || body.description.len() > 32_000 {
        return Err(anyhow::anyhow!("Provide a concise PR title and description").into());
    }
    let mut snapshot = git::capture(std::path::Path::new(&hub.config.workspace), &body.repository, &body.base, &body.remote).await?;
    if let Some(previous) = hub.store.last_approved_review(&snapshot.repository, &snapshot.remote_url, &snapshot.branch, &snapshot.base_ref)? {
        let previous: ChangeReview = serde_json::from_str(&previous)?;
        git::since_approval(&mut snapshot, &previous.snapshot.head_commit).await;
    }
    let review = ChangeReview { id: oxroute_core::model::new_id("review"), agent_id, title: body.title, description: body.description, snapshot, approved_at: None, stale_notified: false, feedback:vec![] };
    let entry = hub.store.add_review(&review.agent_id, &review.id, &review.title, &serde_json::to_string(&review)?)?;
    hub.emit(oxroute_core::model::Event::Timeline { entry: Box::new(entry) });
    let (agent, id, title) = (review.agent_id.clone(), review.id.clone(), review.title.clone());
    let response = observed_review(&hub,review, false).await?;
    tokio::spawn(async move {
        if let Err(error) = hub.share_review(&agent, &id, &title).await {
            tracing::warn!(review = id, %error, "could not share review link");
        }
    });
    Ok(Json(response))
}

#[derive(Default, Deserialize)]
struct ReviewQuery { #[serde(default)] full: bool }

#[utoipa::path(get, path = "/api/agents/{id}/reviews/{review}", operation_id = "reviews.show", params(("id" = String, Path), ("review" = String, Path), ("full" = Option<bool>, Query)), responses((status = 200, body = serde_json::Value)))]
async fn get_review(State(hub): Hubs, Path((agent_id, id)): Path<(String, String)>, Query(query): Query<ReviewQuery>) -> Result<Response, Failed> {
    let started = std::time::Instant::now();
    let review = review_record(&hub, &agent_id, &id, true)?.0;
    let body = observed_review(&hub,review, query.full).await?;
    Ok(([("server-timing", format!("review;dur={:.2}", started.elapsed().as_secs_f64() * 1000.0))], Json(body)).into_response())
}

async fn notify_stale_review(hub: &Arc<Hub>, agent_id: &str, id: &str) -> anyhow::Result<bool> {
    let (mut review, before) = review_record(hub, agent_id, id, true)?;
    if review.stale_notified { return Ok(true); }
    review.stale_notified = true;
    let key = format!("review:{id}");
    let after = serde_json::to_string(&review)?;
    if !hub.store.replace_value(&key, &before, &after)? {
        return Ok(review_record(hub, agent_id, id, true)?.0.stale_notified);
    }
    let request = format!("Review {id} ({}) no longer matches the repository or publication target. The user can read the saved snapshot but cannot approve it. Inspect {} on branch {} and prepare an updated review of the current committed change, preserving unrelated work. If a newer review already exists, direct the user to it. This update request grants no publication, merge, or deployment approval.", review.title, review.snapshot.repository, review.snapshot.branch);
    if let Err(error) = hub.ask_quietly(&review.agent_id, &request, &format!("Update requested for changed review: {}", review.title)).await {
        hub.store.replace_value(&key, &after, &before)?;
        return Err(error);
    }
    Ok(true)
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum ImageSide { Before, After }

#[derive(Deserialize)]
struct ReviewImageQuery { path: String, side: ImageSide, #[serde(default)] full: bool }

#[derive(Deserialize)]
struct ReviewContextQuery { path: String, side: ImageSide, start: usize, count: usize, #[serde(default)] full: bool }

async fn review_context(State(hub): Hubs, Path((agent_id, id)): Path<(String, String)>, Query(query): Query<ReviewContextQuery>) -> Result<Json<git::FileContext>, Failed> {
    let mut review = review_record(&hub, &agent_id, &id, true)?.0;
    if query.full { review.snapshot.review_base_commit = None; }
    Ok(Json(git::context(&review.snapshot, &query.path, matches!(query.side, ImageSide::Before), query.start, query.count).await?))
}

#[derive(Deserialize)]
struct ReviewEditQuery { path: String }

async fn review_edit_text(State(hub): Hubs, Path((agent, id)): Path<(String, String)>, Query(query): Query<ReviewEditQuery>) -> Result<Json<serde_json::Value>, Failed> {
    let review = review_record(&hub, &agent, &id, false)?.0;
    Ok(Json(json!({"text": git::editable(&review.snapshot, &query.path).await?})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewEditBody { path: String, text: String, head_commit: String }

async fn edit_review(State(hub): Hubs, Path((agent, id)): Path<(String, String)>, Json(body): Json<ReviewEditBody>) -> Result<Json<serde_json::Value>, Failed> {
    let mut review = review_record(&hub, &agent, &id, false)?.0;
    if body.head_commit != review.snapshot.head_commit { return Err(anyhow::anyhow!("Review revision changed").into()); }
    let (previous_id, previous) = (review.id.clone(), review.snapshot.clone());
    review.snapshot = git::edit(&review.snapshot, std::path::Path::new(&hub.config.workspace), &body.path, &body.text).await?;
    review.id = oxroute_core::model::new_id("review");
    review.approved_at = None;
    review.stale_notified = false;
    let entry = hub.store.add_review(&agent, &review.id, &review.title, &serde_json::to_string(&review)?)?;
    hub.emit(oxroute_core::model::Event::Timeline { entry: Box::new(entry) });
    // The agent's own branch never sees an isolated edit, so tell it exactly what changed and where it lives.
    let diff = git::path_diff(std::path::Path::new(&previous.repository), &previous.head_commit, &review.snapshot.head_commit, &body.path).await?;
    let message = format!("The reviewer edited {path} in review {previous_id} ({title}) and saved it as new review {id}. The edit is commit {head} on branch {branch} in {repository}, on top of the reviewed head {previous_head}. Adopt it into your branch and present an updated review.\n\n```diff\n{diff}\n```\n\nThis edit is not an approval; publication, merge and deployment remain unauthorized until the user approves the updated review.",
        path = body.path, title = review.title, id = review.id, head = review.snapshot.head_commit, branch = review.snapshot.branch, repository = review.snapshot.repository, previous_head = previous.head_commit, diff = diff.chars().take(20_000).collect::<String>());
    hub.say_to_annotated(&agent, &message, vec![], true, "", &format!("review-edit:{}", review.id)).await?;
    Ok(Json(observed_review(&hub,review, false).await?))
}

async fn review_image(State(hub): Hubs, Path((agent_id, id)): Path<(String, String)>, Query(query): Query<ReviewImageQuery>) -> Result<Response, Failed> {
    let mut review = review_record(&hub, &agent_id, &id, true)?.0;
    if query.full { review.snapshot.review_base_commit = None; }
    let (mut child, mime) = git::image(&review.snapshot, &query.path, matches!(query.side, ImageSide::Before)).await?;
    let stdout = child.stdout.take().expect("Git image stdout is piped");
    let stream = futures_util::stream::try_unfold((stdout, child), |(mut stdout, mut child)| async move {
        let mut bytes = vec![0; 64 * 1024];
        let length = stdout.read(&mut bytes).await?;
        if length == 0 {
            if !child.wait().await?.success() { return Err(std::io::Error::other("Could not read review image")); }
            return Ok(None);
        }
        bytes.truncate(length);
        Ok(Some((bytes, (stdout, child))))
    });
    Ok(Response::builder()
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, "private, max-age=31536000, immutable")
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; sandbox")
        .body(Body::from_stream(stream))?)
}

#[derive(Deserialize)]
#[serde(rename_all="camelCase",deny_unknown_fields)]
struct ReviewFeedbackBody { request_id:String, head_commit:String, reason:String }

async fn review_feedback(State(hub):Hubs,Path((agent,id)):Path<(String,String)>,Json(body):Json<ReviewFeedbackBody>)->Result<Json<serde_json::Value>,Failed> {
    if body.request_id.is_empty()||body.request_id.len()>100||body.reason.trim().is_empty()||body.reason.len()>32000 {return Err(anyhow::anyhow!("Describe the requested changes").into());}
    let (mut review,before)=review_record(&hub,&agent,&id,false)?;
    if body.head_commit!=review.snapshot.head_commit {return Err(anyhow::anyhow!("Feedback must match this saved review snapshot").into());}
    if let Some(saved)=review.feedback.iter().find(|saved|saved.request_id==body.request_id) {
        if saved.reason!=body.reason||saved.head_commit!=body.head_commit {return Err(anyhow::anyhow!("requestId already belongs to different feedback").into());}
    } else {
        let text=format!("Changes requested for review {id}: {}\nSnapshot: {} (base {})\n\n{}\n\nThis feedback applies to this saved review snapshot. Publication is not approved; revise the change and present its updated review. No merge, deployment or external communication is authorized.",review.title,review.snapshot.head_commit,review.snapshot.base_commit,body.reason);
        let detail=format!("review-feedback:{}",json!({"id":id,"title":review.title,"headCommit":body.head_commit,"baseCommit":review.snapshot.base_commit,"requestId":body.request_id}));
        review.approved_at=None;
        review.feedback.push(ReviewFeedback{request_id:body.request_id.clone(),at:oxroute_core::model::now(),reason:body.reason,head_commit:body.head_commit});
        let request=format!("review-feedback:{id}:{}",body.request_id);
        if let Some(entry)=hub.store.record_review_feedback(&id,&before,&serde_json::to_string(&review)?,&agent,&request,(&text,&detail))? {
            hub.emit(oxroute_core::model::Event::Timeline{entry:Box::new(entry)});
            hub.emit(oxroute_core::model::Event::Sync);
        }
    }
    hub.dispatch_review_feedback().await?;
    Ok(Json(observed_review(&hub,review_record(&hub,&agent,&id,false)?.0,false).await?))
}

async fn approve_review(State(hub): Hubs, Path((agent_id, id)): Path<(String, String)>) -> Result<Json<serde_json::Value>, Failed> {
    let (mut review, before) = review_record(&hub, &agent_id, &id, false)?;
    if !git::current(&review.snapshot).await? {
        notify_stale_review(&hub, &agent_id, &id).await?;
        return Err(anyhow::anyhow!("This revision changed. The agent has been asked to prepare an updated review before publishing.").into());
    }
    if review.approved_at.is_none() {
        review.approved_at = Some(oxroute_core::model::now());
        let after = serde_json::to_string(&review)?;
        let key = format!("review:{id}");
        if hub.store.replace_value(&key, &before, &after)? {
            let snapshot = &review.snapshot;
            let authorization = format!("I approve local review {id}: {}. You may publish commit {} from {} to remote {} ({}) as branch {}, against base {} at {}. Recheck this review's status immediately before pushing, and use the review's stored title and description for the PR. No merge or deployment is authorized.",
                review.title, snapshot.head_commit, snapshot.repository, snapshot.remote, snapshot.remote_url, snapshot.branch, snapshot.base_ref, snapshot.base_commit);
            let detail = format!("review-approval:{}", json!({
                "id": id, "title": review.title, "commit": snapshot.head_commit,
                "branch": snapshot.branch, "base": snapshot.base_ref,
            }));
            if let Err(error) = hub.say_to_annotated(&agent_id, &authorization, vec![], true, &detail, "").await {
                hub.store.replace_value(&key, &after, &before)?;
                return Err(error.into());
            }
        }
    }
    Ok(Json(review_response(review_record(&hub, &agent_id, &id, false)?.0, false).await?))
}

async fn say(State(hub): Hubs, Json(body): Json<SayBody>) -> Result<Json<serde_json::Value>, Failed> {
    if body.text.trim().is_empty() {
        return Err(Failed(anyhow::anyhow!("nothing to say")));
    }
    if let Some(sender)=body.agent_id.as_deref() {
        if !body.diffs.is_empty() {return Err(Failed(anyhow::anyhow!("send internal report text through the coordination endpoint")));}
        hub.send_focus_message(sender,&body.agent,&body.text,&body.request_id,false,None).await?;
        return Ok(Json(json!({"ok":true})));
    }
    let detail = diff_detail(&body.text, &body.diffs)?;
    hub.say_to_annotated(&body.agent, &body.text, vec![], body.queued, &detail, &body.request_id).await?;
    Ok(Json(json!({ "ok": true })))
}

async fn say_attachments(
    State(hub): Hubs,
    mut form: Multipart,
) -> Result<Json<serde_json::Value>, Failed> {
    let mut agent = String::new();
    let mut text = String::new();
    let mut queued = false;
    let mut images = Vec::new();
    let mut diffs = Vec::new();
    let mut request_id = String::new();
    while let Some(field) = form.next_field().await? {
        match field.name() {
            Some("agent") => agent = field.text().await?,
            Some("text") => text = field.text().await?,
            Some("queued") => queued = field.text().await? == "true",
            Some("diffs") => diffs = serde_json::from_str::<Vec<DiffQuote>>(&field.text().await?)?,
            Some("requestId") => request_id = field.text().await?,
            Some("files") => images.push(keep_file(&hub.config.attachments, field).await?),
            _ => {}
        }
    }
    if agent.is_empty() {
        return Err(Failed(anyhow::anyhow!("an agent is required")));
    }
    let detail = diff_detail(&text, &diffs)?;
    hub.say_to_annotated(&agent, &text, images, queued, &detail, &request_id).await?;
    Ok(Json(json!({ "ok": true })))
}

/// Stage an uploaded file without interpreting its contents.
///
/// The name it is stored under is ours, not the browser's, so a file cannot
/// name a place outside that directory or overwrite another upload.
async fn keep_file(directory: &std::path::Path, mut field: axum::extract::multipart::Field<'_>) -> Result<String> {
    let given = std::path::Path::new(field.file_name().unwrap_or("file"))
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("file");
    let name = format!("{}-{given}", oxroute_core::model::new_id("web"));
    let path = directory.join(&name);
    let result: Result<()> = async {
        let mut file = tokio::fs::File::create(&path).await?;
        while let Some(chunk) = field.chunk().await? {
            file.write_all(&chunk).await?;
        }
        file.flush().await?;
        Ok(())
    }.await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(&path).await;
    }
    result?;
    Ok(path.to_string_lossy().to_string())
}

#[derive(Deserialize)]
struct AgentBody {
    agent: String,
}

async fn interrupt(
    State(hub): Hubs,
    Json(body): Json<AgentBody>,
) -> Result<Json<serde_json::Value>, Failed> {
    let stopped = hub.interrupt(&body.agent).await?;
    Ok(Json(json!({ "stopped": stopped })))
}

async fn fork(
    State(hub): Hubs,
    Json(body): Json<AgentBody>,
) -> Result<Json<serde_json::Value>, Failed> {
    let forked = hub.fork(&body.agent).await?;
    Ok(Json(json!({ "agent": forked })))
}

#[derive(Deserialize)]
struct ForkInChatBody {
    agent: String,
    quote: Option<oxroute_core::model::QuoteAnchor>,
}

async fn fork_in_chat(
    State(hub): Hubs,
    Json(body): Json<ForkInChatBody>,
) -> Result<Json<serde_json::Value>, Failed> {
    let forked = match body.quote {
        Some(quote) => hub.fork_quote(&body.agent, quote).await?,
        None => hub.fork_in_chat(&body.agent).await?,
    };
    Ok(Json(json!({ "agent": forked })))
}

#[derive(Deserialize)]
struct MergeBody {
    agent: String,
    into: Option<String>,
    #[serde(default)]
    archive: bool,
}

async fn merge(
    State(hub): Hubs,
    Json(body): Json<MergeBody>,
) -> Result<Json<serde_json::Value>, Failed> {
    let destination = match body.into {
        Some(ref target) => hub.merge_into(&body.agent, target, body.archive)?,
        None => hub.merge(&body.agent).await?,
    };
    let queued = body.into.is_none() && hub.store.fork_merge(&body.agent)?.is_some_and(|intent| intent.state == "queued");
    Ok(Json(json!({ "agent": destination, "queued": queued })))
}

#[derive(Deserialize)]
struct RenameBody {
    agent: String,
    name: String,
}

async fn rename(
    State(hub): Hubs,
    Json(body): Json<RenameBody>,
) -> Result<Json<serde_json::Value>, Failed> {
    let name = body.name.trim();
    if name.is_empty() {
        return Err(Failed(anyhow::anyhow!("a name cannot be empty")));
    }
    hub.rename(&body.agent, name).await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct ArchiveBody {
    agent: String,
    archived: bool,
    #[serde(default, rename = "completeTasks")]
    complete_tasks: bool,
}

async fn archive(
    State(hub): Hubs,
    Json(body): Json<ArchiveBody>,
) -> Result<Json<oxroute_core::Snapshot>, Failed> {
    hub.archive(&body.agent, body.archived, body.complete_tasks)?;
    Ok(Json(hub.snapshot(INBOX_LIMIT)?))
}

#[derive(Deserialize)]
struct ReactBody {
    entry: i64,
    /// `up`, `down`, or empty to take it back.
    reaction: String,
}

async fn react(State(hub): Hubs, Json(body): Json<ReactBody>) -> Result<StatusCode, Failed> {
    hub.react(body.entry, &body.reaction)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct PinBody {
    agent: String,
    pinned: bool,
}

async fn pin(
    State(hub): Hubs,
    Json(body): Json<PinBody>,
) -> Result<Json<oxroute_core::Snapshot>, Failed> {
    hub.pin(&body.agent, body.pinned)?;
    Ok(Json(hub.snapshot(INBOX_LIMIT)?))
}

#[utoipa::path(get, path = "/api/tasks", operation_id = "tasks.list", responses((status = 200, body = serde_json::Value)))]
async fn tasks(State(hub): Hubs) -> Result<Json<Vec<oxroute_core::TaskItem>>, Failed> {
    Ok(Json(hub.tasks()?))
}

#[derive(Default, Deserialize)]
struct TaskDiagramQuery { agents: Option<String> }

async fn task_diagram(State(hub): Hubs, Query(query): Query<TaskDiagramQuery>) -> Result<Response, Failed> {
    let mut tasks = hub.tasks()?;
    tasks.retain(|task| task.status != oxroute_core::TaskStatus::Complete);
    if let Some(agents) = query.agents {
        let agents: Vec<String> = serde_json::from_str(&agents)?;
        tasks.retain(|task| agents.contains(&task.agent_id));
    }
    let svg = if tasks.is_empty() { "<svg xmlns=\"http://www.w3.org/2000/svg\"/>".into() } else { render_task_diagram(&tasks)? };
    Ok(Response::builder()
        .header(header::CONTENT_TYPE, "image/svg+xml")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(svg))?)
}

fn render_task_diagram(tasks: &[oxroute_core::TaskItem]) -> Result<String> {
    use oxdraw::{
        Diagram, DiagramKind, Direction, Edge, EdgeArrowDirection, EdgeKind, LayoutOverrides, Node,
        NodeShape, NodeStyleOverride,
    };

    anyhow::ensure!(!tasks.is_empty(), "no tasks to draw");
    let mut nodes = HashMap::new();
    let mut order = Vec::new();
    let mut ids = HashMap::new();
    let mut styles = HashMap::new();
    for (index, task) in tasks.iter().enumerate() {
        let id = format!("task_{index}");
        let state = match task.status {
            oxroute_core::TaskStatus::Incomplete => "incomplete",
            oxroute_core::TaskStatus::Done => "done, for review",
            oxroute_core::TaskStatus::Complete => "complete",
            oxroute_core::TaskStatus::WaitingForHuman => "waiting for human",
            oxroute_core::TaskStatus::Blocked => "blocked",
        };
        let text: String = task.text.chars().take(54).collect();
        let label = format!("{state}\n{text}");
        let width = (label.chars().count() as f32 * 6.8 + 52.0).clamp(180.0, 330.0);
        nodes.insert(id.clone(), Node {
            label,
            shape: NodeShape::Rectangle,
            image: None,
            width,
            height: 62.0,
        });
        let (fill, stroke, color) = match task.status {
            oxroute_core::TaskStatus::Incomplete => ("#f7f4ef", "#81786d", "#28231f"),
            oxroute_core::TaskStatus::Done => ("#f3eff9", "#8a4fc0", "#4b2a6b"),
            oxroute_core::TaskStatus::Complete => ("#e3eee8", "#2f886c", "#1e5c48"),
            oxroute_core::TaskStatus::WaitingForHuman => ("#f5ead7", "#b66a0a", "#7a4706"),
            oxroute_core::TaskStatus::Blocked => ("#f2dfdc", "#a6493d", "#6f3028"),
        };
        styles.insert(id.clone(), NodeStyleOverride {
            fill: Some(fill.into()),
            stroke: Some(stroke.into()),
            text: Some(color.into()),
            ..Default::default()
        });
        ids.insert(task.id.as_str(), id.clone());
        order.push(id);
    }
    let edges = tasks.iter().filter_map(|task| {
        let from = ids.get(task.blocked_by_task_id.as_str())?;
        let to = ids.get(task.id.as_str())?;
        Some(Edge {
            from: from.clone(),
            to: to.clone(),
            label: Some("blocks".into()),
            kind: EdgeKind::Solid,
            arrow: EdgeArrowDirection::Forward,
        })
    }).collect();
    let diagram = Diagram {
        kind: DiagramKind::Flowchart,
        direction: Direction::TopDown,
        nodes,
        order,
        edges,
        subgraphs: vec![],
        node_membership: HashMap::new(),
    };
    diagram.render_svg("#fbf9f6", Some(&LayoutOverrides {
        node_styles: styles,
        ..Default::default()
    }))
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
struct CreateTaskBody {
    text: String,
    #[serde(default)]
    parent_task_id: String,
    #[serde(default)]
    agent_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HandOffBody {
    /// Branch the agent that has the task, rather than starting a new one.
    #[serde(default)]
    fork: bool,
    #[serde(default)]
    model: Option<String>,
}

async fn hand_off_task(
    State(hub): Hubs,
    Path(id): Path<String>,
    Json(body): Json<HandOffBody>,
) -> Result<Json<oxroute_core::TaskItem>, Failed> {
    Ok(Json(hub.hand_off_task(&id, body.fork, body.model.as_deref()).await?))
}

#[derive(Deserialize, utoipa::ToSchema)]
struct NoteBody {
    text: String,
    /// The agent writing it; empty when a person is.
    #[serde(default, rename = "agentId")]
    agent_id: String,
}

#[utoipa::path(get, path = "/api/task-notes", operation_id = "notes.list", responses((status = 200, body = serde_json::Value)))]
async fn task_notes(State(hub): Hubs) -> Result<Json<Vec<oxroute_core::TaskNote>>, Failed> {
    Ok(Json(hub.task_notes()?))
}

async fn refresh_inbox(State(hub): Hubs) -> Json<serde_json::Value> {
    Json(json!({"connectors": oxroute_core::inbox::refresh(&hub).await}))
}

#[utoipa::path(post, path = "/api/tasks/{id}/notes", operation_id = "notes.add", params(("id" = String, Path)), request_body = NoteBody, responses((status = 200, body = serde_json::Value)))]
async fn add_task_note(
    State(hub): Hubs,
    Path(id): Path<String>,
    Json(body): Json<NoteBody>,
) -> Result<Json<oxroute_core::TaskNote>, Failed> {
    Ok(Json(if body.agent_id.is_empty() { hub.note_from_person(&id, &body.text).await? } else { hub.add_task_note(&id, &body.text, &body.agent_id)? }))
}

#[derive(Deserialize)]
struct MoveTaskBody {
    /// The task to put it after; absent means the top of the list.
    #[serde(default)]
    after: Option<String>,
}

async fn move_task(
    State(hub): Hubs,
    Path(id): Path<String>,
    Json(body): Json<MoveTaskBody>,
) -> Result<Json<Vec<oxroute_core::TaskItem>>, Failed> {
    Ok(Json(hub.move_task(&id, body.after.as_deref())?))
}

/// A task made in a composer, with whatever was attached to it.
async fn create_task_with_attachments(
    State(hub): Hubs,
    mut form: Multipart,
) -> Result<Json<oxroute_core::TaskItem>, Failed> {
    let mut parent_task_id = String::new();
    let mut text = String::new();
    let mut agent_id = String::new();
    let mut images = Vec::new();
    while let Some(field) = form.next_field().await? {
        match field.name() {
            Some("parentTaskId") => parent_task_id = field.text().await?,
            Some("text") => text = field.text().await?,
            Some("agentId") => agent_id = field.text().await?,
            Some("files") => images.push(keep_file(&hub.config.attachments, field).await?),
            _ => {}
        }
    }
    let names = images
        .iter()
        .filter_map(|path| std::path::Path::new(path).file_name())
        .map(|name| name.to_string_lossy().to_string())
        .collect();
    Ok(Json(hub.create_task(&text, &agent_id, names, &parent_task_id).await?))
}

/// Saying no to finished work, with whatever you drew or dropped on it:
/// Tab saves feedback on the task; Enter also sends it to the agent.
async fn correct_task(
    State(hub): Hubs,
    Path(id): Path<String>,
    mut form: Multipart,
) -> Result<Json<oxroute_core::TaskItem>, Failed> {
    let mut text = String::new();
    let mut queued = false;
    let mut images = Vec::new();
    while let Some(field) = form.next_field().await? {
        match field.name() {
            Some("text") => text = field.text().await?,
            Some("queued") => queued = field.text().await? == "true",
            Some("files") => images.push(keep_file(&hub.config.attachments, field).await?),
            _ => {}
        }
    }
    Ok(Json(hub.correct_task(&id, &text, images, queued).await?))
}

#[utoipa::path(post, path = "/api/tasks", operation_id = "tasks.create", request_body = CreateTaskBody, responses((status = 200, body = serde_json::Value)))]
async fn create_task(
    State(hub): Hubs,
    Json(body): Json<CreateTaskBody>,
) -> Result<Json<oxroute_core::TaskItem>, Failed> {
    Ok(Json(hub.create_task(&body.text, &body.agent_id, vec![], &body.parent_task_id).await?))
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
struct UpdateTaskBody {
    text: String,
    #[serde(default)]
    parent_task_id: Option<String>,
    #[schema(value_type = String)]
    status: oxroute_core::TaskStatus,
    /// Why it moved. Required when the status changes.
    #[serde(default)]
    note: Option<String>,
    /// A person signing the work off. Only they can mark a task complete.
    #[serde(default)]
    #[schema(ignore)]
    approved: bool,
    #[serde(default)]
    blocked_by_task_id: String,
    #[serde(default)]
    agent_id: String,
}

#[utoipa::path(put, path = "/api/tasks/{id}", operation_id = "tasks.update", params(("id" = String, Path)), request_body = UpdateTaskBody, responses((status = 200, body = serde_json::Value)))]
async fn update_task(
    State(hub): Hubs,
    Path(id): Path<String>,
    Json(body): Json<UpdateTaskBody>,
) -> Result<Json<oxroute_core::TaskItem>, Failed> {
    Ok(Json(hub.update_task(
        &id,
        &body.text,
        body.status,
        &body.blocked_by_task_id,
        &body.agent_id,
        body.note.as_deref(),
        body.approved,
        body.parent_task_id.as_deref(),
    )
    .await?))
}

// Human sign-off stays outside the generated agent command interface.
async fn approve_task_tree(State(hub): Hubs, Path(id): Path<String>) -> Result<Json<Vec<oxroute_core::TaskItem>>, Failed> {
    Ok(Json(hub.approve_task_tree(&id)?))
}

#[utoipa::path(delete, path = "/api/tasks/{id}", operation_id = "tasks.delete", params(("id" = String, Path)), responses((status = 200, body = serde_json::Value)))]
async fn delete_task(
    State(hub): Hubs,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, Failed> {
    hub.delete_task(&id)?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct ModeBody {
    mode: String,
}

async fn mode(
    State(hub): Hubs,
    Json(body): Json<ModeBody>,
) -> Result<Json<oxroute_core::Snapshot>, Failed> {
    hub.set_mode(Mode::parse(&body.mode))?;
    Ok(Json(hub.snapshot(INBOX_LIMIT)?))
}

async fn next_action_mode(State(hub): Hubs, Json(body): Json<ModeBody>) -> Result<Json<oxroute_core::Snapshot>, Failed> {
    hub.set_next_action_mode(Mode::parse(&body.mode))?;
    Ok(Json(hub.snapshot(INBOX_LIMIT)?))
}

#[derive(Deserialize)]
struct NextActionSuggestionsBody { enabled: bool }

async fn next_action_suggestions(State(hub): Hubs, Json(body): Json<NextActionSuggestionsBody>) -> Result<Json<oxroute_core::Snapshot>, Failed> {
    hub.set_next_action_suggestions(body.enabled)?;
    Ok(Json(hub.snapshot(INBOX_LIMIT)?))
}

async fn automatic_titles(State(hub): Hubs, Json(body): Json<NextActionSuggestionsBody>) -> Result<Json<oxroute_core::Snapshot>, Failed> {
    hub.set_automatic_titles(body.enabled)?;
    Ok(Json(hub.snapshot(INBOX_LIMIT)?))
}

async fn automatic_tags(State(hub): Hubs, Json(body): Json<NextActionSuggestionsBody>) -> Result<Json<oxroute_core::Snapshot>, Failed> {
    hub.set_automatic_tags(body.enabled)?;
    Ok(Json(hub.snapshot(INBOX_LIMIT)?))
}

async fn recommendation_learning(State(hub): Hubs) -> Result<Json<serde_json::Value>, Failed> {
    Ok(Json(json!({"enabled":hub.recommendation_learning(),
        "nextActions":hub.store.recommendation_guidance(oxroute_core::recommendations::NEXT)?,
        "inputRouting":hub.store.recommendation_guidance(oxroute_core::recommendations::ROUTING)?})))
}

async fn set_recommendation_learning(State(hub): Hubs, Json(body): Json<NextActionSuggestionsBody>) -> Result<Json<oxroute_core::Snapshot>, Failed> {
    hub.set_recommendation_learning(body.enabled)?;
    Ok(Json(hub.snapshot(INBOX_LIMIT)?))
}

async fn recommendation_shown(State(hub): Hubs, Path(id): Path<i64>) -> Result<Json<serde_json::Value>, Failed> {
    hub.recommendation_shown(id)?;
    Ok(Json(json!({"ok":true})))
}

// -- tags and boards ---------------------------------------------------------

#[utoipa::path(get, path = "/api/agents/{id}/tags", operation_id = "tags.list", params(("id" = String, Path)), responses((status = 200, body = serde_json::Value)))]
async fn tags(State(hub): Hubs, Path(id): Path<String>) -> Result<Json<Vec<String>>, Failed> {
    hub.store.agent(&id)?.context("no such agent").map_err(Failed)?;
    Ok(Json(hub.store.tags(&id)?))
}

#[derive(Deserialize, utoipa::ToSchema)]
struct TagsBody {
    #[serde(default)]
    add: Vec<String>,
    #[serde(default)]
    remove: Vec<String>,
    /// Replaces any tag with the same key.
    #[serde(default)]
    set: Vec<String>,
}

#[utoipa::path(post, path = "/api/agents/{id}/tags", operation_id = "tags.change", params(("id" = String, Path)), request_body = TagsBody, responses((status = 200, body = serde_json::Value)))]
async fn change_tags(
    State(hub): Hubs,
    Path(id): Path<String>,
    Json(body): Json<TagsBody>,
) -> Result<Json<Vec<String>>, Failed> {
    Ok(Json(hub.tag(&id, &body.add, &body.remove, &body.set)?))
}

#[utoipa::path(get, path = "/api/agents/{id}/workstream", operation_id = "workstream.show", params(("id" = String, Path)), responses((status = 200, body = serde_json::Value)))]
async fn workstream(State(hub): Hubs, Path(id): Path<String>) -> Result<Json<Option<oxroute_core::tags::Workstream>>, Failed> {
    Ok(Json(hub.workstream(&id)?))
}

#[derive(Default, Deserialize, utoipa::ToSchema)]
#[serde(default, rename_all = "camelCase")]
struct WorkstreamBody {
    outcome: String,
    owner: String,
    blocker: String,
    next_action: String,
    target: String,
    estimate_days: Option<f64>,
    stage_started_at: Option<f64>,
    follow_up_at: Option<f64>,
    sources: Vec<String>,
}

/// Replace the session's workstream brief without changing its tags or tasks.
#[utoipa::path(put, path = "/api/agents/{id}/workstream", operation_id = "workstream.update", params(("id" = String, Path)), request_body = WorkstreamBody, responses((status = 200, body = serde_json::Value)))]
async fn set_workstream(State(hub): Hubs, Path(id): Path<String>, Json(body): Json<WorkstreamBody>) -> Result<Json<oxroute_core::tags::Workstream>, Failed> {
    Ok(Json(hub.set_workstream(&id, oxroute_core::tags::Workstream {
        outcome: body.outcome, owner: body.owner, blocker: body.blocker,
        next_action: body.next_action, target: body.target, estimate_days: body.estimate_days,
        stage_started_at: body.stage_started_at, follow_up_at: body.follow_up_at, sources: body.sources,
    })?))
}

#[derive(Deserialize)]
struct ModelBody {
    /// An alias or a model id; both resolve the same way.
    model: String,
}

async fn change_model(
    State(hub): Hubs,
    Path(id): Path<String>,
    Json(body): Json<ModelBody>,
) -> Result<Json<serde_json::Value>, Failed> {
    let model = hub.set_model(&id, &body.model)?;
    Ok(Json(json!({ "model": model })))
}

#[utoipa::path(get, path = "/api/boards", operation_id = "boards.list", responses((status = 200, body = serde_json::Value)))]
async fn boards(State(hub): Hubs) -> Result<Json<Vec<oxroute_core::tags::Board>>, Failed> {
    Ok(Json(hub.boards()?))
}

/// A board as sent: every setting is optional, so `{"name": "Ideas"}` or
/// `{"columns": "stage"}` alone makes one.
#[derive(Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
struct BoardBody {
    #[serde(default)]
    name: String,
    #[serde(default)]
    columns: String,
    #[serde(default)]
    column_order: Vec<String>,
    #[serde(default)]
    rows: String,
    #[serde(default)]
    row_order: Vec<String>,
    #[serde(default)]
    filters: Vec<String>,
    #[serde(default)]
    selected: Vec<String>,
    #[serde(default)]
    sort: String,
}

impl From<BoardBody> for oxroute_core::tags::Board {
    fn from(body: BoardBody) -> Self {
        oxroute_core::tags::Board {
            id: String::new(),
            name: body.name,
            columns: body.columns,
            column_order: body.column_order,
            rows: body.rows,
            row_order: body.row_order,
            filters: body.filters,
            selected: body.selected,
            sort: body.sort,
            created_at: 0.0,
            updated_at: 0.0,
        }
    }
}

#[utoipa::path(post, path = "/api/boards", operation_id = "boards.create", request_body = BoardBody, responses((status = 200, body = serde_json::Value)))]
async fn create_board(
    State(hub): Hubs,
    Json(body): Json<BoardBody>,
) -> Result<Json<oxroute_core::tags::Board>, Failed> {
    Ok(Json(hub.create_board(body.into())?))
}

#[utoipa::path(put, path = "/api/boards/{id}", operation_id = "boards.update", params(("id" = String, Path)), request_body = BoardBody, responses((status = 200, body = serde_json::Value)))]
async fn update_board(
    State(hub): Hubs,
    Path(id): Path<String>,
    Json(body): Json<BoardBody>,
) -> Result<Json<oxroute_core::tags::Board>, Failed> {
    Ok(Json(hub.update_board(&id, body.into())?))
}

#[utoipa::path(delete, path = "/api/boards/{id}", operation_id = "boards.delete", params(("id" = String, Path)), responses((status = 200, body = serde_json::Value)))]
async fn delete_board(
    State(hub): Hubs,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, Failed> {
    hub.delete_board(&id)?;
    Ok(Json(json!({ "ok": true })))
}

#[utoipa::path(get, path = "/api/boards/{id}", operation_id = "boards.show", params(("id" = String, Path)), responses((status = 200, body = serde_json::Value)))]
async fn arrange(
    State(hub): Hubs,
    Path(id): Path<String>,
) -> Result<Json<oxroute_core::tags::Arranged>, Failed> {
    Ok(Json(hub.arrange(&id)?))
}

/// A card dropped on a cell. Each value is null for the lane of sessions
/// without that key.
#[derive(Deserialize)]
struct MoveBody {
    agent: String,
    #[serde(default)]
    column: Option<String>,
    #[serde(default)]
    row: Option<String>,
}

async fn move_card(
    State(hub): Hubs,
    Path(id): Path<String>,
    Json(body): Json<MoveBody>,
) -> Result<Json<Vec<String>>, Failed> {
    Ok(Json(hub.move_card(&id, &body.agent, body.column.as_deref(), body.row.as_deref())?))
}

/// An agent's diagram: where it is, and the directory its code is in.
fn diagram_of(hub: &Hub, id: &str) -> Result<(oxroute_core::Agent, std::path::PathBuf)> {
    let agent = hub.store.agent(id)?.context("no such agent")?;
    let path = hub.config.diagram_for(&agent.cwd);
    Ok((agent, path))
}

/// Where an agent's code is: the repository it works in, or failing that
/// the directory it works in.
fn workdir(hub: &Hub, agent: &oxroute_core::Agent) -> String {
    let here = if agent.cwd.is_empty() {
        hub.config.workspace_path()
    } else {
        std::path::PathBuf::from(&agent.cwd)
    };
    oxroute_core::config::repository_of(&here)
        .unwrap_or(here)
        .display()
        .to_string()
}

/// An agent's diagram as the composer draws it: the picture, and where
/// every box is so a click on the picture can find it.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DiagramPayload {
    /// False when the agent's repository has no diagram yet. The rest is
    /// then empty, and the composer offers to have the agent draw one.
    exists: bool,
    file: String,
    #[serde(flatten)]
    drawn: Option<diagram::Drawn>,
    /// Seconds since the epoch the file last changed. The agent editing it
    /// changes this, which is how the composer knows to redraw.
    modified: f64,
}

fn diagram_payload(hub: &Hub, id: &str, edits: &[diagram::Edit]) -> Result<DiagramPayload> {
    let (_, path) = diagram_of(hub, id)?;
    let Ok(metadata) = std::fs::metadata(&path) else {
        return Ok(DiagramPayload {
            exists: false,
            file: path.display().to_string(),
            drawn: None,
            modified: 0.0,
        });
    };
    let file = diagram::DiagramFile::read(&path)?;
    Ok(DiagramPayload {
        exists: true,
        file: path.display().to_string(),
        drawn: Some(diagram::draw(&file, edits)?),
        modified: metadata
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs_f64())
            .unwrap_or_default(),
    })
}

async fn diagram_view(
    State(hub): Hubs,
    Path(id): Path<String>,
) -> Result<Json<DiagramPayload>, Failed> {
    Ok(Json(diagram_payload(&hub, &id, &[])?))
}

#[derive(Deserialize)]
struct PreviewBody {
    #[serde(default)]
    edits: Vec<diagram::Edit>,
}

async fn diagram_preview(
    State(hub): Hubs,
    Path(id): Path<String>,
    Json(body): Json<PreviewBody>,
) -> Result<Json<DiagramPayload>, Failed> {
    Ok(Json(diagram_payload(&hub, &id, &body.edits)?))
}

#[derive(Deserialize)]
struct SendBody {
    edits: Vec<diagram::Edit>,
    #[serde(default)]
    note: String,
    /// Wait for the running turn rather than stopping it.
    #[serde(default)]
    queued: bool,
}

/// Draw a change instead of describing it: write it into the diagram, then
/// send the agent a brief on what changed and where that code is.
///
/// The file is written first. A diagram that changed with nobody told is
/// visible and easy to recover; an agent told about a change the file does
/// not have would be building to a spec that does not exist.
async fn diagram_send(
    State(hub): Hubs,
    Path(id): Path<String>,
    Json(body): Json<SendBody>,
) -> Result<Json<DiagramPayload>, Failed> {
    if body.edits.is_empty() {
        return Err(Failed(anyhow::anyhow!("there are no changes to send")));
    }
    let (agent, path) = diagram_of(&hub, &id)?;
    let root = workdir(&hub, &agent);
    let file = diagram::DiagramFile::read(&path)?;
    let brief = diagram::describe(&file, &body.edits, &path, std::path::Path::new(&root), &body.note)?;
    diagram::write(&path, &diagram::rewrite(&file, &body.edits)?)?;
    hub.say_to_with_attachments(&id, &brief, vec![], body.queued).await.map_err(|error| {
        Failed(error.context("the diagram is saved, but the agent could not be told"))
    })?;
    Ok(Json(diagram_payload(&hub, &id, &[])?))
}

/// No diagram yet: ask the agent to draw one, in the format the composer
/// reads. Where it lands is `[diagram] path`; whether that is inside a
/// checkout is not this code's business.
#[derive(Deserialize)]
struct CreateDiagramBody {
    /// What to draw. Empty means the whole architecture.
    #[serde(default)]
    about: String,
}

async fn diagram_create(
    State(hub): Hubs,
    Path(id): Path<String>,
    Json(body): Json<CreateDiagramBody>,
) -> Result<Json<serde_json::Value>, Failed> {
    let (agent, path) = diagram_of(&hub, &id)?;
    let root = workdir(&hub, &agent);
    let request = diagram::create_request(&path, std::path::Path::new(&root), &body.about);
    let said = match body.about.trim() {
        "" => "Asked for a diagram of the architecture".to_string(),
        about => format!("Asked for a diagram of {about}"),
    };
    hub.ask_quietly(&id, &request, &said).await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct RenderBody {
    source: String,
    /// Boxes the change added, coloured as the editor showed them.
    #[serde(default)]
    added: Vec<String>,
}

/// Draw a diagram someone sent, for the timeline to show as a picture.
async fn diagram_render(Json(body): Json<RenderBody>) -> Result<Json<serde_json::Value>, Failed> {
    let file = diagram::DiagramFile::parse(&body.source)?;
    Ok(Json(json!({ "svg": diagram::draw_marked(&file, &body.added)?.svg })))
}

/// Something sent to or handed back from a surface, so the timeline can
/// show it: a picture, or a recording to press play on.
///
/// Only a bare file name inside the attachments directory: anything with a
/// separator, or a leading dot, is refused before the disk is touched.
async fn attachment(
    State(hub): Hubs,
    Path(name): Path<String>,
    headers: HeaderMap,
) -> Result<Response, Failed> {
    let Some(kind) = attachment_type(&name) else {
        return Ok((StatusCode::NOT_FOUND, "no such attachment").into_response());
    };
    attachment_response(&hub.config.attachments.join(&name), kind, &headers).await
}

#[derive(Deserialize)]
struct ArtifactQuery { path: String }

async fn artifact(State(hub): Hubs, Query(query): Query<ArtifactQuery>, headers: HeaderMap) -> Result<Response, Failed> {
    artifact_response(&hub.config.artifacts, std::path::Path::new(&query.path), &headers).await
}

async fn artifact_response(root: &std::path::Path, path: &std::path::Path, headers: &HeaderMap) -> Result<Response, Failed> {
    let (Ok(root), Ok(path)) = (tokio::fs::canonicalize(root).await, tokio::fs::canonicalize(path).await) else {
        return Ok((StatusCode::NOT_FOUND, "no such artifact").into_response());
    };
    if !path.starts_with(&root) || !path.is_file() {
        return Ok((StatusCode::NOT_FOUND, "no such artifact").into_response());
    }
    let kind = oxroute_core::model::attachment_mime(&path.to_string_lossy());
    attachment_response(&path, kind, headers).await
}

async fn attachment_response(
    path: &std::path::Path,
    kind: &str,
    headers: &HeaderMap,
) -> Result<Response, Failed> {
    let Ok(mut file) = tokio::fs::File::open(path).await else {
        return Ok((StatusCode::NOT_FOUND, "no such attachment").into_response());
    };
    let size = file.metadata().await?.len() as usize;
    let mut response = Response::builder()
        .header(header::CONTENT_TYPE, kind)
        .header(header::CACHE_CONTROL, "private, max-age=86400")
        .header(header::ACCEPT_RANGES, "bytes");
    if !kind.starts_with("image/") && !kind.starts_with("video/") {
        response = response.header(header::CONTENT_DISPOSITION, "attachment");
    }
    let length = if let Some(range) = headers.get(header::RANGE).and_then(|value| value.to_str().ok()) {
        let Some((from, to)) = wanted(range, size) else {
            return Ok((StatusCode::RANGE_NOT_SATISFIABLE, "no such range").into_response());
        };
        file.seek(std::io::SeekFrom::Start(from as u64)).await?;
        response = response.status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_RANGE, format!("bytes {from}-{to}/{size}"));
        to - from + 1
    } else {
        size
    };
    // Send headers before reading the body, so a download can start immediately.
    let stream = futures_util::stream::try_unfold(file.take(length as u64), |mut file| async move {
        let mut buffer = vec![0; 64 * 1024];
        let read = file.read(&mut buffer).await?;
        buffer.truncate(read);
        Ok::<_, std::io::Error>((read != 0).then_some((buffer, file)))
    });
    Ok(response.header(header::CONTENT_LENGTH, length).body(Body::from_stream(stream))?)
}

/// The slice a player asked for, as `bytes=from-to`. An open end means the
/// rest of the file.
fn wanted(range: &str, size: usize) -> Option<(usize, usize)> {
    let (from, to) = range.strip_prefix("bytes=")?.split_once('-')?;
    let from: usize = from.parse().ok()?;
    let to = match to.trim() {
        "" => size.checked_sub(1)?,
        end => end.parse().ok()?,
    };
    let to = to.min(size.checked_sub(1)?);
    (from <= to).then_some((from, to))
}

/// The content type of an attachment worth serving, or `None`.
///
/// Only a bare file name: anything with a separator or a leading dot is
/// refused before the disk is touched, so no name reaches outside the
/// attachments directory. Unknown file types are served as binary downloads.
fn attachment_type(name: &str) -> Option<&'static str> {
    let plain = !name.is_empty()
        && !name.starts_with('.')
        && !name.contains(['/', '\\'])
        && std::path::Path::new(name).file_name().and_then(|n| n.to_str()) == Some(name);
    if !plain {
        return None;
    }
    Some(oxroute_core::model::attachment_mime(name))
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxroute_core::{Backend, TaskItem, TaskStatus};

    #[test]
    fn agent_openapi_describes_the_registered_agent_interface() {
        let (_, schema) = agent_api();
        let operations: Vec<_> = schema["paths"].as_object().unwrap().values()
            .flat_map(|methods| methods.as_object().unwrap().values())
            .filter_map(|operation| operation["operationId"].as_str()).collect();
        for operation in ["tasks.list", "tasks.create", "tasks.update", "notes.list", "notes.add", "reviews.create", "reviews.show", "boards.show", "tags.change", "agents.create"] {
            assert!(operations.contains(&operation));
        }
        let fields = &schema["components"]["schemas"]["CreateAgentBody"]["properties"];
        assert!(fields.get("message").is_some(), "A new agent can start with its first message");
        assert_eq!(operations.len(), operations.iter().collect::<std::collections::HashSet<_>>().len());
        assert!(schema["paths"].get("/api/tasks/{id}/approve-all").is_none());
        assert!(schema["paths"].get("/api/agents/{id}/reviews/{review}/approve").is_none(), "Human approval stays outside the agent command interface; its HTTP workflow is preserved");
        let fields = &schema["components"]["schemas"]["UpdateTaskBody"]["properties"];
        assert!(fields.get("parentTaskId").is_some() && fields.get("agentId").is_some());
        assert!(fields.get("approved").is_none(), "Human sign-off is not an agent flag");
        if let Ok(path) = std::env::var("OXROUTE_SCHEMA_OUTPUT") {
            std::fs::write(path, serde_json::to_vec_pretty(&schema).unwrap()).unwrap();
        }
    }

    #[test]
    fn diff_attachments_preserve_literal_rows_and_original_message() {
        let diffs: Vec<DiffQuote> = serde_json::from_value(json!([
            {"path":"settings.txt", "text":"Quoted change\n> -old\n> +new", "rows":[
                {"text":"-old", "old":4, "next":null}, {"text":"+new", "old":null, "next":4}
            ]},
            {"path":"template.yaml", "text":"Another quote\n> +{{ value }}", "rows":[
                {"text":"+{{ value }}", "old":null, "next":8}
            ]},
            {"path":"Inbox source","text":"Source revision: 7\nSource message:\nRetain the measured source context.","rows":[{"text":"Retain the measured source context.","old":null,"next":null}],"inbox":{"id":"source-item","revision":7,"contextRevision":9,"source":"slack-inbox","label":"Source context","url":"https://example.test/source","members":[{"id":"source-item","revision":7},{"id":"earlier-item","revision":3}]}}
        ])).unwrap();
        let text = format!("{}\n\nExplain these changes.", diffs.iter().map(|quote|quote.text.as_str()).collect::<Vec<_>>().join("\n\n"));
        let detail = diff_detail(&text, &diffs).unwrap();
        let stored: Vec<DiffQuote> = serde_json::from_str(detail.strip_prefix("diff-attachments:").unwrap()).unwrap();
        assert_eq!(stored[1].rows[0].text, "+{{ value }}");
        assert_eq!(stored[0].rows[0].old, Some(4));
        assert_eq!(serde_json::to_value(&stored[2]).unwrap(),serde_json::to_value(&diffs[2]).unwrap(),"Source identities, revisions, group snapshot and visible quote survive storage");
        assert!(diff_detail("Unrelated message", &diffs).is_err());
        assert_eq!(diff_detail("Ordinary message", &[]).unwrap(), "");
        let path = std::env::temp_dir().join(oxroute_core::model::new_id("diff-store"));
        {
            let store = Store::open(&path).unwrap();
            store.add_entry("fixture", 1.0, oxroute_core::model::EntryKind::You, &text, &detail, "").unwrap();
        }
        let store = Store::open(&path).unwrap();
        let entry = &store.timeline("fixture", 10).unwrap()[0];
        assert_eq!(entry.text, text);
        assert_eq!(entry.detail, detail);
        drop(store);
        std::fs::remove_file(path).unwrap();
    }

    #[tokio::test]
    async fn human_bulk_approval_uses_native_http_and_survives_reopening() {
        let root = std::env::temp_dir().join(oxroute_core::model::new_id("task-approval-api"));
        std::fs::create_dir_all(&root).unwrap();
        let config_path = root.join("config.toml");
        std::fs::write(&config_path, "owner = 'fixture'\n").unwrap();
        let config = Config::load_from(&config_path).unwrap();
        let database = root.join("state.sqlite");
        let store = Store::open(&database).unwrap();
        for (id, parent) in [("root", ""), ("child", "root"), ("nested", "child"), ("separate", "")] {
            store.save_task(&TaskItem { id:id.into(), text:id.into(), status:TaskStatus::Done,
                parent_task_id:parent.into(), blocked_by_task_id:String::new(), agent_id:String::new(),
                position:0.0, images:vec![], created_at:1.0, updated_at:1.0 }).unwrap();
        }
        let hub = Hub::new(config, store);
        let router = Router::new().route("/api/tasks/{id}/approve-all", post(approve_task_tree)).with_state(hub.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let endpoint = format!("http://{address}/api/tasks/root/approve-all");
        let client = reqwest::Client::new();
        let tasks:Vec<TaskItem> = client.post(&endpoint).send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        assert_eq!(tasks.len(), 3);
        assert!(tasks.iter().all(|item|item.status == TaskStatus::Complete));
        assert_eq!(Store::open(&database).unwrap().task_notes().unwrap().len(), 3);
        client.post(&endpoint).send().await.unwrap().error_for_status().unwrap();
        assert_eq!(hub.store.task_notes().unwrap().len(), 3);
        assert_eq!(hub.store.tasks().unwrap().into_iter().find(|item|item.id == "separate").unwrap().status, TaskStatus::Done);
        assert_eq!(hub.turns_in_flight().await, 0, "Task sign-off never starts agent work or authorizes publication");
        server.abort();
        drop(hub);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn deferred_snapshot_preserves_tasks_and_full_history_remains_available() {
        let root = std::env::temp_dir().join(oxroute_core::model::new_id("snapshot-api"));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("config.toml");
        std::fs::write(&path, "owner = 'fixture'\n").unwrap();
        let store = Store::in_memory().unwrap();
        for id in ["storage", "network"] {
            store.save_task(&TaskItem {id:id.into(),text:id.into(),status:TaskStatus::Done,
                agent_id:String::new(),parent_task_id:String::new(),blocked_by_task_id:String::new(),
                images:vec![],position:0.0,created_at:1.0,updated_at:1.0}).unwrap();
            for index in 0..4 {
                store.save_task_note(&oxroute_core::TaskNote {id:format!("{id}-{index}"),task_id:id.into(),
                    text:format!("Observation {index}"),agent_id:String::new(),at:index as f64}).unwrap();
            }
        }
        let hub = Hub::new(Config::load_from(&path).unwrap(), store);
        let router = Router::new().route("/api/state", get(state)).route("/api/task-notes", get(task_notes)).with_state(hub);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::new();
        let mut full:serde_json::Value = client.get(format!("{url}/api/state")).send().await.unwrap().json().await.unwrap();
        let mut compact:serde_json::Value = client.get(format!("{url}/api/state")).header("x-oxroute-task-notes", "deferred").send().await.unwrap().json().await.unwrap();
        let notes:serde_json::Value = client.get(format!("{url}/api/task-notes")).send().await.unwrap().json().await.unwrap();
        assert_eq!(full["taskNotes"], notes);
        assert_eq!(notes.as_array().unwrap().len(), 8);
        assert_eq!(compact["taskNotes"], json!([]));
        assert_eq!(compact["taskNotesDeferred"], true);
        for value in [&mut full, &mut compact] { value.as_object_mut().unwrap().remove("taskNotes"); value.as_object_mut().unwrap().remove("taskNotesDeferred"); }
        assert_eq!(full, compact, "Deferring notes does not remove tasks, approvals, settings or navigation data");
        server.abort();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[derive(Default)]
    pub(super) struct ReviewHarness { pub(super) inputs: std::sync::Mutex<Vec<Vec<oxroute_core::model::TurnInput>>> }

    #[tokio::test]
    async fn idle_event_connections_send_readable_heartbeats() {
        use futures_util::StreamExt;
        let root = std::env::temp_dir().join(oxroute_core::model::new_id("events-api"));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let path = root.join("config.toml");
        tokio::fs::write(&path, "owner = 'fixture'\n").await.unwrap();
        let config = Config::load_from(&path).unwrap();
        let store = Store::open(&root.join("state.sqlite")).unwrap();
        let hub = Hub::new(config, store);
        let router = Router::new().route("/api/events", get(events)).with_state(hub);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let response = reqwest::get(format!("http://{address}/api/events")).await.unwrap();
        let mut chunks = response.bytes_stream();
        let mut body = String::new();
        tokio::time::timeout(Duration::from_secs(8), async {
            while body.matches("event: heartbeat").count() < 2 {
                body.push_str(std::str::from_utf8(&chunks.next().await.unwrap().unwrap()).unwrap());
            }
        }).await.expect("Idle connections must deliver application-visible heartbeats");
        assert!(body.contains("\"type\":\"sync\""));
        server.abort();
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    #[async_trait::async_trait]
    impl oxroute_core::agent::Harness for ReviewHarness {
        fn backend(&self) -> Backend { Backend::Codex }
        fn capabilities(&self) -> oxroute_core::agent::Capabilities { oxroute_core::agent::Capabilities { fork: false, inject: false, steer: false, resume: true } }
        fn events(&self) -> tokio::sync::broadcast::Receiver<oxroute_core::agent::HarnessEvent> { tokio::sync::broadcast::channel(16).1 }
        async fn open(&self, _: &oxroute_core::agent::SessionSpec) -> Result<String> { Ok("fixture-session".into()) }
        async fn start(&self, _: &str, inputs: Vec<oxroute_core::model::TurnInput>) -> Result<String> {
            self.inputs.lock().unwrap().push(inputs);
            Ok("fixture-turn".into())
        }
        async fn interrupt(&self, _: &str, _: &str) -> Result<()> { Ok(()) }
    }

    #[tokio::test]
    async fn saving_a_review_edit_tells_the_owning_agent_without_approving_anything() {
        let root = std::env::temp_dir().join(oxroute_core::model::new_id("review-edit-api"));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let git = |args: Vec<&str>| assert!(std::process::Command::new("git").arg("-C").arg(&root).args(args).status().unwrap().success());
        git(vec!["init", "-b", "main"]);
        git(vec!["config", "user.name", "Fixture"]);
        git(vec!["config", "user.email", "fixture@example.invalid"]);
        git(vec!["remote", "add", "origin", "https://example.invalid/proposed.git"]);
        tokio::fs::write(root.join("notes.txt"), "base\n").await.unwrap();
        git(vec!["add", "."]);
        git(vec!["commit", "-m", "Initial"]);
        git(vec!["checkout", "-b", "proposal"]);
        tokio::fs::write(root.join("notes.txt"), "proposed\n").await.unwrap();
        git(vec!["commit", "-am", "Propose"]);
        let config_path = root.join("config.toml");
        tokio::fs::write(&config_path, "owner = 'fixture'\n").await.unwrap();
        let mut config = Config::load_from(&config_path).unwrap();
        config.workspace = root.to_string_lossy().into();
        config.min_free_bytes = 0;
        config.database = root.join("state.sqlite");
        let store = Store::open(&config.database).unwrap();
        let agent_id = "edit-fixture";
        store.save_agent(&oxroute_core::Agent {
            id: agent_id.into(), name: "Edit fixture".into(), backend: Backend::Codex, model: config.default_model.clone(),
            session_id: String::new(), cwd: config.workspace.clone(), status: oxroute_core::model::AgentStatus::Complete,
            activity: String::new(), permalink: String::new(), last_activity: 0.0, updated_at: 0.0,
            stall_reason: None, stall_alerted: false, pinned: false,
        }).unwrap();
        let mut hub = Hub::new(config, store);
        hub.with_harness(Arc::new(ReviewHarness::default()));
        let router = Router::new().merge(agent_api().0)
            .route("/api/agents/{id}/reviews/{review}/edit", get(review_edit_text).post(edit_review)).with_state(hub.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::new();
        let url = format!("http://{address}/api/agents/{agent_id}/reviews");
        let review: serde_json::Value = client.post(&url).json(&json!({ "repository": root, "base": "main", "remote": "origin", "title": "Edit me", "description": "d" }))
            .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        let edit = |text: &str| client.post(format!("{url}/{}/edit", review["id"].as_str().unwrap()))
            .json(&json!({ "path": "notes.txt", "text": text, "headCommit": review["snapshot"]["headCommit"] })).send();
        let humans = || hub.store.timeline(agent_id, 50).unwrap().into_iter().filter(|entry| entry.kind == oxroute_core::model::EntryKind::You).collect::<Vec<_>>();
        assert!(humans().is_empty());
        let saved: serde_json::Value = edit("edited\n").await.unwrap().error_for_status().unwrap().json().await.unwrap();
        let told = humans();
        assert_eq!(told.len(), 1, "A saved edit reaches the owning agent");
        for expected in ["notes.txt", review["id"].as_str().unwrap(), saved["id"].as_str().unwrap(), saved["snapshot"]["headCommit"].as_str().unwrap(), "-proposed", "+edited", "not an approval"] {
            assert!(told[0].text.contains(expected), "{expected}");
        }
        assert_eq!(saved["status"], "pending");
        assert!(saved["approvedAt"].is_null());
        assert!(edit("again\n").await.unwrap().status().is_success());
        assert_eq!(humans().len(), 2, "Each saved revision is announced once");
        assert!(!edit("proposed\n").await.unwrap().status().is_success(), "An edit with no change is not saved");
        assert_eq!(humans().len(), 2, "Rejected edits tell the agent nothing");
        assert_eq!(humans().iter().map(|entry| entry.request_id.clone()).collect::<std::collections::HashSet<_>>().len(), 2);
        server.abort();
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    #[tokio::test]
    async fn local_review_http_lifecycle_never_publishes_and_persists_approval() {
        let root = std::env::temp_dir().join(oxroute_core::model::new_id("review-api"));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let command = |args: Vec<&str>| {
            let output = std::process::Command::new("git").arg("-C").arg(&root).args(args).output().unwrap();
            assert!(output.status.success());
        };
        command(vec!["init", "-b", "main"]);
        command(vec!["config", "user.name", "Fixture"]);
        command(vec!["config", "user.email", "fixture@example.invalid"]);
        command(vec!["remote", "add", "origin", "https://example.invalid/proposed.git"]);
        tokio::fs::write(root.join("settings.txt"), "original\n").await.unwrap();
        let original_image = "<svg xmlns='http://www.w3.org/2000/svg' width='8' height='8'><path fill='red' d='M0 0h8v8H0z'/></svg>";
        let proposed_image = original_image.replace("red", "blue");
        tokio::fs::write(root.join("diagram.svg"), original_image).await.unwrap();
        tokio::fs::write(root.join("removed.svg"), original_image).await.unwrap();
        tokio::fs::write(root.join("unchanged.svg"), original_image).await.unwrap();
        command(vec!["add", "."]);
        command(vec!["commit", "-m", "Initial"]);
        command(vec!["checkout", "-b", "proposal"]);
        tokio::fs::write(root.join("settings.txt"), "proposed\n").await.unwrap();
        tokio::fs::write(root.join("diagram.svg"), &proposed_image).await.unwrap();
        tokio::fs::remove_file(root.join("removed.svg")).await.unwrap();
        let image_path = "added #? λ.PNG";
        let mut large_image = vec![0; 3 * 1024 * 1024];
        large_image[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        tokio::fs::write(root.join(image_path), &large_image).await.unwrap();
        command(vec!["add", "."]);
        command(vec!["commit", "-am", "Propose"]);
        // Three-dot review comparisons use the merge base, not the base tip.
        command(vec!["checkout", "main"]);
        tokio::fs::write(root.join("diagram.svg"), original_image.replace("red", "green")).await.unwrap();
        command(vec!["commit", "-am", "Advance base independently"]);
        command(vec!["checkout", "proposal"]);
        let config_path = root.join("config.toml");
        tokio::fs::write(&config_path, "owner = 'fixture'\n").await.unwrap();
        let mut config = Config::load_from(&config_path).unwrap();
        config.workspace = root.to_string_lossy().into();
        config.artifacts = root.join("artifacts");
        config.attachments = root.join("attachments");
        config.min_free_bytes = 0;
        config.database = root.join("state.sqlite");
        let store = Store::open(&config.database).unwrap();
        let agent_id = "review-fixture";
        store.save_agent(&oxroute_core::Agent {
            id: agent_id.into(), name: "Review fixture".into(), backend: Backend::Codex, model: config.default_model.clone(),
            session_id: String::new(), cwd: config.workspace.clone(), status: oxroute_core::model::AgentStatus::Complete,
            activity: String::new(), permalink: String::new(), last_activity: 0.0, updated_at: 0.0,
            stall_reason: None, stall_alerted: false, pinned: false,
        }).unwrap();
        let mut hub = Hub::new(config, store);
        let harness = Arc::new(ReviewHarness::default());
        hub.with_harness(harness.clone());
        let router = Router::new().merge(agent_api().0)
            .route("/api/agents/{id}/reviews/{review}/image", get(review_image))
            .route("/api/agents/{id}/reviews/{review}/context", get(review_context))
            .route("/api/say", post(say)).route("/api/say-attachments", post(say_attachments))
            .route("/api/agents/{id}/reviews/{review}/approve", post(approve_review)).with_state(hub.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::new();
        let url = format!("http://{address}/api/agents/{agent_id}/reviews");
        let created = client.post(&url).json(&json!({ "repository": root, "base": "main", "remote": "origin", "title": "Proposed change", "description": "Review before publication" }))
            .send().await.unwrap();
        assert!(created.status().is_success(), "{}", created.text().await.unwrap());
        let review: serde_json::Value = created.json().await.unwrap();
        assert_eq!(review["status"], "pending");
        let id = review["id"].as_str().unwrap();
        let endpoint = format!("{url}/{id}");
        // Updating the target branch alone must not invalidate an unchanged PR diff.
        command(vec!["checkout", "main"]);
        tokio::fs::write(root.join("upstream.txt"), "Independent upstream work\n").await.unwrap();
        command(vec!["add", "upstream.txt"]);
        command(vec!["commit", "-m", "Advance target independently"]);
        let advanced_base = String::from_utf8(std::process::Command::new("git").arg("-C").arg(&root).args(["rev-parse", "main"]).output().unwrap().stdout).unwrap().trim().to_owned();
        command(vec!["checkout", "proposal"]);
        let refreshed: serde_json::Value = client.get(&endpoint).header("x-oxroute-prefetch", "1").send().await.unwrap().json().await.unwrap();
        assert_eq!(refreshed["status"], "pending", "An unchanged reviewed comparison remains approvable after upstream advances");
        assert_eq!(refreshed["snapshot"], review["snapshot"], "Eligibility checks never rewrite the saved review");
        let context = client.get(format!("{endpoint}/context")).query(&[("path","diagram.svg"),("side","after"),("start","1"),("count","20")]).send().await.unwrap();
        assert!(context.status().is_success());
        assert!(context.json::<serde_json::Value>().await.unwrap()["lines"][0].as_str().unwrap().contains("svg"));
        assert!(!client.get(format!("http://{address}/api/agents/other/reviews/{id}/context")).query(&[("path","diagram.svg"),("side","after"),("start","1"),("count","20")]).send().await.unwrap().status().is_success());
        let image_files = review["snapshot"]["files"].as_array().unwrap();
        let diagram = image_files.iter().find(|file| file["path"] == "diagram.svg").unwrap();
        assert_eq!(diagram["image"], json!({"before":true,"after":true}));
        assert!(diagram["patch"].as_str().unwrap().contains("<svg"));
        assert_eq!(image_files.iter().find(|file| file["path"] == image_path).unwrap()["image"], json!({"before":false,"after":true}));
        assert_eq!(image_files.iter().find(|file| file["path"] == "removed.svg").unwrap()["image"], json!({"before":true,"after":false}));
        for (path, side, expected) in [("diagram.svg", "before", original_image), ("diagram.svg", "after", proposed_image.as_str()), ("removed.svg", "before", original_image)] {
            let response = client.get(format!("{endpoint}/image")).query(&[("path",path),("side",side)]).send().await.unwrap();
            assert!(response.status().is_success());
            assert_eq!(response.headers()[header::CONTENT_TYPE], "image/svg+xml");
            assert!(response.headers()["content-security-policy"].to_str().unwrap().contains("sandbox"));
            assert_eq!(response.text().await.unwrap(), expected);
        }
        let response = client.get(format!("{endpoint}/image")).query(&[("path",image_path),("side","after")]).send().await.unwrap();
        assert_eq!(response.headers()[header::CONTENT_TYPE], "image/png");
        assert_eq!(response.bytes().await.unwrap().as_ref(), large_image);
        for (path, side) in [("removed.svg","after"),(image_path,"before"),("unchanged.svg","after"),("../outside.svg","after"),("diagram.svg","invalid")] {
            assert!(!client.get(format!("{endpoint}/image")).query(&[("path",path),("side",side)]).send().await.unwrap().status().is_success());
        }
        assert!(!client.get(format!("http://{address}/api/agents/other/reviews/{id}/image")).query(&[("path","diagram.svg"),("side","after")]).send().await.unwrap().status().is_success());
        let card = hub.store.timeline(agent_id, 10).unwrap();
        assert_eq!(card.len(), 1);
        assert_eq!(card[0].kind, oxroute_core::model::EntryKind::Review);
        assert_eq!(card[0].detail, id);
        // SQLite keeps identity and consent, not duplicated Git content.
        let reopened = Store::open(hub.store.path()).unwrap();
        let saved: serde_json::Value = serde_json::from_str(&reopened.get(&format!("review:{id}")).unwrap().unwrap()).unwrap();
        assert!(saved["snapshot"].get("files").is_none());
        assert_eq!(saved["snapshot"]["headCommit"], review["snapshot"]["headCommit"]);
        assert_eq!(client.get(&endpoint).send().await.unwrap().json::<serde_json::Value>().await.unwrap()["snapshot"], review["snapshot"]);
        assert!(!client.get(format!("http://{address}/api/agents/other/reviews/{id}")).send().await.unwrap().status().is_success());
        // Inherited cards remain readable, while publication consent belongs to the source review.
        let mut fork = hub.store.agent(agent_id).unwrap().unwrap();
        fork.id = "review-fork".into();
        hub.store.save_agent(&fork).unwrap();
        hub.store.copy_timeline(agent_id, &fork.id).unwrap();
        let inherited = client.get(format!("http://{address}/api/agents/{}/reviews/{id}", fork.id)).send().await.unwrap();
        assert!(inherited.status().is_success());
        assert!(inherited.headers().get("server-timing").unwrap().to_str().unwrap().starts_with("review;dur="));
        let inherited: serde_json::Value = inherited.json().await.unwrap();
        assert_eq!(inherited["snapshot"], review["snapshot"]);
        assert_eq!(inherited["agentId"], agent_id);
        assert_eq!(client.get(format!("http://{address}/api/agents/{}/reviews/{id}/image", fork.id)).query(&[("path","diagram.svg"),("side","after")]).send().await.unwrap().text().await.unwrap(), proposed_image);
        assert!(!client.post(format!("http://{address}/api/agents/{}/reviews/{id}/approve", fork.id)).send().await.unwrap().status().is_success());

        // Reading saved snapshots never schedules work, including inherited cards.
        tokio::fs::write(root.join("settings.txt"), "unreviewed work\n").await.unwrap();
        let warmed: serde_json::Value = client.get(&endpoint).header("x-oxroute-prefetch", "1").send().await.unwrap().json().await.unwrap();
        assert_eq!(warmed["status"], "stale");
        assert_eq!(warmed["staleNotified"], false);
        assert!(harness.inputs.lock().unwrap().is_empty());
        let inherited_url = format!("http://{address}/api/agents/{}/reviews/{id}", fork.id);
        let (first, second) = tokio::join!(client.get(&endpoint).send(), client.get(&inherited_url).send());
        for response in [first, second] {
            let response: serde_json::Value = response.unwrap().json().await.unwrap();
            assert_eq!(response["status"], "stale");
            assert_eq!(response["staleNotified"], false);
            assert_eq!(response["snapshot"], review["snapshot"]);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(harness.inputs.lock().unwrap().is_empty(), "Reading stale cards never starts an agent");
        assert_eq!(hub.store.timeline(agent_id, 20).unwrap().len(), card.len());
        let saved: ChangeReview = serde_json::from_str(&reopened.get(&format!("review:{id}")).unwrap().unwrap()).unwrap();
        assert!(!saved.stale_notified, "Reads do not mutate notification state");
        tokio::fs::write(root.join("settings.txt"), "proposed\n").await.unwrap();

        for _ in 0..2 {
            let approved = client.post(format!("{endpoint}/approve")).send().await.unwrap();
            assert!(approved.status().is_success(), "{}", approved.text().await.unwrap());
            assert_eq!(approved.json::<serde_json::Value>().await.unwrap()["status"], "approved");
        }
        assert_eq!(hub.store.timeline(agent_id, 10).unwrap().iter().filter(|entry| entry.kind == oxroute_core::model::EntryKind::You).count(), 1);
        let timeline = reopened.timeline(agent_id, 10).unwrap();
        let approval = timeline.iter().find(|entry| entry.kind == oxroute_core::model::EntryKind::You).unwrap();
        let metadata: serde_json::Value = serde_json::from_str(approval.detail.strip_prefix("review-approval:").unwrap()).unwrap();
        assert_eq!(metadata["id"], id);
        assert_eq!(metadata["commit"], review["snapshot"]["headCommit"]);
        assert!(approval.text.contains(review["snapshot"]["headCommit"].as_str().unwrap()));
        assert!(approval.text.contains("No merge or deployment is authorized."));
        let stored: ChangeReview = serde_json::from_str(&reopened.get(&format!("review:{id}")).unwrap().unwrap()).unwrap();
        assert!(stored.approved_at.is_some());
        tokio::fs::write(root.join("settings.txt"), "revised\n").await.unwrap();
        tokio::fs::write(root.join("diagram.svg"), "changed after review").await.unwrap();
        command(vec!["commit", "-am", "Revise"]);
        let stale = client.get(&endpoint).send().await.unwrap().json::<serde_json::Value>().await.unwrap();
        assert_eq!(stale["status"], "stale");
        assert_eq!(stale["snapshot"], review["snapshot"]);
        assert_eq!(client.get(format!("{endpoint}/image")).query(&[("path","diagram.svg"),("side","after")]).send().await.unwrap().text().await.unwrap(), proposed_image);
        assert!(!client.post(format!("{endpoint}/approve")).send().await.unwrap().status().is_success());
        let requested: serde_json::Value = client.get(&endpoint).send().await.unwrap().json().await.unwrap();
        assert_eq!(requested["staleNotified"], true, "Explicit stale approval still requests an updated review");
        let revision: serde_json::Value = client.post(&url).json(&json!({ "repository": root, "base": "main", "remote": "origin", "title": "Follow-up change", "description": "Review this revision" }))
            .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        assert_eq!(revision["snapshot"]["reviewBaseCommit"], review["snapshot"]["headCommit"]);
        assert_eq!(revision["snapshot"]["baseCommit"], advanced_base, "A new snapshot captures the current target without rewriting its predecessor");
        let changed = revision["snapshot"]["files"].as_array().unwrap();
        assert_eq!(changed.len(), 2, "Unchanged earlier PR files are omitted from the follow-up view");
        let settings = changed.iter().find(|file| file["path"] == "settings.txt").unwrap()["patch"].as_str().unwrap();
        assert!(settings.contains("-proposed") && settings.contains("+revised") && !settings.contains("-original"));
        let revision_url = format!("{url}/{}", revision["id"].as_str().unwrap());
        let full: serde_json::Value = client.get(&revision_url).query(&[("full", "true")]).send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        assert!(full["snapshot"]["files"].as_array().unwrap().len() > changed.len());
        assert_eq!(full["snapshot"]["headCommit"], revision["snapshot"]["headCommit"]);
        assert_eq!(full["status"], "pending");
        assert_eq!(client.get(format!("{revision_url}/image")).query(&[("path","diagram.svg"),("side","before")]).send().await.unwrap().text().await.unwrap(), proposed_image);
        assert_eq!(client.get(format!("{revision_url}/image")).query(&[("path","diagram.svg"),("side","before"),("full","true")]).send().await.unwrap().text().await.unwrap(), original_image);
        let accepted = &stored.snapshot;
        assert!(hub.store.last_approved_review("/another/repository", &accepted.remote_url, &accepted.branch, &accepted.base_ref).unwrap().is_none());
        assert!(hub.store.last_approved_review(&accepted.repository, "https://example.invalid/another.git", &accepted.branch, &accepted.base_ref).unwrap().is_none());
        assert!(hub.store.last_approved_review(&accepted.repository, &accepted.remote_url, "another-branch", &accepted.base_ref).unwrap().is_none());
        assert!(hub.store.last_approved_review(&accepted.repository, &accepted.remote_url, &accepted.branch, "refs/heads/another-base").unwrap().is_none());
        let diffs = json!([{ "text":"Quoted revision", "path":"settings.txt", "rows":[
            {"text":"-previous", "old":1, "next":null}, {"text":"+updated", "old":null, "next":1}
        ]}]);
        let text = "Quoted revision\n\nExplain the change.";
        for multipart in [false, true] {
            let request_id = oxroute_core::model::new_id("request");
            let request = if multipart {
                client.post(format!("http://{address}/api/say-attachments")).multipart(reqwest::multipart::Form::new()
                    .text("agent", agent_id).text("text", text).text("queued", "true").text("diffs", diffs.to_string()).text("requestId", request_id.clone()))
            } else {
                client.post(format!("http://{address}/api/say")).json(&json!({"agent":agent_id,"text":text,"queued":true,"diffs":diffs,"requestId":request_id}))
            };
            let response = request.send().await.unwrap();
            assert!(response.status().is_success(), "{}", response.text().await.unwrap());
            let entry = reopened.timeline(agent_id, 100).unwrap().into_iter().rev().find(|entry| entry.text == text).unwrap();
            assert_eq!(entry.request_id, request_id);
            assert_eq!(serde_json::from_str::<serde_json::Value>(entry.detail.strip_prefix("diff-attachments:").unwrap()).unwrap(), diffs);
        }
        tokio::fs::remove_dir_all(&root).await.unwrap();
        let starts_before_missing = harness.inputs.lock().unwrap().len();
        let saved_before_missing = reopened.get(&format!("review:{id}")).unwrap();
        let missing = client.get(&endpoint).send().await.unwrap();
        assert!(!missing.status().is_success());
        assert!(missing.text().await.unwrap().contains("worktree was removed"));
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(harness.inputs.lock().unwrap().len(), starts_before_missing, "Failed reads never schedule work");
        assert_eq!(reopened.get(&format!("review:{id}")).unwrap(), saved_before_missing);
        assert!(!client.post(format!("{endpoint}/approve")).send().await.unwrap().status().is_success());
        server.abort();
    }

    #[tokio::test]
    async fn uploads_preserve_arbitrary_bytes_without_overwriting() {
        let directory = std::env::temp_dir().join(oxroute_core::model::new_id("upload-test"));
        tokio::fs::create_dir_all(&directory).await.unwrap();
        let destination = directory.clone();
        let router = Router::new().route("/", post(move |mut form: Multipart| {
            let directory = destination.clone();
            async move {
                let field = form.next_field().await.unwrap().unwrap();
                Json(keep_file(&directory, field).await.unwrap())
            }
        })).layer(DefaultBodyLimit::max(UPLOAD_BODY_LIMIT));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::new();
        let mut paths = Vec::new();
        for bytes in [vec![0, 255, 17], (0..100 * 1024 * 1024).map(|index| index as u8).collect()] {
            let part = reqwest::multipart::Part::bytes(bytes.clone()).file_name("../payload.bin");
            let response = client.post(format!("http://{address}/"))
                .multipart(reqwest::multipart::Form::new().part("files", part))
                .send().await.unwrap();
            let path = response.json::<String>().await.unwrap();
            assert!(std::path::Path::new(&path).starts_with(&directory));
            assert_eq!(tokio::fs::read(&path).await.unwrap(), bytes);
            paths.push(path);
        }
        assert_ne!(paths[0], paths[1]);
        server.abort();
        tokio::fs::remove_dir_all(&directory).await.unwrap();
    }

    #[tokio::test]
    async fn incomplete_uploads_leave_no_partial_files() {
        let directory = std::env::temp_dir().join(oxroute_core::model::new_id("upload-test"));
        tokio::fs::create_dir_all(&directory).await.unwrap();
        let destination = directory.clone();
        let router = Router::new().route("/", post(move |mut form: Multipart| {
            let directory = destination.clone();
            async move {
                let field = form.next_field().await?.unwrap();
                Ok::<_, Failed>(Json(keep_file(&directory, field).await?))
            }
        })).layer(DefaultBodyLimit::max(1024));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::new();
        for bytes in [vec![42; 2048], vec![42; 16]] {
            // No closing boundary: both a size rejection and an interrupted upload must clean up.
            let body = [b"--upload\r\nContent-Disposition: form-data; name=\"files\"; filename=\"partial.bin\"\r\n\r\n".as_slice(), &bytes].concat();
            let response = client.post(format!("http://{address}/"))
                .header("content-type", "multipart/form-data; boundary=upload").body(body)
                .send().await.unwrap();
            assert!(!response.status().is_success());
            assert!(tokio::fs::read_dir(&directory).await.unwrap().next_entry().await.unwrap().is_none());
        }
        server.abort();
        tokio::fs::remove_dir_all(directory).await.unwrap();
    }

    fn task(id: &str, text: &str, status: TaskStatus, blocker: &str) -> TaskItem {
        TaskItem {
            id: id.into(),
            text: text.into(),
            status,
            parent_task_id: String::new(),
            blocked_by_task_id: blocker.into(),
            agent_id: String::new(),
            position: 0.0,
            images: vec![],
            created_at: 1.0,
            updated_at: 1.0,
        }
    }

    #[test]
    fn only_bare_attachment_names_are_served() {
        assert_eq!(attachment_type("web-msg_1-sketch.png"), Some("image/png"));
        assert_eq!(attachment_type("photo.JPG"), Some("image/jpeg"));
        assert_eq!(attachment_type("art_1-demo.mp4"), Some("video/mp4"));
        assert_eq!(attachment_type("art_1-demo.webm"), Some("video/webm"));
        assert_eq!(attachment_type("notes.txt"), Some("application/octet-stream"));
        assert_eq!(attachment_type("report.xlsx"), Some("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"));
        for refused in ["../config.toml", "..", ".env.png", "a/b.png", "a\\b.mp4", ""] {
            assert_eq!(attachment_type(refused), None, "{refused} was served");
        }
    }

    #[tokio::test]
    async fn artifact_files_are_served_from_the_configured_root_with_ranges() {
        let temp = std::env::temp_dir().join(oxroute_core::model::new_id("artifact-api"));
        let root = temp.join("artifacts");
        tokio::fs::create_dir_all(&root).await.unwrap();
        let image = root.join("diagram # λ.svg");
        let contents = "<svg xmlns='http://www.w3.org/2000/svg' width='8' height='8'/>";
        tokio::fs::write(&image, contents).await.unwrap();
        let response = artifact_response(&root, &image, &HeaderMap::new()).await.map_err(|e| e.0).unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "image/svg+xml");
        assert_eq!(axum::body::to_bytes(response.into_body(), 1024).await.unwrap(), contents);
        let mut headers = HeaderMap::new(); headers.insert(header::RANGE, "bytes=0-3".parse().unwrap());
        let response = artifact_response(&root, &image, &headers).await.map_err(|e| e.0).unwrap();
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(axum::body::to_bytes(response.into_body(), 1024).await.unwrap(), "<svg");
        let outside = temp.join("outside.svg");
        tokio::fs::write(&outside, contents).await.unwrap();
        std::os::unix::fs::symlink(&outside, root.join("escape.svg")).unwrap();
        for path in [&outside, &root.join("../outside.svg"), &root.join("escape.svg"), &root.join("missing.svg"), &root] {
            assert_eq!(artifact_response(&root, path, &HeaderMap::new()).await.map_err(|e| e.0).unwrap().status(), StatusCode::NOT_FOUND);
        }
        tokio::fs::remove_dir_all(temp).await.unwrap();
    }

    #[tokio::test]
    async fn downloads_send_headers_before_reading_large_files_and_preserve_ranges() {
        use futures_util::StreamExt;
        let path = std::env::temp_dir().join(oxroute_core::model::new_id("attachment"));
        let mut file = tokio::fs::File::create(&path).await.unwrap();
        let size = 1_u64 << 40;
        file.set_len(size).await.unwrap();
        file.seek(std::io::SeekFrom::Start(size - 4)).await.unwrap();
        tokio::io::AsyncWriteExt::write_all(&mut file, b"tail").await.unwrap();
        drop(file);

        let response = tokio::time::timeout(Duration::from_secs(2),
            attachment_response(&path, "application/octet-stream", &HeaderMap::new())
        ).await.unwrap().map_err(|error| error.0).unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CONTENT_LENGTH], size.to_string());
        assert_eq!(response.headers()[header::CONTENT_DISPOSITION], "attachment");
        let mut body = response.into_body().into_data_stream();
        let first = body.next().await.unwrap().unwrap();
        assert!(!first.is_empty());
        assert!(first.len() < size as usize);
        drop(body);

        let mut headers = HeaderMap::new();
        headers.insert(header::RANGE, format!("bytes={}-", size - 4).parse().unwrap());
        let response = attachment_response(&path, "video/mp4", &headers).await.map_err(|error| error.0).unwrap();
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers()[header::CONTENT_LENGTH], "4");
        assert_eq!(response.headers()[header::CONTENT_RANGE], format!("bytes {}-{}/{size}", size - 4, size - 1));
        assert!(!response.headers().contains_key(header::CONTENT_DISPOSITION));
        assert_eq!(axum::body::to_bytes(response.into_body(), 4).await.unwrap().as_ref(), b"tail");
        headers.insert(header::RANGE, format!("bytes={size}-").parse().unwrap());
        assert_eq!(attachment_response(&path, "video/mp4", &headers).await.map_err(|error| error.0).unwrap().status(), StatusCode::RANGE_NOT_SATISFIABLE);
        tokio::fs::write(&path, b"").await.unwrap();
        let response = attachment_response(&path, "application/octet-stream", &HeaderMap::new()).await.map_err(|error| error.0).unwrap();
        assert_eq!(response.headers()[header::CONTENT_LENGTH], "0");
        assert!(axum::body::to_bytes(response.into_body(), 0).await.unwrap().is_empty());
        tokio::fs::remove_file(&path).await.unwrap();
        assert_eq!(attachment_response(&path, "application/octet-stream", &HeaderMap::new()).await.map_err(|error| error.0).unwrap().status(), StatusCode::NOT_FOUND);
    }

    /// A player asks for a slice at a time, and the last one runs off the end.
    #[test]
    fn a_range_is_read_as_the_slice_it_asks_for() {
        assert_eq!(wanted("bytes=0-99", 500), Some((0, 99)));
        assert_eq!(wanted("bytes=400-", 500), Some((400, 499)));
        assert_eq!(wanted("bytes=0-999", 500), Some((0, 499)));
        assert_eq!(wanted("bytes=500-600", 500), None);
        assert_eq!(wanted("pages=1-2", 500), None);
    }

    #[tokio::test]
    async fn task_diagram_http_scope_preserves_the_all_tasks_view() {
        let root = std::env::temp_dir().join(oxroute_core::model::new_id("diagram-scope"));
        std::fs::create_dir_all(&root).unwrap();
        let config_path = root.join("config.toml");
        std::fs::write(&config_path, "owner = 'fixture'\n").unwrap();
        let store = Store::open(root.join("state.sqlite")).unwrap();
        for (id, owner) in [("Inside window", "owner,one"), ("Another window", "owner-two")] {
            let mut item = task(id, id, TaskStatus::Incomplete, ""); item.agent_id = owner.into();
            store.save_task(&item).unwrap();
        }
        let mut completed = task("settled", "Finished historical task", TaskStatus::Complete, "");
        completed.agent_id = "finished-owner".into(); store.save_task(&completed).unwrap();
        let hub = Hub::new(Config::load_from(&config_path).unwrap(), store);
        let router = Router::new().route("/api/task-diagram.svg", get(task_diagram)).with_state(hub.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let client = reqwest::Client::new(); let url = format!("http://{address}/api/task-diagram.svg");
        let all = client.get(&url).send().await.unwrap().text().await.unwrap();
        assert!(all.contains("Inside window") && all.contains("Another window"));
        assert!(!all.contains("Finished historical task"));
        assert_eq!(hub.tasks().unwrap().len(), 3, "Completed records are retained");
        let empty = client.get(&url).query(&[("agents", "[\"finished-owner\"]")]).send().await.unwrap();
        assert!(empty.status().is_success());
        assert!(!empty.text().await.unwrap().contains("Finished historical task"));
        let scoped = client.get(&url).query(&[("agents", serde_json::to_string(&vec!["owner,one"]).unwrap())]).send().await.unwrap().text().await.unwrap();
        assert!(scoped.contains("Inside window") && !scoped.contains("Another window"));
        assert!(!client.get(&url).query(&[("agents", "invalid")]).send().await.unwrap().status().is_success());
        server.abort(); std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn oxdraw_task_diagram_colors_states_and_connects_blockers() {
        let svg = render_task_diagram(&[
            task("first", "prepare data", TaskStatus::WaitingForHuman, ""),
            task("second", "run report", TaskStatus::Blocked, "first"),
        ]).unwrap();
        assert!(svg.contains("waiting for human"));
        assert!(svg.contains("blocked"));
        assert!(svg.contains("#f5ead7"));
        assert!(svg.contains("#f2dfdc"));
        assert!(svg.contains("blocks"));
        assert!(svg.contains("marker-end=\"url(#arrow-end)\""));
    }
}
