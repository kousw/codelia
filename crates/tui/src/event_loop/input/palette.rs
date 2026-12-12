use super::{AppState, KeyCode, KeyModifiers, LocalPanel};
use crate::app::state::ui::palette::HelpPanel;

pub(super) fn indicator_key(app: &mut AppState, key: KeyCode, mods: KeyModifiers) -> Option<bool> {
    use crate::app::state::ui::indicator::Pattern;
    let Some(LocalPanel::Indicator(style)) = &mut app.overlays.local_panel else {
        return None;
    };
    if !mods.is_empty() && key != KeyCode::BackTab {
        return Some(false);
    }
    match key {
        KeyCode::Up => style.pattern = style.pattern.step(-1),
        KeyCode::Down => style.pattern = style.pattern.step(1),
        KeyCode::PageUp => style.pattern = style.pattern.step(-8),
        KeyCode::PageDown => style.pattern = style.pattern.step(8),
        KeyCode::Home => style.pattern = Pattern::ALL[0],
        KeyCode::End => style.pattern = Pattern::ALL[Pattern::ALL.len() - 1],
        KeyCode::Left => style.step_color(-1),
        KeyCode::Right => style.step_color(1),
        KeyCode::Tab => style.layout = style.layout.step(1),
        KeyCode::BackTab => style.layout = style.layout.step(-1),
        KeyCode::Char('r') => *style = Default::default(),
        KeyCode::Esc | KeyCode::F(4) => app.overlays.local_panel = None,
        KeyCode::Enter => {
            app.indicator = *style;
            app.overlays.local_panel = None;
        }
        _ => return Some(false),
    }
    Some(true)
}

pub(super) fn help_key(app: &mut AppState, key: KeyCode, mods: KeyModifiers) -> Option<bool> {
    let Some(LocalPanel::Help(panel)) = &mut app.overlays.local_panel else {
        return None;
    };
    if key == KeyCode::Char('h') && mods == KeyModifiers::ALT {
        app.overlays.local_panel = None;
        return Some(true);
    }
    let count = panel.entries().len();
    let detail = panel.detail;
    let cursor = &mut panel.selected;
    let last = count.saturating_sub(1);
    match key {
        KeyCode::Esc if detail => panel.detail = false,
        KeyCode::Esc => app.overlays.local_panel = None,
        KeyCode::Enter if detail => panel.detail = false,
        KeyCode::Enter if count > 0 => panel.detail = true,
        KeyCode::Tab => {
            *panel = HelpPanel {
                shortcuts: !panel.shortcuts,
                ..Default::default()
            }
        }
        KeyCode::Up | KeyCode::PageUp => {
            *cursor = cursor.saturating_sub(if key == KeyCode::Up { 1 } else { 5 })
        }
        KeyCode::Down | KeyCode::PageDown => {
            *cursor = (*cursor + if key == KeyCode::Down { 1 } else { 5 }).min(last)
        }
        KeyCode::Home => *cursor = 0,
        KeyCode::End => *cursor = last,
        KeyCode::Backspace if !detail => {
            panel.query.pop();
            panel.selected = 0;
        }
        KeyCode::Char(c)
            if !detail && !mods.intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
        {
            panel.query.push(c);
            panel.selected = 0;
        }
        _ => return Some(false),
    }
    Some(true)
}

// Only a deliberate arrow selection changes Enter. A plain typed command
// continues through the regular command handler, including all its checks.
pub(super) fn command_key(app: &mut AppState, key: KeyCode, mods: KeyModifiers) -> bool {
    if !mods.is_empty()
        || !matches!(
            key,
            KeyCode::Up | KeyCode::Down | KeyCode::Enter | KeyCode::Tab
        )
    {
        return false;
    }
    let Some(menu) = app.command_menu() else {
        return false;
    };
    let n = menu.choices.len();
    if n == 0 {
        return false;
    }
    let selected = app.menu_focus.selected.filter(|i| *i < n);
    match key {
        KeyCode::Down | KeyCode::Up => {
            app.menu_focus.selected = Some(if key == KeyCode::Down {
                selected.map_or(0, |i| (i + 1) % n)
            } else {
                selected.map_or(n - 1, |i| (i + n - 1) % n)
            });
            true
        }
        KeyCode::Tab | KeyCode::Enter => {
            if selected.is_none() && !(menu.argument && key == KeyCode::Tab) {
                return false;
            }
            let text = app.input.current();
            let start = text.trim_end_matches(|c: char| !c.is_whitespace()).len();
            if selected.is_none() && n > 1 {
                let shared = menu.common_prefix();
                if let Some(extra) = shared.strip_prefix(&text[start..]) {
                    if !extra.is_empty() {
                        app.input.insert_str(extra);
                    }
                }
                return true;
            }
            let index = selected.unwrap_or(0);
            let suffix = if key == KeyCode::Tab || menu.argument {
                " "
            } else {
                ""
            };
            app.input.set_from(&format!(
                "{}{}{suffix}",
                &text[..start],
                menu.choices[index].token
            ));
            app.menu_focus = Default::default();
            key == KeyCode::Tab || menu.argument
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::runtime::MockRuntimeTx;
    use crate::app::{PendingRpc, PendingRpcSlot};

    fn press(app: &mut AppState, tx: &mut MockRuntimeTx, key: KeyCode, mods: KeyModifiers) {
        if super::super::handle_non_main_key(app, key, mods, tx, &mut vec![]).is_none() {
            super::super::handle_main_key(
                app,
                key,
                mods,
                tx,
                &mut vec![],
                std::time::Instant::now(),
            );
        }
    }

    #[test]
    fn gallery_is_local_and_only_applies_on_enter() {
        use crate::app::state::ui::indicator::{Layout, Pattern};
        use std::time::Duration;
        let mut app = AppState::default();
        let mut tx = MockRuntimeTx::default();
        app.input.set_from("日本語の下書き");
        for close in [KeyCode::Esc, KeyCode::Enter] {
            press(&mut app, &mut tx, KeyCode::F(4), KeyModifiers::NONE);
            assert!(app.update_spinner(app.spinner_last_tick + Duration::from_secs(1)));
            for key in [
                KeyCode::PageDown,
                KeyCode::Right,
                KeyCode::Right,
                KeyCode::Tab,
                close,
            ] {
                press(&mut app, &mut tx, key, KeyModifiers::NONE);
            }
            assert_eq!(app.input.current(), "日本語の下書き");
            assert!(!app.update_spinner(app.spinner_last_tick + Duration::from_secs(1)));
            assert!(app.overlays.local_panel.is_none());
            assert!(app.log.is_empty() && tx.sent.is_empty());
            if close == KeyCode::Esc {
                assert_eq!(app.indicator, Default::default());
            }
        }
        assert_eq!(app.indicator.pattern, Pattern::Orbit);
        assert_eq!(app.indicator.color_name(), "ocean");
        assert_eq!(app.indicator.layout, Layout::Live);
        app.input.set_from("/indicator comet rose timer");
        press(&mut app, &mut tx, KeyCode::Enter, KeyModifiers::NONE);
        assert_eq!(app.indicator.pattern, Pattern::Comet);
        let saved = app.indicator;
        app.input.set_from("/indicator orbit invalid live");
        press(&mut app, &mut tx, KeyCode::Enter, KeyModifiers::NONE);
        assert_eq!(app.indicator, saved);
        assert_eq!(app.input.current(), "/indicator orbit invalid live");
        app.input.set_from("/indicator");
        press(&mut app, &mut tx, KeyCode::Enter, KeyModifiers::NONE);
        assert!(matches!(
            app.overlays.local_panel,
            Some(LocalPanel::Indicator(_))
        ));
        assert!(tx.sent.is_empty());
    }

    #[test]
    fn f3_only_toggles_local_run_motion() {
        let mut app = AppState::default();
        let mut tx = MockRuntimeTx::default();
        app.input.set_from("draft");
        for enabled in [false, true] {
            press(&mut app, &mut tx, KeyCode::F(3), KeyModifiers::NONE);
            assert_eq!(app.run_motion_enabled, enabled);
            assert_eq!(app.input.current(), "draft");
            assert!(app.log.is_empty());
            assert!(tx.sent.is_empty());
        }
    }

    #[test]
    fn esc_preserves_draft_while_starting_running_and_cancelling() {
        let mut app = AppState::default();
        let mut tx = MockRuntimeTx::default();
        app.input.set_from("下書き\n続き");
        app.rpc_pending.insert("start".into(), PendingRpc::RunStart);
        press(&mut app, &mut tx, KeyCode::Esc, KeyModifiers::NONE);
        assert!(tx.sent.is_empty());
        app.rpc_pending.remove_slot(PendingRpcSlot::RunStart);
        app.runtime_info.active_run_id = Some("run".into());
        app.update_run_status("running".into());
        for _ in 0..2 {
            press(&mut app, &mut tx, KeyCode::Esc, KeyModifiers::NONE);
        }
        assert_eq!(tx.sent.len(), 1);
        assert_eq!(tx.sent[0]["method"], "run.cancel");
        assert_eq!(app.input.current(), "下書き\n続き");
        assert!(app.cleared_draft.is_none());
    }

    #[test]
    fn idle_undo_is_single_use_and_never_overwrites_a_new_draft() {
        let mut app = AppState::default();
        let mut tx = MockRuntimeTx::default();
        app.input.set_from("日本語\n二行目");
        app.input.cursor = 2;
        press(&mut app, &mut tx, KeyCode::Esc, KeyModifiers::NONE);
        assert!(app.input.buffer.is_empty());
        app.input.set_from("new");
        press(&mut app, &mut tx, KeyCode::Char('z'), KeyModifiers::CONTROL);
        assert_eq!(app.input.current(), "new");
        app.input.clear();
        press(&mut app, &mut tx, KeyCode::Char('z'), KeyModifiers::CONTROL);
        assert_eq!(app.input.current(), "日本語\n二行目");
        assert_eq!(app.input.cursor, 2);
        app.input.clear();
        assert!(!app.restore_idle_draft());
        assert!(tx.sent.is_empty());
    }

    #[test]
    fn slash_arrows_and_tab_keep_nested_arguments_selectable() {
        let mut app = AppState::default();
        let mut tx = MockRuntimeTx::default();
        app.input.record_history("previous");
        app.input.set_from("/");
        for key in [KeyCode::Up, KeyCode::Down, KeyCode::Tab] {
            press(&mut app, &mut tx, key, KeyModifiers::NONE);
        }
        assert_eq!(app.input.current(), "/session ");
        for key in [KeyCode::Down, KeyCode::Enter] {
            press(&mut app, &mut tx, key, KeyModifiers::NONE);
        }
        assert_eq!(app.input.current(), "/session list ");
        app.input.insert_str("--a");
        press(&mut app, &mut tx, KeyCode::Tab, KeyModifiers::NONE);
        assert_eq!(app.input.current(), "/session list --all ");
        app.input.set_from("/queue cl");
        for key in [KeyCode::Down, KeyCode::Enter] {
            press(&mut app, &mut tx, key, KeyModifiers::NONE);
        }
        assert_eq!(app.input.current(), "/queue clear ");
        app.input.set_from("/qu");
        press(&mut app, &mut tx, KeyCode::Esc, KeyModifiers::NONE);
        assert!(app.command_menu().is_none());
        assert_eq!(app.input.current(), "/qu");
        press(&mut app, &mut tx, KeyCode::Up, KeyModifiers::NONE);
        assert_eq!(app.input.current(), "previous");
        assert!(tx.sent.is_empty());
        assert!(app.log.is_empty());
    }

    #[test]
    fn dismissed_menu_stays_hidden_through_history_and_toggles_until_an_edit() {
        let mut app = AppState::default();
        let mut tx = MockRuntimeTx::default();
        for row in ["older", "/stats", "/model"] {
            app.input.record_history(row);
        }
        app.input.set_from("/qu");
        press(&mut app, &mut tx, KeyCode::Esc, KeyModifiers::NONE);
        for (key, mods) in [
            (KeyCode::Char('t'), KeyModifiers::ALT),
            (KeyCode::Char('p'), KeyModifiers::ALT),
            (KeyCode::F(2), KeyModifiers::NONE),
            (KeyCode::Left, KeyModifiers::NONE),
            (KeyCode::Right, KeyModifiers::NONE),
        ] {
            press(&mut app, &mut tx, key, mods);
            assert!(app.command_menu().is_none());
        }
        for (key, text) in [
            (KeyCode::Up, "/model"),
            (KeyCode::Up, "/stats"),
            (KeyCode::Up, "older"),
            (KeyCode::Down, "/stats"),
            (KeyCode::Down, "/model"),
            (KeyCode::Down, "/qu"),
        ] {
            press(&mut app, &mut tx, key, KeyModifiers::NONE);
            assert_eq!(app.input.current(), text);
            assert!(app.command_menu().is_none());
        }
        press(&mut app, &mut tx, KeyCode::Char('e'), KeyModifiers::NONE);
        assert!(app.command_menu().is_some());
        app.clear_composer();
        press(&mut app, &mut tx, KeyCode::Up, KeyModifiers::NONE);
        press(&mut app, &mut tx, KeyCode::Up, KeyModifiers::NONE);
        assert_eq!(app.input.current(), "/stats");
        assert!(tx.sent.is_empty());
    }

    #[test]
    fn tab_extends_only_the_shared_argument_prefix() {
        let mut app = AppState::default();
        let mut tx = MockRuntimeTx::default();
        for (input, want) in [
            ("/session u", "/session un"),
            ("/session list -", "/session list --"),
            ("/session ", "/session "),
        ] {
            app.input.set_from(input);
            for _ in 0..2 {
                press(&mut app, &mut tx, KeyCode::Tab, KeyModifiers::NONE);
                assert_eq!(app.input.current(), want);
            }
        }
        assert!(tx.sent.is_empty());
    }

    #[test]
    fn help_search_details_and_escape_leave_draft_and_log_untouched() {
        let mut app = AppState::default();
        let mut tx = MockRuntimeTx::default();
        app.input.set_from("draft");
        press(&mut app, &mut tx, KeyCode::Char('h'), KeyModifiers::ALT);
        assert!(matches!(&app.overlays.local_panel, Some(LocalPanel::Help(p)) if p.shortcuts));
        press(&mut app, &mut tx, KeyCode::Tab, KeyModifiers::NONE);
        for c in "/queue".chars() {
            press(&mut app, &mut tx, KeyCode::Char(c), KeyModifiers::NONE);
        }
        press(&mut app, &mut tx, KeyCode::Enter, KeyModifiers::NONE);
        let Some(LocalPanel::Help(p)) = &app.overlays.local_panel else {
            panic!()
        };
        assert!(p.detail);
        assert_eq!(p.entries()[0].key, "/queue");
        for _ in 0..2 {
            press(&mut app, &mut tx, KeyCode::Esc, KeyModifiers::NONE);
        }
        assert!(app.overlays.local_panel.is_none());
        assert_eq!(app.input.current(), "draft");
        app.input.set_from("/he");
        press(&mut app, &mut tx, KeyCode::Down, KeyModifiers::NONE);
        press(&mut app, &mut tx, KeyCode::Enter, KeyModifiers::NONE);
        assert!(matches!(&app.overlays.local_panel, Some(LocalPanel::Help(p)) if !p.shortcuts));
        assert!(tx.sent.is_empty());
        assert!(app.log.is_empty());
    }
}
