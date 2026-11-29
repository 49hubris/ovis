# Ovis desktop on Tauri (spike)

A spike, not a product: the Electron app's job (`app/electron`) done by a Tauri shell, which draws
the page with the system webview (WKWebView on macOS, WebKitGTK on Linux, WebView2 on Windows)
instead of a bundled Chromium. It runs the same payload the Electron app stages: herdr-core and
the compiled Ovis server (`<Resources>/ovis`, or `OVIS_DESKTOP_STAGE`).

What it does, as `app/electron/src/children.ts` does:

1. Copies the bundled hc to `<app data>/bin` and runs `hc server start` (`HC_SESSION`, else `ovis`).
2. Starts `ovis-server serve` with the Electron app's server environment, on the port it had last
   time while that port is free, and waits for `Ovis listening on`.
3. Opens the window on that address. Other addresses open in the default browser.

`OVIS_URL=http://127.0.0.1:7317/` skips 1 and 2 and opens a running server instead.

```sh
cd app/tauri
cargo build --release
OVIS_DESKTOP_STAGE=../electron/stage ../../target/release/ovis-desktop-tauri   # or CARGO_TARGET_DIR's
```

Not here yet (the Electron app has them): tray and Keep Computer Awake, single instance and
`ovis://open` links, window.open for Ovis's own pages, updates, the connection screen with logs,
the preload bridges (`ovisBrowsers`, the built-in browser), stopping the server when the app is
killed by a signal rather than quit, and Linux/Windows packaging.
