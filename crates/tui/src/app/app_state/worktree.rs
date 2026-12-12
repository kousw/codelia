use super::{AppState, PendingRpcSlot};
use crate::app::state::worktree::CheckoutStatus;
use crate::protocol::WorktreeListResult;

impl AppState {
    pub(crate) fn worktree_rpc_pending(&self) -> bool {
        [
            PendingRpcSlot::WorktreeList,
            PendingRpcSlot::WorktreeCreate,
            PendingRpcSlot::WorktreeRemove,
            PendingRpcSlot::WorktreePrune,
        ]
        .into_iter()
        .any(|slot| self.rpc_pending.has_slot(slot))
    }

    pub(crate) fn worktree_open_block(
        &self,
        initial_message_pending: bool,
    ) -> Option<&'static str> {
        self.worktree_open_availability.block().or_else(|| {
            if self.is_running()
                || self.runtime_info.active_run_id.is_some()
                || self.rpc_pending.has_slot(PendingRpcSlot::RunStart)
                || !self.stream_preview.segments().is_empty()
                || !self.active_compaction_component_by_scope.is_empty()
                || self.goal.is_continuing()
                || self.goal.blocks_prompt()
                || self
                    .goal
                    .has_pending_offer(self.runtime_info.session_id.as_deref())
            {
                Some("Wait for the current run, goal operation, or compaction to finish.")
            } else if self.overlays.runtime_dialogs.is_any_open()
                || self.startup_confirmations.is_pending()
            {
                Some("Resolve the pending dialog before opening a checkout.")
            } else if self.worktree_rpc_pending() {
                Some("Wait for the current worktree request to finish.")
            } else if self.pending_update_control.is_some() {
                Some("Wait for the update operation to finish.")
            } else if initial_message_pending
                || !self.pending_prompt_queue.is_empty()
                || self.dispatching_prompt.is_some()
                || !self.in_flight_steers.is_empty()
                || self.rpc_pending.has_slot(PendingRpcSlot::Upload)
            {
                Some("Wait for the queued prompts to finish before opening a checkout.")
            } else if [
                PendingRpcSlot::ShellExec,
                PendingRpcSlot::ShellStart,
                PendingRpcSlot::ShellWait,
                PendingRpcSlot::ShellDetach,
                PendingRpcSlot::SessionOpen,
                PendingRpcSlot::SessionHistory,
            ]
            .into_iter()
            .any(|slot| self.rpc_pending.has_slot(slot))
            {
                Some("Wait for the current shell or session operation to finish.")
            } else {
                None
            }
        })
    }

    pub(crate) fn fresh_for_worktree(&mut self) -> Self {
        let mut next = Self {
            terminal_uses_alternate_screen: self.terminal_uses_alternate_screen,
            mouse_capture_enabled: self.mouse_capture_enabled,
            indicator: self.indicator,
            run_motion_enabled: self.run_motion_enabled,
            cli_color_scheme_override: self.cli_color_scheme_override,
            cli_image_protocol_override: self.cli_image_protocol_override,
            update_control_launcher: self.update_control_launcher.take(),
            startup_confirmations: std::mem::take(&mut self.startup_confirmations),
            enable_debug_print: self.enable_debug_print,
            debug_perf_enabled: self.debug_perf_enabled,
            diagnostics_transcript_enabled: self.diagnostics_transcript_enabled,
            worktree_open_availability: self.worktree_open_availability,
            active_checkout_root: self.active_checkout_root.clone(),
            ..Self::default()
        };
        next.image_preview.policy = self.image_preview.policy.clone();
        next
    }

    pub(crate) fn retain_inline_transcript(&mut self, previous: &mut Self) {
        // Continue native scrollback from A's source anchor without carrying
        // over live render, selection, or component tracking state.
        let new_log = std::mem::take(&mut self.log);
        self.log = std::mem::take(&mut previous.log);
        self.log.extend(new_log);
        self.render_state.committed = previous.render_state.committed;
        self.wrapped_log_cache = None;
        self.log_changed = true;
    }

    pub(crate) fn update_checkout(&mut self, list: &WorktreeListResult, branch: Option<&str>) {
        let mut checkout = CheckoutStatus::from_list(list, branch);
        if let Some(previous) = &self.current_checkout {
            checkout.visible |= previous.root == checkout.root && previous.visible;
        }
        self.current_checkout = Some(checkout);
    }
}

#[cfg(test)]
mod tests;
