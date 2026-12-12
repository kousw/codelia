use super::{AppState, HashMap, PendingImageAttachment, StagedAttachment};
use crate::app::state::ui::palette::CommandMenu;

pub(crate) struct ClearedDraft {
    text: String,
    cursor: usize,
    bang: bool,
    nonce: String,
    images: HashMap<String, PendingImageAttachment>,
    files: HashMap<String, StagedAttachment>,
}

impl AppState {
    pub(crate) fn command_menu(&self) -> Option<CommandMenu> {
        if self.bang_input_mode
            || self.menu_focus.dismissed
            || self.input.history_index.is_some()
            || self.input.cursor != self.input.buffer.len()
            || self.input.buffer.iter().find(|ch| !ch.is_whitespace()) != Some(&'/')
        {
            return None;
        }
        CommandMenu::parse(&self.input.current())
    }

    pub(crate) fn clear_idle_draft(&mut self) {
        // Never resurrect a pending clipboard job or an unresolved marker.
        self.cancel_pending_imports();
        let draft = (!self.input.buffer.is_empty()).then(|| ClearedDraft {
            text: self.input.current(),
            cursor: self.input.cursor,
            bang: self.bang_input_mode,
            nonce: self.composer_nonce.clone(),
            images: std::mem::take(&mut self.pending_image_attachments),
            files: std::mem::take(&mut self.pending_staged_attachments),
        });
        self.clear_composer();
        self.cleared_draft = draft;
    }

    pub(crate) fn restore_idle_draft(&mut self) -> bool {
        if !self.input.buffer.is_empty()
            || self.bang_input_mode
            || self.has_pending_clipboard_import()
            || !self.pending_image_attachments.is_empty()
            || !self.pending_staged_attachments.is_empty()
        {
            return false;
        }
        let Some(draft) = self.cleared_draft.take() else {
            return false;
        };
        self.input.set_from(&draft.text);
        self.input.cursor = draft.cursor;
        self.bang_input_mode = draft.bang;
        self.composer_nonce = draft.nonce;
        self.pending_image_attachments = draft.images;
        self.pending_staged_attachments = draft.files;
        true
    }
}
