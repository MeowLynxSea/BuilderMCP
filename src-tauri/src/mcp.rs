use rmcp::{
    ErrorData, RoleServer, ServerHandler,
    model::{
        CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, ListToolsResult,
        PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool,
    },
    service::RequestContext,
    transport::streamable_http_server::{
        StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fs,
    net::{Ipv4Addr, TcpListener},
    num::NonZeroU16,
    path::PathBuf,
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter, State};
use tokio::sync::oneshot;
use uuid::Uuid;

const DEFAULT_PORT: u16 = 38741;
type Reply = Result<Value, String>;
type Limits = BTreeMap<String, u32>;

#[derive(Deserialize)]
struct LimitSetting {
    default: u32,
    min: u32,
    max: u32,
    schema: Option<[String; 3]>,
}

static LIMIT_SETTINGS: LazyLock<BTreeMap<String, LimitSetting>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../src/mcp-limits.json")).expect("MCP limit settings")
});

fn default_limits() -> Limits {
    LIMIT_SETTINGS
        .iter()
        .map(|(key, setting)| (key.clone(), setting.default))
        .collect()
}

fn update_limits(limits: &mut Limits, update: Limits) -> Result<(), String> {
    for (key, value) in &update {
        let setting = LIMIT_SETTINGS
            .get(key)
            .ok_or_else(|| format!("未知的 MCP 限制项：{key}"))?;
        if !(setting.min..=setting.max).contains(value) {
            return Err(format!(
                "{key} 必须在 {} 至 {} 之间。",
                setting.min, setting.max
            ));
        }
    }
    // Keep the configured step budget so it is restored when the ceiling is raised.
    // Tool schemas and the editor clamp the effective budget for each call.
    limits.extend(update);
    Ok(())
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Access {
    Disabled,
    ReadOnly,
    ReadWrite,
}

impl Access {
    fn permits(self, tool: &Tool) -> bool {
        match self {
            Self::Disabled => false,
            Self::ReadOnly => {
                tool.annotations
                    .as_ref()
                    .and_then(|hints| hints.read_only_hint)
                    == Some(true)
            }
            Self::ReadWrite => true,
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
struct Preferences {
    port: NonZeroU16,
    access: Access,
    #[serde(default)]
    limits: Limits,
}

impl Default for Preferences {
    fn default() -> Self {
        let port = std::env::var("BUILDER_MCP_PORT")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(NonZeroU16::new(DEFAULT_PORT).unwrap());
        Self {
            port,
            access: Access::ReadWrite,
            limits: default_limits(),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsUpdate {
    port: Option<NonZeroU16>,
    access: Option<Access>,
    allow_pack_import: Option<bool>,
    limits: Option<Limits>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatus {
    url: String,
    error: Option<String>,
    port: NonZeroU16,
    access: Access,
    allow_pack_import: bool,
    limits: Limits,
}

struct ListenerState {
    preferences: Preferences,
    allow_pack_import: bool,
    stop: Option<oneshot::Sender<()>>,
    generation: u64,
    error: Option<String>,
}

impl ListenerState {
    fn status(&self) -> McpStatus {
        let Preferences {
            port,
            access,
            limits,
        } = &self.preferences;
        McpStatus {
            url: format!("http://127.0.0.1:{port}/mcp"),
            error: self.error.clone(),
            port: *port,
            access: *access,
            allow_pack_import: self.allow_pack_import,
            limits: limits.clone(),
        }
    }

    fn tool_error(&self, tool: &Tool) -> Option<&'static str> {
        if !self.preferences.access.permits(tool) {
            return Some(match self.preferences.access {
                Access::Disabled => "MCP access is disabled in the editor’s settings.",
                _ => "This tool requires read/write MCP access. The editor is in read-only mode.",
            });
        }
        if tool.name == "import_resource_pack" && !self.allow_pack_import {
            return Some(
                "Resource pack import is disabled. Enable it in the editor’s MCP settings.",
            );
        }
        None
    }
}

pub struct Bridge {
    app: AppHandle,
    ready: AtomicBool,
    pending: Mutex<HashMap<Uuid, oneshot::Sender<Reply>>>,
    listener: Mutex<ListenerState>,
    sessions: Arc<LocalSessionManager>,
    config: PathBuf,
    tools: Vec<Tool>,
}

struct Pending<'a> {
    bridge: &'a Bridge,
    id: Uuid,
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        self.bridge.pending.lock().unwrap().remove(&self.id);
    }
}

impl Bridge {
    async fn request(&self, name: &str, arguments: Value) -> Reply {
        if !self.ready.load(Ordering::Acquire) {
            return Err(
                "The editor is still starting. Try again once the viewport is ready.".into(),
            );
        }
        let limits = self.listener.lock().unwrap().preferences.limits.clone();
        let timeout = limits[if name == "import_resource_pack" {
            "packTimeoutSeconds"
        } else {
            "timeoutSeconds"
        }];
        let id = Uuid::new_v4();
        let (send, recv) = oneshot::channel();
        {
            let mut pending = self.pending.lock().unwrap();
            if pending.len() >= limits["pendingRequests"] as usize {
                return Err("Too many requests are waiting for the editor.".into());
            }
            pending.insert(id, send);
        }
        let _pending = Pending { bridge: self, id };
        self.app
            .emit_to(
                "main",
                "builder-mcp-request",
                json!({ "id": id.to_string(), "name": name, "arguments": arguments, "limits": limits }),
            )
            .map_err(|error| error.to_string())?;
        tokio::time::timeout(Duration::from_secs(timeout.into()), recv)
            .await
            .map_err(|_| format!("The editor did not respond within {timeout} seconds."))?
            .map_err(|_| "The editor closed before responding.")?
    }
}

#[derive(Clone)]
struct McpServer {
    bridge: Arc<Bridge>,
}

impl ServerHandler for McpServer {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_instructions("Use the available tools to inspect or edit the active Minecraft project. Coordinates are integer [x, y, z] Minecraft cells. Start from get_scene and search_palette. BuilderMCP organizes architectural generation into three tiers: Primitives ({ op, ... } such as walls, roofs, arches, surfaces and arrays), parametric Components ({ component, ... } composed of primitives), and Assemblies ({ assembly, ... } composed of components/primitives or captured reusable voxel resources). Use list_build_steps for primitive steps and procedure syntax, list_assets to inspect built-in, global library and project components/assemblies, and manage_assets to define, capture, copy, import, export or delete reusable assets. For anything larger than a few blocks, build it with build: one procedure of ordered steps, checked as a whole before it is written as one undoable change. A material given as a { block: weight } mix is drawn per cell, so a wall, floor or ground of mixed blocks comes out speckled and blotchy instead of clean: give a single block for a plain surface, and keep a mix for accents or for blocks that are clearly different from each other. Named steps, components and assemblies form a hierarchical building model: get_model reads them (including tree/tier views), build(only) rebuilds a part, edit_model(update) re-parameterizes or moves a placed component/assembly in place, and edit_model(remove) removes a part or whole subtree cleanly. analyze reports on the result as text: counts, ASCII plans, sections and elevations, enclosed rooms and headroom. Use render_block_states for block previews and capture_screenshot to inspect the live viewport. Block edits are undoable in the editor.")
    }

    fn get_tool(&self, name: &str) -> Option<Tool> {
        self.bridge
            .tools
            .iter()
            .find(|tool| tool.name == name)
            .cloned()
    }

    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        let state = self.bridge.listener.lock().unwrap();
        let Preferences { access, limits, .. } = &state.preferences;
        Ok(ListToolsResult::with_all_items(
            self.bridge
                .tools
                .iter()
                .filter(|tool| access.permits(tool))
                .map(|tool| tool_with_limits(tool.clone(), limits))
                .collect(),
        ))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let name = request.name.as_ref();
        let Some(tool) = self.get_tool(name) else {
            return Err(ErrorData::invalid_params(
                format!("Unknown tool: {name}"),
                None,
            ));
        };
        if let Some(error) = self.bridge.listener.lock().unwrap().tool_error(&tool) {
            return Ok(CallToolResult::error(vec![ContentBlock::text(error)]).into());
        }
        let args = Value::Object(request.arguments.unwrap_or_default());
        let reply = self.bridge.request(name, args).await;
        let result = match (name, reply) {
            ("capture_screenshot", Ok(value)) => match value.get("data").and_then(Value::as_str) {
                Some(data) => Ok(CallToolResult::success(vec![ContentBlock::image(
                    data,
                    "image/png",
                )])),
                None => Err("The viewport returned no PNG data.".into()),
            },
            ("render_block_states", Ok(value)) => value
                .as_array()
                .filter(|images| !images.is_empty())
                .ok_or_else(|| "The preview renderer returned no images.".to_owned())
                .and_then(|images| {
                    images
                        .iter()
                        .map(|image| {
                            image
                                .as_str()
                                .map(|data| ContentBlock::image(data, "image/png"))
                                .ok_or_else(|| {
                                    "The preview renderer returned invalid PNG data.".to_owned()
                                })
                        })
                        .collect::<Result<Vec<_>, _>>()
                })
                .map(CallToolResult::success),
            ("analyze", Ok(value)) => match value.get("report").and_then(Value::as_str) {
                // A report is laid out as text for reading, so it goes out as it is rather than as JSON.
                Some(report) => Ok(CallToolResult::success(vec![ContentBlock::text(report)])),
                None => Err("The editor returned no report.".into()),
            },
            (_, reply) => reply.map(CallToolResult::structured),
        };
        Ok(result
            .unwrap_or_else(|error| CallToolResult::error(vec![ContentBlock::text(error)]))
            .into())
    }
}

fn tool_with_limits(mut tool: Tool, limits: &Limits) -> Tool {
    for (key, setting) in LIMIT_SETTINGS.iter() {
        if let Some([name, field, keyword]) = &setting.schema
            // The tool names of a schema entry are a list, so one limit can hold several tools.
            && name
                .split(',')
                .any(|wanted| wanted.trim() == tool.name.as_ref())
        {
            let schema = Arc::make_mut(&mut tool.input_schema);
            let property = &mut schema.get_mut("properties").expect("MCP tool properties")[field];
            let value = limits[key];
            property[keyword] = json!(value);
            if keyword == "maximum"
                && let Some(default) = property["default"].as_u64()
            {
                property["default"] = json!(default.min(value.into()));
            }
            if keyword == "default"
                && let Some(maximum) = property["maximum"].as_u64()
            {
                property["default"] = json!(u64::from(value).min(maximum));
            }
        }
    }
    tool
}

fn load_tools() -> Vec<Tool> {
    let specification: Value =
        serde_json::from_str(include_str!("../../src/mcp-tools.json")).expect("MCP tool JSON");
    specification["tools"]
        .as_array()
        .expect("MCP tool list")
        .iter()
        .map(|item| {
            let mut item = item.clone();
            // Each tool carries only the definitions its own schema cites.
            let mut cited = BTreeSet::new();
            cite_definitions(&item["inputSchema"], &mut cited);
            let mut definitions = serde_json::Map::new();
            for name in cited {
                let definition = specification["$defs"]
                    .get(&name)
                    .unwrap_or_else(|| panic!("MCP tool definition {name}"));
                definitions.insert(name, definition.clone());
            }
            item["inputSchema"]["$defs"] = Value::Object(definitions);
            serde_json::from_value(item).expect("MCP tool definition")
        })
        .collect()
}

/// Collects the names under "#/$defs/" that a schema cites, directly or inside nested schemas.
fn cite_definitions(value: &Value, cited: &mut BTreeSet<String>) {
    match value {
        Value::String(text) => {
            if let Some(name) = text.strip_prefix("#/$defs/") {
                cited.insert(name.to_owned());
            }
        }
        Value::Array(items) => items.iter().for_each(|item| cite_definitions(item, cited)),
        Value::Object(map) => map.values().for_each(|item| cite_definitions(item, cited)),
        _ => {}
    }
}

fn bind(port: NonZeroU16) -> Result<tokio::net::TcpListener, String> {
    let runtime = tauri::async_runtime::handle();
    let _guard = runtime.inner().enter();
    TcpListener::bind((Ipv4Addr::LOCALHOST, port.get()))
        .and_then(|listener| {
            listener.set_nonblocking(true)?;
            tokio::net::TcpListener::from_std(listener)
        })
        .map_err(|error| format!("无法监听本机端口 {port}。{error}"))
}

fn serve(bridge: &Arc<Bridge>, state: &mut ListenerState, listener: tokio::net::TcpListener) {
    let (stop, stopped) = oneshot::channel();
    // Replacing the sender shuts down the previous listener after the new one has bound.
    state.stop = Some(stop);
    state.error = None;
    state.generation += 1;
    let generation = state.generation;
    let bridge = bridge.clone();
    tauri::async_runtime::spawn(async move {
        let server = McpServer {
            bridge: bridge.clone(),
        };
        let config = StreamableHttpServerConfig::default()
            .enforce_origin_validation()
            .with_json_response(true);
        let service =
            StreamableHttpService::new(move || Ok(server.clone()), bridge.sessions.clone(), config);
        let request_bridge = bridge.clone();
        let route = axum::routing::any(move |request: axum::extract::Request| {
            let request_mib =
                request_bridge.listener.lock().unwrap().preferences.limits["requestMiB"];
            let mut service = service.clone();
            service.config.max_request_body_bytes = request_mib as usize * 1024 * 1024;
            async move { service.handle(request).await }
        });
        let result = axum::serve(listener, axum::Router::new().route("/mcp", route))
            .with_graceful_shutdown(async {
                let _ = stopped.await;
            })
            .await;
        let mut state = bridge.listener.lock().unwrap();
        if state.generation == generation {
            state.stop = None;
            state.error = result.err().map(|error| error.to_string());
        }
    });
}

pub fn start(app: AppHandle, config: PathBuf) -> Arc<Bridge> {
    let mut preferences: Preferences = fs::File::open(&config)
        .ok()
        .and_then(|file| serde_json::from_reader(file).ok())
        .unwrap_or_default();
    let saved_limits = std::mem::replace(&mut preferences.limits, default_limits());
    let _ = update_limits(&mut preferences.limits, saved_limits);
    let mut sessions = LocalSessionManager::default();
    sessions.session_config.keep_alive = None;
    let bridge = Arc::new(Bridge {
        app,
        sessions: Arc::new(sessions),
        ready: AtomicBool::new(false),
        pending: Mutex::new(HashMap::new()),
        listener: Mutex::new(ListenerState {
            preferences,
            allow_pack_import: false,
            stop: None,
            generation: 0,
            error: None,
        }),
        config,
        tools: load_tools(),
    });
    {
        let mut state = bridge.listener.lock().unwrap();
        match bind(state.preferences.port) {
            Ok(listener) => serve(&bridge, &mut state, listener),
            Err(error) => state.error = Some(error),
        }
    }
    bridge
}

#[tauri::command]
pub fn mcp_ready(state: State<'_, Arc<Bridge>>) -> McpStatus {
    state.ready.store(true, Ordering::Release);
    state.listener.lock().unwrap().status()
}

#[tauri::command]
pub async fn configure_mcp(
    state: State<'_, Arc<Bridge>>,
    update: SettingsUpdate,
) -> Result<McpStatus, String> {
    let bridge = state.inner().clone();
    crate::file_io(move || {
        let mut state = bridge.listener.lock().unwrap();
        let port = update.port.unwrap_or(state.preferences.port);
        let access = update.access.unwrap_or(state.preferences.access);
        let listener =
            if update.port.is_some() && (port != state.preferences.port || state.stop.is_none()) {
                Some(bind(port)?)
            } else {
                None
            };
        if update.port.is_some() || update.access.is_some() || update.limits.is_some() {
            let mut limits = state.preferences.limits.clone();
            if let Some(update) = update.limits {
                update_limits(&mut limits, update)?;
            }
            let preferences = Preferences {
                port,
                access,
                limits,
            };
            let bytes = serde_json::to_vec(&preferences).map_err(|error| error.to_string())?;
            let parent = bridge.config.parent().ok_or("无效的 MCP 配置路径。")?;
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            crate::documents::write_document(&bridge.config, &bytes, true)?;
            state.preferences = preferences;
        }
        state.allow_pack_import = access == Access::ReadWrite
            && update.allow_pack_import.unwrap_or(state.allow_pack_import);
        if let Some(listener) = listener {
            serve(&bridge, &mut state, listener);
        }
        Ok(state.status())
    })
    .await
}

#[tauri::command]
pub fn mcp_reply(
    state: State<'_, Arc<Bridge>>,
    id: String,
    value: Option<Value>,
    error: Option<String>,
) -> Result<(), String> {
    let id = Uuid::parse_str(&id).map_err(|error| error.to_string())?;
    if let Some(sender) = state.pending.lock().unwrap().remove(&id) {
        let _ = sender.send(match error {
            Some(error) => Err(error),
            None => Ok(value.unwrap_or(Value::Null)),
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limit_preferences_accept_legacy_settings_and_publish_custom_schema() {
        let mut legacy: Preferences =
            serde_json::from_value(json!({"port": 38742, "access": "read_only"})).unwrap();
        let mut limits = default_limits();
        update_limits(&mut limits, std::mem::take(&mut legacy.limits)).unwrap();
        assert_eq!(limits["timeoutSeconds"], 120);
        assert_eq!(limits["packTimeoutSeconds"], 300);
        update_limits(&mut limits, Limits::from([("listBlocks".into(), 2)])).unwrap();
        assert!(update_limits(&mut limits, Limits::from([("listBlocks".into(), 0)])).is_err());
        let preferences = Preferences { limits, ..legacy };
        let saved = serde_json::to_vec(&preferences).unwrap();
        let restored: Preferences = serde_json::from_slice(&saved).unwrap();
        assert_eq!(restored.port.get(), 38742);
        assert_eq!(restored.limits["listBlocks"], 2);

        let tool = load_tools()
            .into_iter()
            .find(|tool| tool.name == "list_blocks")
            .unwrap();
        let tool = tool_with_limits(tool, &restored.limits);
        let limit = &tool.input_schema["properties"]["limit"];
        assert_eq!(limit["maximum"], 2);
        assert_eq!(limit["default"], 2);
    }

    #[test]
    fn lowering_the_step_ceiling_keeps_the_configured_budget() {
        let mut preferences = Preferences::default();
        update_limits(
            &mut preferences.limits,
            Limits::from([("buildSteps".into(), 1875)]),
        )
        .unwrap();
        update_limits(
            &mut preferences.limits,
            Limits::from([("buildStepCeiling".into(), 100)]),
        )
        .unwrap();
        let saved = serde_json::to_vec(&preferences).unwrap();
        let mut restored: Preferences = serde_json::from_slice(&saved).unwrap();
        assert_eq!(restored.limits["buildSteps"], 1875);

        let tools = load_tools();
        for (ceiling, default) in [(100, 100), (20_000, 1875)] {
            update_limits(
                &mut restored.limits,
                Limits::from([("buildStepCeiling".into(), ceiling)]),
            )
            .unwrap();
            for name in ["build", "edit_model"] {
                let tool = tools.iter().find(|tool| tool.name == name).unwrap();
                let tool = tool_with_limits(tool.clone(), &restored.limits);
                let steps = &tool.input_schema["properties"]["max_steps"];
                assert_eq!(steps["maximum"], ceiling, "{name}");
                assert_eq!(steps["default"], default, "{name}");
            }
        }
    }

    #[test]
    fn access_modes_follow_read_only_annotations_and_pack_import_requires_consent() {
        let tools = load_tools();
        let mut allowed: Vec<_> = tools
            .iter()
            .filter(|tool| Access::ReadOnly.permits(tool))
            .map(|tool| tool.name.as_ref())
            .collect();
        allowed.sort_unstable();
        assert_eq!(
            allowed,
            [
                "analyze",
                "capture_screenshot",
                "compare_project_versions",
                "copy_selection",
                "get_model",
                "get_replay_export",
                "get_scene",
                "list_assets",
                "list_blocks",
                "list_build_steps",
                "list_project_versions",
                "render_block_states",
                "review_project_merge",
                "search_palette",
                "select_box",
                "set_camera"
            ]
        );
        assert!(tools.iter().all(|tool| !Access::Disabled.permits(tool)));

        let import = tools
            .iter()
            .find(|tool| tool.name == "import_resource_pack")
            .unwrap();
        let mut state = ListenerState {
            preferences: Preferences::default(),
            allow_pack_import: false,
            stop: None,
            generation: 0,
            error: None,
        };
        assert!(
            state
                .tool_error(import)
                .unwrap()
                .contains("Resource pack import")
        );
        state.allow_pack_import = true;
        assert!(state.tool_error(import).is_none());
        state.preferences.access = Access::ReadOnly;
        assert!(state.tool_error(import).unwrap().contains("read-only"));
    }

    #[test]
    fn every_tool_declares_its_annotations() {
        for tool in load_tools() {
            let name = tool.name.as_ref();
            let hints = tool
                .annotations
                .as_ref()
                .unwrap_or_else(|| panic!("{name} declares no annotations"));
            assert!(
                hints.read_only_hint.is_some(),
                "{name} declares no readOnlyHint"
            );
            assert!(
                hints.destructive_hint.is_some(),
                "{name} declares no destructiveHint"
            );
            assert!(
                hints.idempotent_hint.is_some(),
                "{name} declares no idempotentHint"
            );
            assert_eq!(hints.open_world_hint, Some(false), "{name} opens the world");
            if hints.read_only_hint == Some(true) {
                assert_eq!(
                    hints.destructive_hint,
                    Some(false),
                    "{name} reads only but is marked destructive"
                );
                assert_eq!(
                    hints.idempotent_hint,
                    Some(true),
                    "{name} reads only but is not marked idempotent"
                );
            }
        }
    }

    #[test]
    fn every_tool_carries_just_the_definitions_its_schema_cites() {
        let tools = load_tools();
        let mut cited = BTreeSet::new();
        for tool in &tools {
            let schema = &tool.input_schema;
            cited.clear();
            schema
                .values()
                .for_each(|value| cite_definitions(value, &mut cited));
            let definitions = schema.get("$defs").and_then(Value::as_object);
            let carried: BTreeSet<String> =
                definitions.expect("definitions").keys().cloned().collect();
            assert_eq!(carried, cited, "{}", tool.name);
            assert!(definitions.unwrap().values().all(Value::is_object));
        }
        let carried = |tool: &Tool| {
            let mut names: Vec<String> = tool
                .input_schema
                .get("$defs")
                .and_then(Value::as_object)
                .expect("definitions")
                .keys()
                .cloned()
                .collect();
            names.sort_unstable();
            names
        };
        let tools = load_tools();
        let set_blocks = tools.iter().find(|tool| tool.name == "set_blocks").unwrap();
        assert_eq!(carried(set_blocks), ["blockEntity", "cell", "state"]);
        let build = tools.iter().find(|tool| tool.name == "build").unwrap();
        assert_eq!(carried(build), ["cell"]);
    }

    #[test]
    fn a_conflicting_port_fails_to_bind_and_can_be_retried() {
        let occupied = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = NonZeroU16::new(occupied.local_addr().unwrap().port()).unwrap();
        assert!(bind(port).is_err());
        drop(occupied);
        assert_eq!(bind(port).unwrap().local_addr().unwrap().port(), port.get());
        assert!(serde_json::from_value::<SettingsUpdate>(json!({ "port": 0 })).is_err());
        assert!(serde_json::from_value::<SettingsUpdate>(json!({ "port": 65_536 })).is_err());
    }
}
