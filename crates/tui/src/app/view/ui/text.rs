use crate::app::util::text::display_width;
use unicode_segmentation::UnicodeSegmentation;

pub(super) fn visual_width(text: &str) -> usize {
    display_width(text)
}

pub(super) fn truncate_to_width(text: &str, width: usize) -> String {
    if visual_width(text) <= width {
        return text.to_string();
    }
    if width == 0 {
        return String::new();
    }
    if width <= 3 {
        return ".".repeat(width);
    }

    let target = width - 3;
    let mut out = String::new();
    let mut used = 0;
    for grapheme in UnicodeSegmentation::graphemes(text, true) {
        let w = display_width(grapheme);
        if used + w > target {
            break;
        }
        out.push_str(grapheme);
        used += w;
    }
    out.push_str("...");
    out
}
