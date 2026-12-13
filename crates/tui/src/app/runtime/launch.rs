use super::{resolve_runtime_command, RuntimeLaunchConfig};
use crate::app::state::worktree::WorktreeOpenAvailability;
use std::ffi::{OsStr, OsString};
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;

const PATH_ENV: [&str; 3] = [
    "CODELIA_CONFIG_PATH",
    "CODELIA_SYSTEM_PROMPT_PATH",
    "CODELIA_DEBUG_DIR",
];

pub(crate) struct RuntimeLaunch {
    command: String,
    args: Vec<String>,
    executable: Option<PathBuf>,
    path_env: Vec<(&'static str, OsString)>,
    pub(crate) startup_cwd: PathBuf,
    pub(crate) availability: WorktreeOpenAvailability,
}

impl RuntimeLaunch {
    pub(crate) fn capture(
        launch: Option<&RuntimeLaunchConfig<'_>>,
        sandbox_mode: Option<(&str, &str)>,
        env_origin: Option<&str>,
    ) -> io::Result<Self> {
        let mut launch = Self::resolve(
            launch,
            std::env::current_dir()?,
            std::env::var("CODELIA_RUNTIME_CMD").ok(),
            std::env::var("CODELIA_RUNTIME_ARGS").ok(),
            std::env::var_os("CODELIA_RUNTIME_CMD").is_some(),
            std::env::var_os("CODELIA_SANDBOX_ROOT").as_deref(),
            std::env::var_os("PATH").as_deref(),
        );
        launch.append_runtime_flags(sandbox_mode, env_origin);
        launch.path_env = PATH_ENV
            .into_iter()
            .filter_map(|name| std::env::var_os(name).map(|value| (name, value)))
            .collect();
        Ok(launch)
    }

    pub(super) fn append_runtime_flags(
        &mut self,
        sandbox_mode: Option<(&str, &str)>,
        env_origin: Option<&str>,
    ) {
        if let Some((flag, mode)) = sandbox_mode {
            self.args.extend([flag.into(), mode.into()]);
        }
        if let Some(origin) = env_origin {
            self.args.push(format!("--internal-env-origin={origin}"));
        }
    }

    pub(super) fn resolve(
        launch: Option<&RuntimeLaunchConfig<'_>>,
        startup_cwd: PathBuf,
        env_cmd: Option<String>,
        env_args: Option<String>,
        command_overridden: bool,
        sandbox_root: Option<&OsStr>,
        path: Option<&OsStr>,
    ) -> Self {
        let (command, args) = resolve_runtime_command(launch, env_cmd, env_args);
        let executable = resolve_executable(Path::new(&command), &startup_cwd, path);
        let disabled = if sandbox_root.is_some_and(|root| !root.is_empty()) {
            Some("CODELIA_SANDBOX_ROOT fixes the workspace.")
        } else if command_overridden {
            Some("CODELIA_RUNTIME_CMD overrides the local runtime.")
        } else if executable.is_none() {
            Some("The runtime executable could not be pinned to a local path.")
        } else {
            None
        };
        Self {
            command,
            args,
            executable,
            path_env: Vec::new(),
            startup_cwd,
            availability: disabled.map_or(
                WorktreeOpenAvailability::Available,
                WorktreeOpenAvailability::Disabled,
            ),
        }
    }

    pub(super) fn initial_command(&self) -> Command {
        let mut command = Command::new(&self.command);
        command.args(&self.args);
        command
    }

    pub(super) fn respawn_command(&self, cwd: &Path) -> Result<Command, &'static str> {
        let executable = self
            .executable
            .as_ref()
            .ok_or("The runtime executable could not be pinned to a local path.")?;
        let mut command = Command::new(executable);
        command
            .args(pin_arguments(&self.args, &self.startup_cwd)?)
            .current_dir(cwd)
            .env("PWD", cwd)
            .env_remove("OLDPWD")
            .env_remove("INIT_CWD");
        for &(name, ref value) in &self.path_env {
            // The runtime trims the config and debug directory values.
            let value = if name == "CODELIA_SYSTEM_PROMPT_PATH" {
                value.as_os_str()
            } else {
                value
                    .to_str()
                    .map_or(value.as_os_str(), |s| OsStr::new(s.trim()))
            };
            let path = Path::new(value);
            if !value.is_empty() && !path.is_absolute() {
                let absolute = self.startup_cwd.join(path);
                if !absolute.is_absolute() {
                    return Err(match name {
                        "CODELIA_CONFIG_PATH" => {
                            "Could not pin CODELIA_CONFIG_PATH to the startup directory."
                        }
                        "CODELIA_SYSTEM_PROMPT_PATH" => {
                            "Could not pin CODELIA_SYSTEM_PROMPT_PATH to the startup directory."
                        }
                        _ => "Could not pin CODELIA_DEBUG_DIR to the startup directory.",
                    });
                }
                command.env(name, absolute);
            }
        }
        Ok(command)
    }
}

fn pin_arguments(args: &[String], cwd: &Path) -> Result<Vec<OsString>, &'static str> {
    let mut pinned = Vec::with_capacity(args.len());
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        let (flag, value) = arg
            .split_once('=')
            .map_or((arg.as_str(), None), |(flag, value)| (flag, Some(value)));
        match flag {
            "--cwd" => return Err("The --cwd runtime flag fixes the working directory."),
            "--config" | "-c" | "--env-file" | "--tsconfig-override" => {
                push_pinned_flag(&mut pinned, arg, flag, value, &mut args, cwd, false)?;
            }
            "--preload" | "-r" | "--require" | "--import" => {
                push_pinned_flag(&mut pinned, arg, flag, value, &mut args, cwd, true)?;
            }
            "--conditions"
            | "-C"
            | "--define"
            | "-d"
            | "--loader"
            | "-l"
            | "--port"
            | "--origin"
            | "--user-agent"
            | "--max-http-header-size"
            | "--dns-result-order"
            | "--extension-order"
            | "--jsx-factory"
            | "--jsx-fragment"
            | "--jsx-import-source"
            | "--jsx-runtime"
            | "--main-fields"
            | "--title"
            | "--console-depth"
            | "--cpu-prof-dir"
            | "--cpu-prof-name"
            | "--heap-prof-dir"
            | "--heap-prof-name"
            | "--redirect-warnings" => {
                pinned.push(arg.into());
                if value.is_none() {
                    let option_value = args
                        .next()
                        .ok_or("A runtime option was missing its value.")?;
                    pinned.push(option_value.into());
                }
            }
            "--smol"
            | "--bun"
            | "-b"
            | "--hot"
            | "--watch"
            | "--no-clear-screen"
            | "--no-env-file"
            | "--silent"
            | "--expose-gc"
            | "--no-deprecation"
            | "--throw-deprecation"
            | "--trace-deprecation"
            | "--enable-source-maps"
            | "--experimental-strip-types"
            | "--no-warnings"
            | "--preserve-symlinks"
            | "--preserve-symlinks-main"
            | "--no-install"
            | "--prefer-offline"
            | "--prefer-latest"
            | "--no-macros"
            | "--inspect"
            | "--inspect-brk"
            | "--inspect-wait" => pinned.push(arg.into()),
            "--" if value.is_none() => {
                pinned.push(arg.into());
                break;
            }
            _ if arg.starts_with('-') && value.is_some() => pinned.push(arg.into()),
            _ if arg.starts_with('-') => {
                return Err(
                    "An unrecognized runtime flag without '=' could not be safely pinned; pass --flag=value instead.",
                );
            }
            _ => {
                return pin_runtime_entry(pinned, arg, args.as_slice(), cwd);
            }
        }
    }
    if let Some(entry) = args.next() {
        return pin_runtime_entry(pinned, entry, args.as_slice(), cwd);
    }
    Ok(pinned)
}

fn pin_runtime_entry(
    mut pinned: Vec<OsString>,
    entry: &str,
    args: &[String],
    cwd: &Path,
) -> Result<Vec<OsString>, &'static str> {
    if entry == "runtime" && args.first().is_some_and(|arg| arg == "stdio") {
        if args
            .iter()
            .skip(1)
            .any(|arg| arg == "--cwd" || arg.starts_with("--cwd="))
        {
            return Err("The --cwd runtime flag fixes the working directory.");
        }
        pinned.push(entry.into());
    } else {
        pinned.push(pin_path_arg(entry, cwd)?);
    }
    pinned.extend(args.iter().map(OsString::from));
    Ok(pinned)
}

fn push_pinned_flag<'a>(
    pinned: &mut Vec<OsString>,
    raw_arg: &str,
    flag: &str,
    inline_value: Option<&str>,
    args: &mut std::slice::Iter<'a, String>,
    cwd: &Path,
    allow_bare_specifier: bool,
) -> Result<(), &'static str> {
    let pin_value = |value: &str| -> Result<OsString, &'static str> {
        if allow_bare_specifier {
            if value.is_empty() {
                return Err("A runtime option was missing its value.");
            }
            if is_explicit_path_specifier(value) {
                return pin_path_arg(value, cwd);
            }
            let candidate = cwd.join(value);
            if candidate.is_absolute() && candidate.is_file() {
                return Ok(candidate.into_os_string());
            }
            return Ok(OsString::from(value));
        }
        pin_path_arg(value, cwd)
    };
    if let Some(value) = inline_value {
        let mut assignment = OsString::from(flag);
        assignment.push("=");
        assignment.push(pin_value(value)?);
        pinned.push(assignment);
    } else {
        pinned.push(raw_arg.into());
        let value = args
            .next()
            .ok_or("A runtime option was missing its value.")?;
        pinned.push(pin_value(value)?);
    }
    Ok(())
}

fn is_explicit_path_specifier(value: &str) -> bool {
    Path::new(value).is_absolute()
        || value == "."
        || value == ".."
        || value.starts_with("./")
        || value.starts_with("../")
        || value.starts_with(".\\")
        || value.starts_with("..\\")
}

fn pin_path_arg(value: &str, cwd: &Path) -> Result<OsString, &'static str> {
    let path = Path::new(value);
    if path.is_absolute() {
        return Ok(path.into());
    }
    let absolute = cwd.join(path);
    if value.is_empty() || !absolute.is_absolute() || !absolute.exists() {
        return Err("A runtime argument could not be pinned to a path in the startup directory.");
    }
    Ok(absolute.into_os_string())
}

fn resolve_executable(command: &Path, cwd: &Path, path: Option<&OsStr>) -> Option<PathBuf> {
    #[cfg(windows)]
    let priority_dirs = windows_priority_dirs();
    #[cfg(not(windows))]
    let priority_dirs: Vec<PathBuf> = Vec::new();
    resolve_executable_with_priority_dirs(command, cwd, path, &priority_dirs)
}

#[cfg(windows)]
fn windows_priority_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(exe_dir) = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf))
    {
        dirs.push(exe_dir);
    }
    if let Some(sysroot) = std::env::var_os("SystemRoot")
        .or_else(|| std::env::var_os("WINDIR"))
        .filter(|value| !value.is_empty())
    {
        let root = PathBuf::from(sysroot);
        dirs.push(root.join("System32"));
        dirs.push(root.join("System"));
        dirs.push(root);
    }
    dirs
}

fn resolve_executable_with_priority_dirs(
    command: &Path,
    cwd: &Path,
    path: Option<&OsStr>,
    priority_dirs: &[PathBuf],
) -> Option<PathBuf> {
    if command.as_os_str().is_empty() {
        return None;
    }
    if command.is_absolute()
        || command.components().count() != 1
        || command.file_name() != Some(command.as_os_str())
    {
        return executable_at(cwd.join(command));
    }
    // Match Rust Command::new's bare-command lookup: on Windows check
    // current_exe().parent(), System32, System, and Windows before PATH
    // (never implicitly prepend startup_cwd); on Unix search PATH only.
    priority_dirs
        .iter()
        .cloned()
        .chain(
            path.into_iter()
                .flat_map(std::env::split_paths)
                .filter(|dir| !dir.as_os_str().is_empty()),
        )
        .find_map(|dir| executable_at(cwd.join(dir).join(command)))
}

fn executable_at(path: PathBuf) -> Option<PathBuf> {
    #[cfg(windows)]
    let path = if path.extension().is_none() {
        let exe = path.with_extension("exe");
        if exe.is_file() {
            exe
        } else {
            path
        }
    } else {
        path
    };
    let metadata = path.metadata().ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    // Keep the executable's invocation path, including shim or symlink names.
    metadata.is_file().then_some(path)
}

#[cfg(windows)]
pub(super) fn checkout_spawn_path(path: &Path) -> Result<PathBuf, &'static str> {
    use std::path::{Component, Prefix};

    let mut components = path.components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return Ok(path.to_owned());
    };
    let mut clean = match prefix.kind() {
        Prefix::VerbatimDisk(letter) => PathBuf::from(format!("{}:", char::from(letter))),
        Prefix::VerbatimUNC(server, share) => {
            let mut unc = std::ffi::OsString::from(r"\\");
            unc.push(server);
            unc.push(r"\");
            unc.push(share);
            PathBuf::from(unc)
        }
        Prefix::Verbatim(_) => return Err("The checkout path uses an unsupported Windows prefix."),
        _ => return Ok(path.to_owned()),
    };
    clean.push(components.as_path());
    Ok(clean)
}

#[cfg(not(windows))]
pub(super) fn checkout_spawn_path(path: &Path) -> Result<PathBuf, &'static str> {
    Ok(path.to_owned())
}

#[cfg(all(test, unix))]
mod tests;

#[cfg(all(test, windows))]
#[test]
fn checkout_spawn_path_strips_windows_verbatim_prefixes() {
    for (canonical, clean) in [
        (r"\\?\C:\repo\feature", r"C:\repo\feature"),
        (r"\\?\C:\", r"C:\"),
        (r"\\?\UNC\server\share\feature", r"\\server\share\feature"),
        (r"C:\repo\feature", r"C:\repo\feature"),
    ] {
        assert_eq!(
            checkout_spawn_path(Path::new(canonical)).unwrap(),
            Path::new(clean)
        );
    }
}

#[cfg(all(test, windows))]
#[test]
fn windows_bare_command_prefers_priority_dirs_and_exe_over_extensionless_and_ignores_cwd() {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static NEXT_WIN_ID: AtomicU64 = AtomicU64::new(0);
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let id = NEXT_WIN_ID.fetch_add(1, Ordering::Relaxed);
    let root = std::env::temp_dir().join(format!(
        "codelia-win-exe-{}-{stamp}-{id}",
        std::process::id()
    ));
    let cwd = root.join("cwd");
    let exe_dir = root.join("exe");
    let sys_dir = root.join("sys32");
    let bin_dir = root.join("bin");
    for dir in [&cwd, &exe_dir, &sys_dir, &bin_dir] {
        std::fs::create_dir_all(dir).unwrap();
    }
    std::fs::write(cwd.join("bun.exe"), "").unwrap();
    // When both extensionless `bun` and `bun.exe` exist, `bun.exe` must win.
    std::fs::write(bin_dir.join("bun"), "").unwrap();
    let path_bun = bin_dir.join("bun.exe");
    std::fs::write(&path_bun, "").unwrap();
    let sys_bun = sys_dir.join("bun.exe");
    std::fs::write(&sys_bun, "").unwrap();
    let exe_bun = exe_dir.join("bun.exe");
    std::fs::write(&exe_bun, "").unwrap();

    let joined_path = std::env::join_paths([&bin_dir]).unwrap();
    assert_eq!(
        resolve_executable_with_priority_dirs(
            Path::new("bun"),
            &cwd,
            Some(joined_path.as_os_str()),
            &[exe_dir.clone(), sys_dir.clone()],
        ),
        Some(exe_bun)
    );
    assert_eq!(
        resolve_executable_with_priority_dirs(
            Path::new("bun"),
            &cwd,
            Some(joined_path.as_os_str()),
            &[sys_dir],
        ),
        Some(sys_bun)
    );
    assert_eq!(
        resolve_executable_with_priority_dirs(
            Path::new("bun"),
            &cwd,
            Some(joined_path.as_os_str()),
            &[],
        ),
        Some(path_bun)
    );
    let _ = std::fs::remove_dir_all(&root);
}
