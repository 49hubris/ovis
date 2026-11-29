//! Terminal tickets (docs/direct-terminal.md, "Wire contract"): what Bun signs for one browser terminal and the
//! gateway accepts once, within 30 s, before any upgrade.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hmac::{Hmac, KeyInit, Mac};
use serde_json::Value;
use sha2::Sha256;
use std::collections::HashMap;
use std::path::PathBuf;

/// How long a ticket lives after Bun signs it: `exp` is at most this far ahead.
pub const LIFETIME_MS: u64 = 30_000;

#[derive(Debug, PartialEq)]
pub struct Ticket {
    pub terminal: String,
    pub socket: PathBuf,
    pub observe: bool,
}

#[derive(Debug, PartialEq)]
pub enum Refusal {
    Malformed,
    BadMac,
    Expired,
    Reused,
    /// signed before the last `terminal-revoke`: a revoked device may hold one
    Revoked,
}

pub struct Tickets {
    key: [u8; 32],
    /// nonces seen, until their ticket's `exp`
    nonces: HashMap<String, u64>,
    revoked_at: u64,
}

impl Tickets {
    pub fn new(key: [u8; 32]) -> Self {
        Tickets { key, nonces: HashMap::new(), revoked_at: 0 }
    }

    pub fn revoke(&mut self, now_ms: u64) {
        self.revoked_at = now_ms;
    }

    /// `ticket` is `base64url(json) "." base64url(HMAC-SHA256(key, base64url(json)))`; it is spent on success.
    pub fn check(&mut self, ticket: &str, now_ms: u64) -> Result<Ticket, Refusal> {
        self.nonces.retain(|_, exp| *exp > now_ms);
        let (body, mac) = ticket.split_once('.').ok_or(Refusal::Malformed)?;
        let mac = URL_SAFE_NO_PAD.decode(mac).map_err(|_| Refusal::Malformed)?;
        let mut signer = <Hmac<Sha256> as KeyInit>::new_from_slice(&self.key).map_err(|_| Refusal::BadMac)?;
        signer.update(body.as_bytes());
        // constant time: the comparison does not stop at the first byte that differs
        signer.verify_slice(&mac).map_err(|_| Refusal::BadMac)?;
        let json = URL_SAFE_NO_PAD.decode(body).map_err(|_| Refusal::Malformed)?;
        let claims: Value = serde_json::from_slice(&json).map_err(|_| Refusal::Malformed)?;
        if claims.get("v").and_then(Value::as_u64) != Some(1) {
            return Err(Refusal::Malformed);
        }
        let terminal = claims.get("terminal").and_then(Value::as_str).filter(|value| !value.is_empty()).ok_or(Refusal::Malformed)?;
        let socket = claims.get("socket").and_then(Value::as_str).filter(|value| !value.is_empty()).ok_or(Refusal::Malformed)?;
        let observe = claims.get("observe").and_then(Value::as_bool).ok_or(Refusal::Malformed)?;
        let exp = claims.get("exp").and_then(Value::as_u64).ok_or(Refusal::Malformed)?;
        let nonce = claims.get("nonce").and_then(Value::as_str).filter(|nonce| is_nonce(nonce)).ok_or(Refusal::Malformed)?;
        if exp <= now_ms || exp > now_ms + LIFETIME_MS {
            return Err(Refusal::Expired);
        }
        if exp - LIFETIME_MS <= self.revoked_at {
            return Err(Refusal::Revoked);
        }
        if self.nonces.contains_key(nonce) {
            return Err(Refusal::Reused);
        }
        self.nonces.insert(nonce.to_owned(), exp);
        Ok(Ticket { terminal: terminal.to_owned(), socket: PathBuf::from(socket), observe })
    }
}

fn is_nonce(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

#[cfg(test)]
pub fn sign(key: &[u8; 32], claims: &Value) -> String {
    let body = URL_SAFE_NO_PAD.encode(claims.to_string());
    let mut signer = <Hmac<Sha256> as KeyInit>::new_from_slice(key).expect("any key length");
    signer.update(body.as_bytes());
    format!("{body}.{}", URL_SAFE_NO_PAD.encode(signer.finalize().into_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const KEY: [u8; 32] = [7; 32];
    const NOW: u64 = 1_800_000_000_000;

    fn claims(exp: u64, nonce: &str) -> Value {
        json!({ "v": 1, "terminal": "t7", "socket": "/run/hc.sock", "observe": true, "exp": exp, "nonce": nonce })
    }

    #[test]
    fn a_good_ticket_opens_once() {
        let mut tickets = Tickets::new(KEY);
        let ticket = sign(&KEY, &claims(NOW + LIFETIME_MS, &"a".repeat(32)));
        assert_eq!(tickets.check(&ticket, NOW), Ok(Ticket { terminal: "t7".into(), socket: "/run/hc.sock".into(), observe: true }));
        assert_eq!(tickets.check(&ticket, NOW + 1), Err(Refusal::Reused));
    }

    #[test]
    fn another_key_or_an_edited_body_is_refused() {
        let mut tickets = Tickets::new(KEY);
        assert_eq!(tickets.check(&sign(&[8; 32], &claims(NOW + 1000, &"b".repeat(32))), NOW), Err(Refusal::BadMac));
        let ticket = sign(&KEY, &claims(NOW + 1000, &"b".repeat(32)));
        let (_, mac) = ticket.split_once('.').unwrap();
        let forged = format!("{}.{mac}", URL_SAFE_NO_PAD.encode(claims(NOW + 1000, &"c".repeat(32)).to_string()));
        assert_eq!(tickets.check(&forged, NOW), Err(Refusal::BadMac));
        assert_eq!(tickets.check("no-dot", NOW), Err(Refusal::Malformed));
        // the forgery spent nothing: the real ticket still opens
        assert!(tickets.check(&ticket, NOW).is_ok());
    }

    #[test]
    fn an_expired_or_far_future_ticket_is_refused() {
        let mut tickets = Tickets::new(KEY);
        assert_eq!(tickets.check(&sign(&KEY, &claims(NOW, &"d".repeat(32))), NOW), Err(Refusal::Expired));
        assert_eq!(tickets.check(&sign(&KEY, &claims(NOW + LIFETIME_MS + 1, &"d".repeat(32))), NOW), Err(Refusal::Expired));
    }

    #[test]
    fn nonces_are_forgotten_once_their_ticket_expired() {
        let mut tickets = Tickets::new(KEY);
        let nonce = "e".repeat(32);
        assert!(tickets.check(&sign(&KEY, &claims(NOW + 1000, &nonce)), NOW).is_ok());
        assert_eq!(tickets.nonces.len(), 1);
        assert_eq!(tickets.check(&sign(&KEY, &claims(NOW + 5000, &"f".repeat(32))), NOW + 2000).map(|_| ()), Ok(()));
        assert!(!tickets.nonces.contains_key(&nonce));
    }

    #[test]
    fn a_ticket_signed_before_a_revoke_is_refused() {
        let mut tickets = Tickets::new(KEY);
        let before = sign(&KEY, &claims(NOW + LIFETIME_MS, &"1".repeat(32)));
        tickets.revoke(NOW + 10);
        assert_eq!(tickets.check(&before, NOW + 20), Err(Refusal::Revoked));
        assert!(tickets.check(&sign(&KEY, &claims(NOW + 20 + LIFETIME_MS, &"2".repeat(32))), NOW + 20).is_ok());
    }

    #[test]
    fn claims_must_have_the_contract_shape() {
        let mut tickets = Tickets::new(KEY);
        let mut wrong = claims(NOW + 1000, "short");
        assert_eq!(tickets.check(&sign(&KEY, &wrong), NOW), Err(Refusal::Malformed));
        wrong = claims(NOW + 1000, &"3".repeat(32));
        wrong["v"] = json!(2);
        assert_eq!(tickets.check(&sign(&KEY, &wrong), NOW), Err(Refusal::Malformed));
    }
}
