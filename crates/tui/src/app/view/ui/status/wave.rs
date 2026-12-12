use crate::app::state::ui::indicator::Pattern;
use ratatui::style::{Color, Style};
use ratatui::text::{Line, Span};
use std::f32::consts::TAU;

#[derive(Clone, Copy)]
pub(super) struct Motion {
    pub tick: usize,
    pub level: u8,
    pub reasoning: bool,
}

impl Motion {
    fn phase(self, period: usize) -> f32 {
        TAU * (self.tick % period) as f32 / period as f32
    }

    // Light moves inward for reasoning, rightward for text, and eases
    // back into a slower pulse between bursts.
    fn sample(self, x: f32) -> f32 {
        let strength = self.level as f32 / 6.;
        let rest = (self.phase(24) - x * 1.6).sin();
        let distance = if self.reasoning { -x.abs() } else { x };
        let active = (self.phase(16) - distance * 2.6).sin();
        rest * (1.0 - strength) + active * strength
    }

    pub(super) fn draw(
        self,
        pattern: Pattern,
        compact: bool,
        colors: &[Color; 8],
    ) -> Line<'static> {
        let mut glyphs = self.glyphs(pattern);
        // A moving point can leave the middle cell empty. Keep a visible
        // sample when only one column is available.
        if compact && matches!(glyphs[1], ' ' | '⠀') {
            glyphs[1] = glyphs
                .into_iter()
                .find(|c| !matches!(c, ' ' | '⠀'))
                .unwrap_or('·');
        }
        let mut spans = Vec::with_capacity(4);
        for cell in if compact { 1..2 } else { 0..3 } {
            let light = 0.5 + 0.5 * self.sample((cell as f32 - 1.0) * 0.8);
            let color = colors[(light * 7.0).round() as usize];
            spans.push(Span::styled(
                glyphs[cell].to_string(),
                Style::default().fg(color),
            ));
        }
        Line::from(spans)
    }

    fn glyphs(self, pattern: Pattern) -> [char; 3] {
        use Pattern::*;
        let mut dots = Canvas::default();
        let t = self.tick % 240;
        let p = self.phase(24);
        let q = self.phase(16);
        let strength = self.level as f32 / 6.;
        match pattern {
            Wave | Echo | Pulse | Scope | Tide | Beats | Meter | Ripple => {
                for i in 0..6 {
                    let x = (i as f32 - 2.5) / 2.5;
                    let signal = self.sample(x);
                    let y = match pattern {
                        Wave => {
                            2. - 0.5 * strength
                                - signal * (0.65 + 1.2 * strength) * (1. - 0.5 * x.abs())
                        }
                        Echo => 1.5 + 1.4 * (p - 4. * x.abs()).cos(),
                        Pulse => 2. + [0., 0., -2., 1., 0., 0., 0., 0.][(i + 8 - t / 2 % 8) % 8],
                        Scope => 1.5 + 1.5 * (p + x * 5.).sin() * q.cos(),
                        Tide => 2. + (p - x * 2.).sin() + 0.5 * p.sin(),
                        Beats => 1.7 - (p + [0., 2., 4.][i / 2]).sin() * (0.9 + 0.6 * strength),
                        Meter => 1.5 + 1.45 * (q + i as f32 * 2.4).sin(),
                        Ripple => 1.5 + 1.4 * (q - 3. * x.abs()).cos(),
                        _ => unreachable!(),
                    };
                    if matches!(pattern, Tide | Beats | Meter) {
                        for j in y.round() as usize..4 {
                            dots.set(i, j);
                        }
                    } else {
                        dots.point(i as f32, y);
                        if pattern == Ripple {
                            dots.point(i as f32, 3. - y);
                        }
                    }
                }
            }
            Orbit | Binary | Comet | Radar => {
                let trail = match pattern {
                    Orbit => 2,
                    Binary => 1,
                    Comet => 5,
                    _ => 0,
                };
                for j in 0..=trail {
                    let a = p - j as f32 * 0.35;
                    dots.point(2.5 + 2.5 * a.cos(), 1.5 + 1.5 * a.sin());
                    if pattern == Binary {
                        dots.point(2.5 - 2.5 * a.cos(), 1.5 - 1.5 * a.sin());
                    }
                }
                if pattern == Radar {
                    for r in [0.0, 0.45, 0.75] {
                        dots.point(2.5 + 2.5 * r * p.cos(), 1.5 + 1.5 * r * p.sin());
                    }
                }
                if pattern == Orbit {
                    dots.set(2, 1);
                    dots.set(3, 2);
                }
            }
            Pendulum => {
                for i in 0..4 {
                    dots.point(2.5 + p.sin() * 0.8 * i as f32, i as f32);
                }
            }
            Helix => {
                for i in 0..6 {
                    let y = 1.5 * (p - i as f32 * 0.85).cos();
                    dots.point(i as f32, 1.5 + y);
                    dots.point(i as f32, 1.5 - y);
                }
            }
            Fan => {
                for arm in 0..3 {
                    let a = p + TAU * arm as f32 / 3.;
                    for r in [0.5, 1.] {
                        dots.point(2.5 + 2.5 * r * a.cos(), 1.5 + 1.5 * r * a.sin());
                    }
                }
            }
            Bounce => {
                let x = 2.5 - 2.5 * p.cos();
                dots.point(x, 3. - 3. * (p * 2.).sin().abs());
                dots.point(x, 3.);
                dots.set(0, 3);
                dots.set(5, 3);
            }
            Rain | Snow => {
                for (i, offset) in [0, 3, 6, 2, 5, 1].into_iter().enumerate() {
                    let y = (t / 2 + offset) % 8;
                    let x = if pattern == Rain { i } else { (i + t / 4) % 6 };
                    if y < 4 {
                        dots.set(x, y);
                    }
                    if pattern == Rain && (1..=4).contains(&y) {
                        dots.set(x, y - 1);
                    }
                }
            }
            Spark => {
                for (i, j) in [(1, 1), (4, 2)] {
                    dots.set(i, j);
                    if (t / 3 + i) % 6 < 2 {
                        dots.set(i - 1, j);
                        dots.set(i + 1, j);
                        dots.set(i, j - 1);
                        dots.set(i, j + 1);
                    }
                }
            }
            Blink => {
                for i in [0, 1, 4, 5] {
                    dots.set(i, 2);
                    if t % 24 != 19 && t % 24 != 20 {
                        dots.set(i, 1);
                    }
                }
                dots.set(2, 3);
                dots.set(3, 3);
            }
            Life => {
                for (x, y) in [(0, 1), (1, 2), (2, 0), (2, 1), (2, 2)] {
                    dots.set((x + t / 3) % 6, (y + t / 3) % 4);
                }
            }
            Stairs | Loader | Loom => {
                for x in 0..6 {
                    for y in 0..4 {
                        let lit = match pattern {
                            Stairs => (x + y + t / 2) % 6 < 2,
                            Loader => (x + 12 - t / 2 % 12) % 12 < 6,
                            _ => (x + y + t / 3).is_multiple_of(2) && (x + t / 2) % 6 != y,
                        };
                        if lit {
                            dots.set(x, y);
                        }
                    }
                }
                if pattern == Loader {
                    dots.set(0, 3);
                    dots.set(5, 3);
                }
            }
            Tunnel => return sequence(t, &[b"> <", b">.<", b">o<", b"(o)", b"(.)", b" . "]),
            Matrix => {
                return sequence(
                    t,
                    &[
                        b"001", b"011", b"010", b"110", b"111", b"101", b"100", b"000",
                    ],
                )
            }
            Circuit => return sequence(t, &[b"o--", b"-o-", b"--o", b"--+", b"-+-", b"+--"]),
            Slash => {
                return sequence(
                    t,
                    &[
                        b"/  ", b"// ", b"///", b" //", b"  /", b"  |", b" | ", b"|  ",
                    ],
                )
            }
            Braces => {
                return sequence(
                    t,
                    &[
                        b"{ }", b"{.}", b"[.]", b"(.)", b"<.>", b"(.)", b"[.]", b"{.}",
                    ],
                )
            }
            Morse => return sequence(t, &[b"...", b"..-", b".--", b"---", b"--.", b"-.."]),
            Shift => return sequence(t, &[b">..", b">>.", b">>>", b".>>", b"..>", b"..."]),
            Dials => {
                return sequence(
                    t,
                    &[
                        b"-/|", b"/|\\", b"|\\-", b"\\-/", b"-/|", b"\\-/", b"|\\-", b"/|\\",
                    ],
                )
            }
        }
        dots.0
            .map(|bits| char::from_u32(0x2800 + u32::from(bits)).unwrap())
    }
}

fn sequence(tick: usize, frames: &[&[u8; 3]]) -> [char; 3] {
    frames[tick / 2 % frames.len()].map(char::from)
}

#[derive(Default)]
struct Canvas([u8; 3]);

impl Canvas {
    fn set(&mut self, x: usize, y: usize) {
        const MASK: [[u8; 4]; 2] = [[1, 2, 4, 64], [8, 16, 32, 128]];
        self.0[x / 2] |= MASK[x % 2][y];
    }

    fn point(&mut self, x: f32, y: f32) {
        self.set(
            x.round().clamp(0., 5.) as usize,
            y.round().clamp(0., 3.) as usize,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn each_pattern_moves_and_keeps_a_visible_marker_at_both_widths() {
        let colors = crate::app::theme::ui_colors().run_wave;
        let mut seen = std::collections::HashSet::new();
        for &pattern in Pattern::ALL {
            let mut frames = Vec::new();
            for tick in 0..240 {
                let m = Motion {
                    tick,
                    level: 6,
                    reasoning: false,
                };
                for compact in [true, false] {
                    let line = m.draw(pattern, compact, &colors);
                    assert_eq!(line.width(), if compact { 1 } else { 3 });
                    assert!(
                        line.to_string().chars().any(|c| !matches!(c, ' ' | '⠀')),
                        "{pattern:?} tick {tick}"
                    );
                }
                frames.push(m.glyphs(pattern));
            }
            assert!(frames.iter().any(|f| *f != frames[0]), "{pattern:?}");
            assert!(seen.insert(frames), "{pattern:?}");
        }
    }
}
