use super::*;
use crate::direct::core::{encode, take_frame};
use crate::direct::ticket::{sign, Tickets};
use bytes::BytesMut;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use std::convert::Infallible;
use std::sync::{mpsc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UnixListener, UnixStream};

const CHANNEL: u32 = 7;

async fn next_frame<R: AsyncRead + Unpin>(stream: &mut R, buffer: &mut BytesMut) -> Option<Frame> {
    loop {
        if let Some(frame) = take_frame(buffer).unwrap() {
            return Some(frame);
        }
        if stream.read_buf(buffer).await.unwrap() == 0 {
            return None;
        }
    }
}

/// hc as far as one attach goes: hello, the attach's answer, then every frame up to the viewer's CLOSE.
async fn core_until_close(stream: &mut UnixStream) -> bool {
    let mut buffer = answer_attach(stream).await;
    while let Some(frame) = next_frame(stream, &mut buffer).await {
        if frame.channel == CHANNEL && frame.kind == CLOSE {
            return true;
        }
    }
    false
}

/// hc's hello and attach answer; what came after them stays in the buffer returned.
async fn answer_attach(stream: &mut UnixStream) -> BytesMut {
    let mut buffer = BytesMut::new();
    while !buffer.contains(&b'\n') {
        assert_ne!(stream.read_buf(&mut buffer).await.unwrap(), 0, "the gateway said no hello");
    }
    let end = buffer.iter().position(|&byte| byte == b'\n').unwrap();
    let _hello = buffer.split_to(end + 1);
    stream.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":0,\"result\":{\"generation\":1,\"framed\":true}}\n").await.unwrap();
    let call = next_frame(stream, &mut buffer).await.unwrap();
    assert_eq!(call.channel, 0);
    stream.write_all(&encode(0, DATA, format!(r#"{{"jsonrpc":"2.0","id":1,"result":{{"channel":{CHANNEL}}}}}"#).as_bytes())).await.unwrap();
    buffer
}

fn core_socket(name: &str) -> (std::path::PathBuf, std::path::PathBuf) {
    let folder = std::env::temp_dir().join(format!("ovis-gateway-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&folder).unwrap();
    let path = folder.join("core.sock");
    let _ = std::fs::remove_file(&path);
    (folder, path)
}

#[tokio::test]
async fn a_browser_that_stops_reading_loses_its_viewer_within_the_write_deadline() {
    let (folder, path) = core_socket("stall");
    let listener = UnixListener::bind(&path).unwrap();
    let (core_told, core_heard) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut buffer = answer_attach(&mut stream).await;
        let (mut reading, mut writing) = stream.into_split();
        // hc keeps painting as long as the gateway takes its frames
        tokio::spawn(async move { while writing.write_all(&encode(CHANNEL, DATA, &[b'x'; 16 * 1024])).await.is_ok() {} });
        while let Some(frame) = next_frame(&mut reading, &mut buffer).await {
            if frame.channel == CHANNEL && frame.kind == CLOSE {
                let _ = core_told.send(());
                return;
            }
        }
    });
    // a browser whose connection takes a few KiB and is then never read again
    let (browser_side, gateway_side) = tokio::io::duplex(4096);
    let gateway = WebSocketStream::from_raw_socket(gateway_side, Role::Server, None).await;
    let (_revoke, revoked) = watch::channel(0);
    let ticket = Ticket { terminal: "t1".into(), socket: path, observe: false };
    let relaying = tokio::spawn(relay(gateway, ticket, (80, 24), revoked));
    let ended = tokio::time::timeout(WRITE_WITHIN + CLOSE_WITHIN + Duration::from_secs(3), async { (relaying.await, core_heard.await) }).await;
    drop(browser_side);
    let _ = std::fs::remove_dir_all(&folder);
    let (relayed, heard) = ended.expect("the relay still holds a browser that reads nothing");
    assert!(relayed.is_ok() && heard.is_ok(), "hc was not told to let go of the viewer");
}

/// The gateway alone on a loopback port, as route() serves it.
async fn serve_gateway(shared: Arc<Shared>) -> std::net::SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let shared = shared.clone();
            tokio::spawn(async move {
                let service = service_fn(move |request| {
                    let shared = shared.clone();
                    async move { Ok::<_, Infallible>(open(request, &shared)) }
                });
                let _ = http1::Builder::new().serve_connection(TokioIo::new(stream), service).with_upgrades().await;
            });
        }
    });
    address
}

async fn status_of(address: std::net::SocketAddr, request: String) -> String {
    let mut stream = TcpStream::connect(address).await.unwrap();
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut answer = Vec::new();
    while !answer.windows(2).any(|pair| pair == b"\r\n") {
        let mut chunk = [0u8; 256];
        let read = stream.read(&mut chunk).await.unwrap();
        assert_ne!(read, 0, "the gateway closed without an answer");
        answer.extend_from_slice(&chunk[..read]);
    }
    let line = String::from_utf8_lossy(&answer).lines().next().unwrap_or_default().to_owned();
    line
}

#[tokio::test]
async fn a_malformed_upgrade_answers_400_and_does_not_spend_the_ticket() {
    let key = [9u8; 32];
    let shared = Arc::new(Shared { tickets: Mutex::new(Tickets::new(key)), revoke: watch::channel(0).0, socket: "/nonexistent/bridge.sock".into() });
    let claims = json!({ "v": 1, "terminal": "t1", "socket": "/nonexistent/core.sock", "observe": true, "exp": now_ms() + 20_000, "nonce": "a".repeat(32) });
    let ticket = sign(&key, &claims);
    let address = serve_gateway(shared).await;
    let request = |headers: &str| format!("GET /ws/terminal?ticket={ticket}&cols=80&rows=24 HTTP/1.1\r\nHost: pc.test\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n{headers}\r\n");
    let good_key = "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n";
    assert!(status_of(address, request(good_key)).await.starts_with("HTTP/1.1 400"), "no Connection: Upgrade");
    for key in ["c2hvcnQ=", "not base64!", "dGhlIHNhbXBsZSBub25jZSBsb25n"] {
        let headers = format!("Connection: keep-alive, Upgrade\r\nSec-WebSocket-Key: {key}\r\n");
        assert!(status_of(address, request(&headers)).await.starts_with("HTTP/1.1 400"), "key {key}");
    }
    // the ticket was never spent: a well-formed upgrade still opens with it
    let headers = format!("Connection: keep-alive, Upgrade\r\n{good_key}");
    assert!(status_of(address, request(&headers)).await.starts_with("HTTP/1.1 101"));
}

#[test]
fn a_browser_gone_without_a_close_frame_lets_go_of_the_viewer_and_the_thread_serves_on() {
    let folder = std::env::temp_dir().join(format!("ovis-gateway-{}", std::process::id()));
    std::fs::create_dir_all(&folder).unwrap();
    let path = folder.join("core.sock");
    let _ = std::fs::remove_file(&path);
    let (told, heard) = mpsc::channel::<&'static str>();
    let runtime = tokio::runtime::Builder::new_current_thread().enable_io().enable_time().build().unwrap();
    let core_path = path.clone();
    // the launcher's one serving thread (mod.rs): a relay that never yields would stop everything else on it
    std::thread::spawn(move || {
        runtime.block_on(async move {
            let listener = UnixListener::bind(&core_path).unwrap();
            let core_told = told.clone();
            tokio::spawn(async move {
                let (mut stream, _) = listener.accept().await.unwrap();
                if core_until_close(&mut stream).await {
                    core_told.send("core got CLOSE").unwrap();
                }
            });
            let (browser_side, gateway_side) = tokio::io::duplex(1 << 16);
            let gateway = WebSocketStream::from_raw_socket(gateway_side, Role::Server, None).await;
            let mut browser = WebSocketStream::from_raw_socket(browser_side, Role::Client, None).await;
            let (_revoke, revoked) = watch::channel(0);
            let ticket = Ticket { terminal: "t1".into(), socket: core_path, observe: false };
            tokio::spawn(relay(gateway, ticket, (80, 24), revoked));
            // the attach is up once its first bytes (focus on, the display query) reach the browser
            assert!(matches!(browser.next().await, Some(Ok(Message::Binary(_)))));
            // the connection ends with no close frame: a killed tab, a phone that dropped the network
            drop(browser);
            tokio::time::sleep(Duration::from_millis(20)).await;
            told.send("still serving").unwrap();
            std::future::pending::<()>().await;
        });
    });
    let mut heard_all: Vec<&str> = (0..2).filter_map(|_| heard.recv_timeout(Duration::from_secs(5)).ok()).collect();
    heard_all.sort_unstable();
    let _ = std::fs::remove_dir_all(&folder);
    assert_eq!(heard_all, ["core got CLOSE", "still serving"]);
}
