mod assets;
mod documents;
mod mcp;
mod minecraft_languages;
mod packs;
mod skill;
mod structures;

use assets::AssetStore;
use minecraft_languages::MinecraftLanguages;
use packs::{PackInfo, PackStore};
use std::path::PathBuf;
use tauri::{Manager, State, ipc::Response};

async fn file_io<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn list_resource_packs(store: State<'_, PackStore>) -> Result<Vec<PackInfo>, String> {
    let store = store.inner().clone();
    file_io(move || store.list()).await
}

#[tauri::command]
async fn list_resource_pack_archives(path: PathBuf) -> Result<Vec<PathBuf>, String> {
    file_io(move || packs::list_archives(&path)).await
}

#[tauri::command]
async fn set_resource_pack_order(
    store: State<'_, PackStore>,
    ids: Vec<String>,
) -> Result<(), String> {
    let store = store.inner().clone();
    file_io(move || store.set_order(&ids)).await
}

#[tauri::command]
async fn import_resource_pack(
    store: State<'_, PackStore>,
    path: PathBuf,
) -> Result<PackInfo, String> {
    let store = store.inner().clone();
    file_io(move || store.import(&path)).await
}

#[tauri::command]
async fn read_resource_pack(store: State<'_, PackStore>, id: String) -> Result<Response, String> {
    let store = store.inner().clone();
    file_io(move || store.bytes(&id)).await.map(Response::new)
}

#[tauri::command]
async fn remove_resource_pack(store: State<'_, PackStore>, id: String) -> Result<(), String> {
    let store = store.inner().clone();
    file_io(move || store.remove(&id)).await
}

/// Unpacks the skill the app ships with, so an agent can read it from disk.
fn install_skill() -> Option<skill::SkillDir> {
    match skill::SkillDir::install() {
        Ok(skill) => Some(skill),
        Err(error) => {
            eprintln!("无法解压内置技能：{error}");
            None
        }
    }
}

/// The directory of the unpacked skill, as the editor hands it to an agent.
fn skill_directory(state: &Option<skill::SkillDir>) -> Option<String> {
    state
        .as_ref()
        .map(|skill| skill.path().to_string_lossy().into_owned())
}

#[tauri::command]
fn mcp_skill_dir(state: State<'_, Option<skill::SkillDir>>) -> Option<String> {
    skill_directory(state.inner())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }));
    let app = builder
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let data = app.path().app_data_dir()?;
            // The skill the app ships with is unpacked next to the running app
            // and removed from disk when the app exits.
            app.manage(install_skill());
            app.manage(documents::ProjectSaveSessions::default());
            app.manage(AssetStore::new(data.join("architectural-assets")));
            app.manage(PackStore::new(data.join("resource-packs")));
            app.manage(MinecraftLanguages::new(
                data.join("minecraft-languages"),
                app.path().home_dir().ok(),
                app.path().data_dir().ok(),
            ));
            app.manage(mcp::start(app.handle().clone(), data.join("mcp.json")));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_resource_packs,
            list_resource_pack_archives,
            set_resource_pack_order,
            import_resource_pack,
            read_resource_pack,
            remove_resource_pack,
            assets::list_library_assets,
            assets::save_library_asset,
            assets::delete_library_asset,
            assets::read_asset_file,
            assets::write_asset_file,
            minecraft_languages::minecraft_translations,
            documents::save_document,
            documents::read_structure_file,
            documents::read_project_chunk,
            documents::begin_project_save,
            documents::write_project_chunk,
            documents::finish_project_save,
            documents::abort_project_save,
            documents::save_project_file,
            documents::save_structure_file,
            documents::save_replay_file,
            mcp::mcp_ready,
            mcp::configure_mcp,
            mcp::mcp_reply,
            mcp_skill_dir
        ])
        .build(tauri::generate_context!())
        .expect("error while building Builder MCP");
    app.run(|handle, event| {
        if let tauri::RunEvent::Exit = event {
            // The unpacked skill leaves the disk with the app.
            if let Some(skill) = handle.try_state::<Option<skill::SkillDir>>()
                && let Some(skill) = skill.as_ref()
            {
                skill.remove();
            }
        }
    });
}
