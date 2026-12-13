use super::*;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static NEXT_FIXTURE_ID: AtomicU64 = AtomicU64::new(0);

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let id = NEXT_FIXTURE_ID.fetch_add(1, Ordering::Relaxed);
        let cwd = std::env::temp_dir().join(format!(
            "codelia-runtime-pin-{}-{stamp}-{id}",
            std::process::id()
        ));
        fs::create_dir_all(cwd.join("packages/runtime/src")).unwrap();
        fs::write(cwd.join("packages/runtime/src/index.ts"), "").unwrap();
        fs::create_dir(cwd.join("bin")).unwrap();
        let bun = cwd.join("bin/bun");
        fs::write(&bun, "").unwrap();
        fs::set_permissions(&bun, fs::Permissions::from_mode(0o700)).unwrap();
        Self(cwd)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn initial_command_preserves_original_binary_and_args_and_only_respawn_pins_paths() {
    let Fixture(ref cwd) = Fixture::new();
    let default = RuntimeLaunch::resolve(
        None,
        cwd.clone(),
        None,
        None,
        false,
        Some(OsStr::new("")),
        Some(OsStr::new("bin")),
    );
    assert_eq!(default.availability, WorktreeOpenAvailability::Available);
    let initial = default.initial_command();
    assert_eq!(initial.get_program(), "bun");
    assert_eq!(
        initial.get_args().collect::<Vec<_>>(),
        ["packages/runtime/src/index.ts"]
    );
    assert!(initial.get_current_dir().is_none());

    let respawn = default.respawn_command(&cwd.join("checkout")).unwrap();
    assert_eq!(respawn.get_program(), cwd.join("bin/bun"));
    assert_eq!(
        respawn.get_args().collect::<Vec<_>>(),
        [cwd.join("packages/runtime/src/index.ts").as_os_str()]
    );

    let args = vec!["./packages/runtime/src/index.ts".into()];
    let bundled = RuntimeLaunch::resolve(
        Some(&RuntimeLaunchConfig {
            command: "./bin/bun",
            args: &args,
        }),
        cwd.clone(),
        None,
        None,
        false,
        None,
        None,
    );
    assert_eq!(bundled.availability, WorktreeOpenAvailability::Available);
    let initial = bundled.initial_command();
    assert_eq!(initial.get_program(), "./bin/bun");
    assert_eq!(
        initial.get_args().collect::<Vec<_>>(),
        ["./packages/runtime/src/index.ts"]
    );
    let respawn = bundled.respawn_command(cwd).unwrap();
    assert!(Path::new(respawn.get_program()).is_absolute());
    assert!(Path::new(respawn.get_args().next().unwrap()).is_absolute());

    let empty_config = cwd.join("bunfig.empty.toml");
    fs::write(&empty_config, "").unwrap();
    let isolated_args = vec![
        "--no-env-file".into(),
        format!("--config={}", empty_config.display()),
        "packages/runtime/src/index.ts".into(),
    ];
    let isolated = RuntimeLaunch::resolve(
        Some(&RuntimeLaunchConfig {
            command: "./bin/bun",
            args: &isolated_args,
        }),
        cwd.clone(),
        None,
        None,
        false,
        None,
        None,
    );
    assert_eq!(isolated.availability, WorktreeOpenAvailability::Available);
    let isolated_respawn = isolated.respawn_command(&cwd.join("checkout")).unwrap();
    assert_eq!(
        isolated_respawn.get_args().collect::<Vec<_>>(),
        [
            OsStr::new("--no-env-file"),
            OsStr::new(&format!("--config={}", empty_config.display())),
            cwd.join("packages/runtime/src/index.ts").as_os_str(),
        ]
    );
}

#[test]
fn fixed_sandbox_root_command_override_and_unresolved_arguments_disable_open() {
    let Fixture(ref cwd) = Fixture::new();
    for (command, args, root, reason) in [
        (None, None, Some("/workspace"), "CODELIA_SANDBOX_ROOT"),
        (Some("bun"), None, None, "CODELIA_RUNTIME_CMD"),
        (
            Some("ssh"),
            Some("host 'bun runtime.ts'"),
            None,
            "CODELIA_RUNTIME_CMD",
        ),
        (None, Some("missing.ts"), None, "runtime argument"),
        (
            None,
            Some("--config=missing.toml packages/runtime/src/index.ts"),
            None,
            "runtime argument",
        ),
    ] {
        let pinned = RuntimeLaunch::resolve(
            None,
            cwd.clone(),
            command.map(str::to_owned),
            args.map(str::to_owned),
            command.is_some(),
            root.map(OsStr::new),
            Some(OsStr::new("bin")),
        );
        let block = pinned
            .availability
            .block()
            .or_else(|| pinned.respawn_command(cwd).err());
        assert!(block.is_some_and(|block| block.contains(reason)));
    }
}

#[test]
fn existing_relative_argument_override_is_pinned_and_switchable() {
    let Fixture(ref cwd) = Fixture::new();
    for name in ["runtime config.toml", "development", ".env.fixture"] {
        fs::write(cwd.join(name), "").unwrap();
    }
    let pinned = RuntimeLaunch::resolve(
        None,
        cwd.clone(),
        None,
        Some("--conditions=development --config='runtime config.toml' --env-file .env.fixture packages/runtime/src/index.ts --label=development development".into()),
        false,
        None,
        Some(OsStr::new("bin")),
    );
    assert_eq!(pinned.availability, WorktreeOpenAvailability::Available);
    let mut flag = OsString::from("--config=");
    flag.push(cwd.join("runtime config.toml"));
    let command = pinned.respawn_command(cwd).unwrap();
    assert_eq!(
        command.get_args().collect::<Vec<_>>(),
        [
            OsStr::new("--conditions=development"),
            &flag,
            OsStr::new("--env-file"),
            cwd.join(".env.fixture").as_os_str(),
            cwd.join("packages/runtime/src/index.ts").as_os_str(),
            OsStr::new("--label=development"),
            OsStr::new("development"),
        ]
    );
}

#[test]
fn opaque_command_override_preserves_its_remote_arguments() {
    let Fixture(ref cwd) = Fixture::new();
    let pinned = RuntimeLaunch::resolve(
        None,
        cwd.clone(),
        Some("ssh".into()),
        Some("remote-host packages/runtime/src/index.ts".into()),
        true,
        None,
        Some(OsStr::new("bin")),
    );
    assert!(pinned
        .availability
        .block()
        .unwrap()
        .contains("CODELIA_RUNTIME_CMD"));
    assert_eq!(
        pinned.args,
        ["remote-host", "packages/runtime/src/index.ts"]
    );
}

#[test]
fn respawn_pins_relative_path_environment_against_the_startup_directory() {
    let Fixture(ref cwd) = Fixture::new();
    let mut launch = RuntimeLaunch::resolve(
        None,
        cwd.clone(),
        None,
        None,
        false,
        None,
        Some(OsStr::new("bin")),
    );
    launch.path_env = vec![
        ("CODELIA_CONFIG_PATH", " config.json ".into()),
        ("CODELIA_SYSTEM_PROMPT_PATH", "prompt.md".into()),
        ("CODELIA_DEBUG_DIR", "logs/runtime".into()),
    ];

    assert!(launch.initial_command().get_envs().next().is_none());
    let checkout = cwd.join("checkout");
    let command = launch.respawn_command(&checkout).unwrap();
    assert_eq!(command.get_current_dir(), Some(checkout.as_path()));
    let env: std::collections::HashMap<_, _> = command.get_envs().collect();
    for (key, path) in [
        ("PWD", checkout),
        ("CODELIA_CONFIG_PATH", cwd.join("config.json")),
        ("CODELIA_SYSTEM_PROMPT_PATH", cwd.join("prompt.md")),
        ("CODELIA_DEBUG_DIR", cwd.join("logs/runtime")),
    ] {
        assert_eq!(env[OsStr::new(key)], Some(path.as_os_str()));
    }
}

#[test]
fn space_separated_options_and_preload_flags_do_not_misidentify_entry_script() {
    let Fixture(ref cwd) = Fixture::new();
    for name in ["development", "preload.ts"] {
        fs::write(cwd.join(name), "").unwrap();
    }
    fs::create_dir_all(cwd.join("scripts")).unwrap();
    fs::write(cwd.join("scripts/local-preload.ts"), "").unwrap();
    let pinned = RuntimeLaunch::resolve(
        None,
        cwd.clone(),
        None,
        Some("--conditions development --preload ./preload.ts --preload zod/v4 --preload scripts/local-preload.ts -r @scope/pkg/sub --smol packages/runtime/src/index.ts --sandbox-mode workspace-write".into()),
        false,
        None,
        Some(OsStr::new("bin")),
    );
    assert_eq!(pinned.availability, WorktreeOpenAvailability::Available);
    let command = pinned.respawn_command(cwd).unwrap();
    assert_eq!(
        command.get_args().collect::<Vec<_>>(),
        [
            OsStr::new("--conditions"),
            OsStr::new("development"),
            OsStr::new("--preload"),
            cwd.join("./preload.ts").as_os_str(),
            OsStr::new("--preload"),
            OsStr::new("zod/v4"),
            OsStr::new("--preload"),
            cwd.join("scripts/local-preload.ts").as_os_str(),
            OsStr::new("-r"),
            OsStr::new("@scope/pkg/sub"),
            OsStr::new("--smol"),
            cwd.join("packages/runtime/src/index.ts").as_os_str(),
            OsStr::new("--sandbox-mode"),
            OsStr::new("workspace-write"),
        ]
    );

    let cwd_flag = RuntimeLaunch::resolve(
        None,
        cwd.clone(),
        None,
        Some("--cwd . packages/runtime/src/index.ts".into()),
        false,
        None,
        Some(OsStr::new("bin")),
    );
    assert!(cwd_flag.respawn_command(cwd).unwrap_err().contains("--cwd"));

    let unknown_flag = RuntimeLaunch::resolve(
        None,
        cwd.clone(),
        None,
        Some("--future-flag development packages/runtime/src/index.ts".into()),
        false,
        None,
        Some(OsStr::new("bin")),
    );
    assert!(unknown_flag
        .respawn_command(cwd)
        .unwrap_err()
        .contains("--flag=value"));
}

#[test]
fn bare_command_ignores_cwd_executable_and_empty_path_entries() {
    let Fixture(ref cwd) = Fixture::new();
    let decoy = cwd.join("bun");
    fs::write(&decoy, "").unwrap();
    fs::set_permissions(&decoy, fs::Permissions::from_mode(0o700)).unwrap();

    let path = OsString::from(format!(":{}", cwd.join("bin").display()));
    let pinned = RuntimeLaunch::resolve(
        None,
        cwd.clone(),
        None,
        None,
        false,
        None,
        Some(path.as_os_str()),
    );
    let command = pinned.respawn_command(cwd).unwrap();
    assert_eq!(command.get_program(), cwd.join("bin/bun"));

    let exe_dir = cwd.join("exe-dir");
    fs::create_dir(&exe_dir).unwrap();
    let adjacent_bun = exe_dir.join("bun");
    fs::write(&adjacent_bun, "").unwrap();
    fs::set_permissions(&adjacent_bun, fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(
        resolve_executable_with_priority_dirs(
            Path::new("bun"),
            cwd,
            Some(path.as_os_str()),
            &[exe_dir],
        ),
        Some(adjacent_bun)
    );
}

#[test]
fn env_origin_flag_is_forwarded_to_initial_and_respawn_runtime_commands() {
    let Fixture(ref cwd) = Fixture::new();
    let mut launch = RuntimeLaunch::resolve(
        None,
        cwd.clone(),
        None,
        None,
        false,
        None,
        Some(OsStr::new("bin")),
    );
    launch.append_runtime_flags(
        Some(("--sandbox-mode", "workspace-write")),
        Some("terminal"),
    );

    let initial = launch.initial_command();
    assert_eq!(
        initial.get_args().collect::<Vec<_>>(),
        [
            OsStr::new("packages/runtime/src/index.ts"),
            OsStr::new("--sandbox-mode"),
            OsStr::new("workspace-write"),
            OsStr::new("--internal-env-origin=terminal"),
        ]
    );

    let respawn = launch.respawn_command(&cwd.join("checkout")).unwrap();
    assert_eq!(
        respawn.get_args().collect::<Vec<_>>(),
        [
            cwd.join("packages/runtime/src/index.ts").as_os_str(),
            OsStr::new("--sandbox-mode"),
            OsStr::new("workspace-write"),
            OsStr::new("--internal-env-origin=terminal"),
        ]
    );
}

#[test]
fn standalone_subcommands_are_preserved_during_worktree_respawn() {
    let Fixture(ref cwd) = Fixture::new();
    let executable = cwd.join("bin/codelia");
    fs::copy(cwd.join("bin/bun"), &executable).unwrap();
    let args = ["runtime", "stdio"].map(str::to_owned);
    let bundled = RuntimeLaunchConfig {
        command: executable.to_str().unwrap(),
        args: &args,
    };
    let mut launch =
        RuntimeLaunch::resolve(Some(&bundled), cwd.clone(), None, None, false, None, None);
    launch.append_runtime_flags(
        Some(("--sandbox-mode", "workspace-write")),
        Some("terminal"),
    );
    let checkout = cwd.join("checkout");
    let assert_respawn = || {
        let command = launch.respawn_command(&checkout).unwrap();
        assert_eq!(command.get_program(), executable);
        assert_eq!(command.get_current_dir(), Some(checkout.as_path()));
        assert_eq!(
            command.get_args().collect::<Vec<_>>(),
            [
                "runtime",
                "stdio",
                "--sandbox-mode",
                "workspace-write",
                "--internal-env-origin=terminal",
            ]
        );
    };
    assert_respawn();
    fs::write(cwd.join("runtime"), "").unwrap();
    assert_respawn();

    for flags in [vec!["--cwd", "/workspace"], vec!["--cwd=/workspace"]] {
        let mut args = args.to_vec();
        args.extend(flags.into_iter().map(str::to_owned));
        let bundled = RuntimeLaunchConfig {
            args: &args,
            ..bundled
        };
        let launch =
            RuntimeLaunch::resolve(Some(&bundled), cwd.clone(), None, None, false, None, None);
        assert!(launch
            .respawn_command(&checkout)
            .unwrap_err()
            .contains("--cwd"));
    }
}
