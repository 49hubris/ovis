//! Every request but the terminal gateway's goes on to the server on its private unix socket: HTTP/1.1 over one
//! kept-alive connection per browser connection, bodies streamed both ways (SSE, uploads), and an upgrade (`/ws`)
//! turned into a byte tunnel. The real peer goes along as `x-ovis-peer`, never what the client said.

use super::{respond, Body};
use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::client::conn::http1::SendRequest;
use hyper::header::{HeaderMap, HeaderValue, CONNECTION, UPGRADE};
use hyper::{Request, Response, StatusCode, Version};
use hyper_util::rt::TokioIo;
use std::net::SocketAddr;
use std::path::Path;
use tokio::net::UnixStream;
use tokio::sync::Mutex;

const PEER: &str = "x-ovis-peer";
/// Headers that describe one connection, not the message: each side of the proxy sets its own.
const HOP_BY_HOP: [&str; 7] = ["connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"];

/// The server connection of one browser connection, made on its first request and again once the server closed it.
pub type Backend = Mutex<Option<SendRequest<Incoming>>>;

pub async fn forward(mut request: Request<Incoming>, peer: SocketAddr, socket: &Path, backend: &Backend) -> Response<Body> {
    let upgrade = request.headers().get(UPGRADE).is_some() && lists(request.headers(), "upgrade");
    let headers = request.headers_mut();
    headers.remove(PEER);
    // SocketAddr shows an IPv6 peer as [addr]:port
    if let Ok(value) = HeaderValue::from_str(&peer.to_string()) {
        headers.insert(PEER, value);
    }
    if !upgrade {
        strip(headers);
    }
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
        Err(_) => unavailable(),
    }
}

/// An upgrade gets a server connection of its own, which the tunnel then takes over.
async fn tunnel(mut request: Request<Incoming>, socket: &Path) -> Response<Body> {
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

async fn connect(socket: &Path) -> Option<SendRequest<Incoming>> {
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

fn lists(headers: &HeaderMap, token: &str) -> bool {
    headers.get_all(CONNECTION).iter().filter_map(|value| value.to_str().ok()).flat_map(|value| value.split(',')).any(|part| part.trim().eq_ignore_ascii_case(token))
}

fn strip(headers: &mut HeaderMap) {
    let named: Vec<String> = headers.get_all(CONNECTION).iter().filter_map(|value| value.to_str().ok()).flat_map(|value| value.split(',')).map(|part| part.trim().to_ascii_lowercase()).collect();
    for name in named.iter().map(String::as_str).chain(HOP_BY_HOP) {
        headers.remove(name);
    }
}
