pub(crate) mod command;
pub(crate) use command::{handle_queue_steer_picker_key, open_queue_steer_picker};
pub(crate) mod confirm;
pub(crate) mod image_preview;
pub(crate) mod panels;
pub(crate) mod runtime_response;
pub(crate) mod shell_rules;
pub(crate) mod theme;
pub(crate) mod worktree;

use crate::app::effect::Effect;
use crate::app::runtime::RuntimeTx;
use crate::app::state::InputState;
use crate::app::{AppState, SkillsListItemState};

pub(crate) fn complete_slash_command(input: &mut InputState) -> bool {
    command::complete_slash_command(input)
}

pub(crate) fn complete_skill_mention(
    input: &mut InputState,
    skills: &[SkillsListItemState],
) -> bool {
    command::complete_skill_mention(input, skills)
}

pub(crate) fn handle_enter(
    app: &mut AppState,
    tx: &mut dyn RuntimeTx,
    effects: &mut Vec<Effect>,
) -> bool {
    command::handle_enter(app, tx, effects)
}

pub(crate) fn can_dispatch_prompt_now(app: &AppState) -> bool {
    command::can_dispatch_prompt_now(app)
}

/// Sends a runtime RPC synchronously and registers it in `PendingRpcs` only
/// after `send` succeeds, so an I/O failure never evicts an already in-flight
/// request occupying the same singleton slot.
pub(crate) fn send_tracked_rpc<E>(
    pending_rpcs: &mut crate::app::app_state::PendingRpcs,
    tx: &mut dyn RuntimeTx,
    rpc: crate::app::PendingRpc,
    send: impl FnOnce(&mut dyn RuntimeTx, &str) -> Result<(), E>,
) -> Result<String, E> {
    let id = tx.next_id();
    send(tx, &id)?;
    pending_rpcs.insert(id.clone(), rpc);
    Ok(id)
}
