use super::super::RuntimeLaunchConfig;
use super::*;
use crate::protocol::WorktreeEntry;
use serde_json::{json, Value};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

static NEXT_HOST_FIXTURE_ID: AtomicU64 = AtomicU64::new(0);

#[test]
fn local_runtime_command_removes_bun_environment_only_for_bun_and_standalone() {
    let bun_keys = [
        "BUN_OPTIONS",
        "BUN_BE_BUN",
        "BUN_CONFIG_VERBOSE_FETCH",
        "BUN_RUNTIME_TRANSPILER_CACHE_PATH",
        "BUN_FUTURE_OPTION",
    ];
    for (program, args, strip_bun_env) in [
        ("node", &["runtime.js"][..], false),
        ("/tools/bun", &["runtime.ts"][..], true),
        ("/archive/bin/codelia", &["runtime", "stdio"][..], true),
    ] {
        let mut command = Command::new(program);
        command.args(args).env("OTHER_BUN_OPTION", "preserved");
        command.envs(bun_keys.map(|key| (key, "fixture")));
        let command = local_runtime_command(command);
        for name in bun_keys {
            assert_eq!(
                command.get_envs().find(|(key, _)| *key == name).unwrap().1,
                (!strip_bun_env).then_some(std::ffi::OsStr::new("fixture"))
            );
        }
        assert_eq!(
            command
                .get_envs()
                .find(|(key, _)| *key == "OTHER_BUN_OPTION")
                .unwrap()
                .1,
            Some(std::ffi::OsStr::new("preserved"))
        );
    }
}

const FIXTURE: &str = r#"#!/bin/sh
target=$1
mode=$2
while IFS= read -r request; do
    id=${request#*\"id\":\"}
    id=${id%%\"*}
    case "$request" in
        *'"method":"task.list"'*)
            result='{"tasks":[],"runtime_active_count":0}'
            ;;
        *'"method":"initialize"'*)
            case "$mode" in
                init_error)
                    printf '{"jsonrpc":"2.0","id":"%s","error":{"code":-32603,"message":"fixture error"}}\n' "$id"
                    continue
                    ;;
                exited) exit 1 ;;
                slow) continue ;;
                noisy)
                    i=0
                    while [ "$i" -lt 400 ]; do
                        printf 'fixture stderr\n' >&2
                        i=$((i + 1))
                    done
                    ;;
                protocol_flood)
                    i=0
                    while [ "$i" -lt 301 ]; do
                        printf '{"jsonrpc":"2.0","id":"prompt","method":"ui.prompt.request","params":{"title":"Candidate prompt","message":"Continue?"}}\n'
                        i=$((i + 1))
                    done
                    ;;
            esac
            if [ "$PWD" != "$target" ] || [ "$(pwd -P)" != "$target" ] ||
                [ -n "${OLDPWD+x}" ] || [ -n "${INIT_CWD+x}" ] ||
                [ -z "$CODELIA_NATIVE_TUI_PARENT_PID" ]; then
                exit 2
            fi
            # A response from the previous generation must not advance initialize.
            printf '{"jsonrpc":"2.0","id":"1","result":{}}\n'
            printf '{"jsonrpc":"2.0","id":"prompt","method":"ui.prompt.request","params":{"title":"Candidate prompt","message":"Continue?"}}\n'
            result='{"protocol_version":"0","server":{"name":"fixture","version":"0"}}'
            ;;
        *'"method":"worktree.list"'*)
            root=$PWD
            primary=$(dirname "$target")
            main=false
            managed=true
            case "$mode" in
                wrong_root) root=/ ;;
                wrong_primary) primary=$target ;;
                wrong_kind) main=true; managed=false ;;
                main) primary=$target; main=true; managed=false ;;
            esac
            result=$(printf '{"worktrees":[{"path":"%s","head_sha":null,"branch":"feature","detached":false,"is_main":%s,"is_current":true,"managed":%s,"active":true,"pid":null,"locked":false,"prunable":false,"dirty":false,"base_sha":null,"created_branch":null}],"current_workspace_root":"%s","primary_root":"%s"}' "$PWD" "$main" "$managed" "$root" "$primary")
            ;;
        *'"id":"prompt"'*)
            printf 'prompt answered\n' > "$target/answered-$$"
            continue
            ;;
        *)
            result='{"alive":true}'
            ;;
    esac
    printf '{"jsonrpc":"2.0","id":"%s","result":%s}\n' "$id" "$result"
done
printf 'EOF\n' > "$target/closed-$$"
"#;

pub(crate) fn write_executable_script(path: &Path, content: &str, mode: u32) {
    // Write via a short-lived child shell so the test process never holds a
    // writable FD for `path`. In multithreaded `cargo test` runs on Linux, a
    // concurrent `Command::spawn()` (`fork`) on another thread can transiently
    // inherit an open write FD before `execve` closes `O_CLOEXEC` descriptors,
    // causing an immediate exec of `path` to fail with `ETXTBSY`.
    let status = Command::new("/bin/sh")
        .arg("-c")
        .arg("printf -- '%s' \"$2\" > \"$1\"")
        .arg("sh")
        .arg(path)
        .arg(content)
        .status()
        .expect("spawn /bin/sh to write executable test fixture");
    assert!(
        status.success(),
        "failed to write executable test fixture: {status}"
    );
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
}

pub(crate) struct Fixture {
    pub(crate) root: PathBuf,
    executable: PathBuf,
    pub(crate) target: PathBuf,
}

impl Fixture {
    pub(crate) fn new() -> Self {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let id = NEXT_HOST_FIXTURE_ID.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "codelia-worktree-host-{}-{stamp}-{id}",
            std::process::id()
        ));
        fs::create_dir(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let executable = root.join("runtime");
        write_executable_script(&executable, FIXTURE, 0o700);
        let target = root.join("target");
        fs::create_dir(&target).unwrap();
        Self {
            root,
            executable,
            target,
        }
    }

    pub(crate) fn host(&self, mode: &str) -> RuntimeHost {
        RuntimeHost::start(
            RuntimeLaunch::resolve(
                Some(&RuntimeLaunchConfig {
                    command: self.executable.to_str().unwrap(),
                    args: &[self.target.to_str().unwrap().into(), mode.into()],
                }),
                std::env::current_dir().unwrap(),
                None,
                None,
                false,
                None,
                None,
            ),
            Arc::new(|| {}),
        )
        .unwrap()
    }

    pub(crate) fn entry(&self) -> WorktreeEntry {
        serde_json::from_value(json!({
            "path": self.target, "branch": "feature", "head_sha": null,
            "detached": false, "is_main": false, "is_current": false, "managed": true,
            "active": true, "pid": null, "locked": false, "prunable": false,
            "dirty": false, "base_sha": null, "created_branch": null,
        }))
        .unwrap()
    }

    fn target(&self) -> WorktreeOpenTarget {
        WorktreeOpenTarget::from_entry(&self.entry(), self.root.to_str(), false).unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn read_response(runtime: &mut RuntimeHost) -> RpcResponse {
    let (rx, _) = runtime.active_parts();
    let line = rx.recv_timeout(Duration::from_secs(3)).unwrap();
    let RuntimeMsg::RpcResponse(response) = parse_runtime_output_with_history(&line, false, None)
    else {
        panic!("expected a fixture response: {line}");
    };
    response
}

fn begin(runtime: &mut RuntimeHost, fixture: &Fixture) -> RpcResponse {
    runtime.begin(fixture.target()).unwrap();
    let response = read_response(runtime);
    assert_eq!(runtime.preflight_id(), Some(response.id.as_str()));
    response
}

fn complete(
    runtime: &mut RuntimeHost,
    response: RpcResponse,
) -> Result<RuntimePromotion, &'static str> {
    if let Some(outcome) = runtime.poll_switch(Some(response), None) {
        return outcome;
    }
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if let Some(outcome) = runtime.poll_switch(None, None) {
            return outcome;
        }
        assert!(Instant::now() < deadline, "fixture switch stalled");
        thread::sleep(Duration::from_millis(5));
    }
}

fn ping(runtime: &mut RuntimeHost) -> String {
    let (_, tx) = runtime.active_parts();
    let id = tx.next_id();
    let line = json!({"jsonrpc":"2.0", "id": id, "method":"ping", "params":{}});
    tx.send_line(&format!("{line}\n")).unwrap();
    let response = read_response(runtime);
    assert_eq!(response.id, id);
    assert_eq!(response.result, Some(json!({"alive":true})));
    id
}

#[test]
fn verified_candidate_promotes_with_global_ids_and_closes_previous_stdin() {
    let fixture = Fixture::new();
    let mut runtime = fixture.host("ok");
    let original_pid = runtime.child_pid();
    let alias = fixture.root.join("target-alias");
    std::os::unix::fs::symlink(&fixture.target, &alias).unwrap();
    let mut entry = fixture.entry();
    entry.path = alias.to_str().unwrap().into();
    let target = WorktreeOpenTarget::from_entry(&entry, fixture.root.to_str(), false).unwrap();
    runtime.begin(target).unwrap();
    let response = read_response(&mut runtime);
    assert_eq!(response.id, "1");
    let promotion = complete(&mut runtime, response).ok();
    let new_pid = runtime.child_pid();
    let next_request = ping(&mut runtime);
    let final_cwd = runtime.switched_cwd().map(Path::to_path_buf);
    runtime.shutdown().unwrap();

    let promotion = promotion.expect("candidate passed verification");
    assert!(promotion.target.active);
    assert!(matches!(
        promotion.startup_messages.as_slice(),
        [RuntimeMsg::UiRequest(_)]
    ));
    assert_eq!(promotion.target.branch, "feature");
    assert_eq!(
        Path::new(&promotion.worktrees.current_workspace_root),
        fixture.target
    );
    assert_ne!(new_pid, original_pid);
    assert_eq!(
        next_request, "4",
        "initialize and worktree.list consumed IDs 2 and 3"
    );
    assert_eq!(final_cwd, Some(fixture.target.clone()));
    assert!(fixture
        .target
        .join(format!("closed-{original_pid}"))
        .is_file());
    assert!(fixture.target.join(format!("closed-{new_pid}")).is_file());
}

#[test]
fn spawn_init_verify_and_premature_exit_preserve_source_and_ids() {
    for (mode, expected) in [
        ("spawn_error", "Could not start the runtime"),
        ("init_error", "initialize result"),
        ("wrong_root", "different workspace root"),
        ("wrong_primary", "different primary checkout root"),
        ("wrong_kind", "different checkout kind"),
        ("exited", "before checkout verification"),
    ] {
        let fixture = Fixture::new();
        let mut runtime = fixture.host(mode);
        let original_pid = runtime.child_pid();
        let response = begin(&mut runtime, &fixture);
        if mode == "spawn_error" {
            fs::rename(&fixture.executable, fixture.root.join("renamed-runtime")).unwrap();
        }
        let outcome = complete(&mut runtime, response);
        let same_source = runtime.child_pid() == original_pid;
        assert!(runtime.pending.is_none());
        assert!(runtime.switched_cwd().is_none());
        let id = ping(&mut runtime);
        runtime.shutdown().unwrap();
        assert!(
            matches!(outcome, Err(reason) if reason.contains(expected)
                || (mode == "exited" && reason.contains("closed its connection"))),
            "unexpected outcome for {mode}: {:?}",
            outcome.err()
        );
        assert!(same_source);
        assert!(id.parse::<u64>().unwrap() > 1);
    }
}

#[test]
fn task_list_rejects_active_unknown_or_failed_checks() {
    for task_state in [
        "queued",
        "running",
        "future_active",
        "completed",
        "failed",
        "cancelled",
    ] {
        for kind in ["shell", "subagent"] {
            let task = json!({
                "task_id":"task", "kind":kind, "workspace_mode":"live_workspace",
                "state":task_state, "created_at":"2026-01-01", "updated_at":"2026-01-01",
                "exit_code":null, "duration_ms":null
            });
            let response = RpcResponse {
                id: "1".into(),
                result: Some(json!({"tasks": [task], "runtime_active_count": 0})),
                error: None,
            };
            assert_eq!(
                check_tasks(response).is_ok(),
                matches!(task_state, "completed" | "failed" | "cancelled"),
                "{kind}: {task_state}"
            );
        }
    }

    let fixture = Fixture::new();
    let mut runtime = fixture.host("ok");
    let response = begin(&mut runtime, &fixture);
    let rejected = runtime.poll_switch(
        Some(RpcResponse {
            id: response.id,
            result: None,
            error: Some(crate::protocol::RpcError {
                code: -32603,
                message: "fixture error".into(),
                data: None,
            }),
        }),
        None,
    );
    assert!(matches!(rejected, Some(Err(reason)) if reason.contains("task.list failed")));
    assert!(runtime.pending.is_none());
    assert!(runtime.preflight_id().is_none());
    assert_eq!(ping(&mut runtime), "2");
    runtime.shutdown().unwrap();
}

#[test]
fn renewed_source_busy_guard_and_candidate_timeout_roll_back() {
    let fixture = Fixture::new();
    let mut runtime = fixture.host("slow");
    let original_pid = runtime.child_pid();
    let response = begin(&mut runtime, &fixture);
    assert!(runtime.poll_switch(Some(response), None).is_none());
    assert!(runtime.pending.is_some());

    let blocked = runtime.poll_switch(None, Some("pending dialog"));
    assert!(matches!(blocked, Some(Err("pending dialog"))));
    assert_eq!(runtime.child_pid(), original_pid);
    let response = begin(&mut runtime, &fixture);
    assert!(runtime.poll_switch(Some(response), None).is_none());
    runtime.pending.as_mut().unwrap().deadline = Instant::now();
    let timed_out = runtime.poll_switch(None, None);
    assert!(matches!(timed_out, Some(Err(reason)) if reason.contains("timed out")));
    assert!(runtime.pending.is_none());
    assert_eq!(runtime.child_pid(), original_pid);
    runtime.shutdown().unwrap();
}

#[test]
fn shutdown_discards_an_unverified_process_and_closes_active_connection() {
    let fixture = Fixture::new();
    let mut runtime = fixture.host("slow");
    let response = begin(&mut runtime, &fixture);
    assert!(runtime.poll_switch(Some(response), None).is_none());
    let active_pid = runtime.child_pid();
    let pending_pid = runtime.pending.as_ref().unwrap().connection.stream.pid();
    runtime.shutdown().unwrap();
    // The test owns this freshly spawned process and the host must reap it.
    assert_eq!(unsafe { libc::kill(pending_pid as libc::pid_t, 0) }, -1);
    assert!(fixture
        .target
        .join(format!("closed-{active_pid}"))
        .is_file());
}

#[test]
fn stale_preflight_reply_cannot_spawn_a_candidate() {
    let fixture = Fixture::new();
    let mut runtime = fixture.host("ok");
    let response = begin(&mut runtime, &fixture);
    let wrong_id = RpcResponse {
        id: "0".into(),
        result: Some(Value::Null),
        error: None,
    };
    assert!(runtime.poll_switch(Some(wrong_id), None).is_none());
    assert!(runtime.pending.is_none());
    assert_eq!(runtime.preflight_id(), Some(response.id.as_str()));
    runtime.shutdown().unwrap();
}

#[test]
fn main_checkout_promotes_when_both_roots_and_kind_match() {
    let fixture = Fixture::new();
    let mut runtime = fixture.host("main");
    let mut entry = fixture.entry();
    entry.is_main = true;
    entry.managed = false;
    runtime
        .begin(WorktreeOpenTarget::from_entry(&entry, fixture.target.to_str(), false).unwrap())
        .unwrap();
    let response = read_response(&mut runtime);
    let promotion = complete(&mut runtime, response).unwrap();
    runtime.shutdown().unwrap();
    assert!(promotion.worktrees.worktrees[0].is_main);
}

#[test]
fn prior_session_runtime_tasks_block_even_with_an_empty_session_list() {
    for count in [Some(1), Some(0), None] {
        let fixture = Fixture::new();
        let mut runtime = fixture.host("ok");
        let original_pid = runtime.child_pid();
        let mut response = begin(&mut runtime, &fixture);
        response.result = Some(
            serde_json::to_value(crate::protocol::TaskListResult {
                tasks: vec![],
                runtime_active_count: count,
            })
            .unwrap(),
        );
        let outcome = complete(&mut runtime, response);
        assert!(
            match count {
                Some(1) => {
                    runtime.child_pid() == original_pid
                        && matches!(outcome, Err(message) if message.contains("background task is still active"))
                }
                None => {
                    runtime.child_pid() == original_pid
                        && matches!(outcome, Err(message) if message.contains("runtime_active_count"))
                }
                Some(0) => runtime.child_pid() != original_pid && outcome.is_ok(),
                _ => unreachable!(),
            },
            "{count:?}"
        );
        runtime.shutdown().unwrap();
    }
}

#[test]
fn cancelled_candidate_can_finish_its_stdin_eof_cleanup() {
    let fixture = Fixture::new();
    let mut runtime = fixture.host("slow");
    let original_pid = runtime.child_pid();
    let response = begin(&mut runtime, &fixture);
    assert!(runtime.poll_switch(Some(response), None).is_none());
    let candidate_pid = runtime.pending.as_ref().unwrap().connection.stream.pid();

    runtime.cancel_switch();

    assert!(runtime.pending.is_none());
    assert_eq!(runtime.client.reaping_count(), 1);
    assert_eq!(runtime.child_pid(), original_pid);
    assert!(runtime.poll_switch(None, None).is_none());
    assert_eq!(ping(&mut runtime), "3");
    runtime.shutdown().unwrap();
    assert!(fixture
        .target
        .join(format!("closed-{candidate_pid}"))
        .is_file());
}

#[test]
fn candidate_stderr_does_not_consume_its_protocol_message_budget() {
    let fixture = Fixture::new();
    let mut runtime = fixture.host("noisy");
    let response = begin(&mut runtime, &fixture);
    let promotion = complete(&mut runtime, response).unwrap();
    runtime.shutdown().unwrap();
    assert!(promotion
        .startup_messages
        .iter()
        .any(|message| matches!(message, RuntimeMsg::UiRequest(_))));
    assert!(promotion.startup_messages.len() <= MAX_PRE_PROMOTION_STDERR_LINES + 1);

    let mut runtime = fixture.host("protocol_flood");
    let response = begin(&mut runtime, &fixture);
    let outcome = complete(&mut runtime, response);
    runtime.shutdown().unwrap();
    assert!(matches!(outcome, Err(reason) if reason.contains("too many messages")));
}

#[test]
fn write_executable_script_preserves_exact_bytes_and_mode() {
    let fixture = Fixture::new();
    let script = fixture.root.join("special-script");
    let content = "-n\n#!/bin/sh\nprintf '%s\\n' \"$1\" 'single' \"double\"\n\n";
    write_executable_script(&script, content, 0o750);
    assert_eq!(fs::read_to_string(&script).unwrap(), content);
    assert_eq!(
        fs::metadata(&script).unwrap().permissions().mode() & 0o777,
        0o750
    );
}
