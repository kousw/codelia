use std::path::PathBuf;

/// Workspace coordinates in the target machine's filesystem.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RuntimeTarget {
    Local { cwd: PathBuf },
    Ssh(crate::RemoteTarget),
}
