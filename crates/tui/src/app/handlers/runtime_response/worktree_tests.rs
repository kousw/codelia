use crate::app::handlers::{handle_enter, runtime_response::apply_runtime_msg};
use crate::app::runtime::{parse_runtime_output, MockRuntimeTx};
use crate::app::{AppState, LocalPanel, PendingRpc, PendingRpcSlot};
use crate::event_loop::input::{handle_non_main_key, handle_paste};
use crossterm::event::{KeyCode, KeyModifiers};
use serde_json::{json, Value};

fn command(app: &mut AppState, tx: &mut MockRuntimeTx, input: &str) {
    app.input.set_from(input);
    assert!(handle_enter(app, tx, &mut Vec::new()));
}

fn key(app: &mut AppState, tx: &mut MockRuntimeTx, code: KeyCode) {
    assert_eq!(
        handle_non_main_key(app, code, KeyModifiers::NONE, tx, &mut Vec::new()),
        Some(true)
    );
}

fn apply(app: &mut AppState, tx: &mut MockRuntimeTx, msg: Value) {
    assert!(apply_runtime_msg(
        app,
        parse_runtime_output(&msg.to_string()),
        tx
    ));
}

fn respond(app: &mut AppState, tx: &mut MockRuntimeTx, result: Value) {
    let id = tx.sent.last().unwrap()["id"].clone();
    apply(
        app,
        tx,
        json!({"jsonrpc": "2.0", "id": id, "result": result}),
    );
}

fn assert_request(tx: &MockRuntimeTx, method: &str, params: Value) {
    let request = tx.sent.last().unwrap();
    assert_eq!(request["method"], method);
    assert_eq!(request["params"], params);
}

fn app_with_worktrees() -> AppState {
    let mut app = AppState::default();
    app.runtime_info.supports_worktree_management = true;
    app
}

fn entry() -> Value {
    json!({
        "path": "/remote/worktrees/feature name",
        "head_sha": "head-sha",
        "base_sha": "base-sha",
        "branch": "feature",
        "created_branch": "feature-original",
        "detached": false,
        "is_main": false,
        "is_current": false,
        "managed": true,
        "active": false,
        "pid": null,
        "locked": false,
        "prunable": false,
        "dirty": false
    })
}

fn respond_list(app: &mut AppState, tx: &mut MockRuntimeTx, worktrees: Vec<Value>) {
    respond(
        app,
        tx,
        json!({"worktrees": worktrees, "current_workspace_root": "/remote/repo"}),
    );
}

fn log(app: &AppState) -> String {
    app.log
        .iter()
        .map(|line| line.plain_text())
        .collect::<Vec<_>>()
        .join("\n")
}

#[test]
fn worktree_slash_dispatches_typed_rpcs() {
    let cases = [
        ("/worktree", "worktree.list", json!({})),
        ("/worktree list", "worktree.list", json!({})),
        ("/worktree create", "worktree.create", json!({})),
        (
            "/worktree create --detach feature --base origin/main",
            "worktree.create",
            json!({"name": "feature", "detach": true, "base_ref": "origin/main"}),
        ),
        (
            "/worktree remove '/remote/worktrees/feature name'",
            "worktree.remove",
            json!({"target": "/remote/worktrees/feature name", "force": false}),
        ),
        (
            "/worktree remove feature --force",
            "worktree.remove",
            json!({"target": "feature", "force": true}),
        ),
        ("/worktree prune", "worktree.prune", json!({})),
    ];
    for (input, method, params) in cases {
        let mut app = app_with_worktrees();
        let mut tx = MockRuntimeTx::default();
        command(&mut app, &mut tx, input);
        assert_request(&tx, method, params);
        assert_eq!(tx.sent.len(), 1);
    }
}

#[test]
fn worktree_rejects_invalid_syntax_and_unavailable_runtime() {
    let mut app = app_with_worktrees();
    let mut tx = MockRuntimeTx::default();
    for input in [
        "/worktree list extra",
        "/worktree create one two",
        "/worktree create --base --detach",
        "/worktree create --detach --detach",
        "/worktree create --base first --base second",
        "/worktree create 'unclosed",
        "/worktree remove",
        "/worktree remove --force",
        "/worktree remove name --bad",
        "/worktree prune extra",
    ] {
        command(&mut app, &mut tx, input);
        assert!(
            app.log
                .last()
                .unwrap()
                .plain_text()
                .contains("usage: /worktree"),
            "{input}"
        );
    }
    app.runtime_info.supports_worktree_management = false;
    command(&mut app, &mut tx, "/worktree");
    assert!(log(&app).contains("Worktree management is unavailable"));
    assert!(tx.sent.is_empty());
}

#[test]
fn worktree_rpc_send_failures_release_the_pending_slot() {
    for (input, slot) in [
        ("/worktree", PendingRpcSlot::WorktreeList),
        ("/worktree create", PendingRpcSlot::WorktreeCreate),
        ("/worktree remove name", PendingRpcSlot::WorktreeRemove),
        ("/worktree prune", PendingRpcSlot::WorktreePrune),
    ] {
        let mut app = app_with_worktrees();
        let mut tx = MockRuntimeTx::default();
        tx.fail_next = Some(std::io::ErrorKind::BrokenPipe);
        command(&mut app, &mut tx, input);
        assert!(!app.rpc_pending.has_slot(slot), "{input}");
        assert!(log(&app).contains("Send worktree request"));
        assert!(tx.sent.is_empty());
        command(&mut app, &mut tx, input);
        assert!(app.rpc_pending.has_slot(slot));
        command(&mut app, &mut tx, "/worktree prune");
        assert_eq!(tx.sent.len(), 1);
    }
}

#[test]
fn worktree_inspect_only_for_main_current_unmanaged_and_locked() {
    for (field, value) in [
        ("is_main", json!(true)),
        ("is_current", json!(true)),
        ("managed", json!(false)),
        ("locked", json!(true)),
    ] {
        let mut app = app_with_worktrees();
        let mut tx = MockRuntimeTx::default();
        let mut worktree = entry();
        worktree[field] = value;
        worktree["pid"] = json!(123);
        worktree["dirty"] = json!(true);
        worktree["prunable"] = json!(true);
        worktree["lock_reason"] = json!("maintenance");
        command(&mut app, &mut tx, "/worktree");
        respond_list(&mut app, &mut tx, vec![worktree]);
        key(&mut app, &mut tx, KeyCode::Enter);
        key(&mut app, &mut tx, KeyCode::Down);
        key(&mut app, &mut tx, KeyCode::Enter);
        assert!(matches!(
            app.overlays.local_panel,
            Some(LocalPanel::WorktreeList(_))
        ));
        let rendered = log(&app);
        for fragment in [
            "/remote/worktrees/feature name",
            "feature-original",
            "head-sha",
            "base-sha",
            "123",
            "Dirty: yes",
            "Prunable: true",
        ] {
            assert!(rendered.contains(fragment), "{rendered}");
        }
        if field == "locked" {
            assert!(rendered.contains("Locked: maintenance"));
        }
        assert_eq!(tx.sent.len(), 1);
    }
}

#[test]
fn worktree_remove_and_force_remove_refresh_the_panel() {
    for (option, force) in [('3', false), ('4', true)] {
        let mut app = app_with_worktrees();
        let mut tx = MockRuntimeTx::default();
        command(&mut app, &mut tx, "/worktree");
        let mut worktree = entry();
        if force {
            worktree["active"] = json!(true);
            worktree["pid"] = json!(123);
            worktree["dirty"] = json!(true);
        }
        respond_list(&mut app, &mut tx, vec![worktree]);
        key(&mut app, &mut tx, KeyCode::Enter);
        key(&mut app, &mut tx, KeyCode::Esc);
        assert_eq!(tx.sent.len(), 1);
        key(&mut app, &mut tx, KeyCode::Enter);
        key(&mut app, &mut tx, KeyCode::Char(option));
        key(&mut app, &mut tx, KeyCode::Enter);
        if force {
            assert_eq!(tx.sent.len(), 1);
            key(&mut app, &mut tx, KeyCode::Enter);
            key(&mut app, &mut tx, KeyCode::Esc);
            assert_eq!(
                handle_non_main_key(
                    &mut app,
                    KeyCode::Char('y'),
                    KeyModifiers::NONE,
                    &mut tx,
                    &mut Vec::new()
                ),
                Some(false)
            );
            assert_eq!(tx.sent.len(), 1);
            key(&mut app, &mut tx, KeyCode::Enter);
            key(&mut app, &mut tx, KeyCode::Char('y'));
        }
        assert_request(
            &tx,
            "worktree.remove",
            json!({"target": "/remote/worktrees/feature name", "force": force}),
        );
        respond(
            &mut app,
            &mut tx,
            json!({"removed_path": "/remote/worktrees/feature name", "deleted_branch": "feature"}),
        );
        assert_request(&tx, "worktree.list", json!({}));
        respond_list(&mut app, &mut tx, vec![]);
        assert!(
            matches!(app.overlays.local_panel, Some(LocalPanel::WorktreeList(ref panel)) if panel.worktrees.is_empty())
        );
        assert!(log(&app).contains("Deleted branch feature"));
    }
}

#[test]
fn worktree_name_prompt_and_prune_refresh_the_panel() {
    for (name, params) in [("", json!({})), ("new-topic", json!({"name":"new-topic"}))] {
        let mut app = app_with_worktrees();
        let mut tx = MockRuntimeTx::default();
        command(&mut app, &mut tx, "/worktree");
        respond_list(&mut app, &mut tx, vec![]);
        key(&mut app, &mut tx, KeyCode::Enter);
        assert!(matches!(
            app.overlays.local_panel,
            Some(LocalPanel::WorktreeNamePrompt(_))
        ));
        key(&mut app, &mut tx, KeyCode::Esc);
        assert_eq!(tx.sent.len(), 1);
        key(&mut app, &mut tx, KeyCode::Enter);
        if !name.is_empty() {
            assert!(handle_paste(&mut app, name, false));
            assert!(app.input.current().is_empty());
        }
        key(&mut app, &mut tx, KeyCode::Enter);
        assert_request(&tx, "worktree.create", params);
        respond(
            &mut app,
            &mut tx,
            json!({
                "worktree": entry(),
                "base_sha": "base-sha",
                "copied_files": ["settings.toml"],
                "skipped_files": [{"path": "example", "reason": "missing"}],
                "setup_command": {"command": "setup", "status": "completed", "exit_code": 0}
            }),
        );
        assert_request(&tx, "worktree.list", json!({}));
        assert!(log(&app).contains("Copied 1 file(s), skipped 1."));
        assert!(log(&app).contains("Worktree setup completed (exit 0)."));
        respond_list(&mut app, &mut tx, vec![entry()]);
        key(&mut app, &mut tx, KeyCode::PageDown);
        key(&mut app, &mut tx, KeyCode::Enter);
        assert_request(&tx, "worktree.prune", json!({}));
        respond(
            &mut app,
            &mut tx,
            json!({
                "pruned_state_count": 1,
                "cleared_pid_count": 2,
                "removed_empty_containers": 3
            }),
        );
        assert_request(&tx, "worktree.list", json!({}));
        assert!(log(&app).contains("cleared 2 stale PID(s), removed 3 empty container(s)"));
    }
}

#[test]
fn worktree_errors_use_structured_reasons() {
    for (input, reason, message) in [
        ("/worktree", "not_git_repo", "outside a Git repository"),
        (
            "/worktree remove example",
            "dirty_worktree",
            "has local changes",
        ),
        (
            "/worktree remove example --force",
            "active_worktree",
            "in use by an active process",
        ),
        (
            "/worktree remove example",
            "ambiguous_worktree_target",
            "Use an exact target: example-0123456789abcdef, example-fedcba9876543210.",
        ),
        ("/worktree prune", "worktree_state_busy", "worktree is busy"),
        (
            "/worktree create",
            "unknown_wire_reason",
            "runtime rejected",
        ),
    ] {
        let mut app = app_with_worktrees();
        let mut tx = MockRuntimeTx::default();
        command(&mut app, &mut tx, input);
        let id = tx.sent[0]["id"].clone();
        apply(
            &mut app,
            &mut tx,
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": {"code": -32602, "message": "opaque error", "data": {
                    "reason": reason,
                    "matching_targets": ["example-0123456789abcdef", "example-fedcba9876543210"]
                }}
            }),
        );
        let rendered = log(&app);
        assert!(rendered.contains(message), "{rendered}");
        assert!(!rendered.contains("opaque error") && !rendered.contains(reason));
        assert!(app.overlays.local_panel.is_none());
        assert_eq!(tx.sent.len(), 1);
    }
}

#[test]
fn worktree_panel_preserves_runtime_prompt_and_can_dismiss_a_pending_refresh() {
    let mut app = app_with_worktrees();
    let mut tx = MockRuntimeTx::default();
    command(&mut app, &mut tx, "/worktree");
    apply(
        &mut app,
        &mut tx,
        json!({
            "jsonrpc": "2.0",
            "id": "prompt",
            "method": "ui.prompt.request",
            "params": {"title": "Runtime prompt", "message": "Input"}
        }),
    );
    respond_list(&mut app, &mut tx, vec![]);
    assert!(app.overlays.runtime_dialogs.prompt.is_some());
    key(&mut app, &mut tx, KeyCode::Esc);
    assert_eq!(tx.sent.last().unwrap()["id"], "prompt");
    key(&mut app, &mut tx, KeyCode::Down);
    key(&mut app, &mut tx, KeyCode::Enter);
    respond(
        &mut app,
        &mut tx,
        json!({
            "pruned_state_count": 0, "cleared_pid_count": 0, "removed_empty_containers": 0
        }),
    );
    assert_request(&tx, "worktree.list", json!({}));
    key(&mut app, &mut tx, KeyCode::Esc);
    let refresh_id = tx.sent.last().unwrap()["id"].clone();
    let late = json!({"jsonrpc":"2.0", "id":refresh_id, "result":{"worktrees":[], "current_workspace_root":"/remote/repo"}});
    apply_runtime_msg(&mut app, parse_runtime_output(&late.to_string()), &mut tx);
    assert!(app.overlays.local_panel.is_none());
}

#[test]
fn default_open_action_requests_even_active_targets_and_keeps_disabled_picker_open() {
    use crate::app::state::worktree::{WorktreeOpenAvailability, WorktreeOpenState};

    for (available, is_main) in [(true, false), (true, true), (false, false)] {
        let mut app = app_with_worktrees();
        let mut tx = MockRuntimeTx::default();
        if !available {
            app.worktree_open_availability = WorktreeOpenAvailability::Disabled("Fixed root.");
        }
        command(&mut app, &mut tx, "/worktree");
        let mut worktree = entry();
        worktree["active"] = json!(true);
        worktree["is_main"] = json!(is_main);
        worktree["managed"] = json!(!is_main);
        respond_list(&mut app, &mut tx, vec![worktree]);
        key(&mut app, &mut tx, KeyCode::Enter);
        key(&mut app, &mut tx, KeyCode::Enter);
        if available {
            assert!(matches!(
                app.worktree_open,
                WorktreeOpenState::Requested { ref entry, .. } if entry.active
            ));
            assert!(matches!(
                app.overlays.local_panel,
                Some(LocalPanel::WorktreeList(_))
            ));
        } else {
            assert!(matches!(app.worktree_open, WorktreeOpenState::Idle));
            assert!(matches!(
                app.overlays.local_panel,
                Some(LocalPanel::WorktreeActionPicker(_))
            ));
            assert!(log(&app).contains("Open unavailable. Fixed root."));
        }
        assert_eq!(tx.sent.len(), 1);
    }
}

#[test]
fn background_checkout_status_allows_picker_and_open_and_preserves_the_picker() {
    use crate::app::state::worktree::WorktreeOpenState;

    let mut app = AppState::default();
    let mut tx = MockRuntimeTx::default();
    app.rpc_pending
        .insert("init".into(), PendingRpc::Initialize { resume_scope: None });
    apply(
        &mut app,
        &mut tx,
        json!({
            "jsonrpc": "2.0",
            "id": "init",
            "result": {
                "protocol_version": "0",
                "server": {"name": "runtime", "version": "test"},
                "server_capabilities": {"supports_worktree_management": true}
            }
        }),
    );
    assert_request(&tx, "worktree.list", json!({}));
    let checkout_id = tx.sent[0]["id"].clone();
    assert!(app.rpc_pending.has_slot(PendingRpcSlot::WorktreeCheckout));

    command(&mut app, &mut tx, "/worktree");
    assert_eq!(tx.sent.len(), 2);
    assert_request(&tx, "worktree.list", json!({}));
    respond_list(&mut app, &mut tx, vec![entry()]);
    key(&mut app, &mut tx, KeyCode::Enter);
    key(&mut app, &mut tx, KeyCode::Enter);
    assert!(matches!(
        app.worktree_open,
        WorktreeOpenState::Requested { .. }
    ));
    assert!(app.rpc_pending.has_slot(PendingRpcSlot::WorktreeCheckout));
    assert!(app.worktree_open_block(false).is_none());

    let mut current = entry();
    current["is_current"] = json!(true);
    let root = current["path"].as_str().unwrap().to_owned();
    apply(
        &mut app,
        &mut tx,
        json!({
            "jsonrpc": "2.0",
            "id": checkout_id,
            "result": {"worktrees": [current], "current_workspace_root": root}
        }),
    );
    assert!(!app.rpc_pending.has_slot(PendingRpcSlot::WorktreeCheckout));
    assert_eq!(app.current_checkout.as_ref().unwrap().root, root);
    assert!(app.current_checkout.as_ref().unwrap().visible);
    assert!(
        matches!(app.overlays.local_panel, Some(LocalPanel::WorktreeList(ref list)) if list.worktrees.len() == 1 && !list.worktrees[0].is_current)
    );
}
