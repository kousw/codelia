use super::composer::{command_suggestions, find_command, SLASH_COMMANDS};

#[derive(Default)]
pub(crate) struct MenuFocus {
    pub selected: Option<usize>,
    pub dismissed: bool,
}

pub(crate) struct Choice {
    pub token: &'static str,
    pub label: &'static str,
}

pub(crate) struct CommandMenu {
    pub choices: Vec<Choice>,
    pub usage: Option<&'static str>,
    pub argument: bool,
}

fn arguments(parent: &str) -> &'static [(&'static str, &'static str)] {
    match parent {
        "/session" => &[
            ("list", "Browse sessions"),
            ("pin", "Keep this session"),
            ("unpin", "Remove pin"),
            ("archive", "Archive and remove diagnostics"),
            ("unarchive", "Restore to active list"),
        ],
        "/session list" => &[
            ("--repo", "Include all worktrees"),
            ("--all", "Include all projects"),
        ],
        "/queue" => &[
            ("pick", "Choose a prompt to steer"),
            ("mode", "Choose Enter behavior"),
            ("steer", "Guide active run"),
            ("edit", "Review recovered text"),
            ("discard", "Drop one recovered draft"),
            ("retry", "Retry paused prompt"),
            ("cancel", "Discard one prompt"),
            ("clear", "Discard all queued prompts"),
        ],
        "/queue mode" => &[
            ("queue", "Send after this run"),
            ("steer", "Guide this run"),
            ("toggle", "Switch modes"),
        ],
        "/worktree" => &[
            ("list", "Browse worktrees"),
            ("create", "Create a worktree"),
            ("remove", "Remove a worktree"),
            ("prune", "Prune stale entries"),
        ],
        "/tasks" => &[
            ("list", "List tasks"),
            ("show", "Inspect task by ID"),
            ("cancel", "Cancel task by ID"),
        ],
        "/goal" => &[
            ("pause", "Pause goal"),
            ("resume", "Continue goal"),
            ("budget", "Set token budget"),
            ("clear", "Clear goal"),
        ],
        "/errors" => &[
            ("summary", "Show short errors"),
            ("detail", "Show details"),
            ("show", "Inspect last error"),
        ],
        "/perf" => &[
            ("on", "Show live metrics"),
            ("off", "Hide live metrics"),
            ("toggle", "Switch visibility"),
        ],
        "/fast" => &[
            ("on", "Use Fast"),
            ("off", "Use normal speed"),
            ("toggle", "Switch speed"),
            ("ultrafast", "Higher API pricing"),
        ],
        "/skills" => &[
            ("--scope", "Limit search by location"),
            ("--reload", "Reload local skills"),
        ],
        "/skills --scope" => &[
            ("all", "All skills"),
            ("repo", "Project skills"),
            ("user", "User skills"),
        ],
        "/context" => &[("brief", "Show short summary")],
        "/model" => &[("--session", "Select for this session")],
        "/model-session" => &[("reset", "Use default model")],
        "/mcp" => &[
            ("configured", "List configured servers"),
            ("reload", "Reload MCP servers"),
        ],
        "/shell" => &[("snapshot", "Inspect shell environment")],
        "/shell snapshot" => &[
            ("status", "Inspect snapshot"),
            ("reload", "Reload snapshot"),
            ("off", "Disable snapshot"),
            ("on", "Enable snapshot"),
        ],
        "/sandbox" => &[
            ("status", "Show current mode"),
            ("readonly", "Read only"),
            ("workspace-write", "Allow workspace writes"),
            ("full-access", "Unrestricted access"),
        ],
        "/auto-approve" => &[
            ("status", "Inspect approval mode"),
            ("workspace", "Workspace settings"),
            ("global", "Global defaults"),
            ("ask", "Ask before running"),
            ("auto", "Enable Auto mode"),
            ("off", "Disable Auto mode"),
        ],
        "/permissions" => &[
            ("list", "List shell rules"),
            ("remove", "Remove a rule"),
            ("trust", "Trust workspace"),
            ("untrust", "Remove trust"),
            ("run", "Review a shell command"),
        ],
        "/image-model" => &[
            ("status", "Inspect image model"),
            ("off", "Disable image generation"),
            ("builtin", "Use built-in image model"),
            ("openai", "Use OpenAI API"),
            ("openrouter", "Use OpenRouter API"),
        ],
        _ => &[],
    }
}

impl CommandMenu {
    pub fn common_prefix(&self) -> String {
        let tokens: Vec<_> = self.choices.iter().map(|c| c.token).collect();
        super::composer::longest_common_prefix(&tokens)
    }

    pub fn parse(input: &str) -> Option<Self> {
        let text = input.trim_start();
        if !text.starts_with('/') || input.contains(['\n', '\r']) {
            return None;
        }
        if let Some((parent, prefix)) = text.rsplit_once(char::is_whitespace) {
            let choices: Vec<_> = arguments(parent.trim_end())
                .iter()
                .filter(|(name, _)| name.starts_with(prefix))
                .map(|&(token, label)| Choice { token, label })
                .collect();
            let usage = if prefix.is_empty() && choices.len() <= 1 {
                find_command(parent.trim_end())
                    .filter(|s| s.usage != s.command)
                    .map(|s| s.usage)
            } else {
                None
            };
            if choices.is_empty() && usage.is_none() {
                return None;
            }
            return Some(Self {
                choices,
                usage,
                argument: true,
            });
        }
        let matches = command_suggestions(text, usize::MAX);
        let usage = matches
            .iter()
            .find(|s| matches.len() == 1 || s.command == text)
            .filter(|s| s.command != s.usage)
            .map(|s| s.usage);
        let choices = matches
            .iter()
            .map(|s| Choice {
                token: s.command,
                label: s.label,
            })
            .collect();
        Some(Self {
            choices,
            usage,
            argument: false,
        })
    }
}

#[derive(Default)]
pub(crate) struct HelpPanel {
    pub query: String,
    pub selected: usize,
    pub shortcuts: bool,
    pub detail: bool,
}

pub(crate) struct HelpEntry {
    pub key: &'static str,
    pub label: &'static str,
    pub detail: String,
}

const SHORTCUTS: &[(&str, &str)] = &[
    ("Esc", "Stop active run and keep draft"),
    ("Esc (idle)", "Clear draft"),
    ("Ctrl+Z", "Restore cleared draft when empty"),
    ("Ctrl+J", "Insert newline"),
    ("↑/↓", "Select suggestion or browse history"),
    ("Tab", "Complete command or argument"),
    ("Alt+V", "Paste image or file"),
    ("Alt+I", "Preview image"),
    ("Alt+P", "Toggle live metrics"),
    ("Alt+T", "Switch compact status metrics"),
    ("Alt+M", "Switch queue and steer"),
    ("Alt+Q", "Choose queued prompt to steer"),
    ("!", "Enter shell mode at empty input"),
    ("Esc / Backspace", "Exit empty shell mode"),
    ("F2", "Toggle mouse capture"),
    ("F3", "Toggle run animation"),
    ("F4", "Customize run indicator"),
    ("Drag", "Select log text in alternate mode"),
    ("Ctrl+C", "Cancel or quit"),
    ("Alt+H", "Open or close help"),
];

impl HelpPanel {
    pub fn entries(&self) -> Vec<HelpEntry> {
        let q = self.query.to_lowercase();
        if self.shortcuts {
            SHORTCUTS
                .iter()
                .filter(|(k, v)| k.to_lowercase().contains(&q) || v.to_lowercase().contains(&q))
                .map(|&(key, label)| HelpEntry {
                    key,
                    label,
                    detail: format!("{key}\n{label}"),
                })
                .collect()
        } else {
            SLASH_COMMANDS
                .iter()
                .filter(|s| {
                    s.usage.to_lowercase().contains(&q)
                        || s.summary.to_lowercase().contains(&q)
                        || s.label.to_lowercase().contains(&q)
                })
                .map(|s| HelpEntry {
                    key: s.command,
                    label: s.label,
                    detail: format!("{}\n{}", s.usage, s.summary),
                })
                .collect()
        }
    }
}
