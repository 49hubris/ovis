use super::*;

#[test]
fn sequence_state_follows_escapes_csi_and_strings_across_chunks() {
    assert_eq!(sequence_after(Sequence::Ground, b"plain \xe2\x94\x80 text"), Sequence::Ground);
    assert_eq!(sequence_after(Sequence::Ground, b"\x1b[3"), Sequence::Csi);
    assert_eq!(sequence_after(Sequence::Csi, b"1m"), Sequence::Ground);
    assert_eq!(sequence_after(Sequence::Ground, b"\x1b]0;title"), Sequence::Text);
    assert_eq!(sequence_after(Sequence::Text, b"\x07"), Sequence::Ground);
    assert_eq!(sequence_after(Sequence::Text, b"\x1b"), Sequence::TextEscape);
    assert_eq!(sequence_after(Sequence::TextEscape, b"\\"), Sequence::Ground);
    // an ESC that ends a string and starts a CSI
    assert_eq!(sequence_after(Sequence::TextEscape, b"["), Sequence::Csi);
    assert_eq!(sequence_after(Sequence::Ground, b"\x1b(B"), Sequence::Ground);
    assert_eq!(sequence_after(Sequence::Ground, b"\x1b("), Sequence::Escape);
    assert_eq!(sequence_after(Sequence::Csi, b"\x18"), Sequence::Ground);
}

#[test]
fn utf8_pending_counts_a_character_cut_at_the_end() {
    assert_eq!(utf8_pending(0, "가".as_bytes()), 0);
    assert_eq!(utf8_pending(0, &"가".as_bytes()[..1]), 2);
    assert_eq!(utf8_pending(2, &"가".as_bytes()[1..2]), 1);
    assert_eq!(utf8_pending(1, &"가".as_bytes()[2..]), 0);
    assert_eq!(utf8_pending(0, b"ok\xf0\x9f"), 2);
}

#[test]
fn cursor_mode_follows_decckm_and_its_resets() {
    let mut mode = CursorMode::new();
    mode.track(b"\x1b[?1h");
    assert!(mode.application);
    mode.track(b"\x1b[?1l");
    assert!(!mode.application);
    mode.track(b"\x1b[?25;01h");
    assert!(mode.application);
    mode.track(b"\x1bc");
    assert!(!mode.application);
    mode.track(b"\x1b[?1004:1h\x1b[?1004h");
    assert!(!mode.application);
    // cut across frames
    mode.track(b"\x1b[?");
    mode.track(b"1h");
    assert!(mode.application);
    mode.track(b"\x1b[!p");
    assert!(!mode.application);
}

#[test]
fn paint_end_is_seen_once_even_cut_across_chunks() {
    let mut paint = PaintEnd::new();
    assert!(!paint.feed(b"screen \x1b[?90"));
    assert!(!paint.feed(b"01"));
    assert!(paint.feed(b"hlive"));
    assert!(!paint.feed(b"\x1b[?9001l"));
    let mut whole = PaintEnd::new();
    assert!(whole.feed(b"a\x1b[?9001lb"));
    let mut neither = PaintEnd::new();
    assert!(!neither.feed(b"\x1b[?9001x\x1b[?9002h"));
}

#[test]
fn take_replies_reads_colours_cell_size_and_focus() {
    let mut display = Display::default();
    let replies = take_replies(b"\x1b]10;rgb:ffff/8080/0000\x1b\\\x1b]11;rgb:1/22/333\x07\x1b[6;17;8t\x1b[?62;22c\x1b[Ia\x1b[O", &mut display);
    assert_eq!(replies.rest, b"a");
    assert_eq!(replies.focus, [true, false]);
    assert_eq!(display.to_json(), r##"{"bg":"#112233","cell":[8,17],"fg":"#ff8000"}"##);
    // an answer that is not a colour clears it, as attach-session.ts does
    take_replies(b"\x1b]10;?\x07", &mut display);
    assert_eq!(display.to_json(), r##"{"bg":"#112233","cell":[8,17]}"##);
}

#[test]
fn take_replies_leaves_typing_and_unfinished_sequences() {
    let mut display = Display::default();
    let replies = take_replies(b"ls\r\x1b[A\x1b]10;rgb:1/2/3\x1b[6;1t", &mut display);
    assert_eq!(replies.rest, b"ls\r\x1b[A\x1b]10;rgb:1/2/3\x1b[6;1t");
    assert!(replies.focus.is_empty());
    assert_eq!(display.to_json(), "{}");
}
