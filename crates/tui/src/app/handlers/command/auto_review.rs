use crate::app::runtime::send_request;
use crate::app::runtime::RuntimeTx;
use crate::app::state::LogKind;
use crate::app::{AppState, PendingRpc, PendingRpcSlot};
use crate::protocol::{methods, AutoReviewConfigureParams, AutoReviewConfigureParamsAction};

fn action(args: &str) -> Option<&'static str> {
    match args {
        "" | "workspace" => Some("pick"),
        "global" => Some("global"),
        "status" => Some("status"),
        "off" | "ask" => Some("off"),
        "auto" => Some("auto"),
        _ => None,
    }
}

pub(super) fn handle(app: &mut AppState, tx: &mut dyn RuntimeTx, args: &str) {
    let Some(action) = action(args) else {
        app.push_line(
            LogKind::Error,
            "usage: /auto-approve [workspace|global|status|ask|auto|off]",
        );
        return;
    };
    if !app.runtime_info.supports_auto_review_configure {
        app.push_line(
            LogKind::Error,
            "Auto approve settings are unavailable in this runtime.",
        );
        return;
    }
    if app.rpc_pending.has_slot(PendingRpcSlot::AutoReview)
        || (matches!(action, "pick" | "global" | "auto")
            && app.runtime_info.active_run_id.is_some())
    {
        app.push_line(
            LogKind::Status,
            "Wait for the current run or Auto approve setup to finish.",
        );
        return;
    }
    let id = tx.next_id();
    app.rpc_pending.insert(id.clone(), PendingRpc::AutoReview);
    let params = AutoReviewConfigureParams {
        action: Some(AutoReviewConfigureParamsAction::from(action.to_owned())),
    };
    if let Err(error) = send_request::<methods::AutoReviewConfigure>(tx, &id, &params) {
        app.rpc_pending.remove_slot(PendingRpcSlot::AutoReview);
        app.push_error_report("send Auto approve request", error.to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::action;

    #[test]
    fn maps_workspace_and_global_auto_approve_subcommands() {
        assert_eq!(action(""), Some("pick"));
        assert_eq!(action("workspace"), Some("pick"));
        assert_eq!(action("global"), Some("global"));
        assert_eq!(action("status"), Some("status"));
        assert_eq!(action("off"), Some("off"));
        assert_eq!(action("ask"), Some("off"));
        assert_eq!(action("auto"), Some("auto"));
        assert_eq!(action("google"), None);
        assert_eq!(action("off extra"), None);
    }
}
