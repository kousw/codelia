use crate::protocol::{SessionListScope, WorktreeEntry};

use super::super::InputState;

pub struct SessionListPanelState {
    pub title: String,
    pub header: String,
    pub rows: Vec<String>,
    pub session_ids: Vec<String>,
    pub selected: usize,
    pub scope: SessionListScope,
}

impl SessionListPanelState {
    pub fn scope_label(scope: &SessionListScope) -> &'static str {
        match scope {
            SessionListScope::Repository => "repository worktrees",
            SessionListScope::All => "all sessions",
            _ => "current worktree",
        }
    }

    pub fn next_scope(&self, supports_repository: bool) -> SessionListScope {
        match self.scope {
            SessionListScope::CurrentWorkspace if supports_repository => {
                SessionListScope::Repository
            }
            SessionListScope::All => SessionListScope::CurrentWorkspace,
            _ => SessionListScope::All,
        }
    }
}

pub fn worktree_branch_label(worktree: &WorktreeEntry) -> &str {
    if worktree.detached {
        "(detached)"
    } else {
        worktree.branch.as_deref().unwrap_or("(unknown branch)")
    }
}

#[derive(Default)]
pub struct WorktreeListPanelState {
    pub primary_root: Option<String>,
    pub worktrees: Vec<WorktreeEntry>,
    pub selected: usize,
}

pub struct WorktreeActionPickerState {
    pub worktree: WorktreeEntry,
    pub list: WorktreeListPanelState,
    pub selected: usize,
    pub confirm_force_remove: bool,
}

impl WorktreeActionPickerState {
    pub fn removal_block(&self) -> Option<&'static str> {
        let worktree = &self.worktree;
        if worktree.is_main {
            Some("This is the main worktree.")
        } else if worktree.is_current {
            Some("This is the current worktree.")
        } else if !worktree.managed {
            Some("This worktree is unmanaged.")
        } else if worktree.locked {
            Some("This worktree is locked.")
        } else {
            None
        }
    }
}

pub struct WorktreeNamePromptState {
    pub list: WorktreeListPanelState,
    pub input: InputState,
}

pub struct ContextPanelState {
    pub title: String,
    pub header: String,
    pub rows: Vec<String>,
    pub selected: usize,
}

pub struct ThemeListPanelState {
    pub title: String,
    pub header: String,
    pub rows: Vec<String>,
    pub theme_ids: Vec<String>,
    pub selected: usize,
}
