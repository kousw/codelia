#[cfg(unix)]
mod unix_pty_tests {
    use std::io::Write;
    use std::process::{Command, Stdio};

    fn helper_bin() -> &'static str {
        env!("CARGO_BIN_EXE_codelia-helper")
    }

    #[test]
    fn allocates_controlling_pty_with_requested_dimensions_and_propagates_exit_code() {
        let output = Command::new(helper_bin())
            .args([
                "pty",
                "--cols",
                "104",
                "--rows",
                "32",
                "--stdin-closed",
                "--",
                "/bin/sh",
                "-c",
                "test -t 0 && test -t 1 && test -t 2 && echo tty_ok && echo devtty_ok > /dev/tty && stty size && exit 7",
            ])
            .stdin(Stdio::null())
            .output()
            .expect("spawn codelia-helper pty");

        assert_eq!(output.status.code(), Some(7));
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(stdout.contains("tty_ok"), "unexpected stdout: {stdout:?}");
        assert!(
            stdout.contains("devtty_ok"),
            "unexpected stdout: {stdout:?}"
        );
        assert!(
            stdout.contains("32 104"),
            "unexpected stty size: {stdout:?}"
        );
    }

    #[test]
    fn forwards_piped_stdin_and_delivers_eof_cleanly() {
        let mut child = Command::new(helper_bin())
            .args([
                "pty",
                "--cols",
                "80",
                "--rows",
                "24",
                "--",
                "/bin/sh",
                "-c",
                "IFS= read -r line; printf 'REPLY:%s\\n' \"$line\"",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn interactive pty helper");

        {
            let mut stdin = child.stdin.take().expect("piped stdin");
            stdin.write_all(b"hello-pty\n").expect("write stdin");
        }

        let output = child.wait_with_output().expect("wait pty helper");
        assert_eq!(output.status.code(), Some(0));
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            stdout.contains("REPLY:hello-pty"),
            "expected echoed reply in stdout: {stdout:?}"
        );
    }
}
