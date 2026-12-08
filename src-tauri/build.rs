use std::{
    env, fs,
    path::{Path, PathBuf},
};

fn main() {
    println!("cargo:rerun-if-changed=icons/icon.ico");
    tauri_build::build();
    bundle_skill();
}

/// Bakes the skill that ships with the app into the binary: every file under
/// `.agents/skills/builder-mcp` becomes a byte string the app unpacks at
/// startup, so a release build carries the skill without shipping the folder.
fn bundle_skill() {
    let root = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"))
        .join("../.agents/skills/builder-mcp");
    let output = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR")).join("skill_files.rs");
    let mut files = Vec::new();
    collect(&root, &root, &mut files);
    files.sort();
    let mut source = String::from(
        "/// The skill files baked into the binary, as paths relative to the skill root.\n\
         pub static SKILL_FILES: &[(&str, &[u8])] = &[\n",
    );
    for (relative, path) in &files {
        let bytes = fs::read(path).unwrap_or_else(|error| panic!("read {}: {error}", path.display()));
        source.push_str(&format!(
            "    ({:?}, b\"{}\"),\n",
            relative.replace('\\', "/"),
            escape(&bytes)
        ));
    }
    source.push_str("];\n");
    fs::write(&output, source).unwrap_or_else(|error| panic!("write skill files: {error}"));
    println!("cargo:rerun-if-changed={}", root.display());
}

/// The files of one directory, as paths relative to it.
fn collect(root: &Path, directory: &Path, files: &mut Vec<(String, PathBuf)>) {
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) => panic!("read {}: {error}", directory.display()),
    };
    for entry in entries {
        let entry = entry.unwrap_or_else(|error| panic!("read entry: {error}"));
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        if path.is_dir() {
            collect(root, &path, files);
        } else {
            let relative = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .into_owned();
            files.push((relative, path));
        }
    }
}

/// The bytes of a file as a Rust byte string.
fn escape(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("\\x{byte:02x}")).collect()
}
