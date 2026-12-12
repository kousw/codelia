#[cfg(test)]
use crate::app::state::parse_theme_name;
use crate::app::state::{LogColor, ThemeName};
use ratatui::style::{Color, Modifier};
use std::sync::{Mutex, OnceLock};

#[derive(Clone, Copy)]
pub(crate) struct InlinePalette {
    pub(crate) heading: LogColor,
    pub(crate) bold: LogColor,
    pub(crate) inline_code: LogColor,
}

#[derive(Clone, Copy)]
pub(crate) struct UiColors {
    pub(crate) input_bg: Color,
    pub(crate) code_block_bg: Color,
    pub(crate) diff_code_block_bg: Color,
    pub(crate) diff_added_bg: Color,
    pub(crate) diff_removed_bg: Color,
    pub(crate) surface_fg: Color,
    pub(crate) selection_fg: Color,
    pub(crate) selection_bg: Color,
    pub(crate) log_primary_fg: Color,
    pub(crate) log_muted_fg: Color,
    pub(crate) log_system_fg: Color,
    pub(crate) log_tool_call_fg: Color,
    pub(crate) log_tool_result_fg: Color,
    pub(crate) log_status_fg: Color,
    pub(crate) log_space_fg: Color,
    pub(crate) log_error_fg: Color,
    pub(crate) run_ready_fg: Color,
    pub(crate) run_wave: [Color; 8],
    pub(crate) run_completed_fg: Color,
    pub(crate) run_cancelled_fg: Color,
    pub(crate) run_error_fg: Color,
    pub(crate) debug_perf_fg: Color,
    pub(crate) bang_prefix_fg: Color,
    pub(crate) panel_divider_fg: Color,
    pub(crate) low_emphasis_modifier: Modifier,
}

#[derive(Clone, Copy)]
struct ThemeDefinition {
    inline_palette: InlinePalette,
    syntect_theme_name: &'static str,
    ui: UiColors,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ThemeKind {
    Codelia,
    Ocean,
    Forest,
    Rose,
    Sakura,
    Mauve,
    Plum,
    Iris,
    Crimson,
    Wine,
}

static THEME_DEFINITION: OnceLock<Mutex<ThemeDefinition>> = OnceLock::new();
static CURRENT_THEME_NAME: OnceLock<Mutex<ThemeName>> = OnceLock::new();
static COLOR_SCHEME: OnceLock<Mutex<ColorScheme>> = OnceLock::new();

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ColorScheme {
    Dark,
    Light,
}

impl ColorScheme {
    fn from_setting(value: Option<&str>) -> Self {
        match value.map(str::trim) {
            Some(value) if value.eq_ignore_ascii_case("light") => Self::Light,
            _ => Self::Dark,
        }
    }
}

fn initial_color_scheme() -> ColorScheme {
    #[cfg(test)]
    {
        ColorScheme::from_setting(
            std::env::var("CODELIA_TEST_TUI_COLOR_SCHEME")
                .ok()
                .as_deref(),
        )
    }
    #[cfg(not(test))]
    {
        ColorScheme::Dark
    }
}

fn color_scheme_mutex() -> &'static Mutex<ColorScheme> {
    COLOR_SCHEME.get_or_init(|| Mutex::new(initial_color_scheme()))
}

fn color_scheme() -> ColorScheme {
    color_scheme_mutex()
        .lock()
        .map(|value| *value)
        .unwrap_or(ColorScheme::Dark)
}

pub(crate) fn apply_color_scheme(value: &str) {
    let next = ColorScheme::from_setting(Some(value));
    if let Ok(mut current) = color_scheme_mutex().lock() {
        *current = next;
    }
    let name = current_theme_name();
    if let Ok(mut definition) = theme_definition_mutex().lock() {
        *definition = build_theme_for_scheme(name, next);
    }
}

fn theme_kind_for_name(name: ThemeName) -> ThemeKind {
    match name {
        ThemeName::Codelia => ThemeKind::Codelia,
        ThemeName::Ocean => ThemeKind::Ocean,
        ThemeName::Forest => ThemeKind::Forest,
        ThemeName::Rose => ThemeKind::Rose,
        ThemeName::Sakura => ThemeKind::Sakura,
        ThemeName::Mauve => ThemeKind::Mauve,
        ThemeName::Plum => ThemeKind::Plum,
        ThemeName::Iris => ThemeKind::Iris,
        ThemeName::Crimson => ThemeKind::Crimson,
        ThemeName::Wine => ThemeKind::Wine,
    }
}

fn current_theme_name() -> ThemeName {
    let lock = CURRENT_THEME_NAME.get_or_init(|| Mutex::new(ThemeName::Codelia));
    lock.lock()
        .map(|value| *value)
        .unwrap_or(ThemeName::Codelia)
}

pub(crate) fn active_theme_name() -> ThemeName {
    current_theme_name()
}

fn selected_theme_kind() -> ThemeKind {
    theme_kind_for_name(current_theme_name())
}

const fn inline_palette_for_kind(kind: ThemeKind) -> InlinePalette {
    match kind {
        ThemeKind::Ocean => InlinePalette {
            heading: LogColor::rgb(124, 193, 255),
            bold: LogColor::rgb(169, 218, 255),
            inline_code: LogColor::rgb(165, 205, 219),
        },
        ThemeKind::Forest => InlinePalette {
            heading: LogColor::rgb(149, 208, 146),
            bold: LogColor::rgb(186, 230, 173),
            inline_code: LogColor::rgb(167, 206, 188),
        },
        ThemeKind::Rose => InlinePalette {
            heading: LogColor::rgb(201, 112, 130),
            bold: LogColor::rgb(222, 161, 175),
            inline_code: LogColor::rgb(207, 188, 202),
        },
        ThemeKind::Sakura => InlinePalette {
            heading: LogColor::rgb(232, 152, 176),
            bold: LogColor::rgb(244, 193, 210),
            inline_code: LogColor::rgb(232, 208, 220),
        },
        ThemeKind::Mauve => InlinePalette {
            heading: LogColor::rgb(195, 144, 201),
            bold: LogColor::rgb(218, 182, 224),
            inline_code: LogColor::rgb(208, 193, 217),
        },
        ThemeKind::Plum => InlinePalette {
            heading: LogColor::rgb(165, 118, 173),
            bold: LogColor::rgb(191, 156, 199),
            inline_code: LogColor::rgb(186, 174, 197),
        },
        ThemeKind::Iris => InlinePalette {
            heading: LogColor::rgb(157, 140, 214),
            bold: LogColor::rgb(188, 176, 234),
            inline_code: LogColor::rgb(190, 186, 221),
        },
        ThemeKind::Crimson => InlinePalette {
            heading: LogColor::rgb(200, 107, 123),
            bold: LogColor::rgb(217, 138, 154),
            inline_code: LogColor::rgb(193, 176, 205),
        },
        ThemeKind::Wine => InlinePalette {
            heading: LogColor::rgb(176, 122, 143),
            bold: LogColor::rgb(199, 154, 170),
            inline_code: LogColor::rgb(187, 178, 202),
        },
        ThemeKind::Codelia => InlinePalette {
            heading: LogColor::rgb(232, 178, 92),
            bold: LogColor::rgb(248, 208, 120),
            inline_code: LogColor::rgb(215, 188, 155),
        },
    }
}

fn linear_component(component: u8) -> f64 {
    let value = f64::from(component) / 255.0;
    if value <= 0.04045 {
        value / 12.92
    } else {
        ((value + 0.055) / 1.055).powf(2.4)
    }
}

fn relative_luminance(color: LogColor) -> f64 {
    0.2126 * linear_component(color.r)
        + 0.7152 * linear_component(color.g)
        + 0.0722 * linear_component(color.b)
}

fn mix_channel(from: u8, to: u8, amount: f64) -> u8 {
    (f64::from(from) + (f64::from(to) - f64::from(from)) * amount)
        .round()
        .clamp(0.0, 255.0) as u8
}

fn mix_color(from: LogColor, to: LogColor, amount: f64) -> LogColor {
    LogColor::rgb(
        mix_channel(from.r, to.r, amount),
        mix_channel(from.g, to.g, amount),
        mix_channel(from.b, to.b, amount),
    )
}

fn accent_for_scheme(color: LogColor, scheme: ColorScheme) -> LogColor {
    // A single mid-luminance palette works on pure black/white, but not on gray
    // terminals. Preserve readable source colors; only adjust toward more contrast.
    let (target_luminance, darkening) = match scheme {
        ColorScheme::Dark => (0.40, false),
        ColorScheme::Light => (0.10, true),
    };
    let luminance = relative_luminance(color);
    if (darkening && luminance <= target_luminance) || (!darkening && luminance >= target_luminance)
    {
        return color;
    }
    let endpoint = if darkening {
        LogColor::rgb(0, 0, 0)
    } else {
        LogColor::rgb(255, 255, 255)
    };
    let mut low = 0.0;
    let mut high = 1.0;
    for _ in 0..16 {
        let mid = (low + high) / 2.0;
        let luminance = relative_luminance(mix_color(color, endpoint, mid));
        if (luminance > target_luminance) == darkening {
            low = mid;
        } else {
            high = mid;
        }
    }
    mix_color(color, endpoint, high)
}

fn inline_palette_for_scheme(kind: ThemeKind, scheme: ColorScheme) -> InlinePalette {
    let palette = inline_palette_for_kind(kind);
    InlinePalette {
        heading: accent_for_scheme(palette.heading, scheme),
        bold: accent_for_scheme(palette.bold, scheme),
        inline_code: accent_for_scheme(palette.inline_code, scheme),
    }
}

fn log_color_to_color(value: LogColor) -> Color {
    Color::Rgb(value.r, value.g, value.b)
}

fn ui_colors_for_scheme(kind: ThemeKind, scheme: ColorScheme) -> UiColors {
    let palette = inline_palette_for_scheme(kind, scheme);
    let accent_heading = log_color_to_color(palette.heading);
    let accent_bold = log_color_to_color(palette.bold);
    let accent_inline = log_color_to_color(palette.inline_code);
    let muted_color = accent_for_scheme(LogColor::rgb(128, 128, 128), scheme);
    let muted = log_color_to_color(muted_color);
    let error = log_color_to_color(accent_for_scheme(LogColor::rgb(220, 50, 60), scheme));
    let completed = log_color_to_color(accent_for_scheme(LogColor::rgb(45, 155, 75), scheme));
    UiColors {
        input_bg: Color::Rgb(40, 40, 40),
        code_block_bg: Color::Rgb(36, 44, 52),
        diff_code_block_bg: Color::Rgb(24, 30, 36),
        diff_added_bg: Color::Rgb(21, 45, 33),
        diff_removed_bg: Color::Rgb(53, 28, 31),
        surface_fg: Color::Rgb(238, 238, 238),
        selection_fg: Color::Rgb(250, 250, 250),
        selection_bg: Color::Rgb(72, 89, 111),
        log_primary_fg: Color::Reset,
        log_muted_fg: muted,
        log_system_fg: accent_heading,
        log_tool_call_fg: accent_bold,
        log_tool_result_fg: Color::Reset,
        log_status_fg: accent_heading,
        log_space_fg: Color::Reset,
        log_error_fg: error,
        run_ready_fg: Color::Reset,
        run_wave: std::array::from_fn(|i| {
            log_color_to_color(mix_color(muted_color, palette.bold, i as f64 / 7.0))
        }),
        run_completed_fg: completed,
        run_cancelled_fg: error,
        run_error_fg: error,
        debug_perf_fg: accent_inline,
        // The composer has an explicit dark background, even in light mode.
        bang_prefix_fg: log_color_to_color(inline_palette_for_scheme(kind, ColorScheme::Dark).bold),
        panel_divider_fg: log_color_to_color(accent_for_scheme(
            LogColor::rgb(128, 128, 128),
            ColorScheme::Dark,
        )),
        low_emphasis_modifier: Modifier::empty(),
    }
}

fn syntect_theme_name_for_kind(kind: ThemeKind) -> &'static str {
    match kind {
        ThemeKind::Ocean => "base16-ocean.dark",
        ThemeKind::Forest => "Solarized (dark)",
        ThemeKind::Rose
        | ThemeKind::Sakura
        | ThemeKind::Mauve
        | ThemeKind::Plum
        | ThemeKind::Iris
        | ThemeKind::Crimson
        | ThemeKind::Wine
        | ThemeKind::Codelia => "Solarized (dark)",
    }
}

fn build_theme_definition(name: ThemeName) -> ThemeDefinition {
    build_theme_for_scheme(name, color_scheme())
}

fn build_theme_for_scheme(name: ThemeName, scheme: ColorScheme) -> ThemeDefinition {
    let kind = theme_kind_for_name(name);
    let inline_palette = inline_palette_for_scheme(kind, scheme);
    ThemeDefinition {
        inline_palette,
        syntect_theme_name: syntect_theme_name_for_kind(kind),
        ui: ui_colors_for_scheme(kind, scheme),
    }
}

fn theme_definition_mutex() -> &'static Mutex<ThemeDefinition> {
    THEME_DEFINITION.get_or_init(|| Mutex::new(build_theme_definition(current_theme_name())))
}

pub(crate) fn apply_theme_name(name: ThemeName) {
    if let Ok(mut current) = CURRENT_THEME_NAME
        .get_or_init(|| Mutex::new(ThemeName::Codelia))
        .lock()
    {
        *current = name;
    }
    if let Ok(mut definition) = theme_definition_mutex().lock() {
        *definition = build_theme_definition(name);
    }
}

pub(crate) fn inline_palette() -> InlinePalette {
    theme_definition_mutex()
        .lock()
        .map(|theme| theme.inline_palette)
        .unwrap_or_else(|_| inline_palette_for_scheme(selected_theme_kind(), color_scheme()))
}

pub(crate) fn indicator_colors(color: Option<ThemeName>, theme: &UiColors) -> [Color; 8] {
    color.map_or(theme.run_wave, |name| {
        ui_colors_for_scheme(theme_kind_for_name(name), color_scheme()).run_wave
    })
}

pub(crate) fn ui_colors() -> UiColors {
    theme_definition_mutex()
        .lock()
        .map(|theme| theme.ui)
        .unwrap_or_else(|_| ui_colors_for_scheme(selected_theme_kind(), color_scheme()))
}

pub(crate) fn syntect_theme_name() -> &'static str {
    theme_definition_mutex()
        .lock()
        .map(|theme| theme.syntect_theme_name)
        .unwrap_or("Solarized (dark)")
}

pub(crate) fn syntect_fallback_theme_name() -> &'static str {
    "Solarized (dark)"
}

#[cfg(test)]
pub(crate) fn inline_palette_for(theme: &str) -> InlinePalette {
    let name = parse_theme_name(theme).unwrap_or(ThemeName::Codelia);
    inline_palette_for_kind(theme_kind_for_name(name))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_codelia_preserves_bright_accents() {
        let theme = build_theme_for_scheme(ThemeName::Codelia, ColorScheme::from_setting(None));
        let original = inline_palette_for_kind(ThemeKind::Codelia);
        assert_eq!(theme.inline_palette.heading, original.heading);
        assert_eq!(theme.inline_palette.bold, original.bold);
        assert_eq!(theme.inline_palette.inline_code, original.inline_code);
    }

    #[test]
    fn palettes_use_terminal_defaults_and_explicit_dark_surfaces() {
        for scheme in [ColorScheme::Dark, ColorScheme::Light] {
            let colors = build_theme_for_scheme(ThemeName::Codelia, scheme).ui;
            assert_eq!(colors.input_bg, Color::Rgb(40, 40, 40));
            assert_eq!(colors.surface_fg, Color::Rgb(238, 238, 238));
            assert_eq!(colors.selection_fg, Color::Rgb(250, 250, 250));
            assert_eq!(colors.selection_bg, Color::Rgb(72, 89, 111));
            assert_eq!(colors.log_primary_fg, Color::Reset);
            assert_eq!(colors.low_emphasis_modifier, Modifier::empty());
            assert!(contrast(rgb(colors.bang_prefix_fg), rgb(colors.input_bg)) >= 4.5);
            assert!(contrast(rgb(colors.panel_divider_fg), rgb(colors.input_bg)) >= 4.5);
        }
    }

    fn rgb(color: Color) -> LogColor {
        match color {
            Color::Rgb(r, g, b) => LogColor::rgb(r, g, b),
            other => panic!("expected explicit RGB, got {other:?}"),
        }
    }

    fn contrast(foreground: LogColor, background: LogColor) -> f64 {
        let fg = relative_luminance(foreground);
        let bg = relative_luminance(background);
        (fg.max(bg) + 0.05) / (fg.min(bg) + 0.05)
    }

    #[test]
    fn color_scheme_defaults_to_dark_and_accepts_explicit_light() {
        for value in [None, Some(""), Some("dark"), Some("auto"), Some("invalid")] {
            assert_eq!(ColorScheme::from_setting(value), ColorScheme::Dark);
        }
        for value in ["light", "LIGHT", " Light "] {
            assert_eq!(ColorScheme::from_setting(Some(value)), ColorScheme::Light);
        }
    }

    #[test]
    fn every_theme_contrasts_with_its_scheme_including_gray_backgrounds() {
        let names = [
            ThemeName::Codelia,
            ThemeName::Ocean,
            ThemeName::Forest,
            ThemeName::Rose,
            ThemeName::Sakura,
            ThemeName::Mauve,
            ThemeName::Plum,
            ThemeName::Iris,
            ThemeName::Crimson,
            ThemeName::Wine,
        ];
        for scheme in [ColorScheme::Dark, ColorScheme::Light] {
            let backgrounds = match scheme {
                ColorScheme::Dark => vec![
                    LogColor::rgb(0, 0, 0),
                    LogColor::rgb(40, 40, 40),
                    LogColor::rgb(56, 62, 70),
                ],
                ColorScheme::Light => {
                    vec![LogColor::rgb(255, 255, 255), LogColor::rgb(238, 238, 238)]
                }
            };
            for name in names {
                let theme = build_theme_for_scheme(name, scheme);
                let palette = theme.inline_palette;
                let ui = theme.ui;
                let colors = [
                    palette.heading,
                    palette.bold,
                    palette.inline_code,
                    rgb(ui.log_muted_fg),
                    rgb(ui.log_system_fg),
                    rgb(ui.log_tool_call_fg),
                    rgb(ui.log_status_fg),
                    rgb(ui.log_error_fg),
                    rgb(ui.run_completed_fg),
                    rgb(ui.run_cancelled_fg),
                    rgb(ui.run_error_fg),
                    rgb(ui.debug_perf_fg),
                ];
                for color in colors.into_iter().chain(ui.run_wave.map(rgb)) {
                    for background in &backgrounds {
                        assert!(
                            contrast(color, *background) >= 4.5,
                            "{name:?}/{scheme:?}: {color:?} lacks contrast on {background:?}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn painted_code_surfaces_use_dark_syntax_themes() {
        assert_eq!(
            syntect_theme_name_for_kind(ThemeKind::Ocean),
            "base16-ocean.dark"
        );
        assert_eq!(syntect_fallback_theme_name(), "Solarized (dark)");
    }
}
