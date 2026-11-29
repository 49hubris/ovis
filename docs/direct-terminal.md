# Direct terminal: bytes from the core to the browser without Bun

Rust port step 2 (integration branch `release/rust-relay`). Opt-in: `OVIS_DIRECT_TERMINAL=1` for the launcher.

## What changes

Today every terminal byte goes core -> `hc` framed socket -> Bun (`CoreAttachSession`: decode to a string,
track sequences and cursor mode, `JSON.stringify` into `pty-data`) -> `/ws` -> browser. That path is most of the
server's CPU (send ~20 %, `JSON.stringify` ~17 %, `onData` ~12 %) and its memory peaks.

With the direct terminal, the Rust launcher (`crates/ovis-launcher`) stands in front of the server:

```
browser ──HTTP, /ws──▶ launcher (public HOST:PORT) ──proxy──▶ Bun (private unix socket)
browser ──/ws/terminal?ticket──▶ launcher gateway ──hc framed protocol──▶ core socket
```

- The launcher owns the public address. Bun listens on a unix socket in its state folder (mode 0600 folder), so
  only the launcher reaches it. Every proxied request carries `x-ovis-peer` (the real peer `ip:port`, overwritten
  by the launcher after it dropped the client's hop-by-hop headers and every header its `Connection` names, so a client
  cannot name it away); Bun's `requestIP` reads it on that listener and refuses (400) a request there that names no
  peer. `PORT`/`HOST` keep meaning the public address, so pairing codes, LAN offers and health probes do not change.
- Login and device auth stay in Bun. `POST /api/terminal/direct {pane_id}` (normal auth) answers a ticket URL for
  a pane that runs on herdr-core; anything else answers 409 `direct_unavailable` and the client uses `/ws` as today.
- The client streams only a plain terminal attach from the gateway. The composer's Queue and Hold, the input line's
  Insert and the secret field lease the page's `/ws` attachment of the pane (server/core/pending.ts, input.ts), so
  while the chat lens, the input line or a secret field is shown the pane streams over `/ws`, until it is attached
  again (`HerdrSocket.keepOnBridge`).
- The gateway is a Rust port of `server/herdr-core/attach-session.ts`: the same bytes reach the browser (history
  clear on first data, display query, focus rules, cursor-key rewrite, paint end), only binary and without Bun.

## Which core

The gateway speaks hc's generation-1 framed protocol, which upstream herdr-core and our fork ovis-core share (the
fork is a rename). So it works on the herdr-core users run today (0.1.11+, Ovis pins 0.1.17); ovis-core is not
needed for this step and nothing is asked of herdr upstream. Panes on the herdr TUI runtime, Windows mirrors and
setups without the launcher (Electron, the remote-PC bundle, `bun run server`) keep the Bun path, which stays.

## Flow control

hc keeps one viewer per browser terminal with its own 256 KiB credit window. The browser acknowledges after the
terminal's write callback (as `pty-ack` today) and the gateway turns that into hc CREDIT, so memory stays bounded
end to end. A viewer that stops acknowledging does not hold its peers back: hc marks it behind and repaints it
from the core's screen once it has credit again (herdr-core `viewers.rs`). That replaces Bun's shared attach,
bounded 128 KiB replay and the 4008 eviction for direct viewers; it cannot stall a healthy peer by construction.
A browser that stops reading its socket does not keep its viewer either: a message to it (or a frame to hc) that
does not finish within 10 s ends the viewer, hc gets CLOSE and the browser 4008 (see Precisions).
Scrolling (#5031) is the browser's own history and does not change.

## Windows

The launcher does not stand in front on Windows (no direct terminal yet: the server there mostly shows mirrored
herdr panes that have no core stream). Everything runs as today.

## Wire contract

Ticket: `base64url(json) + "." + base64url(HMAC-SHA256(key, base64url(json)))`, json
`{"v":1,"terminal":"<hc terminal id>","socket":"<core socket path>","observe":bool,"exp":<unix ms>,"nonce":"<32 hex>"}`.
`key` is 32 random bytes (64 hex) the launcher puts in Bun's env as `OVIS_TERMINAL_GATEWAY_KEY`; tickets live 30 s
and are single use (the gateway remembers nonces until they expire). `observe` is true for a watching device or a
connection in the observe role. Revoking or demoting a device that asked for a ticket, or the gate closing on the open
LAN, sends `{"type":"terminal-revoke"}` on the launcher channel (from the device store's own events, so also when that
device has no `/ws` open; a lock still reaches it through the device's live `/ws`), and the gateway closes every direct
socket (4401); clients ask for a new ticket, which a revoked device cannot get.

`GET /ws/terminal?ticket=<t>&cols=<n>&rows=<n>` upgrades to a WebSocket after the ticket checks out (401 before
upgrade otherwise). Then:

- Server -> client binary: terminal bytes, to write as they are. Server -> client text (JSON):
  `{"type":"paint-end"}` once the first paint is in, `{"type":"geometry","cols":n,"rows":n}` (observers: adopt the
  pane's grid), `{"type":"exit","code":n|null}` then close 1000.
- Client -> server binary: typed bytes. Text (JSON): `{"type":"reply","data":"..."}` (bytes the terminal answered
  by itself), `{"type":"resize","cols":n,"rows":n}`, `{"type":"ack","bytes":n}` (after the write callback of
  that many received bytes). Observers' typing and resizing are dropped.
- Close codes: 4401 revoked, 4404 terminal gone, 1011 core unreachable, 4008 the browser stopped reading, 1002 an
  `ack` of more bytes than were sent and not yet acknowledged. A 409 for a pane's ticket keeps that pane on `/ws`
  for the rest of the page; a socket that fails before its first byte (or a ticket that fails otherwise: the network,
  a 5xx) keeps only that attach on `/ws`, and the pane's next attach tries the gateway once again.
- Typing has no receipt: the gateway confirms nothing. The client counts typing as arrived once terminal output
  came after it, or once its socket stayed open 2 s after it; typing a lost socket (or a `/ws` connection that ended
  and took it along) leaves unconfirmed goes to the pane's draft for review, as unconfirmed `/ws` typing does, and a
  password's key gives the same notice. Nothing is resent by itself.
- After the page asks to interact, a pane whose open direct socket was ticketed to watch takes no typing (input
  is refused, as on `/ws` before input-ready) until the role is acknowledged and a new socket has painted.
- A browser connection that ends without a close frame ends the viewer as a close does: hc gets CLOSE.

Precisions (what the launcher implements, `crates/ovis-launcher/src/direct/`):

- The HMAC key is the 32 bytes the hex decodes to, not the 64-character text: in Bun,
  `createHmac("sha256", Buffer.from(process.env.OVIS_TERMINAL_GATEWAY_KEY, "hex")).update(body).digest("base64url")`
  where `body` is the base64url (no padding) JSON. The key is new for each launcher process, so it outlives server
  restarts.
- `exp` must lie in `(now, now + 30 s]`. A ticket whose issue time (`exp - 30 s`) is at or before the last
  `terminal-revoke` is refused too, so a ticket a revoked device got just before the revoke opens nothing.
- The upgrade headers (`GET`, `Connection` listing `Upgrade`, `Upgrade: websocket`, `Sec-WebSocket-Version: 13`, a
  `Sec-WebSocket-Key` that is 16 bytes in base64) and `cols`/`rows` (integers in 1..1000) are checked first and
  answer 400, so a malformed request does not spend its ticket; only a ticket that fails answers 401.
- `ack` counts every binary byte the client received, including the few the gateway adds itself (the history
  clear, the display query, focus-on after a program's focus-off). The gateway credits hc only hc's share, and
  never more than hc's bytes it sent and was not acknowledged for: an `ack` above what is outstanding closes the
  socket with 1002 (a client that keeps to the contract never sends one), so no ack mints credit.
- The display query and focus-on wait while hc's stream stands inside an escape sequence or a UTF-8 character, read
  as TextDecoder reads UTF-8: a byte that cannot start or continue a character (0x80..0xc1 alone, 0xf5..0xff, a
  wrong continuation) is one replacement character, so malformed output never holds them back.
- Every write to the browser (one message) and to hc (one frame) has 10 s: hc's 256 KiB window crosses even a
  32 KiB/s link in that time, as docs/terminal-flow-control.md bounds a stall. On expiry hc gets CLOSE (within the
  same bound) and the browser a 4008 close frame if it takes one within 2 s; the viewer and its task end either way.
- A proxied request's headers have 30 s; its body may go 60 s without a byte, after which the request is given up
  (408). An upload that keeps sending is never cut, and responses (event streams) have no deadline.
- An observer sends nothing to the core but acks: its typing, resizing, replies, focus and display facts are dropped.
- The core's connection ending without a CLOSE for the stream (a core restart) closes with 1011, not `exit`.
- The launcher binds `HOST` (default 127.0.0.1) and `PORT` (default 7317), and also `[::1]` with
  `OVIS_IPV6_LOOPBACK=1` on 127.0.0.1, as the server did. It starts the server with
  `OVIS_LISTEN_UNIX=<state dir>/bridge.sock` (a stale file is removed first; the state folder is made 0700) and
  `OVIS_TERMINAL_GATEWAY_KEY`. If that path is too long for a unix socket (over 103 bytes), the direct terminal
  stays off and the server binds the public address itself. Proxied requests answer 502 while the server restarts.
