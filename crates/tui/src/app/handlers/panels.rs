use crate::app::effect::Effect;
use crate::app::runtime::{
    send_model_list, send_model_set, send_session_history, send_session_list, send_session_open,
    send_theme_set, RuntimeTx,
};
use crate::app::state::parse_theme_name;
use crate::app::state::{LogKind, ModelListPanelState};
use crate::app::{AppState, LocalPanel, ModelListMode, ModelSetScope, PendingRpc, PendingRpcSlot};
use crate::protocol::SessionListScope;
use crossterm::event::{KeyCode, KeyModifiers};

const REASONING_LEVELS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];
const SESSION_HISTORY_MAX_EVENTS: usize = 500;

fn open_reasoning_picker(
    app: &mut AppState,
    provider: Option<&str>,
    model: String,
    scope: ModelSetScope,
    tx: &mut dyn RuntimeTx,
) {
    let levels = app
        .runtime_info
        .model_reasoning_levels
        .get(&model)
        .cloned()
        .unwrap_or_else(|| {
            REASONING_LEVELS
                .iter()
                .map(|level| (*level).to_string())
                .collect::<Vec<_>>()
        });
    if levels.is_empty() {
        if let Err(error) =
            super::send_tracked_rpc(&mut app.rpc_pending, tx, PendingRpc::ModelSet, |tx, id| {
                send_model_set(
                    tx,
                    id,
                    provider,
                    &model,
                    None,
                    None,
                    Some(scope.as_str()),
                    false,
                )
            })
        {
            app.push_error_report("send error", error.to_string());
        }
        return;
    }
    let selected = app
        .runtime_info
        .current_reasoning
        .as_ref()
        .and_then(|current| levels.iter().position(|value| value == current))
        .unwrap_or_else(|| usize::from(levels.len() > 1));
    app.overlays.local_panel = Some(LocalPanel::ReasoningPicker(
        crate::app::ReasoningPickerState {
            provider: provider.map(str::to_string),
            model,
            scope,
            levels,
            selected,
        },
    ));
}

fn append_skill_mention(app: &mut AppState, skill_name: &str) {
    let current = app.input.current();
    let ends_with_whitespace = current
        .chars()
        .last()
        .map(|ch| ch.is_whitespace())
        .unwrap_or(false);
    if !current.is_empty() && !ends_with_whitespace {
        app.input.insert_char(' ');
    }
    app.input.insert_str(&format!("${skill_name} "));
}

/// Binds the runtime to `session_id` so a model change before the first
/// message is saved to that session.
pub(crate) fn request_session_open(app: &mut AppState, tx: &mut dyn RuntimeTx, session_id: &str) {
    if let Err(error) = super::send_tracked_rpc(
        &mut app.rpc_pending,
        tx,
        PendingRpc::SessionOpen,
        |tx, id| send_session_open(tx, id, session_id),
    ) {
        app.push_error_report("send error", error.to_string());
    }
}

pub(crate) fn request_session_history(
    app: &mut AppState,
    tx: &mut dyn RuntimeTx,
    session_id: &str,
) {
    if let Err(error) = super::send_tracked_rpc(
        &mut app.rpc_pending,
        tx,
        PendingRpc::SessionHistory,
        |tx, id| send_session_history(tx, id, session_id, None, Some(SESSION_HISTORY_MAX_EVENTS)),
    ) {
        app.push_error_report("send error", error.to_string());
    }
}

pub(crate) fn request_session_list(
    app: &mut AppState,
    tx: &mut dyn RuntimeTx,
    scope: SessionListScope,
) {
    if scope == SessionListScope::Repository && !app.runtime_info.supports_session_list_repository {
        app.push_line(
            LogKind::Status,
            "Repository session listing is unavailable in this runtime.",
        );
        return;
    }
    if app.rpc_pending.has_slot(PendingRpcSlot::SessionList) {
        return;
    }
    let id = tx.next_id();
    app.rpc_pending.insert(
        id.clone(),
        PendingRpc::SessionList {
            scope: scope.clone(),
        },
    );
    if let Err(error) = send_session_list(tx, &id, Some(50), scope) {
        app.rpc_pending.take(&id);
        app.push_error_report("send error", error.to_string());
    }
}

pub(crate) fn handle_context_panel_key(app: &mut AppState, key: KeyCode) -> Option<bool> {
    let Some(LocalPanel::Context(panel)) = app.overlays.local_panel.as_mut() else {
        return None;
    };
    let mut needs_redraw = false;
    match key {
        KeyCode::Esc | KeyCode::Enter => {
            app.overlays.local_panel = None;
            needs_redraw = true;
        }
        KeyCode::Up => {
            panel.selected = panel.selected.saturating_sub(1);
            needs_redraw = true;
        }
        KeyCode::Down => {
            if panel.selected + 1 < panel.rows.len() {
                panel.selected += 1;
                needs_redraw = true;
            }
        }
        KeyCode::PageUp => {
            panel.selected = panel.selected.saturating_sub(8);
            needs_redraw = true;
        }
        KeyCode::PageDown => {
            let next = panel.selected.saturating_add(8);
            panel.selected = usize::min(next, panel.rows.len().saturating_sub(1));
            needs_redraw = true;
        }
        _ => {}
    }
    Some(needs_redraw)
}

pub(crate) fn handle_skills_list_panel_key(
    app: &mut AppState,
    key: KeyCode,
    modifiers: KeyModifiers,
) -> Option<bool> {
    let Some(LocalPanel::SkillsList(panel)) = app.overlays.local_panel.as_mut() else {
        return None;
    };
    let mut needs_redraw = false;
    let is_toggle_key = matches!(
        (key, modifiers),
        (KeyCode::Char('t' | 'T'), m) if m.contains(KeyModifiers::CONTROL)
    ) || matches!(
        (key, modifiers),
        (KeyCode::Char(' '), m) if m.contains(KeyModifiers::CONTROL)
    ) || matches!(
        (key, modifiers),
        (KeyCode::Char('e' | 'E'), m) if m.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT)
    );
    if is_toggle_key {
        let selected_index = panel.selected_item_index();
        if let Some(index) = selected_index {
            let mut update: Option<(String, bool)> = None;
            if let Some(item) = panel.items.get_mut(index) {
                item.enabled = !item.enabled;
                update = Some((item.path.clone(), item.enabled));
            }
            panel.rebuild();
            if let Some((path, enabled)) = update {
                if enabled {
                    app.disabled_skill_paths.remove(&path);
                } else {
                    app.disabled_skill_paths.insert(path);
                }
            }
        }
        return Some(true);
    }
    match key {
        KeyCode::Esc => {
            app.overlays.local_panel = None;
            needs_redraw = true;
        }
        KeyCode::Enter => {
            let selected = panel
                .selected_item_index()
                .and_then(|index| panel.items.get(index))
                .map(|item| (item.name.clone(), item.enabled));
            app.overlays.local_panel = None;
            if let Some((name, enabled)) = selected {
                if enabled {
                    append_skill_mention(app, &name);
                    app.push_line(LogKind::Status, format!("Inserted skill mention: ${name}"));
                } else {
                    app.push_line(
                        LogKind::Status,
                        format!("Skill is disabled; enable it before insert: {name}"),
                    );
                }
            }
            needs_redraw = true;
        }
        KeyCode::Up => {
            panel.selected = panel.selected.saturating_sub(1);
            needs_redraw = true;
        }
        KeyCode::Down => {
            if panel.selected + 1 < panel.filtered_indices.len() {
                panel.selected += 1;
            }
            needs_redraw = true;
        }
        KeyCode::PageUp => {
            panel.selected = panel.selected.saturating_sub(5);
            needs_redraw = true;
        }
        KeyCode::PageDown => {
            let next = panel.selected.saturating_add(5);
            panel.selected = usize::min(next, panel.filtered_indices.len().saturating_sub(1));
            needs_redraw = true;
        }
        KeyCode::Tab => {
            panel.scope_filter = panel.scope_filter.cycle();
            panel.rebuild();
            needs_redraw = true;
        }
        KeyCode::Backspace => {
            panel.search_query.pop();
            panel.rebuild();
            needs_redraw = true;
        }
        KeyCode::Char(ch) if !modifiers.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) => {
            panel.search_query.push(ch);
            panel.rebuild();
            needs_redraw = true;
        }
        _ => {}
    }
    Some(needs_redraw)
}

pub(crate) fn handle_theme_list_panel_key(
    app: &mut AppState,
    key: KeyCode,
    tx: &mut dyn RuntimeTx,
) -> Option<bool> {
    let Some(LocalPanel::ThemeList(panel)) = app.overlays.local_panel.as_mut() else {
        return None;
    };
    let mut needs_redraw = false;
    match key {
        KeyCode::Esc => {
            app.overlays.local_panel = None;
            needs_redraw = true;
        }
        KeyCode::Up => {
            panel.selected = panel.selected.saturating_sub(1);
            needs_redraw = true;
        }
        KeyCode::Down => {
            if panel.selected + 1 < panel.rows.len() {
                panel.selected += 1;
            }
            needs_redraw = true;
        }
        KeyCode::PageUp => {
            panel.selected = panel.selected.saturating_sub(5);
            needs_redraw = true;
        }
        KeyCode::PageDown => {
            let next = panel.selected.saturating_add(5);
            panel.selected = usize::min(next, panel.rows.len().saturating_sub(1));
            needs_redraw = true;
        }
        KeyCode::Enter => {
            let selected_theme = panel
                .theme_ids
                .get(panel.selected)
                .and_then(|value| parse_theme_name(value));
            app.overlays.local_panel = None;
            if let Some(theme) = selected_theme {
                if !app.runtime_info.supports_theme_set {
                    app.push_line(LogKind::Status, "Theme update unavailable");
                } else if app.rpc_pending.has_slot(PendingRpcSlot::ThemeSet) {
                    app.push_line(LogKind::Status, "Theme update request already running");
                } else {
                    let id = tx.next_id();
                    app.rpc_pending.insert(id.clone(), PendingRpc::ThemeSet);
                    if let Err(error) = send_theme_set(tx, &id, theme.as_str()) {
                        app.rpc_pending.remove_slot(PendingRpcSlot::ThemeSet);
                        app.push_error_report("send error", error.to_string());
                    }
                }
            }
            needs_redraw = true;
        }
        _ => {}
    }
    Some(needs_redraw)
}

pub(crate) fn handle_model_list_panel_key(
    app: &mut AppState,
    key: KeyCode,
    tx: &mut dyn RuntimeTx,
) -> Option<bool> {
    let Some(LocalPanel::ModelList { panel, scope }) = app.overlays.local_panel.as_mut() else {
        return None;
    };
    match key {
        KeyCode::Esc => app.overlays.local_panel = None,
        KeyCode::Enter => {
            let model = panel.item_ids.get(panel.selected).cloned();
            let scope = *scope;
            app.overlays.local_panel = None;
            if let Some(model) = model {
                let provider = app.runtime_info.current_provider.clone();
                open_reasoning_picker(app, provider.as_deref(), model, scope, tx);
            }
        }
        _ => return Some(navigate_model_list(panel, key)),
    }
    Some(true)
}

pub(crate) fn navigate_model_list(panel: &mut ModelListPanelState, key: KeyCode) -> bool {
    match key {
        KeyCode::Up => {
            panel.selected = panel.selected.saturating_sub(1);
        }
        KeyCode::Down => {
            if panel.selected + 1 < panel.item_ids.len() {
                panel.selected += 1;
            }
        }
        KeyCode::PageUp => {
            panel.selected = panel.selected.saturating_sub(5);
        }
        KeyCode::PageDown => {
            let next = panel.selected.saturating_add(5);
            panel.selected = usize::min(next, panel.item_ids.len().saturating_sub(1));
        }
        KeyCode::Tab => {
            panel.view_mode = panel.view_mode.toggle();
        }
        _ => return false,
    }
    true
}

pub(crate) fn handle_update_picker_key(
    app: &mut AppState,
    key: KeyCode,
    effects: &mut Vec<Effect>,
) -> Option<bool> {
    let Some(LocalPanel::UpdatePicker(picker)) = app.overlays.local_panel.as_mut() else {
        return None;
    };
    if key == KeyCode::Enter
        && !app
            .render_state
            .drawn_update_choice
            .as_ref()
            .is_some_and(|(id, selected)| *id == picker.id && *selected == picker.selected)
    {
        app.push_line(
            LogKind::Status,
            "Resize the terminal to see the selected update mode, or press Esc to cancel.",
        );
        return Some(true);
    }
    app.render_state.drawn_update_choice = None;
    if matches!(key, KeyCode::Enter | KeyCode::Esc) {
        if let Some(LocalPanel::UpdatePicker(picker)) = app.overlays.local_panel.take() {
            effects.extend(crate::app::self_update::finish_picker(
                app,
                picker,
                key == KeyCode::Enter,
            ));
        }
        return Some(true);
    }
    Some(navigate_pick_list(
        &mut picker.selected,
        picker.items.len(),
        key,
    ))
}

pub(crate) fn handle_shell_rule_picker_key(
    app: &mut AppState,
    key: KeyCode,
    tx: &mut dyn RuntimeTx,
) -> Option<bool> {
    let Some(LocalPanel::ShellRulePicker(picker)) = app.overlays.local_panel.as_mut() else {
        return None;
    };
    if let Some(handled) = handle_pick_review_key(&mut picker.review_offset, key) {
        return Some(handled);
    }
    if matches!(key, KeyCode::Enter | KeyCode::Esc) {
        if let Some(LocalPanel::ShellRulePicker(picker)) = app.overlays.local_panel.take() {
            if key == KeyCode::Enter {
                super::shell_rules::select(app, tx, picker);
            }
        }
        return Some(true);
    }
    Some(navigate_pick_list(
        &mut picker.selected,
        picker.items.len(),
        key,
    ))
}

pub(crate) fn handle_sandbox_picker_key(
    app: &mut AppState,
    key: KeyCode,
    tx: &mut dyn RuntimeTx,
) -> Option<bool> {
    let Some(LocalPanel::SandboxPicker(picker)) = app.overlays.local_panel.as_mut() else {
        return None;
    };
    if key == KeyCode::Enter {
        if let Some(item) = picker.items.get(picker.selected) {
            if picker
                .unavailable
                .get(picker.selected)
                .copied()
                .unwrap_or(false)
            {
                let label = item
                    .label
                    .strip_suffix(" (unavailable)")
                    .unwrap_or(&item.label)
                    .to_owned();
                app.push_line(
                    LogKind::Status,
                    format!("{label} is unavailable on this platform."),
                );
                return Some(true);
            }
        }
    }
    if matches!(key, KeyCode::Enter | KeyCode::Esc) {
        if let Some(LocalPanel::SandboxPicker(picker)) = app.overlays.local_panel.take() {
            if key == KeyCode::Enter {
                super::runtime_response::sandbox::select_sandbox_picker(app, tx, picker);
            }
        }
        return Some(true);
    }
    Some(navigate_pick_list(
        &mut picker.selected,
        picker.items.len(),
        key,
    ))
}

pub(crate) fn navigate_pick_list(selected: &mut usize, len: usize, key: KeyCode) -> bool {
    match key {
        KeyCode::Up => *selected = selected.saturating_sub(1),
        KeyCode::Down => {
            if *selected + 1 < len {
                *selected += 1;
            }
        }
        KeyCode::Char(ch) if ch.is_ascii_digit() => {
            let index = ch.to_digit(10).unwrap_or(0) as usize;
            if index > 0 && index <= len {
                *selected = index - 1;
            }
        }
        _ => return false,
    }
    true
}

pub(crate) fn handle_pick_review_key(
    review_offset: &mut Option<usize>,
    key: KeyCode,
) -> Option<bool> {
    if let Some(offset) = review_offset.as_mut() {
        match key {
            KeyCode::Esc | KeyCode::Char('d' | 'D') => *review_offset = None,
            KeyCode::Up => *offset = offset.saturating_sub(1),
            KeyCode::Down => *offset = offset.saturating_add(1),
            KeyCode::PageUp => *offset = offset.saturating_sub(8),
            KeyCode::PageDown => *offset = offset.saturating_add(8),
            KeyCode::Home => *offset = 0,
            _ => return Some(false),
        }
        return Some(true);
    }
    if matches!(key, KeyCode::Char('d' | 'D')) {
        *review_offset = Some(0);
        return Some(true);
    }
    None
}

pub(crate) fn handle_session_list_panel_key(
    app: &mut AppState,
    key: KeyCode,
    tx: &mut dyn RuntimeTx,
) -> Option<bool> {
    let Some(LocalPanel::SessionList(panel)) = app.overlays.local_panel.as_mut() else {
        return None;
    };
    let mut needs_redraw = false;
    match key {
        KeyCode::Esc => {
            app.rpc_pending.remove_slot(PendingRpcSlot::SessionList);
            app.overlays.local_panel = None;
            needs_redraw = true;
        }
        KeyCode::Enter => {
            if app.rpc_pending.has_shell_rule_run() {
                app.push_line(
                    LogKind::Status,
                    "Wait for the /permissions command to finish before changing sessions.",
                );
                return Some(true);
            }
            let selected = panel.selected;
            let session_id = panel.session_ids.get(selected).cloned();
            app.rpc_pending.remove_slot(PendingRpcSlot::SessionList);
            app.overlays.local_panel = None;
            if let Some(session_id) = session_id {
                if app.runtime_info.session_id.as_ref() != Some(&session_id) {
                    app.runtime_info.attachment_session_epoch += 1;
                    app.discard_composer_attachments();
                    app.image_preview.forget();
                }
                app.runtime_info.session_id = Some(session_id.clone());
                let short_id: String = session_id.chars().take(8).collect();
                app.push_line(LogKind::Status, format!("Resuming session {short_id}"));
                app.push_line(LogKind::Space, "");
                request_session_open(app, tx, &session_id);
                request_session_history(app, tx, &session_id);
            }
            needs_redraw = true;
        }
        KeyCode::Up => {
            panel.selected = panel.selected.saturating_sub(1);
            needs_redraw = true;
        }
        KeyCode::Down => {
            if panel.selected + 1 < panel.rows.len() {
                panel.selected += 1;
                needs_redraw = true;
            }
        }
        KeyCode::PageUp => {
            panel.selected = panel.selected.saturating_sub(5);
            needs_redraw = true;
        }
        KeyCode::PageDown => {
            let next = panel.selected.saturating_add(5);
            panel.selected = usize::min(next, panel.rows.len().saturating_sub(1));
            needs_redraw = true;
        }
        KeyCode::Char('a') | KeyCode::Char('A') => {
            let scope = panel.next_scope(app.runtime_info.supports_session_list_repository);
            request_session_list(app, tx, scope);
            needs_redraw = true;
        }
        _ => {}
    }
    Some(needs_redraw)
}

pub(crate) fn handle_provider_picker_key(
    app: &mut AppState,
    key: KeyCode,
    tx: &mut dyn RuntimeTx,
) -> Option<bool> {
    let Some(LocalPanel::ProviderPicker(picker)) = app.overlays.local_panel.as_mut() else {
        return None;
    };
    let mut needs_redraw = false;
    match key {
        KeyCode::Esc => {
            app.overlays.local_panel = None;
            needs_redraw = true;
        }
        KeyCode::Up => {
            if picker.selected > 0 {
                picker.selected -= 1;
                needs_redraw = true;
            }
        }
        KeyCode::Down => {
            if picker.selected + 1 < picker.providers.len() {
                picker.selected += 1;
                needs_redraw = true;
            }
        }
        KeyCode::Enter => {
            let provider = picker.providers.get(picker.selected).cloned();
            let mode = picker.mode;
            let scope = picker.scope;
            app.overlays.local_panel = None;
            if let Some(provider) = provider {
                let include_details = matches!(mode, ModelListMode::List);
                if let Err(error) = super::send_tracked_rpc(
                    &mut app.rpc_pending,
                    tx,
                    PendingRpc::ModelList { mode, scope },
                    |tx, id| send_model_list(tx, id, Some(&provider), include_details),
                ) {
                    app.push_error_report("send error", error.to_string());
                }
            }
            needs_redraw = true;
        }
        _ => {}
    }
    Some(needs_redraw)
}

pub(crate) fn handle_model_picker_key(
    app: &mut AppState,
    key: KeyCode,
    tx: &mut dyn RuntimeTx,
) -> Option<bool> {
    let Some(LocalPanel::ModelPicker(picker)) = app.overlays.local_panel.as_mut() else {
        return None;
    };
    let mut needs_redraw = false;
    match key {
        KeyCode::Esc => {
            app.overlays.local_panel = None;
            needs_redraw = true;
        }
        KeyCode::Up => {
            if picker.selected > 0 {
                picker.selected -= 1;
                needs_redraw = true;
            }
        }
        KeyCode::Down => {
            if picker.selected + 1 < picker.models.len() {
                picker.selected += 1;
                needs_redraw = true;
            }
        }
        KeyCode::Enter => {
            let model = picker.models.get(picker.selected).cloned();
            app.overlays.local_panel = None;
            if let Some(model) = model {
                let provider = app.runtime_info.current_provider.clone();
                open_reasoning_picker(app, provider.as_deref(), model, ModelSetScope::Config, tx);
            }
            needs_redraw = true;
        }
        _ => {}
    }
    Some(needs_redraw)
}

pub(crate) fn handle_reasoning_picker_key(
    app: &mut AppState,
    key: KeyCode,
    tx: &mut dyn RuntimeTx,
) -> Option<bool> {
    let Some(LocalPanel::ReasoningPicker(picker)) = app.overlays.local_panel.as_mut() else {
        return None;
    };
    let mut needs_redraw = false;
    match key {
        KeyCode::Esc => {
            app.overlays.local_panel = None;
            needs_redraw = true;
        }
        KeyCode::Up => {
            if picker.selected > 0 {
                picker.selected -= 1;
                needs_redraw = true;
            }
        }
        KeyCode::Down => {
            if picker.selected + 1 < picker.levels.len() {
                picker.selected += 1;
                needs_redraw = true;
            }
        }
        KeyCode::Enter => {
            let provider = picker.provider.clone();
            let model = picker.model.clone();
            let scope = picker.scope;
            let reasoning = picker.levels.get(picker.selected).cloned();
            app.overlays.local_panel = None;
            if let Some(reasoning) = reasoning {
                if let Err(error) = super::send_tracked_rpc(
                    &mut app.rpc_pending,
                    tx,
                    PendingRpc::ModelSet,
                    |tx, id| {
                        send_model_set(
                            tx,
                            id,
                            provider.as_deref(),
                            &model,
                            Some(&reasoning),
                            None,
                            Some(scope.as_str()),
                            false,
                        )
                    },
                ) {
                    app.push_error_report("send error", error.to_string());
                }
            }
            needs_redraw = true;
        }
        _ => {}
    }
    Some(needs_redraw)
}

#[cfg(test)]
mod reasoning_level_tests {
    use super::{
        handle_model_picker_key, handle_skills_list_panel_key, request_session_history,
        request_session_list, request_session_open, REASONING_LEVELS,
    };
    use crate::app::runtime::MockRuntimeTx;
    use crate::app::state::{SkillsListItemState, SkillsListPanelState, SkillsScopeFilter};
    use crate::app::{AppState, LocalPanel, ModelPickerState, PendingRpc, PendingRpcSlot};
    use crate::protocol::SessionListScope;
    use crossterm::event::{KeyCode, KeyModifiers};

    #[test]
    fn reasoning_picker_includes_max_after_xhigh() {
        assert_eq!(REASONING_LEVELS, ["low", "medium", "high", "xhigh", "max"]);
    }

    #[test]
    fn model_picker_enter_keeps_the_new_reasoning_picker() {
        let mut app = AppState::default();
        let mut tx = MockRuntimeTx::default();
        app.overlays.local_panel = Some(LocalPanel::ModelPicker(ModelPickerState {
            models: vec!["model".into()],
            selected: 0,
        }));

        assert_eq!(
            handle_model_picker_key(&mut app, KeyCode::Enter, &mut tx),
            Some(true)
        );
        assert!(matches!(
            app.overlays.local_panel,
            Some(LocalPanel::ReasoningPicker(ref picker)) if picker.model == "model"
        ));
    }

    #[test]
    fn read_only_request_send_failure_clears_own_slot_without_dropping_others() {
        let mut app = AppState::default();
        app.rpc_pending
            .insert("keep".into(), PendingRpc::SessionOpen);
        let mut tx = MockRuntimeTx::default();
        tx.fail_next = Some(std::io::ErrorKind::BrokenPipe);

        request_session_history(&mut app, &mut tx, "sess-1");
        assert!(!app.rpc_pending.has_slot(PendingRpcSlot::SessionHistory));
        assert_eq!(
            app.rpc_pending.slot_id(PendingRpcSlot::SessionOpen),
            Some("keep")
        );

        tx.fail_next = Some(std::io::ErrorKind::BrokenPipe);
        request_session_list(&mut app, &mut tx, SessionListScope::All);
        assert!(!app.rpc_pending.has_slot(PendingRpcSlot::SessionList));
        assert_eq!(
            app.rpc_pending.slot_id(PendingRpcSlot::SessionOpen),
            Some("keep")
        );
    }

    #[test]
    fn send_failure_preserves_existing_in_flight_rpc_in_same_slot() {
        let mut app = AppState::default();
        app.rpc_pending
            .insert("inflight-open".into(), PendingRpc::SessionOpen);
        let mut tx = MockRuntimeTx::default();
        tx.fail_next = Some(std::io::ErrorKind::BrokenPipe);

        request_session_open(&mut app, &mut tx, "sess-2");
        assert_eq!(
            app.rpc_pending.slot_id(PendingRpcSlot::SessionOpen),
            Some("inflight-open")
        );
    }

    #[test]
    fn skills_search_accepts_e_uppercase_e_and_space_and_toggles_with_ctrl_t() {
        let mut app = AppState::default();
        let mut panel = SkillsListPanelState {
            title: "Skills".into(),
            header: String::new(),
            rows: Vec::new(),
            filtered_indices: Vec::new(),
            items: vec![SkillsListItemState {
                name: "review-edge".into(),
                description: "Edge case review".into(),
                path: "/repo/.agents/skills/review-edge/SKILL.md".into(),
                scope: "repo".into(),
                enabled: true,
            }],
            selected: 0,
            search_query: String::new(),
            scope_filter: SkillsScopeFilter::All,
        };
        panel.rebuild();
        app.overlays.local_panel = Some(LocalPanel::SkillsList(panel));

        for ch in ['e', 'E', ' '] {
            assert_eq!(
                handle_skills_list_panel_key(&mut app, KeyCode::Char(ch), KeyModifiers::NONE),
                Some(true)
            );
        }
        let Some(LocalPanel::SkillsList(panel)) = &app.overlays.local_panel else {
            panic!("skills panel should remain open");
        };
        assert_eq!(panel.search_query, "eE ");
        assert!(panel.items[0].enabled);

        // Clear search so the item is selected, then toggle with Ctrl+T
        for _ in 0..3 {
            assert_eq!(
                handle_skills_list_panel_key(&mut app, KeyCode::Backspace, KeyModifiers::NONE),
                Some(true)
            );
        }
        assert_eq!(
            handle_skills_list_panel_key(&mut app, KeyCode::Char('t'), KeyModifiers::CONTROL),
            Some(true)
        );
        let Some(LocalPanel::SkillsList(panel)) = &app.overlays.local_panel else {
            panic!("skills panel should remain open");
        };
        assert_eq!(panel.search_query, "");
        assert!(!panel.items[0].enabled);
    }
}
