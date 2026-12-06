mod common;

use common::{assert_code, helper};
use std::env;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::path::{Path, PathBuf, MAIN_SEPARATOR_STR};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicUsize, Ordering};

struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = env::temp_dir().join(format!(
            "codelia-helper-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(PathBuf::from(js_stat("node", &path, "realpathSync(p)")))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn js_stat(js: &str, path: &Path, result: &str) -> String {
    let script = format!(
        "const {{ lstatSync, realpathSync }} = require('node:fs'); \
         const p = process.argv[1], s = lstatSync(p, {{ bigint: true }}); \
         process.stdout.write({result});"
    );
    let output = Command::new(js)
        .args(["-e", &script, "--"])
        .arg(path)
        .output()
        .unwrap_or_else(|error| panic!("could not start {js} for lstat comparison: {error}"));
    assert_code(&output, 0);
    String::from_utf8(output.stdout).unwrap()
}

fn directory_identity(js: &str, path: &Path) -> String {
    js_stat(js, path, "[s.dev,s.ino,s.birthtimeNs].join(':')")
}

fn source_identity(js: &str, path: &Path) -> String {
    js_stat(
        js,
        path,
        "[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':')",
    )
}

fn mutate(
    kind: &str,
    source: Option<(&Path, &str)>,
    destination: Option<(&Path, &Path, &str, &str)>,
    mode: &str,
    input: &[u8],
) -> Output {
    let (source, source_id) = source.unwrap_or((Path::new(""), ""));
    let (parent, target, parent_id, tail) =
        destination.unwrap_or((Path::new(""), Path::new(""), "", ""));
    helper(
        [
            OsStr::new("file-mutation"),
            OsStr::new("--"),
            OsStr::new(kind),
            source.as_os_str(),
            target.as_os_str(),
            OsStr::new(source_id),
            OsStr::new(mode),
            parent.as_os_str(),
            OsStr::new(parent_id),
            OsStr::new(tail),
        ],
        input,
    )
}

fn create(parent: &Path, target: &Path, parent_id: &str, tail: &str) -> Output {
    mutate(
        "create",
        None,
        Some((parent, target, parent_id, tail)),
        "438",
        b"new",
    )
}

fn assert_error(output: &Output, code: &str) {
    assert_code(output, 1);
    assert_eq!(String::from_utf8_lossy(&output.stderr), code);
    assert!(output.stdout.is_empty());
}

#[test]
fn create_move_delete_accept_node_and_bun_nanosecond_identities() {
    let scratch = Scratch::new();
    let parent = &scratch.0;
    for js in ["node", "bun"] {
        let parent_id = directory_identity(js, parent);
        let tail = format!("{js}{MAIN_SEPARATOR_STR}source");
        let source = parent.join(&tail);
        let binary = b"a\0b\xff\n";
        let created = mutate(
            "create",
            None,
            Some((parent, &source, &parent_id, &tail)),
            "384",
            binary,
        );
        assert_code(&created, 0);
        assert_eq!(fs::read(&source).unwrap(), binary);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&source).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }

        let tail = format!("{js}{MAIN_SEPARATOR_STR}target");
        let target = parent.join(&tail);
        let moved = mutate(
            "move",
            Some((&source, &source_identity(js, &source))),
            Some((parent, &target, &parent_id, &tail)),
            "438",
            binary,
        );
        assert_code(&moved, 0);
        assert!(!source.exists());
        assert_eq!(fs::read(&target).unwrap(), binary);

        let deleted = mutate(
            "delete",
            Some((&target, &source_identity(js, &target))),
            None,
            "438",
            b"",
        );
        assert_code(&deleted, 0);
        assert!(!target.exists());
    }
}

#[test]
fn changed_source_is_retained() {
    let scratch = Scratch::new();
    let source = scratch.0.join("source");
    fs::write(&source, b"approved").unwrap();
    let identity = source_identity("node", &source);
    fs::write(&source, b"changed after approval").unwrap();
    assert_error(
        &mutate("delete", Some((&source, &identity)), None, "438", b""),
        "source_changed_after_approval",
    );
    assert_eq!(fs::read(source).unwrap(), b"changed after approval");
}

#[test]
fn replacement_at_the_source_path_is_retained() {
    let scratch = Scratch::new();
    let source = scratch.0.join("source");
    let original = scratch.0.join("original");
    fs::write(&source, b"approved").unwrap();
    let identity = source_identity("node", &source);
    fs::rename(&source, &original).unwrap();
    fs::write(&source, b"replaced").unwrap();
    assert_error(
        &mutate("delete", Some((&source, &identity)), None, "438", b""),
        "source_changed_after_approval",
    );
    assert_eq!(fs::read(source).unwrap(), b"replaced");
    assert_eq!(fs::read(original).unwrap(), b"approved");
}

#[test]
fn replaced_parent_is_rejected() {
    let scratch = Scratch::new();
    let parent = scratch.0.join("parent");
    fs::create_dir(&parent).unwrap();
    let identity = directory_identity("node", &parent);
    fs::rename(&parent, scratch.0.join("old-parent")).unwrap();
    fs::create_dir(&parent).unwrap();
    let target = parent.join("target");
    assert_error(
        &create(&parent, &target, &identity, "target"),
        "destination_parent_changed_after_approval",
    );
    assert!(!target.exists());
}

#[test]
fn traversal_and_mismatched_targets_are_rejected() {
    let scratch = Scratch::new();
    let parent = &scratch.0;
    let identity = directory_identity("node", parent);
    let target = parent.join("target");
    for tail in [
        "".into(),
        "different".into(),
        format!(".{MAIN_SEPARATOR_STR}target"),
        format!("nested{MAIN_SEPARATOR_STR}..{MAIN_SEPARATOR_STR}target"),
        format!("nested{MAIN_SEPARATOR_STR}{MAIN_SEPARATOR_STR}target"),
    ] {
        assert_error(
            &create(parent, &target, &identity, &tail),
            "invalid_destination_binding",
        );
    }
    assert!(fs::read_dir(parent).unwrap().next().is_none());
}

#[test]
fn rejects_file_as_intermediate_directory() {
    let scratch = Scratch::new();
    let parent = &scratch.0;
    fs::write(parent.join("blocked"), b"existing").unwrap();
    let tail = format!("blocked{MAIN_SEPARATOR_STR}target");
    assert_error(
        &create(
            parent,
            &parent.join(&tail),
            &directory_identity("node", parent),
            &tail,
        ),
        "destination_path_changed_after_approval",
    );
}

#[cfg(unix)]
#[test]
fn exclusive_nofollow_create_rejects_a_symlink() {
    use std::os::unix::fs::symlink;

    let scratch = Scratch::new();
    let parent = &scratch.0;
    let linked = parent.join("linked");
    let target = parent.join("target");
    fs::write(&linked, b"original").unwrap();
    symlink(&linked, &target).unwrap();
    assert_error(
        &create(
            parent,
            &target,
            &directory_identity("node", parent),
            "target",
        ),
        "EEXIST",
    );
    assert_eq!(fs::read(&linked).unwrap(), b"original");
    assert!(fs::symlink_metadata(target).unwrap().is_symlink());
}

#[test]
fn reports_missing_source_with_errno() {
    let scratch = Scratch::new();
    let args = [
        OsString::from("file-mutation"),
        "delete".into(),
        scratch.0.join("missing").into_os_string(),
        "".into(),
        "invalid".into(),
        "438".into(),
        "".into(),
        "".into(),
        "".into(),
    ];
    assert_error(&helper(args, b""), "ENOENT");
}
