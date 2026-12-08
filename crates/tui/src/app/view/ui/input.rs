use crate::app::state::input::attachments::render_input_with_attachment_labels;
use crate::app::state::InputState;
use crate::app::util::text::{detect_continuation_prefix, display_width};
use crate::app::{AppState, VisibleRuntimeDialogRef};
use ratatui::layout::Rect;
use ratatui::style::Style;
use ratatui::text::{Line, Span, Text};
use ratatui::widgets::Paragraph;
use unicode_segmentation::UnicodeSegmentation;

use super::super::theme::ui_colors;
use super::constants::input_bg;

pub(super) struct InputLayout {
    pub(super) lines: Vec<String>,
    pub(super) cursor_x: u16,
    pub(super) cursor_y: u16,
}

fn text_width(text: &str) -> usize {
    display_width(text)
}

fn input_prefix(line_index: usize, bang_mode: bool) -> &'static str {
    if line_index == 0 {
        if bang_mode {
            "! "
        } else {
            "> "
        }
    } else {
        "  "
    }
}

pub(super) fn compute_input_layout(
    width: usize,
    input: &InputState,
    bang_mode: bool,
) -> InputLayout {
    if width == 0 {
        return InputLayout {
            lines: vec![String::new()],
            cursor_x: 0,
            cursor_y: 0,
        };
    }

    let logical_text: String = input.buffer.iter().collect();
    let logical_continuation_prefixes: Vec<String> = logical_text
        .split('\n')
        .map(|segment| detect_continuation_prefix(segment).unwrap_or_default())
        .collect();

    let mut lines: Vec<String> = Vec::new();
    let mut line_index = 0_usize;
    let mut logical_line_index = 0_usize;
    let mut line = input_prefix(line_index, bang_mode).to_string();
    let mut col = text_width(&line);
    let mut line_prefix_width = col;

    let len = input.buffer.len();
    let cursor = input.cursor.min(len);
    let mut cursor_x = col;
    let mut cursor_y = 0_usize;
    let mut cursor_set = cursor == 0;

    let mut char_idx = 0_usize;
    let logical_segments: Vec<&str> = logical_text.split('\n').collect();
    for (seg_idx, segment) in logical_segments.iter().enumerate() {
        if seg_idx > 0 {
            if char_idx == cursor && !cursor_set {
                cursor_x = col;
                cursor_y = line_index;
                cursor_set = true;
            }
            char_idx += 1; // account for '\n'
            lines.push(line);
            line_index += 1;
            logical_line_index += 1;
            line = input_prefix(line_index, bang_mode).to_string();
            col = text_width(&line);
            line_prefix_width = col;
        }

        for grapheme in UnicodeSegmentation::graphemes(*segment, true) {
            let g_chars = grapheme.chars().count();
            let g_width = display_width(grapheme);
            if col + g_width > width && col > line_prefix_width {
                lines.push(line);
                line_index += 1;
                let base_prefix = input_prefix(line_index, bang_mode);
                let continuation = logical_continuation_prefixes
                    .get(logical_line_index)
                    .map(|value| value.as_str())
                    .unwrap_or("");
                let continuation_fits = !continuation.is_empty()
                    && text_width(base_prefix).saturating_add(text_width(continuation)) < width;
                line = if continuation_fits {
                    format!("{base_prefix}{continuation}")
                } else {
                    base_prefix.to_string()
                };
                col = text_width(&line);
                line_prefix_width = col;
            }

            if cursor >= char_idx && cursor < char_idx + g_chars && !cursor_set {
                cursor_x = col;
                cursor_y = line_index;
                cursor_set = true;
            }

            line.push_str(grapheme);
            col += g_width;
            char_idx += g_chars;
        }
    }

    if !cursor_set {
        cursor_x = col;
        cursor_y = line_index;
    }

    lines.push(line);

    let max_x = width.saturating_sub(1);
    let cursor_x = (cursor_x.min(max_x)) as u16;
    let cursor_y = (cursor_y.min(lines.len().saturating_sub(1))) as u16;

    InputLayout {
        lines,
        cursor_x,
        cursor_y,
    }
}

pub(super) fn render_input(
    f: &mut ratatui::Frame<'_>,
    area: Rect,
    layout: &InputLayout,
    bang_mode: bool,
) {
    if area.height == 0 || area.width == 0 {
        return;
    }

    let total = layout.lines.len();
    let height = area.height as usize;
    let cursor_y = layout.cursor_y as usize;

    let mut start = 0_usize;
    if total > height {
        start = cursor_y.saturating_add(1).saturating_sub(height);
        let max_start = total - height;
        if start > max_start {
            start = max_start;
        }
    }

    let end = usize::min(start + height, total);
    let visible_slice = &layout.lines[start..end];
    let visible: Vec<Line> = visible_slice
        .iter()
        .enumerate()
        .map(|(offset, line)| {
            if bang_mode && start + offset == 0 && line.starts_with("! ") {
                let rest = line[2..].to_string();
                Line::from(vec![
                    Span::styled(
                        "! ".to_string(),
                        Style::default().fg(ui_colors().bang_prefix_fg),
                    ),
                    Span::raw(rest),
                ])
            } else {
                Line::from(line.clone())
            }
        })
        .collect();
    f.render_widget(
        Paragraph::new(Text::from(visible))
            .style(Style::default().fg(ui_colors().surface_fg).bg(input_bg())),
        area,
    );

    let cursor_visible_y = cursor_y.saturating_sub(start).min(height.saturating_sub(1));
    f.set_cursor_position((area.x + layout.cursor_x, area.y + cursor_visible_y as u16));
}

pub(super) fn dialog_editor(app: &AppState) -> Option<(&InputState, bool)> {
    match app.overlays.runtime_dialogs.visible_top() {
        Some(VisibleRuntimeDialogRef::Confirm { input, .. }) => Some((input, false)),
        Some(VisibleRuntimeDialogRef::Prompt(prompt)) => Some((&prompt.input, prompt.state.secret)),
        None if !app.overlays.runtime_dialogs.is_any_open() => match &app.overlays.local_panel {
            Some(crate::app::LocalPanel::WorktreeNamePrompt(prompt)) => {
                Some((&prompt.input, false))
            }
            _ => None,
        },
        _ => None,
    }
}

pub(super) fn layout_editor(app: &AppState, width: usize) -> InputLayout {
    match dialog_editor(app) {
        Some((input, false)) => compute_input_layout(width, input, app.bang_input_mode),
        Some((input, true)) => {
            compute_input_layout(width, &input.masked_clone('*'), app.bang_input_mode)
        }
        None => {
            let rendered = render_input_with_attachment_labels(
                &app.input,
                &app.composer_nonce,
                &app.pending_image_attachments,
                &app.pending_staged_attachments,
            );
            compute_input_layout(width, &rendered, app.bang_input_mode)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::compute_input_layout;
    use crate::app::state::InputState;

    #[test]
    fn input_wrap_keeps_task_list_continuation_indent() {
        let mut input = InputState::default();
        input.set_from("- [x] continuation alignment stays visible");

        let layout = compute_input_layout(16, &input, false);
        assert!(layout.lines.len() >= 2);
        assert!(layout.lines[1].starts_with("        "));
    }

    #[test]
    fn input_wrap_keeps_indented_code_continuation() {
        let mut input = InputState::default();
        input.set_from("    const value = someVeryLongIdentifier");

        let layout = compute_input_layout(16, &input, false);
        assert!(layout.lines.len() >= 2);
        assert!(layout.lines[1].starts_with("      "));
    }

    #[test]
    fn input_wrap_falls_back_when_continuation_prefix_is_too_wide() {
        let mut input = InputState::default();
        input.set_from("- [x] abcdefghij");

        let layout = compute_input_layout(8, &input, false);
        assert!(layout.lines.len() >= 2);
        assert_eq!(layout.lines[1], "  abcdef");
    }

    #[test]
    fn input_layout_tracks_combining_marks_and_zwj_cursor_width() {
        let mut input = InputState::default();
        input.set_from("e\u{0301}x");
        // Prefix "> " (2 cols) + "e\u{0301}" (1 col) + "x" (1 col) = 4
        let layout = compute_input_layout(20, &input, false);
        assert_eq!(layout.lines, vec!["> e\u{0301}x"]);
        assert_eq!(layout.cursor_x, 4);
        assert_eq!(layout.cursor_y, 0);

        let mut emoji_input = InputState::default();
        let family = "👨\u{200D}👩\u{200D}👧\u{200D}👦";
        emoji_input.set_from(family);
        let emoji_layout = compute_input_layout(20, &emoji_input, false);
        assert_eq!(emoji_layout.lines, vec![format!("> {family}")]);
        assert_eq!(emoji_layout.cursor_x, 4);

        // Cursor right before a wide grapheme that wraps to the next line lands on the wrapped line
        let mut wrap_input = InputState::default();
        // width = 6: "> " (2) + "abc" (3) = 5 cols; next wide char "あ" (2 cols) wraps to line 1
        wrap_input.set_from("abcあ");
        wrap_input.cursor = 3; // positioned on "あ"
        let wrap_layout = compute_input_layout(6, &wrap_input, false);
        assert_eq!(wrap_layout.lines, vec!["> abc", "  あ"]);
        assert_eq!(wrap_layout.cursor_y, 1);
        assert_eq!(wrap_layout.cursor_x, 2);
    }
}
