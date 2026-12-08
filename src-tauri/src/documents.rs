use crate::{
    file_io,
    structures::{self, Structure, StructureFormat},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::{
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager, ipc::{InvokeBody, Request, Response}};
use tauri_plugin_fs::FsExt;
use uuid::Uuid;

#[derive(Serialize)]
pub struct OpenedStructure {
    path: PathBuf,
    format: StructureFormat,
    project: Structure,
}

#[derive(Serialize)]
pub struct SavedStructure {
    path: PathBuf,
    format: StructureFormat,
    bytes: usize,
}

#[derive(Serialize)]
pub struct SavedReplay {
    path: PathBuf,
    bytes: usize,
}

#[derive(Serialize)]
pub struct SavedProject {
    path: PathBuf,
    format: &'static str,
    bytes: usize,
}

fn project_path(path: &Path) -> Result<(), String> {
    if !path.is_absolute() { return Err("Provide an absolute .builder path.".into()); }
    if !path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("builder")) {
        return Err("Choose a .builder project file.".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn read_project_chunk(path: PathBuf, offset: u64) -> Result<Response, String> {
    project_path(&path)?;
    file_io(move || read_project_bytes(&path, offset).map(Response::new)).await
}

fn read_project_bytes(path: &Path, offset: u64) -> Result<Vec<u8>, String> {
    const CHUNK_BYTES: u64 = 1024 * 1024;
    let mut file = File::open(path).map_err(|error| error.to_string())?;
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    if !metadata.is_file() || offset > metadata.len() {
        return Err("The project file is invalid or changed during loading.".into());
    }
    let mut bytes = Vec::with_capacity((metadata.len() - offset).min(CHUNK_BYTES) as usize);
    file.seek(SeekFrom::Start(offset)).and_then(|_| file.take(CHUNK_BYTES).read_to_end(&mut bytes))
        .map_err(|error| error.to_string())?;
    Ok(bytes)
}

fn structure_format(path: &Path) -> Result<StructureFormat, String> {
    if !path.is_absolute() {
        return Err("Provide an absolute path on the machine running Builder MCP.".into());
    }
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("nbt") => Ok(StructureFormat::Nbt),
        Some("litematic") => Ok(StructureFormat::Litematic),
        Some("mcstructure") => Ok(StructureFormat::Mcstructure),
        _ => Err("Choose a .nbt, .litematic, or .mcstructure file.".into()),
    }
}

pub fn write_document(path: &Path, bytes: &[u8], overwrite: bool) -> Result<(), String> {
    let parent = path.parent().ok_or("Invalid save path.")?;
    let mut staged = tempfile::NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
    staged
        .write_all(bytes)
        .and_then(|_| staged.as_file().sync_all())
        .map_err(|error| error.to_string())?;
    let saved = if overwrite {
        staged.persist(path)
    } else {
        staged.persist_noclobber(path)
    };
    saved.map(|_| ()).map_err(|error| {
        if !overwrite && error.error.kind() == io::ErrorKind::AlreadyExists {
            "The destination already exists. Set overwrite to true to replace it.".into()
        } else {
            error.to_string()
        }
    })
}

#[tauri::command]
pub async fn save_document(app: AppHandle, path: PathBuf, data: String) -> Result<(), String> {
    if !path.is_absolute() || !app.fs_scope().is_allowed(&path) {
        return Err("请通过保存对话框选择文件。".into());
    }
    file_io(move || {
        let bytes = STANDARD.decode(data).map_err(|error| error.to_string())?;
        write_document(&path, &bytes, true)
    })
    .await
}

#[tauri::command]
pub async fn read_structure_file(path: PathBuf) -> Result<OpenedStructure, String> {
    let format = structure_format(&path)?;
    file_io(move || {
        let mut file = File::open(&path).map_err(|error| error.to_string())?;
        if !file.metadata().map_err(|error| error.to_string())?.is_file() {
            return Err("The structure path must point to a file.".into());
        }
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).map_err(|error| error.to_string())?;
        let name = path.file_stem().unwrap_or_default().to_string_lossy();
        let project = structures::decode(&bytes, format, &name)?;
        Ok(OpenedStructure {
            path,
            format,
            project,
        })
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StructureSaveOptions {
    path: Option<PathBuf>,
    format: StructureFormat,
    overwrite: bool,
    preserve_origin: bool,
}

#[derive(Deserialize)]
struct ReplaySaveOptions {
    path: Option<PathBuf>,
    overwrite: bool,
}

#[derive(Deserialize)]
struct ProjectSaveOptions {
    path: Option<PathBuf>,
    overwrite: bool,
}

#[tauri::command]
pub async fn save_project_file(app: AppHandle, request: Request<'_>) -> Result<SavedProject, String> {
    let (ProjectSaveOptions { path, overwrite }, bytes) = binary_save_request(request)?;
    let generate_path = path.is_none();
    let path = match path {
        Some(path) => path,
        None => app.path().app_data_dir().map_err(|error| error.to_string())?
            .join("exports").join(format!("build-{}.builder", Uuid::new_v4())),
    };
    project_path(&path)?;
    file_io(move || {
        if bytes.is_empty() { return Err("The project file is empty.".into()); }
        if generate_path {
            fs::create_dir_all(path.parent().ok_or("Invalid save path.")?).map_err(|error| error.to_string())?;
        }
        write_document(&path, &bytes, overwrite && !generate_path)?;
        Ok(SavedProject { path, format: "builder", bytes: bytes.len() })
    }).await
}

fn binary_save_request<T: DeserializeOwned>(request: Request<'_>) -> Result<(T, Vec<u8>), String> {
    let header = request.headers().get("x-builder-save-options").ok_or("Missing save options.")?;
    let options = STANDARD.decode(header.as_bytes()).map_err(|error| error.to_string())?;
    let options = serde_json::from_slice(&options).map_err(|error| error.to_string())?;
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        // Tauri falls back to a JSON byte array if custom-protocol IPC is blocked.
        InvokeBody::Json(value) => Vec::<u8>::deserialize(value).map_err(|error| error.to_string())?,
    };
    Ok((options, bytes))
}

#[tauri::command]
pub async fn save_structure_file(app: AppHandle, request: Request<'_>) -> Result<SavedStructure, String> {
    let (StructureSaveOptions { path, format, overwrite, preserve_origin }, payload) = binary_save_request(request)?;
    let generate_path = path.is_none();
    let path = match path {
        Some(path) if structure_format(&path)? == format => path,
        Some(_) => {
            return Err("The file extension must match the selected structure format.".into());
        }
        None => app
            .path()
            .app_data_dir()
            .map_err(|error| error.to_string())?
            .join("exports")
            .join(format!("build-{}.{}", Uuid::new_v4(), format.extension())),
    };
    file_io(move || {
        let project = structures::unpack(&payload)?;
        drop(payload);
        let bytes = structures::encode(&project, format, preserve_origin)?;
        if generate_path {
            fs::create_dir_all(path.parent().ok_or("Invalid save path.")?)
                .map_err(|error| error.to_string())?;
        }
        write_document(&path, &bytes, overwrite && !generate_path)?;
        Ok(SavedStructure {
            path,
            format,
            bytes: bytes.len(),
        })
    })
    .await
}

#[tauri::command]
pub async fn save_replay_file(app: AppHandle, request: Request<'_>) -> Result<SavedReplay, String> {
    let (ReplaySaveOptions { path, overwrite }, bytes) = binary_save_request(request)?;
    let generate_path = path.is_none();
    let path = match path {
        Some(path)
            if path.is_absolute()
                && path
                    .extension()
                    .is_some_and(|extension| extension.eq_ignore_ascii_case("webm")) =>
        {
            path
        }
        Some(_) => return Err("Provide an absolute .webm destination path.".into()),
        None => app
            .path()
            .app_data_dir()
            .map_err(|error| error.to_string())?
            .join("exports")
            .join(format!("replay-{}.webm", Uuid::new_v4())),
    };
    file_io(move || {
        if !bytes.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
            return Err("The replay encoder returned invalid WebM data.".into());
        }
        if generate_path {
            fs::create_dir_all(path.parent().ok_or("Invalid save path.")?)
                .map_err(|error| error.to_string())?;
        }
        write_document(&path, &bytes, overwrite && !generate_path)?;
        Ok(SavedReplay {
            path,
            bytes: bytes.len(),
        })
    })
    .await
}
