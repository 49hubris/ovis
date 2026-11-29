import { afterAll, afterEach, beforeAll, expect, it } from "bun:test";
import type { ServerMessage } from "../../shared/protocol.ts";
import { nativeTransport, setTransport, type WebSocketLike } from "./transport.ts";
import { HerdrSocket } from "./ws.ts";

/** the page's /ws and the gateway's /ws/terminal alike: text frames as JSON, binary ones as bytes */
class FakeSocket {
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readyState = 0;
  binaryType = "blob";
  readonly sent: ({ type: string; [key: string]: unknown } | Uint8Array)[] = [];
  private readonly listeners = new Map<string, ((event: any) => void)[]>();
  constructor(readonly url: string) {}
  addEventListener(type: string, listener: (event: any) => void): void { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]); }
  send(data: string | Uint8Array): void { this.sent.push(typeof data === "string" ? JSON.parse(data) : data); this.emit("sent", data); }
  frames(type: string): { type: string; [key: string]: unknown }[] { return this.sent.filter((frame): frame is { type: string } => !(frame instanceof Uint8Array) && frame.type === type); }
  close(): void { this.readyState = 3; }
  closeEvent(code: number): void { this.readyState = 3; this.emit("close", { code }); }
  open(): void { this.readyState = 1; this.emit("open", {}); }
  receive(message: unknown): void { this.emit("message", { data: JSON.stringify(message) }); }
  receiveBytes(bytes: Uint8Array): void { this.emit("message", { data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }); }
  next(type: string): Promise<void> { return new Promise((resolve) => this.addEventListener("sent", (data) => { if (typeof data === "string" && JSON.parse(data).type === type) resolve(); })); }
  private emit(type: string, event: unknown): void { for (const listener of this.listeners.get(type) ?? []) listener(event); }
}

const globals = globalThis as unknown as { window?: unknown; location?: unknown };
const before = { window: globals.window, location: globals.location };
beforeAll(() => { globals.window = globalThis; globals.location = { origin: "https://pc.test", href: "https://pc.test/", protocol: "https:", host: "pc.test" }; });
afterAll(() => { globals.window = before.window; globals.location = before.location; });
afterEach(() => { setTransport(nativeTransport); });

const OFFER = ["direct-terminal", "input-ready", "terminal-history", "conversation-watch", "conversation-watch-detached"];

/** a PC whose gateway answers each ticket ask with `answers` in turn (a URL, or a refusal), and the sockets the page opens */
function pc(answers: (string | number)[]) {
  const tickets: unknown[] = [];
  const gateways: FakeSocket[] = [];
  let bridge: FakeSocket | null = null;
  let gatewayOpened: (socket: FakeSocket) => void = () => {};
  setTransport({
    ...nativeTransport,
    fetch: async (_input, init) => {
      tickets.push(JSON.parse(String(init?.body)));
      const answer = answers.shift() ?? 409;
      return typeof answer === "number" ? Response.json({ error: { code: "direct_unavailable" } }, { status: answer }) : Response.json({ url: answer });
    },
    openSocket: (url) => {
      const socket = new FakeSocket(url);
      if (new URL(url).pathname === "/ws/terminal") { gateways.push(socket); gatewayOpened(socket); } else bridge = socket;
      return socket as unknown as WebSocketLike;
    },
  });
  return { tickets, gateways, bridge: () => bridge!, gateway: () => new Promise<FakeSocket>((resolve) => { gatewayOpened = resolve; }) };
}

it("streams a plain attach of this PC's pane from the gateway once the bridge offers it: bytes, acks, typing, replies, resize, exit", async () => {
  const page = pc(["/ws/terminal?ticket=t1"]);
  const client = new HerdrSocket("wss://pc.test/ws?machine_id=local");
  const told: ServerMessage[] = [];
  const output: string[] = [];
  let acknowledge = (): void => {};
  client.on((message) => told.push(message));
  client.onDirectOutput((pane, data, ack) => { output.push(`${pane} ${new TextDecoder().decode(data)}`); acknowledge = ack; });
  // as the page attaches: it always says it understands a Windows mirror's fit, which no herdr-core pane offers
  client.attach("w1:p1", 80, 24, false, true);
  client.watchConversation("w1:p1", true);
  client.connect();
  const bridge = page.bridge();
  bridge.open();
  const opened = page.gateway();
  bridge.receive({ type: "features", features: OFFER, connection: "c1" });
  const gateway = await opened;
  // the attachment the bridge was asked for goes; the chat is followed without one
  expect(bridge.frames("detach")).toEqual([{ type: "detach", pane_id: "w1:p1" }]);
  expect(page.tickets).toEqual([{ pane_id: "w1:p1", observe: false }]);
  expect(gateway.url).toBe("wss://pc.test/ws/terminal?ticket=t1&cols=80&rows=24");
  gateway.open();
  bridge.receive(snapshot());
  expect(bridge.frames("conversation-watch")).toEqual([{ type: "conversation-watch", pane_id: "w1:p1", enabled: true, detached: true }]);
  gateway.receiveBytes(new TextEncoder().encode("é$ "));
  // what the given-up attachment still sent is not this pane's screen
  bridge.receive({ type: "pty-data", pane_id: "w1:p1", data: "stale" });
  expect(output).toEqual(["w1:p1 é$ "]);
  expect(told.filter((message) => message.type === "pty-data")).toEqual([]);
  acknowledge();
  expect(gateway.frames("ack")).toEqual([{ type: "ack", bytes: 4 }]);
  expect(client.canInput("w1:p1")).toBe(false);
  gateway.receive({ type: "paint-end" });
  expect(told.at(-1)).toEqual({ type: "input-ready", pane_id: "w1:p1" });
  expect(client.canInput("w1:p1")).toBe(true);
  expect(client.sendInput("w1:p1", "ls\r")).toBe(true);
  expect(client.sendInput("w1:p1", "\x1b[1;1R", false, true)).toBe(true);
  client.resize("w1:p1", 100, 30);
  expect(gateway.sent.slice(1)).toEqual([new TextEncoder().encode("ls\r"), { type: "reply", data: "\x1b[1;1R" }, { type: "resize", cols: 100, rows: 30 }]);
  expect(bridge.frames("input").length + bridge.frames("resize").length).toBe(0);
  gateway.receive({ type: "exit", code: 0 });
  expect(told.at(-1)).toEqual({ type: "pty-exit", pane_id: "w1:p1", code: 0 });
  expect(client.canInput("w1:p1")).toBe(false);
  client.close();
});

it("attaches over /ws for the rest of the attach when the socket fails before its first byte, and asks one new ticket on a revoke", async () => {
  const page = pc(["/ws/terminal?ticket=t1", "/ws/terminal?ticket=t2", 409, "/ws/terminal?ticket=t4"]);
  const client = new HerdrSocket("wss://pc.test/ws?machine_id=local");
  client.connect();
  const bridge = page.bridge();
  bridge.open();
  bridge.receive({ type: "features", features: OFFER, connection: "c1" });
  let opened = page.gateway();
  client.attach("w1:p1", 80, 24);
  const first = await opened;
  first.open();
  first.receiveBytes(new Uint8Array([0x24]));
  opened = page.gateway();
  first.closeEvent(4401);
  const renewed = await opened;
  expect(page.tickets).toHaveLength(2);
  // the renewed socket fails before its first byte: no third ticket, the bridge attaches the pane
  const attached = bridge.next("attach");
  renewed.closeEvent(1011);
  await attached;
  expect(page.tickets).toHaveLength(2);
  expect(bridge.frames("attach").map((frame) => frame["pane_id"])).toEqual(["w1:p1"]);
  // another pane still asks: the PC refuses this one (409), which keeps it on /ws
  const refused = bridge.next("attach");
  client.attach("w1:p2", 80, 24);
  await refused;
  expect(page.tickets).toHaveLength(3);
  // the next attach of the pane whose socket failed tries the gateway again; the refused pane does not
  opened = page.gateway();
  client.attach("w1:p1", 80, 24);
  await opened;
  client.attach("w1:p2", 80, 24);
  expect(page.tickets.map((ticket) => (ticket as { pane_id: string }).pane_id)).toEqual(["w1:p1", "w1:p1", "w1:p2", "w1:p1"]);
  expect(bridge.frames("attach").map((frame) => frame["pane_id"])).toEqual(["w1:p1", "w1:p2", "w1:p2"]);
  client.close();
});

it("refuses typing after the page asks to interact until the gateway socket that may type has painted", async () => {
  const page = pc(["/ws/terminal?ticket=t1", "/ws/terminal?ticket=t2"]);
  const client = new HerdrSocket("wss://pc.test/ws?machine_id=local");
  client.setMode("observe");
  client.connect();
  const bridge = page.bridge();
  bridge.open();
  bridge.receive({ type: "features", features: OFFER, connection: "c1" });
  bridge.receive({ type: "role-ack", mode: "observe" });
  bridge.receive(snapshot());
  let opened = page.gateway();
  client.attach("w1:p1", 80, 24);
  const watching = await opened;
  watching.open();
  watching.receive({ type: "paint-end" });
  client.setMode("interact");
  // the open socket's ticket still only watches: what it took would be dropped
  expect(client.canInput("w1:p1")).toBe(false);
  expect(client.sendInput("w1:p1", "ls\r")).toBe(false);
  opened = page.gateway();
  bridge.receive({ type: "role-ack", mode: "interact" });
  const typing = await opened;
  expect(page.tickets).toEqual([{ pane_id: "w1:p1", observe: true }, { pane_id: "w1:p1", observe: false }]);
  typing.open();
  expect(client.sendInput("w1:p1", "ls\r")).toBe(false);
  typing.receive({ type: "paint-end" });
  expect(client.sendInput("w1:p1", "ls\r")).toBe(true);
  expect(watching.sent.filter((frame) => frame instanceof Uint8Array)).toEqual([]);
  expect(typing.sent).toEqual([new TextEncoder().encode("ls\r")]);
  client.close();
});

it("holds for review the typing a direct socket took just before it was lost, never what output followed, and resends nothing", async () => {
  const page = pc(["/ws/terminal?ticket=t1", "/ws/terminal?ticket=t2"]);
  const client = new HerdrSocket("wss://pc.test/ws?machine_id=local");
  client.connect();
  const bridge = page.bridge();
  bridge.open();
  bridge.receive({ type: "features", features: OFFER, connection: "c1" });
  bridge.receive(snapshot());
  let opened = page.gateway();
  client.attach("w1:p1", 80, 24);
  const first = await opened;
  first.open();
  first.receive({ type: "paint-end" });
  expect(client.sendInput("w1:p1", "ls\r")).toBe(true);
  // the terminal's answer came after it: it arrived
  first.receiveBytes(new TextEncoder().encode("ls\r\n"));
  expect(client.sendInput("w1:p1", "rm -rf build")).toBe(true);
  // a terminal's own reply is nobody's typing
  expect(client.sendInput("w1:p1", "\x1b[1;1R", false, true)).toBe(true);
  opened = page.gateway();
  first.closeEvent(1006);
  const second = await opened;
  expect(client.takeUnconfirmedInput("w1:p1")).toEqual(["rm -rf build"]);
  expect(client.takeUnconfirmedInput("w1:p1")).toEqual([]);
  second.open();
  second.receive({ type: "paint-end" });
  expect(second.sent).toEqual([]);
  // the page's connection ending takes the direct socket with it, and what it took unconfirmed too
  expect(client.sendInput("w1:p1", "make\r")).toBe(true);
  bridge.closeEvent(1006);
  expect(client.takeUnconfirmedInput("w1:p1")).toEqual(["make\r"]);
  client.close();
});

it("never asks this PC's gateway for a pane of another PC, nor for an attach that keeps the size", () => {
  const page = pc(["/ws/terminal?ticket=t1"]);
  for (const [url, keepSize] of [["wss://pc.test/ws?machine_id=pc-2", false], ["wss://pc.test/ws?machine_id=local", true]] as const) {
    const client = new HerdrSocket(url);
    client.connect();
    const bridge = page.bridge();
    bridge.open();
    bridge.receive({ type: "features", features: OFFER, connection: "c1" });
    client.attach("w1:p1", 80, 24, keepSize);
    expect(bridge.frames("attach")).toHaveLength(1);
    client.close();
  }
  expect(page.tickets).toEqual([]);
});

it("brings a direct pane back to /ws while its composer, input line or secret field leases the attachment, until it is attached again", async () => {
  const page = pc(["/ws/terminal?ticket=t1", "/ws/terminal?ticket=t2"]);
  const client = new HerdrSocket("wss://pc.test/ws?machine_id=local");
  client.connect();
  const bridge = page.bridge();
  bridge.open();
  bridge.receive({ type: "features", features: OFFER, connection: "c1" });
  let opened = page.gateway();
  client.attach("w1:p1", 80, 24);
  const gateway = await opened;
  gateway.open();
  expect(bridge.frames("attach")).toEqual([]);
  // a queued message, an Insert or a secret needs the bridge's attachment: the pane takes it back
  client.keepOnBridge("w1:p1");
  // CLOSED
  expect(gateway.readyState).toBe(3);
  expect(bridge.frames("attach")).toEqual([expect.objectContaining({ pane_id: "w1:p1", cols: 80, rows: 24 })]);
  // and keeps it when the bridge offers its gateway again
  bridge.receive({ type: "features", features: OFFER.filter((feature) => feature !== "direct-terminal"), connection: "c1" });
  bridge.receive({ type: "features", features: OFFER, connection: "c1" });
  expect(page.tickets).toHaveLength(1);
  // a new attach of the pane streams from the gateway again
  opened = page.gateway();
  client.attach("w1:p1", 80, 24);
  await opened;
  expect(page.tickets).toHaveLength(2);
  client.close();
});

function snapshot(): ServerMessage {
  return { type: "snapshot", snapshot: { workspaces: [], panes: [], agents: [], layouts: [] }, features: OFFER } as unknown as ServerMessage;
}
