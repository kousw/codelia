use super::{AppState, PROMPT_DISPATCH_MAX_ATTEMPTS};
use crate::app::state::LogKind;
use crate::protocol::{SandboxGetResult, SandboxMode};
use codelia_runtime_client::{sanitize_remote_display, ConnectionState, RemoteTarget};
use std::collections::VecDeque;

const STARTUP_STDERR_LINES: usize = 5;

// A /session selection is provisional until the runtime acknowledges it.
// Local runtimes also keep an implicit session when run.start omits the ID.
pub(crate) enum SessionBinding {
    Unbound,
    Bound(String),
    NeedsChoice,
}

pub(crate) struct RemoteConnection {
    pub(crate) target: RemoteTarget,
    pub(crate) state: ConnectionState,
    pub(crate) reconnect_requested: bool,
    pub(crate) reconnect_attempt: u32,
    pub(crate) interrupted_run: bool,
    pub(crate) workspace_root: Option<String>,
    pub(crate) bound_session_id: Option<String>,
    pub(crate) awaiting_initialize: bool,
    pub(crate) startup_diagnostic: Option<&'static str>,
    pub(crate) startup_stderr: VecDeque<String>,
    sandbox: Option<ConfirmedSandbox>,
}

struct ConfirmedSandbox {
    configured: SandboxMode,
    applied: Option<SandboxMode>,
}

impl RemoteConnection {
    pub(crate) fn new(target: RemoteTarget) -> Self {
        Self {
            target,
            state: ConnectionState::Connecting,
            reconnect_requested: false,
            reconnect_attempt: 0,
            interrupted_run: false,
            workspace_root: None,
            bound_session_id: None,
            awaiting_initialize: false,
            startup_diagnostic: None,
            startup_stderr: VecDeque::new(),
            sandbox: None,
        }
    }

    pub(crate) fn record_startup_stderr(&mut self, stderr: &str) {
        let line = sanitize_remote_display(stderr);
        let stderr = line.to_ascii_lowercase();
        if self.startup_stderr.len() == STARTUP_STDERR_LINES {
            self.startup_stderr.pop_front();
        }
        self.startup_stderr.push_back(line);
        if let Some(diagnostic) = if stderr.contains("host key verification failed")
            || stderr.contains("remote host identification has changed")
        {
            Some("SSH host key verification failed. Verify the host key and update known_hosts.")
        } else if is_ssh_auth_denied(&stderr) {
            Some("SSH authentication failed. Check the SSH user, key, and agent.")
        } else if stderr.contains("codelia") && stderr.contains("not found") {
            Some("The remote command was not found. Install Codelia on the remote host and check its non-interactive PATH.")
        } else if stderr.contains("could not resolve hostname") {
            Some("SSH could not resolve the host. Check the hostname or SSH config alias.")
        } else if stderr.contains("connection refused") || stderr.contains("connection timed out") {
            Some("SSH could not connect. Check the remote SSH server and network.")
        } else if stderr.contains("runtime working directory must be an accessible directory") {
            Some("The remote working directory is unavailable. Check the path and permissions on the remote host.")
        } else {
            None
        } {
            self.startup_diagnostic = Some(diagnostic);
        }
    }

    pub(crate) fn confirm_sandbox(&mut self, sandbox: SandboxGetResult) {
        self.sandbox = Some(ConfirmedSandbox {
            configured: sandbox.effective.value,
            applied: sandbox.applied.map(|applied| applied.value),
        });
    }

    pub(crate) fn status_label(&self) -> String {
        let state = match self.state {
            ConnectionState::Connecting | ConnectionState::Handshaking => "connecting",
            ConnectionState::Connected { .. } => "connected",
            ConnectionState::Reconnecting { .. } => "reconnecting",
            ConnectionState::Disconnected { .. } => "disconnected",
        };
        let sandbox = self.sandbox.as_ref().map_or_else(
            || "sandbox: unconfirmed".into(),
            |sandbox| match &sandbox.applied {
                Some(applied) if *applied == sandbox.configured => {
                    format!("sandbox: {} (applied)", mode_label(applied))
                }
                Some(applied) => format!(
                    "sandbox: {} (applied), {} (configured)",
                    mode_label(applied),
                    mode_label(&sandbox.configured)
                ),
                None => format!("sandbox: {} (configured)", mode_label(&sandbox.configured)),
            },
        );
        format!("SSH {state} · {sandbox} · {}", self.workspace_label())
    }

    pub(crate) fn workspace_label(&self) -> String {
        self.target
            .label_with_cwd(self.workspace_root.as_deref().unwrap_or(&self.target.cwd))
    }
}

fn is_ssh_auth_denied(stderr: &str) -> bool {
    let Some((_, methods)) = stderr.trim_end().split_once("permission denied (") else {
        return false;
    };
    methods.strip_suffix(").").is_some_and(|methods| {
        methods.split(',').map(str::trim).all(|method| {
            matches!(
                method,
                "publickey"
                    | "password"
                    | "keyboard-interactive"
                    | "gssapi-with-mic"
                    | "gssapi-keyex"
                    | "hostbased"
                    | "none"
            )
        })
    })
}

fn mode_label(mode: &SandboxMode) -> &str {
    match mode {
        SandboxMode::Unknown(_) => "unknown",
        known => known.as_str(),
    }
}

impl AppState {
    pub(crate) fn runtime_ready(&self) -> bool {
        self.remote.as_ref().is_none_or(|remote| {
            !remote.reconnect_requested && matches!(remote.state, ConnectionState::Connected { .. })
        })
    }

    pub(crate) fn needs_session_choice(&self) -> bool {
        matches!(self.binding, SessionBinding::NeedsChoice)
    }

    pub(crate) fn forget_missing_session(&mut self) {
        let uncertain = match &self.binding {
            SessionBinding::Unbound => self.runtime_info.session_id.is_some(),
            SessionBinding::Bound(id) => self
                .runtime_info
                .session_id
                .as_ref()
                .is_some_and(|s| s != id),
            SessionBinding::NeedsChoice => true,
        };
        self.runtime_info.session_id = None;
        self.bind_remote_session(None);
        if uncertain {
            self.binding = SessionBinding::NeedsChoice;
        }
        self.reset_for_session_change();
    }

    pub(crate) fn bind_remote_session(&mut self, session_id: Option<String>) {
        self.binding = session_id
            .clone()
            .map_or(SessionBinding::Unbound, SessionBinding::Bound);
        if let Some(remote) = self.remote.as_mut() {
            self.runtime_info.session_id.clone_from(&session_id);
            remote.bound_session_id = session_id;
        }
    }

    /// Resets session-scoped telemetry and status indicators when switching or clearing sessions.
    pub(crate) fn reset_for_session_change(&mut self) {
        self.cleared_draft = None;
        self.menu_focus = Default::default();
        self.runtime_info.last_llm_tps = None;
        self.context_left_percent = None;
        self.telemetry.reset_session();
        self.rpc_pending
            .remove_slot(crate::app::PendingRpcSlot::TelemetryGet);
    }

    pub(crate) fn request_reconnect(&mut self) {
        let message = match self.remote.as_mut() {
            Some(remote)
                if matches!(
                    remote.state,
                    ConnectionState::Disconnected { .. } | ConnectionState::Connected { .. }
                ) =>
            {
                remote.reconnect_requested = true;
                return;
            }
            Some(_) => "An SSH connection is already opening.",
            None => "/reconnect is available for SSH runtimes.",
        };
        self.push_line(LogKind::Status, message);
    }

    pub(crate) fn remote_disconnected(&mut self, reason: String) {
        let terminal = matches!(
            self.run_status.as_deref(),
            Some("completed" | "cancelled" | "error")
        );
        let interrupted =
            self.is_running() || (!terminal && self.runtime_info.active_run_id.is_some());
        let Some(remote) = self.remote.as_mut() else {
            return;
        };
        remote.state = ConnectionState::Disconnected {
            reason: reason.clone(),
        };
        remote.sandbox = None;
        remote.awaiting_initialize = false;
        remote.startup_diagnostic = None;
        remote.startup_stderr.clear();
        remote.interrupted_run |= interrupted;
        let reconnect_requested = remote.reconnect_requested;
        self.runtime_info.sandbox_mode = None;
        self.runtime_info
            .session_id
            .clone_from(&remote.bound_session_id);
        self.runtime_info.active_run_id = None;
        self.clear_stream_output();
        if interrupted {
            self.run_status = None;
            self.run_started_at = None;
            self.run_elapsed = None;
        }
        self.rpc_pending = Default::default();
        self.goal = Default::default();
        self.overlays.runtime_dialogs = Default::default();
        if !matches!(
            self.overlays.local_panel,
            Some(crate::app::LocalPanel::UpdatePicker(_))
        ) {
            self.overlays.local_panel = None;
        }
        self.overlays.queue_focus = None;
        self.worktree_open = Default::default();
        self.active_shell_wait_task_id = None;
        self.next_queue_dispatch_retry_at = None;
        self.pending_history_progress.clear();
        self.pending_component_lines.clear();
        self.progress_component_lines.clear();
        self.compaction_sequence_by_scope.clear();
        self.active_compaction_component_by_scope.clear();
        self.permission_preview_by_tool_call.clear();
        self.permission_ready_tool_call_ids.clear();
        self.skills_catalog_items.clear();
        self.skills_catalog_loaded = false;

        // In-flight sends have an unknown outcome. Keep their content for explicit retry.
        let mut uncertain = self
            .dispatching_prompt
            .take()
            .into_iter()
            .collect::<Vec<_>>();
        uncertain.extend(
            self.in_flight_steers
                .drain(..)
                .map(|steer| steer.submission),
        );
        if !uncertain.is_empty() {
            for mut submission in uncertain {
                submission.dispatch_attempts = PROMPT_DISPATCH_MAX_ATTEMPTS;
                if submission.queue_id.is_empty() {
                    submission.queue_id = self.allocate_prompt_queue_id();
                }
                submission.files.steer_target = None;
                super::insert_pending_prompt_ordered(&mut self.pending_prompt_queue, submission);
            }
            self.push_line(
                LogKind::Status,
                "Submissions with unknown delivery are paused. Check /queue before retrying.",
            );
        }
        for submission in &mut self.pending_prompt_queue {
            // The retired run and its uploaded references belong to the old connection.
            submission.files.steer_target = None;
            submission.files.retry(&mut submission.input_payload);
        }

        self.push_line(
            LogKind::Status,
            format!("SSH transport disconnected. {reason}"),
        );
        if interrupted {
            self.push_line(LogKind::Status, "The run outcome could not be confirmed.");
        }
        if !reconnect_requested {
            self.push_line(LogKind::Status, "Use /reconnect or F5 to reconnect.");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn disconnect_preserves_terminal_run_status_and_elapsed_time() {
        for status in ["completed", "cancelled", "error"] {
            let mut app = AppState {
                remote: Some(RemoteConnection::new(
                    RemoteTarget::parse("fixture").unwrap(),
                )),
                ..AppState::default()
            };
            app.update_run_status("running".into());
            app.run_started_at = Some(Instant::now() - Duration::from_secs(2));
            app.update_run_status(status.into());
            let elapsed = app.run_duration().expect("terminal duration");
            app.remote_disconnected("EOF".into());

            assert_eq!(app.run_status.as_deref(), Some(status));
            assert_eq!(app.run_duration(), Some(elapsed));
            assert!(!app.remote.as_ref().unwrap().interrupted_run);
        }
    }

    #[test]
    fn disconnect_clears_cached_sandbox_mode() {
        let mut app = AppState {
            remote: Some(RemoteConnection::new(
                RemoteTarget::parse("fixture").unwrap(),
            )),
            ..AppState::default()
        };
        app.runtime_info.sandbox_mode = Some("full-access".into());
        app.remote_disconnected("EOF".into());
        assert_eq!(app.runtime_info.sandbox_mode, None);
    }
}
