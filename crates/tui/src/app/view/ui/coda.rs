//! Coda occupies only spare cells in the existing run area. The animation
//! borrows the spinner clock so a sleeping cat never wakes the event loop.
use crate::app::{theme::ui_colors, AppState};
use ratatui::{layout::Rect, style::Style, text::Span, Frame};

const WIDTH: u16 = 20;
const FACE: u16 = 9;

// The star rises, hangs for a beat and drops within reach of the left paw.
// The second half of the cycle retraces the arc after Coda bats it away.
const ARC: &[(u16, u16)] = &[
    (0, 1),
    (1, 1),
    (2, 0),
    (3, 0),
    (4, 0),
    (5, 0),
    (6, 0),
    (6, 1),
    (7, 1),
];

pub(super) fn draw(f: &mut Frame<'_>, app: &AppState, area: Rect, occupied: usize) {
    if !app.show_coda
        || area.height < 2
        || area.width < 60
        || occupied + 3 + usize::from(WIDTH) > usize::from(area.width)
        || app.overlays.has_modal_or_panel()
        || app.image_preview.is_open()
        || app.scroll_from_bottom > 0
        || !app.runtime_ready()
        || app.needs_session_choice()
        || app.worktree_open.input_locked()
    {
        return;
    }
    let theme = ui_colors();
    let fur = Style::default().fg(theme.log_system_fg);
    let glint = Style::default().fg(theme.log_tool_call_fg).bold();
    let quiet = Style::default().fg(theme.log_muted_fg);
    let mut put = |x: u16, y: u16, text: &'static str, style: Style| {
        let span = Span::styled(text, style);
        let cells = Rect::new(area.right() - WIDTH + x, area.y + y, span.width() as u16, 1);
        f.render_widget(span, cells);
    };
    let face = match app.run_status.as_deref().unwrap_or("idle") {
        "starting" | "running" => {
            let last = ARC.len() - 1;
            let phase = app.spinner_index % (2 * last);
            let step = phase.min(2 * last - phase);
            let (x, y) = ARC[step];
            put(x, y, "✦", glint);
            if step >= last - 1 {
                put(FACE - 1, 1, "o", fur);
                "(=>.<=)"
            } else if y == 0 {
                "(=^.^=)"
            } else {
                "(=o.o=)"
            }
        }
        "idle" | "completed" if !app.input.buffer.is_empty() => {
            let text = &app.input.buffer;
            if text.ends_with(&[':', '3']) || text.ends_with(&['に', 'ゃ']) {
                put(FACE + 7, 0, "♥", glint);
                "(=^.^=)"
            } else if matches!(text.last(), Some('?' | '？')) {
                put(FACE + 7, 0, "?", glint);
                "(=o.O=)"
            } else {
                "(=o.o=)"
            }
        }
        "completed" => {
            put(FACE - 1, 0, "✦", glint);
            put(FACE + 7, 0, "✦", glint);
            put(FACE - 1, 1, "\\", fur);
            put(FACE + 7, 1, "/", fur);
            "(=^.^=)"
        }
        "idle" => {
            put(FACE + 7, 0, "zZ", quiet);
            "(=-.-=)"
        }
        _ => return,
    };
    put(FACE + 1, 0, "/\\_/\\", fur);
    put(FACE, 1, face, fur);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::LocalPanel;
    use ratatui::{backend::TestBackend, Terminal};
    use std::time::Instant;

    fn rows(app: &AppState, width: u16, occupied: usize) -> String {
        let mut terminal = Terminal::new(TestBackend::new(width, 2)).unwrap();
        terminal.draw(|f| draw(f, app, f.area(), occupied)).unwrap();
        terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|c| c.symbol())
            .collect()
    }

    #[test]
    fn idle_reactions_do_not_need_a_timer_or_change_the_draft() {
        let mut app = AppState::default();
        assert!(rows(&app, 60, 6).contains("(=-.-=)"));
        for (text, mark) in [
            ("hello", "(=o.o=)"),
            ("why?", "(=o.O=)"),
            ("ねえ？", "(=o.O=)"),
            ("にゃ", "♥"),
            (":3", "♥"),
        ] {
            app.input.set_from(text);
            assert!(rows(&app, 60, 6).contains(mark));
            assert_eq!(app.input.current(), text);
            assert!(!app.update_spinner(Instant::now()));
        }
        assert!(app.log.is_empty());
    }

    #[test]
    fn star_reaches_the_paw_and_returns_without_crossing_the_run_label() {
        let mut app = AppState::default();
        app.update_run_status("running".into());
        let first = rows(&app, 60, 37);
        let mut touched = false;
        for tick in 1..=2 * (ARC.len() - 1) {
            app.spinner_index = tick;
            let frame = rows(&app, 60, 37);
            assert_eq!(frame.matches('✦').count(), 1);
            assert!(frame.starts_with(&" ".repeat(40)));
            touched |= frame.contains("✦o(=>.<=)");
        }
        assert!(touched);
        assert_eq!(rows(&app, 60, 37), first);
        app.update_run_status("completed".into());
        assert!(rows(&app, 60, 37).contains("\\(=^.^=)/"));
    }

    #[test]
    fn coda_yields_to_content_dialogs_and_failures() {
        let mut app = AppState::default();
        assert!(rows(&app, 59, 6).trim().is_empty());
        assert!(rows(&app, 60, 38).trim().is_empty());
        app.overlays.local_panel = Some(LocalPanel::Help(Default::default()));
        assert!(rows(&app, 80, 6).trim().is_empty());
        app.overlays.local_panel = None;
        for status in ["awaiting_ui", "cancelled", "error"] {
            app.update_run_status(status.into());
            assert!(rows(&app, 80, 6).trim().is_empty());
        }
    }

    #[test]
    fn switching_off_clears_both_rows_without_moving_the_cursor_or_log() {
        let mut app = AppState::default();
        app.input.set_from("draft");
        let mut terminal = Terminal::new(TestBackend::new(64, 12)).unwrap();
        terminal
            .draw(|f| super::super::draw_ui(f, &mut app))
            .unwrap();
        let cursor = terminal.get_cursor_position().unwrap();
        let with_cat = terminal.backend().buffer().clone();
        app.show_coda = false;
        terminal
            .draw(|f| super::super::draw_ui(f, &mut app))
            .unwrap();
        assert_eq!(terminal.get_cursor_position().unwrap(), cursor);
        let without_cat = terminal.backend().buffer();
        let changes = with_cat.diff(without_cat);
        assert!(changes
            .iter()
            .any(|(x, y, _)| with_cat[(*x, *y)].symbol() == "/"));
        assert!(changes
            .iter()
            .any(|(x, y, _)| with_cat[(*x, *y)].symbol() == "="));
        assert!(changes
            .iter()
            .all(|(x, _, cell)| *x >= 44 && cell.symbol() == " "));
        assert!(app.log.is_empty());
    }
}
