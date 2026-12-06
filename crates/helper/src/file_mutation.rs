#[cfg(unix)]
#[path = "file_mutation/unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "file_mutation/windows.rs"]
mod platform;

use std::ffi::OsString;
use std::io::{self, Read};
use std::path::{Path, MAIN_SEPARATOR};

const SOURCE_CHANGED: &str = "source_changed_after_approval";
const PARENT_CHANGED: &str = "destination_parent_changed_after_approval";
const PATH_CHANGED: &str = "destination_path_changed_after_approval";
const INVALID_BINDING: &str = "invalid_destination_binding";

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct SourceIdentity {
    pub(crate) dev: u64,
    pub(crate) ino: u64,
    pub(crate) size: u64,
    pub(crate) mtime_ns: i128,
    pub(crate) ctime_ns: i128,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct DirectoryIdentity {
    pub(crate) dev: u64,
    pub(crate) ino: u64,
    pub(crate) birthtime_ns: i128,
}

/// Normalize 64-bit inode values across Rust (`u64`) and Node 22 `BigIntStats`
/// (which can format high-bit inodes as signed two's-complement `i64`).
pub(crate) fn parse_inode_u64(raw: &str) -> Option<u64> {
    raw.parse::<u64>()
        .ok()
        .or_else(|| raw.parse::<i64>().ok().map(|signed| signed as u64))
}

fn parse_source_identity(raw: &str) -> Option<SourceIdentity> {
    let mut parts = raw.split(':');
    let dev = parts.next()?.parse::<u64>().ok()?;
    let ino = parse_inode_u64(parts.next()?)?;
    let size = parts.next()?.parse::<u64>().ok()?;
    let mtime_ns = parts.next()?.parse::<i128>().ok()?;
    let ctime_ns = parts.next()?.parse::<i128>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some(SourceIdentity {
        dev,
        ino,
        size,
        mtime_ns,
        ctime_ns,
    })
}

fn parse_directory_identity(raw: &str) -> Option<DirectoryIdentity> {
    let mut parts = raw.split(':');
    let dev = parts.next()?.parse::<u64>().ok()?;
    let ino = parse_inode_u64(parts.next()?)?;
    let birthtime_ns = parts.next()?.parse::<i128>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some(DirectoryIdentity {
        dev,
        ino,
        birthtime_ns,
    })
}

pub fn run(args: impl Iterator<Item = OsString>, mut stdin: impl Read) -> Result<(), String> {
    let [kind, source, target, identity, mode, parent, parent_identity, tail] =
        <[_; 8]>::try_from(args.collect::<Vec<_>>()).map_err(|_| "EINVAL")?;
    let kind = kind.to_str().ok_or("EINVAL")?;
    if !matches!(kind, "create" | "move" | "delete") {
        return Err("EINVAL".into());
    }

    let mut content = Vec::new();
    if kind != "delete" {
        stdin.read_to_end(&mut content).map_err(errno)?;
    }
    let identity_str = identity.to_str();
    if kind != "create" {
        let stat = platform::Stat::read(Path::new(&source)).map_err(errno)?;
        let expected = identity_str
            .and_then(parse_source_identity)
            .ok_or_else(|| SOURCE_CHANGED.to_owned())?;
        if !stat.is_file() || stat.source_identity() != expected {
            return Err(SOURCE_CHANGED.to_owned());
        }
    }
    if kind != "delete" {
        create(
            Path::new(&target),
            mode.to_str().ok_or("EINVAL")?,
            Path::new(&parent),
            parent_identity.to_str().ok_or("EINVAL")?,
            tail.to_str().ok_or(INVALID_BINDING)?,
            &content,
        )?;
    }
    if kind != "create" {
        let expected = identity_str
            .and_then(parse_source_identity)
            .ok_or_else(|| SOURCE_CHANGED.to_owned());
        let remove = expected.and_then(|exp| platform::unlink_verified(Path::new(&source), &exp));
        if kind == "move" {
            remove
                .map_err(|error| format!("move_destination_created_source_not_removed: {error}"))?;
        } else {
            remove?;
        }
    }
    Ok(())
}

fn create(
    target: &Path,
    mode: &str,
    parent: &Path,
    parent_identity: &str,
    tail: &str,
    content: &[u8],
) -> Result<(), String> {
    let segments = tail.split(MAIN_SEPARATOR).collect::<Vec<_>>();
    if segments.iter().any(|segment| {
        matches!(*segment, "" | "." | "..") || (cfg!(windows) && segment.contains(['/', ':']))
    }) || parent.join(tail).as_os_str() != target.as_os_str()
    {
        return Err(INVALID_BINDING.into());
    }
    let expected_parent =
        parse_directory_identity(parent_identity).ok_or_else(|| PARENT_CHANGED.to_owned())?;
    let parsed_mode = mode.parse::<u32>().map_err(|_| "EINVAL")?;
    platform::create_in_parent(
        parent,
        &expected_parent,
        &segments,
        target,
        parsed_mode,
        mode != "438",
        content,
    )
}

pub(crate) fn errno(error: io::Error) -> String {
    if let Some(code) = error.raw_os_error().and_then(platform::errno_name) {
        return code.to_owned();
    }
    match error.kind() {
        io::ErrorKind::NotFound => "ENOENT",
        io::ErrorKind::PermissionDenied => "EACCES",
        io::ErrorKind::AlreadyExists => "EEXIST",
        io::ErrorKind::InvalidInput => "EINVAL",
        io::ErrorKind::Interrupted => "EINTR",
        io::ErrorKind::BrokenPipe => "EPIPE",
        io::ErrorKind::WriteZero => "EIO",
        _ => return error.to_string(),
    }
    .to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_signed_and_unsigned_64bit_inodes() {
        let high_bit = 0x8000_0000_0000_0000_u64;
        assert_eq!(parse_inode_u64(&high_bit.to_string()), Some(high_bit));
        assert_eq!(parse_inode_u64("-9223372036854775808"), Some(high_bit));
        assert_eq!(parse_inode_u64("-1"), Some(u64::MAX));
        assert_eq!(parse_inode_u64("18446744073709551615"), Some(u64::MAX));
    }
}
