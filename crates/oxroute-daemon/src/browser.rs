//! One private Chromium profile per conversation, shared by the human and agent.
use crate::Failed;
use anyhow::{ensure, Context, Result};
use axum::{
    extract::{ws::{Message as ViewerMessage, WebSocket, WebSocketUpgrade}, Path, State},
    response::Response,
    http::header,
    routing::{get, post},
    Json, Router,
};
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use oxroute_core::{
    model::{new_id, Event},
    Hub,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashMap, path::PathBuf, process::Stdio, sync::Arc, time::Duration};
use tokio::{
    process::{Child, Command},
    sync::{watch, Mutex},
};
use tokio_tungstenite::{connect_async, tungstenite::Message, MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

const KEY: &str = "browser-panes";
const WIDTH: u32 = 1280;
const HEIGHT: u32 = 800;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Info {
    id: String,
    name: String,
    agent_id: String,
    human: bool,
}
#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
struct Viewport { width: u32, height: u32, #[serde(default)] generation: u64 }
impl Default for Viewport {
    fn default() -> Self { Self { width: WIDTH, height: HEIGHT, generation: 0 } }
}
#[derive(Clone, Serialize, Deserialize)]
struct Record {
    #[serde(default)]
    viewport: Viewport,
    info: Info,
    controller: String,
}
struct Live {
    viewport: Viewport,
    _child: Child,
    socket: Socket,
    browser_socket: Option<Socket>,
    sequence: u64,
    port: u16,
    target: String,
    sandbox_requested: bool,
}
#[derive(Clone, Serialize)]
struct Pointer {
    x: f64,
    y: f64,
    click: Option<Click>,
}
#[derive(Clone, Serialize)]
struct Click {
    x: f64,
    y: f64,
    sequence: u64,
    #[serde(skip)]
    at: std::time::Instant,
    age: u128,
}
struct Session {
    pointer: watch::Sender<Option<Pointer>>,
    pointer_sequence: u64,
    control_generation: String,
    held: HashMap<String, Vec<Value>>,
    record: Record,
    live: Option<Live>,
    closed: bool,
}
pub struct Browsers {
    hub: Arc<Hub>,
    sessions: Mutex<HashMap<String, Arc<Mutex<Session>>>>,
}
type BrowserState = State<Arc<Browsers>>;

pub fn routes(hub: Arc<Hub>) -> Result<(Router, Arc<Browsers>)> {
    let records: Vec<Record> = hub
        .store
        .get(KEY)?
        .map(|s| serde_json::from_str(&s))
        .transpose()?
        .unwrap_or_default();
    // Restarting never silently returns control to an agent.
    let sessions = records
        .into_iter()
        .map(|mut record| {
            record.info.human = true;
            (
                record.info.id.clone(),
                Arc::new(Mutex::new(Session {
                    record,
                    live: None,
                    closed: false,
                    pointer: watch::channel(None).0,
                    pointer_sequence: 0,
                    control_generation: new_id("browser-control"),
                    held: HashMap::new(),
                })),
            )
        })
        .collect();
    let state = Arc::new(Browsers {
        hub,
        sessions: Mutex::new(sessions),
    });
    let router = Router::new()
        .route("/api/browsers", get(list).post(create))
        .route("/api/browsers/{id}", get(info).delete(close))
        .route("/api/browsers/{id}/frame", get(frame))
        .route("/api/browsers/{id}/stream", get(stream))
        .route("/api/browsers/{id}/snapshot", get(snapshot))
        .route("/api/browsers/{id}/isolation", get(isolation))
        .route("/api/browsers/{id}/action", post(action))
        .route("/api/browsers/{id}/claim", post(claim))
        .route("/api/browsers/{id}/control", post(control))
        .with_state(state.clone());
    Ok((router, state))
}

impl Browsers {
    pub async fn shutdown(&self) {
        let sessions: Vec<_> = self.sessions.lock().await.values().cloned().collect();
        futures_util::future::join_all(sessions.into_iter().map(|session| async move {
            let mut session = session.lock().await;
            session.closed = true;
            if let Some(live) = session.live.take() {
                live.shutdown().await;
            }
        }))
        .await;
    }
    async fn session(&self, id: &str) -> Result<Arc<Mutex<Session>>> {
        self.sessions
            .lock()
            .await
            .get(id)
            .cloned()
            .context("No such browser")
    }
    async fn save(&self) -> Result<()> {
        let sessions = self.sessions.lock().await;
        let mut records = Vec::new();
        for session in sessions.values() {
            records.push(session.lock().await.record.clone());
        }
        self.hub.store.set(KEY, &serde_json::to_string(&records)?)?;
        self.hub.emit(Event::Sync);
        Ok(())
    }
    fn profile(&self, id: &str) -> PathBuf {
        PathBuf::from(&self.hub.config.database)
            .parent()
            .unwrap()
            .join("browsers")
            .join(id)
    }
}

impl Session {
    fn authorize(&self, credentials: &Credentials) -> Result<()> {
        ensure!(!self.closed, "Browser session ended");
        if !credentials.controller.is_empty() {
            return self.owner(&credentials.controller);
        }
        ensure!(
            !self.record.info.human,
            "Human has control; wait for Resume agent"
        );
        ensure!(
            !credentials.agent_id.is_empty() && credentials.agent_id == self.record.info.agent_id,
            "This browser belongs to another conversation"
        );
        Ok(())
    }
    fn owner(&self, token: &str) -> Result<()> {
        ensure!(!self.closed, "Browser session ended");
        ensure!(
            !token.is_empty() && token == self.record.controller,
            "Browser owner authorization required"
        );
        Ok(())
    }
    async fn live(&mut self, profile: PathBuf) -> Result<&mut Live> {
        ensure!(!self.closed, "Browser session ended");
        if self.live.is_none() {
            self.live = Some(Live::launch(profile, self.record.viewport).await?);
        }
        Ok(self.live.as_mut().unwrap())
    }
}

const BROWSER_NAMES: [&str; 3] = ["chromium", "chromium-browser", "google-chrome"];

fn playwright_roots() -> Vec<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
    std::env::var_os("PLAYWRIGHT_BROWSERS_PATH").map(PathBuf::from).into_iter()
        .chain([home.join(".cache/ms-playwright")]).collect()
}

/// Directory of user-installed shared libraries the browser may need.
fn browser_libs() -> PathBuf {
    std::env::var_os("OXROUTE_BROWSER_LIBS").map(PathBuf::from).unwrap_or_else(|| {
        PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".local/share/oxroute/browser-libs")
    })
}

fn missing_libs(executable: &std::path::Path, libs: &std::path::Path) -> Vec<String> {
    let out = std::process::Command::new("ldd").arg(executable).env("LD_LIBRARY_PATH", libs).output();
    let text = out.map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
    text.lines().filter(|l| l.contains("not found")).filter_map(|l| l.split_whitespace().next()).map(String::from).collect()
}

/// Explicit override, then PATH names, then the newest Playwright headless shell or Chromium.
fn find_browser(override_path: Option<std::ffi::OsString>, path: Option<std::ffi::OsString>, roots: &[PathBuf]) -> Result<PathBuf> {
    if let Some(explicit) = override_path {
        return Ok(PathBuf::from(explicit));
    }
    let on_path = std::env::split_paths(&path.unwrap_or_default())
        .flat_map(|dir| BROWSER_NAMES.map(|name| dir.join(name)))
        .find(|candidate| candidate.is_file());
    if let Some(found) = on_path {
        return Ok(found);
    }
    for (prefix, binary) in [("chromium_headless_shell-", "chrome-headless-shell-linux64/chrome-headless-shell"), ("chromium-", "chrome-linux64/chrome")] {
        for root in roots {
            let newest = std::fs::read_dir(root).into_iter().flatten().flatten()
                .filter_map(|entry| Some((entry.file_name().to_str()?.strip_prefix(prefix)?.parse::<u32>().ok()?, entry.path().join(binary))))
                .filter(|(_, exe)| exe.is_file()).max_by_key(|(revision, _)| *revision);
            if let Some((_, exe)) = newest {
                return Ok(exe);
            }
        }
    }
    anyhow::bail!("No browser found. Searched OXROUTE_BROWSER_EXECUTABLE (unset), PATH for {}, and Playwright browsers under {:?}", BROWSER_NAMES.join(", "), roots)
}

impl Live {
    async fn shutdown(mut self) {
        // Explicit shutdown is required: the daemon exits without running Drop.
        let _ = self.call("Browser.close", json!({})).await;
        if tokio::time::timeout(Duration::from_secs(3), self._child.wait())
            .await
            .is_err()
        {
            let _ = self._child.kill().await;
        }
    }
    async fn launch(profile: PathBuf, viewport: Viewport) -> Result<Self> {
        tokio::fs::create_dir_all(&profile).await?;
        let port_file = profile.join("DevToolsActivePort");
        if port_file.exists() {
            tokio::fs::remove_file(&port_file).await?;
        }
        let executable = find_browser(
            std::env::var_os("OXROUTE_BROWSER_EXECUTABLE"),
            std::env::var_os("PATH"),
            &playwright_roots(),
        )?;
        let libs = browser_libs();
        let mut command = Command::new(&executable);
        if libs.is_dir() {
            command.env("LD_LIBRARY_PATH", &libs);
        }
        let sandbox_requested = std::env::var("OXROUTE_BROWSER_SANDBOX").as_deref() != Ok("false");
        if !sandbox_requested {
            command.arg("--no-sandbox");
        }
        let mut child = command.args(["--headless=new", "--disable-blink-features=AutomationControlled", "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1", "--no-first-run", "--disable-dev-shm-usage", "--window-size=1280,800", "--restore-last-session"])
            .arg(format!("--user-data-dir={}", profile.display()))
            .arg("about:blank")
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
            .kill_on_drop(true).spawn().with_context(|| format!("Starting {}", executable.display()))?;
        let port = tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                if let Some(status) = child.try_wait()? { anyhow::bail!("Chromium {} exited ({status}); missing shared libraries (searched {}): {:?}; otherwise verify sandbox support", executable.display(), libs.display(), missing_libs(&executable, &libs)); }
                if let Ok(data) = tokio::fs::read_to_string(&port_file).await {
                    if let Some(port) = data.lines().next().and_then(|s| s.parse::<u16>().ok()) { return Ok::<_, anyhow::Error>(port); }
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }).await.context("Chromium startup timed out")??;
        let targets: Vec<Value> = reqwest::Client::new()
            .get(format!("http://127.0.0.1:{port}/json/list"))
            .send()
            .await?
            .json()
            .await?;
        let target = targets
            .iter()
            .find(|v| v["type"] == "page")
            .context("Chromium has no page")?;
        let (socket, _) = connect_async(
            target["webSocketDebuggerUrl"]
                .as_str()
                .context("Missing browser socket")?,
        )
        .await?;
        let mut live = Self {
            viewport,
            _child: child,
            socket,
            browser_socket: None,
            sequence: 0,
            port,
            target: target["id"].as_str().context("Missing page id")?.into(),
            sandbox_requested,
        };
        live.emulate().await?;
        live.call("Page.enable", json!({})).await?;
        match live.isolation().await {
            Ok(evidence)
                if sandbox_requested && !matches!(evidence.status, "verified" | "unsupported") =>
            {
                tracing::warn!(
                    ?evidence,
                    "Browser started; renderer isolation has not been verified"
                );
            }
            Ok(evidence) => tracing::info!(status = evidence.status, "Browser isolation check"),
            Err(error) => {
                tracing::warn!(%error, "Browser started; renderer isolation evidence unavailable")
            }
        }
        Ok(live)
    }
    async fn isolation(&mut self) -> Result<crate::browser_isolation::Isolation> {
        if !cfg!(target_os = "linux") {
            return Ok(crate::browser_isolation::inspect(
                self._child.id().context("Browser process ended")?,
                vec![],
                self.sandbox_requested,
            ));
        }
        if self.browser_socket.is_none() {
            let version: Value = reqwest::Client::new()
                .get(format!("http://127.0.0.1:{}/json/version", self.port))
                .timeout(Duration::from_secs(5))
                .send()
                .await?
                .json()
                .await?;
            let (browser_socket, _) = connect_async(
                version["webSocketDebuggerUrl"]
                    .as_str()
                    .context("Missing browser socket")?,
            )
            .await?;
            self.browser_socket = Some(browser_socket);
        }
        // Chromium supplies authoritative process roles. Linux zygotes rewrite
        // argv, so parsing process command lines cannot reliably identify them.
        let process_info = cdp(
            self.browser_socket.as_mut().unwrap(),
            &mut self.sequence,
            "SystemInfo.getProcessInfo",
            json!({}),
        )
        .await?;
        let processes = process_info["processInfo"]
            .as_array()
            .context("Missing browser process information")?;
        let pid = |process: &Value| {
            process["id"]
                .as_u64()
                .and_then(|pid| u32::try_from(pid).ok())
        };
        let browser_pid = processes
            .iter()
            .find(|process| process["type"] == "browser")
            .and_then(pid)
            .context("Missing browser process")?;
        let renderer_pids: Vec<_> = processes
            .iter()
            .filter(|process| process["type"] == "renderer")
            .map(|process| pid(process).context("Invalid renderer process"))
            .collect::<Result<_>>()?;
        let requested = self.sandbox_requested;
        Ok(tokio::task::spawn_blocking(move || {
            crate::browser_isolation::inspect(browser_pid, renderer_pids, requested)
        })
        .await?)
    }
    async fn select(&mut self, target: &str) -> Result<()> {
        let targets: Vec<Value> = reqwest::Client::new()
            .get(format!("http://127.0.0.1:{}/json/list", self.port))
            .send()
            .await?
            .json()
            .await?;
        let page = targets
            .iter()
            .find(|v| v["id"] == target && v["type"] == "page")
            .context("No such tab")?;
        let (socket, _) = connect_async(
            page["webSocketDebuggerUrl"]
                .as_str()
                .context("Missing tab socket")?,
        )
        .await?;
        self.socket = socket;
        self.target = target.into();
        self.emulate().await
    }
    /// Sizes the page and presents a regular Chrome identity: headless builds
    /// announce "HeadlessChrome" in the user agent and client hints, which sites
    /// and their firewalls reject.
    async fn emulate(&mut self) -> Result<()> {
        let version = self.call("Browser.getVersion", json!({})).await?;
        let user_agent = version["userAgent"].as_str().context("Missing user agent")?.replace("HeadlessChrome", "Chrome");
        let full = version["product"].as_str().and_then(|p| p.split('/').nth(1)).context("Missing browser version")?;
        let major = full.split('.').next().unwrap_or(full);
        let brands = |version: &str| json!([{"brand":"Not/A)Brand","version":"8"},{"brand":"Chromium","version":version},{"brand":"Google Chrome","version":version}]);
        self.call(
            "Emulation.setUserAgentOverride",
            json!({"userAgent":user_agent,"userAgentMetadata":{"brands":brands(major),"fullVersionList":brands(full),"platform":"Linux","platformVersion":"","architecture":"x86","model":"","mobile":false}}),
        )
        .await?;
        self.call(
            "Emulation.setDeviceMetricsOverride",
            json!({"width":self.viewport.width,"height":self.viewport.height,"deviceScaleFactor":1,"mobile":false}),
        )
        .await?;
        Ok(())
    }
    async fn metadata(&mut self) -> Result<Value> {
        let result = self.call("Target.getTargets", json!({})).await?;
        let tabs: Vec<Value> = result["targetInfos"]
            .as_array()
            .context("Missing browser tabs")?
            .iter()
            .filter(|tab| tab["type"] == "page")
            .map(|tab| json!({"id":tab["targetId"],"url":tab["url"],"title":tab["title"]}))
            .collect();
        if !tabs.iter().any(|tab| tab["id"] == self.target) {
            if let Some(target) = tabs.first().and_then(|tab| tab["id"].as_str()) {
                self.select(target).await?;
            }
        }
        Ok(json!({"target":self.target,"tabs":tabs,"width":self.viewport.width,"height":self.viewport.height}))
    }
    async fn call(&mut self, method: &str, params: Value) -> Result<Value> {
        cdp(&mut self.socket, &mut self.sequence, method, params).await
    }
}
async fn send_cdp(socket: &mut Socket, sequence: &mut u64, method: &str, params: Value) -> Result<()> {
    *sequence += 1;
    socket.send(Message::Text(json!({"id":*sequence,"method":method,"params":params}).to_string())).await?;
    Ok(())
}
async fn cdp(
    socket: &mut Socket,
    sequence: &mut u64,
    method: &str,
    params: Value,
) -> Result<Value> {
    tokio::time::timeout(Duration::from_secs(10), async {
        send_cdp(socket, sequence, method, params).await?;
        let id = *sequence;
        while let Some(message) = socket.next().await {
            let message = message?;
            if !message.is_text() {
                continue;
            }
            let response: Value = serde_json::from_str(message.to_text()?)?;
            if response["id"] != id {
                continue;
            }
            ensure!(
                response.get("error").is_none(),
                "Browser: {}",
                response["error"]
            );
            return Ok(response["result"].clone());
        }
        anyhow::bail!("Browser disconnected")
    })
    .await
    .context("Browser operation timed out")?
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Credentials {
    #[serde(default)]
    agent_id: String,
    #[serde(default)]
    controller: String,
}

async fn list(State(state): BrowserState) -> Result<Json<Vec<Info>>, Failed> {
    let sessions = state.sessions.lock().await;
    let mut result = Vec::new();
    for session in sessions.values() {
        result.push(session.lock().await.record.info.clone());
    }
    Ok(Json(result))
}
async fn info(State(state): BrowserState, Path(id): Path<String>) -> Result<Json<Value>, Failed> {
    let session = state.session(&id).await?;
    let mut session = session.lock().await;
    let mut info = serde_json::to_value(&session.record.info)?;
    let metadata = session.live(state.profile(&id)).await?.metadata().await?;
    info.as_object_mut()
        .unwrap()
        .extend(metadata.as_object().unwrap().clone());
    info["context"] = serde_json::to_value(session.context(state.profile(&id)).await?)?;
    Ok(Json(info))
}
async fn create(
    State(state): BrowserState,
    Json(body): Json<Credentials>,
) -> Result<Json<Info>, Failed> {
    (!body.agent_id.is_empty())
        .then_some(())
        .context("A browser needs a conversation")?;
    state
        .hub
        .store
        .agent(&body.agent_id)?
        .context("No such agent")?;
    let mut sessions = state.sessions.lock().await;
    for session in sessions.values() {
        let session = session.lock().await;
        if session.record.info.agent_id == body.agent_id {
            return Ok(Json(session.record.info.clone()));
        }
    }
    let info = Info {
        id: new_id("browser"),
        name: "Browser".into(),
        agent_id: body.agent_id,
        human: false,
    };
    let mut session = Session {
        record: Record {
            viewport: Viewport::default(),
            info: info.clone(),
            controller: new_id("control"),
        },
        live: None,
        closed: false,
        pointer: watch::channel(None).0,
        pointer_sequence: 0,
        control_generation: new_id("browser-control"),
        held: HashMap::new(),
    };
    session.live(state.profile(&info.id)).await?;
    sessions.insert(info.id.clone(), Arc::new(Mutex::new(session)));
    drop(sessions);
    state.save().await?;
    Ok(Json(info))
}
// Human-only adoption, following the terminal pane's controller credential model.
async fn claim(State(state): BrowserState, Path(id): Path<String>) -> Result<Json<Value>, Failed> {
    let session = state.session(&id).await?;
    let session = session.lock().await;
    Ok(Json(json!({"controller": session.record.controller})))
}
#[derive(Deserialize)]
struct Control {
    controller: String,
    human: bool,
}
async fn control(
    State(state): BrowserState,
    Path(id): Path<String>,
    Json(body): Json<Control>,
) -> Result<Json<Value>, Failed> {
    let session = state.session(&id).await?;
    let mut session = session.lock().await;
    session.owner(&body.controller)?;
    let resume = session.record.info.human && !body.human;
    session.release_inputs(None).await?;
    session.control_generation = new_id("browser-control");
    session.record.info.human = body.human;
    session.pointer.send_replace(None);
    let info = session.record.info.clone();
    let mut response = serde_json::to_value(&info)?;
    if session.live.is_some() { response["context"] = serde_json::to_value(session.context(state.profile(&id)).await?)?; }
    drop(session);
    state.save().await?;
    if resume {
        let hub = state.hub.clone();
        let agent = info.agent_id.clone();
        let receipt = new_id("browser-resume");
        tokio::spawn(async move {
            let prompt = format!("The user clicked Resume agent for browser {id}. Inspect its current state and continue the browser task already authorized. The user may have changed the page. Check control before acting; this adds no permission to publish, send messages or perform unrelated actions.");
            if let Err(error) = hub
                .wake_once(&agent, &receipt, &prompt, "Browser returned to agent")
                .await
            {
                tracing::warn!(%error, "Could not resume browser agent");
            }
        });
    }
    Ok(Json(response))
}
async fn close(
    State(state): BrowserState,
    Path(id): Path<String>,
    Json(body): Json<Credentials>,
) -> Result<Json<Value>, Failed> {
    let session = state.session(&id).await?;
    let mut session = session.lock().await;
    session.owner(&body.controller)?;
    session.closed = true;
    if let Some(live) = session.live.take() {
        live.shutdown().await;
    }
    drop(session);
    state.sessions.lock().await.remove(&id);
    state.save().await?;
    Ok(Json(json!({"ok":true})))
}
#[derive(Clone, Deserialize, Serialize, PartialEq)]
struct PageContext {
    target: String,
    document: String,
    viewport: Viewport,
    url: String,
    control: String,
}
fn frame_url(frame: &Value) -> String {
    format!("{}{}", frame["url"].as_str().unwrap_or_default(), frame["urlFragment"].as_str().unwrap_or_default())
}
impl Session {
    async fn context(&mut self, profile: PathBuf) -> Result<PageContext> {
        let control = self.control_generation.clone();
        let live = self.live(profile).await?;
        let tree = live.call("Page.getFrameTree", json!({})).await?;
        Ok(PageContext { target: live.target.clone(), viewport: live.viewport, document: tree["frameTree"]["frame"]["loaderId"].as_str().context("Missing page generation")?.to_owned(), url: frame_url(&tree["frameTree"]["frame"]), control })
    }
    async fn release_inputs(&mut self, owner: Option<&str>) -> Result<()> {
        self.release_inputs_kind(owner, false).await
    }
    async fn release_inputs_kind(&mut self, owner: Option<&str>, pointer_only: bool) -> Result<()> {
        let owners: Vec<_> = self.held.keys().filter(|key| owner.is_none_or(|owner| *key == owner)).cloned().collect();
        let mut failure = None;
        for owner in owners {
            if let Some(events) = self.held.remove(&owner) {
                if let Some(live) = self.live.as_mut() {
                    for event in events {
                        if pointer_only && event["type"] == "keyUp" {
                            self.held.entry(owner.clone()).or_default().push(event);
                            continue;
                        }
                        let method = if event["type"] == "keyUp" { "Input.dispatchKeyEvent" } else { "Input.dispatchMouseEvent" };
                        if let Err(error) = live.call(method, event.clone()).await {
                            self.held.entry(owner.clone()).or_default().push(event);
                            failure = Some(error);
                        }
                    }
                }
            }
        }
        if let Some(error) = failure { return Err(error.context("Could not release browser input")); }
        Ok(())
    }
}
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum ViewerInput {
    Authenticate { controller: String },
    Input { id: u64, context: PageContext, #[serde(flatten)] input: Input },
    Release { #[serde(default, rename="pointerOnly")] pointer_only: bool },
}
async fn viewer_input(session: &mut Session, profile: PathBuf, owner: &str, context: PageContext, input: Input) -> Result<()> {
    ensure!(session.record.info.human, "Take control before interacting");
    let current = session.context(profile.clone()).await?;
    if current != context {
        anyhow::bail!("Page changed; wait for the current view");
    }
    apply_input(session, profile, owner, input).await
}
async fn apply_input(session: &mut Session, profile: PathBuf, owner: &str, input: Input) -> Result<()> {
    let release = match &input {
        Input::KeyDown { key, code, virtual_key_code, .. } => Some(json!({"type":"keyUp","key":key,"code":code,"modifiers":0,"windowsVirtualKeyCode":virtual_key_code})),
        Input::PointerDown { x, y, button, .. } => Some(json!({"type":"mouseReleased","x":x,"y":y,"button":button,"buttons":0,"clickCount":1})),
        _ => None,
    };
    let navigation = matches!(&input, Input::Navigate { .. } | Input::NewTab | Input::SelectTab { .. } | Input::CloseTab { .. } | Input::Back | Input::Forward | Input::Reload | Input::Resize { .. });
    if navigation { session.release_inputs(None).await?; session.pointer.send_replace(None); }
    let remove = match &input {
        Input::KeyUp { code, .. } => Some(("code", code.clone())),
        Input::PointerUp { button, .. } => Some(("button", button.clone())),
        _ => None,
    };
    let pointer_position = match &input {
        Input::PointerDown { x, y, .. } | Input::PointerUp { x, y, .. } | Input::PointerMove { x, y, .. } | Input::Scroll { x, y, .. } => Some((*x, *y)),
        _ => None,
    };
    let live = session.live(profile).await?;
    perform(live, input).await?;
    session.record.viewport = live.viewport;
    if let Some((x, y)) = pointer_position {
        for event in session.held.values_mut().flatten().filter(|event| event["type"] == "mouseReleased") {
            event["x"] = json!(x); event["y"] = json!(y);
        }
    }
    let held = session.held.entry(owner.to_owned()).or_default();
    if let Some((field, value)) = remove { held.retain(|event| event[field] != value); }
    if let Some(release) = release {
        held.retain(|event| !(event["code"] == release["code"] && event["button"] == release["button"]));
        held.push(release);
    }
    Ok(())
}
// The viewer has its own CDP connection; streaming never consumes responses or
// events needed by the agent's screenshot, accessibility or input connection.
async fn stream(
    State(state): BrowserState,
    Path(id): Path<String>,
    upgrade: WebSocketUpgrade,
) -> Result<Response, Failed> {
    let session = state.session(&id).await?;
    (!session.lock().await.closed).then_some(()).context("Browser session ended")?;
    Ok(upgrade.on_upgrade(move |mut viewer| async move {
        let owner = new_id("browser-viewer");
        if let Err(error) = screencast(&mut viewer, state, session.clone(), id, &owner).await {
            let _ = viewer.send(ViewerMessage::Text(json!({"error":error.to_string()}).to_string().into())).await;
        }
        let _ = session.lock().await.release_inputs(Some(&owner)).await;
        let _ = viewer.close().await;
    }))
}

async fn screencast(
    viewer: &mut WebSocket,
    state: Arc<Browsers>,
    session: Arc<Mutex<Session>>,
    id: String,
    owner: &str,
) -> Result<()> {
    let mut authenticated = false;
    let mut document = String::new();
    let mut root_frame = String::new();
    let mut page_url = String::new();
    let mut control_generation = String::new();
    let mut viewport = Viewport::default();
    let mut pointer = session.lock().await.pointer.subscribe();
    pointer.mark_changed();
    let mut socket: Option<Socket> = None;
    let mut target = String::new();
    let mut metadata = String::new();
    let mut sequence = 0;
    let mut pending = false;
    let mut latest = None;
    // Only lightweight control/tab metadata is checked periodically. All image
    // frames come from Chromium's screencast events, including during animation.
    let mut refresh = tokio::time::interval(Duration::from_millis(500));
    refresh.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            _ = pointer.changed() => {
                refresh.reset_immediately();
                let mut current = pointer.borrow_and_update().clone();
                if let Some(click) = current.as_mut().and_then(|pointer| pointer.click.as_mut()) {
                    click.age = click.at.elapsed().as_millis();
                }
                tokio::time::timeout(Duration::from_secs(5), viewer.send(ViewerMessage::Text(json!({"cursor":current}).to_string().into()))).await??;
            }
            _ = refresh.tick() => {
                let (info, port, selected, control, dimensions) = {
                    let mut session = session.lock().await;
                    ensure!(!session.closed, "Browser session ended");
                    let mut info = serde_json::to_value(&session.record.info)?;
                    let live = session.live(state.profile(&id)).await?;
                    info.as_object_mut().unwrap().extend(live.metadata().await?.as_object().unwrap().clone());
                    let (port, selected, dimensions) = (live.port, live.target.clone(), live.viewport);
                    info["context"] = serde_json::to_value(session.context(state.profile(&id)).await?)?;
                    let control = session.control_generation.clone();
                    (info, port, selected, control, dimensions)
                };
                let next = json!({"info":info}).to_string();
                if next != metadata {
                    tokio::time::timeout(Duration::from_secs(5), viewer.send(ViewerMessage::Text(next.clone().into()))).await??;
                    metadata = next;
                }
                if selected != target || control != control_generation || viewport != dimensions {
                    let tabs: Vec<Value> = reqwest::Client::new()
                        .get(format!("http://127.0.0.1:{port}/json/list"))
                        .timeout(Duration::from_secs(5)).send().await?.json().await?;
                    let tab = tabs.iter().find(|tab| tab["id"] == selected).context("No such tab")?;
                    let (mut next, _) = connect_async(tab["webSocketDebuggerUrl"].as_str().context("Missing tab socket")?).await?;
                    cdp(&mut next, &mut sequence, "Page.enable", json!({})).await?;
                    let current = session.lock().await;
                    if current.closed || current.control_generation != control || current.live.as_ref().is_none_or(|live| live.target != selected || live.viewport != dimensions) { continue; }
                    // Foreground activation must share the action lock: an older
                    // viewer setup must never reactivate a previously selected tab.
                    cdp(&mut next, &mut sequence, "Page.bringToFront", json!({})).await?;
                    let tree = cdp(&mut next, &mut sequence, "Page.getFrameTree", json!({})).await?;
                    root_frame = tree["frameTree"]["frame"]["id"].as_str().context("Missing root frame")?.to_owned();
                    document = tree["frameTree"]["frame"]["loaderId"].as_str().context("Missing page generation")?.to_owned();
                    page_url = frame_url(&tree["frameTree"]["frame"]);
                    viewport = dimensions;
                    send_cdp(&mut next, &mut sequence, "Page.startScreencast", json!({"format":"jpeg","quality":75,"maxWidth":viewport.width,"maxHeight":viewport.height,"everyNthFrame":1})).await?;
                    socket = Some(next);
                    target = selected;
                    control_generation = control;
                    latest = None;
                    drop(current);
                }
            }
            message = viewer.recv() => {
                match message {
                    Some(Ok(ViewerMessage::Text(text))) if text == "ack" => {
                        pending = false;
                    }
                    Some(Ok(ViewerMessage::Text(text))) => {
                        let result = async {
                            let input: ViewerInput = serde_json::from_str(&text)?;
                            let mut session = session.lock().await;
                            match input {
                                ViewerInput::Authenticate { controller } => {
                                    session.owner(&controller)?;
                                    authenticated = true;
                                    Ok(json!({"authenticated":true}))
                                }
                                ViewerInput::Input { id: receipt, context, input } => {
                                    ensure!(authenticated, "Browser owner authorization required");
                                    let resized = matches!(&input, Input::Resize { .. });
                                    let result = viewer_input(&mut session, state.profile(&id), owner, context, input).await;
                                    let save = resized && result.is_ok();
                                    drop(session);
                                    if save { state.save().await?; }
                                    Ok(json!({"receipt":{"id":receipt,"error":result.err().map(|error|error.to_string())}}))
                                }
                                ViewerInput::Release { pointer_only } => {
                                    ensure!(authenticated, "Browser owner authorization required");
                                    session.release_inputs_kind(Some(owner), pointer_only).await?;
                                    Ok(json!({"released":true}))
                                }
                            }
                        }.await;
                        let reply = match result { Ok(reply) => reply, Err(error) => json!({"error":format!("{error:#}")}) };
                        tokio::time::timeout(Duration::from_secs(5), viewer.send(ViewerMessage::Text(reply.to_string().into()))).await??;
                    }
                    Some(Ok(ViewerMessage::Close(_))) | None => return Ok(()),
                    Some(Err(error)) => return Err(error.into()),
                    _ => {}
                }
            }
            message = async { socket.as_mut().unwrap().next().await }, if socket.is_some() => {
                let message = message.context("Browser stream disconnected")??;
                if !message.is_text() { continue; }
                let event: Value = serde_json::from_str(message.to_text()?)?;
                ensure!(event.get("error").is_none(), "Browser stream: {}", event["error"]);
                if event["method"] == "Page.frameNavigated" && event["params"]["frame"].get("parentId").is_none() {
                    root_frame = event["params"]["frame"]["id"].as_str().context("Missing root frame")?.to_owned();
                    document = event["params"]["frame"]["loaderId"].as_str().context("Missing page generation")?.to_owned();
                    page_url = frame_url(&event["params"]["frame"]);
                    session.lock().await.release_inputs(None).await?;
                }
                if event["method"] == "Page.navigatedWithinDocument" && event["params"]["frameId"] == root_frame {
                    page_url = event["params"]["url"].as_str().context("Missing page URL")?.to_owned();
                    session.lock().await.release_inputs(None).await?;
                    latest = None;
                    send_cdp(socket.as_mut().unwrap(), &mut sequence, "Page.stopScreencast", json!({})).await?;
                    send_cdp(socket.as_mut().unwrap(), &mut sequence, "Page.startScreencast", json!({"format":"jpeg","quality":75,"maxWidth":viewport.width,"maxHeight":viewport.height,"everyNthFrame":1})).await?;
                }
                if event["method"] != "Page.screencastFrame" { continue; }
                let frame = event["params"]["sessionId"].as_i64().context("Missing frame receipt")?;
                // Retain the newest state even if the viewer is still loading
                // its previous image; a static page might never repaint again.
                latest = Some((event["params"]["data"].as_str().context("Missing screencast image")?.to_owned(), document.clone(), page_url.clone(), control_generation.clone()));
                send_cdp(socket.as_mut().unwrap(), &mut sequence, "Page.screencastFrameAck", json!({"sessionId":frame})).await?;
            }
        }
        if !pending {
            if let Some((image, document, url, control)) = latest.take() {
                let context = PageContext { target: target.clone(), document, url, control, viewport };
                tokio::time::timeout(Duration::from_secs(5), viewer.send(ViewerMessage::Text(json!({"frame":context}).to_string().into()))).await??;
                let bytes = base64::engine::general_purpose::STANDARD.decode(image)?;
                tokio::time::timeout(Duration::from_secs(5), viewer.send(ViewerMessage::Binary(bytes.into()))).await??;
                pending = true;
            }
        }
    }
}

async fn frame(
    State(state): BrowserState,
    Path(id): Path<String>,
) -> Result<([(header::HeaderName, &'static str); 2], Vec<u8>), Failed> {
    let session = state.session(&id).await?;
    let mut session = session.lock().await;
    let result = session
        .live(state.profile(&id))
        .await?
        .call(
            "Page.captureScreenshot",
            json!({"format":"jpeg","quality":75}),
        )
        .await?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(result["data"].as_str().context("Missing browser image")?)?;
    Ok((
        [
            (header::CONTENT_TYPE, "image/jpeg"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        bytes,
    ))
}
async fn snapshot(
    State(state): BrowserState,
    Path(id): Path<String>,
) -> Result<Json<Value>, Failed> {
    let session = state.session(&id).await?;
    let mut session = session.lock().await;
    let live = session.live(state.profile(&id)).await?;
    let page = live
        .call(
            "Runtime.evaluate",
            json!({"expression":"({url:location.href,title:document.title})","returnByValue":true}),
        )
        .await?;
    let tree = live.call("Accessibility.getFullAXTree", json!({})).await?;
    let dimensions = live.viewport;
    Ok(Json(
        json!({"browser":session.record.info,"page":page["result"]["value"],"nodes":tree["nodes"],"width":dimensions.width,"height":dimensions.height}),
    ))
}
async fn isolation(
    State(state): BrowserState,
    Path(id): Path<String>,
) -> Result<Json<crate::browser_isolation::Isolation>, Failed> {
    let session = state.session(&id).await?;
    let mut session = session.lock().await;
    Ok(Json(
        session.live(state.profile(&id)).await?.isolation().await?,
    ))
}
#[derive(Deserialize)]
struct Action {
    #[serde(default)]
    context: Option<PageContext>,
    #[serde(flatten)]
    credentials: Credentials,
    #[serde(flatten)]
    input: Input,
}
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
enum Input {
    Resize { width: u32, height: u32 },
    KeyDown { key: String, code: String, #[serde(rename="virtualKeyCode")] virtual_key_code: u32, #[serde(default)] text: String, #[serde(default)] modifiers: u8, #[serde(default)] repeat: bool },
    KeyUp { key: String, code: String, #[serde(rename="virtualKeyCode")] virtual_key_code: u32, #[serde(default)] modifiers: u8 },
    PointerDown { x: f64, y: f64, button: String, buttons: u8, #[serde(default)] modifiers: u8, #[serde(rename="clickCount", default="single_click")] click_count: u8 },
    PointerUp { x: f64, y: f64, button: String, buttons: u8, #[serde(default)] modifiers: u8, #[serde(rename="clickCount", default="single_click")] click_count: u8 },
    PointerMove { x: f64, y: f64, buttons: u8, #[serde(default)] modifiers: u8 },

    NewTab,
    SelectTab {
        target: String,
    },
    CloseTab {
        target: String,
    },
    Navigate {
        url: String,
    },
    Click {
        x: f64,
        y: f64,
    },
    Move {
        x: f64,
        y: f64,
    },
    Type {
        text: String,
    },
    Key {
        key: String,
        #[serde(default)]
        modifiers: u8,
    },
    Scroll {
        #[serde(default)]
        modifiers: u8,
        x: f64,
        y: f64,
        #[serde(rename = "deltaX", default)]
        delta_x: f64,
        #[serde(rename = "deltaY")]
        delta_y: f64,
    },
    Back,
    Forward,
    Reload,
}
async fn action(
    State(state): BrowserState,
    Path(id): Path<String>,
    Json(body): Json<Action>,
) -> Result<Json<Value>, Failed> {
    let session = state.session(&id).await?;
    let mut session = session.lock().await;
    // Authorization and execution share the same lock as takeover, so no agent
    // action can execute after the human receives the takeover acknowledgement.
    session.authorize(&body.credentials)?;
    if !body.credentials.controller.is_empty() {
        session
            .record
            .info
            .human
            .then_some(())
            .context("Take control before interacting")?;
    }
    if !body.credentials.controller.is_empty() || body.context.is_some() {
        let context = body.context.context("Include the displayed page context with human input")?;
        (session.context(state.profile(&id)).await? == context).then_some(()).context("Page changed; wait for the current view")?;
    }
    let pointer = match &body.input {
        Input::Click { x, y } | Input::Move { x, y } | Input::Scroll { x, y, .. }
            if body.credentials.controller.is_empty() => Some((*x, *y, matches!(&body.input, Input::Click { .. }))),
        _ => None,
    };
    let clear_pointer = matches!(&body.input, Input::Navigate { .. } | Input::NewTab | Input::SelectTab { .. } | Input::CloseTab { .. } | Input::Back | Input::Forward | Input::Reload | Input::Resize { .. });
    if clear_pointer { session.release_inputs(None).await?; }
    let resized = matches!(&body.input, Input::Resize { .. });
    let owner = if body.credentials.controller.is_empty() { "agent" } else { "http" };
    apply_input(&mut session, state.profile(&id), owner, body.input).await?;
    if let Some((x, y, click)) = pointer {
        session.pointer_sequence += 1;
        let click = if click {
            Some(Click { x, y, sequence: session.pointer_sequence, at: std::time::Instant::now(), age: 0 })
        } else {
            session.pointer.borrow().as_ref().and_then(|pointer| pointer.click.clone())
        };
        let pointer = Pointer { x, y, click };
        session.pointer.send_replace(Some(pointer));
    } else if clear_pointer {
        session.pointer.send_replace(None);
    }
    drop(session);
    if resized { state.save().await?; }
    Ok(Json(json!({"ok":true})))
}
fn key_code(key: &str) -> u32 {
    match key {
        "Backspace" => 8, "Tab" => 9, "Enter" => 13, "Shift" => 16,
        "Control" => 17, "Alt" => 18, "Escape" => 27, " " => 32,
        "PageUp" => 33, "PageDown" => 34, "End" => 35, "Home" => 36,
        "ArrowLeft" => 37, "ArrowUp" => 38, "ArrowRight" => 39, "ArrowDown" => 40,
        "Insert" => 45, "Delete" => 46, "Meta" => 91,
        _ if key.len() == 1 => key.to_ascii_uppercase().as_bytes()[0] as u32,
        _ => key.strip_prefix('F').and_then(|n| n.parse::<u32>().ok()).filter(|n| (1..=24).contains(n)).map_or(0, |n| 111 + n),
    }
}
fn single_click() -> u8 { 1 }
async fn perform(live: &mut Live, input: Input) -> Result<()> {
    match input {
        Input::Resize { width, height } => {
            ensure!((320..=3840).contains(&width) && (200..=2160).contains(&height), "Choose a page size between 320 × 200 and 3840 × 2160");
            live.call("Emulation.setDeviceMetricsOverride", json!({"width":width,"height":height,"deviceScaleFactor":1,"mobile":false})).await?;
            live.viewport = Viewport { width, height, generation: live.viewport.generation.wrapping_add(1) };
        }
        Input::KeyDown { key, code, virtual_key_code, text, modifiers, repeat } => {
            live.call("Input.dispatchKeyEvent", json!({"type":"keyDown","key":key,"code":code,"text":text,"modifiers":modifiers,"autoRepeat":repeat,"windowsVirtualKeyCode":virtual_key_code})).await?;
        }
        Input::KeyUp { key, code, virtual_key_code, modifiers } => {
            live.call("Input.dispatchKeyEvent", json!({"type":"keyUp","key":key,"code":code,"modifiers":modifiers,"windowsVirtualKeyCode":virtual_key_code})).await?;
        }
        Input::PointerDown { x, y, button, buttons, modifiers, click_count } => {
            live.call("Input.dispatchMouseEvent", json!({"type":"mousePressed","x":x,"y":y,"button":button,"buttons":buttons,"modifiers":modifiers,"clickCount":click_count})).await?;
        }
        Input::PointerUp { x, y, button, buttons, modifiers, click_count } => {
            live.call("Input.dispatchMouseEvent", json!({"type":"mouseReleased","x":x,"y":y,"button":button,"buttons":buttons,"modifiers":modifiers,"clickCount":click_count})).await?;
        }
        Input::PointerMove { x, y, buttons, modifiers } => {
            live.call("Input.dispatchMouseEvent", json!({"type":"mouseMoved","x":x,"y":y,"buttons":buttons,"modifiers":modifiers})).await?;
        }
        Input::NewTab => {
            let result = live
                .call("Target.createTarget", json!({"url":"about:blank"}))
                .await?;
            live.select(result["targetId"].as_str().context("Missing new tab")?)
                .await?;
        }
        Input::SelectTab { target } => live.select(&target).await?,
        Input::CloseTab { target } => {
            let tabs = live.metadata().await?;
            ensure!(
                tabs["tabs"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|tab| tab["id"] == target),
                "No such tab"
            );
            ensure!(
                tabs["tabs"].as_array().unwrap().len() > 1,
                "Use End browser to close the last tab"
            );
            if target == live.target {
                let other = tabs["tabs"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|tab| tab["id"] != target)
                    .unwrap();
                live.select(other["id"].as_str().unwrap()).await?;
            }
            live.call("Target.closeTarget", json!({"targetId":target}))
                .await?;
        }
        Input::Navigate { url } => {
            let parsed = reqwest::Url::parse(&url)?;
            ensure!(
                matches!(parsed.scheme(), "http" | "https") || url == "about:blank",
                "Use an http or https URL"
            );
            let result = live.call("Page.navigate", json!({"url":url})).await?;
            ensure!(
                result.get("errorText").is_none(),
                "Navigation: {}",
                result["errorText"]
            );
        }
        Input::Click { x, y } => {
            for kind in ["mousePressed", "mouseReleased"] {
                live.call(
                    "Input.dispatchMouseEvent",
                    json!({"type":kind,"x":x,"y":y,"button":"left","clickCount":1}),
                )
                .await?;
            }
        }
        Input::Move { x, y } => {
            live.call(
                "Input.dispatchMouseEvent",
                json!({"type":"mouseMoved","x":x,"y":y}),
            )
            .await?;
        }
        Input::Type { text } => {
            live.call("Input.insertText", json!({"text":text})).await?;
        }
        Input::Key { key, modifiers } => {
            let code = key_code(&key);
            for kind in ["keyDown", "keyUp"] {
                live.call("Input.dispatchKeyEvent", json!({"type":kind,"key":key,"windowsVirtualKeyCode":code,"modifiers":modifiers,"text":if key == "Enter" { "\r" } else { "" }})).await?;
            }
        }
        Input::Scroll {
            modifiers,
            x,
            y,
            delta_x,
            delta_y,
        } => {
            live.call(
                "Input.dispatchMouseEvent",
                json!({"type":"mouseWheel","x":x,"y":y,"deltaX":delta_x,"deltaY":delta_y,"modifiers":modifiers}),
            )
            .await?;
        }
        Input::Back | Input::Forward => {
            let history = live.call("Page.getNavigationHistory", json!({})).await?;
            let index = history["currentIndex"].as_i64().unwrap_or(0)
                + if matches!(input, Input::Back) { -1 } else { 1 };
            if let Some(entry) = index
                .try_into()
                .ok()
                .and_then(|i: usize| history["entries"].get(i))
            {
                live.call(
                    "Page.navigateToHistoryEntry",
                    json!({"entryId":entry["id"]}),
                )
                .await?;
            }
        }
        Input::Reload => {
            live.call("Page.reload", json!({})).await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod discovery {
    use super::*;
    use std::fs;

    fn exe(path: &std::path::Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "").unwrap();
    }

    #[test]
    fn search_order_is_override_then_path_then_newest_playwright() {
        let root = std::env::temp_dir().join(new_id("browser-discovery"));
        let (bin, pw) = (root.join("bin"), root.join("pw"));
        let roots = [pw.clone()];
        assert!(find_browser(None, None, &roots).unwrap_err().to_string().contains("No browser found"));
        for revision in [1200, 1255, 999] {
            exe(&pw.join(format!("chromium-{revision}/chrome-linux64/chrome")));
        }
        assert!(find_browser(None, None, &roots).unwrap().ends_with("chromium-1255/chrome-linux64/chrome"));
        exe(&pw.join("chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell"));
        assert!(find_browser(None, None, &roots).unwrap().to_str().unwrap().contains("headless_shell-1243"));
        exe(&bin.join("google-chrome"));
        assert_eq!(find_browser(None, Some(bin.clone().into()), &roots).unwrap(), bin.join("google-chrome"));
        exe(&bin.join("chromium"));
        assert_eq!(find_browser(None, Some(bin.clone().into()), &roots).unwrap(), bin.join("chromium"));
        assert_eq!(find_browser(Some("/x/chrome".into()), Some(bin.into()), &roots).unwrap(), PathBuf::from("/x/chrome"));
        fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{io::{AsyncReadExt, AsyncWriteExt}, net::TcpListener};

    #[tokio::test]
    async fn browser_reports_no_headless_or_automation_markers() {
        let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", server.local_addr().unwrap());
        let request = tokio::spawn(async move {
            let (mut stream, _) = server.accept().await.unwrap();
            let mut buffer = vec![0; 8192];
            let n = stream.read(&mut buffer).await.unwrap();
            let body = "<title>ok</title>";
            stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
            String::from_utf8_lossy(&buffer[..n]).to_lowercase()
        });
        let profile = std::env::temp_dir().join(format!("oxroute-headless-markers-{}", std::process::id()));
        let mut live = Live::launch(profile.clone(), Viewport::default()).await.unwrap();
        live.call("Page.navigate", json!({"url": url})).await.unwrap();
        let sent = request.await.unwrap();
        tokio::time::sleep(Duration::from_secs(1)).await;
        let page = live.call("Runtime.evaluate", json!({"expression":"JSON.stringify({webdriver:navigator.webdriver,agent:navigator.userAgent,brands:navigator.userAgentData.brands.map(b=>b.brand)})","returnByValue":true})).await.unwrap();
        live.shutdown().await;
        let _ = std::fs::remove_dir_all(profile);
        let page = page["result"]["value"].as_str().unwrap().to_lowercase();
        assert!(page.contains("\"webdriver\":false"), "{page}");
        assert!(!page.contains("headless"), "{page}");
        assert!(!sent.contains("headless"), "{sent}");
    }
}
