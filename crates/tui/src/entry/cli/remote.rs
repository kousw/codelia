use super::takes_value;
use crate::entry::launch_context::{LaunchContext, RemoteLaunch};
use codelia_runtime_client::RemoteTarget;

pub(crate) fn parse_remote_launch(context: &LaunchContext) -> Result<Option<RemoteLaunch>, String> {
    parse_remote_launch_from_args(std::env::args().skip(1), context.remote.clone())
}

fn parse_remote_launch_from_args(
    args: impl IntoIterator<Item = impl AsRef<str>>,
    context: Option<RemoteLaunch>,
) -> Result<Option<RemoteLaunch>, String> {
    let mut args = args.into_iter();
    let mut target = None;
    let mut command = None;
    let mut incompatible = false;
    while let Some(arg) = args.next() {
        let arg = arg.as_ref();
        if arg == "--" {
            while let Some(trailing) = args.next() {
                let trailing = trailing.as_ref();
                let (flag, inline) = trailing
                    .split_once('=')
                    .map_or((trailing, None), |(flag, value)| (flag, Some(value)));
                if matches!(flag, "--ssh" | "--ssh-remote-cmd") {
                    return Err(format!("Place {flag} before --."));
                }
                if inline.is_none() && (takes_value(trailing) || matches!(flag, "-p" | "--prompt"))
                {
                    let _ = args.next();
                }
            }
            break;
        }
        let (flag, inline) = arg
            .split_once('=')
            .map_or((arg, None), |(flag, value)| (flag, Some(value)));
        match flag {
            "--ssh" | "--ssh-remote-cmd" => {
                let value = inline
                    .map(str::to_owned)
                    .or_else(|| args.next().map(|value| value.as_ref().to_owned()))
                    .filter(|value| {
                        !value.trim().is_empty() && value != "--" && !value.contains('\0')
                    })
                    .ok_or_else(|| format!("{flag} requires a non-empty value without NUL."))?;
                match flag {
                    "--ssh" if target.is_none() => target = Some(RemoteTarget::parse(&value)?),
                    "--ssh-remote-cmd" if command.is_none() => command = Some(value),
                    _ => return Err(format!("Specify {flag} only once.")),
                }
            }
            "-w" | "--worktree" | "-p" | "--prompt" => {
                incompatible = true;
                if inline.is_none() && matches!(flag, "-p" | "--prompt") {
                    let _ = args.next();
                }
            }
            _ if takes_value(arg) => {
                let _ = args.next();
            }
            _ => {}
        }
    }
    let remote = match (context, target, command) {
        (Some(remote), None, None) => Some(remote),
        (Some(remote), Some(target), command)
            if remote.target == target && remote.command == command =>
        {
            Some(remote)
        }
        (None, Some(target), command) => Some(RemoteLaunch { target, command }),
        (None, None, None) => None,
        (None, None, Some(_)) => return Err("--ssh-remote-cmd requires --ssh.".into()),
        (Some(_), _, _) => return Err("SSH options are already set by the launcher.".into()),
    };
    if let Some(remote) = &remote {
        if incompatible {
            return Err("--ssh cannot be combined with -w/--worktree or -p/--prompt.".into());
        }
        remote.target.validate()?;
    }
    Ok(remote)
}

#[cfg(test)]
mod tests {
    use super::super::{
        cli_flag_enabled_from_args, parse_basic_cli_mode_from_args,
        parse_initial_message_from_args, parse_terminal_mode_from_args, BasicCliMode,
    };
    use super::*;
    use crate::entry::launch_context::parse_launch_context_from_args;
    use crate::entry::terminal_mode::RequestedTerminalMode;

    #[test]
    fn direct_ssh_accepts_ipv6_and_preserves_other_flag_values() {
        let args = [
            "--initial-message",
            "--ssh",
            "--ssh-remote-cmd",
            "/bin/codelia remote",
            "--ssh",
            "user@[2001:db8::1]:/with spaces/'; $()",
            "--",
            "--ssh-example=ordinary-argument",
        ];
        let remote = parse_remote_launch_from_args(args, None).unwrap().unwrap();
        assert_eq!(remote.target.host, "user@2001:db8::1");
        assert_eq!(remote.target.cwd, "/with spaces/'; $()");
        assert_eq!(remote.command.as_deref(), Some("/bin/codelia remote"));
        assert_eq!(
            parse_initial_message_from_args(args).as_deref(),
            Some("--ssh")
        );
    }

    #[test]
    fn split_remote_command_values_are_not_tui_flags() {
        assert_eq!(
            parse_basic_cli_mode_from_args(["--ssh=host", "--ssh-remote-cmd", "--help"]),
            BasicCliMode::Run
        );
        assert_eq!(
            parse_terminal_mode_from_args(["--ssh=host", "--ssh-remote-cmd", "--tui-mode=inline"]),
            Ok(RequestedTerminalMode::Auto)
        );
        assert!(!cli_flag_enabled_from_args(
            "--diagnostics",
            ["--ssh=host", "--ssh-remote-cmd", "--diagnostics",]
        ));
    }

    #[test]
    fn remote_flags_after_separator_are_rejected() {
        for (arg, flag) in [
            ("--ssh", "--ssh"),
            ("--ssh=buildbox", "--ssh"),
            ("--ssh-remote-cmd", "--ssh-remote-cmd"),
            ("--ssh-remote-cmd=codelia", "--ssh-remote-cmd"),
        ] {
            assert_eq!(
                parse_remote_launch_from_args(
                    ["--", arg, "buildbox", "--initial-message=hello"],
                    None
                ),
                Err(format!("Place {flag} before --."))
            );
        }
        assert_eq!(
            parse_remote_launch_from_args(["--", "--initial-message", "--ssh"], None),
            Ok(None)
        );
    }

    #[test]
    fn emitted_remote_flags_agree_with_the_context_before_a_wrapper_separator() {
        let args = [
            r#"--internal-launch-context={"remote":{"host":"user@2001:db8::1","cwd":"/work","command":"custom command"}}"#,
            "--ssh=user@[2001:db8::1]:/work",
            "--ssh-remote-cmd=custom command",
            "--",
            "--initial-message=hello",
        ];
        let context = parse_launch_context_from_args(args).unwrap();
        assert!(context.remote.is_some());
        assert_eq!(
            parse_remote_launch_from_args(args, context.remote.clone()).unwrap(),
            context.remote
        );
    }

    #[test]
    fn direct_ssh_and_launcher_context_reject_unsafe_or_incompatible_flags() {
        for args in [
            vec!["--ssh", "-oProxyCommand=anything"],
            vec!["--ssh=host", "-w"],
            vec!["-p", "prompt", "--ssh", "host"],
            vec!["--ssh=host", "--prompt=prompt"],
            vec!["--ssh-remote-cmd=/usr/bin/codelia"],
        ] {
            assert!(parse_remote_launch_from_args(args, None).is_err());
        }

        let context = parse_launch_context_from_args([
            r#"--internal-launch-context={"remote":{"host":"user@2001:db8::1","cwd":"/path with spaces"}}"#,
        ]).unwrap();
        let remote =
            parse_remote_launch_from_args(std::iter::empty::<&str>(), context.remote.clone())
                .unwrap()
                .unwrap();
        assert_eq!(
            remote.target.label(),
            "ssh:user@[2001:db8::1]:/path with spaces"
        );
        assert!(parse_remote_launch_from_args(["--ssh=other"], context.remote.clone()).is_err());
        assert!(parse_remote_launch_from_args(["-w"], context.remote).is_err());

        let invalid = parse_launch_context_from_args([
            r#"--internal-launch-context={"remote":{"host":"-host","cwd":"/path"}}"#,
        ])
        .unwrap();
        assert!(parse_remote_launch_from_args(std::iter::empty::<&str>(), invalid.remote).is_err());
    }
}
