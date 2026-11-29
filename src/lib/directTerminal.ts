import { DIRECT_TERMINAL_PATH, type DirectTerminalClientMessage, type DirectTerminalServerMessage } from "../../shared/direct-terminal.ts";
import { apiFetch } from "./api-request-id.ts";
import { getTransport, type WebSocketLike } from "./transport.ts";

/** the gateway's close codes (docs/direct-terminal.md): a revoke closes every socket, a gone terminal its own */
const REVOKED = 4401;
const TERMINAL_GONE = 4404;

/** The pane a direct terminal streams, at the grid it opens with; `observe`: its ticket neither types nor resizes. */
export interface DirectTarget { readonly paneId: string; readonly observe: boolean; grid: { cols: number; rows: number } }

export interface DirectTerminalEvents {
  /** terminal bytes, to write as they are; `acknowledge` from the write callback */
  output(data: Uint8Array, acknowledge: () => void): void;
  paintEnd(): void;
  geometry(cols: number, rows: number): void;
  exit(code: number | null): void;
  /**
   * no ticket, or a socket that failed before its first byte: the pane streams over /ws. `refused`: the PC answered
   * 409 (`direct_unavailable`), which no later attach of the pane changes; anything else may pass.
   */
  unavailable(refused: boolean): void;
  /** the socket closed after its first byte (a lost network, say): whether to open another is the owner's call */
  lost(): void;
}

/**
 * One pane's terminal from the launcher's gateway (docs/direct-terminal.md): a ticket from this server, then a socket
 * of its own with binary bytes both ways. A revoke (4401) asks for one new ticket, which a revoked device cannot get.
 */
export class DirectTerminal {
  private socket: WebSocketLike | null = null;
  private renewed = false;
  private ended = false;
  private readonly encoder = new TextEncoder();

  constructor(private readonly target: DirectTarget, private readonly events: DirectTerminalEvents) {
    void this.open();
  }

  get observe(): boolean {
    return this.target.observe;
  }

  /** Typed bytes, or the terminal's own `automatic` answer to a query; false when the socket cannot take them now. */
  type(text: string, automatic: boolean): boolean {
    const socket = this.socket;
    if (socket === null || socket.readyState !== socket.OPEN) return false;
    if (automatic) this.send({ type: "reply", data: text });
    else socket.send(this.encoder.encode(text));
    return true;
  }

  resize(cols: number, rows: number): void {
    this.target.grid = { cols, rows };
    this.send({ type: "resize", cols, rows });
  }

  close(): void {
    this.ended = true;
    const socket = this.socket;
    this.socket = null;
    socket?.close(1000);
  }

  private send(message: DirectTerminalClientMessage): void {
    const socket = this.socket;
    if (socket !== null && socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
  }

  private end(tell: () => void): void {
    if (this.ended) return;
    this.ended = true;
    tell();
  }

  private async ticket(): Promise<{ url: string } | { refused: boolean }> {
    try {
      const response = await apiFetch(DIRECT_TERMINAL_PATH, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ pane_id: this.target.paneId, observe: this.target.observe }),
      });
      // the endpoint's one 409 is direct_unavailable: this pane does not stream from this PC's gateway
      if (response.status === 409) return { refused: true };
      if (!response.ok) return { refused: false };
      const body: unknown = await response.json();
      return typeof body === "object" && body !== null && "url" in body && typeof body.url === "string" ? { url: body.url } : { refused: false };
    } catch {
      return { refused: false };
    }
  }

  private async open(): Promise<void> {
    const ticket = await this.ticket();
    if (this.ended) return;
    if ("refused" in ticket) return this.end(() => this.events.unavailable(ticket.refused));
    const address = new URL(ticket.url, window.location.href);
    address.protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    address.searchParams.set("cols", String(this.target.grid.cols));
    address.searchParams.set("rows", String(this.target.grid.rows));
    const socket = getTransport().openSocket(address.href);
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    let received = false;
    socket.addEventListener("message", (event) => {
      if (this.socket !== socket) return;
      if (typeof event.data !== "string") {
        const data = new Uint8Array(event.data as ArrayBuffer);
        received = true;
        this.events.output(data, () => { if (this.socket === socket) this.send({ type: "ack", bytes: data.byteLength }); });
        return;
      }
      let message: DirectTerminalServerMessage;
      try { message = JSON.parse(event.data) as DirectTerminalServerMessage; } catch { return; }
      switch (message.type) {
        case "paint-end": this.events.paintEnd(); return;
        case "geometry": this.events.geometry(message.cols, message.rows); return;
        case "exit": this.end(() => this.events.exit(message.code)); return;
        default: message satisfies never;
      }
    });
    socket.addEventListener("close", (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (this.ended) return;
      if (event.code === REVOKED && !this.renewed) {
        this.renewed = true;
        void this.open();
        return;
      }
      if (event.code === TERMINAL_GONE) this.end(() => this.events.exit(null));
      else if (!received) this.end(() => this.events.unavailable(false));
      else this.end(() => this.events.lost());
    });
    socket.addEventListener("error", () => { socket.close(); });
  }
}
