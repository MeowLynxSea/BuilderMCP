//! The skill that ships with the app.
//!
//! The files under `.agents/skills/builder-mcp` are baked into the binary at
//! build time (see `build.rs`) and unpacked into a temporary directory when the
//! app starts. The directory is handed to MCP clients through
//! `list_build_steps`, so an agent can read the workflow and the step
//! references before it builds. It is removed from disk when the app exits.

use std::{
    fs, io,
    path::Path,
};

use tempfile::TempDir;

include!(concat!(env!("OUT_DIR"), "/skill_files.rs"));

/// The unpacked skill, removed from disk when the app exits.
pub struct SkillDir {
    directory: TempDir,
}

impl SkillDir {
    /// Unpacks the baked-in skill into a fresh temporary directory.
    pub fn install() -> io::Result<Self> {
        let directory = tempfile::Builder::new()
            .prefix("builder-mcp-skill-")
            .tempdir()?;
        for (name, bytes) in SKILL_FILES {
            let path = directory.path().join(name);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::write(&path, bytes)?;
        }
        Ok(Self { directory })
    }

    /// The directory an agent reads: `SKILL.md` and the references sit in it.
    pub fn path(&self) -> &Path {
        self.directory.path()
    }

    /// Takes the skill off the disk; the app does this when it exits.
    pub fn remove(&self) {
        let _ = fs::remove_dir_all(self.directory.path());
    }
}

impl Drop for SkillDir {
    fn drop(&mut self) {
        self.remove();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_skill_is_unpacked_and_cleaned_up() {
        let skill = SkillDir::install().unwrap();
        let root = skill.path();
        let manifest = fs::read_to_string(root.join("SKILL.md")).unwrap();
        assert!(manifest.starts_with("---"));
        assert!(manifest.contains("name: builder-mcp"));
        assert!(root.join("references/step-library.md").is_file());
        assert!(root.join("scripts/mcp_probe.py").is_file());
        let directory = root.to_path_buf();
        drop(skill);
        assert!(!directory.exists());
    }

    #[test]
    fn every_baked_file_lands_in_the_temporary_directory() {
        let skill = SkillDir::install().unwrap();
        for (name, _) in SKILL_FILES {
            assert!(skill.path().join(name).is_file(), "{name} is missing");
        }
        assert!(!SKILL_FILES.is_empty());
    }
}
