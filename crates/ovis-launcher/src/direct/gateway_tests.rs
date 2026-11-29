use super::*;
use crate::direct::core::{encode, take_frame};
use bytes::BytesMut;
use std::sync::mpsc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};

const CHANNEL: u32 = 7;

async fn next_frame(stream: &mut UnixStream, buffer: &mut BytesMut) -> Option<Frame> {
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
    while let Some(frame) = next_frame(stream, &mut buffer).await {
        if frame.channel == CHANNEL && frame.kind == CLOSE {
            return true;
        }
    }
    false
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
