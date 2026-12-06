pub(crate) mod effect;
pub(crate) mod frame;
#[cfg(test)]
mod frame_tests;
#[cfg(test)]
mod perf_bench_tests;

pub(crate) mod goal;
pub(crate) mod handlers;
pub(crate) mod image_preview;
pub(crate) mod log_wrap;
pub(crate) mod markdown;
pub(crate) mod render;
pub(crate) mod runtime;
pub(crate) mod self_update;
pub(crate) mod startup_confirmations;
pub(crate) mod state;
pub(crate) mod theme;
pub(crate) mod transcript;
pub(crate) mod util;
pub(crate) mod view;

mod app_state;

pub(crate) use app_state::{
    insert_pending_prompt_ordered, PendingRpc, PendingRpcSlot, RemoteConnection, SandboxCommandRpc,
};

pub(crate) use crate::app::state::{
    ConfirmDialogState, ConfirmMode, ConfirmSlot, ContextPanelState, CursorPhase, LocalPanel,
    ModelListMode, ModelListPanelState, ModelListViewMode, ModelPickerState, ModelSetScope,
    OverlayState, PasteTarget, PickDialogItem, PromptDialogState, PromptSlot, ProviderPickerState,
    QueueSteerPicker, ReasoningPickerState, RuntimeDialogKind, RuntimePickDialog, RuntimePickList,
    RuntimePickListKind, SandboxPickerState, SelectionProjectionId, SelectionRange,
    SessionListPanelState, SkillsListItemState, SkillsListPanelState, SkillsScopeFilter,
    StatusLineMode, SyncPhase, ThemeListPanelState, TranscriptHitMap, VisibleRuntimeDialogRef,
    WrappedLogCache, WrappedLogRow,
};
pub(crate) use app_state::{
    ActiveRunSubmitMode, AppState, ErrorDetailMode, InFlightSteer, LogComponentSpan, ModelFastMode,
    PendingPromptRun, PendingShellResult, PermissionPreviewRecord, PROMPT_DISPATCH_MAX_ATTEMPTS,
    PROMPT_DISPATCH_RETRY_BACKOFF,
};
