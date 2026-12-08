use std::ffi::OsString;

const DEFAULT_COLS: u16 = 80;
const DEFAULT_ROWS: u16 = 24;
const MIN_COLS: u16 = 20;
const MAX_COLS: u16 = 500;
const MIN_ROWS: u16 = 5;
const MAX_ROWS: u16 = 200;

#[derive(Debug, PartialEq, Eq)]
struct PtyArgs {
    cols: u16,
    rows: u16,
    stdin_closed: bool,
    executable: OsString,
    args: Vec<OsString>,
}

fn parse_dimension(raw: &OsString, name: &str, min: u16, max: u16) -> Result<u16, String> {
    let text = raw
        .to_str()
        .ok_or_else(|| format!("invalid {name}: non-UTF-8 value"))?;
    let value: u16 = text
        .parse()
        .map_err(|_| format!("invalid {name}: {text}"))?;
    if value < min || value > max {
        return Err(format!("{name} must be between {min} and {max}"));
    }
    Ok(value)
}

fn parse_args<I>(mut iter: I) -> Result<PtyArgs, String>
where
    I: Iterator<Item = OsString>,
{
    let mut cols = DEFAULT_COLS;
    let mut rows = DEFAULT_ROWS;
    let mut stdin_closed = false;

    while let Some(arg) = iter.next() {
        if arg == "--" {
            let executable = iter
                .next()
                .ok_or_else(|| "missing executable after --".to_string())?;
            if executable.is_empty() {
                return Err("executable must not be empty".to_string());
            }
            let args: Vec<OsString> = iter.collect();
            return Ok(PtyArgs {
                cols,
                rows,
                stdin_closed,
                executable,
                args,
            });
        }
        if arg == "--cols" {
            let val = iter
                .next()
                .ok_or_else(|| "--cols requires a value".to_string())?;
            cols = parse_dimension(&val, "cols", MIN_COLS, MAX_COLS)?;
            continue;
        }
        if arg == "--rows" {
            let val = iter
                .next()
                .ok_or_else(|| "--rows requires a value".to_string())?;
            rows = parse_dimension(&val, "rows", MIN_ROWS, MAX_ROWS)?;
            continue;
        }
        if arg == "--stdin-closed" {
            stdin_closed = true;
            continue;
        }
        return Err(format!("unknown pty option: {}", arg.to_string_lossy()));
    }

    Err("missing -- separator before command".to_string())
}

pub fn run<I>(args: I) -> u8
where
    I: Iterator<Item = OsString>,
{
    let parsed = match parse_args(args) {
        Ok(value) => value,
        Err(message) => {
            eprintln!("codelia-helper pty: {message}");
            return 2;
        }
    };

    #[cfg(unix)]
    {
        unix_pty::run_unix(parsed)
    }

    #[cfg(not(unix))]
    {
        let _ = parsed;
        eprintln!("codelia-helper pty: PTY is not supported on this platform");
        125
    }
}

#[cfg(unix)]
mod unix_pty {
    use super::PtyArgs;
    use std::collections::VecDeque;
    use std::ffi::{CStr, CString};
    use std::io;
    use std::os::unix::ffi::OsStrExt;
    use std::ptr;
    use std::sync::atomic::{AtomicI32, Ordering};
    use std::time::{Duration, Instant};

    /// Shorter than the runtime's 2000ms FORCE_KILL_DELAY_MS so the helper kills
    /// its setsid child process group before the runtime escalates to SIGKILL.
    const CHILD_FORCE_KILL_GRACE: Duration = Duration::from_millis(800);
    const MAX_PENDING_STDIN_BYTES: usize = 128 * 1024;
    /// Cap per-tick PTY drain so continuous child output (e.g. `yes`) cannot
    /// starve signal forwarding, parent-death checks, or the SIGKILL deadline.
    const MAX_DRAIN_BYTES_PER_TICK: usize = 64 * 1024;
    const POLL_TIMEOUT_MS: libc::c_int = 50;

    static FORWARD_SIGNAL: AtomicI32 = AtomicI32::new(0);

    extern "C" fn handle_signal(sig: libc::c_int) {
        FORWARD_SIGNAL.store(sig, Ordering::Relaxed);
    }

    struct PtyPair {
        master: libc::c_int,
        slave: libc::c_int,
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

    fn write_all_stdout(mut buf: &[u8]) -> Result<(), ()> {
        while !buf.is_empty() {
            let written =
                unsafe { libc::write(libc::STDOUT_FILENO, buf.as_ptr().cast(), buf.len()) };
            if written < 0 {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                if err.kind() == io::ErrorKind::WouldBlock {
                    let mut pfd = libc::pollfd {
                        fd: libc::STDOUT_FILENO,
                        events: libc::POLLOUT,
                        revents: 0,
                    };
                    let ready = unsafe { libc::poll(&mut pfd, 1, POLL_TIMEOUT_MS) };
                    if ready > 0 && (pfd.revents & (libc::POLLERR | libc::POLLHUP)) != 0 {
                        return Err(());
                    }
                    continue;
                }
                return Err(());
            }
            buf = &buf[written as usize..];
        }
        Ok(())
    }

    enum DrainOutcome {
        More,
        MasterEof,
        StdoutBroken,
    }

    fn drain_master_to_stdout(master: libc::c_int, buf: &mut [u8]) -> DrainOutcome {
        let mut drained: usize = 0;
        while drained < MAX_DRAIN_BYTES_PER_TICK {
            let count = unsafe { libc::read(master, buf.as_mut_ptr().cast(), buf.len()) };
            if count > 0 {
                if write_all_stdout(&buf[..count as usize]).is_err() {
                    return DrainOutcome::StdoutBroken;
                }
                drained += count as usize;
                continue;
            }
            if count == 0 {
                return DrainOutcome::MasterEof;
            }
            let err = io::Error::last_os_error();
            match err.raw_os_error() {
                Some(libc::EINTR) => continue,
                Some(libc::EAGAIN) => return DrainOutcome::More,
                // On Linux, reading from a PTY master once all slave descriptors
                // close yields EIO; treat it as clean EOF.
                Some(libc::EIO) => return DrainOutcome::MasterEof,
                _ => return DrainOutcome::MasterEof,
            }
        }
        DrainOutcome::More
    }

    fn flush_outbound_to_master(
        master: libc::c_int,
        outbound: &mut VecDeque<u8>,
        pending_veof: &mut bool,
    ) -> bool {
        while !outbound.is_empty() {
            let (front, _) = outbound.as_slices();
            let written = unsafe { libc::write(master, front.as_ptr().cast(), front.len()) };
            if written > 0 {
                outbound.drain(..written as usize);
                continue;
            }
            let err = io::Error::last_os_error();
            match err.raw_os_error() {
                Some(libc::EINTR) => continue,
                Some(libc::EAGAIN) => return true,
                _ => {
                    outbound.clear();
                    *pending_veof = false;
                    return false;
                }
            }
        }
        if *pending_veof {
            let mut termios: libc::termios = unsafe { std::mem::zeroed() };
            if unsafe { libc::tcgetattr(master, &mut termios) } == 0
                && (termios.c_lflag & libc::ICANON) != 0
            {
                let eof_char = termios.c_cc[libc::VEOF];
                if eof_char != 0 {
                    let byte = [eof_char];
                    let written = unsafe { libc::write(master, byte.as_ptr().cast(), 1) };
                    if written < 0 {
                        let err = io::Error::last_os_error();
                        if err.raw_os_error() == Some(libc::EAGAIN) {
                            return true;
                        }
                    }
                }
            }
            *pending_veof = false;
        }
        true
    }

    fn open_pty_pair(cols: u16, rows: u16) -> Result<PtyPair, String> {
        let master = unsafe { libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY) };
        if master < 0 {
            return Err(format!(
                "posix_openpt failed: {}",
                io::Error::last_os_error()
            ));
        }
        unsafe {
            libc::fcntl(master, libc::F_SETFD, libc::FD_CLOEXEC);
        }
        if unsafe { libc::grantpt(master) } != 0 || unsafe { libc::unlockpt(master) } != 0 {
            let err = io::Error::last_os_error();
            unsafe { libc::close(master) };
            return Err(format!("grantpt/unlockpt failed: {err}"));
        }
        let slave_name_ptr = unsafe { libc::ptsname(master) };
        if slave_name_ptr.is_null() {
            let err = io::Error::last_os_error();
            unsafe { libc::close(master) };
            return Err(format!("ptsname failed: {err}"));
        }
        let slave_name = unsafe { CStr::from_ptr(slave_name_ptr) }.to_owned();
        let slave = unsafe { libc::open(slave_name.as_ptr(), libc::O_RDWR | libc::O_NOCTTY) };
        if slave < 0 {
            let err = io::Error::last_os_error();
            unsafe { libc::close(master) };
            return Err(format!("open slave PTY failed: {err}"));
        }
        let ws = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        let _ = unsafe { libc::ioctl(slave, libc::TIOCSWINSZ as _, &ws) };
        Ok(PtyPair { master, slave })
    }

    fn open_dev_null_readonly() -> Result<libc::c_int, String> {
        let path = CString::new("/dev/null").expect("static path");
        let fd = unsafe { libc::open(path.as_ptr(), libc::O_RDONLY | libc::O_CLOEXEC) };
        if fd < 0 {
            return Err(format!(
                "open /dev/null failed: {}",
                io::Error::last_os_error()
            ));
        }
        Ok(fd)
    }

    fn terminate_child_group(pid: libc::pid_t, sig: libc::c_int, deadline: &mut Option<Instant>) {
        unsafe {
            libc::kill(-pid, sig);
        }
        if deadline.is_none() {
            *deadline = Some(Instant::now() + CHILD_FORCE_KILL_GRACE);
        }
    }

    fn exit_like_child(status: libc::c_int) -> u8 {
        if libc::WIFEXITED(status) {
            return libc::WEXITSTATUS(status) as u8;
        }
        if libc::WIFSIGNALED(status) {
            let sig = libc::WTERMSIG(status);
            // Re-raise the exact terminating signal so the parent runtime
            // observes the same `signal` metadata as non-PTY launches.
            unsafe {
                libc::signal(sig, libc::SIG_DFL);
                libc::raise(sig);
            }
            return (128 + sig) as u8;
        }
        1
    }

    pub fn run_unix(parsed: PtyArgs) -> u8 {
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

        // Single-threaded environment adjustments before fork.
        if std::env::var_os("TERM").is_none_or(|v| v.is_empty()) {
            unsafe { std::env::set_var("TERM", "xterm-256color") };
        }
        if parsed.stdin_closed && std::env::var_os("GIT_TERMINAL_PROMPT").is_none() {
            unsafe { std::env::set_var("GIT_TERMINAL_PROMPT", "0") };
        }

        let pty = match open_pty_pair(parsed.cols, parsed.rows) {
            Ok(pair) => pair,
            Err(message) => {
                eprintln!("codelia-helper pty: {message}");
                return 125;
            }
        };

        let dev_null_fd = if parsed.stdin_closed {
            match open_dev_null_readonly() {
                Ok(fd) => Some(fd),
                Err(message) => {
                    eprintln!("codelia-helper pty: {message}");
                    unsafe {
                        libc::close(pty.slave);
                        libc::close(pty.master);
                    }
                    return 125;
                }
            }
        } else {
            None
        };

        let initial_ppid = unsafe { libc::getppid() };
        let pid = unsafe { libc::fork() };
        if pid < 0 {
            eprintln!(
                "codelia-helper pty: fork failed: {}",
                io::Error::last_os_error()
            );
            unsafe {
                if let Some(fd) = dev_null_fd {
                    libc::close(fd);
                }
                libc::close(pty.slave);
                libc::close(pty.master);
            }
            return 125;
        }

        if pid == 0 {
            // Child process: async-signal-safe calls only.
            unsafe {
                libc::close(pty.master);
                libc::signal(libc::SIGTERM, libc::SIG_DFL);
                libc::signal(libc::SIGINT, libc::SIG_DFL);
                libc::signal(libc::SIGHUP, libc::SIG_DFL);
                libc::signal(libc::SIGPIPE, libc::SIG_DFL);
                if libc::setsid() == -1 {
                    libc::_exit(126);
                }
                let _ = libc::ioctl(pty.slave, libc::TIOCSCTTY as _, 0);
                let stdin_src = dev_null_fd.unwrap_or(pty.slave);
                if libc::dup2(stdin_src, libc::STDIN_FILENO) < 0
                    || libc::dup2(pty.slave, libc::STDOUT_FILENO) < 0
                    || libc::dup2(pty.slave, libc::STDERR_FILENO) < 0
                {
                    libc::_exit(126);
                }
                if let Some(fd) = dev_null_fd {
                    if fd > libc::STDERR_FILENO {
                        libc::close(fd);
                    }
                }
                if pty.slave > libc::STDERR_FILENO {
                    libc::close(pty.slave);
                }
                libc::execvp(c_exec.as_ptr(), argv_ptrs.as_ptr());
                libc::_exit(126);
            }
        }

        // Parent helper process inside the sandbox.
        unsafe {
            if let Some(fd) = dev_null_fd {
                libc::close(fd);
            }
            libc::close(pty.slave);
            libc::signal(libc::SIGPIPE, libc::SIG_IGN);
            for sig in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
                libc::signal(sig, handle_signal as *const () as libc::sighandler_t);
            }
        }

        if set_nonblocking(pty.master).is_err() {
            unsafe {
                libc::kill(-pid, libc::SIGKILL);
                libc::close(pty.master);
            }
            return 125;
        }
        if !parsed.stdin_closed {
            let _ = set_nonblocking(libc::STDIN_FILENO);
        }

        let status = run_pty_proxy_loop(pty.master, pid, initial_ppid, parsed.stdin_closed);

        // Final orphan cleanup: ensure no descendant in the child's process
        // group outlives the helper.
        unsafe {
            libc::kill(-pid, libc::SIGKILL);
            libc::close(pty.master);
        }

        exit_like_child(status)
    }

    fn run_pty_proxy_loop(
        master: libc::c_int,
        pid: libc::pid_t,
        initial_ppid: libc::pid_t,
        stdin_closed: bool,
    ) -> libc::c_int {
        let mut master_buf = [0u8; 8192];
        let mut stdin_buf = [0u8; 4096];
        let mut outbound: VecDeque<u8> = VecDeque::new();
        let mut pending_veof = false;
        let mut master_eof = false;
        let mut stdout_broken = false;
        let mut stdin_eof = stdin_closed;
        let mut child_status: Option<libc::c_int> = None;
        let mut kill_deadline: Option<Instant> = None;
        let mut force_killed = false;

        loop {
            let sig = FORWARD_SIGNAL.swap(0, Ordering::Relaxed);
            if sig != 0 && child_status.is_none() {
                terminate_child_group(pid, sig, &mut kill_deadline);
            }

            if !stdout_broken
                && child_status.is_none()
                && unsafe { libc::getppid() } != initial_ppid
            {
                stdout_broken = true;
                terminate_child_group(pid, libc::SIGTERM, &mut kill_deadline);
            }

            if let Some(deadline) = kill_deadline {
                if !force_killed && child_status.is_none() && Instant::now() >= deadline {
                    force_killed = true;
                    unsafe {
                        libc::kill(-pid, libc::SIGKILL);
                    }
                }
            }

            if child_status.is_none() {
                let mut status: libc::c_int = 0;
                let waited = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
                if waited == pid {
                    child_status = Some(status);
                }
            }

            if child_status.is_some() && (master_eof || stdout_broken) {
                break;
            }

            let want_master_write = !outbound.is_empty() || pending_veof;
            let mut master_events: libc::c_short = 0;
            if !master_eof && !stdout_broken {
                master_events |= libc::POLLIN;
            }
            if want_master_write && child_status.is_none() {
                master_events |= libc::POLLOUT;
            }

            let can_read_stdin = !stdin_eof
                && child_status.is_none()
                && !stdout_broken
                && outbound.len() < MAX_PENDING_STDIN_BYTES;

            let mut pollfds = [
                libc::pollfd {
                    fd: if master_events != 0 { master } else { -1 },
                    events: master_events,
                    revents: 0,
                },
                libc::pollfd {
                    fd: if can_read_stdin {
                        libc::STDIN_FILENO
                    } else {
                        -1
                    },
                    events: libc::POLLIN,
                    revents: 0,
                },
                libc::pollfd {
                    fd: if stdout_broken {
                        -1
                    } else {
                        libc::STDOUT_FILENO
                    },
                    events: 0,
                    revents: 0,
                },
            ];

            let ready = unsafe { libc::poll(pollfds.as_mut_ptr(), 3, POLL_TIMEOUT_MS) };
            if ready < 0 {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                break;
            }

            if !stdout_broken && (pollfds[2].revents & (libc::POLLERR | libc::POLLHUP)) != 0 {
                stdout_broken = true;
                if child_status.is_none() {
                    terminate_child_group(pid, libc::SIGTERM, &mut kill_deadline);
                }
                continue;
            }

            if ready == 0 {
                if child_status.is_some() {
                    if !stdout_broken {
                        let _ = drain_master_to_stdout(master, &mut master_buf);
                    }
                    break;
                }
                continue;
            }

            if !master_eof
                && !stdout_broken
                && (pollfds[0].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR)) != 0
            {
                match drain_master_to_stdout(master, &mut master_buf) {
                    DrainOutcome::More => {}
                    DrainOutcome::MasterEof => master_eof = true,
                    DrainOutcome::StdoutBroken => {
                        stdout_broken = true;
                        if child_status.is_none() {
                            terminate_child_group(pid, libc::SIGTERM, &mut kill_deadline);
                        }
                    }
                }
            }

            if want_master_write
                && child_status.is_none()
                && (pollfds[0].revents & libc::POLLOUT) != 0
            {
                if !flush_outbound_to_master(master, &mut outbound, &mut pending_veof) {
                    stdin_eof = true;
                }
            }

            if can_read_stdin
                && (pollfds[1].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR)) != 0
            {
                loop {
                    if outbound.len() >= MAX_PENDING_STDIN_BYTES {
                        break;
                    }
                    let room = (MAX_PENDING_STDIN_BYTES - outbound.len()).min(stdin_buf.len());
                    let count = unsafe {
                        libc::read(libc::STDIN_FILENO, stdin_buf.as_mut_ptr().cast(), room)
                    };
                    if count > 0 {
                        outbound.extend(&stdin_buf[..count as usize]);
                        if !flush_outbound_to_master(master, &mut outbound, &mut pending_veof) {
                            stdin_eof = true;
                            break;
                        }
                        continue;
                    }
                    if count == 0 {
                        stdin_eof = true;
                        pending_veof = true;
                        let _ = flush_outbound_to_master(master, &mut outbound, &mut pending_veof);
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

        if let Some(status) = child_status {
            return status;
        }
        let mut status: libc::c_int = 0;
        loop {
            let waited = unsafe { libc::waitpid(pid, &mut status, 0) };
            if waited == pid {
                return status;
            }
            if waited < 0 && io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return 1;
        }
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
