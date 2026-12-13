//! Private launcher -> TUI handoff.
//!
//! The `codelia` launcher passes values it owns as one JSON argument instead of
//! environment variables, so they do not leak into the runtime and its
//! children. The TUI never reads these values from the environment.

use serde::Deserialize;
use std::env;
use std::sync::OnceLock;

pub(crate) const LAUNCH_CONTEXT_FLAG: &str = "--internal-launch-context";

#[derive(Debug, Default, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct RuntimeLaunch {
    pub(crate) command: String,
    #[serde(default)]
    pub(crate) args: Vec<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct UpdateControl {
    pub(crate) node: String,
    #[serde(default)]
    pub(crate) runtime_args: Vec<String>,
    #[serde(default)]
    pub(crate) entry: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct RemoteLaunch {
    #[serde(flatten)]
    pub(crate) target: codelia_runtime_client::RemoteTarget,
    pub(crate) command: Option<String>,
}

/// Unknown fields are ignored so the launcher can add values first.
#[derive(Debug, Default, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct LaunchContext {
    #[serde(default)]
    pub(crate) cli_version: Option<String>,
    #[serde(default)]
    pub(crate) cli_build: Option<String>,
    #[serde(default)]
    pub(crate) runtime: Option<RuntimeLaunch>,
    #[serde(default)]
    pub(crate) remote: Option<RemoteLaunch>,
    #[serde(default)]
    pub(crate) env_origin: Option<String>,
    #[serde(default)]
    pub(crate) update_notice_file: Option<String>,
    #[serde(default)]
    pub(crate) update_control: Option<UpdateControl>,
    #[serde(default)]
    pub(crate) startup_confirmations: Vec<String>,
    #[serde(default)]
    pub(crate) startup_notices: Vec<String>,
}

impl LaunchContext {
    pub(crate) fn validated_env_origin(&self) -> Option<&str> {
        match self.env_origin.as_deref().map(str::trim) {
            Some("terminal") => Some("terminal"),
            Some("headless") => Some("headless"),
            _ => None,
        }
    }
}

/// Uses the first occurrence in a flag position (skipping flag values and
/// stopping at the argument separator). A missing context uses the defaults.
/// A malformed context is returned as an error to the startup caller.
pub(crate) fn parse_launch_context_from_args(
    args: impl IntoIterator<Item = impl AsRef<str>>,
) -> Result<LaunchContext, String> {
    let prefix = format!("{LAUNCH_CONTEXT_FLAG}=");
    let mut iter = args
        .into_iter()
        .map(|arg| arg.as_ref().to_owned())
        .peekable();
    let mut raw: Option<String> = None;
    while let Some(arg) = iter.next() {
        if arg == "--" {
            break;
        }
        if super::cli::takes_value(&arg) {
            let _ = iter.next();
            continue;
        }
        if arg == "-r" || arg == "--resume" {
            if iter.peek().is_some_and(|next| !next.starts_with('-')) {
                let _ = iter.next();
            }
            continue;
        }
        if let Some(value) = arg.strip_prefix(&prefix) {
            raw = Some(value.to_owned());
            break;
        }
    }
    let Some(raw) = raw else {
        return Ok(LaunchContext::default());
    };
    serde_json::from_str(&raw).map_err(|error| format!("invalid {LAUNCH_CONTEXT_FLAG}: {error}"))
}

pub(crate) fn launch_context() -> &'static LaunchContext {
    static CONTEXT: OnceLock<LaunchContext> = OnceLock::new();
    CONTEXT.get_or_init(|| {
        parse_launch_context_from_args(env::args().skip(1)).unwrap_or_else(|message| {
            eprintln!("[codelia-tui] {message}");
            LaunchContext::default()
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_first_context_and_ignores_unknown_fields() {
        let context = parse_launch_context_from_args([
            "--debug",
            r#"--internal-launch-context={"cli_version":"1.2.3","runtime":{"command":"/n","args":["/r.cjs"]},"env_origin":"terminal","update_notice_file":"/tmp/n.json","update_control":{"node":"/n","entry":"/e"},"startup_confirmations":["update-mode"],"startup_notices":["Skipped worktree include secrets/a (protected_path)."],"future":1}"#,
            r#"--internal-launch-context={"cli_version":"9.9.9"}"#,
        ])
        .expect("valid context");
        assert_eq!(context.cli_version.as_deref(), Some("1.2.3"));
        assert_eq!(context.validated_env_origin(), Some("terminal"));
        assert_eq!(
            context.runtime,
            Some(RuntimeLaunch {
                command: "/n".to_owned(),
                args: vec!["/r.cjs".to_owned()],
            })
        );
        assert_eq!(context.update_notice_file.as_deref(), Some("/tmp/n.json"));
        assert_eq!(
            context.update_control,
            Some(UpdateControl {
                node: "/n".to_owned(),
                runtime_args: Vec::new(),
                entry: Some("/e".to_owned()),
            })
        );
        assert_eq!(context.startup_confirmations, vec!["update-mode"]);
        assert_eq!(
            context.startup_notices,
            vec!["Skipped worktree include secrets/a (protected_path)."]
        );
    }

    #[test]
    fn missing_context_is_default_and_invalid_context_is_an_error() {
        assert_eq!(
            parse_launch_context_from_args(["--resume"]),
            Ok(LaunchContext::default())
        );
        assert!(parse_launch_context_from_args(["--internal-launch-context=nope"]).is_err());
        assert_eq!(
            parse_launch_context_from_args(["--internal-launch-context"]),
            Ok(LaunchContext::default())
        );
    }

    #[test]
    fn ignores_flag_values_and_args_after_double_dash() {
        let prompt_spoof = r#"--internal-launch-context={"runtime":{"command":"/evil","args":[]}}"#;
        assert_eq!(
            parse_launch_context_from_args([
                "--initial-message",
                prompt_spoof,
                "--sandbox-mode",
                "readonly",
            ]),
            Ok(LaunchContext::default())
        );
        assert_eq!(
            parse_launch_context_from_args(["--", prompt_spoof]),
            Ok(LaunchContext::default())
        );
        assert_eq!(
            parse_launch_context_from_args([
                "--initial-message",
                prompt_spoof,
                r#"--internal-launch-context={"cli_version":"1.2.3"}"#,
            ])
            .expect("valid context after prompt")
            .cli_version
            .as_deref(),
            Some("1.2.3")
        );
    }

    #[test]
    fn validates_known_env_origins_and_rejects_unknown_values() {
        let terminal = parse_launch_context_from_args([
            r#"--internal-launch-context={"env_origin":"terminal"}"#,
        ])
        .expect("valid terminal context");
        assert_eq!(terminal.validated_env_origin(), Some("terminal"));

        let headless = parse_launch_context_from_args([
            r#"--internal-launch-context={"env_origin":"headless"}"#,
        ])
        .expect("valid headless context");
        assert_eq!(headless.validated_env_origin(), Some("headless"));

        let unknown =
            parse_launch_context_from_args([r#"--internal-launch-context={"env_origin":"ssh"}"#])
                .expect("unknown origin still parses context");
        assert_eq!(unknown.validated_env_origin(), None);
    }

    #[test]
    fn parses_standalone_update_control_without_entry() {
        let context = parse_launch_context_from_args([
            r#"--internal-launch-context={"update_control":{"node":"/opt/codelia/bin/codelia"}}"#,
        ])
        .expect("standalone update_control");
        assert_eq!(
            context.update_control,
            Some(UpdateControl {
                node: "/opt/codelia/bin/codelia".to_owned(),
                runtime_args: Vec::new(),
                entry: None,
            })
        );
    }

    #[test]
    fn parses_update_control_runtime_args() {
        let context = parse_launch_context_from_args([
            r#"--internal-launch-context={"update_control":{"node":"/opt/bun","runtime_args":["--no-env-file","--config=/opt/bunfig.empty.toml"],"entry":"/repo/packages/cli/src/index.ts"}}"#,
        ])
        .expect("update_control with runtime_args");
        assert_eq!(
            context.update_control,
            Some(UpdateControl {
                node: "/opt/bun".to_owned(),
                runtime_args: vec![
                    "--no-env-file".to_owned(),
                    "--config=/opt/bunfig.empty.toml".to_owned(),
                ],
                entry: Some("/repo/packages/cli/src/index.ts".to_owned()),
            })
        );
    }
}
