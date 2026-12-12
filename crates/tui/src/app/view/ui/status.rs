mod wave;

use crate::app::{AppState, LocalPanel, ModelFastMode, SessionListPanelState, StatusLineMode};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};

use super::super::theme::ui_colors;
use super::text::truncate_to_width;

pub(super) fn build_run_line(app: &AppState, width: usize) -> Line<'static> {
    let run_status = app.run_status.as_deref().unwrap_or("idle");
    let compact = width < 32;
    let status = if run_status == "awaiting_ui" {
        "awaiting input"
    } else {
        run_status
    };
    let show_stop = app.is_running() && app.runtime_info.active_run_id.is_some();
    // Align the separator with "completed · 1.2s" when the full stop hint fits.
    let mut label = if show_stop && width >= 22 {
        format!(" {status:<9} · Esc stop")
    } else if show_stop {
        format!(" {status} · Esc stop")
    } else {
        format!(" {status}")
    };
    if !show_stop && app.cleared_draft.is_some() && app.input.buffer.is_empty() {
        label.push_str(" · Ctrl+Z restore draft");
    }
    if app.streamed_completion && !app.is_running() {
        if let Some(duration) = app.run_duration() {
            label.push_str(&format!(" · {:.1}s", duration.as_secs_f64()));
        }
    }
    let theme = ui_colors();
    let style = match run_status {
        "starting" | "running" | "awaiting_ui" => Style::default().fg(theme.run_ready_fg),
        "completed" => Style::default().fg(theme.run_completed_fg),
        "cancelled" => Style::default()
            .fg(theme.run_cancelled_fg)
            .add_modifier(theme.low_emphasis_modifier),
        "error" => Style::default()
            .fg(theme.run_error_fg)
            .add_modifier(Modifier::BOLD),
        _ => Style::default()
            .fg(theme.log_muted_fg)
            .add_modifier(theme.low_emphasis_modifier),
    };
    let mut line = if app.run_animation_active() {
        wave::run_wave(app, compact, &theme.run_wave)
    } else {
        let marker = if compact { "●" } else { " ● " };
        Line::from(Span::styled(marker, style))
    };
    line.spans.push(Span::styled(label, style));
    let Some(snapshot) = app.goal.snapshot(app.runtime_info.session_id.as_deref()) else {
        return line;
    };
    let (Some(goal), Some(status)) = (&snapshot.goal, app.goal.status(snapshot)) else {
        return line;
    };
    let remaining = width.saturating_sub(line.width());
    let badge = format!(" · goal {status}");
    let badge_width = unicode_width::UnicodeWidthStr::width(badge.as_str());
    if remaining < badge_width {
        return line;
    }
    let suffix = if remaining > badge_width + 3 {
        let objective = crate::app::util::sanitize_paste(&goal.objective)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        format!(
            "{badge} · {}",
            truncate_to_width(&objective, remaining - badge_width - 3)
        )
    } else {
        badge
    };
    line.spans.push(Span::styled(
        suffix,
        Style::default().fg(theme.log_muted_fg),
    ));
    line
}

pub(super) fn build_status_line(app: &AppState) -> Line<'static> {
    let mut segments = Vec::new();
    if let Some(remote) = &app.remote {
        segments.push(remote.status_label());
    }
    if app.worktree_open.input_locked() {
        segments.push("Opening checkout…".to_owned());
    }
    if let Some(checkout) = app
        .current_checkout
        .as_ref()
        .filter(|checkout| checkout.visible)
    {
        let label = checkout.label();
        segments.push(if app.remote.is_some() {
            codelia_runtime_client::sanitize_remote_display(&label)
        } else {
            label.replace(char::is_control, " ")
        });
    }
    if let Some(notice) = app.selection_notice.as_ref() {
        segments.push(notice.clone());
    }
    if app.remote.is_none() {
        if let Some(mode @ ("readonly" | "full-access")) = app.runtime_info.sandbox_mode.as_deref()
        {
            segments.push(format!("sandbox: {mode}"));
        }
    }
    if app.auto_review_confined_launch_inherited
        && app.runtime_info.sandbox_mode.as_deref() != Some("full-access")
    {
        segments.push("Auto approve (inherited)".to_owned());
    }
    if !app.overlays.runtime_dialogs.is_any_open() {
        if let Some(LocalPanel::SessionList(panel)) = &app.overlays.local_panel {
            let current = SessionListPanelState::scope_label(&panel.scope);
            let next = panel.next_scope(app.runtime_info.supports_session_list_repository);
            let next = SessionListPanelState::scope_label(&next);
            segments.push(format!(
                "{current} · A: {next} · Enter: resume · Esc: close"
            ));
        }
    }
    match app.status_line_mode {
        StatusLineMode::Info => {
            let provider = app.runtime_info.current_provider.as_deref().unwrap_or("-");
            let model = app.runtime_info.current_model.as_deref().unwrap_or("-");
            let reasoning = app.runtime_info.current_reasoning.as_deref().unwrap_or("-");
            let label = if app.runtime_info.current_model_source.as_deref() == Some("session") {
                "model~"
            } else {
                "model"
            };
            let fast = match app.runtime_info.current_fast {
                Some(ModelFastMode::Fast) => " ⚡",
                Some(ModelFastMode::Ultrafast) => " ⚡ ultrafast",
                _ => "",
            };
            segments.push(format!("{label}: {provider}/{model} [{reasoning}{fast}]"));
            if let Some(tps) = app.runtime_info.last_llm_tps {
                segments.push(format!("TPS: {tps:.1}"));
            }
            if let Some(percent) = app.context_left_percent {
                segments.push(format!("context left: {percent}%"));
            }
            let count = app.referenced_attachment_count();
            if count > 0 {
                segments.push(format!("attachments: {count}"));
            }
            if !app.in_flight_steers.is_empty() {
                segments.push(format!("steering: {}", app.in_flight_steers.len()));
            }
            if !app.pending_prompt_queue.is_empty() {
                segments.push(format!("queue: {}", app.pending_prompt_queue.len()));
            }
            if app.is_running() && app.runtime_info.supports_run_steer {
                segments.push(format!("enter: {}", app.active_run_submit_mode.label()));
            }
            if app.bang_input_mode {
                segments.push("mode: !shell".to_string());
            }
            segments.push("Alt+H help".to_string());
        }
        StatusLineMode::Telemetry => {
            let tps = app
                .telemetry
                .last_tps()
                .or(app.runtime_info.last_llm_tps)
                .map(|value| format!("{value:.1}"))
                .unwrap_or_else(|| "-".to_string());
            segments.push(format!("tps: {tps}"));
            segments.push("Alt+T info".to_string());
            if let Some(ttft) = app.telemetry.last_ttft_ms() {
                segments.push(format!("ttft: {}", format_compact_ms(ttft)));
            } else if let Some(lat) = app.telemetry.last_latency_ms() {
                segments.push(format!("lat: {}", format_compact_ms(lat)));
            }
            let totals = app.telemetry.session_totals();
            if let Some(ratio) = totals.cache_read_ratio() {
                segments.push(format!(
                    "cache: {ratio:.0}% ({}/{})",
                    totals.cache_hit_calls, totals.calls
                ));
            } else {
                segments.push("cache: -".to_string());
            }
            segments.push(format!(
                "tok: {}/{}",
                format_compact_count(totals.input_tokens),
                format_compact_count(totals.output_tokens)
            ));
            if let Some(cost) = totals.cost_usd {
                segments.push(format!("cost: {}", format_compact_cost(cost)));
            }
            if let Some(percent) = app.context_left_percent {
                segments.push(format!("ctx: {percent}%"));
            }
            segments.push("Alt+P perf".to_string());
            segments.push("/stats".to_string());
            segments.push("Alt+H help".to_string());
        }
    }
    let status_text = segments.join("  •  ");
    let theme = ui_colors();
    Line::from(Span::styled(
        status_text,
        Style::default()
            .fg(theme.log_muted_fg)
            .add_modifier(theme.low_emphasis_modifier),
    ))
}

fn format_compact_count(value: u64) -> String {
    if value >= 1_000_000 {
        format!("{:.1}M", value as f64 / 1_000_000.0)
    } else if value >= 1_000 {
        format!("{:.1}k", value as f64 / 1_000.0)
    } else {
        value.to_string()
    }
}

fn format_compact_ms(ms: f64) -> String {
    if ms >= 1000.0 {
        format!("{:.2}s", ms / 1000.0)
    } else {
        format!("{ms:.0}ms")
    }
}

fn format_compact_cost(usd: f64) -> String {
    if usd < 0.01 {
        format!("${usd:.4}")
    } else {
        format!("${usd:.3}")
    }
}

pub(super) fn build_debug_perf_line(app: &AppState, width: usize) -> Line<'static> {
    if !app.debug_perf_enabled || width == 0 {
        return Line::default();
    }
    let mut text = String::new();
    // Reserve room for the full diagnostics shortcut. Keep each ASCII metric intact.
    let hint = "/stats";
    let mut add = |metric: String| {
        if text.len() + metric.len() + 2 + hint.len() <= width {
            text.push_str(&metric);
            text.push_str("  ");
        }
    };
    let totals = app.telemetry.session_totals();
    if let Some(tps) = app.telemetry.last_tps().or(app.runtime_info.last_llm_tps) {
        add(format!("{tps:.1} tok/s"));
    }
    if let Some(ratio) = totals.cache_read_ratio() {
        add(format!("cache {ratio:.0}%"));
    }
    if let Some(cost) = totals.cost_usd {
        add(format!("cost {}", format_compact_cost(cost)));
    }
    if app.perf.redraw_count > 0 {
        add(format!("frame p95 {:.1}ms", app.perf.frame.p95_ms()));
    }
    if let Some(ttft) = app.telemetry.last_ttft_ms() {
        add(format!("TTFT {}", format_compact_ms(ttft)));
    }
    if totals.calls > 0 {
        add(format!(
            "in {} out {}",
            format_compact_count(totals.input_tokens),
            format_compact_count(totals.output_tokens)
        ));
    }
    if width >= hint.len() {
        text.push_str(hint);
    }
    let theme = ui_colors();
    Line::from(Span::styled(
        text,
        Style::default()
            .fg(theme.debug_perf_fg)
            .add_modifier(theme.low_emphasis_modifier),
    ))
}

#[cfg(test)]
mod tests {
    use super::{build_debug_perf_line, build_run_line, build_status_line};
    use crate::app::state::StatusLineMode;
    use crate::app::theme::ui_colors;
    use crate::app::AppState;
    use std::time::{Duration, Instant};

    #[test]
    fn status_line_draws_inherited_auto_approve_and_session_scope_hint() {
        use crate::app::{LocalPanel, SessionListPanelState};
        use crate::protocol::SessionListScope;

        let mut app = AppState {
            auto_review_confined_launch_inherited: true,
            ..AppState::default()
        };
        app.runtime_info.supports_session_list_repository = true;
        app.overlays.local_panel = Some(LocalPanel::SessionList(SessionListPanelState {
            title: "Resume session".into(),
            header: String::new(),
            rows: vec![],
            session_ids: vec![],
            selected: 0,
            scope: SessionListScope::Repository,
        }));
        let status = build_status_line(&app).to_string();
        assert!(status.contains("Auto approve (inherited)"));
        assert!(status.contains("repository worktrees · A: all sessions"));
        app.runtime_info.sandbox_mode = Some("workspace-write".into());
        assert!(build_status_line(&app)
            .to_string()
            .contains("Auto approve (inherited)"));
        app.runtime_info.sandbox_mode = Some("full-access".into());
        assert!(!build_status_line(&app)
            .to_string()
            .contains("Auto approve (inherited)"));
        app.runtime_info.sandbox_mode = None;
        app.auto_review_confined_launch_inherited = false;
        assert!(!build_status_line(&app).to_string().contains("(inherited)"));
    }

    #[test]
    fn non_default_local_sandbox_mode_is_visible_in_status_line() {
        let mut app = AppState::default();
        app.runtime_info.sandbox_mode = Some("workspace-write".into());
        assert!(!build_status_line(&app).to_string().contains("sandbox:"));
        app.runtime_info.sandbox_mode = Some("full-access".into());
        assert!(build_status_line(&app)
            .to_string()
            .contains("sandbox: full-access"));
        app.runtime_info.sandbox_mode = Some("readonly".into());
        assert!(build_status_line(&app)
            .to_string()
            .contains("sandbox: readonly"));
    }

    #[test]
    fn checkout_label_and_opening_status_precede_model_info() {
        use crate::app::state::worktree::{CheckoutStatus, WorktreeOpenState};
        let mut app = AppState {
            current_checkout: Some(CheckoutStatus {
                root: "/fixture/feature".into(),
                branch: Some("topic/feature".into()),
                visible: true,
            }),
            ..AppState::default()
        };
        assert!(build_status_line(&app)
            .to_string()
            .starts_with("feature (topic/feature)"));
        app.worktree_open = WorktreeOpenState::Opening;
        assert!(build_status_line(&app)
            .to_string()
            .starts_with("Opening checkout…"));
    }

    #[test]
    fn perf_footer_fits_whole_metrics_and_links_to_details() {
        let mut app = AppState {
            debug_perf_enabled: true,
            ..AppState::default()
        };
        assert_eq!(build_debug_perf_line(&app, 60).to_string(), "/stats");
        app.runtime_info.last_llm_tps = Some(42.5);
        app.perf
            .record_frame(Duration::from_millis(3), Duration::from_millis(1));
        let full = build_debug_perf_line(&app, 60).to_string();
        assert_eq!(full, "42.5 tok/s  frame p95 3.0ms  /stats");
        assert_eq!(
            build_debug_perf_line(&app, 20).to_string(),
            "42.5 tok/s  /stats"
        );
        for width in 0..=60 {
            let line = build_debug_perf_line(&app, width);
            assert!(line.width() <= width);
            assert!(line.width() == 0 || line.to_string().ends_with("/stats"));
        }
    }

    #[test]
    fn perf_footer_keeps_metric_order_and_fills_gaps_with_shorter_values() {
        use crate::app::state::telemetry::tests::{sample_metrics, sample_summary};
        let mut app = AppState {
            debug_perf_enabled: true,
            ..Default::default()
        };
        app.telemetry.record_metrics(sample_metrics(
            1,
            600,
            Some(0.01),
            Some(sample_summary(1, 1200, Some(0.01))),
        ));
        app.perf
            .record_frame(Duration::from_millis(3), Duration::from_millis(1));
        let prefix = "50.0 tok/s  cache 60%  cost $0.010  ";
        let full = format!("{prefix}frame p95 3.0ms  TTFT 250ms  in 1.0k out 200  /stats");
        let narrow = format!("{prefix}TTFT 250ms  /stats");
        for expected in [full, narrow, format!("{prefix}/stats")] {
            assert_eq!(
                build_debug_perf_line(&app, expected.len()).to_string(),
                expected
            );
        }
    }

    #[test]
    fn status_line_telemetry_mode_displays_compact_metrics() {
        let mut app = AppState {
            status_line_mode: StatusLineMode::Telemetry,
            ..AppState::default()
        };
        app.runtime_info.last_llm_tps = Some(51.4);
        app.context_left_percent = Some(64);
        let text = build_status_line(&app).to_string();
        assert!(text.contains("tps: 51.4"));
        assert!(text.contains("Alt+T info"));
        assert!(text.contains("ctx: 64%"));
        assert!(text.contains("Alt+P perf"));
        assert!(text.contains("/stats"));
    }

    #[test]
    fn perf_footer_hides_when_disabled() {
        let app = AppState::default();
        assert_eq!(build_debug_perf_line(&app, 60).width(), 0);
    }

    #[test]
    fn status_line_shows_latest_completed_call_tps_when_available() {
        let mut app = AppState::default();
        assert!(!build_status_line(&app).spans[0].content.contains("TPS:"));
        app.runtime_info.last_llm_tps = Some(42.25);
        assert!(build_status_line(&app).spans[0]
            .content
            .contains("TPS: 42.2"));
    }

    #[test]
    fn idle_and_status_lines_use_explicit_muted_foreground() {
        let app = AppState::default();
        let expected = Some(ui_colors().log_muted_fg);

        assert_eq!(build_run_line(&app, 80).spans[0].style.fg, expected);
        assert_eq!(build_status_line(&app).spans[0].style.fg, expected);
    }

    #[test]
    fn run_line_pulses_at_constant_width_and_pauses_for_input() {
        let mut app = AppState::default();
        let start = Instant::now();
        assert!(!app.update_spinner(start));
        app.update_run_status("running".to_string());
        let first_frame = build_run_line(&app, 80);
        assert_eq!(build_run_line(&app, 32), first_frame);
        assert_eq!(first_frame.width(), 3 + " running".len());
        assert!(!app.update_spinner(start + Duration::from_millis(119)));

        let mut previous_frame = first_frame.clone();
        for step in 1..=8 {
            assert!(app.update_spinner(start + Duration::from_millis(120 * step)));
            let frame = build_run_line(&app, 80);
            assert_ne!(frame, previous_frame);
            assert_eq!(frame.width(), first_frame.width());
            previous_frame = frame;
        }

        app.update_run_status("awaiting_ui".to_string());
        let resumed_at = start + Duration::from_secs(2);
        assert!(!app.update_spinner(resumed_at));
        assert_eq!(build_run_line(&app, 80).to_string(), " ●  awaiting input");

        app.update_run_status("running".to_string());
        assert_eq!(build_run_line(&app, 80), first_frame);
        assert!(app.update_spinner(resumed_at + Duration::from_millis(120)));

        app.update_run_status("cancelled".to_string());
        assert!(!app.update_spinner(start + Duration::from_secs(3)));
        assert_eq!(build_run_line(&app, 80).to_string(), " ●  cancelled");
    }

    #[test]
    fn status_and_details_stay_aligned_through_completion_and_motion_toggle() {
        for (width, marker) in [(22, "●"), (31, "●"), (32, " ● "), (80, " ● ")] {
            let mut app = AppState::default();
            app.runtime_info.active_run_id = Some("r".into());
            app.update_run_status("running".into());
            let running = format!("{marker} running   · Esc stop");
            for tick in 0..48 {
                app.spinner_index = tick;
                let frame = build_run_line(&app, width);
                assert_eq!(frame.width(), running.chars().count());
                assert!(frame.to_string().ends_with(" running   · Esc stop"));
            }
            app.run_motion_enabled = false;
            assert!(!app.update_spinner(app.spinner_last_tick + Duration::from_secs(1)));
            assert_eq!(build_run_line(&app, width).to_string(), running);

            app.run_motion_enabled = true;
            app.update_run_status("completed".into());
            app.streamed_completion = true;
            app.run_elapsed = Some(Duration::from_millis(1200));
            let completed = build_run_line(&app, width).to_string();
            assert_eq!(completed, format!("{marker} completed · 1.2s"));
            assert_eq!(running.find('·'), completed.find('·'));
        }
    }

    #[test]
    fn reasoning_converges_while_text_moves_across_the_indicator() {
        let mut app = AppState::default();
        app.update_run_status("running".into());
        let calm = build_run_line(&app, 48);
        app.stream_pulse.level = 6;
        let text = build_run_line(&app, 48);
        app.stream_pulse.reasoning = true;
        let reasoning = build_run_line(&app, 48);
        assert_ne!(calm.to_string(), text.to_string());
        assert_ne!(text.spans[0].style, text.spans[2].style);
        assert_eq!(reasoning.spans[0].style, reasoning.spans[2].style);
        assert_eq!(reasoning.width(), text.width());
        app.run_motion_enabled = false;
        assert!(!app.update_spinner(app.spinner_last_tick + Duration::from_secs(1)));
        assert_eq!(app.stream_pulse.level, 0);
    }

    #[test]
    fn goal_preserves_the_same_indicator_and_stop_hint() {
        use crate::app::{goal, runtime::GoalNotification};
        let mut app = AppState::default();
        app.runtime_info.session_id = Some("s".into());
        app.runtime_info.active_run_id = Some("r".into());
        app.update_run_status("running".into());
        let running = build_run_line(&app, 80).to_string();
        let snapshot = serde_json::from_value(serde_json::json!({
            "session_id": "s", "can_continue": true,
            "goal": {
                "session_id":"s","goal_id":"g","revision":1,"objective":"Finish tests",
                "status":"active","token_budget":null,"tokens_used":0,"usage_known":true,
                "activation_id":"a","automatic_runs":0,"created_at":"now","updated_at":"now"
            }
        }))
        .unwrap();
        goal::notify(&mut app, GoalNotification::Updated(snapshot));
        assert_eq!(
            build_run_line(&app, 80).to_string(),
            format!("{running} · goal active · Finish tests")
        );
    }

    #[test]
    fn selection_notice_is_visible_in_info_mode() {
        let app = AppState {
            status_line_mode: StatusLineMode::Info,
            selection_notice: Some("Copied 4 chars".to_string()),
            ..AppState::default()
        };

        assert!(build_status_line(&app).spans[0]
            .content
            .starts_with("Copied 4 chars"));
    }

    #[test]
    fn selection_notice_is_visible_in_telemetry_mode() {
        let app = AppState {
            status_line_mode: StatusLineMode::Telemetry,
            selection_notice: Some("Copy failed: unavailable".to_string()),
            ..AppState::default()
        };

        assert!(build_status_line(&app).spans[0]
            .content
            .starts_with("Copy failed: unavailable"));
    }
}

#[cfg(test)]
mod fast_mode_tests {
    use super::*;
    #[test]
    fn status_distinguishes_ultrafast_from_fast() {
        let mut app = AppState {
            status_line_mode: StatusLineMode::Info,
            ..AppState::default()
        };
        app.runtime_info.current_fast = Some(ModelFastMode::Ultrafast);
        assert!(build_status_line(&app).to_string().contains("ultrafast"));
        app.runtime_info.current_fast = Some(ModelFastMode::Fast);
        let fast = build_status_line(&app).to_string();
        assert!(fast.contains('⚡'));
        assert!(!fast.contains("ultrafast"));
    }

    #[test]
    fn status_line_shows_steer_mode_and_in_flight_count_while_running() {
        use crate::app::{ActiveRunSubmitMode, InFlightSteer, PendingPromptRun};
        use serde_json::json;
        use std::time::Instant;

        let mut app = AppState::default();
        app.runtime_info.supports_run_steer = true;
        app.update_run_status("running".to_string());
        app.active_run_submit_mode = ActiveRunSubmitMode::Steer;
        app.in_flight_steers.push_back(InFlightSteer {
            client_steer_id: "cs-1".to_string(),
            server_steer_id: Some("s1".to_string()),
            unverified_steer_id: None,
            run_id: "run-1".to_string(),
            submitted_at: Instant::now(),
            submission: PendingPromptRun {
                seq: 1,
                queue_id: String::new(),
                queued_at: Instant::now(),
                preview: "steer".to_string(),
                user_text: "steer".to_string(),
                display_text: "steer".to_string(),
                image_descriptions: Vec::new(),
                input_payload: json!({"type":"text","text":"steer"}),
                attachment_count: 0,
                files: Default::default(),
                shell_result_count: 0,
                dispatch_attempts: 0,
            },
        });
        let text = build_status_line(&app).to_string();
        assert!(text.contains("steering: 1"));
        assert!(text.contains("enter: steer"));
    }
}
