#[cfg(unix)]
mod unix_pty_tests {
    use std::io::Write;
    use std::os::unix::process::ExitStatusExt;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    fn helper_bin() -> &'static str {
        env!("CARGO_BIN_EXE_codelia-helper")
    }

    #[test]
    fn allocates_controlling_pty_with_requested_dimensions_and_closes_stdin_cleanly() {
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
                "! test -t 0 && test -t 1 && test -t 2 && ! read -r _ && printf 'git=%s\\n' \"$GIT_TERMINAL_PROMPT\" && echo tty_ok && echo devtty_ok > /dev/tty && stty size < /dev/tty && exit 7",
            ])
            .stdin(Stdio::null())
            .output()
            .expect("spawn codelia-helper pty");

        assert_eq!(output.status.code(), Some(7));
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            stdout.contains("git=0"),
            "expected GIT_TERMINAL_PROMPT=0: {stdout:?}"
        );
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
                "test -t 0 && IFS= read -r line; printf 'REPLY:%s\\n' \"$line\"",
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

    #[test]
    fn escalates_sigterm_to_sigkill_for_stubborn_child_and_propagates_signal() {
        let mut child = Command::new(helper_bin())
            .args([
                "pty",
                "--stdin-closed",
                "--",
                "/bin/sh",
                "-c",
                "trap '' TERM; echo ready; sleep 30",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn stubborn pty helper");

        // Wait until child prints `ready` so the trap is installed.
        let mut stdout = child.stdout.take().expect("stdout pipe");
        let mut buf = [0u8; 64];
        let mut seen = String::new();
        while !seen.contains("ready") {
            let n = std::io::Read::read(&mut stdout, &mut buf).expect("read stdout");
            assert!(n > 0, "unexpected EOF before ready");
            seen.push_str(&String::from_utf8_lossy(&buf[..n]));
        }

        let started = Instant::now();
        unsafe {
            libc::kill(child.id() as libc::pid_t, libc::SIGTERM);
        }
        let status = child.wait().expect("wait stubborn helper");
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "helper did not force-kill stubborn PTY child promptly"
        );
        assert_eq!(status.signal(), Some(libc::SIGKILL));
    }

    #[test]
    fn terminates_continuous_output_stubborn_child_without_starving_signal_loop() {
        let mut child = Command::new(helper_bin())
            .args([
                "pty",
                "--stdin-closed",
                "--",
                "/bin/sh",
                "-c",
                "trap '' TERM; while true; do echo continuous-pty-output-line; done",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn noisy pty helper");

        let mut stdout = child.stdout.take().expect("stdout pipe");
        let mut first = [0u8; 64];
        let n = std::io::Read::read(&mut stdout, &mut first).expect("read first bytes");
        assert!(n > 0);

        // Keep draining stdout on a background thread while signaling SIGTERM.
        let drain_thread = std::thread::spawn(move || {
            let mut sink = [0u8; 8192];
            while let Ok(read) = std::io::Read::read(&mut stdout, &mut sink) {
                if read == 0 {
                    break;
                }
            }
        });

        let started = Instant::now();
        unsafe {
            libc::kill(child.id() as libc::pid_t, libc::SIGTERM);
        }
        let status = child.wait().expect("wait noisy helper");
        let _ = drain_thread.join();
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "continuous PTY output starved SIGTERM/SIGKILL handling"
        );
        assert_eq!(status.signal(), Some(libc::SIGKILL));
    }
}
