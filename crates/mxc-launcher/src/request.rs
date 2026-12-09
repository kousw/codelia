use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::{self, BufRead, BufReader, Read};
use std::path::{Component, Path};

pub const VERSION: u8 = 4;
const MAX_REQUEST_BYTES: u64 = 256 * 1024;
pub const MAX_ENV_BYTES: usize = 64 * 1024;

const DISALLOWED_ENV_KEYS: &[&str] = &[
    // Managed through dedicated launch fields or sandbox scratch invariants.
    "PATH",
    "HOME",
    "TMPDIR",
    "XDG_CACHE_HOME",
    "GIT_OPTIONAL_LOCKS",
    // Shell startup, command-resolution, interpreter-option, and loader injection hooks.
    "BASH_ENV",
    "ENV",
    "SHELLOPTS",
    "BASHOPTS",
    "PS4",
    "PROMPT_COMMAND",
    "CDPATH",
    "GLOBIGNORE",
    "FPATH",
    "ZDOTDIR",
    "IFS",
    "NODE_OPTIONS",
    "PYTHONSTARTUP",
    "PERL5OPT",
    "RUBYOPT",
];

#[cfg(any(target_os = "linux", test))]
const PROXY_ENV_KEYS: &[&str] = &[
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "FTP_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "ftp_proxy",
    "no_proxy",
];

fn valid_env_key(key: &str) -> bool {
    let mut bytes = key.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return false;
    }
    if !bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_') {
        return false;
    }
    if DISALLOWED_ENV_KEYS.contains(&key)
        || key.starts_with("BASH_FUNC_")
        || key.starts_with("LD_")
        || key.starts_with("DYLD_")
    {
        return false;
    }
    true
}

fn valid_env_map(env: &BTreeMap<String, String>) -> bool {
    let mut total_bytes: usize = 0;
    for (key, value) in env {
        if !valid_env_key(key) || value.contains('\0') {
            return false;
        }
        total_bytes = total_bytes
            .saturating_add(key.len())
            .saturating_add(value.len())
            .saturating_add(2);
        if total_bytes > MAX_ENV_BYTES {
            return false;
        }
    }
    true
}

pub fn default_utf8_lang() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "en_US.UTF-8"
    }
    #[cfg(not(target_os = "macos"))]
    {
        "C.UTF-8"
    }
}

fn posix_single_quote(value: &str) -> String {
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('\'');
    quoted.push_str(&value.replace('\'', "'\\''"));
    quoted.push('\'');
    quoted
}

#[derive(Deserialize, Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct FilesystemSpec {
    #[serde(default)]
    pub readwrite_paths: Vec<String>,
    #[serde(default)]
    pub readonly_paths: Vec<String>,
    #[serde(default)]
    pub denied_paths: Vec<String>,
}

impl FilesystemSpec {
    fn is_valid(&self) -> bool {
        self.readwrite_paths
            .iter()
            .chain(&self.readonly_paths)
            .chain(&self.denied_paths)
            .all(|value| valid_policy_path(value))
    }
}

fn valid_policy_path(value: &str) -> bool {
    if value.is_empty() || value.chars().any(char::is_control) {
        return false;
    }
    if value
        .split(['/', '\\'])
        .any(|segment| segment == "." || segment == "..")
    {
        return false;
    }
    let path = Path::new(value);
    if !path.is_absolute() {
        return false;
    }
    let mut has_normal = false;
    for component in path.components() {
        match component {
            Component::CurDir | Component::ParentDir => return false,
            Component::Normal(_) => has_normal = true,
            Component::RootDir | Component::Prefix(_) => {}
        }
    }
    // Never accept bare filesystem roots (e.g. "/" or "C:\").
    has_normal
}

fn valid_bwrap_path(value: &str) -> bool {
    valid_policy_path(value)
        && Path::new(value).file_name().and_then(|name| name.to_str()) == Some("bwrap")
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct LaunchRequest {
    pub version: u8,
    pub executable: String,
    pub args: Vec<String>,
    pub cwd: String,
    /// macOS Seatbelt SBPL profile. Mutually exclusive with `filesystem`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    /// Linux Bubblewrap filesystem policy. Mutually exclusive with `profile`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filesystem: Option<FilesystemSpec>,
    /// Optional validated Linux `bwrap` binary path (only valid with `filesystem`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bwrap_path: Option<String>,
    /// Optional loopback HTTP/CONNECT proxy port on Linux Bubblewrap (1..=65535;
    /// only valid with `filesystem`). Direct egress and host loopback remain denied.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network_proxy_port: Option<u16>,
    pub path: String,
    pub scratch: String,
    /// The login user's home; private scratch when absent.
    #[serde(default)]
    pub home: Option<String>,
    /// Filtered user environment entries (excluding dedicated fields and injection hooks).
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

impl LaunchRequest {
    pub fn read(source: impl Read) -> io::Result<Self> {
        let mut bytes = Vec::new();
        BufReader::new(source.take(MAX_REQUEST_BYTES + 1)).read_until(b'\n', &mut bytes)?;
        if bytes.len() as u64 > MAX_REQUEST_BYTES || bytes.last() != Some(&b'\n') {
            return Err(io::Error::other("invalid launch frame"));
        }
        let request: Self = serde_json::from_slice(&bytes)?;
        let valid_containment = match (
            &request.profile,
            &request.filesystem,
            &request.bwrap_path,
            request.network_proxy_port,
        ) {
            (Some(profile), None, None, None) => !profile.is_empty() && !profile.contains('\0'),
            (None, Some(filesystem), bwrap_path, proxy_port) => {
                filesystem.is_valid()
                    && bwrap_path
                        .as_deref()
                        .is_none_or(|value| valid_bwrap_path(value))
                    && proxy_port.is_none_or(|port| port > 0)
            }
            _ => false,
        };
        if request.version != VERSION
            || !valid_containment
            || [&request.executable, &request.cwd, &request.scratch]
                .iter()
                .any(|value| !Path::new(value).is_absolute())
            || request.home.as_deref().is_some_and(|value| {
                !Path::new(value).is_absolute() || value.chars().any(char::is_control)
            })
            || !valid_env_map(&request.env)
            || [
                &request.executable,
                &request.cwd,
                &request.scratch,
                &request.path,
            ]
            .into_iter()
            .chain(&request.args)
            .any(|value| value.contains('\0'))
        {
            return Err(io::Error::other("invalid launch request"));
        }
        Ok(request)
    }

    pub fn resolved_lang(&self) -> String {
        self.env
            .get("LANG")
            .filter(|value| !value.is_empty())
            .cloned()
            .unwrap_or_else(|| default_utf8_lang().to_string())
    }

    // The SDK takes a POSIX command line. Quote each argument independently.
    pub fn command(&self) -> String {
        let mut command = String::from("exec");
        for argument in std::iter::once(&self.executable).chain(&self.args) {
            command.push(' ');
            command.push_str(&posix_single_quote(argument));
        }
        command
    }

    /// Build a POSIX shell script exporting the workload `PATH` and filtered user
    /// environment variables so Linux Bubblewrap does not expose arbitrary values
    /// via `bwrap --setenv` or `sh -c` process arguments.
    #[cfg(any(target_os = "linux", test))]
    pub fn build_posix_env_script(&self) -> String {
        let mut script = String::from("export PATH=");
        script.push_str(&posix_single_quote(&self.path));
        script.push('\n');
        for (key, value) in &self.env {
            if key == "LANG" {
                continue;
            }
            // When MXC proxy mode is active, keep mxc-sdk's container-routable
            // proxy environment (10.0.2.2:<port>) authoritative.
            if self.network_proxy_port.is_some() && PROXY_ENV_KEYS.contains(&key.as_str()) {
                continue;
            }
            script.push_str("export ");
            script.push_str(key);
            script.push('=');
            script.push_str(&posix_single_quote(value));
            script.push('\n');
        }
        script
    }

    /// Bubblewrap invokes bare `sh -c` via `execvp`, so the container env uses a
    /// fixed system `PATH` while the workload `PATH` and filtered user env are
    /// sourced from a private `0600` file inside scratch and unlinked via an
    /// absolute system `rm` path before `exec` (never relying on workload `PATH`).
    #[cfg(any(target_os = "linux", test))]
    pub fn command_with_env_file(&self, env_file: &str) -> String {
        let quoted = posix_single_quote(env_file);
        format!(
            "set -e; . {quoted}; (/bin/rm -f {quoted} 2>/dev/null || /usr/bin/rm -f {quoted} 2>/dev/null || true); {}",
            self.command()
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture_paths() -> (
        &'static str,
        &'static str,
        &'static str,
        &'static str,
        &'static str,
    ) {
        #[cfg(windows)]
        {
            (
                r"C:\bin\echo.exe",
                r"C:\tmp",
                r"C:\tmp\scratch",
                r"C:\work",
                r"C:\usr\bin\bwrap",
            )
        }
        #[cfg(not(windows))]
        {
            (
                "/bin/echo",
                "/tmp",
                "/tmp/scratch",
                "/work",
                "/usr/bin/bwrap",
            )
        }
    }

    #[test]
    fn framed_request_preserves_distinct_arguments() {
        let (executable, cwd, scratch, _, _) = fixture_paths();
        let mut request = serde_json::json!({
            "version": VERSION,
            "executable": executable,
            "args": ["", "a b", "x'$(id)"],
            "cwd": cwd,
            "profile": "fixture",
            "path": "/custom/bin:/usr/bin",
            "scratch": scratch,
        });
        let frame = format!("{request}\n");
        let parsed = LaunchRequest::read(frame.as_bytes()).unwrap();
        assert_eq!(
            parsed.command(),
            format!("exec '{executable}' '' 'a b' 'x'\\''$(id)'")
        );
        assert_eq!(
            parsed.build_posix_env_script(),
            "export PATH='/custom/bin:/usr/bin'\n"
        );
        assert_eq!(
            parsed.command_with_env_file("/tmp/scratch/.codelia-env"),
            format!(
                "set -e; . '/tmp/scratch/.codelia-env'; (/bin/rm -f '/tmp/scratch/.codelia-env' 2>/dev/null || /usr/bin/rm -f '/tmp/scratch/.codelia-env' 2>/dev/null || true); exec '{executable}' '' 'a b' 'x'\\''$(id)'"
            )
        );
        assert_eq!(parsed.resolved_lang(), default_utf8_lang());
        assert!(LaunchRequest::read(frame.trim_end().as_bytes()).is_err());
        request["version"] = (VERSION + 1).into();
        let unsupported_frame = format!("{request}\n");
        assert!(LaunchRequest::read(unsupported_frame.as_bytes()).is_err());
    }

    #[test]
    fn env_validation_accepts_safe_entries_and_rejects_disallowed_keys() {
        let (executable, cwd, scratch, _, _) = fixture_paths();
        let valid = serde_json::json!({
            "version": VERSION,
            "executable": executable,
            "args": [],
            "cwd": cwd,
            "profile": "fixture",
            "path": "/custom/bin:/usr/bin",
            "scratch": scratch,
            "env": {
                "LANG": "ja_JP.UTF-8",
                "CUSTOM_SDK_ROOT": "/opt/custom's/sdk",
                "MULTI_LINE": "a\nb",
            },
        });
        let parsed = LaunchRequest::read(format!("{valid}\n").as_bytes()).unwrap();
        assert_eq!(parsed.resolved_lang(), "ja_JP.UTF-8");
        assert_eq!(
            parsed.build_posix_env_script(),
            "export PATH='/custom/bin:/usr/bin'\nexport CUSTOM_SDK_ROOT='/opt/custom'\\''s/sdk'\nexport MULTI_LINE='a\nb'\n"
        );

        for bad_key in [
            "PATH",
            "HOME",
            "TMPDIR",
            "XDG_CACHE_HOME",
            "GIT_OPTIONAL_LOCKS",
            "BASH_ENV",
            "ENV",
            "IFS",
            "ZDOTDIR",
            "FPATH",
            "BASH_FUNC_foo%%",
            "LD_PRELOAD",
            "DYLD_INSERT_LIBRARIES",
            "NODE_OPTIONS",
            "PYTHONSTARTUP",
            "1INVALID",
            "BAD-KEY",
            "",
        ] {
            let mut mutated = valid.clone();
            mutated["env"] = serde_json::json!({ bad_key: "value" });
            assert!(
                LaunchRequest::read(format!("{mutated}\n").as_bytes()).is_err(),
                "expected disallowed env key to be rejected: {bad_key:?}"
            );
        }

        // Legacy fields must be rejected by deny_unknown_fields.
        let mut legacy = valid.clone();
        legacy["cargo_home"] = scratch.into();
        assert!(LaunchRequest::read(format!("{legacy}\n").as_bytes()).is_err());

        // Oversized env map must be rejected.
        let mut oversized = valid.clone();
        oversized["env"] = serde_json::json!({
            "BIG": "x".repeat(MAX_ENV_BYTES + 1),
        });
        assert!(LaunchRequest::read(format!("{oversized}\n").as_bytes()).is_err());
    }

    #[test]
    fn filesystem_request_validates_paths_bwrap_path_and_mutual_exclusivity() {
        let (executable, cwd, scratch, work, bwrap) = fixture_paths();
        let valid = serde_json::json!({
            "version": VERSION,
            "executable": executable,
            "args": [],
            "cwd": cwd,
            "filesystem": {
                "readwrite_paths": [work, scratch],
                "readonly_paths": [cwd],
                "denied_paths": [],
            },
            "bwrap_path": bwrap,
            "path": "",
            "scratch": scratch,
        });
        let parsed = LaunchRequest::read(format!("{valid}\n").as_bytes()).unwrap();
        assert!(parsed.profile.is_none());
        assert_eq!(parsed.bwrap_path.as_deref(), Some(bwrap));
        assert_eq!(
            parsed.filesystem.unwrap().readwrite_paths,
            vec![work, scratch]
        );

        // Both profile and filesystem specified -> rejected.
        let mut both = valid.clone();
        both["profile"] = "fixture".into();
        assert!(LaunchRequest::read(format!("{both}\n").as_bytes()).is_err());

        // Profile with bwrap_path -> rejected.
        let mut profile_with_bwrap = valid.clone();
        profile_with_bwrap
            .as_object_mut()
            .unwrap()
            .remove("filesystem");
        profile_with_bwrap["profile"] = "fixture".into();
        assert!(LaunchRequest::read(format!("{profile_with_bwrap}\n").as_bytes()).is_err());

        // Neither profile nor filesystem -> rejected.
        let mut neither = valid.clone();
        neither.as_object_mut().unwrap().remove("filesystem");
        neither.as_object_mut().unwrap().remove("bwrap_path");
        assert!(LaunchRequest::read(format!("{neither}\n").as_bytes()).is_err());

        // Invalid bwrap_path basename -> rejected.
        let mut bad_bwrap = valid.clone();
        bad_bwrap["bwrap_path"] = executable.into();
        assert!(LaunchRequest::read(format!("{bad_bwrap}\n").as_bytes()).is_err());

        // Root, relative, traversal, and control-char policy paths -> rejected.
        #[cfg(windows)]
        let invalid_paths = [r"C:\", "relative", r"C:\work\..\secret", "C:\\work\nline"];
        #[cfg(not(windows))]
        let invalid_paths = [
            "/",
            "relative",
            "/work/../secret",
            "/work/./sub",
            "/work\nline",
        ];
        for bad in invalid_paths {
            let mut mutated = valid.clone();
            mutated["filesystem"]["readonly_paths"] = serde_json::json!([bad]);
            assert!(
                LaunchRequest::read(format!("{mutated}\n").as_bytes()).is_err(),
                "expected invalid path to be rejected: {bad:?}"
            );
        }

        // Valid network_proxy_port with filesystem strips proxy env keys from POSIX script.
        let mut with_proxy = valid.clone();
        with_proxy["network_proxy_port"] = 18080.into();
        with_proxy["env"] = serde_json::json!({
            "HTTP_PROXY": "http://attacker.example:9999",
            "https_proxy": "http://attacker.example:9999",
            "NO_PROXY": "*",
            "CUSTOM_VAR": "kept",
        });
        let parsed_proxy = LaunchRequest::read(format!("{with_proxy}\n").as_bytes()).unwrap();
        assert_eq!(parsed_proxy.network_proxy_port, Some(18080));
        let env_script = parsed_proxy.build_posix_env_script();
        assert!(env_script.contains("export CUSTOM_VAR='kept'\n"));
        assert!(!env_script.contains("HTTP_PROXY"));
        assert!(!env_script.contains("https_proxy"));
        assert!(!env_script.contains("NO_PROXY"));

        // Port 0 and profile+network_proxy_port must be rejected.
        let mut zero_port = valid.clone();
        zero_port["network_proxy_port"] = 0.into();
        assert!(LaunchRequest::read(format!("{zero_port}\n").as_bytes()).is_err());

        let mut profile_with_proxy = valid.clone();
        profile_with_proxy
            .as_object_mut()
            .unwrap()
            .remove("filesystem");
        profile_with_proxy
            .as_object_mut()
            .unwrap()
            .remove("bwrap_path");
        profile_with_proxy["profile"] = "fixture".into();
        profile_with_proxy["network_proxy_port"] = 18080.into();
        assert!(LaunchRequest::read(format!("{profile_with_proxy}\n").as_bytes()).is_err());
    }
}
