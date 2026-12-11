use crate::{
    file_io,
    structures::{self, StructureFormat},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use flate2::{Compression, write::GzEncoder};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{self, BufWriter, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tauri::{
    AppHandle, Manager, State,
    ipc::{InvokeBody, Request, Response},
};
use tauri_plugin_fs::FsExt;
use tempfile::NamedTempFile;
use uuid::Uuid;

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

struct ActiveProjectSave {
    path: PathBuf,
    overwrite: bool,
    generate_path: bool,
    bytes: usize,
    writer: BufWriter<NamedTempFile>,
}

#[derive(Clone, Default)]
pub struct ProjectSaveSessions {
    inner: Arc<Mutex<HashMap<String, ActiveProjectSave>>>,
}

fn project_path(path: &Path) -> Result<(), String> {
    if !path.is_absolute() {
        return Err("Provide an absolute .builder path.".into());
    }
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("builder"))
    {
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
    const CHUNK_BYTES: u64 = 16 * 1024 * 1024;
    let mut file = File::open(path).map_err(|error| error.to_string())?;
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    if !metadata.is_file() || offset > metadata.len() {
        return Err("The project file is invalid or changed during loading.".into());
    }
    let mut bytes = Vec::with_capacity((metadata.len() - offset).min(CHUNK_BYTES) as usize);
    file.seek(SeekFrom::Start(offset))
        .and_then(|_| file.take(CHUNK_BYTES).read_to_end(&mut bytes))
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
        Some("schem") => Ok(StructureFormat::Schem),
        Some("mcstructure") => Ok(StructureFormat::Mcstructure),
        _ => Err("Unrecognized structure file extension.".into()),
    }
}

fn persist_staged(staged: NamedTempFile, path: &Path, overwrite: bool) -> Result<(), String> {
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

pub fn write_document(path: &Path, bytes: &[u8], overwrite: bool) -> Result<(), String> {
    let parent = path.parent().ok_or("Invalid save path.")?;
    let mut staged = NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
    staged
        .write_all(bytes)
        .and_then(|_| staged.flush())
        .map_err(|error| error.to_string())?;
    persist_staged(staged, path, overwrite)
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
pub async fn read_structure_file(path: PathBuf) -> Result<Response, String> {
    let format = structure_format(&path)?;
    if format == StructureFormat::Schem {
        return Err(".schem is supported for export only.".into());
    }
    file_io(move || {
        let mut file = File::open(&path).map_err(|error| error.to_string())?;
        if !file.metadata().map_err(|error| error.to_string())?.is_file() {
            return Err("The structure path must point to a file.".into());
        }
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)
            .map_err(|error| error.to_string())?;
        let name = path.file_stem().unwrap_or_default().to_string_lossy();
        let project = structures::decode(&bytes, format, &name)?;
        structures::pack_opened(&path, format, &project).map(Response::new)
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
    #[serde(default)]
    encoded: bool,
    #[serde(default)]
    raw_nbt: bool,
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
pub async fn begin_project_save(
    app: AppHandle,
    sessions: State<'_, ProjectSaveSessions>,
    path: Option<PathBuf>,
    overwrite: bool,
) -> Result<String, String> {
    let generate_path = path.is_none();
    let path = match path {
        Some(path) => path,
        None => app
            .path()
            .app_data_dir()
            .map_err(|error| error.to_string())?
            .join("exports")
            .join(format!("build-{}.builder", Uuid::new_v4())),
    };
    project_path(&path)?;
    let sessions = sessions.inner().clone();
    file_io(move || {
        let parent = path.parent().ok_or("Invalid save path.")?;
        if generate_path {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        let staged = NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
        let id = Uuid::new_v4().to_string();
        let writer = BufWriter::with_capacity(4 * 1024 * 1024, staged);
        sessions.inner.lock().unwrap().insert(
            id.clone(),
            ActiveProjectSave {
                path,
                overwrite,
                generate_path,
                bytes: 0,
                writer,
            },
        );
        Ok(id)
    })
    .await
}

#[tauri::command]
pub async fn write_project_chunk(
    sessions: State<'_, ProjectSaveSessions>,
    request: Request<'_>,
) -> Result<(), String> {
    let id = request
        .headers()
        .get("x-builder-save-session")
        .ok_or("Missing save session.")?
        .to_str()
        .map_err(|error| error.to_string())?
        .to_string();
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        InvokeBody::Json(value) => Vec::<u8>::deserialize(value).map_err(|error| error.to_string())?,
    };
    let sessions = sessions.inner().clone();
    file_io(move || {
        let mut map = sessions.inner.lock().unwrap();
        let active = map.get_mut(&id).ok_or("Save session not found.")?;
        active
            .writer
            .write_all(&bytes)
            .map_err(|error| error.to_string())?;
        active.bytes += bytes.len();
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn finish_project_save(
    sessions: State<'_, ProjectSaveSessions>,
    id: String,
) -> Result<SavedProject, String> {
    let sessions = sessions.inner().clone();
    file_io(move || {
        let active = sessions
            .inner
            .lock()
            .unwrap()
            .remove(&id)
            .ok_or("Save session not found.")?;
        if active.bytes == 0 {
            return Err("The project file is empty.".into());
        }
        let staged = active
            .writer
            .into_inner()
            .map_err(|error| error.into_error().to_string())?;
        persist_staged(staged, &active.path, active.overwrite && !active.generate_path)?;
        Ok(SavedProject {
            path: active.path,
            format: "builder",
            bytes: active.bytes,
        })
    })
    .await
}

#[tauri::command]
pub async fn abort_project_save(
    sessions: State<'_, ProjectSaveSessions>,
    id: String,
) -> Result<(), String> {
    sessions.inner.lock().unwrap().remove(&id);
    Ok(())
}

#[tauri::command]
pub async fn save_project_file(
    app: AppHandle,
    request: Request<'_>,
) -> Result<SavedProject, String> {
    let (ProjectSaveOptions { path, overwrite }, bytes) = binary_save_request(request)?;
    let generate_path = path.is_none();
    let path = match path {
        Some(path) => path,
        None => app
            .path()
            .app_data_dir()
            .map_err(|error| error.to_string())?
            .join("exports")
            .join(format!("build-{}.builder", Uuid::new_v4())),
    };
    project_path(&path)?;
    file_io(move || {
        if bytes.is_empty() {
            return Err("The project file is empty.".into());
        }
        if generate_path {
            fs::create_dir_all(path.parent().ok_or("Invalid save path.")?)
                .map_err(|error| error.to_string())?;
        }
        write_document(&path, &bytes, overwrite && !generate_path)?;
        Ok(SavedProject {
            path,
            format: "builder",
            bytes: bytes.len(),
        })
    })
    .await
}

fn binary_save_request<T: DeserializeOwned>(request: Request<'_>) -> Result<(T, Vec<u8>), String> {
    let header = request
        .headers()
        .get("x-builder-save-options")
        .ok_or("Missing save options.")?;
    let options = STANDARD
        .decode(header.as_bytes())
        .map_err(|error| error.to_string())?;
    let options = serde_json::from_slice(&options).map_err(|error| error.to_string())?;
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        // Tauri falls back to a JSON byte array if custom-protocol IPC is blocked.
        InvokeBody::Json(value) => Vec::<u8>::deserialize(value).map_err(|error| error.to_string())?,
    };
    Ok((options, bytes))
}

#[tauri::command]
pub async fn save_structure_file(
    app: AppHandle,
    request: Request<'_>,
) -> Result<SavedStructure, String> {
    let (
        StructureSaveOptions {
            path,
            format,
            overwrite,
            preserve_origin,
            encoded,
            raw_nbt,
        },
        payload,
    ) = binary_save_request(request)?;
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
        let parent = path.parent().ok_or("Invalid save path.")?;
        if generate_path {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        if raw_nbt {
            if !matches!(format, StructureFormat::Litematic | StructureFormat::Schem)
                || payload.first() != Some(&10)
            {
                return Err("Invalid raw structure NBT payload.".into());
            }
            let staged = NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
            let mut encoder = GzEncoder::new(
                BufWriter::with_capacity(1024 * 1024, staged),
                Compression::fast(),
            );
            encoder
                .write_all(&payload)
                .map_err(|error| error.to_string())?;
            let writer = encoder.finish().map_err(|error| error.to_string())?;
            let staged = writer
                .into_inner()
                .map_err(|error| error.into_error().to_string())?;
            let bytes = staged
                .as_file()
                .metadata()
                .map_err(|error| error.to_string())?
                .len() as usize;
            persist_staged(staged, &path, overwrite && !generate_path)?;
            return Ok(SavedStructure {
                path,
                format,
                bytes,
            });
        }
        let bytes = if encoded {
            if format != StructureFormat::Litematic || !payload.starts_with(&[0x1f, 0x8b]) {
                return Err("Invalid encoded Litematica payload.".into());
            }
            payload
        } else {
            let project = structures::unpack(&payload)?;
            drop(payload);
            structures::encode(&project, format, preserve_origin)?
        };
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
pub async fn save_replay_file(
    app: AppHandle,
    request: Request<'_>,
) -> Result<SavedReplay, String> {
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
