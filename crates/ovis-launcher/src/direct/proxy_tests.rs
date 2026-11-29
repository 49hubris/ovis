use super::*;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UnixListener};

/// A server on a unix socket that answers each request with how many body bytes it read, and the proxy in front
/// of it on a loopback port.
async fn proxied(name: &str) -> (std::net::SocketAddr, std::path::PathBuf) {
    let folder = std::env::temp_dir().join(format!("ovis-proxy-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&folder).unwrap();
    let socket = folder.join("bridge.sock");
    let _ = std::fs::remove_file(&socket);
    let server = UnixListener::bind(&socket).unwrap();
    tokio::spawn(async move {
        loop {
            let (stream, _) = server.accept().await.unwrap();
            tokio::spawn(async move {
                let service = service_fn(|request: Request<Incoming>| async move {
                    let read = request.into_body().collect().await.map(|body| body.to_bytes().len());
                    Ok::<_, Infallible>(Response::new(http_body_util::Full::new(bytes::Bytes::from(format!("{read:?}")))))
                });
                let _ = http1::Builder::new().serve_connection(TokioIo::new(stream), service).await;
            });
        }
    });
    let public = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = public.local_addr().unwrap();
    let path = socket.clone();
    tokio::spawn(async move {
        loop {
            let (stream, peer) = public.accept().await.unwrap();
            let (path, backend) = (path.clone(), Arc::new(Backend::default()));
            tokio::spawn(async move {
                let service = service_fn(move |request| {
                    let (path, backend) = (path.clone(), backend.clone());
                    async move { Ok::<_, Infallible>(forward(request, peer, &path, &backend).await) }
                });
                let _ = http1::Builder::new().serve_connection(TokioIo::new(stream), service).with_upgrades().await;
            });
        }
    });
    (address, folder)
}

async fn status_line(stream: &mut TcpStream) -> String {
    let mut answer = Vec::new();
    while !answer.windows(2).any(|pair| pair == b"\r\n") {
        let mut chunk = [0u8; 256];
        let read = stream.read(&mut chunk).await.unwrap();
        assert_ne!(read, 0, "the proxy closed without an answer");
        answer.extend_from_slice(&chunk[..read]);
    }
    String::from_utf8_lossy(&answer).lines().next().unwrap_or_default().to_owned()
}

#[tokio::test]
async fn a_request_body_that_stops_coming_is_given_up_and_one_that_keeps_coming_is_not() {
    let (address, folder) = proxied("body").await;
    let head = "POST /api/upload HTTP/1.1\r\nHost: pc.test\r\nContent-Length: 120\r\n\r\n";
    let mut stalled = TcpStream::connect(address).await.unwrap();
    stalled.write_all(format!("{head}0123456789").as_bytes()).await.unwrap();
    let given_up = tokio::time::timeout(BODY_IDLE + Duration::from_secs(3), status_line(&mut stalled)).await;
    // a body that keeps coming, slower in all than the deadline but never idle that long
    let mut flowing = TcpStream::connect(address).await.unwrap();
    flowing.write_all(head.as_bytes()).await.unwrap();
    for _ in 0..12 {
        tokio::time::sleep(BODY_IDLE / 6).await;
        flowing.write_all(b"0123456789").await.unwrap();
    }
    let served = tokio::time::timeout(Duration::from_secs(5), status_line(&mut flowing)).await;
    let _ = std::fs::remove_dir_all(&folder);
    assert!(given_up.expect("the stalled body still holds the request").starts_with("HTTP/1.1 408"));
    assert!(served.unwrap().starts_with("HTTP/1.1 200"));
}

#[test]
fn a_client_cannot_name_the_peer_away_or_bring_its_own() {
    let mut headers = HeaderMap::new();
    headers.insert(CONNECTION, HeaderValue::from_static("keep-alive, X-Ovis-Peer"));
    headers.insert("keep-alive", HeaderValue::from_static("timeout=5"));
    headers.insert(PEER, HeaderValue::from_static("127.0.0.1:1"));
    assert!(!outgoing(&mut headers, "192.0.2.7:51000".parse().unwrap()));
    assert_eq!(headers.get(PEER).unwrap(), "192.0.2.7:51000");
    assert!(headers.get(CONNECTION).is_none() && headers.get("keep-alive").is_none());

    let mut upgrade = HeaderMap::new();
    upgrade.insert(CONNECTION, HeaderValue::from_static("Upgrade, x-ovis-peer"));
    upgrade.insert(UPGRADE, HeaderValue::from_static("websocket"));
    upgrade.insert("sec-websocket-key", HeaderValue::from_static("dGhlIHNhbXBsZSBub25jZQ=="));
    assert!(outgoing(&mut upgrade, "[::1]:40000".parse().unwrap()));
    assert_eq!(upgrade.get(PEER).unwrap(), "[::1]:40000");
    assert_eq!(upgrade.get(CONNECTION).unwrap(), "upgrade");
    assert_eq!(upgrade.get(UPGRADE).unwrap(), "websocket");
    assert!(upgrade.get("sec-websocket-key").is_some());
}
