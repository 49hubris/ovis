//! One framed connection to the core (herdr-core or ovis-core, hc's generation-1 protocol) carrying one attach, as
//! server/herdr-core/connection.ts speaks it: a plain `hello` line switches the connection to frames of
//! `[channel u32 LE][kind u8][len u32 LE][payload]`, channel 0 carries JSON-RPC, and the attach answers with a
//! channel of its own, whose first frames may come before that answer.

use bytes::{Buf, BytesMut};
use serde_json::{json, Value};
use std::io;
use std::path::Path;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

pub const DATA: u8 = 0;
pub const CREDIT: u8 = 1;
pub const CLOSE: u8 = 2;
pub const RESIZE: u8 = 3;
pub const FOCUS: u8 = 4;
pub const FACTS: u8 = 5;
pub const AUTOMATIC_INPUT: u8 = 6;
const AUTOMATIC_INPUT_FEATURE: &str = "automatic_input";
const HEADER_BYTES: usize = 9;
/// hc's own ceiling for one frame's payload, and for the plain hello line before framing
const MAX_PAYLOAD_BYTES: usize = 16 * 1024 * 1024;
const ANSWER_WITHIN: Duration = Duration::from_secs(10);
/// A write to hc or to a browser's socket that does not finish within this ends the viewer: the bounded stall of
/// docs/terminal-flow-control.md, so a reader that stopped cannot hold a viewer, its task and hc's attach for ever.
#[cfg(not(test))]
pub const WRITE_WITHIN: Duration = Duration::from_secs(10);
#[cfg(test)]
pub const WRITE_WITHIN: Duration = Duration::from_millis(300);
/// Scrollback lines each attach starts with (shared/terminal-flow.ts TERMINAL_HISTORY_LINES).
const HISTORY_LINES: u32 = 2000;

pub struct Frame {
    pub channel: u32,
    pub kind: u8,
    pub payload: Vec<u8>,
}

pub struct Attach<'a> {
    pub socket: &'a Path,
    pub terminal: &'a str,
    pub cols: u16,
    pub rows: u16,
    pub observe: bool,
}

#[derive(Debug, PartialEq)]
pub enum AttachError {
    /// hc answered `not_found` or `finished`
    Gone,
    Unreachable(String),
}

pub struct Core {
    stream: UnixStream,
    buffer: BytesMut,
    pub channel: u32,
    pub automatic_input: bool,
}

pub fn encode(channel: u32, kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(HEADER_BYTES + payload.len());
    frame.extend_from_slice(&channel.to_le_bytes());
    frame.push(kind);
    frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    frame.extend_from_slice(payload);
    frame
}

/// The next whole frame in `buffer`, taken out of it; an error for a length no frame of hc's can have.
pub fn take_frame(buffer: &mut BytesMut) -> io::Result<Option<Frame>> {
    if buffer.len() < HEADER_BYTES {
        return Ok(None);
    }
    let length = u32::from_le_bytes([buffer[5], buffer[6], buffer[7], buffer[8]]) as usize;
    if length > MAX_PAYLOAD_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, format!("a {length}-byte frame is over hc's limit")));
    }
    if buffer.len() < HEADER_BYTES + length {
        return Ok(None);
    }
    let channel = buffer.get_u32_le();
    let kind = buffer.get_u8();
    buffer.advance(4);
    Ok(Some(Frame { channel, kind, payload: buffer.split_to(length).to_vec() }))
}

impl Core {
    /// Connects, says hello and attaches; the frames hc sent on the attach's channel before its answer come back too.
    pub async fn attach(attach: &Attach<'_>) -> Result<(Core, Vec<Frame>), AttachError> {
        match tokio::time::timeout(ANSWER_WITHIN, Core::open(attach)).await {
            Ok(result) => result,
            Err(_) => Err(AttachError::Unreachable("hc did not answer in time".into())),
        }
    }

    async fn open(attach: &Attach<'_>) -> Result<(Core, Vec<Frame>), AttachError> {
        let unreachable = |error: io::Error| AttachError::Unreachable(error.to_string());
        let stream = UnixStream::connect(attach.socket).await.map_err(unreachable)?;
        let mut core = Core { stream, buffer: BytesMut::with_capacity(64 * 1024), channel: 0, automatic_input: false };
        let hello = json!({ "jsonrpc": "2.0", "id": 0, "method": "hello", "params": { "generation": 1, "framed": true } });
        core.stream.write_all(format!("{hello}\n").as_bytes()).await.map_err(unreachable)?;
        let features = core.read_hello().await?;
        let mut params = json!({ "terminal": attach.terminal, "cols": attach.cols, "rows": attach.rows, "history": HISTORY_LINES, "observe": attach.observe });
        if attach.observe {
            params["resize_notifications"] = Value::Bool(true);
        }
        let call = json!({ "jsonrpc": "2.0", "id": 1, "method": "terminal.attach", "params": params });
        core.send_on(0, DATA, call.to_string().as_bytes()).await.map_err(unreachable)?;
        let mut early = Vec::new();
        loop {
            let frame = core.next().await.map_err(unreachable)?.ok_or_else(|| AttachError::Unreachable("hc closed the connection".into()))?;
            if frame.channel != 0 {
                early.push(frame);
                continue;
            }
            let Ok(message) = serde_json::from_slice::<Value>(&frame.payload) else { continue };
            if message.get("id").and_then(Value::as_u64) != Some(1) {
                continue;
            }
            if let Some(error) = message.get("error") {
                let kind = error.pointer("/data/kind").and_then(Value::as_str).unwrap_or("error");
                return Err(if matches!(kind, "not_found" | "finished") { AttachError::Gone } else { AttachError::Unreachable(format!("hc refused the attach ({kind})")) });
            }
            let result = message.get("result").cloned().unwrap_or(Value::Null);
            let channel = result.get("channel").and_then(Value::as_u64).and_then(|channel| u32::try_from(channel).ok());
            let channel = channel.ok_or_else(|| AttachError::Unreachable("hc's attach answer names no channel".into()))?;
            core.channel = channel;
            core.automatic_input = features.iter().any(|feature| feature == AUTOMATIC_INPUT_FEATURE) && result.get("automatic_input") == Some(&Value::Bool(true));
            early.retain(|frame| frame.channel == channel);
            return Ok((core, early));
        }
    }

    /// Reads hello's one plain answer line; every byte after its newline is framed and stays buffered.
    async fn read_hello(&mut self) -> Result<Vec<String>, AttachError> {
        let unreachable = |error: io::Error| AttachError::Unreachable(error.to_string());
        let end = loop {
            if let Some(end) = self.buffer.iter().position(|&byte| byte == b'\n') {
                break end;
            }
            if self.buffer.len() > MAX_PAYLOAD_BYTES {
                return Err(AttachError::Unreachable("hc's hello answer is over its size limit".into()));
            }
            if self.stream.read_buf(&mut self.buffer).await.map_err(unreachable)? == 0 {
                return Err(AttachError::Unreachable("hc closed the connection before hello".into()));
            }
        };
        let line = self.buffer.split_to(end + 1);
        let answer: Value = serde_json::from_slice(&line).map_err(|_| AttachError::Unreachable("hc's hello answer is not JSON".into()))?;
        let result = answer.get("result").ok_or_else(|| AttachError::Unreachable("hc refused hello".into()))?;
        if result.get("generation").and_then(Value::as_u64) != Some(1) || result.get("framed") != Some(&Value::Bool(true)) {
            return Err(AttachError::Unreachable("hc does not speak framed generation 1".into()));
        }
        let features = result.get("features").and_then(Value::as_array).map(|list| list.iter().filter_map(Value::as_str).map(str::to_owned).collect());
        Ok(features.unwrap_or_default())
    }

    /// The next frame, or None once hc closed the connection. Cancel-safe: a frame read in part stays buffered.
    pub async fn next(&mut self) -> io::Result<Option<Frame>> {
        loop {
            if let Some(frame) = take_frame(&mut self.buffer)? {
                return Ok(Some(frame));
            }
            if self.stream.read_buf(&mut self.buffer).await? == 0 {
                return Ok(None);
            }
        }
    }

    /// A frame of `kind` on the attach's channel.
    pub async fn send(&mut self, kind: u8, payload: &[u8]) -> io::Result<()> {
        self.send_on(self.channel, kind, payload).await
    }

    async fn send_on(&mut self, channel: u32, kind: u8, payload: &[u8]) -> io::Result<()> {
        match tokio::time::timeout(WRITE_WITHIN, self.stream.write_all(&encode(channel, kind, payload))).await {
            Ok(written) => written,
            Err(_) => Err(io::Error::new(io::ErrorKind::TimedOut, "hc took no frame in time")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_are_read_whole_and_in_order() {
        let mut buffer = BytesMut::new();
        let first = encode(3, DATA, b"hello");
        buffer.extend_from_slice(&first[..7]);
        assert!(take_frame(&mut buffer).unwrap().is_none());
        buffer.extend_from_slice(&first[7..]);
        buffer.extend_from_slice(&encode(3, CLOSE, b""));
        let frame = take_frame(&mut buffer).unwrap().unwrap();
        assert_eq!((frame.channel, frame.kind, frame.payload.as_slice()), (3, DATA, b"hello".as_slice()));
        let close = take_frame(&mut buffer).unwrap().unwrap();
        assert_eq!((close.kind, close.payload.len()), (CLOSE, 0));
        assert!(buffer.is_empty());
        buffer.extend_from_slice(&[0, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff]);
        assert!(take_frame(&mut buffer).is_err());
    }
}
