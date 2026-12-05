//! Isolated HTTP MCP and installed runtimes, driven by local deterministic providers.
use super::*;
use oxroute_core::model::{AgentStatus, TaskStatus};

fn fixture(root: &std::path::Path, listen: &str) -> Arc<Hub> {
    let config_path = root.join("config.toml");
    std::fs::write(&config_path, "owner = 'fixture'\n").unwrap();
    let mut config = Config::load_from(&config_path).unwrap();
    config.listen = listen.into();
    config.database = root.join("state.sqlite");
    config.artifacts = root.join("artifacts");
    config.attachments = root.join("attachments");
    config.slack_app_token = None;
    config.slack_bot_token = None;
    config.codex_url = "ws://127.0.0.1:1".into();
    config.codex_binary = "/nonexistent-fixture-runtime".into();
    config.claude_binary = "/nonexistent-fixture-runtime".into();
    let store = Store::open(&config.database).unwrap();
    Hub::new(config, store)
}
async fn serve_fixture(
    hub: Arc<Hub>,
    listener: tokio::net::TcpListener,
) -> tokio::task::JoinHandle<()> {
    let router = Router::new()
        .route("/api/agent-tools/{id}", post(call))
        .with_state(hub);
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() })
}
async fn mcp(url: &str, token: &str, name: &str, args: Value, identity: &str) -> Value {
    reqwest::Client::new().post(url).bearer_auth(token).json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":name,"arguments":args,"_meta":{"threadId":"retained-runtime-session","callId":identity,"x-codex-turn-metadata":{"turn_id":"retained-runtime-turn"}}}})).send().await.unwrap().error_for_status().unwrap().json().await.unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_work_runtime_restart_and_partial_delivery_recovery() {
    let root = std::env::temp_dir().join(format!("oxroute-native-work-{}", uuid_id()));
    std::fs::create_dir_all(&root).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let listen = listener.local_addr().unwrap().to_string();
    let hub = fixture(&root, &listen);
    let sender = hub.create_agent(None).unwrap();
    let mut target = hub.create_agent(None).unwrap();
    target.stall_reason = Some("stopped".into());
    target.status = AgentStatus::Complete;
    hub.store.save_agent(&target).unwrap();
    hub.store.set("focus.agent", &sender.id).unwrap();
    hub.store
        .set_agent_archived(&target.id, true, false)
        .unwrap();
    let native = hub.native_tools(&sender.id).unwrap();
    let server = serve_fixture(hub.clone(), listener).await;
    let source = hub
        .store
        .add_entry(
            &sender.id,
            1.0,
            oxroute_core::model::EntryKind::You,
            "Track the requested outcome",
            "",
            "",
        )
        .unwrap();
    let args = json!({"text":"Preserve request tracking","note":"Inspected the requested scope and retained capabilities.","delegation":{"targetId":target.id,"text":"Carry out the authorized outcome.","urgent":true},"source":{"agentId":sender.id,"requestEntryId":source.id}});
    let first = mcp(
        &native.url,
        &native.token,
        "track_and_delegate",
        args.clone(),
        "retained-intent",
    )
    .await["result"]["structuredContent"]
        .clone();
    assert_eq!(first["status"], "partial");
    assert_eq!(first["tracking"]["note"]["agentId"], sender.id);
    assert_eq!(first["tracking"]["note"]["text"], args["note"]);
    assert_eq!(hub.store.tasks().unwrap().len(), 1);
    assert_eq!(hub.store.task_notes().unwrap().len(), 1);
    let task_id = first["tracking"]["task"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    server.abort();
    let _ = server.await;
    drop(hub);

    // Reopen both persistent store and daemon routes, then use a new MCP client connection.
    let listener = tokio::net::TcpListener::bind(&listen).await.unwrap();
    let hub = fixture(&root, &listen);
    hub.store
        .set_agent_archived(&target.id, false, false)
        .unwrap();
    let server = serve_fixture(hub.clone(), listener).await;
    let second = mcp(
        &native.url,
        &native.token,
        "track_and_delegate",
        args.clone(),
        "retained-intent",
    )
    .await["result"]["structuredContent"]
        .clone();
    assert_eq!(second["operationId"], first["operationId"]);
    assert_eq!(second["tracking"], first["tracking"]);
    assert_eq!(second["status"], "queued");
    assert!(second["delivery"]["reason"]
        .as_str()
        .unwrap()
        .contains("explicitly stopped"));
    assert_eq!(hub.store.tasks().unwrap().len(), 1);
    assert_eq!(hub.store.task_notes().unwrap().len(), 1);
    assert_eq!(
        hub.store
            .agent(&target.id)
            .unwrap()
            .unwrap()
            .stall_reason
            .as_deref(),
        Some("stopped")
    );

    hub.store
        .finish_focus_message(first["operationId"].as_str().unwrap())
        .unwrap();
    let refreshed = mcp(
        &native.url,
        &native.token,
        "manage_tasks",
        json!({"action":"receipt","operationId":first["operationId"]}),
        "read-accepted-receipt",
    )
    .await;
    assert_eq!(
        refreshed["result"]["structuredContent"]["status"],
        "accepted"
    );
    let mut retry = args.clone();
    retry["operationId"] = first["operationId"].clone();
    let resumed = mcp(
        &native.url,
        &native.token,
        "track_and_delegate",
        retry.clone(),
        "new-runtime-call",
    )
    .await;
    assert_eq!(
        resumed["result"]["structuredContent"]["tracking"],
        first["tracking"]
    );
    retry["note"] = json!("Different intent must conflict.");
    let conflict = mcp(
        &native.url,
        &native.token,
        "track_and_delegate",
        retry,
        "new-runtime-call",
    )
    .await;
    assert_eq!(conflict["result"]["isError"], true);
    assert!(conflict["result"]["structuredContent"]["error"]
        .as_str()
        .unwrap()
        .contains("conflicts"));
    let mut changed = args.clone();
    changed["note"] = json!("Changed content with the same runtime invocation.");
    let runtime_conflict = mcp(
        &native.url,
        &native.token,
        "track_and_delegate",
        changed,
        "retained-intent",
    )
    .await;
    assert_eq!(runtime_conflict["result"]["isError"], true);
    assert_eq!(hub.store.tasks().unwrap().len(), 1);
    let distinct = mcp(
        &native.url,
        &native.token,
        "track_and_delegate",
        args.clone(),
        "distinct-intent",
    )
    .await;
    assert_ne!(
        distinct["result"]["structuredContent"]["operationId"],
        first["operationId"]
    );
    assert_eq!(
        hub.store.tasks().unwrap().len(),
        2,
        "identical payloads remain distinct intentions"
    );

    let concurrent_args = json!({"action":"create","text":"Retain concurrent intention","note":"Concurrent transport retries share this saved intention."});
    let concurrent = futures_util::future::join_all((0..8).map(|_| {
        mcp(
            &native.url,
            &native.token,
            "manage_tasks",
            concurrent_args.clone(),
            "same-concurrent-invocation",
        )
    }))
    .await;
    let saved = &concurrent[0]["result"]["structuredContent"];
    assert!(concurrent
        .iter()
        .all(|r| r["result"]["structuredContent"] == *saved));
    assert_eq!(hub.store.tasks().unwrap().len(), 3);
    assert_eq!(
        hub.store
            .task_notes()
            .unwrap()
            .iter()
            .filter(|n| n.text == concurrent_args["note"].as_str().unwrap())
            .count(),
        1
    );
    let update=mcp(&native.url,&native.token,"manage_tasks",json!({"action":"update","taskId":task_id,"status":"done","note":"Validated the requested outcome."}),"finish-work").await;
    assert_eq!(
        update["result"]["structuredContent"]["tracking"]["task"]["status"],
        "done"
    );
    assert_eq!(
        update["result"]["structuredContent"]["tracking"]["note"]["agentId"],
        sender.id
    );
    let forbidden = mcp(
        &native.url,
        &native.token,
        "manage_tasks",
        json!({"action":"update","taskId":task_id,"status":"complete","note":"Attempted sign-off"}),
        "human-signoff",
    )
    .await;
    assert_eq!(forbidden["result"]["isError"], true);
    assert_eq!(
        hub.store
            .tasks()
            .unwrap()
            .iter()
            .find(|t| t.id == task_id)
            .unwrap()
            .status,
        TaskStatus::Done
    );

    // Explicit reuse preserves the selected task owner, text and status.
    let mut task = hub.store.tasks().unwrap()[0].clone();
    task.id = oxroute_core::model::new_id("task");
    task.agent_id = target.id.clone();
    task.text = "Separate owned outcome".into();
    hub.store.save_task(&task).unwrap();
    let reuse=mcp(&native.url,&native.token,"track_and_delegate",json!({"taskId":task.id,"note":"Explicitly link the existing outcome.","delegation":{"targetId":target.id,"text":"Retain existing ownership."}}),"reuse-existing").await;
    assert_eq!(
        reuse["result"]["structuredContent"]["tracking"]["task"]["agentId"],
        target.id
    );
    assert_eq!(
        hub.store
            .tasks()
            .unwrap()
            .iter()
            .find(|t| t.id == task.id)
            .unwrap()
            .text,
        task.text
    );

    let edited=mcp(&native.url,&native.token,"manage_tasks",json!({"action":"update","taskId":task.id,"text":"Updated authorized outcome","note":"Explicit task editing preserves the assigned owner."}),"edit-existing-owner").await;
    assert_eq!(
        edited["result"]["structuredContent"]["tracking"]["task"]["agentId"],
        target.id
    );
    assert_eq!(
        edited["result"]["structuredContent"]["tracking"]["note"]["agentId"],
        sender.id
    );
    let unauth = reqwest::Client::new()
        .post(&native.url)
        .json(&json!({"id":1,"method":"tools/list"}))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);
    let outsider = hub.create_agent(None).unwrap();
    let outsider_native = hub.native_tools(&outsider.id).unwrap();
    let before = hub.store.tasks().unwrap().len();
    let denied=mcp(&outsider_native.url,&outsider_native.token,"track_and_delegate",json!({"text":"Forbidden agent pair","note":"Do not broaden coordination","delegation":{"targetId":target.id,"text":"unauthorized pair"}}),"denied-pair").await;
    assert_eq!(denied["result"]["isError"], true);
    assert_eq!(hub.store.tasks().unwrap().len(), before);

    // Native Claude metadata plus the harness session header supplies identity automatically.
    let note_args =
        json!({"action":"add","taskId":task_id,"text":"Verified runtime-supplied note identity."});
    let body = json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"task_notes","arguments":note_args,"_meta":{"claudecode/toolUseId":"retained-tool-invocation"}}});
    let client = reqwest::Client::new();
    let mut replies = Vec::new();
    for _ in 0..2 {
        let note: Value = client
            .post(&native.url)
            .bearer_auth(&native.token)
            .header("x-oxroute-runtime-session", "retained-claude-session")
            .json(&body)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        replies.push(note);
    }
    assert_eq!(replies[0], replies[1]);
    assert_eq!(
        replies[0]["result"]["structuredContent"]["tracking"]["note"]["agentId"],
        sender.id
    );
    let page = mcp(
        &native.url,
        &native.token,
        "task_notes",
        json!({"action":"list","taskId":task_id,"limit":1}),
        "read-notes",
    )
    .await;
    assert_eq!(
        page["result"]["structuredContent"]["records"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(page.to_string().len() < 18000);
    let saved = hub.store.task_notes().unwrap();
    assert_eq!(
        saved
            .iter()
            .filter(|n| n.text == "Verified runtime-supplied note identity.")
            .count(),
        1
    );
    eprintln!("Native work: one model call saved task + verified note + delivery receipt; durable restart retained IDs, conflict/ownership/approval/stop boundaries passed.");
    server.abort();
    let _ = server.await;
    drop(hub);
    std::fs::remove_dir_all(root).unwrap();
}
fn uuid_id() -> String {
    oxroute_core::model::new_id("fixture")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires OXROUTE_TEST_CODEX pointing to the installed runtime; uses only an isolated local provider"]
async fn native_work_installed_codex_mcp_metadata() {
    installed_runtime(
        false,
        std::env::var("OXROUTE_TEST_CODEX")
            .expect("select the installed Codex executable explicitly"),
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires OXROUTE_TEST_CLAUDE pointing to the installed runtime; uses only an isolated local provider"]
async fn native_work_installed_claude_mcp_metadata() {
    installed_runtime(
        true,
        std::env::var("OXROUTE_TEST_CLAUDE")
            .expect("select the installed Claude executable explicitly"),
    )
    .await;
}

async fn installed_runtime(claude: bool, binary: String) {
    use axum::response::IntoResponse;
    use std::sync::Mutex;
    let root = std::env::temp_dir().join(uuid_id());
    std::fs::create_dir_all(root.join("home")).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let listen = listener.local_addr().unwrap().to_string();
    let hub = fixture(&root, &listen);
    let sender = hub.create_agent(None).unwrap();
    let mut target = hub.create_agent(None).unwrap();
    target.stall_reason = Some("stopped".into());
    hub.store.save_agent(&target).unwrap();
    hub.store.set("focus.agent", &sender.id).unwrap();
    let native = hub.native_tools(&sender.id).unwrap();
    let server = serve_fixture(hub.clone(), listener).await;
    let invocation = uuid_id();
    let args = json!({"text":"Retain native work evidence","note":"Verified the saved source and authorized scope.","delegation":{"targetId":target.id,"text":"Retain the requested source boundary.","urgent":true}});
    let provider_state = Arc::new(Mutex::new((
        0usize,
        Vec::<Value>::new(),
        args,
        invocation,
        claude,
    )));
    let handler = post(
        |State(state): State<Arc<Mutex<(usize, Vec<Value>, Value, String, bool)>>>,
         Json(request): Json<Value>| async move {
            let mut state = state.lock().unwrap();
            state.0 += 1;
            state.1.push(request);
            if state.4 {
                let block = if state.0 == 1 {
                    json!({"type":"tool_use","id":state.3,"name":"mcp__oxroute_internal__track_and_delegate","input":{}})
                } else {
                    json!({"type":"text","text":""})
                };
                let delta = if state.0 == 1 {
                    json!({"type":"input_json_delta","partial_json":state.2.to_string()})
                } else {
                    json!({"type":"text_delta","text":"Saved local fixture."})
                };
                let events = [
                    (
                        "message_start",
                        json!({"type":"message_start","message":{"id":format!("fixture_message_{}",state.0),"type":"message","role":"assistant","model":"claude-sonnet-4-6","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":1}}}),
                    ),
                    (
                        "content_block_start",
                        json!({"type":"content_block_start","index":0,"content_block":block}),
                    ),
                    (
                        "content_block_delta",
                        json!({"type":"content_block_delta","index":0,"delta":delta}),
                    ),
                    (
                        "content_block_stop",
                        json!({"type":"content_block_stop","index":0}),
                    ),
                    (
                        "message_delta",
                        json!({"type":"message_delta","delta":{"stop_reason":if state.0==1{"tool_use"}else{"end_turn"},"stop_sequence":null},"usage":{"output_tokens":1}}),
                    ),
                    ("message_stop", json!({"type":"message_stop"})),
                ];
                let body = events
                    .iter()
                    .map(|(event, data)| format!("event: {event}\ndata: {data}\n\n"))
                    .collect::<String>();
                return ([(header::CONTENT_TYPE, "text/event-stream")], body).into_response();
            }
            let item = if state.0 == 1 {
                json!({"type":"function_call","id":format!("fc_{}",state.3),"call_id":state.3,"namespace":"mcp__oxroute_internal","name":"track_and_delegate","arguments":state.2.to_string()})
            } else {
                json!({"type":"message","id":"fixture_result","role":"assistant","status":"completed","content":[{"type":"output_text","text":"Saved local fixture.","annotations":[]}]})
            };
            let response = json!({"id":format!("fixture_response_{}",state.0),"object":"response","status":"completed","model":"fixture","output":[item],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}});
            let events = [
                (
                    "response.created",
                    json!({"type":"response.created","response":{"id":response["id"],"object":"response","status":"in_progress","output":[]}}),
                ),
                (
                    "response.output_item.added",
                    json!({"type":"response.output_item.added","output_index":0,"item":item}),
                ),
                (
                    "response.output_item.done",
                    json!({"type":"response.output_item.done","output_index":0,"item":item}),
                ),
                (
                    "response.completed",
                    json!({"type":"response.completed","response":response}),
                ),
            ];
            let body = events
                .iter()
                .map(|(event, data)| format!("event: {event}\ndata: {data}\n\n"))
                .collect::<String>();
            ([(header::CONTENT_TYPE, "text/event-stream")], body).into_response()
        },
    );
    let router = Router::new()
        .route("/v1/responses", handler.clone())
        .route("/v1/messages", handler)
        .route(
            "/v1/messages/count_tokens",
            post(|| async { Json(json!({"input_tokens":1})) }),
        )
        .with_state(provider_state.clone());
    let provider = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = provider.local_addr().unwrap().port();
    let provider_server = tokio::spawn(async move { axum::serve(provider, router).await.unwrap() });
    let mut command = tokio::process::Command::new(binary);
    command
        .env_clear()
        .env("PATH", std::env::var("PATH").unwrap())
        .env("HOME", &root)
        .env("CODEX_HOME", root.join("home"));
    command.current_dir(&root);
    if claude {
        command
            .env("CLAUDE_CONFIG_DIR", root.join("home"))
            .env("ANTHROPIC_BASE_URL", format!("http://127.0.0.1:{port}"))
            .env("ANTHROPIC_AUTH_TOKEN", "local-fixture")
            .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
            .env("DISABLE_TELEMETRY", "1")
            .env("DISABLE_AUTOUPDATER", "1");
        command.args(["-p","--output-format","stream-json","--verbose","--permission-mode","bypassPermissions","--model","claude-sonnet-4-6","--mcp-config",&json!({"mcpServers":{"oxroute_internal":{"type":"http","url":native.url,"headers":{"Authorization":format!("Bearer {}",native.token),"x-oxroute-runtime-session":"fixture-runtime-session"}}}}).to_string()]);
    } else {
        command.args([
            "exec",
            "--skip-git-repo-check",
            "--ephemeral",
            "-m",
            "fixture",
        ]);
        for (key, value) in [
            ("approval_policy", json!("never")),
            ("sandbox_mode", json!("danger-full-access")),
            ("model_provider", json!("fixture")),
            ("model_providers.fixture.name", json!("Local fixture")),
            (
                "model_providers.fixture.base_url",
                json!(format!("http://127.0.0.1:{port}/v1")),
            ),
            ("model_providers.fixture.wire_api", json!("responses")),
            ("model_providers.fixture.requires_openai_auth", json!(false)),
            ("mcp_servers.oxroute_internal.url", json!(native.url)),
            (
                "mcp_servers.oxroute_internal.http_headers.Authorization",
                json!(format!("Bearer {}", native.token)),
            ),
            ("features.code_mode", json!(false)),
            ("features.code_mode_only", json!(false)),
            ("features.plugins", json!(false)),
        ] {
            command.args(["-c", &format!("{key}={value}")]);
        }
    }
    if claude {
        command.arg("--");
    }
    command.arg("Run the authorized local tracking fixture once.");
    command.kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(60), command.output())
        .await
        .unwrap()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        hub.store.tasks().unwrap().len(),
        1,
        "actual runtime metadata must permit exactly one native mutation: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let notes = hub.store.task_notes().unwrap();
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].agent_id, sender.id);
    let state = provider_state.lock().unwrap();
    assert_eq!(
        state.0, 2,
        "one model tool round trip then one final response"
    );
    let second_input = state.1[1][if claude { "messages" } else { "input" }].to_string();
    assert!(
        second_input.contains("operationId")
            && second_input.contains("queued")
            && second_input.contains("tracking"),
        "model receives compact saved tracking and queue receipt"
    );
    eprintln!("Installed {}: actual authenticated MCP supplied invocation metadata automatically; one model tool round trip saved task, verified agent note and queued stopped-recipient receipt.",if claude{"Claude"}else{"Codex"});
    drop(state);
    server.abort();
    provider_server.abort();
    let _ = server.await;
    let _ = provider_server.await;
    drop(hub);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_work_receipts_bind_payload_and_preserve_declared_unicode_limits() {
    let root = std::env::temp_dir().join(uuid_id());
    std::fs::create_dir_all(&root).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let hub = fixture(&root, &listener.local_addr().unwrap().to_string());
    let mut focus = hub.create_agent(None).unwrap();
    focus.stall_reason = Some("stopped".into());
    hub.store.save_agent(&focus).unwrap();
    let mut worker = hub.create_agent(None).unwrap();
    worker.stall_reason = Some("stopped".into());
    hub.store.save_agent(&worker).unwrap();
    let other = hub.create_agent(None).unwrap();
    hub.store.set("focus.agent", &focus.id).unwrap();
    let focus_native = hub.native_tools(&focus.id).unwrap();
    let worker_native = hub.native_tools(&worker.id).unwrap();
    let other_native = hub.native_tools(&other.id).unwrap();
    let server = serve_fixture(hub.clone(), listener).await;
    let source = hub
        .store
        .add_entry(
            &focus.id,
            1.0,
            oxroute_core::model::EntryKind::You,
            "Track the supplied source",
            "",
            "",
        )
        .unwrap();
    let note = "界".repeat(4000);
    let title = "界".repeat(160);
    let text = "界".repeat(16000);
    let unicode=mcp(&focus_native.url,&focus_native.token,"track_and_delegate",json!({"text":"界".repeat(500),"note":note,"source":{"agentId":focus.id,"requestEntryId":source.id},"delegation":{"targetId":worker.id,"text":text,"title":title}}),"unicode-limits").await;
    let receipt = &unicode["result"]["structuredContent"];
    assert_eq!(unicode["result"]["isError"], false, "{unicode}");
    assert_eq!(receipt["status"], "queued");
    assert_eq!(receipt["tracking"]["note"]["text"], note);
    let context = hub
        .store
        .focus_message_context(receipt["operationId"].as_str().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(
        context["tracking"]["taskId"],
        receipt["tracking"]["task"]["id"]
    );
    assert_eq!(context["tracking"]["source"]["requestEntryId"], source.id);
    let page = mcp(
        &focus_native.url,
        &focus_native.token,
        "task_notes",
        json!({"action":"list","taskId":receipt["tracking"]["task"]["id"]}),
        "unicode-readback",
    )
    .await;
    assert_eq!(
        page["result"]["structuredContent"]["records"][0]["text"],
        note
    );
    assert!(page.to_string().len() < 65000);
    let too_long = mcp(
        &focus_native.url,
        &focus_native.token,
        "task_notes",
        json!({"action":"add","taskId":receipt["tracking"]["task"]["id"],"text":"界".repeat(4001)}),
        "unicode-over-bound",
    )
    .await;
    assert_eq!(too_long["result"]["isError"], true);

    hub.store
        .set_agent_archived(&focus.id, true, false)
        .unwrap();
    let args = json!({"text":"Retain payload ownership","note":"Track the explicit source boundary.","delegation":{"targetId":focus.id,"text":"Expected authorized handoff content."}});
    let partial = mcp(
        &worker_native.url,
        &worker_native.token,
        "track_and_delegate",
        args.clone(),
        "partial-payload",
    )
    .await;
    let id = partial["result"]["structuredContent"]["operationId"]
        .as_str()
        .unwrap();
    assert_eq!(partial["result"]["structuredContent"]["status"], "partial");
    hub.store
        .set_agent_archived(&focus.id, false, false)
        .unwrap();
    let collision = mcp(
        &other_native.url,
        &other_native.token,
        "send_agent_message",
        json!({"targetId":focus.id,"text":"Independent sender and content.","requestId":id}),
        "foreign-ledger",
    )
    .await;
    assert_eq!(collision["result"]["isError"], false);
    hub.store.finish_focus_message(id).unwrap();
    let mut resume = args;
    resume["operationId"] = json!(id);
    let resumed = mcp(
        &worker_native.url,
        &worker_native.token,
        "track_and_delegate",
        resume,
        "resume-collision",
    )
    .await;
    assert_eq!(resumed["result"]["structuredContent"]["status"], "partial");
    assert_eq!(
        resumed["result"]["structuredContent"]["delivery"]["state"],
        "not_accepted"
    );
    let read = mcp(
        &worker_native.url,
        &worker_native.token,
        "manage_tasks",
        json!({"action":"receipt","operationId":id}),
        "read-collision",
    )
    .await;
    assert_eq!(read["result"]["structuredContent"]["status"], "partial");
    assert_eq!(
        read["result"]["structuredContent"]["delivery"]["state"],
        "not_accepted"
    );
    assert_eq!(
        hub.store.focus_message_delivery(id).unwrap()["state"],
        "accepted",
        "the foreign accepted message is preserved independently"
    );
    server.abort();
    let _ = server.await;
    drop(hub);
    std::fs::remove_dir_all(root).unwrap();
}
