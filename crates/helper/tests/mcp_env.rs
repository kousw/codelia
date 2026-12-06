mod common;

use common::{assert_code, helper};

#[test]
fn forwards_env_arguments_and_unread_stdin_and_propagates_exit_status() {
    let script =
        "process.stdout.write(JSON.stringify([process.env.HELPER_TEST_VALUE, process.argv[1]]));
        process.stdout.write(require('node:fs').readFileSync(0)); process.exitCode = 42;";
    let output = helper(
        ["mcp-env", "--", "node", "-e", script, "--", "with spaces"],
        b"{\"HELPER_TEST_VALUE\":\"env value\"}\nnext\0\xff\n",
    );
    assert_code(&output, 42);
    assert_eq!(
        output.stdout,
        b"[\"env value\",\"with spaces\"]next\0\xff\n"
    );
    assert!(output.stderr.is_empty());
}

#[test]
fn rejects_malformed_environment_frames() {
    for invalid in [
        &b"{}"[..],
        b"{oops}\n",
        b"[]\n",
        b"null\n",
        b"{\"VALUE\":1}\n",
        b"{\"\":\"empty name\"}\n",
        b"{\"1BAD\":\"invalid name\"}\n",
        b"{\"BAD-NAME\":\"invalid name\"}\n",
        b"{\"VALUE\":\"\\u0000\"}\n",
        b"{\"VALUE\":\"\xff\"}\n",
    ] {
        assert_code(&helper(["mcp-env", "node", "-e", ""], invalid), 125);
    }
}

#[test]
fn caps_environment_frame_including_its_newline() {
    let mut frame = b"{}".to_vec();
    frame.resize(32 * 1024 - 1, b' ');
    frame.push(b'\n');
    assert_code(&helper(["mcp-env", "node", "-e", ""], &frame), 0);
    frame.insert(2, b' ');
    assert_code(&helper(["mcp-env", "node", "-e", ""], &frame), 125);
}

#[test]
fn reports_executable_launch_failure() {
    assert_code(
        &helper(["mcp-env", "codelia-nonexistent-executable"], b"{}\n"),
        126,
    );
}
