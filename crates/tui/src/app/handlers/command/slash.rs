use crate::app::runtime::{
    send_auth_logout, send_context_inspect, send_mcp_list, send_mcp_reload, send_model_set,
    send_run_start, send_skills_list, send_task_cancel, send_task_list, send_task_status,
    send_telemetry_get, send_theme_set, RuntimeTx,
};
use crate::app::state::{
    command_suggestion_rows, parse_theme_name, theme_options, LogKind, ThemeListPanelState,
};
use crate::app::ModelFastMode;
use crate::app::{
    AppState, ErrorDetailMode, LocalPanel, ModelListMode, ModelSetScope, PendingRpc,
    PendingRpcSlot, ProviderPickerState, SkillsScopeFilter,
};
use serde_json::json;

use super::{COMMAND_SUGGESTION_LIMIT, MODEL_PROVIDERS, TASKS_USAGE_MESSAGE};

fn parse_scope_filter(value: &str) -> Option<SkillsScopeFilter> {
    match value {
        "all" => Some(SkillsScopeFilter::All),
        "repo" => Some(SkillsScopeFilter::Repo),
        "user" => Some(SkillsScopeFilter::User),
        _ => None,
    }
}

pub(super) fn handle_compact_command<'a>(
    app: &mut AppState,
    tx: &mut dyn RuntimeTx,
    trimmed: &str,
    parts: &mut impl Iterator<Item = &'a str>,
) {
    if parts.next().is_some() {
        app.push_line(LogKind::Error, "usage: /compact");
        return;
    }
    if app.rpc_pending.has_slot(PendingRpcSlot::RunStart)
        || app.rpc_pending.has_slot(PendingRpcSlot::RunCancel)
        || app.rpc_pending.has_shell_rule_run()
        || app.is_running()
    {
        app.push_line(
            LogKind::Status,
            "Run is still active; wait for completion before running /compact.",
        );
        return;
    }
    app.input.record_history(trimmed);
    app.scroll_from_bottom = 0;
    app.last_assistant_text = None;
    app.push_line(LogKind::User, "> /compact");
    app.update_run_status("starting".to_string());
    app.push_line(LogKind::Status, "Starting forced compaction ...");
    let id = tx.next_id();
    app.rpc_pending.insert(id.clone(), PendingRpc::RunStart);
    if let Err(error) = send_run_start(
        tx,
        &id,
        app.runtime_info.session_id.as_deref(),
        json!({ "type": "text", "text": "" }),
        true,
    ) {
        app.rpc_pending.remove_slot(PendingRpcSlot::RunStart);
        app.update_run_status("error".to_string());
        app.push_error_report("send error", error.to_string());
    }
}

pub(super) fn handle_model_command<'a>(
    app: &mut AppState,
    tx: &mut dyn RuntimeTx,
    parts: &mut impl Iterator<Item = &'a str>,
) {
    let mut scope = ModelSetScope::Config;
    let mut next = parts.next();
    if matches!(next, Some("--session")) {
        scope = ModelSetScope::Session;
        next = parts.next();
    }
    if let Some(model) = next {
        if parts.next().is_some() {
            app.push_line(LogKind::Error, "usage: /model [--session] [provider/]name");
            return;
        }
        send_model_set_for_scope(app, tx, model, scope);
        return;
    }

    open_model_provider_picker(app, scope);
}

pub(super) fn handle_model_session_command<'a>(
    app: &mut AppState,
    tx: &mut dyn RuntimeTx,
    parts: &mut impl Iterator<Item = &'a str>,
) {
    if let Some(model) = parts.next() {
        if model == "reset" {
            if parts.next().is_some() {
                app.push_line(
                    LogKind::Error,
                    "usage: /model-session [provider/]name|reset",
                );
                return;
            }
            if matches!(
                app.overlays.local_panel,
                Some(
                    LocalPanel::ModelList { .. }
                        | LocalPanel::ReasoningPicker(_)
                        | LocalPanel::SkillsList(_)
                        | LocalPanel::ThemeList(_)
                )
            ) {
                app.overlays.local_panel = None;
            }
            if let Err(error) = crate::app::handlers::send_tracked_rpc(
                &mut app.rpc_pending,
                tx,
                PendingRpc::ModelSet,
                |tx, id| {
                    send_model_set(
                        tx,
                        id,
                        None,
                        "",
                        None,
                        None,
                        Some(ModelSetScope::Session.as_str()),
                        true,
                    )
                },
            ) {
                app.push_error_report("send error", error.to_string());
            }
            return;
        }
        if parts.next().is_some() {
            app.push_line(
                LogKind::Error,
                "usage: /model-session [provider/]name|reset",
            );
            return;
        }
        send_model_set_for_scope(app, tx, model, ModelSetScope::Session);
        return;
    }

    open_model_provider_picker(app, ModelSetScope::Session);
}

fn send_model_set_for_scope(
    app: &mut AppState,
    tx: &mut dyn RuntimeTx,
    model: &str,
    scope: ModelSetScope,
) {
    if matches!(
        app.overlays.local_panel,
        Some(
            LocalPanel::ModelList { .. }
                | LocalPanel::ReasoningPicker(_)
                | LocalPanel::SkillsList(_)
                | LocalPanel::ThemeList(_)
        )
    ) {
        app.overlays.local_panel = None;
    }
    let (provider, name) = model
        .split_once('/')
        .map(|(provider, name)| (Some(provider.to_string()), name))
        .unwrap_or_else(|| (app.runtime_info.current_provider.clone(), model));
    if let Err(error) = crate::app::handlers::send_tracked_rpc(
        &mut app.rpc_pending,
        tx,
        PendingRpc::ModelSet,
        |tx, id| {
            send_model_set(
                tx,
                id,
                provider.as_deref(),
                name,
                None,
                None,
                Some(scope.as_str()),
                false,
            )
        },
    ) {
        app.push_error_report("send error", error.to_string());
    }
}

fn open_model_provider_picker(app: &mut AppState, scope: ModelSetScope) {
    let providers = if app.runtime_info.model_providers.is_empty() {
        MODEL_PROVIDERS
            .iter()
            .map(|provider| provider.to_string())
            .collect::<Vec<_>>()
    } else {
        app.runtime_info.model_providers.clone()
    };
    let selected = app
        .runtime_info
        .current_provider
        .as_ref()
        .and_then(|current| providers.iter().position(|p| p == current))
        .unwrap_or(0);
    if providers.is_empty() {
        app.push_line(LogKind::Error, "no model providers available");
    } else {
        app.overlays.local_panel = Some(LocalPanel::ProviderPicker(ProviderPickerState {
            providers,
            selected,
            mode: ModelListMode::List,
            scope,
        }));
    }
}

pub(super) fn handle_fast_command<'a>(
    app: &mut AppState,
    tx: &mut dyn RuntimeTx,
    parts: &mut impl Iterator<Item = &'a str>,
) {
    let requested = match parts.next() {
        None | Some("toggle") => match app.runtime_info.current_fast {
            Some(ModelFastMode::Fast | ModelFastMode::Ultrafast) => ModelFastMode::Off,
            _ => ModelFastMode::Fast,
        },
        Some("on") | Some("true") | Some("enable") | Some("enabled") => ModelFastMode::Fast,
        Some("off") | Some("false") | Some("disable") | Some("disabled") => ModelFastMode::Off,
        Some("ultrafast") => ModelFastMode::Ultrafast,
        Some(_) => {
            app.push_line(LogKind::Error, "usage: /fast [on|off|toggle|ultrafast]");
            return;
        }
    };
    if parts.next().is_some() {
        app.push_line(LogKind::Error, "usage: /fast [on|off|toggle|ultrafast]");
        return;
    }
    if requested == ModelFastMode::Ultrafast && !app.runtime_info.supports_model_ultrafast {
        app.push_line(
            LogKind::Error,
            "This runtime does not support Ultrafast; update the runtime first.",
        );
        return;
    }
    let Some(model) = app.runtime_info.current_model.clone() else {
        app.push_line(LogKind::Error, "No current model; use /model first.");
        return;
    };
    if matches!(
        app.overlays.local_panel,
        Some(
            LocalPanel::ModelList { .. }
                | LocalPanel::ReasoningPicker(_)
                | LocalPanel::SkillsList(_)
                | LocalPanel::ThemeList(_)
        )
    ) {
        app.overlays.local_panel = None;
    }
    let scope = if app.runtime_info.current_model_source.as_deref() == Some("session") {
        ModelSetScope::Session
    } else {
        ModelSetScope::Config
    };
    let provider = app.runtime_info.current_provider.clone();
    if let Err(error) = crate::app::handlers::send_tracked_rpc(
        &mut app.rpc_pending,
        tx,
        PendingRpc::ModelSet,
        |tx, id| {
            send_model_set(
                tx,
                id,
                provider.as_deref(),
                &model,
                None,
                Some(requested),
                Some(scope.as_str()),
                false,
            )
        },
    ) {
        app.push_error_report("send error", error.to_string());
    }
}

pub(super) fn handle_context_command<'a>(
    app: &mut AppState,
    tx: &mut dyn RuntimeTx,
    parts: &mut impl Iterator<Item = &'a str>,
) {
    if !app.runtime_info.supports_context_inspect {
        app.push_line(LogKind::Status, "Context inspect unavailable");
        return;
    }
    let first_arg = parts.next();
    let (include_agents, include_skills) = match first_arg {
        None => (true, true),
        Some("brief") => (false, false),
        Some(_) => {
            app.push_line(LogKind::Error, "usage: /context [brief]");
            return;
        }
    };
    if parts.next().is_some() {
        app.push_line(LogKind::Error, "usage: /context [brief]");
        return;
    }
    if matches!(
        app.overlays.local_panel,
        Some(LocalPanel::SkillsList(_) | LocalPanel::ThemeList(_))
    ) {
        app.overlays.local_panel = None;
    }
    if let Err(error) = crate::app::handlers::send_tracked_rpc(
        &mut app.rpc_pending,
        tx,
        PendingRpc::ContextInspect,
        |tx, id| send_context_inspect(tx, id, include_agents, include_skills),
    ) {
        app.push_error_report("send error", error.to_string());
    }
}

pub(super) fn handle_skills_command<'a>(
    app: &mut AppState,
    tx: &mut dyn RuntimeTx,
    parts: &mut impl Iterator<Item = &'a str>,
) {
    if !app.runtime_info.supports_skills_list {
        app.push_line(LogKind::Status, "Skills list unavailable");
        return;
    }
    if app.rpc_pending.has_slot(PendingRpcSlot::SkillsList) {
        app.push_line(LogKind::Status, "Skills list request already running");
        return;
    }

    let mut query_parts = Vec::new();
    let mut scope_filter = SkillsScopeFilter::All;
    let mut has_scope = false;
    let mut force_reload = false;
    let mut pending_scope_value = false;

    for part in parts {
        if pending_scope_value {
            let Some(parsed) = parse_scope_filter(part) else {
                app.push_line(
                    LogKind::Error,
                    "usage: /skills [query] [all|repo|user] [--reload] [--scope <all|repo|user>]",
                );
                return;
            };
            scope_filter = parsed;
            has_scope = true;
            pending_scope_value = false;
            continue;
        }

        if part == "--reload" {
            force_reload = true;
            continue;
        }
        if part == "--scope" {
            pending_scope_value = true;
            continue;
        }
        if let Some(value) = part.strip_prefix("--scope=") {
            let Some(parsed) = parse_scope_filter(value) else {
                app.push_line(
                    LogKind::Error,
                    "usage: /skills [query] [all|repo|user] [--reload] [--scope <all|repo|user>]",
                );
                return;
            };
            scope_filter = parsed;
            has_scope = true;
            continue;
        }
        if !has_scope {
            if let Some(parsed) = parse_scope_filter(part) {
                scope_filter = parsed;
                has_scope = true;
                continue;
            }
        }
        query_parts.push(part.to_string());
    }

    if pending_scope_value {
        app.push_line(
            LogKind::Error,
            "usage: /skills [query] [all|repo|user] [--reload] [--scope <all|repo|user>]",
        );
        return;
    }

    let query = query_parts.join(" ");
    if matches!(
        app.overlays.local_panel,
        Some(
            LocalPanel::ModelList { .. }
                | LocalPanel::ReasoningPicker(_)
                | LocalPanel::SessionList(_)
                | LocalPanel::Context(_)
                | LocalPanel::SkillsList(_)
                | LocalPanel::ThemeList(_)
        )
    ) {
        app.overlays.local_panel = None;
    }
    let id = tx.next_id();
    app.rpc_pending.insert(
        id.clone(),
        PendingRpc::SkillsList {
            query: Some(query),
            scope: Some(scope_filter),
        },
    );
    if let Err(error) = send_skills_list(tx, &id, force_reload) {
        app.rpc_pending.remove_slot(PendingRpcSlot::SkillsList);
        app.push_error_report("send error", error.to_string());
    }
}

pub(super) fn handle_theme_command<'a>(
    app: &mut AppState,
    tx: &mut dyn RuntimeTx,
    parts: &mut impl Iterator<Item = &'a str>,
) {
    let arg = parts.next();
    if parts.next().is_some() {
        app.push_line(LogKind::Error, "usage: /theme [theme-name]");
        return;
    }

    let options = theme_options();
    if options.is_empty() {
        app.push_line(LogKind::Error, "theme options unavailable");
        return;
    }

    if let Some(value) = arg {
        let Some(target) = parse_theme_name(value) else {
            app.push_line(LogKind::Error, format!("unknown theme: {value}"));
            return;
        };
        if !app.runtime_info.supports_theme_set {
            app.push_line(LogKind::Status, "Theme update unavailable");
            return;
        }
        if app.rpc_pending.has_slot(PendingRpcSlot::ThemeSet) {
            app.push_line(LogKind::Status, "Theme update request already running");
            return;
        }
        let id = tx.next_id();
        app.rpc_pending.insert(id.clone(), PendingRpc::ThemeSet);
        if let Err(error) = send_theme_set(tx, &id, target.as_str()) {
            app.rpc_pending.remove_slot(PendingRpcSlot::ThemeSet);
            app.push_error_report("send error", error.to_string());
            return;
        }
        if matches!(app.overlays.local_panel, Some(LocalPanel::ThemeList(_))) {
            app.overlays.local_panel = None;
        }
        return;
    }

    let active = crate::app::theme::active_theme_name();

    let mut rows = Vec::with_capacity(options.len());
    let mut theme_ids = Vec::with_capacity(options.len());
    let mut selected = 0_usize;
    for (index, option) in options.iter().enumerate() {
        let id = option.name.as_str();
        let aliases = option.name.aliases();
        let alias_suffix = if aliases.is_empty() {
            String::new()
        } else {
            format!(" (alias: {})", aliases.join(","))
        };
        let marker = if option.name == active { "✓" } else { " " };
        rows.push(format!(
            "{marker} {:<8} - {}{}",
            id, option.preview, alias_suffix
        ));
        theme_ids.push(id.to_string());
        if option.name == active {
            selected = index;
        }
    }

    let header = "Enter: apply & save theme  Esc: close".to_string();

    app.overlays.local_panel = Some(LocalPanel::ThemeList(ThemeListPanelState {
        title: "Theme picker".to_string(),
        header,
        rows,
        theme_ids,
        selected,
    }));
}

pub(super) fn handle_mcp_command<'a>(
    app: &mut AppState,
    tx: &mut dyn RuntimeTx,
    parts: &mut impl Iterator<Item = &'a str>,
) {
    let first = parts.next();
    if first == Some("reload") {
        if !app.runtime_info.supports_mcp_reload {
            app.push_line(LogKind::Status, "MCP reload unavailable");
            return;
        }
        if app.rpc_pending.has_slot(PendingRpcSlot::McpReload) {
            app.push_line(LogKind::Status, "MCP reload already in progress");
            return;
        }
        let server_id = parts.next();
        if parts.next().is_some() {
            app.push_line(LogKind::Error, "usage: /mcp reload [server-id]");
            return;
        }
        if matches!(
            app.overlays.local_panel,
            Some(LocalPanel::SkillsList(_) | LocalPanel::ThemeList(_))
        ) {
            app.overlays.local_panel = None;
        }
        if let Err(error) = crate::app::handlers::send_tracked_rpc(
            &mut app.rpc_pending,
            tx,
            PendingRpc::McpReload,
            |tx, id| send_mcp_reload(tx, id, server_id),
        ) {
            app.push_error_report("send error", error.to_string());
        }
        return;
    }

    if !app.runtime_info.supports_mcp_list {
        app.push_line(LogKind::Status, "MCP status unavailable");
        return;
    }
    let (scope, detail_id) = match first {
        Some("configured") | Some("--configured") => {
            if parts.next().is_some() {
                app.push_line(
                    LogKind::Error,
                    "usage: /mcp [server-id | configured | reload [server-id]]",
                );
                return;
            }
            ("configured", None)
        }
        other => {
            if parts.next().is_some() {
                app.push_line(
                    LogKind::Error,
                    "usage: /mcp [server-id | configured | reload [server-id]]",
                );
                return;
            }
            ("loaded", other.map(|value| value.to_string()))
        }
    };
    if matches!(
        app.overlays.local_panel,
        Some(LocalPanel::SkillsList(_) | LocalPanel::ThemeList(_))
    ) {
        app.overlays.local_panel = None;
    }
    if let Err(error) = crate::app::handlers::send_tracked_rpc(
        &mut app.rpc_pending,
        tx,
        PendingRpc::McpList { detail_id },
        |tx, id| send_mcp_list(tx, id, Some(scope)),
    ) {
        app.push_error_report("send error", error.to_string());
    }
}

pub(super) fn handle_help_command<'a>(
    app: &mut AppState,
    parts: &mut impl Iterator<Item = &'a str>,
) {
    if parts.next().is_some() {
        app.push_line(LogKind::Error, "usage: /help");
        return;
    }
    app.push_line(LogKind::Status, "Commands:");
    for row in command_suggestion_rows("/", COMMAND_SUGGESTION_LIMIT) {
        app.push_line(LogKind::Status, format!("  {row}"));
    }
    app.push_line(LogKind::Space, "");
}

pub(super) fn handle_tasks_command<'a>(
    app: &mut AppState,
    tx: &mut dyn RuntimeTx,
    parts: &mut impl Iterator<Item = &'a str>,
) {
    if !app.runtime_info.supports_tasks {
        app.push_line(LogKind::Status, "Tasks unavailable");
        return;
    }

    match parts.next() {
        None | Some("list") => {
            if parts.next().is_some() {
                app.push_line(LogKind::Error, TASKS_USAGE_MESSAGE);
                return;
            }
            if let Err(error) = crate::app::handlers::send_tracked_rpc(
                &mut app.rpc_pending,
                tx,
                PendingRpc::TaskList,
                send_task_list,
            ) {
                app.push_error_report("send error", error.to_string());
            }
        }
        Some("show") => {
            let Some(task_id) = parts.next() else {
                app.push_line(LogKind::Error, TASKS_USAGE_MESSAGE);
                return;
            };
            if parts.next().is_some() {
                app.push_line(LogKind::Error, TASKS_USAGE_MESSAGE);
                return;
            }
            if let Err(error) = crate::app::handlers::send_tracked_rpc(
                &mut app.rpc_pending,
                tx,
                PendingRpc::TaskStatus,
                |tx, id| send_task_status(tx, id, task_id),
            ) {
                app.push_error_report("send error", error.to_string());
            }
        }
        Some("cancel") => {
            let Some(task_id) = parts.next() else {
                app.push_line(LogKind::Error, TASKS_USAGE_MESSAGE);
                return;
            };
            if parts.next().is_some() {
                app.push_line(LogKind::Error, TASKS_USAGE_MESSAGE);
                return;
            }
            if let Err(error) = crate::app::handlers::send_tracked_rpc(
                &mut app.rpc_pending,
                tx,
                PendingRpc::TaskCancel,
                |tx, id| send_task_cancel(tx, id, task_id),
            ) {
                app.push_error_report("send error", error.to_string());
            }
        }
        Some(_) => {
            app.push_line(LogKind::Error, TASKS_USAGE_MESSAGE);
        }
    }
}

pub(super) fn handle_errors_command<'a>(
    app: &mut AppState,
    parts: &mut impl Iterator<Item = &'a str>,
) {
    match parts.next() {
        None => {
            app.push_line(
                LogKind::Status,
                format!(
                    "Error detail mode: {} (/errors summary|detail|show)",
                    app.error_detail_mode.label()
                ),
            );
        }
        Some("summary") => {
            if parts.next().is_some() {
                app.push_line(LogKind::Error, "usage: /errors [summary|detail|show]");
                return;
            }
            app.set_error_detail_mode(ErrorDetailMode::Summary);
            app.push_line(LogKind::Status, "Error detail mode set to summary.");
        }
        Some("detail") => {
            if parts.next().is_some() {
                app.push_line(LogKind::Error, "usage: /errors [summary|detail|show]");
                return;
            }
            app.set_error_detail_mode(ErrorDetailMode::Detail);
            app.push_line(LogKind::Status, "Error detail mode set to detail.");
        }
        Some("show") => {
            if parts.next().is_some() {
                app.push_line(LogKind::Error, "usage: /errors [summary|detail|show]");
                return;
            }
            let _ = app.show_last_error_detail();
        }
        Some(_) => {
            app.push_line(LogKind::Error, "usage: /errors [summary|detail|show]");
        }
    }
}

pub(super) fn handle_logout_command<'a>(
    app: &mut AppState,
    tx: &mut dyn RuntimeTx,
    trimmed: &str,
    parts: &mut impl Iterator<Item = &'a str>,
) {
    if app.rpc_pending.has_slot(PendingRpcSlot::RunStart)
        || app.rpc_pending.has_slot(PendingRpcSlot::RunCancel)
        || app.is_running()
    {
        app.push_line(
            LogKind::Status,
            "Run is still active; wait for completion before running /logout.",
        );
        return;
    }

    let provider = parts.next();
    if parts.next().is_some() {
        app.push_line(LogKind::Error, "usage: /logout [provider]");
        return;
    }
    if provider.is_some() && !app.runtime_info.supports_scoped_logout {
        app.push_line(
            LogKind::Error,
            "Runtime does not support named logout; update the runtime to use /logout <provider>.",
        );
        return;
    }

    app.input.record_history(trimmed);
    app.push_line(LogKind::User, format!("> {trimmed}"));
    if let Err(error) = crate::app::handlers::send_tracked_rpc(
        &mut app.rpc_pending,
        tx,
        PendingRpc::Logout,
        |tx, id| send_auth_logout(tx, id, true, provider),
    ) {
        app.push_error_report("send error", error.to_string());
    }
}

pub(super) fn handle_perf_command<'a>(
    app: &mut AppState,
    parts: &mut impl Iterator<Item = &'a str>,
) {
    let next = match parts.next() {
        None | Some("toggle") => !app.debug_perf_enabled,
        Some("on") | Some("true") | Some("enable") | Some("enabled") => true,
        Some("off") | Some("false") | Some("disable") | Some("disabled") => false,
        Some(_) => {
            app.push_line(LogKind::Error, "usage: /perf [on|off|toggle]");
            return;
        }
    };
    if parts.next().is_some() {
        app.push_line(LogKind::Error, "usage: /perf [on|off|toggle]");
        return;
    }
    app.debug_perf_enabled = next;
    app.push_line(
        LogKind::Status,
        format!(
            "Perf bar {} (Alt+P to toggle).",
            if next { "enabled" } else { "disabled" }
        ),
    );
}

pub(super) fn handle_stats_command<'a>(
    app: &mut AppState,
    tx: &mut dyn RuntimeTx,
    parts: &mut impl Iterator<Item = &'a str>,
) {
    if parts.next().is_some() {
        app.push_line(LogKind::Error, "usage: /stats");
        return;
    }
    let can_fetch = app.runtime_info.supports_telemetry;
    let panel =
        crate::app::handlers::runtime_response::telemetry::build_stats_panel(app, can_fetch);
    app.overlays.local_panel = Some(LocalPanel::Context(panel));
    if can_fetch {
        if let Err(error) = crate::app::handlers::send_tracked_rpc(
            &mut app.rpc_pending,
            tx,
            PendingRpc::TelemetryGet,
            send_telemetry_get,
        ) {
            app.push_error_report("send error", error.to_string());
        }
    }
}

#[cfg(test)]
mod responses_provider_tests {
    use super::*;

    #[test]
    fn configured_endpoint_is_selected_in_the_provider_picker() {
        let mut app = AppState::default();
        app.runtime_info.model_providers = vec!["openai".into(), "home".into()];
        app.runtime_info.current_provider = Some("home".into());
        open_model_provider_picker(&mut app, ModelSetScope::Session);
        let Some(LocalPanel::ProviderPicker(picker)) = app.overlays.local_panel else {
            panic!("provider picker expected");
        };
        assert_eq!(picker.providers, ["openai", "home"]);
        assert_eq!(picker.selected, 1);
        assert!(matches!(picker.scope, ModelSetScope::Session));
    }
}
