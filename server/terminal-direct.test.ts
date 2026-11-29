import { expect, it, spyOn } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIRECT_TERMINAL_PATH } from "../shared/direct-terminal.ts";
import type { SessionSnapshot } from "../shared/protocol.ts";
import { handleRequest } from "./dispatch.ts";
import * as herdr from "./herdr/client.ts";
import { coreSocketPath } from "./herdr-core/runtime.ts";
import { createServer } from "./index.ts";
import { HERDR_CORE, serveRuntime } from "./runtime/capabilities.ts";
import { DeviceStore } from "./devices.ts";
import { gatewayKey, launcherPeer, mintTicket, revokeWhenEnded } from "./terminal-direct.ts";

const KEY = "ab".repeat(32);

/** the gateway's check (crates/ovis-launcher): the ticket's claims when the key signed it, else null */
function verified(ticket: string, key = KEY): Record<string, unknown> | null {
  const [body, mac, ...rest] = ticket.split(".");
  if (body === undefined || mac === undefined || rest.length > 0) return null;
  if (createHmac("sha256", Buffer.from(key, "hex")).update(body).digest("base64url") !== mac) return null;
  return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Record<string, unknown>;
}

it("takes the gateway's key only as 64 hex, behind the launcher, off Windows", () => {
  expect(gatewayKey(KEY, true, "linux")?.toString("hex")).toBe(KEY);
  expect(gatewayKey(KEY, true, "darwin")).not.toBeNull();
  for (const [key, behind, platform] of [[KEY, false, "linux"], [KEY, true, "win32"], [undefined, true, "linux"], ["ab".repeat(31), true, "linux"], ["zz".repeat(32), true, "linux"]] as const) {
    expect(gatewayKey(key, behind, platform)).toBeNull();
  }
});

it("reads the peer the launcher names, and none from a header that names no address", () => {
  const peer = (value?: string) => launcherPeer(new Headers(value === undefined ? {} : { "x-ovis-peer": value }));
  expect(peer("192.0.2.7:51000")).toEqual({ address: "192.0.2.7", port: 51000 });
  expect(peer("[::1]:40000")).toEqual({ address: "::1", port: 40000 });
  for (const value of [undefined, "", "192.0.2.7", "localhost:80", "[127.0.0.1]:80", "::1:80", "192.0.2.7:70000", "192.0.2.7:80, 127.0.0.1:80"]) expect(peer(value)).toBeNull();
});

it("mints a ticket the gateway's key verifies, good for 30 seconds, each with a nonce of its own", () => {
  const key = gatewayKey(KEY, true, "linux")!;
  const grant = { terminal: "t7", socket: "/run/core.sock", observe: true };
  const claims = verified(mintTicket(key, grant, 1_000));
  expect(claims).toEqual({ v: 1, ...grant, exp: 31_000, nonce: expect.stringMatching(/^[0-9a-f]{32}$/) });
  expect(verified(mintTicket(key, grant, 1_000), "cd".repeat(32))).toBeNull();
  expect(verified(mintTicket(key, grant, 1_000))!["nonce"]).not.toBe(claims!["nonce"]);
});

it("closes the direct sockets when what let a ticket's asker in ends, with no /ws of its own: a demotion, a revoke, the gate", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ovis-direct-authority-"));
  try {
    const store = new DeviceStore(join(stateDir, "paired"));
    store.closeGate();
    const phone = store.pair(store.startPairing().code, "Phone", "drive");
    if (!phone) throw new Error("Fixture pairing failed");
    const told: string[] = [];
    const device = { name: `device:${phone.device.id}`, until: (ended: () => void) => store.onRevoke(phone.device.id, ended) };
    revokeWhenEnded(device, () => told.push("demoted"));
    // its next ticket while it is watched adds no second watch
    revokeWhenEnded(device, () => told.push("watched twice"));
    store.update(phone.device.id, { role: "watch" });
    // and one after it ended watches it again
    revokeWhenEnded(device, () => told.push("revoked"));
    store.revoke(phone.device.id);
    const open = new DeviceStore(join(stateDir, "open"));
    revokeWhenEnded({ name: "open", until: (ended) => open.endWithGate(ended) }, () => told.push("gate closed"));
    open.closeGate();
    await Promise.resolve();
    expect(told).toEqual(["demoted", "revoked", "gate closed"]);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

it("behind the launcher: serves its socket, knows a peer only from its header, and tickets herdr-core panes only", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ovis-direct-terminal-"));
  const unix = join(stateDir, "server.sock");
  const saved = { unix: process.env["OVIS_LISTEN_UNIX"], key: process.env["OVIS_TERMINAL_GATEWAY_KEY"] };
  process.env["OVIS_LISTEN_UNIX"] = unix;
  process.env["OVIS_TERMINAL_GATEWAY_KEY"] = KEY;
  const app = createServer({ port: 4567, hostname: "127.0.0.1", stateDir, token: "", tailscaleOwner: null, machines: false, sidecar: false });
  const snapshot = spyOn(herdr, "sessionSnapshot").mockResolvedValue({ panes: [{ pane_id: "w:p1", terminal_id: "t7" }], layouts: [] } as unknown as SessionSnapshot);
  try {
    // nothing the server starts holds the key; PORT stays the public address the launcher holds
    expect(process.env["OVIS_TERMINAL_GATEWAY_KEY"]).toBeUndefined();
    expect(app.port).toBe(4567);
    const store = app.context.services.devices;
    const watcher = store.pair(store.startPairing().code, "Watcher", "watch");
    if (!watcher) throw new Error("Fixture pairing failed");
    const ask = (peer: string | null, path: string, init: { body?: object; cookie?: string } = {}) => fetch(`http://localhost${path}`, {
      unix, method: init.body ? "POST" : "GET", ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      headers: { origin: "http://localhost", "content-type": "application/json", ...(peer === null ? {} : { "x-ovis-peer": peer }), ...(init.cookie ? { cookie: init.cookie } : {}) },
    });
    // the watcher's first request confirms its pairing, which closes the open LAN
    expect((await ask("192.0.2.7:50000", "/api/preferences", { cookie: `ovis_device=${watcher.token}` })).status).toBe(200);
    // this PC itself gets in; a LAN peer without its device does not. A request whose peer nobody named, or that names
    // no address, is refused before any auth: as an unknown address its wrong tokens would count against no budget
    expect([(await ask("127.0.0.1:50000", "/api/preferences")).status, (await ask("192.0.2.7:50000", "/api/preferences")).status, (await ask(null, "/api/preferences")).status]).toEqual([200, 401, 400]);
    expect((await fetch("http://localhost/api/preferences", { unix, headers: { authorization: `Bearer ${"0".repeat(64)}`, "x-ovis-peer": "localhost:80" } })).status).toBe(400);
    const ticketOf = async (response: Response) => verified(new URL(((await response.json()) as { url: string }).url, "http://localhost").searchParams.get("ticket")!);
    // herdr's own runtime: its panes stream over /ws
    const tuiPane = await ask("127.0.0.1:50000", DIRECT_TERMINAL_PATH, { body: { pane_id: "w:p1" } });
    expect([tuiPane.status, await tuiPane.json()]).toEqual([409, { error: { code: "direct_unavailable", message: expect.any(String) } }]);
    serveRuntime(HERDR_CORE);
    expect(await ticketOf(await ask("127.0.0.1:50000", DIRECT_TERMINAL_PATH, { body: { pane_id: "w:p1" } }))).toMatchObject({ terminal: "t7", socket: coreSocketPath(), observe: false });
    expect(await ticketOf(await ask("127.0.0.1:50000", DIRECT_TERMINAL_PATH, { body: { pane_id: "w:p1", observe: true } }))).toMatchObject({ observe: true });
    // a watching device's terminal observes whatever it asks
    expect(await ticketOf(await ask("192.0.2.7:50000", DIRECT_TERMINAL_PATH, { body: { pane_id: "w:p1" }, cookie: `ovis_device=${watcher.token}` }))).toMatchObject({ terminal: "t7", observe: true });
    // the same ask on a listener the launcher is not in front of reaches no gateway
    const tcp = await handleRequest(new Request(`http://127.0.0.1:4567${DIRECT_TERMINAL_PATH}`, {
      method: "POST", headers: { host: "127.0.0.1:4567", origin: "http://127.0.0.1:4567", "content-type": "application/json" }, body: JSON.stringify({ pane_id: "w:p1" }),
    }), { ...app.context, requestIP: () => ({ address: "127.0.0.1" }), timeout: () => {}, upgrade: () => false });
    expect(tcp?.status).toBe(409);
  } finally {
    serveRuntime(null);
    snapshot.mockRestore();
    await app.stop();
    for (const [name, value] of [["OVIS_LISTEN_UNIX", saved.unix], ["OVIS_TERMINAL_GATEWAY_KEY", saved.key]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(stateDir, { recursive: true, force: true });
  }
});
