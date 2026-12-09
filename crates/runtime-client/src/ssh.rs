use serde::{Deserialize, Serialize};
use std::io;
use std::net::Ipv6Addr;
use std::path::PathBuf;
use std::process::Command;

pub const DEFAULT_REMOTE_COMMAND: &str = "codelia runtime stdio --startup-from-stdin";
const MAX_STARTUP_ENVELOPE_BYTES: usize = 64 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct RemoteTarget {
    pub host: String,
    pub cwd: String,
}

impl RemoteTarget {
    pub fn parse(value: &str) -> Result<Self, &'static str> {
        let (host, cwd) = if let Some((prefix, rest)) =
            value.split_once('[').filter(|(prefix, _)| {
                prefix.is_empty() || (prefix.ends_with('@') && !prefix.contains(':'))
            }) {
            let (address, suffix) = rest
                .split_once(']')
                .ok_or("Invalid bracketed --ssh host.")?;
            if address.parse::<Ipv6Addr>().is_err() {
                return Err("Invalid bracketed --ssh IPv6 address.");
            }
            let cwd = if suffix.is_empty() {
                "."
            } else {
                suffix
                    .strip_prefix(':')
                    .ok_or("Expected :<path> after the --ssh host.")?
            };
            (format!("{prefix}{address}"), cwd)
        } else {
            if value.split('/').next().unwrap_or("").matches(':').count() >= 2 {
                return Err("Wrap IPv6 addresses in brackets, for example --ssh [2001:db8::1].");
            }
            let (host, cwd) = value.split_once(':').unwrap_or((value, "."));
            (host.to_owned(), cwd)
        };
        let target = Self {
            host,
            cwd: cwd.to_owned(),
        };
        target.validate()?;
        Ok(target)
    }

    pub fn validate(&self) -> Result<(), &'static str> {
        let (user, host) = self
            .host
            .split_once('@')
            .map_or((None, self.host.as_str()), |(user, host)| {
                (Some(user), host)
            });
        if user.is_some_and(|user| !valid_host_component(user))
            || (!valid_host_component(host) && host.parse::<Ipv6Addr>().is_err())
        {
            return Err("Invalid --ssh host. Use host, user@host, or [IPv6].");
        }
        if self.cwd.trim().is_empty() || self.cwd.chars().any(char::is_control) {
            return Err("Invalid --ssh working directory.");
        }
        Ok(())
    }

    pub fn label(&self) -> String {
        self.label_with_cwd(&self.cwd)
    }

    pub fn label_with_cwd(&self, cwd: &str) -> String {
        // Bracket the IPv6 address when displaying the workspace suffix.
        let (user, host) = self
            .host
            .rsplit_once('@')
            .map_or(("", self.host.as_str()), |(user, host)| {
                (&self.host[..user.len() + 1], host)
            });
        let label = if host.contains(':') {
            format!("ssh:{user}[{host}]:{cwd}")
        } else {
            format!("ssh:{}:{cwd}", self.host)
        };
        sanitize_remote_display(&label)
    }
}

fn valid_host_component(value: &str) -> bool {
    !value.is_empty()
        && !value.starts_with('-')
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

pub fn valid_remote_absolute_path(path: &str) -> bool {
    path.starts_with('/')
        && !path.chars().any(char::is_control)
        && !path.split('/').any(|part| matches!(part, "." | ".."))
}

/// Remove terminal controls, line separators and invisible formatting characters.
pub fn sanitize_remote_display(value: &str) -> String {
    value
        .chars()
        .filter(|c| {
            !c.is_control()
                && !matches!(c, '\u{061c}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{206f}' | '\u{feff}')
        })
        .collect()
}

#[derive(Clone, Debug)]
pub struct SshExecConfig {
    pub binary: PathBuf,
    pub remote_command: String,
    pub sandbox_mode: Option<String>,
}

impl Default for SshExecConfig {
    fn default() -> Self {
        Self {
            binary: "ssh".into(),
            remote_command: DEFAULT_REMOTE_COMMAND.into(),
            sandbox_mode: None,
        }
    }
}

#[derive(Serialize)]
struct StartupEnvelope<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    cwd: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    sandbox_mode: Option<&'a str>,
}

impl SshExecConfig {
    pub fn prepare(&self, target: &RemoteTarget) -> io::Result<(Command, String)> {
        target
            .validate()
            .map_err(|message| io::Error::new(io::ErrorKind::InvalidInput, message))?;
        if self.remote_command.trim().is_empty() || self.remote_command.contains('\0') {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Invalid --ssh-remote-cmd.",
            ));
        }
        let mut command = Command::new(&self.binary);
        command.args([
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            "ServerAliveInterval=15",
            "-o",
            "ServerAliveCountMax=3",
            "-o",
            "ConnectTimeout=10",
            "--",
            &target.host,
            &self.remote_command,
        ]);
        command.env_remove("CODELIA_NATIVE_TUI_PARENT_PID");
        let mut line = serde_json::to_string(&StartupEnvelope {
            kind: "runtime.startup",
            cwd: &target.cwd,
            sandbox_mode: self.sandbox_mode.as_deref(),
        })?;
        if line.len() > MAX_STARTUP_ENVELOPE_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Runtime startup envelope exceeds 64 KiB.",
            ));
        }
        line.push('\n');
        Ok((command, line))
    }

    pub fn spawn(
        &self,
        target: &RemoteTarget,
        notify: Option<crate::WakeCallback>,
    ) -> io::Result<crate::StdioCommandStream> {
        let (command, line) = self.prepare(target)?;
        crate::StdioCommandStream::spawn_with_startup(command, notify, &line)
    }
}

impl crate::RuntimeHost<crate::RuntimeTarget> {
    pub fn spawn_ssh_candidate(
        &mut self,
        config: &SshExecConfig,
        target: RemoteTarget,
    ) -> io::Result<crate::RuntimeConnection<crate::RuntimeTarget>> {
        let (command, line) = config.prepare(&target)?;
        self.spawn_candidate(command, crate::RuntimeTarget::Ssh(target), Some(&line))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_preserves_the_path_and_canonicalizes_the_destination_syntax() {
        for (input, host, cwd) in [
            ("host", "host", "."),
            ("me@host:/a path/[b]", "me@host", "/a path/[b]"),
            ("User_1@host-2.local", "User_1@host-2.local", "."),
            ("[2001:db8::1]:/a:'; $()", "2001:db8::1", "/a:'; $()"),
            ("user@[2001:db8::1]:/a", "user@2001:db8::1", "/a"),
        ] {
            let target = RemoteTarget::parse(input).unwrap();
            assert_eq!((target.host.as_str(), target.cwd.as_str()), (host, cwd));
        }
        for invalid in [
            "",
            "-oProxyCommand=anything",
            "user@-host",
            "-user@host",
            "höst",
            "雪@host",
            "雪@[2001:db8::1]",
            "bad host",
            "a\0b",
            "a\nb",
            "a\u{85}b",
            "host:",
            "host:/bad\npath",
            "[not-ipv6]:/path",
        ] {
            assert!(RemoteTarget::parse(invalid).is_err(), "{invalid:?}");
        }
        for unbracketed in ["2001:db8::1", "me@2001:db8::1:/tmp", "::1"] {
            let error = RemoteTarget::parse(unbracketed).unwrap_err();
            assert!(error.contains("brackets"));
        }
        for invalid in [
            "",
            ".",
            "relative/path",
            "/path\0",
            "/path/./worktree",
            "/path/../worktree",
            "/path\n",
            "/path\u{1b}",
        ] {
            assert!(!valid_remote_absolute_path(invalid), "{invalid:?}");
        }
    }

    #[test]
    fn remote_display_removes_control_and_bidi_formatting() {
        let target = RemoteTarget::parse("host:/ab\u{202e}cd\u{2067}\u{200e}\u{061c}").unwrap();
        assert_eq!(target.label(), "ssh:host:/abcd");
        assert_eq!(
            sanitize_remote_display(
                "a\u{1b}\u{0085}b\u{200f}\u{2028}\u{2029}\u{200b}\u{200c}\u{200d}\u{feff}"
            ),
            "ab"
        );
    }

    #[cfg(unix)]
    #[test]
    fn fake_ssh_receives_the_fixed_command_and_path_as_a_flushed_startup_record() {
        use crate::WorkspaceStream;
        use serde_json::{json, Value};
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::time::{Duration, SystemTime};

        let stamp = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("codelia-test-ssh-{}-{stamp}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        struct Fixture(PathBuf);
        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let fixture = Fixture(dir);
        let binary = fixture.0.join("ssh");
        // Write via a short-lived child shell so the test process never holds a
        // writable FD for `binary` across another thread's `fork()` (Linux ETXTBSY).
        let status = Command::new("/bin/sh")
            .arg("-c")
            .arg("printf -- '%s' \"$2\" > \"$1\"")
            .arg("sh")
            .arg(&binary)
            .arg(
                r#"#!/bin/sh
[ -z "${CODELIA_NATIVE_TUI_PARENT_PID+x}" ] || exit 99
IFS= read -r startup || exit 98
printf '%s\n' "$startup" "$@"
IFS= read -r rpc || exit 97
printf '%s\n' "$rpc"
"#,
            )
            .status()
            .expect("spawn /bin/sh to write fake ssh fixture");
        assert!(
            status.success(),
            "failed to write fake ssh fixture: {status}"
        );
        fs::set_permissions(&binary, fs::Permissions::from_mode(0o700)).unwrap();
        let target =
            RemoteTarget::parse("user@[2001:db8::1]:/path with '\"; $(literal) `literal`").unwrap();
        let config = SshExecConfig {
            binary,
            sandbox_mode: Some("readonly".into()),
            ..SshExecConfig::default()
        };
        let (command, _) = config.prepare(&target).unwrap();
        assert!(command
            .get_envs()
            .any(|(key, value)| key == "CODELIA_NATIVE_TUI_PARENT_PID" && value.is_none()));
        let mut stream = config.spawn(&target, None).unwrap();
        let (rx, tx) = stream.parts();
        let read = || rx.recv_timeout(Duration::from_secs(3)).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&read()).unwrap(),
            json!({"type": "runtime.startup", "cwd": target.cwd, "sandbox_mode": "readonly"})
        );
        for arg in [
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            "ServerAliveInterval=15",
            "-o",
            "ServerAliveCountMax=3",
            "-o",
            "ConnectTimeout=10",
            "--",
            "user@2001:db8::1",
            DEFAULT_REMOTE_COMMAND,
        ] {
            assert_eq!(read(), arg);
        }
        tx.send_line("{\"later\":true}\n").unwrap();
        assert_eq!(read(), "{\"later\":true}");
        assert!(stream.close().wait().unwrap().success());
    }
}
