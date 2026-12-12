use crate::app::state::{active_skill_mention_token, command_suggestions, skill_suggestion_rows};
use crate::app::AppState;

use super::types::PanelView;

const COMMAND_PANEL_LIMIT: usize = 6;
const QUEUE_PANEL_LIMIT: usize = 4;

fn queue_row(item: &crate::app::PendingPromptRun) -> String {
    let mut meta = Vec::new();
    if item.attachment_count > 0 {
        meta.push(format!("attachments:{}", item.attachment_count));
    }
    if item.shell_result_count > 0 {
        meta.push(format!("shell:{}", item.shell_result_count));
    }
    if meta.is_empty() {
        format!("{}  {}", item.queue_id, item.preview)
    } else {
        format!("{}  {} ({})", item.queue_id, item.preview, meta.join(", "))
    }
}

pub(super) fn build_queue_panel_view(app: &AppState) -> Option<PanelView> {
    if let Some(picker) = &app.overlays.queue_focus {
        let mut lines = Vec::new();
        let mut selected = None;
        if app.steerable_run_id() == Some(picker.run_id.as_str()) {
            for item in app.steerable_prompts() {
                if item.queue_id == picker.queue_id {
                    selected = Some(lines.len());
                }
                lines.push(queue_row(item));
            }
        }
        let title = if selected.is_some() {
            "Steer queued prompt · ↑/↓ select · Enter steer · Esc back"
        } else {
            lines.clear();
            lines.push("The run or selected prompt is no longer available.".into());
            "Steer queued prompt · Esc back"
        };
        return Some(PanelView {
            title: Some(title.into()),
            lines,
            header_index: None,
            selected,
            wrap_lines: true,
            tail_pinned_from: None,
        });
    }
    if app.pending_prompt_queue.is_empty() && app.in_flight_steers.is_empty() {
        return None;
    }

    let mut lines = Vec::new();
    if !app.in_flight_steers.is_empty() {
        lines.push(format!("steering: {}", app.in_flight_steers.len()));
        lines.extend(
            app.in_flight_steers
                .iter()
                .take(QUEUE_PANEL_LIMIT)
                .map(|steer| {
                    let label = steer
                        .server_steer_id
                        .as_deref()
                        .unwrap_or(&steer.client_steer_id);
                    format!("{}  {}", label, steer.submission.preview)
                }),
        );
    }
    if !app.pending_prompt_queue.is_empty() {
        lines.push(format!("pending: {}", app.pending_prompt_queue.len()));
        lines.extend(
            app.pending_prompt_queue
                .iter()
                .take(QUEUE_PANEL_LIMIT)
                .map(queue_row),
        );
        if app.pending_prompt_queue.len() > QUEUE_PANEL_LIMIT {
            lines.push(format!(
                "... and {} more",
                app.pending_prompt_queue
                    .len()
                    .saturating_sub(QUEUE_PANEL_LIMIT)
            ));
        }
    }

    Some(PanelView {
        title: Some(
            if app.steerable_run_id().is_some() && app.steerable_prompts().next().is_some() {
                "Queued prompts · Alt+Q to steer"
            } else {
                "Queued prompts"
            }
            .into(),
        ),
        lines,
        header_index: Some(0),
        selected: None,
        wrap_lines: true,
        tail_pinned_from: None,
    })
}

pub(super) fn build_command_panel_view(app: &AppState) -> Option<PanelView> {
    let text = app.input.current();
    let token = text.trim_start();
    if !token.starts_with('/') || token.chars().any(char::is_whitespace) {
        return None;
    }

    let matches = command_suggestions(token, COMMAND_PANEL_LIMIT);
    let mut lines = matches
        .iter()
        .map(|spec| format!("{:<16} {}", spec.command, spec.label))
        .collect::<Vec<_>>();
    let detail = match matches.as_slice() {
        [] => {
            lines.push("No matching command".into());
            None
        }
        [only] => Some(*only),
        _ => matches.iter().copied().find(|spec| spec.command == token),
    };
    if let Some(spec) = detail.filter(|spec| spec.usage != spec.command) {
        lines.push(spec.usage.to_string());
    }

    Some(PanelView {
        title: Some(
            match matches.len() {
                0 => "See /help for all commands",
                1 => "Tab to complete · /help for details",
                _ => "Type to filter · /help for all commands",
            }
            .into(),
        ),
        lines,
        header_index: None,
        selected: None,
        wrap_lines: detail.is_some(),
        tail_pinned_from: None,
    })
}

pub(super) fn build_skill_suggestion_panel_view(app: &AppState) -> Option<PanelView> {
    let text = app.input.current();
    let token = active_skill_mention_token(&text)?;

    let mut lines = Vec::new();
    lines.push(format!("matching: {token}"));
    if app.skills_catalog_items.is_empty() {
        lines.push("No local skills cached yet. Run /skills to refresh.".to_string());
    } else {
        let rows = skill_suggestion_rows(&token, &app.skills_catalog_items, COMMAND_PANEL_LIMIT);
        if rows.is_empty() {
            lines.push("No matching local skill.".to_string());
        } else {
            lines.extend(rows);
        }
    }

    Some(PanelView {
        title: Some("Skill suggestions".to_string()),
        lines,
        header_index: Some(0),
        selected: None,
        wrap_lines: true,
        tail_pinned_from: None,
    })
}

pub(super) fn build_attachment_panel_view(app: &AppState) -> Option<PanelView> {
    let ids = app.referenced_attachment_ids();
    if ids.is_empty() {
        return None;
    }
    let lines = ids
        .iter()
        .scan(0, |image_index, attachment_id| {
            if let Some(file) = app.pending_staged_attachments.get(attachment_id) {
                let label = match file.dimensions {
                    Some((width, height)) => format!("{} · {width}×{height}", file.display_name),
                    None => file.display_name.clone(),
                };
                Some(format!(
                    "{label} · {} · {} B",
                    file.media_type,
                    file.bytes.len()
                ))
            } else {
                let image = app.pending_image_attachments.get(attachment_id)?;
                *image_index += 1;
                Some(format!(
                    "[Image {image_index}] {}x{} {}KB",
                    image.width,
                    image.height,
                    image.encoded_bytes / 1024
                ))
            }
        })
        .collect::<Vec<_>>();
    Some(PanelView {
        title: Some("Attachments".to_string()),
        lines,
        header_index: None,
        selected: None,
        wrap_lines: false,
        tail_pinned_from: None,
    })
}

#[cfg(test)]
mod tests {
    use super::{build_command_panel_view, build_queue_panel_view};
    use crate::app::{AppState, PendingPromptRun};
    use serde_json::json;
    use std::time::Instant;

    #[test]
    fn command_menu_shows_brief_matches_then_usage() {
        let mut app = AppState::default();
        app.input.set_from("/");
        let menu = build_command_panel_view(&app).unwrap();
        assert_eq!(menu.lines.len(), super::COMMAND_PANEL_LIMIT);
        assert!(!menu.wrap_lines);
        assert!(menu
            .lines
            .iter()
            .all(|row| row.starts_with('/') && row.len() <= 52));
        assert!(menu.lines[0].contains("Manage sessions"));
        app.input.set_from("/se");
        let session = build_command_panel_view(&app).unwrap();
        assert!(session.wrap_lines);
        assert_eq!(session.lines.len(), 2);
        assert!(session.lines[1].contains("--repo|--all"));
        app.input.set_from("/model");
        let model = build_command_panel_view(&app).unwrap();
        assert!(model.lines.iter().any(|line| line.contains("[--session]")));
        app.input.set_from("/session ");
        assert!(build_command_panel_view(&app).is_none());
    }

    fn queued(id: &str, preview: &str) -> PendingPromptRun {
        PendingPromptRun {
            seq: 0,
            queue_id: id.to_string(),
            queued_at: Instant::now(),
            preview: preview.to_string(),
            user_text: preview.to_string(),
            display_text: preview.to_string(),
            image_descriptions: Vec::new(),
            input_payload: json!({"type": "text", "text": preview}),
            attachment_count: 0,
            files: Default::default(),
            shell_result_count: 0,
            dispatch_attempts: 0,
        }
    }

    #[test]
    fn focused_queue_shows_selection_beyond_preview_limit() {
        let mut app = AppState::default();
        app.update_run_status("running".into());
        app.runtime_info.active_run_id = Some("run".into());
        app.runtime_info.supports_run_steer = true;
        for i in 1..=6 {
            app.pending_prompt_queue
                .push_back(queued(&format!("q{i}"), "item"));
        }
        app.pending_prompt_queue[2].files.steer_target = Some("run".into());
        app.overlays.queue_focus = Some(crate::app::QueueSteerPicker {
            run_id: "run".into(),
            queue_id: "q6".into(),
        });
        let panel = build_queue_panel_view(&app).unwrap();
        assert_eq!(panel.selected, Some(4));
        assert_eq!(panel.lines[4], "q6  item");
        let rendered = super::super::build_panel_render(&panel, 3, 60);
        assert!(rendered
            .iter()
            .any(|line| line.to_string().contains("q6  item")));
        app.input.set_from("one\ntwo\nthree\nfour\nfive\nsix");
        for height in [1, 10, 11] {
            let mut term =
                ratatui::Terminal::new(ratatui::backend::TestBackend::new(38, height)).unwrap();
            term.draw(|frame| crate::app::view::draw_ui(frame, &mut app))
                .unwrap();
            let text: String = term
                .backend()
                .buffer()
                .content
                .iter()
                .map(|c| c.symbol())
                .collect();
            assert!(
                text.contains("> q6  item"),
                "hidden selection at {height} rows: {text}"
            );
            assert!(!text.contains("six"));
        }
    }

    #[test]
    fn queue_panel_hidden_when_empty() {
        let app = AppState::default();
        assert!(build_queue_panel_view(&app).is_none());
    }

    #[test]
    fn queue_panel_shows_count_and_rows_with_overflow_summary() {
        let mut app = AppState::default();
        app.pending_prompt_queue.push_back(queued("q1", "first"));
        app.pending_prompt_queue.push_back(queued("q2", "second"));
        app.pending_prompt_queue.push_back(queued("q3", "third"));
        app.pending_prompt_queue.push_back(queued("q4", "fourth"));
        app.pending_prompt_queue.push_back(queued("q5", "fifth"));

        let panel = build_queue_panel_view(&app).expect("queue panel");

        assert_eq!(panel.title.as_deref(), Some("Queued prompts"));
        assert_eq!(panel.header_index, Some(0));
        assert_eq!(panel.lines[0], "pending: 5");
        assert_eq!(panel.lines[1], "q1  first");
        assert_eq!(panel.lines[4], "q4  fourth");
        assert_eq!(panel.lines[5], "... and 1 more");
    }
}
