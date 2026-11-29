use super::*;

fn browser(actions: &[Action]) -> Vec<u8> {
    actions.iter().filter_map(|action| if let Action::Browser(bytes) = action { Some(bytes.as_slice()) } else { None }).collect::<Vec<_>>().concat()
}

fn ask(focus_on: bool) -> Vec<u8> {
    [if focus_on { FOCUS_ON } else { b"" }, ASK_DISPLAY].concat()
}

#[test]
fn first_data_clears_history_and_paint_end_follows_its_bytes() {
    let mut session = Session::new(false);
    let actions = session.output(b"screen\x1b[?9001h");
    assert_eq!(actions, [Action::Browser([CLEAR_HISTORY, b"screen\x1b[?9001h"].concat()), Action::PaintEnd]);
    assert_eq!(session.output(b"live"), [Action::Browser(b"live".to_vec())]);
}

#[test]
fn focus_off_is_followed_by_focus_on() {
    let mut session = Session::new(false);
    session.output(b"x");
    let actions = session.output(b"a\x1b[?1004lb\x1b[?1004l");
    assert_eq!(browser(&actions), [b"a\x1b[?1004l".as_slice(), FOCUS_ON, b"b\x1b[?1004l", FOCUS_ON].concat());
}

#[test]
fn the_ask_waits_for_the_stream_to_leave_a_sequence_or_character() {
    let mut session = Session::new(false);
    session.output(b"\x1b]0;tit");
    assert_eq!(session.attached(false), []);
    assert_eq!(browser(&session.output(b"le\x07")), [b"le\x07".as_slice(), &ask(true)].concat());
    let mut cut = Session::new(false);
    cut.output(&"가".as_bytes()[..2]);
    assert_eq!(cut.attached(false), []);
    assert_eq!(browser(&cut.output(&"가".as_bytes()[2..])), [&"가".as_bytes()[2..], ask(true).as_slice()].concat());
    let mut ground = Session::new(false);
    assert_eq!(ground.attached(true), [Action::Browser(ask(true))]);
}

#[test]
fn replies_become_facts_and_focus_and_focus_in_asks_again() {
    let mut session = Session::new(false);
    session.attached(false);
    let actions = session.input(b"\x1b]11;rgb:0000/0000/0000\x1b\\\x1b[6;16;8t\x1b[?62c\x1b[I", true);
    assert_eq!(
        actions,
        [Action::Core(FACTS, br##"{"bg":"#000000","cell":[8,16]}"##.to_vec()), Action::Core(FOCUS, vec![1]), Action::Browser(ask(false))]
    );
    // the same facts again are not sent again
    assert_eq!(session.input(b"\x1b]11;rgb:0000/0000/0000\x07\x1b[O", true), [Action::Core(FOCUS, vec![0])]);
}

#[test]
fn a_lone_cursor_key_follows_the_programs_cursor_mode_unless_it_is_a_reply() {
    let mut session = Session::new(false);
    session.attached(true);
    assert_eq!(session.input(b"\x1bOA", false), [Action::Core(DATA, b"\x1b[A".to_vec())]);
    session.output(b"\x1b[?1h");
    assert_eq!(session.input(b"\x1b[D", false), [Action::Core(DATA, b"\x1bOD".to_vec())]);
    assert_eq!(session.input(b"\x1b[D", true), [Action::Core(AUTOMATIC_INPUT, b"\x1b[D".to_vec())]);
    assert_eq!(session.input(b"\x1b[A\x1b[A", false), [Action::Core(DATA, b"\x1b[A\x1b[A".to_vec())]);
}

#[test]
fn a_reply_with_a_line_break_or_without_hc_support_goes_as_data() {
    let mut session = Session::new(false);
    session.attached(false);
    assert_eq!(session.input(b"\x1b[5n", true), [Action::Core(DATA, b"\x1b[5n".to_vec())]);
    let mut automatic = Session::new(false);
    automatic.attached(true);
    assert_eq!(automatic.input(b"\x1b[0n\r", true), [Action::Core(DATA, b"\x1b[0n\r".to_vec())]);
}

#[test]
fn an_observer_sends_neither_typing_nor_size() {
    let mut session = Session::new(true);
    session.attached(false);
    assert_eq!(session.input(b"ls\r", false), []);
    assert_eq!(session.input(b"\x1b]10;rgb:1/1/1\x07\x1b[I", true), []);
    assert_eq!(session.resize(80, 24), None);
    assert_eq!(Session::new(false).resize(80, 24), Some(Action::Core(RESIZE, vec![80, 0, 24, 0])));
}

#[test]
fn acknowledged_bytes_this_side_added_are_not_credited() {
    let mut session = Session::new(false);
    session.output(b"0123456789");
    let added = CLEAR_HISTORY.len() as u64;
    assert_eq!(session.ack(4), Ok(None));
    assert_eq!(session.ack(added - 4 + 10), Ok(Some(Action::Core(CREDIT, 10u32.to_le_bytes().to_vec()))));
    assert_eq!(session.ack(0), Ok(None));
}

#[test]
fn an_ack_of_more_than_was_sent_and_not_yet_acknowledged_is_refused() {
    let mut session = Session::new(false);
    // nothing sent yet: no ack can mint credit, however often it comes
    assert_eq!(session.ack(1 << 32), Err(Overacknowledged));
    session.output(b"abc");
    let added = CLEAR_HISTORY.len() as u64;
    assert_eq!(session.ack(added + 3), Ok(Some(Action::Core(CREDIT, 3u32.to_le_bytes().to_vec()))));
    assert_eq!(session.ack(1), Err(Overacknowledged));
}

#[test]
fn an_invalid_utf8_byte_is_no_character_the_ask_waits_for() {
    // TextDecoder reads 0xf5..0xff, 0xc0, 0xc1 and a lone continuation as one replacement each, not as a lead
    for bytes in [b"\xf5".as_slice(), b"\xff", b"\xc0", b"\x80", b"\xe0\x80", b"\xf4\x90"] {
        let mut session = Session::new(false);
        session.output(bytes);
        assert_eq!(session.attached(false), [Action::Browser(ask(true))], "after {bytes:x?}");
    }
}
