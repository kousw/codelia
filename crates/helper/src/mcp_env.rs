use std::collections::BTreeMap;
use std::ffi::OsString;
use std::io::{self, Read};
use std::process::{Command, Stdio};

const FRAME_LIMIT: usize = 32 * 1024;

pub fn run(mut args: impl Iterator<Item = OsString>) -> u8 {
    let Some(executable) = args.next() else {
        return 125;
    };
    let Some(environment) = read_environment(UnbufferedStdin) else {
        return 125;
    };
    let mut command = Command::new(executable);
    command
        .args(args)
        .envs(environment)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // exec only returns on a launch failure. Avoid logging launch operands.
        let _error = command.exec();
        126
    }
    #[cfg(windows)]
    {
        match command.status() {
            Ok(status) => std::process::exit(status.code().unwrap_or(1)),
            Err(_) => 126,
        }
    }
}

fn read_environment(mut input: impl Read) -> Option<BTreeMap<String, String>> {
    let mut frame = Vec::new();
    for _ in 0..FRAME_LIMIT {
        let mut byte = [0];
        input.read_exact(&mut byte).ok()?;
        if byte[0] == b'\n' {
            let env: BTreeMap<String, String> = serde_json::from_slice(&frame).ok()?;
            return env
                .iter()
                .all(|(name, value)| valid_name(name) && !value.contains('\0'))
                .then_some(env);
        }
        frame.push(byte[0]);
    }
    None
}

fn valid_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    bytes
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic() || first == b'_')
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

// Read directly from the inherited descriptor so the child receives every byte
// after the newline, including bytes already available when this process starts.
struct UnbufferedStdin;

#[cfg(unix)]
impl Read for UnbufferedStdin {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        // SAFETY: output is writable for its length, and read does not retain it.
        let count =
            unsafe { libc::read(libc::STDIN_FILENO, output.as_mut_ptr().cast(), output.len()) };
        if count < 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(count as usize)
        }
    }
}

#[cfg(windows)]
impl Read for UnbufferedStdin {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        use windows_sys::Win32::Storage::FileSystem::ReadFile;
        use windows_sys::Win32::System::Console::{GetStdHandle, STD_INPUT_HANDLE};

        let mut count = 0;
        // SAFETY: the synchronous read uses the inherited stdin handle and
        // writes at most output.len() bytes, with no owned handle to close.
        let success = unsafe {
            ReadFile(
                GetStdHandle(STD_INPUT_HANDLE),
                output.as_mut_ptr(),
                output.len().min(u32::MAX as usize) as u32,
                &mut count,
                std::ptr::null_mut(),
            )
        };
        if success == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(count as usize)
        }
    }
}
