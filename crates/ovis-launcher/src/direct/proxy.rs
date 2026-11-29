//! Every request but the terminal gateway's goes on to the server on its private unix socket: HTTP/1.1 over one
//! kept-alive connection per browser connection, bodies streamed both ways (SSE, uploads), and an upgrade (`/ws`)
//! turned into a byte tunnel. The real peer goes along as `x-ovis-peer`, never what the client said.

use super::{respond, Body};
use bytes::Bytes;
use http_body_util::BodyExt;
use hyper::body::{Frame, Incoming, SizeHint};
use hyper::client::conn::http1::SendRequest;
use hyper::header::{HeaderMap, HeaderValue, CONNECTION, UPGRADE};
use hyper::{Request, Response, StatusCode, Version};
use hyper_util::rt::TokioIo;
use std::fmt;
use std::future::Future;
use std::net::SocketAddr;
use std::path::Path;
use std::pin::Pin;
use std::task::{Context, Poll};
use tokio::net::UnixStream;
use tokio::sync::Mutex;
use tokio::time::{Instant, Sleep};

const PEER: &str = "x-ovis-peer";
/// A request body that sends no byte for this long is given up (headers have mod.rs HEADERS_WITHIN). Responses are
/// the server's own and are never cut: an event stream may be quiet for long.
#[cfg(not(test))]
const BODY_IDLE: std::time::Duration = std::time::Duration::from_secs(60);
#[cfg(test)]
const BODY_IDLE: std::time::Duration = std::time::Duration::from_millis(300);
/// Headers that describe one connection, not the message: each side of the proxy sets its own.
const HOP_BY_HOP: [&str; 7] = ["connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"];

/// The server connection of one browser connection, made on its first request and again once the server closed it.
pub type Backend = Mutex<Option<SendRequest<IdleBody>>>;

/// A client's request body on its way to the server: it fails once no byte of it came for BODY_IDLE, so a client
/// that stops sending does not hold the request and its server connection for ever, and one that keeps sending
/// (an upload) is never cut.
pub struct IdleBody {
    body: Incoming,
    idle: Pin<Box<Sleep>>,
}

#[derive(Debug)]
pub enum BodyError {
    Client(hyper::Error),
    Idle,
}

impl fmt::Display for BodyError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            BodyError::Client(error) => write!(formatter, "the request body broke: {error}"),
            BodyError::Idle => write!(formatter, "the request body sent nothing for {} s", BODY_IDLE.as_secs()),
        }
    }
}

impl std::error::Error for BodyError {}

impl IdleBody {
    fn new(body: Incoming) -> Self {
        IdleBody { body, idle: Box::pin(tokio::time::sleep(BODY_IDLE)) }
    }
}

impl hyper::body::Body for IdleBody {
    type Data = Bytes;
    type Error = BodyError;

    fn poll_frame(self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, BodyError>>> {
        let this = self.get_mut();
        match Pin::new(&mut this.body).poll_frame(context) {
            Poll::Ready(frame) => {
                this.idle.as_mut().reset(Instant::now() + BODY_IDLE);
                Poll::Ready(frame.map(|frame| frame.map_err(BodyError::Client)))
            }
            Poll::Pending => this.idle.as_mut().poll(context).map(|()| Some(Err(BodyError::Idle))),
        }
    }

    fn is_end_stream(&self) -> bool {
        self.body.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.body.size_hint()
    }
}

pub async fn forward(request: Request<Incoming>, peer: SocketAddr, socket: &Path, backend: &Backend) -> Response<Body> {
    let mut request = request.map(IdleBody::new);
    let upgrade = outgoing(request.headers_mut(), peer);
    *request.version_mut() = Version::HTTP_11;
    if upgrade {
        return tunnel(request, socket).await;
    }
    let mut slot = backend.lock().await;
    let reusable = match slot.as_mut() {
        Some(sender) => sender.ready().await.is_ok(),
        None => false,
    };
    if !reusable {
        *slot = connect(socket).await;
    }
    let Some(sender) = slot.as_mut() else { return unavailable() };
    let sending = sender.send_request(request);
    drop(slot);
    match sending.await {
        Ok(response) => {
            let (mut parts, body) = response.into_parts();
            strip(&mut parts.headers);
            Response::from_parts(parts, body.boxed())
        }
        Err(error) if matches!(std::error::Error::source(&error).and_then(|cause| cause.downcast_ref::<BodyError>()), Some(BodyError::Idle)) => {
            respond(StatusCode::REQUEST_TIMEOUT, "The request body stopped coming.")
        }
        Err(_) => unavailable(),
    }
}

/// An upgrade gets a server connection of its own, which the tunnel then takes over.
async fn tunnel(mut request: Request<IdleBody>, socket: &Path) -> Response<Body> {
    let browser_side = hyper::upgrade::on(&mut request);
    let Some(mut sender) = connect(socket).await else { return unavailable() };
    let Ok(mut response) = sender.send_request(request).await else { return unavailable() };
    if response.status() == StatusCode::SWITCHING_PROTOCOLS {
        let server_side = hyper::upgrade::on(&mut response);
        tokio::spawn(async move {
            if let (Ok(browser), Ok(server)) = tokio::join!(browser_side, server_side) {
                let _ = tokio::io::copy_bidirectional(&mut TokioIo::new(browser), &mut TokioIo::new(server)).await;
            }
        });
    }
    let (parts, body) = response.into_parts();
    Response::from_parts(parts, body.boxed())
}

async fn connect(socket: &Path) -> Option<SendRequest<IdleBody>> {
    let stream = UnixStream::connect(socket).await.ok()?;
    let (sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.ok()?;
    tokio::spawn(async move {
        let _ = connection.with_upgrades().await;
    });
    Some(sender)
}

/// While the server restarts its socket is missing or refuses.
fn unavailable() -> Response<Body> {
    respond(StatusCode::BAD_GATEWAY, "The Ovis server is not answering; it may be restarting.")
}

/// The headers the server gets, and whether the request asks for an upgrade: this connection's own go, those the
/// client's `Connection` names among them, an upgrade asks for itself again, and `x-ovis-peer`, the real peer, is set
/// last, so no header a client sends can take it away.
fn outgoing(headers: &mut HeaderMap, peer: SocketAddr) -> bool {
    let upgrade = if lists(headers, "upgrade") { headers.get(UPGRADE).cloned() } else { None };
    strip(headers);
    headers.remove(PEER);
    if let Some(protocol) = &upgrade {
        headers.insert(CONNECTION, HeaderValue::from_static("upgrade"));
        headers.insert(UPGRADE, protocol.clone());
    }
    // SocketAddr shows an IPv6 peer as [addr]:port
    if let Ok(value) = HeaderValue::from_str(&peer.to_string()) {
        headers.insert(PEER, value);
    }
    upgrade.is_some()
}

fn lists(headers: &HeaderMap, token: &str) -> bool {
    headers.get_all(CONNECTION).iter().filter_map(|value| value.to_str().ok()).flat_map(|value| value.split(',')).any(|part| part.trim().eq_ignore_ascii_case(token))
}

fn strip(headers: &mut HeaderMap) {
    let named: Vec<String> = headers.get_all(CONNECTION).iter().filter_map(|value| value.to_str().ok()).flat_map(|value| value.split(',')).map(|part| part.trim().to_ascii_lowercase()).collect();
    for name in named.iter().map(String::as_str).chain(HOP_BY_HOP) {
        headers.remove(name);
    }
}

#[cfg(test)]
#[path = "proxy_tests.rs"]
mod tests;
