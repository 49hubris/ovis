//! What the gateway reads in terminal bytes, ported from server/herdr-core/attach-session.ts on bytes rather than
//! decoded text: where output stands in an escape sequence, the program's cursor mode, the end of hc's first paint,
//! and the answers a viewer's terminal gives to the display query.

use serde_json::{json, Map, Value};

/// Asks the viewer's terminal for its colours, cursor colour and cell size; DA1 marks the end (as `hc attach` asks).
pub const ASK_DISPLAY: &[u8] = b"\x1b]10;?\x1b\\\x1b]11;?\x1b\\\x1b]12;?\x1b\\\x1b[16t\x1b[c";
pub const FOCUS_ON: &[u8] = b"\x1b[?1004h";
pub const FOCUS_OFF: &[u8] = b"\x1b[?1004l";
/// Erases the viewer's scrollback and screen ahead of the history hc replays first (attach-session.ts CLEAR_HISTORY).
pub const CLEAR_HISTORY: &[u8] = b"\x1b[?1049l\x1b[3J\x1b[H\x1b[2J";
/// What hc sends right after the screen in a first paint, followed by `h` or `l`.
const PAINT_END: &[u8] = b"\x1b[?9001";

/// Where terminal output stands: between sequences, or inside an escape, a CSI, or an OSC/DCS/APC/PM/SOS string.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Sequence {
    Ground,
    Escape,
    Csi,
    Text,
    TextEscape,
}

/// Where `bytes` leave output that stood at `state`: CAN and SUB cancel a sequence, BEL or ST ends a string.
pub fn sequence_after(mut state: Sequence, bytes: &[u8]) -> Sequence {
    let mut at = 0;
    while at < bytes.len() {
        let byte = bytes[at];
        at += 1;
        if byte == 0x18 || byte == 0x1a {
            state = Sequence::Ground;
            continue;
        }
        state = match state {
            Sequence::Ground if byte == 0x1b => Sequence::Escape,
            Sequence::Ground => Sequence::Ground,
            Sequence::Escape => match byte {
                b'[' => Sequence::Csi,
                b']' | b'P' | b'_' | b'^' | b'X' => Sequence::Text,
                // an intermediate or another ESC keeps it an escape
                0x1b | 0x20..=0x2f => Sequence::Escape,
                _ => Sequence::Ground,
            },
            Sequence::Csi => match byte {
                0x1b => Sequence::Escape,
                0x40..=0x7e => Sequence::Ground,
                _ => Sequence::Csi,
            },
            Sequence::Text => match byte {
                0x07 => Sequence::Ground,
                0x1b => Sequence::TextEscape,
                _ => Sequence::Text,
            },
            Sequence::TextEscape if byte == b'\\' => Sequence::Ground,
            // any other byte follows an ESC that ended the string, so it is read as an escape's
            Sequence::TextEscape => {
                at -= 1;
                Sequence::Escape
            }
        };
    }
    state
}

/// How many continuation bytes of a UTF-8 character are still to come after `bytes`, given `pending` before them.
pub fn utf8_pending(mut pending: u8, bytes: &[u8]) -> u8 {
    for &byte in bytes {
        pending = match byte {
            0x80..=0xbf if pending > 0 => pending - 1,
            0xf0..=0xff => 3,
            0xe0..=0xef => 2,
            0xc0..=0xdf => 1,
            _ => 0,
        };
    }
    pending
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum ModeParse {
    Ground,
    Escape,
    Csi,
    Private,
    Bang,
}

/// The program's cursor mode (DECCKM) as hc's stream last said, followed as xterm does: `CSI ? … 1 … h/l` with 1 a
/// top-level parameter (`?01h` too, `?1004:1h` is mode 1004's), and the resets RIS (`ESC c`) and DECSTR (`CSI ! p`).
pub struct CursorMode {
    parse: ModeParse,
    params: Vec<u8>,
    pub application: bool,
}

impl CursorMode {
    pub fn new() -> Self {
        CursorMode { parse: ModeParse::Ground, params: Vec::new(), application: false }
    }

    pub fn track(&mut self, bytes: &[u8]) {
        for &byte in bytes {
            if byte == 0x1b {
                self.parse = ModeParse::Escape;
                continue;
            }
            self.parse = match self.parse {
                ModeParse::Ground => ModeParse::Ground,
                ModeParse::Escape => {
                    if byte == b'c' {
                        self.application = false;
                    }
                    if byte == b'[' { ModeParse::Csi } else { ModeParse::Ground }
                }
                ModeParse::Csi => {
                    self.params.clear();
                    match byte {
                        b'?' => ModeParse::Private,
                        b'!' => ModeParse::Bang,
                        _ => ModeParse::Ground,
                    }
                }
                ModeParse::Bang => {
                    if byte == b'p' {
                        self.application = false;
                    }
                    ModeParse::Ground
                }
                ModeParse::Private if byte.is_ascii_digit() || byte == b';' || byte == b':' => {
                    if self.params.len() < 256 {
                        self.params.push(byte);
                    }
                    ModeParse::Private
                }
                ModeParse::Private => {
                    if (byte == b'h' || byte == b'l') && self.params.split(|&byte| byte == b';').any(is_one) {
                        self.application = byte == b'h';
                    }
                    ModeParse::Ground
                }
            };
        }
    }
}

fn is_one(param: &[u8]) -> bool {
    !param.is_empty() && param.iter().all(u8::is_ascii_digit) && param.iter().skip_while(|&&byte| byte == b'0').eq(b"1".iter())
}

/// Sees hc's first paint end: the first `ESC[?9001h` or `l`, which may be cut across frames.
pub struct PaintEnd {
    tail: Option<Vec<u8>>,
}

impl PaintEnd {
    pub fn new() -> Self {
        PaintEnd { tail: Some(Vec::new()) }
    }

    /// Whether the paint ended within `bytes`; true once only.
    pub fn feed(&mut self, bytes: &[u8]) -> bool {
        let Some(tail) = self.tail.as_mut() else { return false };
        tail.extend_from_slice(bytes);
        let painted = tail.windows(PAINT_END.len() + 1).any(|window| window.starts_with(PAINT_END) && matches!(window[PAINT_END.len()], b'h' | b'l'));
        if painted {
            self.tail = None;
        } else {
            let keep = tail.len().saturating_sub(PAINT_END.len());
            tail.drain(..keep);
        }
        painted
    }
}

/// What the viewer's own terminal looks like, as hc's FACTS take it.
#[derive(Default)]
pub struct Display {
    fg: Option<String>,
    bg: Option<String>,
    cursor: Option<String>,
    cell: Option<(u64, u64)>,
}

impl Display {
    pub fn to_json(&self) -> String {
        let mut facts = Map::new();
        for (key, value) in [("fg", &self.fg), ("bg", &self.bg), ("cursor", &self.cursor)] {
            if let Some(value) = value {
                facts.insert(key.into(), Value::from(value.as_str()));
            }
        }
        if let Some((width, height)) = self.cell {
            facts.insert("cell".into(), json!([width, height]));
        }
        Value::Object(facts).to_string()
    }
}

pub struct Replies {
    pub rest: Vec<u8>,
    pub focus: Vec<bool>,
}

/// Takes the answers to ASK_DISPLAY and focus reports out of what the viewer's terminal sent (`hc attach`'s
/// take_replies): OSC 10/11/12 colours and the cell size go to `display`, DA1 is dropped, `CSI I`/`CSI O` are focus.
pub fn take_replies(input: &[u8], display: &mut Display) -> Replies {
    let mut rest = Vec::with_capacity(input.len());
    let mut focus = Vec::new();
    let mut at = 0;
    while at < input.len() {
        let tail = &input[at..];
        if let Some((which, body, length)) = osc_colour(tail) {
            let colour = rgb(body);
            match which {
                b'0' => display.fg = colour,
                b'1' => display.bg = colour,
                _ => display.cursor = colour,
            }
            at += length;
        } else if let Some((height, width, length)) = cell_size(tail) {
            display.cell = Some((width, height));
            at += length;
        } else if let Some(length) = device_attributes(tail) {
            at += length;
        } else if tail.starts_with(b"\x1b[I") || tail.starts_with(b"\x1b[O") {
            focus.push(tail[2] == b'I');
            at += 3;
        } else {
            rest.push(input[at]);
            at += 1;
        }
    }
    Replies { rest, focus }
}

/// `ESC ] 1[012] ; body (BEL | ESC \)`: the colour's last digit, its body and the sequence's length.
fn osc_colour(tail: &[u8]) -> Option<(u8, &[u8], usize)> {
    let rest = tail.strip_prefix(b"\x1b]1")?;
    let which = *rest.first().filter(|digit| matches!(digit, b'0'..=b'2'))?;
    let rest = rest.get(1..)?.strip_prefix(b";")?;
    let end = rest.iter().position(|&byte| byte == 0x07 || byte == 0x1b)?;
    let ending = if rest[end] == 0x07 { 1 } else if rest.get(end + 1) == Some(&b'\\') { 2 } else { return None };
    Some((which, &rest[..end], 5 + end + ending))
}

/// `ESC [ 6 ; height ; width t`
fn cell_size(tail: &[u8]) -> Option<(u64, u64, usize)> {
    let rest = tail.strip_prefix(b"\x1b[6;")?;
    let (height, used) = digits(rest)?;
    let rest = rest[used..].strip_prefix(b";")?;
    let (width, more) = digits(rest)?;
    (rest.get(more) == Some(&b't')).then_some((height, width, 4 + used + 1 + more + 1))
}

/// `ESC [ ? [digits;]* c`
fn device_attributes(tail: &[u8]) -> Option<usize> {
    let rest = tail.strip_prefix(b"\x1b[?")?;
    let used = rest.iter().take_while(|&&byte| byte.is_ascii_digit() || byte == b';').count();
    (rest.get(used) == Some(&b'c')).then_some(3 + used + 1)
}

fn digits(bytes: &[u8]) -> Option<(u64, usize)> {
    let used = bytes.iter().take_while(|byte| byte.is_ascii_digit()).count();
    let value = bytes[..used].iter().fold(0u64, |value, &digit| value.saturating_mul(10).saturating_add(u64::from(digit - b'0')));
    (used > 0).then_some((value, used))
}

/// `rgb:RRRR/GGGG/BBBB` (any hex width) as `#rrggbb`: each part's first two digits, one digit doubled.
fn rgb(body: &[u8]) -> Option<String> {
    let parts: Vec<&[u8]> = body.get(4..).filter(|_| body[..4].eq_ignore_ascii_case(b"rgb:"))?.split(|&byte| byte == b'/').collect();
    if parts.len() != 3 || parts.iter().any(|part| part.is_empty() || !part.iter().all(u8::is_ascii_hexdigit)) {
        return None;
    }
    let mut colour = String::from("#");
    for part in parts {
        let first = part[0].to_ascii_lowercase() as char;
        colour.push(first);
        colour.push(part.get(1).map_or(first, |second| second.to_ascii_lowercase() as char));
    }
    Some(colour)
}

#[cfg(test)]
#[path = "sequences_tests.rs"]
mod tests;
