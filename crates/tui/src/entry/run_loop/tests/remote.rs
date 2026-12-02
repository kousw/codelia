use super::*;
use crate::app::runtime::parse_runtime_output;
use crate::app::state::worktree::WorktreeOpenState;
use crate::app::RemoteConnection;
use crate::entry::cli::ResumeMode;
use crate::protocol::{self, WorktreeEntry};
use codelia_runtime_client::{ConnectionState, RemoteTarget, SshExecConfig};
use serde_json::{json, Value};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

const SOURCE: &str = "/codelia-fixture-remote/source";
const FEATURE: &str = "/codelia-fixture-remote/feature with spaces;";
const WRONG: &str = "/codelia-fixture-remote/server-mismatch";

const FAKE_SSH: &str = r#"#!/bin/sh
for expected in -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ConnectTimeout=10 --; do
    [ "$1" = "$expected" ] || exit 71
    shift
done
[ "$#" -eq 2 ] && [ "$2" = "codelia runtime stdio --startup-from-stdin" ] || exit 72
[ -z "${CODELIA_NATIVE_TUI_PARENT_PID+x}" ] || exit 73
host=$1
dir=$(dirname "$0")
IFS= read -r startup || exit 74
case "$startup" in
    *'"type":"runtime.startup"'*'"sandbox_mode":"readonly"'*) ;;
    *) exit 75 ;;
esac
printf 'start:%s\n' "$startup" >> "$dir/trace"
case "$startup" in
    *'/feature with spaces;'*) root='/codelia-fixture-remote/feature with spaces;'; kind=feature ;;
    *'/server-mismatch'*) root=/codelia-fixture-remote/wrong; kind=wrong ;;
    *) root=/codelia-fixture-remote/source; kind=source ;;
esac
case "$host" in
disconnect|half-open|mismatch|missing-session|lost-session)
    if mkdir "$dir/first" 2>/dev/null; then
        kind=first
    else
        kind=second
        if [ "$host" = mismatch ]; then root=/codelia-fixture-remote/other; fi
    fi
    ;;
esac
while IFS= read -r rpc; do
    id=${rpc#*\"id\":\"}
    id=${id%%\"*}
    method=${rpc#*\"method\":\"}
    method=${method%%\"*}
    printf '%s:%s\n' "$kind" "$method" >> "$dir/trace"
    case "$method" in
        initialize)
            case "$host" in
                missing)
                    printf 'sh: codelia: command not found\n' >&2
                    exit 127 ;;
                denied)
                    printf 'user@host: Permission denied (publickey).\n' >&2
                    exit 255 ;;
                bad-directory)
                    printf 'old line 1\nold line 2\n\nrecent line 4\nrecent line 5\nrecent line 6\n' >&2
                    printf 'open /srv/\342\200\256repo: Permission denied (os error 13)\033  \n' >&2
                    exit 1 ;;
                skew) version=999 ;;
                *) version=PROTOCOL_VERSION ;;
            esac
            case "$rpc" in
                *'"can_open_local_browser":false'*) ;;
                *) exit 76 ;;
            esac
            if [ "$kind" = second ]; then
                : > "$dir/second-ready"
            fi
            shell_tasks=
            if [ "$kind" = first ]; then shell_tasks=',"supports_shell_tasks":true'; fi
            result=$(printf '{"protocol_version":"%s","server":{"name":"fake-runtime","version":"test"},"server_capabilities":{"supports_sandbox_mode_management":true,"supports_worktree_management":true%s},"sandbox_mode":{"value":"full-access","source":"cli"}}' "$version" "$shell_tasks")
            ;;
        sandbox.get)
            if [ "$kind" = second ] || { [ "$host" = sandbox-refresh ] && [ -z "$sandbox_started" ]; }; then
                result='{"effective":{"value":"readonly","source":"cli"},"applied":null,"project":{"writable":true},"choices":[]}'
            else
                result='{"effective":{"value":"readonly","source":"cli"},"applied":{"value":"workspace-write","target":"agent"},"project":{"writable":true},"choices":[]}'
            fi
            ;;
        run.start)
            [ "$host" = sandbox-refresh ] || exit 79
            sandbox_started=yes
            result='{"run_id":"sandbox-run","session_id":"sandbox-session"}'
            ;;
        session.open)
            if [ "$host" = missing-session ] || { [ "$host" = lost-session ] && [ "$kind" = second ]; }; then
                printf '{"jsonrpc":"2.0","id":"%s","error":{"code":-32002,"message":"session not found"}}\n' "$id"
                continue
            fi
            case "$rpc" in *'"session_id":"saved-session"'*) ;; *) exit 77 ;; esac
            result='{"session_id":"saved-session"}'
            ;;
        session.history)
            result='{"runs":1,"events_sent":2}'
            ;;
        model.list)
            result='{"provider":"openai","models":["fixture"],"current":"fixture","source":"session"}'
            ;;
        task.list)
            result='{"tasks":[],"runtime_active_count":0}'
            ;;
        worktree.list)
            case "$rpc" in
                *'"workspace_only":true'*)
                    if [ "$host" = windows-path ]; then
                        result='{"current_workspace_root":"C:\\work\\repo","worktrees":[]}'
                    else
                        result=$(printf '{"current_workspace_root":"%s","worktrees":[]}' "$root")
                    fi
                    ;;
                *)
                    result=$(printf '{"current_workspace_root":"%s","primary_root":"/codelia-fixture-remote/source","worktrees":[{"path":"%s","head_sha":null,"branch":"feature","detached":false,"is_main":false,"is_current":true,"managed":true,"active":false,"pid":null,"locked":false,"prunable":false,"dirty":false,"base_sha":null,"created_branch":null}]}' "$root" "$root")
                    ;;
            esac
            ;;
        *)
            exit 78
            ;;
    esac
    printf '{"jsonrpc":"2.0","id":"%s","result":%s}\n' "$id" "$result"
    if [ "$host" = half-open ] && [ "$kind" = first ] && [ "$method" = worktree.list ]; then
        case "$rpc" in
            *'"workspace_only":true'*) ;;
            *)
                : > "$dir/stalled"
                until [ -e "$dir/second-ready" ]; do sleep .01; done
                printf '%s\n' '{"jsonrpc":"2.0","method":"run.status","params":{"run_id":"old","status":"running"}}'
                exit 0 ;;
        esac
    fi
    if [ "$host" = sandbox-refresh ] && [ "$method" = sandbox.get ] && [ "$sandbox_started" = yes ]; then
        sandbox_started=finished
        printf '%s\n' '{"jsonrpc":"2.0","method":"run.status","params":{"run_id":"sandbox-run","status":"completed"}}'
    fi
    if [ "$kind" = first ] && [ "$method" = model.list ] && [ "$host" != half-open ]; then
        if [ "$host" = disconnect ]; then
        printf '%s\n' '{"jsonrpc":"2.0","method":"run.status","params":{"run_id":"interrupted","status":"running"}}'
        printf '%s\n' '{"jsonrpc":"2.0","id":"old-confirm","method":"ui.confirm.request","params":{"run_id":"interrupted","title":"Old approval","message":"Stale prompt"}}'
        fi
        exec 1>&-
        attempts=0
        until [ -e "$dir/second-ready" ] || [ "$attempts" -ge 300 ]; do
            attempts=$((attempts + 1))
            sleep .01
        done
        printf 'Error: retired SSH generation\n' >&2
        : > "$dir/first-exited"
        exit 0
    fi
done
if [ "$host" = worktrees ] && [ "$kind" = source ]; then
    printf '%s\n' '{"jsonrpc":"2.0","method":"run.status","params":{"run_id":"retired-source","status":"running"}}'
    : > "$dir/source-closed"
fi
"#;

struct Fixture {
    root: PathBuf,
    config: SshExecConfig,
}

impl Fixture {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "codelia-tui-fake-ssh-{}-{stamp}-{id}",
            std::process::id()
        ));
        fs::create_dir(&root).unwrap();
        let binary = root.join("ssh");
        fs::write(
            &binary,
            FAKE_SSH.replace("PROTOCOL_VERSION", protocol::PROTOCOL_VERSION),
        )
        .unwrap();
        fs::set_permissions(&binary, fs::Permissions::from_mode(0o700)).unwrap();
        let config = SshExecConfig {
            binary,
            sandbox_mode: Some("readonly".into()),
            ..SshExecConfig::default()
        };
        Self { root, config }
    }

    fn start(&self, name: &str, resume: ResumeMode) -> (AppState, RuntimeHost, RemoteStartup) {
        self.start_at(name, SOURCE, resume)
    }

    fn start_at(
        &self,
        name: &str,
        cwd: &str,
        resume: ResumeMode,
    ) -> (AppState, RuntimeHost, RemoteStartup) {
        let mut app = AppState {
            active_checkout_root: self.root.clone(),
            terminal_uses_alternate_screen: true,
            remote: Some(RemoteConnection::new(RemoteTarget {
                host: name.into(),
                cwd: cwd.into(),
            })),
            ..AppState::default()
        };
        let mut runtime = RuntimeHost::remote(self.config.clone(), Arc::new(|| {}));
        let mut remote = RemoteStartup::new(resume);
        remote.connect(&mut app, &mut runtime, Instant::now());
        (app, runtime, remote)
    }

    fn trace(&self) -> Vec<String> {
        fs::read_to_string(self.root.join("trace"))
            .unwrap()
            .lines()
            .map(str::to_owned)
            .collect()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

struct RemoteIo<'a> {
    inner: TestIo,
    terminal_event: &'a mut dyn FnMut(&str) -> Option<Event>,
    deadline: Instant,
}

impl LoopIo<TestBackend> for RemoteIo<'_> {
    fn poll_event(&mut self, _: &mut TestTerminal, _: Duration) -> io::Result<Option<Event>> {
        assert!(
            Instant::now() < self.deadline,
            "remote fixture stalled; frames: {:?}",
            self.inner.frames.iter().rev().take(2).collect::<Vec<_>>()
        );
        let frame = self.inner.frames.last().map_or("", String::as_str);
        let event = (self.terminal_event)(frame);
        if event.is_none() {
            thread::sleep(Duration::from_millis(5));
        }
        Ok(event)
    }

    fn now(&self) -> Instant {
        Instant::now()
    }

    fn execute(
        &mut self,
        terminal: &mut TestTerminal,
        app: &mut AppState,
        effect: Effect,
    ) -> Option<LocalMsg> {
        self.inner.execute(terminal, app, effect)
    }

    fn synchronized_draw(
        &mut self,
        terminal: &mut TestTerminal,
        draw: impl FnOnce(&mut TestTerminal) -> Result<DrawOutcome, Infallible>,
    ) -> Result<DrawOutcome, Infallible> {
        self.inner.synchronized_draw(terminal, draw)
    }

    fn synchronized_inline_rebuild_and_draw(
        &mut self,
        _: &mut TestTerminal,
        _: &mut AppState,
        _: u16,
    ) -> Result<DrawOutcome, Infallible> {
        unreachable!("test uses alternate screen")
    }
}

fn run_remote(
    app: &mut AppState,
    runtime: &mut RuntimeHost,
    remote: RemoteStartup,
    terminal_event: &mut dyn FnMut(&str) -> Option<Event>,
) {
    let mut terminal = Terminal::new(TestBackend::new(170, 28)).unwrap();
    let mut io = RemoteIo {
        inner: TestIo::new([]),
        terminal_event,
        deadline: Instant::now() + Duration::from_secs(5),
    };
    run_loop(
        app,
        &mut terminal,
        ResolvedTerminalMode::Alternate,
        &mut LoopRuntime::Host(runtime, Some(remote)),
        &mut None,
        &mut io,
    )
    .unwrap();
}

#[test]
fn ssh_startup_disconnect_reports_version_command_and_auth_errors() {
    for (host, expected) in [
        ("skew", "SSH protocol version mismatch"),
        ("missing", "before initialize"),
        ("denied", "SSH authentication failed"),
        (
            "bad-directory",
            "open /srv/repo: Permission denied (os error 13)",
        ),
    ] {
        let fixture = Fixture::new();
        let (mut app, mut runtime, remote) = fixture.start(host, ResumeMode::None);
        app.input.set_from("keep this draft");
        run_remote(&mut app, &mut runtime, remote, &mut |frame| {
            frame.contains("SSH disconnected ·").then(ctrl_c)
        });
        let ConnectionState::Disconnected { reason } = &app.remote.as_ref().unwrap().state else {
            panic!("expected a disconnected SSH session");
        };
        assert!(reason.contains(expected), "{host}: {reason}");
        if host == "skew" {
            assert!(reason.contains("Upgrade Codelia on the remote host"));
        } else if host == "missing" {
            assert!(
                reason.contains("Install Codelia")
                    || reason.contains("verify Codelia is installed")
            );
        }
        if host == "bad-directory" {
            assert!(!reason.contains("SSH authentication failed"));
            assert!(!reason.contains("old line"));
            assert!(reason.contains("SSH startup stderr:\n\nrecent line 4"));
            assert!(reason.ends_with("open /srv/repo: Permission denied (os error 13)  "));
            assert_eq!(
                reason
                    .lines()
                    .skip_while(|line| *line != "SSH startup stderr:")
                    .count(),
                6
            );
        }
        assert_eq!(app.input.current(), "keep this draft");
        assert_eq!(
            fixture.trace().len(),
            2,
            "only initialize reached the failed generation"
        );
        runtime.shutdown().unwrap();
    }
}

#[test]
fn ssh_reconnect_preserves_draft_rebinds_and_ignores_the_retired_generation() {
    let fixture = Fixture::new();
    let (mut app, mut runtime, remote) =
        fixture.start("disconnect", ResumeMode::Id("saved-session".into()));
    app.input.set_from("unsent composer draft");
    app.input.move_left();
    let cursor = app.input.cursor;
    let mut stage = 0;
    let mut settled_since = None;
    run_remote(&mut app, &mut runtime, remote, &mut |frame| match stage {
        0 if frame.contains("SSH disconnected ·") => {
            assert!(frame.contains("sandbox: unconfirmed"));
            stage = 1;
            Some(key(KeyCode::Enter))
        }
        1 => {
            stage = 2;
            Some(key(KeyCode::F(5)))
        }
        2 if frame.contains("SSH connected ·")
            && frame.contains("sandbox: readonly (configured)")
            && fixture.root.join("first-exited").is_file() =>
        {
            let since = settled_since.get_or_insert_with(Instant::now);
            (since.elapsed() >= Duration::from_millis(40)).then(ctrl_c)
        }
        _ => None,
    });
    assert!(matches!(
        app.remote.as_ref().unwrap().state,
        ConnectionState::Connected { generation: 1 }
    ));
    assert_eq!(app.input.current(), "unsent composer draft");
    assert_eq!(app.input.cursor, cursor);
    assert!(app.overlays.runtime_dialogs.confirm.is_none());
    assert!(app.runtime_info.active_run_id.is_none());
    assert!(app.run_status.is_none());
    assert!(!app.runtime_info.supports_shell_tasks);
    assert_eq!(app.remote.as_ref().unwrap().reconnect_attempt, 1);
    assert_eq!(
        app.runtime_info.session_id.as_deref(),
        Some("saved-session")
    );
    assert!(app.log.iter().any(|line| line
        .plain_text()
        .contains("The run outcome could not be confirmed.")));
    assert!(app.log.iter().any(|line| line
        .plain_text()
        .contains("previous SSH runtime may still be shutting down")));
    assert!(!app
        .log
        .iter()
        .any(|line| line.plain_text().contains("retired SSH generation")));
    let trace = fixture.trace();
    assert_eq!(
        &trace[1..7],
        [
            "first:initialize",
            "first:worktree.list",
            "first:sandbox.get",
            "first:session.open",
            "first:session.history",
            "first:model.list",
        ]
    );
    let second = trace
        .iter()
        .position(|line| line == "second:initialize")
        .unwrap();
    assert_eq!(
        &trace[second..second + 5],
        [
            "second:initialize",
            "second:worktree.list",
            "second:sandbox.get",
            "second:session.open",
            "second:model.list",
        ]
    );
    assert!(!trace.iter().any(|line| line.ends_with(":run.start")));
    runtime.shutdown().unwrap();
}

#[test]
fn reconnect_slash_is_available_after_ssh_disconnect() {
    let mut app = AppState::default();
    app.remote = Some(RemoteConnection::new(RemoteTarget {
        host: "fixture".into(),
        cwd: SOURCE.into(),
    }));
    app.remote_disconnected("fixture connection closed".into());
    app.input.set_from("/reconnect");
    let mut tx = MockRuntimeTx::default();
    assert!(crate::app::handlers::handle_enter(
        &mut app,
        &mut tx,
        &mut Vec::new()
    ));
    assert!(app.remote.as_ref().unwrap().reconnect_requested);
    assert!(tx.sent.is_empty());
}

#[test]
fn reconnect_retires_a_connected_generation_with_a_stalled_write() {
    for shortcut in [false, true] {
        let fixture = Fixture::new();
        let (mut app, mut runtime, remote) =
            fixture.start_at("half-open", ".", ResumeMode::Id("saved-session".into()));
        // One frame exceeds the stdin pipe capacity while the fixture stops reading.
        let prompt = "x".repeat(128 * 1024);
        app.input.set_from(&prompt);
        let mut stage = 0;
        let mut submitted_at = None;
        run_remote(&mut app, &mut runtime, remote, &mut |frame| match stage {
            0 if frame.contains("SSH connected ·") && fixture.root.join("stalled").is_file() => {
                assert!(frame.contains("ssh:half-open:/codelia-fixture-remote/source"));
                stage = 1;
                submitted_at = Some(Instant::now());
                Some(key(KeyCode::Enter))
            }
            1 if submitted_at.unwrap().elapsed() >= Duration::from_millis(40) => {
                stage = 2;
                let text = if shortcut {
                    "unsent draft"
                } else {
                    "/reconnect"
                };
                Some(Event::Paste(text.into()))
            }
            2 => {
                stage = 3;
                Some(key(if shortcut {
                    KeyCode::F(5)
                } else {
                    KeyCode::Enter
                }))
            }
            3 if frame.contains("SSH connected ·")
                && frame.contains("sandbox: readonly (configured)")
                && fixture.root.join("second-ready").is_file() =>
            {
                Some(ctrl_c())
            }
            _ => None,
        });
        let connection = app.remote.as_ref().unwrap();
        assert_eq!(
            connection.state,
            ConnectionState::Connected { generation: 1 }
        );
        assert_eq!(connection.target.cwd, ".");
        assert_eq!(connection.workspace_root.as_deref(), Some(SOURCE));
        assert_eq!(
            connection.bound_session_id.as_deref(),
            Some("saved-session")
        );
        assert_eq!(
            app.input.current(),
            if shortcut { "unsent draft" } else { "" }
        );
        let paused = app.pending_prompt_queue.front().unwrap();
        assert_eq!(paused.user_text, prompt);
        assert_eq!(
            paused.dispatch_attempts,
            crate::app::PROMPT_DISPATCH_MAX_ATTEMPTS
        );
        assert!(!app.is_running());
        let trace = fixture.trace();
        assert_eq!(
            trace
                .iter()
                .filter(|line| line.starts_with("start:") && line.contains(r#""cwd":".""#))
                .count(),
            2
        );
        assert!(!trace.iter().any(|line| line.ends_with(":run.start")));
        assert!(trace.iter().any(|line| line == "second:session.open"));
        app.runtime_info.supports_shell_exec = true;
        app.input.set_from("!pwd");
        let mut tx = MockRuntimeTx::default();
        assert!(crate::app::handlers::handle_enter(
            &mut app,
            &mut tx,
            &mut Vec::new()
        ));
        assert_eq!(tx.sent[0]["method"], "shell.exec");
        assert!(app
            .log
            .last()
            .unwrap()
            .plain_text()
            .contains("bang exec started on ssh:half-open:/codelia-fixture-remote/source:"));
        runtime.shutdown().unwrap();
    }
}

#[test]
fn ssh_startup_explains_the_posix_workspace_requirement() {
    let fixture = Fixture::new();
    let (mut app, mut runtime, remote) = fixture.start("windows-path", ResumeMode::None);
    run_remote(&mut app, &mut runtime, remote, &mut |frame| {
        frame.contains("SSH disconnected ·").then(ctrl_c)
    });
    let connection = app.remote.as_ref().unwrap();
    let ConnectionState::Disconnected { reason } = &connection.state else {
        panic!("expected workspace verification to fail");
    };
    assert!(reason.contains("requires an absolute POSIX path starting with '/'"));
    assert!(connection.workspace_root.is_none());
    runtime.shutdown().unwrap();
}

fn checkout(path: &str) -> WorktreeEntry {
    serde_json::from_value(json!({
        "path":path, "head_sha":null, "branch":"feature", "detached":false,
        "is_main":false, "is_current":false, "managed":true, "active":false,
        "pid":null, "locked":false, "prunable":false, "dirty":false, "base_sha":null,
        "created_branch":null,
    }))
    .unwrap()
}

#[test]
fn remote_worktree_open_preflights_verifies_and_promotes_or_rolls_back() {
    for target in [FEATURE, WRONG] {
        let fixture = Fixture::new();
        let (mut app, mut runtime, mut remote) = fixture.start("worktrees", ResumeMode::None);
        let deadline = Instant::now() + Duration::from_secs(3);
        while !app.runtime_ready() {
            let (rx, tx) = runtime.active_parts();
            drain_runtime_messages(&mut app, rx, tx, |app, msg, tx| {
                remote.handle_message(app, msg, tx, Instant::now())
            });
            assert!(Instant::now() < deadline, "SSH initialize stalled");
            thread::sleep(Duration::from_millis(5));
        }
        let original_pid = runtime.child_pid();
        assert!(app
            .remote
            .as_ref()
            .unwrap()
            .status_label()
            .contains("workspace-write (applied), readonly (configured)"));
        app.worktree_open = WorktreeOpenState::Requested {
            entry: Box::new(checkout(target)),
            primary_root: Some(SOURCE.into()),
        };
        assert!(worktree_switch::poll(&mut app, &mut runtime, None, false).is_none());
        let preflight_id = runtime.preflight_id().unwrap().to_owned();
        let preflight = loop {
            let (rx, tx) = runtime.active_parts();
            let line = rx.recv_timeout(Duration::from_secs(3)).unwrap();
            let message = match parse_runtime_output(&line) {
                RuntimeMsg::RpcResponse(response) if response.id == preflight_id => break response,
                message => message,
            };
            crate::app::handlers::runtime_response::apply_runtime_msg(&mut app, message, tx);
        };
        let mut promotion = worktree_switch::poll(&mut app, &mut runtime, Some(preflight), false);
        while promotion.is_none() && app.worktree_open.input_locked() {
            assert!(
                Instant::now() < deadline,
                "SSH worktree verification stalled"
            );
            thread::sleep(Duration::from_millis(5));
            promotion = worktree_switch::poll(&mut app, &mut runtime, None, false);
        }
        if target == FEATURE {
            let promotion = promotion.expect("candidate verified");
            assert_ne!(runtime.child_pid(), original_pid);
            let mut next = worktree_switch::build_promoted_app(&mut app, &mut runtime, &promotion);
            assert_eq!(next.active_checkout_root, fixture.root);
            assert_eq!(next.remote.as_ref().unwrap().target.cwd, FEATURE);
            while !fixture.root.join("source-closed").is_file() {
                assert!(Instant::now() < deadline, "source stdin was not retired");
                thread::sleep(Duration::from_millis(5));
            }
            let (rx, tx) = runtime.active_parts();
            while !next
                .remote
                .as_ref()
                .unwrap()
                .status_label()
                .contains("workspace-write (applied)")
            {
                assert!(Instant::now() < deadline, "remote sandbox.get stalled");
                let line = rx.recv_timeout(Duration::from_secs(2)).unwrap();
                crate::app::handlers::runtime_response::apply_runtime_msg(
                    &mut next,
                    parse_runtime_output(&line),
                    tx,
                );
            }
            drain_runtime_messages(
                &mut next,
                rx,
                tx,
                crate::app::handlers::runtime_response::apply_runtime_msg,
            );
            assert!(next.runtime_info.active_run_id.is_none());
        } else {
            assert!(promotion.is_none());
            assert_eq!(runtime.child_pid(), original_pid);
            assert_eq!(app.remote.as_ref().unwrap().target.cwd, SOURCE);
            assert!(app
                .log
                .iter()
                .any(|line| line.plain_text().contains("different workspace root")));
        }
        let trace = fixture.trace();
        let preflight = trace
            .iter()
            .position(|line| line == "source:task.list")
            .unwrap();
        let startup = &trace[preflight + 1];
        assert!(startup.starts_with("start:"));
        let envelope: Value = serde_json::from_str(&startup["start:".len()..]).unwrap();
        assert_eq!(envelope["cwd"], target);
        assert_eq!(envelope["sandbox_mode"], "readonly");
        let kind = if target == FEATURE {
            "feature"
        } else {
            "wrong"
        };
        assert_eq!(trace[preflight + 2], format!("{kind}:initialize"));
        assert_eq!(trace[preflight + 3], format!("{kind}:worktree.list"));
        runtime.shutdown().unwrap();
    }
}

#[test]
fn ssh_reconnect_rejects_a_different_root_before_session_rebind() {
    let fixture = Fixture::new();
    let (mut app, mut runtime, remote) =
        fixture.start("mismatch", ResumeMode::Id("saved-session".into()));
    assert_eq!(
        app.remote.as_ref().unwrap().state,
        ConnectionState::Handshaking
    );
    // Keep a prompt queued on the first connection. It would be eligible once
    // the interrupted run is cleared, if reconnect were to release the queue.
    app.update_run_status("running".into());
    app.pending_prompt_queue
        .push_back(crate::app::PendingPromptRun {
            seq: 1,
            queue_id: "q1".into(),
            queued_at: Instant::now(),
            preview: "queued prompt".into(),
            user_text: "queued prompt".into(),
            display_text: "queued prompt".into(),
            image_descriptions: vec![],
            input_payload: json!({"type":"text","text":"queued prompt"}),
            files: Default::default(),
            attachment_count: 0,
            shell_result_count: 0,
            dispatch_attempts: 0,
        });
    let mut retries = 0;
    run_remote(&mut app, &mut runtime, remote, &mut |frame| {
        if !frame.contains("SSH disconnected ·") {
            return None;
        }
        if retries == 0 || (retries == 1 && frame.contains("different workspace root")) {
            retries += 1;
            Some(key(KeyCode::F(5)))
        } else {
            frame.contains("different workspace root").then(ctrl_c)
        }
    });
    let connection = app.remote.as_ref().unwrap();
    assert_eq!(connection.workspace_root.as_deref(), Some(SOURCE));
    assert_eq!(
        connection.bound_session_id.as_deref(),
        Some("saved-session")
    );
    assert!(!app.runtime_ready());
    assert!(runtime.active_pid().is_none());
    let trace = fixture.trace();
    assert!(trace.iter().any(|line| line == "first:session.open"));
    assert_eq!(
        trace
            .iter()
            .filter(|line| *line == "second:worktree.list")
            .count(),
        2
    );
    assert!(!trace.iter().any(|line| line == "second:session.open"));
    assert!(!trace.iter().any(|line| line == "second:run.start"));
    runtime.shutdown().unwrap();
}

#[test]
fn missing_initial_resume_is_cleared_but_a_missing_bound_session_is_rejected() {
    for (target, bound) in [("missing-session", false), ("lost-session", true)] {
        let fixture = Fixture::new();
        let (mut app, mut runtime, remote) =
            fixture.start(target, ResumeMode::Id("saved-session".into()));
        let mut retried = false;
        run_remote(&mut app, &mut runtime, remote, &mut |frame| {
            if !retried && frame.contains("SSH disconnected ·") {
                retried = true;
                return Some(key(KeyCode::F(5)));
            }
            if retried {
                let settled = if bound {
                    frame.contains("could not rebind the saved session")
                } else {
                    frame.contains("SSH connected ·")
                };
                return settled.then(ctrl_c);
            }
            None
        });
        assert_eq!(app.runtime_ready(), !bound);
        assert_eq!(
            app.runtime_info.session_id.as_deref(),
            bound.then_some("saved-session")
        );
        if !bound {
            assert!(app
                .log
                .iter()
                .any(|line| line.plain_text().contains("Continuing without a session")));
        }
        let trace = fixture.trace();
        assert_eq!(
            trace.iter().any(|line| line == "second:session.open"),
            bound
        );
        runtime.shutdown().unwrap();
    }
}

#[test]
fn ssh_run_start_and_terminal_status_refresh_the_sandbox_badge() {
    let fixture = Fixture::new();
    let (mut app, mut runtime, remote) = fixture.start("sandbox-refresh", ResumeMode::None);
    app.input.set_from("Start a run");
    let mut submitted = false;
    run_remote(&mut app, &mut runtime, remote, &mut |frame| {
        if !submitted && frame.contains("readonly (configured)") {
            submitted = true;
            return Some(key(KeyCode::Enter));
        }
        if submitted && frame.contains("workspace-write (applied)") {
            let refreshed = fixture
                .trace()
                .iter()
                .filter(|line| *line == "source:sandbox.get")
                .count();
            return (refreshed == 3).then(ctrl_c);
        }
        None
    });
    assert_eq!(app.run_status.as_deref(), Some("completed"));
    let trace = fixture.trace();
    assert_eq!(
        trace
            .iter()
            .filter(|line| line.ends_with(":sandbox.get") || line.ends_with(":run.start"))
            .map(String::as_str)
            .collect::<Vec<_>>(),
        [
            "source:sandbox.get",
            "source:run.start",
            "source:sandbox.get",
            "source:sandbox.get"
        ]
    );
    runtime.shutdown().unwrap();
}

#[test]
fn remote_worktree_open_rejects_dot_components_in_either_path() {
    use crate::app::runtime::host::WorktreeOpenTarget;

    let clean = checkout(FEATURE);
    for dotted in ["/workspace/./feature", "/workspace/../feature"] {
        assert!(WorktreeOpenTarget::from_entry(&checkout(dotted), Some(SOURCE), true).is_err());
        assert!(WorktreeOpenTarget::from_entry(&clean, Some(dotted), true).is_err());
    }
}
