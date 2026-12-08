use std::ffi::OsString;

const DEFAULT_COLS: u16 = 120;
const DEFAULT_ROWS: u16 = 40;
const MIN_COLS: u16 = 20;
const MAX_COLS: u16 = 500;
const MIN_ROWS: u16 = 5;
const MAX_ROWS: u16 = 200;

struct PtyArgs {
    cols: u16,
    rows: u16,
    stdin_closed: bool,
    executable: OsString,
    args: Vec<OsString>,
}

fn parse_u16_bounded(value: Option<OsString>, min: u16, max: u16) -> Result<u16, String> {
    let raw = value
        .and_then(|v| v.into_string().ok())
        .ok_or_else(|| "missing numeric PTY dimension".to_string())?;
    let parsed: u16 = raw
        .parse()
        .map_err(|_| format!("invalid PTY dimension: {raw}"))?;
    if parsed < min || parsed > max {
        return Err(format!("PTY dimension {parsed} out of range {min}..={max}"));
    }
    Ok(parsed)
}

fn parse_args(mut iter: impl Iterator<Item = OsString>) -> Result<PtyArgs, String> {
    let mut cols = DEFAULT_COLS;
    let mut rows = DEFAULT_ROWS;
    let mut stdin_closed = false;

    while let Some(arg) = iter.next() {
        match arg.to_str() {
            Some("--") => {
                let Some(executable) = iter.next() else {
                    return Err("missing executable after --".to_string());
                };
                return Ok(PtyArgs {
                    cols,
                    rows,
                    stdin_closed,
                    executable,
                    args: iter.collect(),
                });
            }
            Some("--cols") => {
                cols = parse_u16_bounded(iter.next(), MIN_COLS, MAX_COLS)?;
            }
            Some("--rows") => {
                rows = parse_u16_bounded(iter.next(), MIN_ROWS, MAX_ROWS)?;
            }
            Some("--stdin-closed") => {
                stdin_closed = true;
            }
            _ => {
                return Ok(PtyArgs {
                    cols,
                    rows,
                    stdin_closed,
                    executable: arg,
                    args: iter.collect(),
                });
            }
        }
    }

    Err("missing executable for pty".to_string())
}

pub fn run(args: impl Iterator<Item = OsString>) -> u8 {
    let parsed = match parse_args(args) {
        Ok(parsed) => parsed,
        Err(error) => {
            eprintln!("codelia-helper pty: {error}");
            return 125;
        }
    };
    run_platform(parsed)
}

#[cfg(not(unix))]
fn run_platform(_parsed: PtyArgs) -> u8 {
    eprintln!("codelia-helper pty: PTY mode is not supported on this platform");
    125
}

#[cfg(unix)]
fn run_platform(parsed: PtyArgs) -> u8 {
    use std::ffi::{CStr, CString};
    use std::io;
    use std::os::unix::ffi::OsStrExt;
    use std::ptr;
    use std::sync::atomic::{AtomicI32, Ordering};

    static FORWARD_SIGNAL: AtomicI32 = AtomicI32::new(0);

    extern "C" fn handle_signal(sig: libc::c_int) {
        FORWARD_SIGNAL.store(sig, Ordering::Relaxed);
    }

    fn set_nonblocking(fd: libc::c_int) -> io::Result<()> {
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        if flags < 0 {
            return Err(io::Error::last_os_error());
        }
        if unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    fn write_all_fd(fd: libc::c_int, mut buf: &[u8]) -> io::Result<()> {
        while !buf.is_empty() {
            let written = unsafe { libc::write(fd, buf.as_ptr().cast(), buf.len()) };
            if written < 0 {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                if err.kind() == io::ErrorKind::WouldBlock {
                    let mut pfd = libc::pollfd {
                        fd,
                        events: libc::POLLOUT,
                        revents: 0,
                    };
                    let _ = unsafe { libc::poll(&mut pfd, 1, 50) };
                    continue;
                }
                return Err(err);
            }
            buf = &buf[written as usize..];
        }
        Ok(())
    }

    fn drain_master_to_stdout(master: libc::c_int, buf: &mut [u8]) -> bool {
        loop {
            let count = unsafe { libc::read(master, buf.as_mut_ptr().cast(), buf.len()) };
            if count > 0 {
                if write_all_fd(libc::STDOUT_FILENO, &buf[..count as usize]).is_err() {
                    return true;
                }
                continue;
            }
            if count == 0 {
                return true;
            }
            let err = io::Error::last_os_error();
            match err.raw_os_error() {
                Some(libc::EINTR) => continue,
                Some(libc::EAGAIN) => return false,
                // On Linux, reading from a PTY master once all slave descriptors
                // close yields EIO; treat it as clean EOF.
                Some(libc::EIO) => return true,
                _ => return true,
            }
        }
    }

    // Prepare CString argv before fork so the child only invokes async-signal-safe calls.
    let c_exec = match CString::new(parsed.executable.as_bytes()) {
        Ok(value) => value,
        Err(_) => {
            eprintln!("codelia-helper pty: invalid executable path");
            return 125;
        }
    };
    let mut c_args: Vec<CString> = Vec::with_capacity(parsed.args.len() + 1);
    c_args.push(c_exec.clone());
    for arg in &parsed.args {
        match CString::new(arg.as_bytes()) {
            Ok(value) => c_args.push(value),
            Err(_) => {
                eprintln!("codelia-helper pty: NUL byte in argument");
                return 125;
            }
        }
    }
    let mut argv_ptrs: Vec<*const libc::c_char> = c_args.iter().map(|s| s.as_ptr()).collect();
    argv_ptrs.push(ptr::null());

    // Ensure a sane default TERM before fork (still single-threaded).
    if std::env::var_os("TERM").is_none_or(|v| v.is_empty()) {
        // SAFETY: process is single-threaded before fork.
        unsafe { std::env::set_var("TERM", "xterm-256color") };
    }

    let master = unsafe { libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY) };
    if master < 0 {
        eprintln!(
            "codelia-helper pty: posix_openpt failed: {}",
            io::Error::last_os_error()
        );
        return 125;
    }
    unsafe {
        libc::fcntl(master, libc::F_SETFD, libc::FD_CLOEXEC);
    }
    if unsafe { libc::grantpt(master) } != 0 || unsafe { libc::unlockpt(master) } != 0 {
        eprintln!(
            "codelia-helper pty: grantpt/unlockpt failed: {}",
            io::Error::last_os_error()
        );
        unsafe { libc::close(master) };
        return 125;
    }
    let slave_name_ptr = unsafe { libc::ptsname(master) };
    if slave_name_ptr.is_null() {
        eprintln!(
            "codelia-helper pty: ptsname failed: {}",
            io::Error::last_os_error()
        );
        unsafe { libc::close(master) };
        return 125;
    }
    let slave_name = unsafe { CStr::from_ptr(slave_name_ptr) }.to_owned();
    let slave = unsafe { libc::open(slave_name.as_ptr(), libc::O_RDWR | libc::O_NOCTTY) };
    if slave < 0 {
        eprintln!(
            "codelia-helper pty: open slave PTY failed: {}",
            io::Error::last_os_error()
        );
        unsafe { libc::close(master) };
        return 125;
    }

    let ws = libc::winsize {
        ws_row: parsed.rows,
        ws_col: parsed.cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    let _ = unsafe { libc::ioctl(slave, libc::TIOCSWINSZ as _, &ws) };

    let pid = unsafe { libc::fork() };
    if pid < 0 {
        eprintln!(
            "codelia-helper pty: fork failed: {}",
            io::Error::last_os_error()
        );
        unsafe {
            libc::close(slave);
            libc::close(master);
        }
        return 125;
    }

    if pid == 0 {
        // Child process: async-signal-safe calls only.
        unsafe {
            libc::close(master);
            libc::signal(libc::SIGTERM, libc::SIG_DFL);
            libc::signal(libc::SIGINT, libc::SIG_DFL);
            libc::signal(libc::SIGHUP, libc::SIG_DFL);
            libc::signal(libc::SIGPIPE, libc::SIG_DFL);
            if libc::setsid() == -1 {
                libc::_exit(126);
            }
            let _ = libc::ioctl(slave, libc::TIOCSCTTY as _, 0);
            if libc::dup2(slave, libc::STDIN_FILENO) < 0
                || libc::dup2(slave, libc::STDOUT_FILENO) < 0
                || libc::dup2(slave, libc::STDERR_FILENO) < 0
            {
                libc::_exit(126);
            }
            if slave > libc::STDERR_FILENO {
                libc::close(slave);
            }
            libc::execvp(c_exec.as_ptr(), argv_ptrs.as_ptr());
            libc::_exit(126);
        }
    }

    // Parent process inside the sandbox.
    unsafe {
        libc::close(slave);
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
        for sig in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
            libc::signal(sig, handle_signal as *const () as libc::sighandler_t);
        }
    }

    if set_nonblocking(master).is_err() {
        unsafe {
            libc::kill(-pid, libc::SIGKILL);
            libc::close(master);
        }
        return 125;
    }
    if !parsed.stdin_closed {
        let _ = set_nonblocking(libc::STDIN_FILENO);
    }

    let mut master_buf = [0u8; 8192];
    let mut stdin_buf = [0u8; 4096];
    let mut master_eof = false;
    let mut stdin_eof = parsed.stdin_closed;
    let mut child_status: Option<libc::c_int> = None;

    loop {
        let sig = FORWARD_SIGNAL.swap(0, Ordering::Relaxed);
        if sig != 0 {
            unsafe {
                libc::kill(-pid, sig);
            }
        }

        if child_status.is_none() {
            let mut status: libc::c_int = 0;
            let waited = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
            if waited == pid {
                child_status = Some(status);
            }
        }

        if child_status.is_some() && master_eof {
            break;
        }

        let mut pollfds = [
            libc::pollfd {
                fd: if master_eof { -1 } else { master },
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: if stdin_eof || child_status.is_some() {
                    -1
                } else {
                    libc::STDIN_FILENO
                },
                events: libc::POLLIN,
                revents: 0,
            },
        ];

        let ready = unsafe { libc::poll(pollfds.as_mut_ptr(), 2, 50) };
        if ready < 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }

        if ready == 0 {
            // If child has exited and no more PTY output arrived within the poll
            // window, perform one final drain and finish.
            if child_status.is_some() {
                let _ = drain_master_to_stdout(master, &mut master_buf);
                break;
            }
            continue;
        }

        if !master_eof && (pollfds[0].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR)) != 0
        {
            if drain_master_to_stdout(master, &mut master_buf) {
                master_eof = true;
            }
        }

        if !stdin_eof
            && child_status.is_none()
            && (pollfds[1].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR)) != 0
        {
            loop {
                let count = unsafe {
                    libc::read(
                        libc::STDIN_FILENO,
                        stdin_buf.as_mut_ptr().cast(),
                        stdin_buf.len(),
                    )
                };
                if count > 0 {
                    if write_all_fd(master, &stdin_buf[..count as usize]).is_err() {
                        stdin_eof = true;
                        break;
                    }
                    continue;
                }
                if count == 0 {
                    stdin_eof = true;
                    // When the piped stdin closes while the slave is in canonical
                    // line mode, deliver VEOF (Ctrl-D) so interactive line readers
                    // observe EOF cleanly instead of hanging.
                    let mut termios: libc::termios = unsafe { std::mem::zeroed() };
                    if unsafe { libc::tcgetattr(master, &mut termios) } == 0
                        && (termios.c_lflag & libc::ICANON) != 0
                    {
                        let eof_char = termios.c_cc[libc::VEOF];
                        if eof_char != 0 {
                            let _ = write_all_fd(master, &[eof_char]);
                        }
                    }
                    break;
                }
                let err = io::Error::last_os_error();
                match err.raw_os_error() {
                    Some(libc::EINTR) => continue,
                    Some(libc::EAGAIN) => break,
                    _ => {
                        stdin_eof = true;
                        break;
                    }
                }
            }
        }
    }

    let status = match child_status {
        Some(status) => status,
        None => {
            let mut status: libc::c_int = 0;
            loop {
                let waited = unsafe { libc::waitpid(pid, &mut status, 0) };
                if waited == pid {
                    break status;
                }
                if io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
                    break 1;
                }
            }
        }
    };
    unsafe {
        libc::close(master);
    }

    if libc::WIFEXITED(status) {
        libc::WEXITSTATUS(status) as u8
    } else if libc::WIFSIGNALED(status) {
        (128 + libc::WTERMSIG(status)) as u8
    } else {
        1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_pty_flags_and_command_arguments() {
        let parsed = parse_args(
            [
                "--cols",
                "100",
                "--rows",
                "30",
                "--stdin-closed",
                "--",
                "/bin/sh",
                "-c",
                "echo hi",
            ]
            .into_iter()
            .map(OsString::from),
        )
        .unwrap();
        assert_eq!(parsed.cols, 100);
        assert_eq!(parsed.rows, 30);
        assert!(parsed.stdin_closed);
        assert_eq!(parsed.executable, OsString::from("/bin/sh"));
        assert_eq!(
            parsed.args,
            vec![OsString::from("-c"), OsString::from("echo hi")]
        );
    }

    #[test]
    fn rejects_out_of_range_dimensions() {
        assert!(parse_args(
            ["--cols", "5", "--", "/bin/true"]
                .into_iter()
                .map(OsString::from)
        )
        .is_err());
        assert!(parse_args(
            ["--rows", "999", "--", "/bin/true"]
                .into_iter()
                .map(OsString::from)
        )
        .is_err());
    }
}
