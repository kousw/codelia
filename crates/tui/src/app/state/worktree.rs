use crate::protocol::{WorktreeEntry, WorktreeListResult};

use super::worktree_branch_label;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum WorktreeOpenAvailability {
    #[default]
    Available,
    Disabled(&'static str),
}

impl WorktreeOpenAvailability {
    pub(crate) fn block(self) -> Option<&'static str> {
        match self {
            Self::Available => None,
            Self::Disabled(reason) => Some(reason),
        }
    }

    pub(crate) fn target_block(self, target: &WorktreeEntry) -> Option<&'static str> {
        self.block().or({
            if target.is_current {
                Some("This is the current checkout.")
            } else if target.prunable {
                Some("This checkout is stale and can be pruned.")
            } else if !target.managed && !target.is_main {
                Some("This checkout is unmanaged.")
            } else {
                None
            }
        })
    }
}

#[derive(Default)]
pub(crate) enum WorktreeOpenState {
    #[default]
    Idle,
    Requested {
        entry: Box<WorktreeEntry>,
        primary_root: Option<String>,
    },
    Opening,
}

impl WorktreeOpenState {
    pub(crate) fn input_locked(&self) -> bool {
        !matches!(self, Self::Idle)
    }
}

pub(crate) struct CheckoutStatus {
    pub(crate) root: String,
    pub(crate) branch: Option<String>,
    pub(crate) visible: bool,
}

impl CheckoutStatus {
    pub(crate) fn from_list(list: &WorktreeListResult, fallback_branch: Option<&str>) -> Self {
        let current = list.worktrees.iter().find(|entry| entry.is_current);
        Self {
            root: list.current_workspace_root.clone(),
            branch: current
                .map(worktree_branch_label)
                .or(fallback_branch)
                .map(str::to_owned),
            visible: fallback_branch.is_some() || current.is_some_and(|entry| entry.managed),
        }
    }

    pub(crate) fn label(&self) -> String {
        let name = self
            .root
            .rsplit(['/', '\\'])
            .find(|part| !part.is_empty())
            .unwrap_or(&self.root);
        match &self.branch {
            Some(branch) if branch.starts_with('(') => format!("{name} {branch}"),
            Some(branch) => format!("{name} ({branch})"),
            None => name.to_owned(),
        }
    }
}
