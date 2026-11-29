use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::os::unix::io::AsRawFd;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{exit, Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::thread::sleep;
use std::time::{Duration, Instant};

/// The fd the bridge reads its supervisor's messages from: Node's (and Bun's) `NODE_CHANNEL_FD`.
const CHANNEL_FD: i32 = 3;
const READY_WITHIN: Duration = Duration::from_secs(20);
const STOP_GRACE: Duration = Duration::from_secs(6);

static STOP: AtomicBool = AtomicBool::new(false);

extern "C" fn on_signal(_: libc::c_int) {
    STOP.store(true, Ordering::SeqCst);
}

struct Bridge {
    child: Child,
    channel: UnixStream,
    restart: Receiver<()>,
}

fn boot_id() -> io::Result<String> {
    let mut bytes = [0u8; 16];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// The compiled server serves with `ovis-server serve`; a checkout runs `server/index.ts` on Bun, as `server/entries.ts` says.
fn bridge_command(root: &Path) -> Command {
    let compiled = root.join("server").join("ovis-server");
    let mut command = if compiled.is_file() {
        let mut command = Command::new(compiled);
        command.arg("serve");
        command
    } else {
        let mut command = Command::new(std::env::var("OVIS_BUN").unwrap_or_else(|_| "bun".into()));
        command.arg("server/index.ts");
        command
    };
    command.current_dir(root);
    command
}

fn launch(root: &Path, boot: &str) -> io::Result<Bridge> {
    let (ours, theirs) = UnixStream::pair()?;
    let fd = theirs.as_raw_fd();
    let mut command = bridge_command(root);
    command
        .env("OVIS_MANAGED", "1")
        .env("OVIS_RUNTIME_SWITCH", "1")
        .env("OVIS_BOOT_ID", boot)
        .env("NODE_CHANNEL_FD", CHANNEL_FD.to_string())
        .env("NODE_CHANNEL_SERIALIZATION_MODE", "json")
        .stdin(Stdio::null());
    // SAFETY: only async-signal-safe calls between fork and exec
    unsafe {
        command.pre_exec(move || {
            if fd == CHANNEL_FD {
                if libc::fcntl(fd, libc::F_SETFD, 0) < 0 {
                    return Err(io::Error::last_os_error());
                }
            } else if libc::dup2(fd, CHANNEL_FD) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = command.spawn()?;
    drop(theirs);
    let (sender, restart) = mpsc::channel();
    let reader = ours.try_clone()?;
    std::thread::spawn(move || {
        for line in BufReader::new(reader).lines().map_while(Result::ok) {
            if line.contains("\"type\":\"runtime-restart\"") && sender.send(()).is_err() {
                return;
            }
        }
    });
    Ok(Bridge { child, channel: ours, restart })
}

/// Only this exact bridge's answer counts: another program may hold the port, and an older bridge of ours too.
fn answers(origin: &str, boot: &str) -> bool {
    let Some(address) = origin.to_socket_addrs().ok().and_then(|mut found| found.next()) else { return false };
    let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_secs(1)) else { return false };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
    if write!(stream, "GET /api/health?scope=bridge HTTP/1.0\r\nHost: {origin}\r\n\r\n").is_err() {
        return false;
    }
    let mut response = String::new();
    let _ = stream.read_to_string(&mut response);
    response.starts_with("HTTP/1.1 200") && response.contains(boot)
}

fn stop(bridge: &mut Bridge) {
    if bridge.child.try_wait().ok().flatten().is_some() {
        return;
    }
    // SAFETY: a plain kill(2) of our own child
    unsafe { libc::kill(bridge.child.id() as i32, libc::SIGTERM) };
    let deadline = Instant::now() + STOP_GRACE;
    while Instant::now() < deadline {
        if bridge.child.try_wait().ok().flatten().is_some() {
            return;
        }
        sleep(Duration::from_millis(50));
    }
    let _ = bridge.child.kill();
    let _ = bridge.child.wait();
}

fn start(root: &Path, origin: &str) -> Bridge {
    let boot = boot_id().unwrap_or_else(|error| fail(&format!("no boot id: {error}")));
    let mut bridge = launch(root, &boot).unwrap_or_else(|error| fail(&format!("the bridge did not start: {error}")));
    let deadline = Instant::now() + READY_WITHIN;
    while Instant::now() < deadline && !STOP.load(Ordering::SeqCst) {
        if bridge.child.try_wait().ok().flatten().is_some() {
            break;
        }
        if answers(origin, &boot) {
            let _ = bridge.channel.write_all(b"{\"type\":\"bridge-accepted\"}\n");
            return bridge;
        }
        sleep(Duration::from_millis(100));
    }
    stop(&mut bridge);
    fail("The new bridge failed its startup health check.")
}

fn fail(message: &str) -> ! {
    eprintln!("{message}");
    exit(1)
}

fn main() {
    // SAFETY: the handler only stores to an atomic
    unsafe {
        let handler = on_signal as extern "C" fn(libc::c_int) as libc::sighandler_t;
        libc::signal(libc::SIGTERM, handler);
        libc::signal(libc::SIGINT, handler);
    }
    let root = std::env::var("OVIS_SOURCE_ROOT").map(PathBuf::from).unwrap_or_else(|_| std::env::current_dir().unwrap_or_default());
    let port = std::env::var("PORT").unwrap_or_else(|_| "7317".into());
    let host = match std::env::var("HOST").as_deref() {
        Ok("0.0.0.0") | Err(_) => "127.0.0.1".to_string(),
        Ok("::") => "[::1]".to_string(),
        Ok(host) if host.contains(':') => format!("[{host}]"),
        Ok(host) => host.to_string(),
    };
    let origin = format!("{host}:{port}");
    let mut bridge = start(&root, &origin);
    loop {
        if STOP.load(Ordering::SeqCst) {
            stop(&mut bridge);
            exit(0);
        }
        if bridge.restart.try_recv().is_ok() {
            stop(&mut bridge);
            bridge = start(&root, &origin);
        }
        if let Ok(Some(status)) = bridge.child.try_wait() {
            fail(&format!("Bridge exited unexpectedly ({status})."));
        }
        sleep(Duration::from_millis(100));
    }
}
