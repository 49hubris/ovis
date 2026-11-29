# ovis-launcher (spike)

A spike, not a product: `server/managed.ts` and `server/supervisor.ts` (two Bun processes that stay
up beside the server) as one small Rust process.

It starts the bridge the way the supervisor does (`ovis-server serve` when the compiled server is in
`server/`, else `bun server/index.ts`) with `OVIS_MANAGED=1` and a boot id, hands it a Node IPC
channel on fd 3 (`NODE_CHANNEL_FD`, JSON lines), waits until `/api/health?scope=bridge` answers with
that boot id, sends `bridge-accepted`, restarts the bridge on `runtime-restart`, and stops it on
SIGTERM or SIGINT (SIGKILL after 6 s).

Not here yet: the updater (check, download, verify, install, hand over, roll back), the owner lock,
the state-dir moves, the Rust PTY host install, Windows.

```sh
cargo build --release --manifest-path crates/ovis-launcher/Cargo.toml
OVIS_SOURCE_ROOT=$PWD PORT=7317 crates/ovis-launcher/target/release/ovis-launcher
```
