//! One browser terminal's attach, as server/herdr-core/attach-session.ts (CoreAttachSession) runs it, without I/O:
//! hc's stream bytes in, the bytes and frames to send out. The gateway (gateway.rs) carries them.

use super::core::{AUTOMATIC_INPUT, CREDIT, DATA, FACTS, FOCUS, RESIZE};
use super::utf8::Utf8;
use super::sequences::{sequence_after, take_replies, CursorMode, Display, PaintEnd, Sequence, ASK_DISPLAY, CLEAR_HISTORY, FOCUS_OFF, FOCUS_ON};

#[derive(Debug, PartialEq)]
pub enum Action {
    /// terminal bytes for the browser, one binary message
    Browser(Vec<u8>),
    /// the first paint is all in the browser now
    PaintEnd,
    /// a frame of this kind on the attach's channel
    Core(u8, Vec<u8>),
}

pub struct Session {
    observe: bool,
    automatic_input: bool,
    first: bool,
    sequence: Sequence,
    utf8: Utf8,
    cursor: CursorMode,
    paint: PaintEnd,
    /// an ask that came while hc's stream stood inside a sequence (whether it turns focus reports on), made once it ends
    ask_waiting: Option<bool>,
    display: Display,
    sent_display: String,
    /// bytes this side added to what hc sent: the browser acknowledges them too, hc never sent them
    unbilled: u64,
    /// hc's bytes sent to the browser and not acknowledged yet: no ack credits hc for more
    unacknowledged: u64,
}

/// The browser acknowledged more than it was sent and had not acknowledged yet: its flow control is broken.
#[derive(Debug, PartialEq)]
pub struct Overacknowledged;

impl Session {
    pub fn new(observe: bool) -> Self {
        Session {
            observe,
            automatic_input: false,
            first: true,
            sequence: Sequence::Ground,
            utf8: Utf8::BETWEEN,
            cursor: CursorMode::new(),
            paint: PaintEnd::new(),
            ask_waiting: None,
            display: Display::default(),
            sent_display: "{}".into(),
            unbilled: 0,
            unacknowledged: 0,
        }
    }

    /// hc answered the attach: focus reports on and the display query, as `hc attach` asks.
    /// `automatic_input`: hc's hello named the feature and its attach answer confirmed it.
    pub fn attached(&mut self, automatic_input: bool) -> Vec<Action> {
        self.automatic_input = automatic_input;
        self.ask(true).into_iter().collect()
    }

    /// One DATA payload of hc's stream.
    pub fn output(&mut self, payload: &[u8]) -> Vec<Action> {
        self.cursor.track(payload);
        self.sequence = sequence_after(self.sequence, payload);
        self.utf8 = self.utf8.after(payload);
        let painted = self.paint.feed(payload);
        self.unacknowledged += payload.len() as u64;
        let mut bytes = Vec::with_capacity(payload.len() + CLEAR_HISTORY.len());
        if self.first {
            self.first = false;
            bytes.extend_from_slice(CLEAR_HISTORY);
            self.unbilled += CLEAR_HISTORY.len() as u64;
        }
        // a program turning focus reports off would leave hc without this viewer's focus
        let mut from = 0;
        while let Some(found) = find(&payload[from..], FOCUS_OFF) {
            let end = from + found + FOCUS_OFF.len();
            bytes.extend_from_slice(&payload[from..end]);
            bytes.extend_from_slice(FOCUS_ON);
            self.unbilled += FOCUS_ON.len() as u64;
            from = end;
        }
        bytes.extend_from_slice(&payload[from..]);
        let mut actions = vec![Action::Browser(bytes)];
        if painted {
            actions.push(Action::PaintEnd);
        }
        if let Some(focus_on) = self.ask_waiting {
            if self.between_sequences() {
                self.ask_waiting = None;
                actions.extend(self.ask(focus_on));
            }
        }
        actions
    }

    /// What the browser's terminal sent: typed bytes, or (`automatic`) bytes it answered by itself.
    pub fn input(&mut self, data: &[u8], automatic: bool) -> Vec<Action> {
        // the tag comes from a client: it holds only for what a reply looks like, escape sequences with no line break
        let automatic = automatic && data.first() == Some(&0x1b) && !data.iter().any(|&byte| byte == b'\r' || byte == b'\n');
        let replies = take_replies(data, &mut self.display);
        if self.observe {
            return Vec::new();
        }
        let mut actions = Vec::new();
        let facts = self.display.to_json();
        if facts != self.sent_display {
            actions.push(Action::Core(FACTS, facts.clone().into_bytes()));
            self.sent_display = facts;
        }
        for focused in replies.focus {
            actions.push(Action::Core(FOCUS, vec![u8::from(focused)]));
            if focused {
                actions.extend(self.ask(false));
            }
        }
        if replies.rest.is_empty() {
            return actions;
        }
        let typed = match cursor_key(&replies.rest) {
            // a lone cursor key goes in the form the program reads now, whichever the browser's terminal still believed in
            Some(key) if !automatic => vec![0x1b, if self.cursor.application { b'O' } else { b'[' }, key],
            _ => replies.rest,
        };
        actions.push(Action::Core(if automatic && self.automatic_input { AUTOMATIC_INPUT } else { DATA }, typed));
        actions
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Option<Action> {
        let mut grid = cols.to_le_bytes().to_vec();
        grid.extend_from_slice(&rows.to_le_bytes());
        (!self.observe).then_some(Action::Core(RESIZE, grid))
    }

    /// The browser wrote `bytes` of what it received: hc's share of them goes back as credit. An ack of more than is
    /// outstanding is refused, so no ack mints credit hc never spent.
    pub fn ack(&mut self, bytes: u64) -> Result<Option<Action>, Overacknowledged> {
        if bytes > self.unbilled + self.unacknowledged {
            return Err(Overacknowledged);
        }
        let ours = bytes.min(self.unbilled);
        self.unbilled -= ours;
        let theirs = bytes - ours;
        self.unacknowledged -= theirs;
        // at most hc's window (256 KiB) is ever outstanding
        let credit = u32::try_from(theirs).unwrap_or(u32::MAX);
        Ok((credit > 0).then(|| Action::Core(CREDIT, credit.to_le_bytes().to_vec())))
    }

    pub fn observing(&self) -> bool {
        self.observe
    }

    fn between_sequences(&self) -> bool {
        self.sequence == Sequence::Ground && self.utf8.between()
    }

    fn ask(&mut self, focus_on: bool) -> Option<Action> {
        if !self.between_sequences() {
            self.ask_waiting = Some(self.ask_waiting.unwrap_or(false) || focus_on);
            return None;
        }
        let mut bytes = if focus_on { FOCUS_ON.to_vec() } else { Vec::new() };
        bytes.extend_from_slice(ASK_DISPLAY);
        self.unbilled += bytes.len() as u64;
        Some(Action::Browser(bytes))
    }
}

/// One unmodified cursor or Home/End key, in either cursor mode's form: the key's letter.
fn cursor_key(bytes: &[u8]) -> Option<u8> {
    match bytes {
        [0x1b, b'[' | b'O', key @ (b'A' | b'B' | b'C' | b'D' | b'H' | b'F')] => Some(*key),
        _ => None,
    }
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|window| window == needle)
}

#[cfg(test)]
#[path = "attach_tests.rs"]
mod tests;
