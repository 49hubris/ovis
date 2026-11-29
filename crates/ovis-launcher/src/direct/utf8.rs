//! Where terminal output stands in UTF-8, for what must wait until it is between characters (attach.rs).

/// Where UTF-8 output stands, read as TextDecoder reads it (the WHATWG decoder): `needed` continuation bytes still to
/// come, the next of them in `lower..=upper`. A byte that cannot start or continue a character is one replacement
/// character and leaves the decoder between characters, so malformed output never holds what waits for that.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Utf8 {
    needed: u8,
    lower: u8,
    upper: u8,
}

impl Utf8 {
    pub const BETWEEN: Utf8 = Utf8 { needed: 0, lower: 0x80, upper: 0xbf };

    pub fn after(self, bytes: &[u8]) -> Utf8 {
        bytes.iter().fold(self, |state, &byte| state.step(byte))
    }

    pub fn between(self) -> bool {
        self.needed == 0
    }

    fn step(self, byte: u8) -> Utf8 {
        if self.needed > 0 && (self.lower..=self.upper).contains(&byte) {
            return Utf8 { needed: self.needed - 1, ..Utf8::BETWEEN };
        }
        // between characters, or a byte that broke the one begun: the decoder reads it afresh
        let (needed, lower, upper) = match byte {
            0xc2..=0xdf => (1, 0x80, 0xbf),
            0xe0 => (2, 0xa0, 0xbf),
            0xed => (2, 0x80, 0x9f),
            0xe1..=0xef => (2, 0x80, 0xbf),
            0xf0 => (3, 0x90, 0xbf),
            0xf4 => (3, 0x80, 0x8f),
            0xf1..=0xf3 => (3, 0x80, 0xbf),
            _ => return Utf8::BETWEEN,
        };
        Utf8 { needed, lower, upper }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_sees_a_character_cut_at_the_end_as_text_decoder_does() {
        let ga = "가".as_bytes();
        assert!(Utf8::BETWEEN.after(ga).between());
        let cut = Utf8::BETWEEN.after(&ga[..1]);
        assert!(!cut.between() && !cut.after(&ga[1..2]).between());
        assert!(cut.after(&ga[1..]).between());
        assert!(!Utf8::BETWEEN.after(b"ok\xf0\x9f").between());
        // a byte that breaks a character begun is read afresh: here the start of another
        assert!(!Utf8::BETWEEN.after(b"\xe2\xe2").between());
        assert!(Utf8::BETWEEN.after(b"\xe2A").between());
        // overlong and surrogate forms end at their first wrong byte
        assert!(Utf8::BETWEEN.after(b"\xe0\x9f").between());
        assert!(Utf8::BETWEEN.after(b"\xed\xa0").between());
        assert!(!Utf8::BETWEEN.after(b"\xed\x9f").between());
    }
}
