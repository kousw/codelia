use super::wave::Motion;
use crate::app::state::ui::indicator::{Indicator, Layout, Pattern};
use crate::app::theme::{indicator_colors, ui_colors, UiColors};
use crate::app::AppState;
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};

pub(super) struct RunLine<'a> {
    pub status: &'a str,
    pub motion: Option<Motion>,
    pub show_stop: bool,
    pub restore: bool,
    pub seconds: Option<f64>,
}

impl RunLine<'_> {
    pub(super) fn draw(&self, width: usize, options: Indicator, theme: &UiColors) -> Line<'static> {
        let colors = indicator_colors(options.color, theme);
        let compact = width < 32;
        let active = matches!(self.status, "running" | "starting");
        let mut status = match (self.status, options.layout, self.motion) {
            ("awaiting_ui", _, _) => "awaiting input",
            ("running", Layout::Live, Some(m)) if m.level > 0 => {
                if m.reasoning {
                    "thinking"
                } else {
                    "writing"
                }
            }
            (status, _, _) => status,
        }
        .to_owned();
        let mut style = match self.status {
            "starting" | "running" | "awaiting_ui" => Style::default().fg(theme.run_ready_fg),
            "completed" => Style::default().fg(theme.run_completed_fg),
            "cancelled" => Style::default().fg(theme.run_cancelled_fg),
            "error" => Style::default()
                .fg(theme.run_error_fg)
                .add_modifier(Modifier::BOLD),
            _ => Style::default().fg(theme.log_muted_fg),
        };
        let separator = match options.layout {
            Layout::Console => {
                status.make_ascii_uppercase();
                style = style.add_modifier(Modifier::BOLD);
                " / "
            }
            Layout::Live => {
                if active {
                    style = style.fg(colors[7]);
                }
                " │ "
            }
            Layout::Timer => "  ",
            Layout::Classic => " · ",
        };
        let mut line = if let Some(motion) = self.motion {
            motion.draw(options.pattern, compact, &colors)
        } else {
            let marker = if compact { "●" } else { " ● " };
            Line::from(Span::styled(marker, style))
        };
        let label = if self.show_stop && width >= 22 {
            format!(" {status:<9}")
        } else {
            format!(" {status}")
        };
        line.spans.push(Span::styled(label, style));
        let hint = if options.layout == Layout::Classic {
            style
        } else {
            Style::default().fg(theme.log_muted_fg)
        };
        if self.show_stop {
            line.spans
                .push(Span::styled(format!("{separator}Esc stop"), hint));
        } else if self.restore {
            line.spans.push(Span::styled(
                format!("{separator}Ctrl+Z restore draft"),
                hint,
            ));
        }
        if let Some(seconds) = self.seconds {
            let time = if options.layout == Layout::Timer {
                let secs = seconds as u64;
                format!("{separator}{:02}:{:02}", secs / 60, secs % 60)
            } else {
                format!("{separator}{seconds:.1}s")
            };
            if !active || line.width() + time.chars().count() <= width {
                line.spans.push(Span::styled(
                    time,
                    if active { style.fg(colors[7]) } else { style },
                ));
            }
        }
        line
    }
}

pub(in crate::app::view::ui) fn gallery(
    app: &AppState,
    options: Indicator,
    width: u16,
    height: u16,
) -> Vec<Line<'static>> {
    let theme = ui_colors();
    let colors = indicator_colors(options.color, &theme);
    let muted = Style::default().fg(theme.log_muted_fg);
    let accent = Style::default().fg(colors[7]).add_modifier(Modifier::BOLD);
    let w = usize::from(width);
    let h = usize::from(height);
    let mut lines = Vec::new();
    let selected = options.pattern as usize;
    let group = ["Signal", "Kinetic", "Pixels", "ASCII"][selected / 8];
    let tick = if app.run_motion_enabled {
        app.spinner_index
    } else {
        3
    };
    let phase = (tick / 20) % 3;
    let demo = Motion {
        tick,
        level: if phase == 0 { 0 } else { 6 },
        reasoning: phase == 1,
    };
    let header = format!(
        "{:02}  {}  /  {}  /  {}",
        selected + 1,
        options.pattern.name(),
        options.color_name(),
        options.layout.name()
    );
    if h <= 2 {
        if h > 0 {
            lines.push(Line::styled(header, accent));
        }
        if h == 2 {
            lines.push(Line::styled("Enter apply  Esc cancel", muted));
        }
        return lines;
    }
    lines.push(Line::styled(header, accent));
    if h >= 5 && w >= 32 {
        let mut preview = RunLine {
            status: "running",
            motion: app.run_motion_enabled.then_some(demo),
            show_stop: true,
            restore: false,
            seconds: (options.layout == Layout::Timer).then_some(12.),
        }
        .draw(
            w.saturating_sub(if w >= 44 { 10 } else { 6 }),
            options,
            &theme,
        );
        preview.spans.insert(
            0,
            Span::styled(if w >= 44 { "Preview   " } else { "Demo  " }, muted),
        );
        lines.push(preview);
    }
    if h >= 9 && w >= 42 {
        lines.push(Line::styled(
            format!("── {group}  {}/4   ·   PgUp / PgDn", selected / 8 + 1),
            muted,
        ));
    }
    let footer = if w >= 65 {
        "↑↓ pattern   ←→ color   Tab layout   Enter apply   Esc cancel"
    } else if w >= 41 {
        "↑↓ shape  ←→ hue  Tab mode  Enter / Esc"
    } else {
        "↑↓  ←→  Tab  Enter / Esc"
    };
    let extra = usize::from(h >= 7 && w >= 40);
    let count = (h - lines.len() - 1 - extra).min(8);
    let start = (selected / 8 * 8).max((selected + 1).saturating_sub(count));
    for (index, pattern) in Pattern::ALL.iter().enumerate().skip(start).take(count) {
        let focused = index == selected;
        let style = if focused { accent } else { Style::default() };
        let mut row = Line::from(Span::styled(if focused { "› " } else { "  " }, style));
        row.spans.extend(demo.draw(*pattern, false, &colors).spans);
        row.spans.push(Span::styled(
            format!("  {:02}  {:<10}", index + 1, pattern.name()),
            style,
        ));
        if w >= 42 && *pattern == app.indicator.pattern {
            row.spans.push(Span::styled("  current", muted));
        }
        lines.push(row);
    }
    if extra > 0 {
        let note = if app.run_motion_enabled {
            "r reset   ·   F4 close without applying"
        } else {
            "Motion off   ·   F3 in composer to resume"
        };
        lines.push(Line::styled(note, muted));
    }
    lines.push(Line::styled(footer, muted));
    lines
}

#[cfg(test)]
mod tests {
    use super::super::build_run_line;
    use super::*;
    use std::time::Duration;

    #[test]
    fn layouts_keep_hints_and_support_small_previews() {
        let mut app = AppState::default();
        app.runtime_info.active_run_id = Some("r".into());
        app.update_run_status("running".into());
        app.run_elapsed = Some(Duration::from_secs(83));
        app.stream_pulse.level = 6;
        for &layout in Layout::ALL {
            app.indicator.layout = layout;
            for width in [22, 27, 28, 31, 32, 64] {
                let line = build_run_line(&app, width);
                assert!(line.width() <= width);
                let text = line.to_string();
                assert!(text.contains("Esc stop"));
                assert_eq!(
                    text.contains("01:23"),
                    layout == Layout::Timer && width >= 28
                );
                assert_eq!(text.contains("writing"), layout == Layout::Live);
                assert_eq!(text.contains("RUNNING"), layout == Layout::Console);
            }
        }
        app.indicator.layout = Layout::Live;
        app.stream_pulse.reasoning = true;
        assert!(build_run_line(&app, 40).to_string().contains("thinking"));
        for &pattern in Pattern::ALL {
            app.indicator.pattern = pattern;
            for height in 1..=16 {
                let lines = gallery(&app, app.indicator, 40, height);
                assert!(lines.len() <= usize::from(height));
                assert!(lines[0].to_string().contains(pattern.name()));
            }
        }
    }
}
