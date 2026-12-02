use std::env;

use crate::app::util::debug::debug_config;
use crate::entry::terminal_mode::RequestedTerminalMode;
use crate::protocol::SessionListScope;

mod remote;
pub(crate) use remote::parse_remote_launch;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ResumeMode {
    None,
    Picker(SessionListScope),
    Id(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BasicCliMode {
    Run,
    Help,
    Version,
}

pub(crate) fn parse_basic_cli_mode() -> BasicCliMode {
    parse_basic_cli_mode_from_args(env::args().skip(1))
}

pub(crate) fn parse_basic_cli_mode_from_args(
    args: impl IntoIterator<Item = impl AsRef<str>>,
) -> BasicCliMode {
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
        let value = arg.as_ref();
        if takes_value(value) {
            let _ = args.next();
            continue;
        }
        if value == "-h" || value == "--help" {
            return BasicCliMode::Help;
        }
        if value == "-V" || value == "-v" || value == "--version" {
            return BasicCliMode::Version;
        }
    }
    BasicCliMode::Run
}

pub(crate) fn resolve_version_label() -> String {
    let tui_version = env!("CARGO_PKG_VERSION");
    let ctx = crate::entry::launch_context::launch_context();
    resolve_version_label_with_builds(
        ctx.cli_version.as_deref(),
        tui_version,
        ctx.cli_build.as_deref(),
        option_env!("CODELIA_TUI_BUILD"),
    )
}

#[cfg(test)]
pub(crate) fn resolve_version_label_from_versions(
    cli_version: Option<&str>,
    tui_version: &str,
) -> String {
    resolve_version_label_with_builds(cli_version, tui_version, None, None)
}

pub(crate) fn resolve_version_label_with_builds(
    cli_version: Option<&str>,
    _tui_version: &str,
    cli_build: Option<&str>,
    tui_build: Option<&str>,
) -> String {
    let normalized = cli_version.map(str::trim).filter(|value| !value.is_empty());
    let base = match normalized {
        Some(cli) => format!("codelia {cli}"),
        None => "codelia".to_string(),
    };
    let cli_id = cli_build.map(str::trim).filter(|value| !value.is_empty());
    let tui_id = tui_build.map(str::trim).filter(|value| !value.is_empty());
    match (cli_id, tui_id) {
        (Some(cli), Some(tui)) if cli == tui => format!("{base} (dev {cli})"),
        (Some(cli), Some(tui)) => format!("{base} (dev cli:{cli} tui:{tui})"),
        (Some(cli), None) => format!("{base} (dev cli:{cli})"),
        (None, Some(tui)) => format!("{base} (dev tui:{tui})"),
        (None, None) => base,
    }
}

pub(crate) fn print_basic_help() {
    println!("usage: codelia-tui [options]");
    println!();
    println!("options:");
    println!("  -h, --help                       Show this help");
    println!("  -V, -v, --version                Show version");
    println!("  --debug[=true|false]             Enable debug runtime/RPC log lines");
    println!("  --diagnostics[=true|false]       Enable per-call LLM diagnostics");
    println!("  -r, --resume [session_id]        Resume latest/session picker/session id");
    println!(
        "  --repo, --worktrees              With --resume, list sessions across the repository"
    );
    println!("  --initial-message <text>         Queue initial prompt");
    println!("  --initial-user-message <text>    Alias of --initial-message");
    println!("  --tui-mode <mode>                Terminal mode: auto (default), inline, alternate");
    println!(
        "  --color-scheme <dark|light>      Terminal palette scheme (overrides tui.color_scheme)"
    );
    println!(
        "  --image-protocol <mode>          Image preview protocol: halfblocks (default), kitty"
    );
    println!("  --debug-perf[=true|false]        Enable perf panel");
    println!("  --ssh <host>[:<path>]  Connect to a runtime over SSH");
    println!("  --ssh-remote-cmd <cmd>  Override the remote runtime command");
    println!("  --sandbox-mode <mode>            readonly, workspace-write, or full-access");
}

pub(crate) fn parse_terminal_mode() -> Result<RequestedTerminalMode, String> {
    parse_terminal_mode_from_args(env::args().skip(1))
}

pub(crate) fn parse_terminal_mode_from_args(
    args: impl IntoIterator<Item = impl AsRef<str>>,
) -> Result<RequestedTerminalMode, String> {
    let mut args = args
        .into_iter()
        .map(|arg| arg.as_ref().to_string())
        .peekable();
    let mut selected = None;

    while let Some(arg) = args.next() {
        if let Some(value) = arg.strip_prefix("--tui-mode=") {
            selected = Some(parse_terminal_mode_value(value, "--tui-mode")?);
            continue;
        }
        if arg == "--tui-mode" {
            let Some(value) = args.next() else {
                return Err(terminal_mode_missing_value("--tui-mode"));
            };
            if value.starts_with('-') {
                return Err(terminal_mode_missing_value("--tui-mode"));
            }
            selected = Some(parse_terminal_mode_value(&value, "--tui-mode")?);
        } else if takes_value(&arg) {
            let _ = args.next();
        }
    }

    Ok(selected.unwrap_or_default())
}

pub(crate) fn parse_color_scheme_arg() -> Result<Option<String>, String> {
    parse_mode_value(env::args().skip(1), "--color-scheme", "dark|light")
}

pub(crate) fn parse_image_protocol_arg() -> Result<Option<String>, String> {
    parse_mode_value(env::args().skip(1), "--image-protocol", "halfblocks|kitty")
}

fn parse_terminal_mode_value(value: &str, source: &str) -> Result<RequestedTerminalMode, String> {
    if value.trim().is_empty() {
        return Err(terminal_mode_missing_value(source));
    }
    value
        .parse()
        .map_err(|_| format!("{source} must be one of: auto, inline, alternate"))
}

fn terminal_mode_missing_value(source: &str) -> String {
    format!("{source} requires a value: auto, inline, or alternate")
}

pub(crate) fn parse_resume_mode() -> ResumeMode {
    parse_resume_mode_from_args(env::args().skip(1))
}

pub(crate) fn parse_resume_mode_from_args(
    args: impl IntoIterator<Item = impl AsRef<str>>,
) -> ResumeMode {
    let mut args = args
        .into_iter()
        .map(|arg| arg.as_ref().to_string())
        .peekable();
    let mut mode = ResumeMode::None;
    let mut scope = SessionListScope::CurrentWorkspace;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            flag if takes_value(flag) => {
                let _ = args.next();
            }
            "--repo" | "--worktrees" => scope = SessionListScope::Repository,
            "-r" | "--resume" => {
                let value = args.next_if(|next| !next.starts_with('-'));
                mode = resume_value(value);
            }
            flag => {
                if let Some(value) = flag.strip_prefix("--resume=") {
                    mode = resume_value(Some(value.to_owned()));
                }
            }
        }
    }
    if matches!(mode, ResumeMode::Picker(_)) {
        ResumeMode::Picker(scope)
    } else {
        mode
    }
}

fn resume_value(value: Option<String>) -> ResumeMode {
    match value {
        Some(value) if !value.is_empty() => ResumeMode::Id(value),
        _ => ResumeMode::Picker(SessionListScope::CurrentWorkspace),
    }
}

pub(super) fn takes_value(arg: &str) -> bool {
    matches!(
        arg,
        "--initial-message"
            | "--initial-user-message"
            | "--tui-mode"
            | "--color-scheme"
            | "--image-protocol"
            | "--sandbox-mode"
            | "--ssh"
            | "--ssh-remote-cmd"
            | "--internal-launch-context"
    )
}

#[cfg(test)]
mod resume_tests {
    use super::*;

    #[test]
    fn resume_scans_passthrough_and_skips_values() {
        assert_eq!(
            parse_resume_mode_from_args(["--", "--resume", "saved"]),
            ResumeMode::Id("saved".into())
        );
        for flag in [
            "--initial-message",
            "--initial-user-message",
            "--tui-mode",
            "--color-scheme",
            "--image-protocol",
            "--sandbox-mode",
            "--internal-launch-context",
        ] {
            assert_eq!(
                parse_resume_mode_from_args([flag, "--resume=ignored"]),
                ResumeMode::None
            );
            assert_eq!(
                parse_resume_mode_from_args(["--resume", flag, "--repo"]),
                ResumeMode::Picker(SessionListScope::CurrentWorkspace)
            );
        }
    }

    #[test]
    fn bare_resume_uses_the_requested_picker_scope() {
        assert_eq!(
            parse_resume_mode_from_args(["--resume"]),
            ResumeMode::Picker(SessionListScope::CurrentWorkspace)
        );
        for flag in ["--repo", "--worktrees"] {
            assert_eq!(
                parse_resume_mode_from_args(["--resume", flag]),
                ResumeMode::Picker(SessionListScope::Repository)
            );
            assert_eq!(
                parse_resume_mode_from_args(["--resume", "saved", flag]),
                ResumeMode::Id("saved".into())
            );
        }
    }
}

pub(crate) fn parse_initial_message() -> Option<String> {
    parse_initial_message_from_args(env::args().skip(1))
}

pub(crate) fn parse_sandbox_mode_arg() -> Result<Option<(&'static str, String)>, String> {
    parse_sandbox_mode_arg_from_args(env::args().skip(1))
}

pub(crate) fn parse_sandbox_mode_arg_from_args(
    args: impl IntoIterator<Item = impl AsRef<str>>,
) -> Result<Option<(&'static str, String)>, String> {
    Ok(parse_mode_value(
        args,
        "--sandbox-mode",
        "readonly|workspace-write|full-access",
    )?
    .map(|value| ("--sandbox-mode", value)))
}

fn parse_mode_value(
    args: impl IntoIterator<Item = impl AsRef<str>>,
    flag: &str,
    values: &str,
) -> Result<Option<String>, String> {
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
        let arg = arg.as_ref();
        if takes_value(arg) && arg != flag {
            let _ = args.next();
            continue;
        }
        let selected = if arg == flag {
            args.next()
                .map(|value| value.as_ref().trim().to_owned())
                .unwrap_or_default()
        } else if let Some(value) = arg
            .strip_prefix(flag)
            .and_then(|suffix| suffix.strip_prefix('='))
        {
            value.trim().to_owned()
        } else {
            continue;
        };
        if selected.is_empty() {
            return Err(format!("{flag} requires a value ({values})"));
        }
        if !values.split('|').any(|value| value == selected) {
            return Err(format!("Invalid {flag} (expected {values})"));
        }
        return Ok(Some(selected));
    }
    Ok(None)
}

pub(crate) fn parse_initial_message_from_args(
    args: impl IntoIterator<Item = impl AsRef<str>>,
) -> Option<String> {
    let mut args = args
        .into_iter()
        .map(|arg| arg.as_ref().to_string())
        .peekable();
    let mut message: Option<String> = None;
    while let Some(arg) = args.next() {
        if let Some(value) = arg.strip_prefix("--initial-message=") {
            message = Some(value.to_string());
            continue;
        }
        if let Some(value) = arg.strip_prefix("--initial-user-message=") {
            message = Some(value.to_string());
            continue;
        }
        if arg == "--initial-message" || arg == "--initial-user-message" {
            message = args.next();
        } else if takes_value(&arg) {
            let _ = args.next();
        }
    }
    message.filter(|value| !value.trim().is_empty())
}

fn parse_bool_like(value: &str) -> Option<bool> {
    match value.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Some(true),
        "0" | "false" | "no" | "off" => Some(false),
        _ => None,
    }
}

pub(crate) fn cli_flag_enabled_from_args(
    flag: &str,
    args: impl IntoIterator<Item = impl AsRef<str>>,
) -> bool {
    let mut args = args.into_iter();
    let prefix = format!("{flag}=");
    while let Some(arg) = args.next() {
        let value = arg.as_ref();
        if takes_value(value) {
            let _ = args.next();
            continue;
        }
        if value == flag || value.strip_prefix(&prefix).and_then(parse_bool_like) == Some(true) {
            return true;
        }
    }
    false
}

pub(crate) fn cli_flag_enabled(flag: &str) -> bool {
    cli_flag_enabled_from_args(flag, env::args().skip(1))
}

pub(crate) fn debug_print_enabled() -> bool {
    cli_flag_enabled("--debug") || debug_config().debug
}

pub(crate) fn debug_perf_enabled() -> bool {
    cli_flag_enabled("--debug-perf") || debug_config().perf
}

pub(crate) fn diagnostics_enabled() -> bool {
    cli_flag_enabled("--diagnostics") || debug_config().diagnostics
}

#[cfg(test)]
mod tests {
    use super::parse_terminal_mode_from_args;
    use crate::entry::terminal_mode::RequestedTerminalMode;

    #[test]
    fn terminal_mode_supports_split_equals_and_case_insensitive_values() {
        assert_eq!(
            parse_terminal_mode_from_args(["--tui-mode", "inline"]),
            Ok(RequestedTerminalMode::Inline)
        );
        assert_eq!(
            parse_terminal_mode_from_args(["--tui-mode=ALTERNATE"]),
            Ok(RequestedTerminalMode::Alternate)
        );
        assert_eq!(
            parse_terminal_mode_from_args(["--debug"]),
            Ok(RequestedTerminalMode::Auto)
        );
    }

    #[test]
    fn terminal_mode_rejects_missing_and_unknown_values() {
        assert!(parse_terminal_mode_from_args(["--tui-mode"]).is_err());
        assert!(parse_terminal_mode_from_args(["--tui-mode", "--debug"]).is_err());
        assert!(parse_terminal_mode_from_args(["--tui-mode=fullscreen"]).is_err());
    }
}
