use std::ffi::CString;
use std::fs::{self, File, Metadata};
use std::io::{self, Write};
use std::mem::MaybeUninit;
use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use super::{
    errno, DirectoryIdentity, SourceIdentity, PARENT_CHANGED, PATH_CHANGED, SOURCE_CHANGED,
};

pub struct Stat(Metadata);

impl Stat {
    pub fn read(path: &Path) -> io::Result<Self> {
        fs::symlink_metadata(path).map(Self)
    }

    pub fn is_file(&self) -> bool {
        self.0.is_file()
    }

    pub fn source_identity(&self) -> SourceIdentity {
        let info = &self.0;
        SourceIdentity {
            dev: info.dev(),
            ino: info.ino(),
            size: info.size(),
            mtime_ns: nanos(info.mtime(), info.mtime_nsec()),
            ctime_ns: nanos(info.ctime(), info.ctime_nsec()),
        }
    }
}

fn nanos(seconds: i64, nanoseconds: i64) -> i128 {
    i128::from(seconds) * 1_000_000_000 + i128::from(nanoseconds)
}

fn from_system_time(time: SystemTime) -> i128 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_nanos() as i128,
        Err(error) => -(error.duration().as_nanos() as i128),
    }
}

#[cfg(target_os = "linux")]
fn missing_birthtime_fd(fd: i32, info: &Metadata) -> io::Result<i128> {
    static EMPTY: [libc::c_char; 1] = [0];
    let mut stat = MaybeUninit::<libc::statx>::zeroed();
    // SAFETY: EMPTY is a valid NUL-terminated empty path for AT_EMPTY_PATH on fd.
    let result = unsafe {
        libc::syscall(
            libc::SYS_statx,
            fd,
            EMPTY.as_ptr(),
            libc::AT_EMPTY_PATH | libc::AT_SYMLINK_NOFOLLOW,
            libc::STATX_BTIME,
            stat.as_mut_ptr(),
        )
    };
    if result == 0 {
        // SAFETY: successful statx initialized the result buffer.
        let stat = unsafe { stat.assume_init() };
        return Ok(nanos(
            stat.stx_btime.tv_sec,
            i64::from(stat.stx_btime.tv_nsec),
        ));
    }
    let error = io::Error::last_os_error();
    match error.raw_os_error() {
        Some(libc::ENOSYS | libc::EPERM | libc::EINVAL | libc::EOPNOTSUPP) => {
            Ok(nanos(info.ctime(), info.ctime_nsec()))
        }
        _ => Err(error),
    }
}

#[cfg(not(target_os = "linux"))]
fn missing_birthtime_fd(_fd: i32, _info: &Metadata) -> io::Result<i128> {
    // macOS Metadata::created() reads fstat's st_birthtimespec.
    Ok(0)
}

fn directory_identity_for_file(file: &File) -> Result<DirectoryIdentity, String> {
    let info = file.metadata().map_err(errno)?;
    let birthtime_ns = match info.created() {
        Ok(created) => from_system_time(created),
        Err(error) if error.kind() == io::ErrorKind::Unsupported => {
            missing_birthtime_fd(file.as_raw_fd(), &info).map_err(errno)?
        }
        Err(error) => return Err(errno(error)),
    };
    Ok(DirectoryIdentity {
        dev: info.dev(),
        ino: info.ino(),
        birthtime_ns,
    })
}

fn is_canonical(path: &Path) -> io::Result<bool> {
    Ok(fs::canonicalize(path)?.as_os_str() == path.as_os_str())
}

fn c_path(path: &Path) -> io::Result<CString> {
    CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))
}

fn open_dir_nofollow(path: &Path) -> io::Result<File> {
    let cpath = c_path(path)?;
    // SAFETY: cpath is NUL-terminated.
    let fd = unsafe {
        libc::open(
            cpath.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: fd is a freshly opened owned descriptor.
    Ok(unsafe { File::from_raw_fd(fd) })
}

fn open_subdir_nofollow(parent: &File, segment: &str) -> io::Result<File> {
    let cseg =
        CString::new(segment.as_bytes()).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))?;
    // SAFETY: parent fd is valid and cseg is NUL-terminated.
    let fd = unsafe {
        libc::openat(
            parent.as_raw_fd(),
            cseg.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: fd is a freshly opened owned descriptor.
    Ok(unsafe { File::from_raw_fd(fd) })
}

/// Create destination file anchored to the verified parent directory fd using
/// `mkdirat`/`openat(..., O_NOFOLLOW)` to prevent intermediate directory swaps.
pub fn create_in_parent(
    parent: &Path,
    expected_parent: &DirectoryIdentity,
    segments: &[&str],
    _target: &Path,
    mode: u32,
    chmod: bool,
    bytes: &[u8],
) -> Result<(), String> {
    let parent_dir = match open_dir_nofollow(parent) {
        Ok(dir) => dir,
        Err(error) if matches!(error.raw_os_error(), Some(libc::ENOTDIR | libc::ELOOP)) => {
            return Err(PARENT_CHANGED.to_owned());
        }
        Err(error) => return Err(errno(error)),
    };
    if !is_canonical(parent).map_err(errno)?
        || directory_identity_for_file(&parent_dir)? != *expected_parent
    {
        return Err(PARENT_CHANGED.to_owned());
    }

    // Hold parent_dir open across traversal; step downward via dirfd handles.
    let mut current: Option<File> = None;
    for segment in &segments[..segments.len() - 1] {
        let base = current.as_ref().unwrap_or(&parent_dir);
        let cseg = CString::new(segment.as_bytes()).map_err(|_| "EINVAL".to_owned())?;
        // SAFETY: base fd is valid and cseg is NUL-terminated.
        let mk = unsafe { libc::mkdirat(base.as_raw_fd(), cseg.as_ptr(), 0o777) };
        if mk != 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() != Some(libc::EEXIST) {
                return Err(errno(err));
            }
        }
        let next = match open_subdir_nofollow(base, segment) {
            Ok(dir) => dir,
            Err(err) if matches!(err.raw_os_error(), Some(libc::ENOTDIR | libc::ELOOP)) => {
                return Err(PATH_CHANGED.to_owned());
            }
            Err(err) => return Err(errno(err)),
        };
        current = Some(next);
    }

    // Re-verify approved parent path still points to the same canonical directory.
    let rechecked_parent = match open_dir_nofollow(parent) {
        Ok(dir) => dir,
        Err(err) if matches!(err.raw_os_error(), Some(libc::ENOTDIR | libc::ELOOP)) => {
            return Err(PARENT_CHANGED.to_owned());
        }
        Err(err) => return Err(errno(err)),
    };
    if !is_canonical(parent).map_err(errno)?
        || directory_identity_for_file(&rechecked_parent)? != *expected_parent
    {
        return Err(PARENT_CHANGED.to_owned());
    }

    let leaf_dir = current.as_ref().unwrap_or(&parent_dir);
    let leaf = segments[segments.len() - 1];
    let cleaf = CString::new(leaf.as_bytes()).map_err(|_| "EINVAL".to_owned())?;
    // SAFETY: leaf_dir fd is valid and cleaf is NUL-terminated.
    let raw_fd = unsafe {
        libc::openat(
            leaf_dir.as_raw_fd(),
            cleaf.as_ptr(),
            libc::O_CREAT | libc::O_EXCL | libc::O_WRONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            mode as libc::c_uint,
        )
    };
    if raw_fd < 0 {
        return Err(errno(io::Error::last_os_error()));
    }
    // SAFETY: raw_fd is a freshly opened owned descriptor.
    let owned = unsafe { OwnedFd::from_raw_fd(raw_fd) };
    let mut file = File::from(owned);
    let written = file.write_all(bytes).and_then(|()| {
        // SAFETY: file owns the open descriptor throughout fchmod.
        if chmod && unsafe { libc::fchmod(file.as_raw_fd(), mode as libc::mode_t) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    });
    // SAFETY: into_raw_fd transfers ownership and this closes it exactly once.
    if unsafe { libc::close(file.into_raw_fd()) } != 0 {
        return Err(errno(io::Error::last_os_error()));
    }
    written.map_err(errno)
}

/// Anchor deletion to source's parent directory fd, re-verifying source via
/// `fstatat(..., AT_SYMLINK_NOFOLLOW)` immediately before `unlinkat`.
pub fn unlink_verified(source: &Path, expected: &SourceIdentity) -> Result<(), String> {
    let parent = source.parent().ok_or_else(|| "EINVAL".to_owned())?;
    let name = source.file_name().ok_or_else(|| "EINVAL".to_owned())?;
    let parent_dir = open_dir_nofollow(parent).map_err(errno)?;
    let cname = CString::new(name.as_bytes()).map_err(|_| "EINVAL".to_owned())?;
    let mut st = MaybeUninit::<libc::stat>::zeroed();
    // SAFETY: parent_dir fd is valid, cname is NUL-terminated, st is writable.
    if unsafe {
        libc::fstatat(
            parent_dir.as_raw_fd(),
            cname.as_ptr(),
            st.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    } != 0
    {
        return Err(errno(io::Error::last_os_error()));
    }
    // SAFETY: fstatat succeeded and initialized st.
    let st = unsafe { st.assume_init() };
    let is_regular = (st.st_mode & libc::S_IFMT) == libc::S_IFREG;
    let actual = SourceIdentity {
        dev: st.st_dev as u64,
        ino: st.st_ino as u64,
        size: st.st_size as u64,
        mtime_ns: nanos(st.st_mtime as i64, st.st_mtime_nsec as i64),
        ctime_ns: nanos(st.st_ctime as i64, st.st_ctime_nsec as i64),
    };
    if !is_regular || actual != *expected {
        return Err(SOURCE_CHANGED.to_owned());
    }
    // SAFETY: parent_dir fd is valid and cname is NUL-terminated.
    if unsafe { libc::unlinkat(parent_dir.as_raw_fd(), cname.as_ptr(), 0) } != 0 {
        return Err(errno(io::Error::last_os_error()));
    }
    Ok(())
}

pub fn errno_name(code: i32) -> Option<&'static str> {
    Some(match code {
        libc::EACCES => "EACCES",
        libc::EAGAIN => "EAGAIN",
        libc::EBADF => "EBADF",
        libc::EBUSY => "EBUSY",
        libc::EDQUOT => "EDQUOT",
        libc::EEXIST => "EEXIST",
        libc::EFAULT => "EFAULT",
        libc::EFBIG => "EFBIG",
        libc::EINTR => "EINTR",
        libc::EINVAL => "EINVAL",
        libc::EIO => "EIO",
        libc::EISDIR => "EISDIR",
        libc::ELOOP => "ELOOP",
        libc::EMFILE => "EMFILE",
        libc::EMLINK => "EMLINK",
        libc::ENAMETOOLONG => "ENAMETOOLONG",
        libc::ENFILE => "ENFILE",
        libc::ENODEV => "ENODEV",
        libc::ENOENT => "ENOENT",
        libc::ENOMEM => "ENOMEM",
        libc::ENOSPC => "ENOSPC",
        libc::ENOSYS => "ENOSYS",
        libc::ENOTDIR => "ENOTDIR",
        libc::ENOTEMPTY => "ENOTEMPTY",
        libc::ENOTSUP => "ENOTSUP",
        libc::ENXIO => "ENXIO",
        libc::EOVERFLOW => "EOVERFLOW",
        libc::EPERM => "EPERM",
        libc::EPIPE => "EPIPE",
        libc::EROFS => "EROFS",
        libc::ESTALE => "ESTALE",
        libc::ETXTBSY => "ETXTBSY",
        libc::EXDEV => "EXDEV",
        _ => return None,
    })
}
