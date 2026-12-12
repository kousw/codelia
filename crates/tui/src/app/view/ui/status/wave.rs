use crate::app::AppState;
use ratatui::style::{Color, Style};
use ratatui::text::{Line, Span};
use std::f32::consts::TAU;

/// Sample six Braille dots. Narrow layouts show only the middle pair.
pub(super) fn run_wave(app: &AppState, compact: bool, colors: &[Color; 8]) -> Line<'static> {
    const LEFT: [u8; 4] = [1, 2, 4, 64];
    const RIGHT: [u8; 4] = [8, 16, 32, 128];
    let phase = |period| TAU * (app.spinner_index % period) as f32 / period as f32;
    let strength = f32::from(app.stream_pulse.level) / 6.0;
    // A slow breath between bursts. Reasoning folds both sides toward the
    // center, while output moves left to right. Blend back as activity fades.
    let sample = |x: f32| {
        let rest = (phase(24) - x * 1.6).sin();
        let distance = if app.stream_pulse.reasoning {
            -x.abs()
        } else {
            x
        };
        let active = (phase(16) - distance * 2.6).sin();
        rest * (1.0 - strength) + active * strength
    };
    let row = |dot: usize| {
        let x = (dot as f32 - 2.5) / 2.5;
        let height = sample(x) * (0.65 + 1.2 * strength) * (1.0 - 0.5 * x.abs());
        (2.0 - 0.5 * strength - height).round().clamp(0., 3.) as usize
    };
    let mut spans = Vec::with_capacity(4);
    let cells = if compact { 1..2 } else { 0..3 };
    for cell in cells {
        let bits = LEFT[row(2 * cell)] | RIGHT[row(2 * cell + 1)];
        let glyph = char::from_u32(0x2800 + u32::from(bits)).unwrap();
        let light = 0.5 + 0.5 * sample((cell as f32 - 1.0) * 0.8);
        let color = colors[(light * 7.0).round() as usize];
        spans.push(Span::styled(glyph.to_string(), Style::default().fg(color)));
    }
    Line::from(spans)
}
