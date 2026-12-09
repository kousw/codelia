use crate::request::{FilesystemSpec, LaunchRequest, VERSION};
use crate::unix::build_minimal_environment;
use mxc_sdk::v1::{
    self, ContainerRequest, Containment, FilesystemPolicy, MxcProcess, NetworkAction,
    NetworkEgressPolicy, NetworkIngressPolicy, NetworkPolicy, NetworkRuntimeConfig,
    ProxyEnforcement, SpawnExtendedOptions, SpawnStdio,
};
use std::collections::BTreeMap;
use std::ffi::CString;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

const BWRAP_CANDIDATES: &[&str] = &[
    "/usr/bin/bwrap",
    "/bin/bwrap",
    "/usr/local/bin/bwrap",
    "/run/current-system/sw/bin/bwrap",
];

fn validate_trusted_bwrap(candidate: &Path) -> io::Result<PathBuf> {
    if !candidate.is_absolute()
        || candidate.file_name().and_then(|name| name.to_str()) != Some("bwrap")
    {
        return Err(io::Error::other("invalid bwrap candidate"));
    }
    let resolved = fs::canonicalize(candidate)?;
    if resolved.file_name().and_then(|name| name.to_str()) != Some("bwrap") {
        return Err(io::Error::other("bwrap target name mismatch"));
    }
    let mut current: &Path = &resolved;
    loop {
        let meta = fs::metadata(current)?;
        if meta.uid() != 0 || (meta.mode() & 0o022) != 0 {
            return Err(io::Error::other("untrusted bwrap installation"));
        }
        if current == resolved && (!meta.is_file() || (meta.mode() & 0o111) == 0) {
            return Err(io::Error::other("bwrap is not executable"));
        }
        match current.parent() {
            Some(parent) if parent != current => current = parent,
            _ => break,
        }
    }
    // Verify the current user can actually execute this exact binary (`X_OK`),
    // matching `mxc-sdk`'s `host_tools::find("bwrap")` check so the SDK cannot
    // skip the validated file and fall through to another directory.
    let c_path = CString::new(resolved.as_os_str().as_bytes())
        .map_err(|_| io::Error::other("invalid bwrap path"))?;
    if unsafe { libc::access(c_path.as_ptr(), libc::X_OK) } != 0 {
        return Err(io::Error::other("bwrap is not executable by current user"));
    }
    Ok(resolved)
}

fn resolve_trusted_bwrap(explicit: Option<&str>) -> io::Result<PathBuf> {
    if let Some(candidate) = explicit {
        return validate_trusted_bwrap(Path::new(candidate));
    }
    for candidate in BWRAP_CANDIDATES {
        if let Ok(resolved) = validate_trusted_bwrap(Path::new(candidate)) {
            return Ok(resolved);
        }
    }
    Err(io::Error::other("no trusted bwrap installation found"))
}

pub fn worker_path_env(request: &LaunchRequest) -> io::Result<Option<String>> {
    let bwrap = resolve_trusted_bwrap(request.bwrap_path.as_deref())?;
    let parent = bwrap
        .parent()
        .and_then(|dir| dir.to_str())
        .ok_or_else(|| io::Error::other("invalid bwrap parent directory"))?;
    Ok(Some(parent.to_string()))
}

fn write_private_env_file(scratch: &str, script: &str) -> io::Result<String> {
    let filename = format!(".codelia-env-{}", std::process::id());
    let file_path = Path::new(scratch).join(filename);
    let file_path_str = file_path
        .to_str()
        .ok_or_else(|| io::Error::other("invalid scratch env path"))?
        .to_string();
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&file_path)?;
    if let Err(error) = file
        .write_all(script.as_bytes())
        .and_then(|()| file.flush())
    {
        drop(file);
        let _ = fs::remove_file(&file_path);
        return Err(error);
    }
    Ok(file_path_str)
}

pub fn launch(request: LaunchRequest) -> io::Result<MxcProcess> {
    let filesystem = request
        .filesystem
        .clone()
        .ok_or_else(|| io::Error::other("missing Bubblewrap filesystem policy"))?;
    // Defense-in-depth: re-verify bwrap before delegating to mxc-sdk.
    let _ = resolve_trusted_bwrap(request.bwrap_path.as_deref())?;
    // Pin container PATH to standard system directories so Bubblewrap's
    // `execvp("sh", ...)` cannot resolve a workspace-controlled `sh`. Keep
    // container.environment minimal so `mxc-sdk` never exposes arbitrary user
    // env values or workload PATH via `bwrap --setenv` argv.
    let environment = build_minimal_environment(&request, "/usr/bin:/bin".to_string());
    let has_extra_env = request.env.keys().any(|key| key != "LANG");
    let (command_line, env_file) = if has_extra_env || request.path != "/usr/bin:/bin" {
        let path = write_private_env_file(&request.scratch, &request.build_posix_env_script())?;
        let line = request.command_with_env_file(&path);
        (line, Some(path))
    } else {
        (request.command(), None)
    };
    let mut container = ContainerRequest::new(command_line);
    container.working_directory = Some(request.cwd);
    container.inherit_default_environment = Some(false);
    container.environment = Some(environment);
    container.containment = Containment::Bubblewrap;
    container.filesystem = Some(FilesystemPolicy {
        readwrite_paths: filesystem.readwrite_paths,
        readonly_paths: filesystem.readonly_paths,
        denied_paths: filesystem.denied_paths,
        clear_policy_on_exit: Some(true),
    });
    container.network = Some(NetworkPolicy {
        egress: Some(NetworkEgressPolicy {
            default: Some(NetworkAction::Deny),
            allow: None,
            deny: None,
        }),
        ingress: Some(NetworkIngressPolicy {
            default: Some(NetworkAction::Deny),
            host_loopback: Some(NetworkAction::Deny),
        }),
        runtime_config: request.network_proxy_port.map(|port| NetworkRuntimeConfig {
            network_proxy: Some(format!("http://127.0.0.1:{port}")),
        }),
    });
    let mut options = SpawnExtendedOptions::default();
    options.stdio = SpawnStdio::Inherit;
    let spawned = v1::spawn_with_extended_options(container, options)
        .map_err(|_| io::Error::other("MXC could not admit the native launch"));
    if spawned.is_err()
        && let Some(path) = env_file
    {
        let _ = fs::remove_file(path);
    }
    spawned
}

pub fn probe_request(bwrap_path: Option<String>) -> LaunchRequest {
    let executable = if Path::new("/usr/bin/true").exists() {
        "/usr/bin/true"
    } else {
        "/bin/true"
    };
    LaunchRequest {
        version: VERSION,
        executable: executable.into(),
        args: vec![],
        cwd: "/".into(),
        scratch: "/tmp".into(),
        path: "/usr/bin:/bin".into(),
        home: Some("/tmp".into()),
        env: BTreeMap::new(),
        profile: None,
        filesystem: Some(FilesystemSpec {
            readwrite_paths: vec![],
            readonly_paths: vec![],
            denied_paths: vec![],
        }),
        bwrap_path,
        network_proxy_port: None,
    }
}

pub fn probe_proxy_support(bwrap_path: Option<String>) -> io::Result<()> {
    let _ = resolve_trusted_bwrap(bwrap_path.as_deref())?;
    let support = v1::platform_support();
    match support.bubblewrap_network {
        Some(network) if network.proxy_enforcement == ProxyEnforcement::Supported => Ok(()),
        _ => Err(io::Error::other(
            "Bubblewrap proxy-only egress enforcement is unavailable on this host",
        )),
    }
}
