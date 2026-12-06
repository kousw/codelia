use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::mem::{size_of, MaybeUninit};
use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
use std::path::Path;
use windows_sys::Win32::Foundation::*;
use windows_sys::Win32::Storage::FileSystem::*;

use super::{
    errno, DirectoryIdentity, SourceIdentity, PARENT_CHANGED, PATH_CHANGED, SOURCE_CHANGED,
};

pub struct Stat {
    info: BY_HANDLE_FILE_INFORMATION,
    times: FILE_BASIC_INFO,
    file_type: FILE_TYPE,
}

impl Stat {
    pub fn read(path: &Path) -> io::Result<Self> {
        let file = OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        Self::from_file(&file)
    }

    fn from_file(file: &File) -> io::Result<Self> {
        let handle = file.as_raw_handle();
        let mut info = MaybeUninit::uninit();
        let mut times = MaybeUninit::<FILE_BASIC_INFO>::uninit();
        // SAFETY: file owns the handle and both output buffers match the APIs.
        unsafe {
            if GetFileInformationByHandle(handle, info.as_mut_ptr()) == 0
                || GetFileInformationByHandleEx(
                    handle,
                    FileBasicInfo,
                    times.as_mut_ptr().cast(),
                    size_of::<FILE_BASIC_INFO>() as u32,
                ) == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(Self {
                info: info.assume_init(),
                times: times.assume_init(),
                file_type: GetFileType(handle),
            })
        }
    }

    pub fn is_file(&self) -> bool {
        self.file_type == FILE_TYPE_DISK
            && self.info.dwFileAttributes
                & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)
                == 0
    }

    pub fn is_directory(&self) -> bool {
        self.info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)
            == FILE_ATTRIBUTE_DIRECTORY
    }

    fn dev_inode(&self) -> (u64, u64) {
        (
            u64::from(self.info.dwVolumeSerialNumber),
            join_words(self.info.nFileIndexHigh, self.info.nFileIndexLow),
        )
    }

    pub fn source_identity(&self) -> SourceIdentity {
        let (dev, ino) = self.dev_inode();
        let size = join_words(self.info.nFileSizeHigh, self.info.nFileSizeLow);
        SourceIdentity {
            dev,
            ino,
            size,
            mtime_ns: unix_nanos(self.times.LastWriteTime),
            ctime_ns: unix_nanos(self.times.ChangeTime),
        }
    }

    pub fn directory_identity(&self) -> DirectoryIdentity {
        let (dev, ino) = self.dev_inode();
        DirectoryIdentity {
            dev,
            ino,
            birthtime_ns: unix_nanos(self.times.CreationTime),
        }
    }
}

fn join_words(high: u32, low: u32) -> u64 {
    (u64::from(high) << 32) | u64::from(low)
}

fn unix_nanos(windows_ticks: i64) -> i128 {
    // FILE_BASIC_INFO counts 100 ns intervals since 1601-01-01.
    (i128::from(windows_ticks) - 116_444_736_000_000_000) * 100
}

fn is_canonical(path: &Path) -> io::Result<bool> {
    let resolved = fs::canonicalize(path)?;
    if resolved.as_os_str() == path.as_os_str() {
        return Ok(true);
    }
    // std canonicalize adds a verbatim prefix to drive-letter and UNC paths.
    let Some(resolved) = resolved.to_str() else {
        return Ok(false);
    };
    if let Some(unc) = resolved.strip_prefix(r"\\?\UNC\") {
        return Ok(path.to_str().and_then(|p| p.strip_prefix(r"\\")) == Some(unc));
    }
    Ok(resolved
        .strip_prefix(r"\\?\")
        .is_some_and(|plain| path.to_str() == Some(plain)))
}

pub fn create_in_parent(
    parent: &Path,
    expected_parent: &DirectoryIdentity,
    segments: &[&str],
    target: &Path,
    mode: u32,
    chmod: bool,
    bytes: &[u8],
) -> Result<(), String> {
    let check_parent = || {
        let stat = Stat::read(parent).map_err(errno)?;
        if !stat.is_directory()
            || !is_canonical(parent).map_err(errno)?
            || stat.directory_identity() != *expected_parent
        {
            return Err(PARENT_CHANGED.to_owned());
        }
        Ok(())
    };
    check_parent()?;
    let mut directory = parent.to_path_buf();
    for segment in &segments[..segments.len() - 1] {
        directory.push(segment);
        match fs::symlink_metadata(&directory) {
            Ok(info) if info.is_dir() => (),
            Ok(_) => return Err(PATH_CHANGED.to_owned()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                fs::create_dir(&directory).map_err(errno)?;
            }
            Err(error) => return Err(errno(error)),
        }
    }
    check_parent()?;
    if !is_canonical(&directory).map_err(errno)? {
        return Err(PATH_CHANGED.to_owned());
    }
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(target)
        .map_err(errno)?;
    file.write_all(bytes).map_err(errno)?;
    if chmod && mode & 0o200 == 0 {
        let mut permissions = file.metadata().map_err(errno)?.permissions();
        permissions.set_readonly(true);
        file.set_permissions(permissions).map_err(errno)?;
    }
    Ok(())
}

pub fn unlink_verified(path: &Path, expected: &SourceIdentity) -> Result<(), String> {
    let file = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES | DELETE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(errno)?;
    let stat = Stat::from_file(&file).map_err(errno)?;
    if !stat.is_file() || stat.source_identity() != *expected {
        return Err(SOURCE_CHANGED.to_owned());
    }
    let handle = file.as_raw_handle();
    let info = FILE_DISPOSITION_INFO_EX {
        Flags: FILE_DISPOSITION_FLAG_DELETE
            | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS
            | FILE_DISPOSITION_FLAG_IGNORE_READONLY_ATTRIBUTE,
    };
    // SAFETY: file owns the handle and info matches FileDispositionInfoEx.
    if unsafe {
        SetFileInformationByHandle(
            handle,
            FileDispositionInfoEx,
            (&info as *const FILE_DISPOSITION_INFO_EX).cast(),
            size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
        )
    } != 0
    {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    match error.raw_os_error().map(|code| code as u32) {
        Some(ERROR_NOT_SUPPORTED | ERROR_INVALID_PARAMETER | ERROR_INVALID_FUNCTION) => {
            let info = FILE_DISPOSITION_INFO { DeleteFile: true };
            // SAFETY: file still owns the verified handle and info matches FileDispositionInfo.
            if unsafe {
                SetFileInformationByHandle(
                    handle,
                    FileDispositionInfo,
                    (&info as *const FILE_DISPOSITION_INFO).cast(),
                    size_of::<FILE_DISPOSITION_INFO>() as u32,
                )
            } == 0
            {
                return Err(errno(io::Error::last_os_error()));
            }
            Ok(())
        }
        _ => Err(errno(error)),
    }
}

/// Align Win32 error codes with libuv (`uv_translate_sys_error`) used by Node.
pub fn errno_name(code: i32) -> Option<&'static str> {
    Some(match code as u32 {
        ERROR_ACCESS_DENIED => "EPERM",
        ERROR_CANNOT_MAKE | ERROR_INVALID_ACCESS => "EACCES",
        ERROR_ALREADY_EXISTS | ERROR_FILE_EXISTS => "EEXIST",
        ERROR_BAD_PATHNAME | ERROR_FILE_NOT_FOUND | ERROR_NO_MORE_FILES | ERROR_PATH_NOT_FOUND => {
            "ENOENT"
        }
        ERROR_BROKEN_PIPE => "EPIPE",
        ERROR_DIRECTORY => "ENOTDIR",
        ERROR_DIR_NOT_EMPTY => "ENOTEMPTY",
        ERROR_DISK_FULL | ERROR_HANDLE_DISK_FULL => "ENOSPC",
        ERROR_FILENAME_EXCED_RANGE => "ENAMETOOLONG",
        ERROR_INVALID_NAME | ERROR_INVALID_PARAMETER => "EINVAL",
        ERROR_NOT_SAME_DEVICE => "EXDEV",
        ERROR_OPEN_FAILED => "EIO",
        ERROR_SHARING_VIOLATION | ERROR_LOCK_VIOLATION => "EBUSY",
        ERROR_STOPPED_ON_SYMLINK | ERROR_CANT_RESOLVE_FILENAME => "ELOOP",
        ERROR_TOO_MANY_OPEN_FILES => "EMFILE",
        ERROR_WRITE_PROTECT => "EROFS",
        _ => return None,
    })
}
