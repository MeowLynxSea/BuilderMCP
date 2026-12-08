use crate::documents::write_document;
use crate::file_io;
use serde::Serialize;
use serde_json::Value;
use std::{
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager, State};

const MAX_ASSET_FILE_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Clone)]
pub struct AssetStore {
    root: PathBuf,
}

#[derive(Serialize)]
pub struct SavedAssetFile {
    path: PathBuf,
    bytes: usize,
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn is_link(metadata: &fs::Metadata) -> bool {
    metadata.file_type().is_symlink()
}

fn json_path(path: &Path) -> Result<(), String> {
    if !path.is_absolute() {
        return Err("Provide an absolute .json path on the machine running Builder MCP.".into());
    }
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
    {
        return Err("Choose a .json architectural asset file.".into());
    }
    Ok(())
}

impl AssetStore {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }

    fn path_for(&self, id: &str) -> Result<PathBuf, String> {
        if !valid_id(id) {
            return Err("Asset id must be 1–80 ASCII letters, digits, '_' or '-'.".into());
        }
        Ok(self.root.join(format!("{id}.json")))
    }

    pub fn list(&self) -> Result<Vec<Value>, String> {
        let entries = match fs::read_dir(&self.root) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error.to_string()),
        };
        let mut files: Vec<(String, PathBuf)> = entries
            .filter_map(Result::ok)
            .filter_map(|entry| {
                let path = entry.path();
                let meta = fs::symlink_metadata(&path).ok()?;
                if is_link(&meta) || !meta.is_file() || meta.len() > MAX_ASSET_FILE_BYTES {
                    return None;
                }
                if !path
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
                {
                    return None;
                }
                let stem = path.file_stem()?.to_str()?.to_owned();
                valid_id(&stem).then_some((stem, path))
            })
            .collect();
        files.sort_unstable_by(|a, b| a.0.cmp(&b.0));

        let mut assets = Vec::with_capacity(files.len());
        for (_, path) in files {
            if let Ok(text) = fs::read_to_string(&path)
                && let Ok(value) = serde_json::from_str::<Value>(&text)
            {
                assets.push(value);
            }
        }
        Ok(assets)
    }

    pub fn save(&self, id: &str, data: &Value, overwrite: bool) -> Result<PathBuf, String> {
        let path = self.path_for(id)?;
        fs::create_dir_all(&self.root).map_err(|error| error.to_string())?;
        if !overwrite && path.exists() {
            return Err(format!(
                "Global asset library already has \"{id}\". Set overwrite to true to replace it."
            ));
        }
        let bytes = serde_json::to_vec_pretty(data).map_err(|error| error.to_string())?;
        if bytes.len() as u64 > MAX_ASSET_FILE_BYTES {
            return Err("Asset exceeds the 64 MiB storage limit.".into());
        }
        write_document(&path, &bytes, overwrite)?;
        Ok(path)
    }

    pub fn delete(&self, id: &str) -> Result<bool, String> {
        let path = self.path_for(id)?;
        match fs::remove_file(&path) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error.to_string()),
        }
    }
}

#[tauri::command]
pub async fn list_library_assets(store: State<'_, AssetStore>) -> Result<Vec<Value>, String> {
    let store = store.inner().clone();
    file_io(move || store.list()).await
}

#[tauri::command]
pub async fn save_library_asset(
    store: State<'_, AssetStore>,
    id: String,
    asset: Value,
    overwrite: bool,
) -> Result<PathBuf, String> {
    let store = store.inner().clone();
    file_io(move || store.save(&id, &asset, overwrite)).await
}

#[tauri::command]
pub async fn delete_library_asset(
    store: State<'_, AssetStore>,
    id: String,
) -> Result<bool, String> {
    let store = store.inner().clone();
    file_io(move || store.delete(&id)).await
}

#[tauri::command]
pub async fn read_asset_file(path: PathBuf) -> Result<String, String> {
    json_path(&path)?;
    file_io(move || {
        let mut file = File::open(&path).map_err(|error| error.to_string())?;
        let metadata = file.metadata().map_err(|error| error.to_string())?;
        if !metadata.is_file() {
            return Err("The asset path must point to a file.".into());
        }
        if metadata.len() > MAX_ASSET_FILE_BYTES {
            return Err("The asset file exceeds the 64 MiB limit.".into());
        }
        let mut text = String::new();
        file.read_to_string(&mut text)
            .map_err(|error| error.to_string())?;
        Ok(text)
    })
    .await
}

#[tauri::command]
pub async fn write_asset_file(
    app: AppHandle,
    path: Option<PathBuf>,
    id: String,
    data: String,
    overwrite: bool,
) -> Result<SavedAssetFile, String> {
    if !valid_id(&id) {
        return Err("Asset id must be 1–80 ASCII letters, digits, '_' or '-'.".into());
    }
    let generate_path = path.is_none();
    let target = match path {
        Some(path) => path,
        None => app
            .path()
            .app_data_dir()
            .map_err(|error| error.to_string())?
            .join("exports")
            .join("assets")
            .join(format!("{id}.builder-asset.json")),
    };
    json_path(&target)?;
    file_io(move || {
        let bytes = data.into_bytes();
        if bytes.len() as u64 > MAX_ASSET_FILE_BYTES {
            return Err("The asset exceeds the 64 MiB export limit.".into());
        }
        if generate_path
            && let Some(parent) = target.parent()
        {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        let len = bytes.len();
        write_document(&target, &bytes, overwrite || generate_path)?;
        Ok(SavedAssetFile {
            path: target,
            bytes: len,
        })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::TempDir;

    #[test]
    fn asset_store_saves_lists_overwrites_and_deletes() {
        let dir = TempDir::new().unwrap();
        let store = AssetStore::new(dir.path().join("architectural-assets"));
        assert!(store.list().unwrap().is_empty());

        let asset = json!({ "version": 1, "id": "arch_gate", "kind": "component", "name": "Arch Gate" });
        store.save("arch_gate", &asset, false).unwrap();
        assert!(store.save("arch_gate", &asset, false).is_err());

        let updated = json!({ "version": 1, "id": "arch_gate", "kind": "component", "name": "Arch Gate v2" });
        store.save("arch_gate", &updated, true).unwrap();

        let listed = store.list().unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0]["name"], "Arch Gate v2");

        assert!(store.delete("arch_gate").unwrap());
        assert!(!store.delete("arch_gate").unwrap());
        assert!(store.list().unwrap().is_empty());
    }

    #[test]
    fn asset_store_rejects_path_traversal_ids() {
        let dir = TempDir::new().unwrap();
        let store = AssetStore::new(dir.path().to_path_buf());
        let payload = json!({ "version": 1 });
        for bad in ["", "../escape", "a/b", "a\\b", "has space", "dot.json"] {
            assert!(store.save(bad, &payload, true).is_err(), "expected {bad:?} to be rejected");
            assert!(store.delete(bad).is_err(), "expected {bad:?} to be rejected");
        }
    }
}
