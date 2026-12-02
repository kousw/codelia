use crate::app::state::worktree_branch_label;
use crate::protocol::{WorktreeEntry, WorktreeListResult};
use codelia_runtime_client::valid_remote_absolute_path;
use std::path::{Path, PathBuf};

pub(crate) struct WorktreeOpenTarget {
    pub(super) path: CheckoutPath,
    primary_root: CheckoutPath,
    kind: CheckoutKind,
    pub(crate) branch: String,
    pub(crate) active: bool,
}

#[derive(PartialEq, Eq)]
pub(super) enum CheckoutPath {
    Local(PathBuf),
    Remote(String),
}

impl CheckoutPath {
    fn verify_path(path: &str, remote: bool) -> Option<Self> {
        if remote {
            valid_remote_absolute_path(path).then(|| Self::Remote(path.to_owned()))
        } else {
            canonical_absolute(path).map(Self::Local)
        }
    }
}

enum CheckoutKind {
    Managed,
    Main,
}

impl WorktreeOpenTarget {
    pub(crate) fn from_entry(
        entry: &WorktreeEntry,
        primary_root: Option<&str>,
        remote: bool,
    ) -> Result<Self, &'static str> {
        Ok(Self {
            path: CheckoutPath::verify_path(&entry.path, remote)
                .ok_or("The checkout directory is unavailable or its path is not absolute.")?,
            primary_root: primary_root
                .and_then(|path| CheckoutPath::verify_path(path, remote))
                .ok_or("The primary checkout directory could not be verified.")?,
            kind: if entry.is_main {
                CheckoutKind::Main
            } else {
                CheckoutKind::Managed
            },
            branch: worktree_branch_label(entry).to_owned(),
            active: entry.active,
        })
    }

    pub(super) fn verify(&self, list: &WorktreeListResult) -> Result<(), &'static str> {
        let remote = matches!(self.path, CheckoutPath::Remote(_));
        if CheckoutPath::verify_path(&list.current_workspace_root, remote).as_ref()
            != Some(&self.path)
        {
            return Err("The new runtime reported a different workspace root.");
        }
        if list
            .primary_root
            .as_deref()
            .and_then(|path| CheckoutPath::verify_path(path, remote))
            .as_ref()
            != Some(&self.primary_root)
        {
            return Err("The new runtime reported a different primary checkout root.");
        }
        if !list.worktrees.iter().any(|entry| {
            entry.is_current
                && !entry.prunable
                && match self.kind {
                    CheckoutKind::Managed => entry.managed && !entry.is_main,
                    CheckoutKind::Main => entry.is_main,
                }
                && CheckoutPath::verify_path(&entry.path, remote).as_ref() == Some(&self.path)
        }) {
            return Err("The new runtime reported a different checkout kind.");
        }
        Ok(())
    }
}

fn canonical_absolute(path: &str) -> Option<PathBuf> {
    let path = Path::new(path);
    if !path.is_absolute() {
        return None;
    }
    path.canonicalize().ok()
}
