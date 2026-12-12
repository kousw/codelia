use ratatui::style::{Color, Style};
use ratatui::text::{Line, Span};
use std::f32::consts::{PI, TAU};

/// One dot per half cell. Taper both ends so the line stays anchored
/// while a crest travels through the middle.
pub(super) fn run_wave(tick: usize, pulse: u8, colors: &[Color; 8]) -> Line<'static> {
    const WIDTH: usize = 9;
    const LEFT: [u8; 4] = [1, 2, 4, 64];
    const RIGHT: [u8; 4] = [8, 16, 32, 128];
    let phase = TAU * (tick % 28) as f32 / 28.0;
    let strength = f32::from(pulse) / 6.0;
    let row = |dot: usize| {
        let x = dot as f32 / (2 * WIDTH - 1) as f32;
        let amplitude = (PI * x).sin() * (0.85 + strength);
        let height = amplitude * (TAU * x - phase).sin();
        (2.0 - 0.5 * strength - height).round().clamp(0., 3.) as usize
    };
    let mut spans = Vec::with_capacity(WIDTH + 1);
    for cell in 0..WIDTH {
        let bits = LEFT[row(2 * cell)] | RIGHT[row(2 * cell + 1)];
        let glyph = char::from_u32(0x2800 + u32::from(bits)).unwrap();
        let x = (cell as f32 + 0.5) / WIDTH as f32;
        let light = (PI * x).sin() * (0.5 + 0.5 * (TAU * x - phase).sin());
        let color = colors[(light * 7.0).round() as usize];
        spans.push(Span::styled(glyph.to_string(), Style::default().fg(color)));
    }
    Line::from(spans)
}
