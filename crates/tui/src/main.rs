mod app;
mod entry;
mod event_loop;
use codelia_protocol as protocol;

use crate::app::frame::inline_viewport_height;
use crate::app::runtime::host::RuntimeHost;
use crate::app::runtime::launch::RuntimeLaunch;
use crate::app::runtime::{send_initialize, RuntimeLaunchConfig};
use crate::entry::launch_context::parse_launch_context_from_args;
use crate::entry::remote_connection::RemoteStartup;
use crate::entry::run_loop::{run_tui_loop, RunLoopTerminal, WakeHub};
use codelia_runtime_client::SshExecConfig;

use crate::entry::bootstrap::{
    apply_resume_startup, build_initial_app, request_initial_model_list,
};
use crate::entry::cli::{
    debug_perf_enabled, debug_print_enabled, diagnostics_enabled, parse_basic_cli_mode,
    parse_color_scheme_arg, parse_image_protocol_arg, parse_initial_message, parse_remote_launch,
    parse_resume_mode, parse_sandbox_mode_arg, parse_terminal_mode, print_basic_help,
    resolve_version_label, BasicCliMode,
};
use crate::entry::terminal::{
    restore_inline_cursor, set_mouse_capture, setup_terminal, TerminalRestoreGuard,
};
use crate::entry::terminal_mode::{resolve_terminal_mode, TerminalEnvironmentFacts};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    match parse_basic_cli_mode() {
        BasicCliMode::Help => {
            print_basic_help();
            return Ok(());
        }
        BasicCliMode::Version => {
            println!("{}", resolve_version_label());
            return Ok(());
        }
        BasicCliMode::Run => {}
    }
    let launch_context = parse_launch_context_from_args(std::env::args().skip(1))
        .map_err(|message| std::io::Error::new(std::io::ErrorKind::InvalidInput, message))?;
    let remote = parse_remote_launch(&launch_context)
        .map_err(|message| std::io::Error::new(std::io::ErrorKind::InvalidInput, message))?;
    crate::entry::run_loop::install_shutdown_signal_handlers()?;
    let requested_terminal_mode = parse_terminal_mode()
        .map_err(|message| std::io::Error::new(std::io::ErrorKind::InvalidInput, message))?;
    let terminal_selection =
        resolve_terminal_mode(requested_terminal_mode, TerminalEnvironmentFacts::capture());
    let terminal_mode = terminal_selection.resolved;
    let resume_mode = parse_resume_mode();
    let mut pending_initial_message = parse_initial_message();
    let debug_print = debug_print_enabled();
    let debug_perf = debug_perf_enabled();
    let diagnostics = diagnostics_enabled();
    let requested_color_scheme = parse_color_scheme_arg()
        .map_err(|message| std::io::Error::new(std::io::ErrorKind::InvalidInput, message))?;
    if let Some(scheme) = requested_color_scheme.as_deref() {
        crate::app::theme::apply_color_scheme(scheme);
    }
    crate::app::markdown::warm_highlight_assets();
    let requested_image_protocol = parse_image_protocol_arg()
        .map_err(|message| std::io::Error::new(std::io::ErrorKind::InvalidInput, message))?;
    let sandbox_mode = parse_sandbox_mode_arg()
        .map_err(|message| std::io::Error::new(std::io::ErrorKind::InvalidInput, message))?;
    let runtime_launch = launch_context
        .runtime
        .as_ref()
        .map(|runtime| RuntimeLaunchConfig {
            command: &runtime.command,
            args: &runtime.args,
        });
    let wake_hub = WakeHub::new();
    let mut app = build_initial_app(
        debug_print,
        debug_perf,
        diagnostics,
        pending_initial_message.as_deref(),
    );
    let mut runtime = if let Some(remote) = remote {
        let mut config = SshExecConfig {
            sandbox_mode: sandbox_mode.as_ref().map(|(_, mode)| mode.clone()),
            ..SshExecConfig::default()
        };
        if let Some(command) = remote.command {
            config.remote_command = command;
        }
        app.remote = Some(crate::app::RemoteConnection::new(remote.target));
        // Local-relative paths in /image stay anchored on the client.
        app.active_checkout_root = std::env::current_dir()?;
        RuntimeHost::remote(config, wake_hub.runtime_notifier())
    } else {
        let launch = RuntimeLaunch::capture(
            runtime_launch.as_ref(),
            sandbox_mode
                .as_ref()
                .map(|(flag, mode)| (*flag, mode.as_str())),
            launch_context.validated_env_origin(),
        )?;
        app.worktree_open_availability = launch.availability;
        app.active_checkout_root = launch.startup_cwd.clone();
        RuntimeHost::start(launch, wake_hub.runtime_notifier())?
    };
    let run_result = (|| -> Result<(), Box<dyn std::error::Error>> {
        let local_initialize_id = if app.remote.is_none() {
            let (_, tx) = runtime.active_parts();
            let id = tx.next_id();
            send_initialize(tx, &id)?;
            Some(id)
        } else {
            None
        };
        if debug_print {
            app.push_line(
                crate::app::state::LogKind::Status,
                format!(
                    "terminal mode: requested={} resolved={} reason={}",
                    terminal_selection.requested,
                    terminal_selection.resolved,
                    terminal_selection.reason
                ),
            );
        }
        app.terminal_uses_alternate_screen = terminal_mode.uses_alternate_screen();
        app.cli_color_scheme_override = requested_color_scheme.is_some();
        app.cli_image_protocol_override = requested_image_protocol.is_some();
        app.image_preview.policy = crate::entry::terminal::image_preview_policy(
            terminal_mode,
            requested_image_protocol.as_deref(),
        );
        let inline_height = if terminal_mode.uses_inline_scrollback() {
            let (terminal_width, terminal_height) = crossterm::terminal::size()?;
            inline_viewport_height(&mut app, terminal_width, terminal_height)
        } else {
            1
        };
        let mut restore_guard = TerminalRestoreGuard::new(terminal_mode)
            .with_preview_image(app.image_preview.policy.kitty_id);
        let mut terminal = setup_terminal(terminal_mode, inline_height)?;
        app.mouse_capture_enabled = terminal_mode.default_mouse_capture();
        set_mouse_capture(&mut terminal, app.mouse_capture_enabled);
        let remote_startup = if let Some(initialize_id) = local_initialize_id {
            let (_, tx) = runtime.active_parts();
            request_initial_model_list(&mut app, tx);
            apply_resume_startup(&mut app, tx, resume_mode, initialize_id);
            None
        } else {
            let mut startup = RemoteStartup::new(resume_mode);
            startup.connect(&mut app, &mut runtime, std::time::Instant::now());
            Some(startup)
        };

        let loop_result = run_tui_loop(
            &mut app,
            RunLoopTerminal::new(&mut terminal, terminal_mode),
            &mut runtime,
            remote_startup,
            &mut pending_initial_message,
            wake_hub,
            &mut restore_guard,
        );
        restore_guard.set_preview_image(app.image_preview.policy.kitty_id);

        if terminal_mode.uses_inline_scrollback() {
            restore_inline_cursor(&mut terminal);
        }
        loop_result
    })();
    let checkout = runtime.switched_cwd().map(std::path::Path::to_path_buf);
    let shutdown_result = runtime.shutdown();
    if let Some(checkout) = checkout {
        eprintln!(
            "[codelia-tui] Final checkout: {}",
            checkout.to_string_lossy().replace(char::is_control, " ")
        );
    }
    run_result?;
    shutdown_result?;
    Ok(())
}

#[cfg(test)]
mod main_tests;
