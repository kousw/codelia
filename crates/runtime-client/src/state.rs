/// Connection lifecycle, independent of the runtime's agent run status.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConnectionState {
    Connecting,
    Handshaking,
    Connected { generation: u64 },
    Reconnecting { attempt: u32 },
    Disconnected { reason: String },
}
