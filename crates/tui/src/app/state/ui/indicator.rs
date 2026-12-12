use super::{parse_theme_name, theme_options, ThemeName};

macro_rules! choices {
    ($name:ident, $first:ident, $($choice:ident),+ $(,)?) => {
        #[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
        pub(crate) enum $name {
            #[default]
            $first, $($choice),+
        }
        impl $name {
            pub(crate) const ALL: &'static [Self] = &[Self::$first, $(Self::$choice),+];

            pub(crate) fn name(self) -> &'static str {
                match self {
                    Self::$first => stringify!($first),
                    $(Self::$choice => stringify!($choice)),+
                }
            }

            fn parse(value: &str) -> Option<Self> {
                Self::ALL.iter().copied().find(|v| v.name().eq_ignore_ascii_case(value))
            }

            pub(crate) fn step(self, by: isize) -> Self {
                let n = Self::ALL.len() as isize;
                Self::ALL[(self as isize + by).rem_euclid(n) as usize]
            }
        }
    };
}

choices!(
    Pattern, Wave, Echo, Pulse, Scope, Tide, Beats, Meter, Ripple, Orbit, Binary, Pendulum, Helix,
    Fan, Radar, Bounce, Comet, Rain, Snow, Spark, Blink, Life, Stairs, Loader, Loom, Tunnel,
    Matrix, Circuit, Slash, Braces, Morse, Shift, Dials,
);
choices!(Layout, Classic, Live, Timer, Console);

#[derive(Default, Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Indicator {
    pub(crate) pattern: Pattern,
    pub(crate) color: Option<ThemeName>,
    pub(crate) layout: Layout,
}

impl Indicator {
    pub(crate) fn color_name(self) -> &'static str {
        self.color.map_or("theme", ThemeName::as_str)
    }

    pub(crate) fn step_color(&mut self, by: isize) {
        let options = theme_options();
        let current = options
            .iter()
            .position(|v| Some(v.name) == self.color)
            .map_or(0, |i| i + 1);
        let index = (current as isize + by).rem_euclid(options.len() as isize + 1);
        self.color = (index != 0).then(|| options[index as usize - 1].name);
    }

    pub(crate) fn parse(mut self, mut args: std::str::SplitWhitespace<'_>) -> Option<Self> {
        self.pattern = Pattern::parse(args.next()?)?;
        if let Some(color) = args.next() {
            self.color = if color.eq_ignore_ascii_case("theme") {
                None
            } else {
                Some(parse_theme_name(color)?)
            };
        }
        if let Some(layout) = args.next() {
            self.layout = Layout::parse(layout)?;
        }
        args.next().is_none().then_some(self)
    }
}
