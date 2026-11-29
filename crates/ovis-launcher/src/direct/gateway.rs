//! `GET /ws/terminal?ticket=&cols=&rows=` (docs/direct-terminal.md, "Wire contract"): the ticket is checked before
//! the upgrade, then one WebSocket carries one attach between the browser and the core.

use super::attach::{Action, Overacknowledged, Session};
use super::core::{Attach, AttachError, Core, Frame, CLOSE, DATA, RESIZE, WRITE_WITHIN};
use super::ticket::Ticket;
use super::{now_ms, respond, Body, Shared};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use hyper::body::Incoming;
use hyper::header::{CONNECTION, SEC_WEBSOCKET_ACCEPT, SEC_WEBSOCKET_KEY, SEC_WEBSOCKET_VERSION, UPGRADE};
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, Role, WebSocketConfig};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

pub const PATH: &str = "/ws/terminal";
const MAX_MESSAGE_BYTES: usize = 1 << 20;
const REVOKED: u16 = 4401;
const GONE: u16 = 4404;
const PROTOCOL_ERROR: u16 = 1002;
/// the browser took no message within WRITE_WITHIN (the code a stalled `/ws` viewer gets)
const STALLED: u16 = 4008;
const CLOSE_WITHIN: Duration = Duration::from_secs(2);


pub fn open(mut request: Request<Incoming>, shared: &Arc<Shared>) -> Response<Body> {
    let headers = request.headers();
    let has = |name, value: &str| headers.get_all(name).iter().filter_map(|told| told.to_str().ok()).flat_map(|told| told.split(',')).any(|part| part.trim().eq_ignore_ascii_case(value));
    // RFC 6455 4.2.1: the key is 16 random bytes in base64; all of it is checked before the ticket is spent
    let key = headers.get(SEC_WEBSOCKET_KEY).filter(|key| STANDARD.decode(key.as_bytes()).is_ok_and(|bytes| bytes.len() == 16)).cloned();
    let upgrading = has(CONNECTION, "upgrade") && has(UPGRADE, "websocket") && has(SEC_WEBSOCKET_VERSION, "13");
    let (Some(key), true, true) = (key, request.method() == hyper::Method::GET, upgrading) else {
        return respond(StatusCode::BAD_REQUEST, "a WebSocket upgrade is expected");
    };
    let query = request.uri().query().unwrap_or("");
    let field = |name: &str| query.split('&').find_map(|pair| pair.strip_prefix(name).and_then(|rest| rest.strip_prefix('=')));
    let grid = |name| field(name).and_then(|value| value.parse::<u16>().ok()).filter(|value| (1..=1000).contains(value));
    let (Some(cols), Some(rows)) = (grid("cols"), grid("rows")) else {
        return respond(StatusCode::BAD_REQUEST, "cols and rows must be integers in 1..1000");
    };
    // watched before the ticket is checked: a revoke between the two would otherwise count as seen, and leave open
    // the socket of a ticket checked just before it
    let revoked = shared.revoke.subscribe();
    let checked = shared.tickets.lock().map_err(|_| ()).and_then(|mut tickets| tickets.check(field("ticket").unwrap_or(""), now_ms()).map_err(|_| ()));
    let Ok(ticket) = checked else {
        return respond(StatusCode::UNAUTHORIZED, "the terminal ticket is not valid");
    };
    let mut digest = Sha1::new();
    digest.update(key.as_bytes());
    digest.update(b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
    let accept = STANDARD.encode(digest.finalize());
    let upgrading = hyper::upgrade::on(&mut request);
    tokio::spawn(async move {
        let Ok(upgraded) = upgrading.await else { return };
        let config = WebSocketConfig::default().max_message_size(Some(MAX_MESSAGE_BYTES)).max_frame_size(Some(MAX_MESSAGE_BYTES));
        let socket = WebSocketStream::from_raw_socket(TokioIo::new(upgraded), Role::Server, Some(config)).await;
        relay(socket, ticket, (cols, rows), revoked).await;
    });
    let mut response = respond(StatusCode::SWITCHING_PROTOCOLS, "");
    let headers = response.headers_mut();
    headers.insert(UPGRADE, hyper::header::HeaderValue::from_static("websocket"));
    headers.insert(CONNECTION, hyper::header::HeaderValue::from_static("Upgrade"));
    if let Ok(accept) = accept.parse() {
        headers.insert(SEC_WEBSOCKET_ACCEPT, accept);
    }
    response
}

enum End {
    /// the browser went: hc is told to let go of this viewer
    Browser,
    /// hc ended the stream and the browser was told
    Exited,
    Close(u16),
}

async fn relay<S: AsyncRead + AsyncWrite + Unpin>(mut socket: WebSocketStream<S>, ticket: Ticket, (cols, rows): (u16, u16), mut revoked: watch::Receiver<u64>) {
    let attach = Attach { socket: &ticket.socket, terminal: &ticket.terminal, cols, rows, observe: ticket.observe };
    let (mut core, early) = match Core::attach(&attach).await {
        Ok(attached) => attached,
        Err(error) => {
            if let AttachError::Unreachable(reason) = &error {
                eprintln!("ovis-launcher: terminal {} is unreachable: {reason}", ticket.terminal);
            }
            return close(&mut socket, if error == AttachError::Gone { GONE } else { 1011 }).await;
        }
    };
    let mut session = Session::new(ticket.observe);
    let mut end = None;
    for frame in early {
        end = from_core(Some(frame), &mut session, &mut core, &mut socket).await;
        if end.is_some() {
            break;
        }
    }
    if end.is_none() {
        let actions = session.attached(core.automatic_input);
        end = perform(actions, &mut core, &mut socket).await;
    }
    let end = match end {
        Some(end) => end,
        None => loop {
            let step = tokio::select! {
                frame = core.next() => from_core(frame.ok().flatten(), &mut session, &mut core, &mut socket).await,
                message = socket.next() => match message {
                    Some(Ok(message)) => from_browser(message, &mut session, &mut core, &mut socket).await,
                    // the browser's connection ended or broke without a close frame (a killed tab, a dropped network):
                    // after its error the stream only answers None, at once, so looping on would never yield again
                    Some(Err(_)) | None => Some(End::Browser),
                },
                _ = revocation(&mut revoked) => Some(End::Close(REVOKED)),
            };
            if let Some(end) = step {
                break end;
            }
        },
    };
    match end {
        End::Exited => {}
        End::Browser => {
            let _ = core.send(CLOSE, b"").await;
        }
        End::Close(code) => {
            let _ = core.send(CLOSE, b"").await;
            close(&mut socket, code).await;
        }
    }
}

/// Resolves on every `terminal-revoke`; never once nobody can revoke any more.
async fn revocation(revoked: &mut watch::Receiver<u64>) {
    if revoked.changed().await.is_err() {
        std::future::pending::<()>().await;
    }
}

async fn from_core<S: AsyncRead + AsyncWrite + Unpin>(frame: Option<Frame>, session: &mut Session, core: &mut Core, socket: &mut WebSocketStream<S>) -> Option<End> {
    let Some(frame) = frame else {
        eprintln!("ovis-launcher: the core's connection for a terminal ended");
        return Some(End::Close(1011));
    };
    if frame.channel != core.channel {
        return None;
    }
    match frame.kind {
        DATA => perform(session.output(&frame.payload), core, socket).await,
        CLOSE => {
            let reason = serde_json::from_slice::<Value>(&frame.payload).ok();
            let code = reason.as_ref().and_then(|reason| reason.get("exit_code")).and_then(Value::as_i64);
            let exit = json!({ "type": "exit", "code": code });
            if deliver(socket, Message::text(exit.to_string())).await.is_ok() {
                close(socket, 1000).await;
            }
            Some(End::Exited)
        }
        RESIZE if session.observing() && frame.payload.len() >= 4 => {
            let cols = u16::from_le_bytes([frame.payload[0], frame.payload[1]]);
            let rows = u16::from_le_bytes([frame.payload[2], frame.payload[3]]);
            let geometry = json!({ "type": "geometry", "cols": cols, "rows": rows });
            deliver(socket, Message::text(geometry.to_string())).await.err()
        }
        _ => None,
    }
}

async fn from_browser<S: AsyncRead + AsyncWrite + Unpin>(message: Message, session: &mut Session, core: &mut Core, socket: &mut WebSocketStream<S>) -> Option<End> {
    let actions = match message {
        Message::Binary(typed) => session.input(&typed, false),
        Message::Text(text) => {
            let Ok(message) = serde_json::from_str::<Value>(text.as_str()) else { return None };
            let number = |key| message.get(key).and_then(Value::as_u64);
            match message.get("type").and_then(Value::as_str) {
                Some("reply") => match message.get("data").and_then(Value::as_str) {
                    Some(data) => session.input(data.as_bytes(), true),
                    None => return None,
                },
                Some("resize") => {
                    let grid = |key| number(key).and_then(|value| u16::try_from(value).ok()).filter(|value| (1..=1000).contains(value));
                    match (grid("cols"), grid("rows")) {
                        (Some(cols), Some(rows)) => session.resize(cols, rows).into_iter().collect(),
                        _ => return None,
                    }
                }
                // an ack of bytes never sent breaks the flow control the viewer's credit rests on: the socket is closed
                Some("ack") => match session.ack(number("bytes")?) {
                    Ok(credit) => credit.into_iter().collect(),
                    Err(Overacknowledged) => return Some(End::Close(PROTOCOL_ERROR)),
                },
                _ => return None,
            }
        }
        Message::Close(_) => return Some(End::Browser),
        Message::Ping(_) | Message::Pong(_) | Message::Frame(_) => return None,
    };
    perform(actions, core, socket).await
}

async fn perform<S: AsyncRead + AsyncWrite + Unpin>(actions: Vec<Action>, core: &mut Core, socket: &mut WebSocketStream<S>) -> Option<End> {
    for action in actions {
        match action {
            Action::Browser(bytes) => {
                if let Err(end) = deliver(socket, Message::binary(bytes)).await {
                    return Some(end);
                }
            }
            Action::PaintEnd => {
                if let Err(end) = deliver(socket, Message::text(r#"{"type":"paint-end"}"#)).await {
                    return Some(end);
                }
            }
            Action::Core(kind, payload) => {
                if core.send(kind, &payload).await.is_err() {
                    return Some(End::Close(1011));
                }
            }
        }
    }
    None
}

/// One message to the browser. hc never has more than its 256 KiB window out to a viewer, which crosses even a
/// 32 KiB/s link within WRITE_WITHIN: a browser that takes no message in that time stopped reading.
async fn deliver<S: AsyncRead + AsyncWrite + Unpin>(socket: &mut WebSocketStream<S>, message: Message) -> Result<(), End> {
    match tokio::time::timeout(WRITE_WITHIN, socket.send(message)).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(_)) => Err(End::Browser),
        Err(_) => Err(End::Close(STALLED)),
    }
}

/// Sends the close frame and waits briefly for the browser's, so the code reaches it before the connection ends; a
/// browser that does not take the frame in that time is left as it is.
async fn close<S: AsyncRead + AsyncWrite + Unpin>(socket: &mut WebSocketStream<S>, code: u16) {
    let frame = CloseFrame { code: CloseCode::from(code), reason: "".into() };
    if !matches!(tokio::time::timeout(CLOSE_WITHIN, socket.send(Message::Close(Some(frame)))).await, Ok(Ok(()))) {
        return;
    }
    let _ = tokio::time::timeout(CLOSE_WITHIN, async { while let Some(Ok(_)) = socket.next().await {} }).await;
}

#[cfg(test)]
#[path = "gateway_tests.rs"]
mod tests;
