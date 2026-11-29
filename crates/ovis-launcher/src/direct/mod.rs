//! The direct terminal (docs/direct-terminal.md), unix only and opt-in with OVIS_DIRECT_TERMINAL=1: the launcher holds
//! the public address the server used to bind and fronts it (proxy.rs), the server listens on a unix socket in the
//! private state folder, and `/ws/terminal` (gateway.rs) carries terminal bytes between the browser and the core
//! without the server. It all runs on one tokio thread beside the launcher's own loop.

mod attach;
mod core;
mod gateway;
mod proxy;
mod sequences;
mod ticket;
mod utf8;

use bytes::Bytes;
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use std::convert::Infallible;
use std::fs;
use std::io::ErrorKind;
use std::net::{SocketAddr, TcpListener};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use ticket::Tickets;
use tokio::sync::watch;

/// shared/protocol.ts DEFAULT_PORT
const DEFAULT_PORT: u16 = 7317;
/// `sun_path` holds 104 bytes on macOS (108 on Linux), its NUL included.
const SOCKET_PATH_LIMIT: usize = 103;
const HEADERS_WITHIN: Duration = Duration::from_secs(30);

pub type Body = BoxBody<Bytes, hyper::Error>;

pub struct Shared {
    tickets: Mutex<Tickets>,
    revoke: watch::Sender<u64>,
    socket: PathBuf,
}

pub struct Direct {
    shared: Arc<Shared>,
    /// the HMAC key as the server gets it: 32 random bytes in hex
    key: String,
}

impl Direct {
    /// Binds the public address and starts serving it, or nothing when the direct terminal is off.
    pub fn start(state_dir: &Path) -> Result<Option<Direct>, String> {
        if std::env::var("OVIS_DIRECT_TERMINAL").as_deref() != Ok("1") {
            return Ok(None);
        }
        let socket = state_dir.join("bridge.sock");
        if socket.as_os_str().len() > SOCKET_PATH_LIMIT {
            eprintln!("ovis-launcher: {} is too long for a unix socket; the direct terminal stays off.", socket.display());
            return Ok(None);
        }
        // only this account may reach the server's socket
        fs::set_permissions(state_dir, fs::Permissions::from_mode(0o700)).map_err(|error| format!("The state folder {} cannot be made private: {error}", state_dir.display()))?;
        let listeners = bind()?;
        let mut key = [0u8; 32];
        getrandom::getrandom(&mut key).map_err(|error| format!("no randomness from the OS: {error}"))?;
        let shared = Arc::new(Shared { tickets: Mutex::new(Tickets::new(key)), revoke: watch::channel(0).0, socket });
        let runtime = tokio::runtime::Builder::new_current_thread().enable_io().enable_time().build().map_err(|error| format!("The direct terminal cannot start: {error}"))?;
        let serving = shared.clone();
        thread::Builder::new()
            .name("ovis-direct".into())
            .spawn(move || runtime.block_on(serve(listeners, serving)))
            .map_err(|error| format!("The direct terminal cannot start: {error}"))?;
        Ok(Some(Direct { shared, key: key.iter().map(|byte| format!("{byte:02x}")).collect() }))
    }

    /// What a server started behind the launcher is told: where to listen and the key its tickets are signed with.
    pub fn prepare(&self, command: &mut Command) -> Result<(), String> {
        match fs::remove_file(&self.shared.socket) {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(format!("The old server socket {} cannot be removed: {error}", self.shared.socket.display())),
        }
        command.env("OVIS_LISTEN_UNIX", &self.shared.socket).env("OVIS_TERMINAL_GATEWAY_KEY", &self.key);
        Ok(())
    }

    /// `terminal-revoke`: every open terminal socket closes (4401), and no ticket signed until now opens one.
    pub fn revoke(&self) {
        if let Ok(mut tickets) = self.shared.tickets.lock() {
            tickets.revoke(now_ms());
        }
        self.shared.revoke.send_modify(|revocations| *revocations += 1);
    }
}

/// HOST and PORT as the server reads them (server/index.ts); with OVIS_IPV6_LOOPBACK=1 on 127.0.0.1, [::1] too.
fn bind() -> Result<Vec<TcpListener>, String> {
    let host = std::env::var("HOST").unwrap_or_else(|_| "127.0.0.1".into());
    let port = match std::env::var("PORT") {
        Ok(port) if !port.is_empty() => port.parse::<u16>().map_err(|_| format!("Ovis cannot listen on port {port}: it is not a port number."))?,
        _ => DEFAULT_PORT,
    };
    let mut hosts = vec![host.as_str()];
    if std::env::var("OVIS_IPV6_LOOPBACK").as_deref() == Ok("1") && host == "127.0.0.1" {
        hosts.push("::1");
    }
    hosts
        .into_iter()
        .map(|host| {
            let listener = TcpListener::bind((host, port)).map_err(|error| refusal(host, port, error.kind()))?;
            listener.set_nonblocking(true).map_err(|error| error.to_string())?;
            Ok(listener)
        })
        .collect()
}

/// The server's own words for an address it cannot take (server/index.ts).
fn refusal(host: &str, port: u16, kind: ErrorKind) -> String {
    let shown = if host == "0.0.0.0" || host == "::" { "127.0.0.1" } else { host };
    let reason = match kind {
        ErrorKind::AddrInUse => format!("the port is in use. Another app (or Ovis) may already use it; start with another PORT=, or open http://{shown}:{port} if it is this app"),
        ErrorKind::AddrNotAvailable => "this PC has no such address; try HOST=127.0.0.1".into(),
        ErrorKind::PermissionDenied => "the port needs permission; try a PORT above 1024".into(),
        other => other.to_string(),
    };
    format!("Ovis cannot listen on {host}:{port}: {reason}.")
}

async fn serve(listeners: Vec<TcpListener>, shared: Arc<Shared>) {
    let mut accepting = Vec::new();
    for listener in listeners {
        match tokio::net::TcpListener::from_std(listener) {
            Ok(listener) => accepting.push(tokio::spawn(accept(listener, shared.clone()))),
            Err(error) => eprintln!("ovis-launcher: the public address cannot be served: {error}"),
        }
    }
    for task in accepting {
        let _ = task.await;
    }
}

async fn accept(listener: tokio::net::TcpListener, shared: Arc<Shared>) {
    loop {
        let Ok((stream, peer)) = listener.accept().await else {
            // out of descriptors, or a connection reset before it was taken: the next one may work
            tokio::time::sleep(Duration::from_millis(50)).await;
            continue;
        };
        let _ = stream.set_nodelay(true);
        let shared = shared.clone();
        tokio::spawn(async move {
            let backend = Arc::new(proxy::Backend::default());
            let service = service_fn(move |request| {
                let (shared, backend) = (shared.clone(), backend.clone());
                async move { Ok::<_, Infallible>(route(request, peer, &shared, &backend).await) }
            });
            let _ = http1::Builder::new()
                .timer(TokioTimer::new())
                .header_read_timeout(HEADERS_WITHIN)
                .serve_connection(TokioIo::new(stream), service)
                .with_upgrades()
                .await;
        });
    }
}

async fn route(request: Request<Incoming>, peer: SocketAddr, shared: &Arc<Shared>, backend: &proxy::Backend) -> Response<Body> {
    if request.uri().path() == gateway::PATH {
        return gateway::open(request, shared);
    }
    proxy::forward(request, peer, &shared.socket, backend).await
}

pub fn respond(status: StatusCode, text: &'static str) -> Response<Body> {
    let mut response = Response::new(Full::new(Bytes::from_static(text.as_bytes())).map_err(|never| match never {}).boxed());
    *response.status_mut() = status;
    response
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| since.as_millis() as u64)
}
