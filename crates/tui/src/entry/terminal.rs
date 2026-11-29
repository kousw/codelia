use crossterm::cursor::Show;
use crossterm::event::{
    DisableBracketedPaste, DisableMouseCapture, EnableBracketedPaste, EnableMouseCapture,
    KeyboardEnhancementFlags, PopKeyboardEnhancementFlags, PushKeyboardEnhancementFlags,
};
use crossterm::terminal::{
    disable_raw_mode, enable_raw_mode, BeginSynchronizedUpdate, Clear, ClearType as CrosstermClear,
    EndSynchronizedUpdate, EnterAlternateScreen, LeaveAlternateScreen,
};
use crossterm::{ExecutableCommand, QueueableCommand};
use ratatui::backend::CrosstermBackend;
use ratatui::backend::{Backend, ClearType, WindowSize};
use ratatui::buffer::Cell;
use ratatui::layout::{Position, Size};
use ratatui::{Terminal, TerminalOptions, Viewport};
use std::io::Write;

use crate::entry::terminal_mode::ResolvedTerminalMode;

/// Thin wrapper around `CrosstermBackend` that tracks cursor position in memory
/// once the background input thread owns stdin, preventing synchronous DSR
/// `\x1b[6n` queries (during inline rebuild, `insert_before` -> `clear`, or
/// worktree viewport resize) from racing with the input reader.
pub(crate) struct TerminalBackend<W: Write = std::io::Stdout> {
    inner: CrosstermBackend<W>,
    tracked_cursor: Option<Position>,
}

impl<W: Write> TerminalBackend<W> {
    pub(crate) fn new(writer: W) -> Self {
        Self {
            inner: CrosstermBackend::new(writer),
            tracked_cursor: None,
        }
    }

    pub(crate) fn with_tracked_cursor(writer: W, cursor: Position) -> Self {
        Self {
            inner: CrosstermBackend::new(writer),
            tracked_cursor: Some(cursor),
        }
    }

    pub(crate) fn enable_cursor_tracking(&mut self, cursor: Position) {
        self.tracked_cursor = Some(cursor);
    }
}

impl<W: Write> Write for TerminalBackend<W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.inner.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Write::flush(&mut self.inner)
    }
}

impl<W: Write> Backend for TerminalBackend<W> {
    type Error = std::io::Error;

    fn draw<'a, I>(&mut self, content: I) -> std::io::Result<()>
    where
        I: Iterator<Item = (u16, u16, &'a Cell)>,
    {
        let mut last_cursor = None;
        let result = self.inner.draw(content.inspect(|(x, y, cell)| {
            let advance =
                u16::try_from(unicode_width::UnicodeWidthStr::width(cell.symbol())).unwrap_or(1);
            last_cursor = Some(Position::new(x.saturating_add(advance), *y));
        }));
        if result.is_ok() && self.tracked_cursor.is_some() {
            if let Some(mut pos) = last_cursor {
                if let Ok(size) = self.inner.size() {
                    if size.width > 0 {
                        pos.x = pos.x.min(size.width.saturating_sub(1));
                    }
                    if size.height > 0 {
                        pos.y = pos.y.min(size.height.saturating_sub(1));
                    }
                }
                self.tracked_cursor = Some(pos);
            }
        }
        result
    }

    fn hide_cursor(&mut self) -> std::io::Result<()> {
        self.inner.hide_cursor()
    }

    fn show_cursor(&mut self) -> std::io::Result<()> {
        self.inner.show_cursor()
    }

    fn get_cursor_position(&mut self) -> std::io::Result<Position> {
        if let Some(pos) = self.tracked_cursor {
            return Ok(pos);
        }
        self.inner.get_cursor_position()
    }

    fn set_cursor_position<P: Into<Position>>(&mut self, position: P) -> std::io::Result<()> {
        let pos = position.into();
        if self.tracked_cursor.is_some() {
            self.tracked_cursor = Some(pos);
        }
        self.inner.set_cursor_position(pos)
    }

    fn clear(&mut self) -> std::io::Result<()> {
        self.inner.clear()
    }

    fn clear_region(&mut self, clear_type: ClearType) -> std::io::Result<()> {
        self.inner.clear_region(clear_type)
    }

    fn append_lines(&mut self, n: u16) -> std::io::Result<()> {
        if let Some(pos) = self.tracked_cursor.as_mut() {
            let max_y = self
                .inner
                .size()
                .ok()
                .filter(|size| size.height > 0)
                .map_or(u16::MAX, |size| size.height.saturating_sub(1));
            pos.y = pos.y.saturating_add(n).min(max_y);
            pos.x = 0;
        }
        self.inner.append_lines(n)
    }

    fn size(&self) -> std::io::Result<Size> {
        self.inner.size()
    }

    fn window_size(&mut self) -> std::io::Result<WindowSize> {
        self.inner.window_size()
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Backend::flush(&mut self.inner)
    }
}

pub(crate) type TuiTerminal = Terminal<TerminalBackend>;

pub(crate) struct TerminalRestoreGuard {
    mode: ResolvedTerminalMode,
    preview_image_id: Option<u32>,
}

impl TerminalRestoreGuard {
    pub(crate) fn new(mode: ResolvedTerminalMode) -> Self {
        Self {
            mode,
            preview_image_id: None,
        }
    }

    pub(crate) fn with_preview_image(mut self, image_id: Option<u32>) -> Self {
        self.preview_image_id = image_id;
        self
    }

    pub(crate) fn replace_preview_image(
        &mut self,
        writer: &mut impl Write,
        current: Option<u32>,
        replacement: Option<u32>,
    ) -> std::io::Result<()> {
        if let Some(id) = current {
            self.preview_image_id = Some(id);
            delete_preview_image(writer, id)?;
        }
        self.preview_image_id = replacement;
        Ok(())
    }

    pub(crate) fn set_preview_image(&mut self, image_id: Option<u32>) {
        self.preview_image_id = image_id;
    }
}

impl Drop for TerminalRestoreGuard {
    fn drop(&mut self) {
        let _ = disable_raw_mode();
        let mut stdout = std::io::stdout();
        let _ = stdout.execute(PopKeyboardEnhancementFlags);
        let _ = stdout.execute(DisableBracketedPaste);
        let _ = stdout.execute(DisableMouseCapture);
        if let Some(id) = self.preview_image_id {
            // Delete only our reusable Kitty cache entry at the terminal
            // lifecycle boundary. Preview close itself clears its text cells.
            let _ = delete_preview_image(&mut stdout, id);
        }
        if self.mode.uses_alternate_screen() {
            let _ = stdout.execute(LeaveAlternateScreen);
        }
        let _ = stdout.execute(EndSynchronizedUpdate);
        let _ = stdout.execute(Show);
    }
}

fn delete_preview_image(writer: &mut impl Write, id: u32) -> std::io::Result<()> {
    write!(writer, "\x1b_Ga=d,d=I,i={id},q=2\x1b\\")?;
    writer.flush()
}

pub(crate) fn resize_inline_viewport<B: Backend>(
    terminal: &mut Terminal<B>,
    inline_height: u16,
    replacement_backend: impl FnOnce(&B, Position) -> B,
) -> Result<(), B::Error> {
    let area = terminal.get_frame().area();
    if area.height == inline_height {
        return Ok(());
    }
    let origin = area.as_position();
    terminal.backend_mut().set_cursor_position(origin)?;
    terminal
        .backend_mut()
        .clear_region(ClearType::AfterCursor)?;
    Backend::flush(terminal.backend_mut())?;
    *terminal = Terminal::with_options(
        replacement_backend(terminal.backend(), origin),
        TerminalOptions {
            viewport: Viewport::Inline(inline_height),
        },
    )?;
    Ok(())
}

/// Clear the visible screen in-place (`\x1b[H\x1b[0J`, never `\x1b[2J` which
/// terminals like Ghostty and iTerm2 archive into scrollback), purge native
/// scrollback (`\x1b[3J`), and recreate the inline viewport anchored at `(0, 0)`
/// so the caller can cleanly replay the transcript at the new terminal size.
pub(crate) fn rebuild_inline_terminal_for_resize<B: Backend>(
    terminal: &mut Terminal<B>,
    inline_height: u16,
    purge_scrollback: impl FnOnce(&mut B) -> Result<(), B::Error>,
    replacement_backend: impl FnOnce(&B) -> B,
) -> Result<(), B::Error> {
    terminal
        .backend_mut()
        .set_cursor_position(Position::ORIGIN)?;
    terminal
        .backend_mut()
        .clear_region(ClearType::AfterCursor)?;
    purge_scrollback(terminal.backend_mut())?;
    terminal
        .backend_mut()
        .set_cursor_position(Position::ORIGIN)?;
    Backend::flush(terminal.backend_mut())?;
    *terminal = Terminal::with_options(
        replacement_backend(terminal.backend()),
        TerminalOptions {
            viewport: Viewport::Inline(inline_height.max(1)),
        },
    )?;
    Ok(())
}

pub(crate) fn purge_crossterm_scrollback<W: Write>(writer: &mut W) -> std::io::Result<()> {
    writer.execute(Clear(CrosstermClear::Purge))?;
    Ok(())
}

pub(crate) fn image_preview_policy(
    mode: ResolvedTerminalMode,
    requested_protocol: Option<&str>,
) -> crate::app::image_preview::PreviewPolicy {
    crate::app::image_preview::PreviewPolicy::from_request(
        requested_protocol,
        mode.uses_alternate_screen(),
    )
}

pub(crate) fn setup_terminal(
    mode: ResolvedTerminalMode,
    inline_height: u16,
) -> Result<TuiTerminal, Box<dyn std::error::Error>> {
    let mut stdout = std::io::stdout();
    if mode.uses_alternate_screen() {
        stdout.execute(EnterAlternateScreen)?;
    }
    enable_raw_mode()?;

    // Try to enable the kitty keyboard protocol so we can reliably distinguish Shift+Enter and
    // other modifier combos on terminals that support it. On unsupported terminals this is a noop.
    let _ = stdout.execute(PushKeyboardEnhancementFlags(
        KeyboardEnhancementFlags::DISAMBIGUATE_ESCAPE_CODES
            | KeyboardEnhancementFlags::REPORT_EVENT_TYPES
            | KeyboardEnhancementFlags::REPORT_ALTERNATE_KEYS,
    ));
    // Ensure multi-line paste is delivered as Event::Paste instead of a stream of Enter keypresses.
    let _ = stdout.execute(EnableBracketedPaste);

    let backend = TerminalBackend::new(stdout);
    let terminal = if mode.uses_alternate_screen() {
        Terminal::new(backend)?
    } else {
        Terminal::with_options(
            backend,
            TerminalOptions {
                viewport: Viewport::Inline(inline_height.max(1)),
            },
        )?
    };
    Ok(terminal)
}

pub(crate) fn set_mouse_capture(terminal: &mut TuiTerminal, enabled: bool) {
    if enabled {
        let _ = terminal.backend_mut().execute(EnableMouseCapture);
    } else {
        let _ = terminal.backend_mut().execute(DisableMouseCapture);
    }
}

pub(crate) fn restore_inline_cursor(terminal: &mut TuiTerminal) {
    let area = terminal.get_frame().area();
    let screen_size = terminal.size().unwrap_or(area.as_size());
    let mut cursor_y = area.bottom();
    if cursor_y >= screen_size.height {
        let _ = terminal.backend_mut().set_cursor_position(Position {
            x: 0,
            y: screen_size.height.saturating_sub(1),
        });
        let _ = terminal.backend_mut().append_lines(1);
        cursor_y = screen_size.height.saturating_sub(1);
    }
    let _ = terminal
        .backend_mut()
        .set_cursor_position(Position { x: 0, y: cursor_y });
    let _ = Backend::flush(terminal.backend_mut());
}

/// Bracket a full render/scrollback-insert cycle in DEC synchronized output
/// (mode 2026) so supported terminals present intermediate passes atomically.
pub(crate) fn with_synchronized_update<B: Backend + Write, T>(
    terminal: &mut Terminal<B>,
    draw: impl FnOnce(&mut Terminal<B>) -> Result<T, B::Error>,
) -> Result<T, B::Error>
where
    B::Error: From<std::io::Error>,
{
    terminal.backend_mut().queue(BeginSynchronizedUpdate)?;
    let result = draw(terminal);
    let end_result = terminal.backend_mut().execute(EndSynchronizedUpdate);
    match result {
        Ok(value) => {
            end_result?;
            Ok(value)
        }
        Err(err) => Err(err),
    }
}

#[cfg(test)]
mod tests {
    use super::{with_synchronized_update, ResolvedTerminalMode, TerminalRestoreGuard};
    use ratatui::backend::{Backend, ClearType, WindowSize};
    use ratatui::buffer::Cell;
    use ratatui::layout::{Position, Size};
    use ratatui::widgets::Paragraph;
    use ratatui::{Terminal, TerminalOptions, Viewport};
    use std::cell::RefCell;
    use std::io::Write;
    use std::rc::Rc;

    #[derive(Clone, Default)]
    struct MockSyncBackend(Rc<RefCell<Vec<u8>>>);

    impl Write for MockSyncBackend {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.borrow_mut().extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl Backend for MockSyncBackend {
        type Error = std::io::Error;

        fn draw<'a, I>(&mut self, content: I) -> std::io::Result<()>
        where
            I: Iterator<Item = (u16, u16, &'a Cell)>,
        {
            for (_x, _y, cell) in content {
                self.write_all(cell.symbol().as_bytes())?;
            }
            Ok(())
        }

        fn hide_cursor(&mut self) -> std::io::Result<()> {
            Ok(())
        }

        fn show_cursor(&mut self) -> std::io::Result<()> {
            Ok(())
        }

        fn get_cursor_position(&mut self) -> std::io::Result<Position> {
            Ok(Position::ORIGIN)
        }

        fn set_cursor_position<P: Into<Position>>(&mut self, _position: P) -> std::io::Result<()> {
            Ok(())
        }

        fn clear(&mut self) -> std::io::Result<()> {
            Ok(())
        }

        fn clear_region(&mut self, _clear_type: ClearType) -> std::io::Result<()> {
            Ok(())
        }

        fn size(&self) -> std::io::Result<Size> {
            Ok(Size::new(20, 5))
        }

        fn window_size(&mut self) -> std::io::Result<WindowSize> {
            Ok(WindowSize {
                columns_rows: Size::new(20, 5),
                pixels: Size::new(0, 0),
            })
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn with_synchronized_update_wraps_draw_and_closes_on_error() {
        let backend = MockSyncBackend::default();
        let buffer = backend.0.clone();
        let mut terminal = Terminal::with_options(
            backend,
            TerminalOptions {
                viewport: Viewport::Inline(3),
            },
        )
        .unwrap();
        with_synchronized_update(&mut terminal, |terminal| {
            terminal.draw(|frame| {
                frame.render_widget(Paragraph::new("hello"), frame.area());
            })?;
            Ok(())
        })
        .unwrap();
        let output = String::from_utf8_lossy(&buffer.borrow()).into_owned();
        let begin = output.find("\x1b[?2026h").expect("begin sync update");
        let text = output.find("hello").expect("drawn text");
        let end = output.rfind("\x1b[?2026l").expect("end sync update");
        assert!(begin < text && text < end);

        let err = with_synchronized_update(&mut terminal, |terminal| {
            terminal.backend_mut().write_all(b"partial")?;
            Err::<(), _>(std::io::Error::other("boom"))
        });
        assert!(err.is_err());
        let after_err = String::from_utf8_lossy(&buffer.borrow()).into_owned();
        assert!(after_err.ends_with("\x1b[?2026l"));
    }
    #[test]
    fn promotion_deletes_the_previous_kitty_cache_and_tracks_the_new_id() {
        // The sink captures the write without restoring a real terminal on Drop.
        let mut guard = std::mem::ManuallyDrop::new(
            TerminalRestoreGuard::new(ResolvedTerminalMode::Alternate).with_preview_image(Some(41)),
        );
        let mut output = Vec::new();
        guard
            .replace_preview_image(&mut output, Some(41), Some(73))
            .unwrap();
        assert_eq!(output, b"\x1b_Ga=d,d=I,i=41,q=2\x1b\\");
        assert_eq!(guard.preview_image_id, Some(73));
    }

    #[test]
    fn rebuild_inline_terminal_for_resize_uses_ed0_and_ed3_without_ed2() {
        use super::{purge_crossterm_scrollback, rebuild_inline_terminal_for_resize};
        use ratatui::backend::CrosstermBackend;

        #[derive(Clone)]
        struct CaptureBackend {
            inner: CrosstermBackend<MockSyncBackend>,
            buf: Rc<RefCell<Vec<u8>>>,
            size: Size,
        }

        impl Write for CaptureBackend {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                self.buf.borrow_mut().extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }

        impl Backend for CaptureBackend {
            type Error = std::io::Error;
            fn draw<'a, I>(&mut self, content: I) -> std::io::Result<()>
            where
                I: Iterator<Item = (u16, u16, &'a Cell)>,
            {
                self.inner.draw(content)
            }
            fn hide_cursor(&mut self) -> std::io::Result<()> {
                self.inner.hide_cursor()
            }
            fn show_cursor(&mut self) -> std::io::Result<()> {
                self.inner.show_cursor()
            }
            fn get_cursor_position(&mut self) -> std::io::Result<Position> {
                Ok(Position::ORIGIN)
            }
            fn set_cursor_position<P: Into<Position>>(&mut self, pos: P) -> std::io::Result<()> {
                self.inner.set_cursor_position(pos)
            }
            fn clear(&mut self) -> std::io::Result<()> {
                self.inner.clear()
            }
            fn clear_region(&mut self, clear_type: ClearType) -> std::io::Result<()> {
                self.inner.clear_region(clear_type)
            }
            fn size(&self) -> std::io::Result<Size> {
                Ok(self.size)
            }
            fn window_size(&mut self) -> std::io::Result<WindowSize> {
                Ok(WindowSize {
                    columns_rows: self.size,
                    pixels: Size::new(0, 0),
                })
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Backend::flush(&mut self.inner)
            }
        }

        let writer = MockSyncBackend::default();
        let buffer = writer.0.clone();
        let backend = CaptureBackend {
            inner: CrosstermBackend::new(writer.clone()),
            buf: buffer.clone(),
            size: Size::new(60, 30),
        };
        let mut terminal = Terminal::with_options(
            backend,
            TerminalOptions {
                viewport: Viewport::Inline(12),
            },
        )
        .unwrap();
        buffer.borrow_mut().clear();

        with_synchronized_update(&mut terminal, |terminal| {
            rebuild_inline_terminal_for_resize(
                terminal,
                16,
                |backend| purge_crossterm_scrollback(&mut backend.inner),
                |backend| CaptureBackend {
                    inner: CrosstermBackend::new(writer.clone()),
                    buf: buffer.clone(),
                    size: backend.size,
                },
            )
        })
        .unwrap();

        let output = String::from_utf8_lossy(&buffer.borrow()).into_owned();
        assert!(output.starts_with("\x1b[?2026h"));
        assert!(output.ends_with("\x1b[?2026l"));
        let home = output.find("\x1b[1;1H").expect("cursor home");
        let ed0 = output
            .find("\x1b[J")
            .or_else(|| output.find("\x1b[0J"))
            .expect("ED 0 clear");
        let ed3 = output.find("\x1b[3J").expect("ED 3 scrollback purge");
        assert!(home < ed0 && ed0 < ed3);
        assert!(
            !output.contains("\x1b[2J"),
            "must never emit ED 2 (\\x1b[2J), which archives viewport to scrollback: {output:?}"
        );
        assert_eq!(terminal.get_frame().area().height, 16);
    }

    #[test]
    fn terminal_backend_with_tracked_cursor_avoids_repeated_dsr_queries() {
        use super::TerminalBackend;

        let writer = MockSyncBackend::default();
        let buffer = writer.0.clone();
        let mut backend = TerminalBackend::with_tracked_cursor(writer, Position::new(0, 7));

        assert_eq!(backend.get_cursor_position().unwrap(), Position::new(0, 7));
        backend.set_cursor_position(Position::new(4, 2)).unwrap();
        assert_eq!(backend.get_cursor_position().unwrap(), Position::new(4, 2));
        let mut cell = Cell::default();
        cell.set_symbol("a");
        backend.draw(std::iter::once((3, 1, &cell))).unwrap();
        assert_eq!(backend.get_cursor_position().unwrap(), Position::new(4, 1));
        backend.append_lines(3).unwrap();
        let after_append = backend.get_cursor_position().unwrap();
        assert_eq!(after_append.x, 0);
        assert!(after_append.y >= 1);
        let output = String::from_utf8_lossy(&buffer.borrow()).into_owned();
        assert!(
            !output.contains("\x1b[6n"),
            "tracked cursor must never emit DSR \\x1b[6n]: {output:?}"
        );
    }
}
