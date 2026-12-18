mod constants;
mod image_preview;
mod input;
mod layout;
mod panels;
mod status;
mod text;

use crate::app::log_wrap::{cached_wrap_log_lines, selected_cell_ranges_for_row};
use crate::app::theme::ui_colors;
use crate::app::{
    AppState, LocalPanel, RuntimePickDialog, RuntimePickListKind, SelectionProjectionId, SyncPhase,
    TranscriptHitMap, VisibleRuntimeDialogRef,
};
use ratatui::layout::Rect;
use ratatui::style::Modifier;
use ratatui::text::{Line, Text};
use ratatui::widgets::{Clear, Paragraph};

use self::layout::layout_heights;
use self::panels::render_input_panel;
use self::status::{build_debug_perf_line, build_run_line, build_status_line};

pub(crate) use crate::app::log_wrap::wrapped_log_range_to_lines;
#[cfg(test)]
pub(crate) use layout::desired_height;

fn update_render_visible_range(
    app: &mut AppState,
    wrapped_total: usize,
    visible_start: usize,
    visible_end: usize,
) {
    app.render_state.wrapped_total = wrapped_total;
    app.render_state.visible_start = visible_start;
    app.render_state.visible_end = visible_end;

    // Layout-only changes (e.g. confirm/prompt/input height growth) can increase
    // visible_start without new logs, even during a previous insert's follow-up
    // draw. The current source projection tells us exactly what remains pending.
    let stable_end = app.stream_commit_boundary();
    let insertable = app
        .wrapped_log_cache
        .as_ref()
        .map_or(visible_start, |cache| {
            cache
                .wrapped
                .partition_point(|row| row.source_end <= stable_end)
                .min(visible_start)
        });
    if app.scroll_from_bottom == 0 && insertable > app.render_state.inserted_until {
        app.render_state.sync_phase = SyncPhase::NeedsInsert;
    }
}

fn drawn_update_choice(
    buffer: &ratatui::buffer::Buffer,
    app: &AppState,
    panel: Rect,
) -> Option<(String, usize)> {
    if app.overlays.runtime_dialogs.is_any_open() {
        return None;
    }
    let Some(LocalPanel::UpdatePicker(picker)) = &app.overlays.local_panel else {
        return None;
    };
    let item = picker.items.get(picker.selected)?;
    // Verify the full ASCII option label and its selection marker in the cells
    // actually drawn, after wrapping and clipping. Composer text does not count.
    let label = format!("> {}", item.label);
    if !label.is_ascii() || label.len() > usize::from(panel.width) {
        return None;
    }
    (panel.y..panel.bottom())
        .any(|y| {
            label.bytes().enumerate().all(|(offset, byte)| {
                buffer
                    .cell((panel.x + offset as u16, y))
                    .is_some_and(|cell| cell.symbol().as_bytes() == [byte])
            })
        })
        .then(|| (picker.id.clone(), picker.selected))
}

fn drawn_approval_pick(
    buffer: &ratatui::buffer::Buffer,
    app: &AppState,
    panel: Rect,
) -> Option<(String, usize)> {
    let Some(VisibleRuntimeDialogRef::Pick(RuntimePickDialog::List(pick))) =
        app.overlays.runtime_dialogs.visible_top()
    else {
        return None;
    };
    let RuntimePickListKind::Approval {
        review_offset: None,
    } = pick.kind
    else {
        return None;
    };
    let item = pick.items.get(pick.selected)?;
    let expected_label = item.label.trim();
    if panel.width < 3 || panel.height == 0 {
        return None;
    }
    let compact_expected: String = expected_label.split_whitespace().collect();
    (panel.y..panel.bottom())
        .any(|y| {
            let marker_gt = buffer
                .cell((panel.x, y))
                .is_some_and(|cell| cell.symbol() == ">" && cell.modifier.contains(Modifier::BOLD));
            let marker_sp = buffer
                .cell((panel.x + 1, y))
                .is_some_and(|cell| cell.symbol() == " " && cell.modifier.contains(Modifier::BOLD));
            if !(marker_gt && marker_sp) {
                return false;
            }
            let row_text: String = (panel.x + 2..panel.right())
                .filter_map(|x| buffer.cell((x, y)).map(|cell| cell.symbol()))
                .collect();
            let mut rendered = row_text.trim().to_string();
            let mut next_y = y + 1;
            while next_y < panel.bottom() {
                let is_bold_continuation = buffer.cell((panel.x, next_y)).is_some_and(|cell| {
                    cell.symbol() == " " && cell.modifier.contains(Modifier::BOLD)
                }) && buffer.cell((panel.x + 1, next_y)).is_some_and(
                    |cell| cell.symbol() == " " && cell.modifier.contains(Modifier::BOLD),
                );
                if !is_bold_continuation {
                    break;
                }
                let extra: String = (panel.x + 2..panel.right())
                    .filter_map(|x| buffer.cell((x, next_y)).map(|cell| cell.symbol()))
                    .collect();
                let extra = extra.trim();
                if !extra.is_empty() {
                    if !rendered.is_empty() {
                        rendered.push(' ');
                    }
                    rendered.push_str(extra);
                }
                next_y += 1;
            }
            if expected_label.is_empty() {
                return true;
            }
            if rendered.contains(expected_label) {
                return true;
            }
            let compact_rendered: String = rendered.split_whitespace().collect();
            compact_rendered.contains(&compact_expected)
        })
        .then(|| (pick.id.clone(), pick.selected))
}

pub fn draw_ui(f: &mut ratatui::Frame<'_>, app: &mut AppState) {
    app.render_state.drawn_update_choice = None;
    app.render_state.drawn_approval_pick = None;
    app.flush_stream_output();
    app.image_preview.desired_size = ratatui::layout::Size::default();
    if app.selection_input_blocked() {
        app.clear_text_selection();
    }
    if input::dialog_editor(app).is_some() {
        app.scroll_from_bottom = 0;
    }

    let size = f.area();
    if size.width == 0 || size.height == 0 {
        return;
    }

    // Clear the whole frame every draw. `Paragraph` doesn't guarantee it overwrites every cell,
    // so without an explicit clear we can end up with "ghost" characters when scrolling or when
    // rendering shorter lines (often noticeable in code blocks).
    f.render_widget(Clear, size);

    let remaining_height = size.height;
    if remaining_height == 0 {
        return;
    }

    let (run_height, status_height, debug_height) = layout_heights(app);
    let footer_height = status_height.saturating_add(debug_height);
    let log_width = size.width as usize;
    let Some(panel) =
        layout::composer_panel_layout(app, size.width, size.height, footer_height, run_height)
    else {
        return;
    };
    let input_total_height = panel.height;

    let reserved_height = input_total_height + footer_height + run_height;
    if remaining_height < reserved_height {
        return;
    }

    // Keep pending log rows at the top so they remain contiguous with native
    // scrollback, and pin the run indicator, composer, and footer to the bottom
    // so closing a panel or shrinking input never jumps the composer upward.
    let available = remaining_height - reserved_height;
    let (above, below) = layout::run_gaps(app, run_height, available);
    let run_rows = above + run_height.min(1) + below;
    let max_log_height = remaining_height - input_total_height - footer_height - run_rows;
    let committed = app.render_state.committed;
    let wrapped = cached_wrap_log_lines(app, log_width);
    let wrapped_total = wrapped.len();
    let inserted_until = wrapped.partition_point(|row| row.source_end <= committed);
    // Keep full-height browsing panels like /help and /indicator anchored to the
    // viewport top in both inline and alternate modes so filtering never jumps
    // their header downward or brings transcript rows back above them.
    let top_panel = panel.input.is_none() && layout::top_anchored_panel(app);
    // Closing a panel can free rows that have already moved into native
    // scrollback. Only the pending suffix occupies space above the composer.
    let desired_log_height = if top_panel {
        0
    } else {
        (wrapped_total - inserted_until).min(usize::from(max_log_height)) as u16
    };

    // Keep scroll stable while the user is in scrollback mode.
    if app.log_changed && app.scroll_from_bottom > 0 && app.last_wrap_width == log_width {
        let added = wrapped_total.saturating_sub(app.last_wrapped_total);
        app.scroll_from_bottom = app.scroll_from_bottom.saturating_add(added);
    }
    app.log_changed = false;
    app.last_log_viewport_height = max_log_height as usize;

    let log_height = desired_log_height as usize;
    let max_scroll = wrapped_total.saturating_sub(log_height);
    if app.scroll_from_bottom > max_scroll {
        app.scroll_from_bottom = max_scroll;
    }

    let log_area = Rect {
        x: size.x,
        y: size.y,
        width: size.width,
        height: desired_log_height,
    };
    let raw_visible_start =
        wrapped_total.saturating_sub(log_height.saturating_add(app.scroll_from_bottom));
    let projection = SelectionProjectionId {
        log_version: app.log_version,
        wrap_width: log_width,
    };
    if app
        .text_selection
        .projection()
        .is_some_and(|active| active != projection)
    {
        app.clear_text_selection();
    }
    // This is a projection of source progress, not a monotonic row counter.
    app.render_state.inserted_until = inserted_until;
    // In inline mode, never render lines that were already pushed into terminal scrollback.
    // This keeps the viewport strictly "after" the scrollback insertion boundary.
    let visible_start = raw_visible_start.max(app.render_state.inserted_until);
    let visible_end = visible_start.saturating_add(log_height).min(wrapped_total);
    update_render_visible_range(app, wrapped_total, visible_start, visible_end);

    app.transcript_frame_revision = app.transcript_frame_revision.wrapping_add(1);
    app.transcript_hit_map =
        (!app.selection_input_blocked() && log_area.height > 0).then_some(TranscriptHitMap {
            frame_revision: app.transcript_frame_revision,
            projection,
            log_area,
            visible_start,
            visible_end,
        });

    if log_area.height > 0 {
        let visible: Vec<Line> =
            wrapped_log_range_to_lines(app, log_width, visible_start, visible_end);
        f.render_widget(Paragraph::new(Text::from(visible)), log_area);
        if let Some(range) = app.text_selection.normalized_range() {
            let selection_colors = ui_colors();
            if let Some(cache) = app.wrapped_log_cache.as_ref() {
                for wrapped_row in visible_start..visible_end {
                    let Some(row) = cache.wrapped.get(wrapped_row) else {
                        continue;
                    };
                    let cell_ranges = selected_cell_ranges_for_row(range, wrapped_row, row);
                    if cell_ranges.is_empty() {
                        continue;
                    }
                    let y = log_area.y + (wrapped_row - visible_start) as u16;
                    for cells in cell_ranges {
                        for cell_offset in cells {
                            let Ok(cell_offset) = u16::try_from(cell_offset) else {
                                break;
                            };
                            let x = log_area.x.saturating_add(cell_offset);
                            if x >= log_area.right() {
                                break;
                            }
                            if let Some(cell) = f.buffer_mut().cell_mut((x, y)) {
                                cell.set_fg(selection_colors.selection_fg)
                                    .set_bg(selection_colors.selection_bg);
                                cell.modifier
                                    .remove(Modifier::DIM | Modifier::REVERSED | Modifier::HIDDEN);
                            }
                        }
                    }
                }
            }
        }
    }

    let footer_top = if top_panel {
        size.y
    } else {
        size.y + max_log_height
    };
    let input_area = Rect {
        x: size.x,
        y: footer_top + run_rows,
        width: size.width,
        height: input_total_height,
    };
    if let Some(input_layout) = panel.input {
        let panel_area = render_input_panel(
            f,
            input_area,
            &input_layout,
            &panel.lines,
            panel.gap,
            app.bang_input_mode,
        );
        app.render_state.drawn_update_choice =
            panel_area.and_then(|area| drawn_update_choice(f.buffer_mut(), app, area));
        app.render_state.drawn_approval_pick =
            panel_area.and_then(|area| drawn_approval_pick(f.buffer_mut(), app, area));
    } else {
        f.render_widget(Paragraph::new(Text::from(panel.lines)), input_area);
    }

    let run_area = Rect {
        x: size.x,
        y: footer_top + above,
        width: size.width,
        height: run_height.min(1),
    };
    if run_area.height > 0 {
        let line = build_run_line(app, usize::from(run_area.width));
        f.render_widget(Paragraph::new(Text::from(vec![line])), run_area);
    }

    let status_area = Rect {
        x: size.x,
        y: input_area.y + input_total_height,
        width: size.width,
        height: status_height,
    };
    if status_area.height > 0 {
        let line = build_status_line(app);
        f.render_widget(Paragraph::new(Text::from(vec![line])), status_area);
    }

    let debug_area = Rect {
        x: size.x,
        y: status_area.y + status_height,
        width: size.width,
        height: debug_height,
    };
    if debug_area.height > 0 {
        let line = build_debug_perf_line(app, debug_area.width as usize);
        f.render_widget(Paragraph::new(line), debug_area);
    }

    app.last_wrapped_total = wrapped_total;
    app.last_wrap_width = log_width;
    app.render_state.cursor_phase = crate::app::CursorPhase::VisibleAtComposer;
    image_preview::draw(f, app);
    app.assert_render_invariants();
}

#[cfg(test)]
mod tests {
    use super::{draw_ui, update_render_visible_range};
    use crate::app::state::selection::SelectionPoint;
    use crate::app::state::{LogKind, SelectionProjectionId};
    use crate::app::theme::ui_colors;
    use crate::app::{AppState, SyncPhase};
    use ratatui::backend::TestBackend;
    use ratatui::style::Modifier;
    use ratatui::Terminal;

    #[test]
    fn run_row_has_one_nonselectable_gap_and_stays_put_on_completion() {
        let mut app = AppState::default();
        let mut terminal = Terminal::new(TestBackend::new(64, 12)).unwrap();
        app.push_line(LogKind::Assistant, "result");
        for status in ["idle", "running", "completed"] {
            app.update_run_status(status.into());
            terminal.draw(|frame| draw_ui(frame, &mut app)).unwrap();
            let row = |y| {
                (0..64)
                    .map(|x| terminal.backend().buffer()[(x, y)].symbol())
                    .collect::<String>()
            };
            assert_eq!(row(0).trim(), "result");
            for y in 1..=5 {
                assert!(row(y).trim().is_empty(), "row {y}: {}", row(y));
            }
            assert!(row(6).contains(status), "{}", row(6));
            assert!(row(7).trim().is_empty());
            assert!(row(9).contains('>'), "{}", row(9));
            assert!(row(11).contains("model:"), "{}", row(11));
            assert_eq!(app.transcript_hit_map.unwrap().log_area.height, 1);
            assert_eq!(app.last_log_viewport_height, 5);
            assert_eq!(app.log.len(), 1);
        }
        app.push_line(LogKind::Space, "");
        terminal.draw(|frame| draw_ui(frame, &mut app)).unwrap();
        assert_eq!(app.last_log_viewport_height, 6);
        assert_eq!(super::desired_height(&mut app, 64, 12), 8);
    }

    #[test]
    fn short_viewport_keeps_last_log_row_and_composer() {
        let mut app = AppState::default();
        app.push_line(LogKind::Status, "last");
        let mut terminal = Terminal::new(TestBackend::new(40, 7)).unwrap();
        terminal.draw(|frame| draw_ui(frame, &mut app)).unwrap();
        assert_eq!(app.transcript_hit_map.unwrap().log_area.height, 1);
        assert_eq!(terminal.backend().buffer()[(0, 0)].symbol(), "l");
        assert_eq!(terminal.backend().buffer()[(1, 1)].symbol(), " ");
        assert_eq!(terminal.backend().buffer()[(1, 2)].symbol(), "●");
        assert_eq!(terminal.backend().buffer()[(2, 4)].symbol(), ">");
    }

    #[test]
    fn draw_publishes_hit_map_and_highlights_selection_across_redraws() {
        let mut app = AppState::default();
        app.push_line(LogKind::Assistant, "select me");
        let projection = SelectionProjectionId {
            log_version: app.log_version,
            wrap_width: 20,
        };
        app.text_selection.start(
            SelectionPoint {
                wrapped_row: 0,
                cell: 0,
            },
            projection,
        );
        app.text_selection.update_drag(
            SelectionPoint {
                wrapped_row: 0,
                cell: 5,
            },
            projection,
        );
        let backend = TestBackend::new(20, 8);
        let mut terminal = Terminal::new(backend).unwrap();

        terminal.draw(|frame| draw_ui(frame, &mut app)).unwrap();
        let first_revision = app.transcript_hit_map.unwrap().frame_revision;
        let selection_colors = ui_colors();
        for x in 0..=5 {
            let cell = &terminal.backend().buffer()[(x, 0)];
            assert_eq!(cell.fg, selection_colors.selection_fg);
            assert_eq!(cell.bg, selection_colors.selection_bg);
            assert!(!cell
                .modifier
                .intersects(Modifier::DIM | Modifier::REVERSED | Modifier::HIDDEN));
        }

        terminal.draw(|frame| draw_ui(frame, &mut app)).unwrap();
        assert!(app.transcript_hit_map.unwrap().frame_revision > first_revision);
        assert!(app.text_selection.is_dragging());

        app.text_selection.clear();
        terminal.draw(|frame| draw_ui(frame, &mut app)).unwrap();
        for x in 0..=5 {
            let cell = &terminal.backend().buffer()[(x, 0)];
            assert_eq!(cell.fg, ui_colors().log_primary_fg);
            assert_eq!(cell.bg, ratatui::style::Color::Reset);
            assert!(!cell
                .modifier
                .intersects(Modifier::DIM | Modifier::REVERSED | Modifier::HIDDEN));
        }
    }

    #[test]
    fn layout_only_visible_start_increase_requests_scrollback_sync() {
        let mut app = AppState::default();
        app.render_state.inserted_until = 4;
        app.render_state.sync_phase = SyncPhase::Idle;

        update_render_visible_range(&mut app, 20, 7, 12);

        assert_eq!(app.render_state.sync_phase, SyncPhase::NeedsInsert);
    }

    #[test]
    fn scrollback_mode_does_not_request_scrollback_sync() {
        let mut app = AppState {
            scroll_from_bottom: 2,
            ..AppState::default()
        };
        app.render_state.inserted_until = 4;
        app.render_state.sync_phase = SyncPhase::Idle;

        update_render_visible_range(&mut app, 20, 7, 12);

        assert_eq!(app.render_state.sync_phase, SyncPhase::Idle);
    }
}
