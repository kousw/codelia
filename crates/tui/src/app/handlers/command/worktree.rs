use crate::app::handlers::worktree::{self, WorktreeOperation};
use crate::app::runtime::RuntimeTx;
use crate::app::state::LogKind;
use crate::app::AppState;
use crate::protocol::{WorktreeCreateParams, WorktreeRemoveParams};

const USAGE: &str = "usage: /worktree [list|create [name] [--detach] [--base <ref>]|remove <target> [--force]|prune]";

pub(super) fn handle(app: &mut AppState, tx: &mut dyn RuntimeTx, args: &str) {
    match shell_words::split(args).ok().and_then(|args| parse(&args)) {
        Some(operation) => worktree::request(app, tx, operation, false),
        None => app.push_line(LogKind::Error, USAGE),
    }
}

fn parse(args: &[String]) -> Option<WorktreeOperation> {
    let mut args = args.iter().map(String::as_str);
    let operation = match args.next() {
        None => WorktreeOperation::List,
        Some("list") if args.next().is_none() => WorktreeOperation::List,
        Some("prune") if args.next().is_none() => WorktreeOperation::Prune,
        Some("create") => {
            let mut params = WorktreeCreateParams::default();
            while let Some(arg) = args.next() {
                match arg {
                    "--detach" if params.detach.is_none() => params.detach = Some(true),
                    "--base" if params.base_ref.is_none() => {
                        params.base_ref =
                            Some(args.next().filter(|value| is_operand(value))?.to_owned());
                    }
                    name if params.name.is_none() && is_operand(name) => {
                        params.name = Some(name.to_owned())
                    }
                    _ => return None,
                }
            }
            WorktreeOperation::Create(params)
        }
        Some("remove") => {
            let target = args.next().filter(|value| is_operand(value))?.to_owned();
            let force = match (args.next(), args.next()) {
                (None, None) => false,
                (Some("--force"), None) => true,
                _ => return None,
            };
            WorktreeOperation::Remove(WorktreeRemoveParams {
                target,
                force: Some(force),
            })
        }
        _ => return None,
    };
    Some(operation)
}

fn is_operand(arg: &str) -> bool {
    !arg.trim().is_empty() && !arg.starts_with('-')
}
