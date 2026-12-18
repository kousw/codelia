#[cfg(test)]
use crate::app::log_wrap::cached_wrap_log_lines;
use crate::app::AppState;

use super::constants::{
    DEBUG_PANEL_HEIGHT, INPUT_PADDING_X, INPUT_PADDING_Y, MAX_INPUT_HEIGHT, PANEL_GAP,
};
use super::input::{dialog_editor, layout_editor};
use super::panels::{build_panel_view, render_composer_panel};

pub(super) fn layout_heights(app: &AppState) -> (u16, u16, u16) {
    if dialog_editor(app).is_some() || super::panels::panel_owns_input(app) {
        return (0, 0, 0);
    }
    let run_height = 2_u16;
    let status_height = 1_u16;
    let debug_height = if app.debug_perf_enabled {
        DEBUG_PANEL_HEIGHT
    } else {
        0
    };
    (run_height, status_height, debug_height)
}

// Reuse the row below the indicator if a second gap would hide the last
// transcript row or displace a panel. Neither gap is part of scrollback.
pub(super) fn run_gaps(app: &AppState, run_height: u16, available: u16) -> (u16, u16) {
    if run_height == 0 {
        return (0, 0);
    }
    let above = u16::from(app.log.last().is_some_and(|line| {
        app.scroll_from_bottom > 0 || line.spans().iter().any(|span| !span.text.is_empty())
    }));
    let below = u16::from(above == 0 || available > 1);
    (above, below)
}

pub(super) struct ComposerPanelLayout {
    pub input: Option<super::input::InputLayout>,
    pub lines: Vec<ratatui::text::Line<'static>>,
    pub gap: u16,
    pub height: u16,
}

pub(super) fn composer_panel_layout(
    app: &AppState,
    width: u16,
    remaining_height: u16,
    footer_height: u16,
    run_height: u16,
) -> Option<ComposerPanelLayout> {
    if let Some(rows) = super::panels::focused_panel_lines(app, width, remaining_height) {
        return Some(ComposerPanelLayout {
            input: None,
            height: rows.len() as u16,
            lines: rows,
            gap: 0,
        });
    }
    let input_width = width.saturating_sub(INPUT_PADDING_X.saturating_mul(2)) as usize;
    let input_layout = layout_editor(app, input_width.max(1));
    let max_input_height = remaining_height
        .saturating_sub(footer_height + INPUT_PADDING_Y.saturating_mul(2))
        .clamp(1, MAX_INPUT_HEIGHT);
    let mut input_height = (input_layout.lines.len() as u16).max(1);
    input_height = input_height.min(max_input_height);
    let base_input_total = input_height + INPUT_PADDING_Y.saturating_mul(2);
    let max_panel_height = remaining_height.saturating_sub(footer_height + run_height);
    if max_panel_height < base_input_total {
        return None;
    }

    let panel_view = build_panel_view(app);
    let available_for_panel = max_panel_height.saturating_sub(base_input_total);
    let mut panel_gap_height = 0_u16;
    let mut panel_lines: Vec<_> = Vec::new();
    if let Some(view) = panel_view.as_ref() {
        let max_lines = if available_for_panel > PANEL_GAP {
            panel_gap_height = PANEL_GAP;
            available_for_panel.saturating_sub(PANEL_GAP)
        } else {
            available_for_panel
        };
        panel_lines = render_composer_panel(app, view, max_lines, input_width.max(1));
        if panel_lines.is_empty() {
            panel_gap_height = 0;
        }
    }
    let input_total_height = base_input_total + panel_lines.len() as u16 + panel_gap_height;

    Some(ComposerPanelLayout {
        input: Some(input_layout),
        lines: panel_lines,
        gap: panel_gap_height,
        height: input_total_height,
    })
}

pub(super) use super::panels::top_anchored_panel;

/// Minimum content height needed to fit pending logs and chrome (not the bottom-pinned frame height).
#[cfg(test)]
pub(crate) fn desired_height(app: &mut AppState, width: u16, height: u16) -> u16 {
    if width == 0 || height == 0 {
        return 0;
    }

    if app.image_preview.is_open() && !app.has_interaction_panel() {
        return height;
    }

    let remaining_height = height;

    let (run_height, status_height, debug_height) = layout_heights(app);
    let footer_height = status_height.saturating_add(debug_height);
    let Some(panel) =
        composer_panel_layout(app, width, remaining_height, footer_height, run_height)
    else {
        return height;
    };
    let input_total_height = panel.height;

    let reserved_height = input_total_height + footer_height + run_height;
    if remaining_height < reserved_height {
        return height;
    }

    let available = remaining_height - reserved_height;
    let (above, below) = run_gaps(app, run_height, available);
    let run_rows = above + run_height.min(1) + below;
    let max_log_height = remaining_height - input_total_height - footer_height - run_rows;
    let committed = app.render_state.committed;
    let wrapped = cached_wrap_log_lines(app, width as usize);
    let inserted_until = wrapped.partition_point(|row| row.source_end <= committed);
    let desired_log_height =
        (wrapped.len() - inserted_until).min(usize::from(max_log_height)) as u16;

    let total = desired_log_height
        .saturating_add(run_rows)
        .saturating_add(input_total_height)
        .saturating_add(footer_height);
    total.min(height).max(1)
}

#[test]
fn help_owns_a_short_viewport_even_with_a_long_draft() {
    let mut app = AppState::default();
    app.input.set_from(&"long draft\n".repeat(50));
    app.overlays.local_panel = Some(crate::app::LocalPanel::Help(Default::default()));
    assert_eq!(layout_heights(&app), (0, 0, 0));
    for height in [1, 3, 8] {
        let panel = composer_panel_layout(&app, 32, height, 0, 0).unwrap();
        assert!(panel.input.is_none());
        assert!(panel.height <= height);
        assert!(panel
            .lines
            .iter()
            .any(|line| line.to_string().contains("/session")));
    }
}
