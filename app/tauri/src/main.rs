#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder};

const EXE: &str = if cfg!(windows) { ".exe" } else { "" };
const LISTENING: &str = "Ovis listening on ";
const DROPPED: [&str; 6] = ["HERDR_PLUGIN_ROOT", "HERDR_SOCKET", "OVIS_MANAGED", "OVIS_BOOT_ID", "OVIS_TOKEN", "HC_SOCKET"];

#[derive(Default)]
struct Shell {
    origin: Mutex<Option<String>>,
    server: Mutex<Option<Child>>,
}

fn origin_of(url: &Url) -> String {
    url.origin().ascii_serialization()
}

/// Ovis's own pages and the bundled start page stay in the window; any other address goes to the default browser.
fn stays(shell: &Shell, url: &Url) -> bool {
    if matches!(url.scheme(), "tauri" | "about" | "data") || url.host_str() == Some("tauri.localhost") {
        return true;
    }
    let own = shell.origin.lock().unwrap().clone();
    if own.as_deref() == Some(origin_of(url).as_str()) {
        return true;
    }
    if matches!(url.scheme(), "http" | "https" | "mailto") {
        open_outside(url.as_str());
    }
    false
}

fn open_outside(url: &str) {
    let result = if cfg!(target_os = "macos") {
        Command::new("open").arg(url).spawn()
    } else if cfg!(windows) {
        Command::new("cmd").args(["/C", "start", "", url]).spawn()
    } else {
        Command::new("xdg-open").arg(url).spawn()
    };
    if let Err(error) = result {
        eprintln!("Opening {url} outside failed: {error}");
    }
}

/// The same environment the Electron app gives the server (app/electron/src/children.ts `serverEnv`).
fn server_env(hc: &Path, state: &Path, port: u16) -> HashMap<String, String> {
    let mut env: HashMap<String, String> = std::env::vars().filter(|(name, _)| !DROPPED.contains(&name.as_str())).collect();
    env.entry("HC_SESSION".into()).or_insert_with(|| "ovis".into());
    for (name, value) in [
        ("OVIS_RUNTIME", "herdr-core".to_string()),
        ("OVIS_HC_BIN", hc.display().to_string()),
        ("OVIS_HC_BIN_BUNDLED", "1".into()),
        ("OVIS_STATE_DIR", state.display().to_string()),
        ("HOST", "127.0.0.1".into()),
        ("PORT", port.to_string()),
        ("OVIS_DESKTOP_APP", "1".into()),
    ] {
        env.insert(name.into(), value);
    }
    env
}

/// The port the server had last time while it is free, so the page keeps its storage; else a free one.
fn pick_port(saved: &Path) -> u16 {
    let last = fs::read_to_string(saved).ok().and_then(|text| text.trim().parse::<u16>().ok());
    if let Some(port) = last.filter(|port| TcpListener::bind(("127.0.0.1", *port)).is_ok()) {
        return port;
    }
    let port = TcpListener::bind(("127.0.0.1", 0)).and_then(|listener| listener.local_addr()).map(|addr| addr.port()).unwrap_or(7317);
    let _ = fs::write(saved, port.to_string());
    port
}

/// The core runs from a copy in the data folder, never from the app: it outlives the app and an update replaces the app.
fn install_core(bundled: &Path, bin: &Path) -> Result<PathBuf, String> {
    let installed = bin.join(format!("herdr-core{EXE}"));
    let same = fs::metadata(&installed).ok().map(|m| m.len()) == fs::metadata(bundled).ok().map(|m| m.len());
    if !same {
        fs::create_dir_all(bin).map_err(|e| format!("{}: {e}", bin.display()))?;
        let fresh = installed.with_extension("new");
        fs::copy(bundled, &fresh).map_err(|e| format!("copying herdr-core: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&fresh, fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
        }
        fs::rename(&fresh, &installed).map_err(|e| e.to_string())?;
    }
    Ok(installed)
}

fn pipe_to_log(stream: impl Read + Send + 'static, log: Arc<Mutex<File>>, found: Option<mpsc::Sender<String>>) {
    std::thread::spawn(move || {
        for line in BufReader::new(stream).lines().map_while(Result::ok) {
            let _ = writeln!(log.lock().unwrap(), "{line}");
            if let (Some(sender), Some(url)) = (&found, line.strip_prefix(LISTENING)) {
                let _ = sender.send(url.trim().to_string());
            }
        }
    });
}

/// Tauri's resource_dir() answers "unknown path" for an app it did not bundle itself (seen on macOS): then the
/// payload is found beside the executable, in the .app's `Contents/Resources` or the install folder's `resources`.
fn bundled_payload(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(dir) = app.path().resource_dir() {
        return Ok(dir.join("ovis"));
    }
    let exe = std::env::current_exe().map_err(|e| format!("the app's own path: {e}"))?;
    let dir = exe.parent().ok_or("the app's own folder")?;
    let resources = if cfg!(target_os = "macos") { dir.join("../Resources") } else { dir.join("resources") };
    Ok(resources.join("ovis"))
}

/// Starts herdr-core and the Ovis server from the bundled payload (the Electron app's `stage`), and answers the server's address.
fn start_server(app: &AppHandle) -> Result<String, String> {
    if let Ok(url) = std::env::var("OVIS_URL") {
        return Ok(url);
    }
    let payload = match std::env::var("OVIS_DESKTOP_STAGE") {
        Ok(dir) => PathBuf::from(dir),
        Err(_) => bundled_payload(app)?,
    };
    let data = app.path().app_data_dir().map_err(|e| format!("the app's data folder: {e}"))?;
    fs::create_dir_all(data.join("logs")).map_err(|e| e.to_string())?;
    let log = Arc::new(Mutex::new(OpenOptions::new().create(true).append(true).open(data.join("logs/ovis.log")).map_err(|e| e.to_string())?));
    let started = Instant::now();
    let step = |what: &str| {
        let _ = writeln!(log.lock().unwrap(), "[desktop] +{} ms {what}", started.elapsed().as_millis());
    };

    let hc = install_core(&payload.join(format!("bin/herdr-core{EXE}")), &data.join("bin"))?;
    let port = pick_port(&data.join("port"));
    let env = server_env(&hc, &data.join("server"), port);
    let home = app.path().home_dir().unwrap_or_else(|_| data.clone());
    // the core it starts keeps hc's stdout and stderr open: waiting for their end (output()) would wait for the core
    let core_log = log.lock().unwrap().try_clone().map_err(|e| e.to_string())?;
    let core = Command::new(&hc)
        .args(["server", "start"])
        .current_dir(home)
        .env_clear()
        .envs(&env)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(core_log)
        .status()
        .map_err(|e| format!("herdr-core: {e}"))?;
    if !core.success() {
        return Err(format!("herdr-core did not start ({core}); see logs/ovis.log"));
    }
    step("herdr-core runs");

    let server_dir = payload.join("server");
    let mut child = Command::new(server_dir.join(format!("ovis-server{EXE}")))
        .arg("serve")
        .current_dir(&server_dir)
        .env_clear()
        .envs(&env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("the Ovis server: {e}"))?;
    step("server started");
    let (sender, receiver) = mpsc::channel();
    pipe_to_log(child.stdout.take().unwrap(), log.clone(), Some(sender));
    pipe_to_log(child.stderr.take().unwrap(), log.clone(), None);
    app.state::<Shell>().server.lock().unwrap().replace(child);
    let url = receiver.recv_timeout(Duration::from_secs(60)).map_err(|_| "the Ovis server did not answer within 60 s".to_string())?;
    step("server listens");
    Ok(url)
}

fn main() {
    let app = tauri::Builder::default()
        .manage(Shell::default())
        .setup(|app| {
            let handle = app.handle().clone();
            let guard = handle.clone();
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Ovis")
                .inner_size(1280.0, 820.0)
                .on_navigation(move |url| stays(&guard.state::<Shell>(), url))
                .build()?;
            std::thread::spawn(move || match start_server(&handle).and_then(|url| Url::parse(&url).map_err(|e| e.to_string())) {
                Ok(url) => {
                    handle.state::<Shell>().origin.lock().unwrap().replace(origin_of(&url));
                    let _ = window.navigate(url);
                }
                Err(error) => {
                    eprintln!("Ovis could not start: {error}");
                    let text = js_string_literal(&error);
                    let _ = window.eval(&format!("document.getElementById('status').textContent = {text}"));
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("the Tauri app could not be built");
    app.run(|app, event| {
        if let RunEvent::Exit = event {
            if let Some(mut child) = app.state::<Shell>().server.lock().unwrap().take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    });
}

fn js_string_literal(text: &str) -> String {
    let escaped: String = text.chars().flat_map(|c| match c {
        '\\' => "\\\\".chars().collect::<Vec<_>>(),
        '"' => "\\\"".chars().collect(),
        '\n' => "\\n".chars().collect(),
        '<' => "\\u003c".chars().collect(),
        c => vec![c],
    }).collect();
    format!("\"{escaped}\"")
}
