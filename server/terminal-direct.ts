/**
 * This server's half of the direct terminal (docs/direct-terminal.md): behind the Rust launcher it listens on a unix
 * socket, reads each request's peer from the launcher's `x-ovis-peer`, and mints the tickets the launcher's gateway
 * takes for `/ws/terminal`. The gateway streams the terminal from the core itself; nothing of it passes through here.
 */
import { createHmac, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { terminalInfoFor } from "./core/terminal-process.ts";
import { coreSocketPath } from "./herdr-core/runtime.ts";
import { badRequest, conflictResponse, errorResponse, jsonResponse, readJsonObject } from "./http.ts";
import { LAUNCHED_BY_RUST } from "./launcher-channel.ts";
import { capabilities } from "./runtime/capabilities.ts";

/** How long a ticket stays good: the browser opens the socket right after it asks. */
export const TICKET_LIFETIME_MS = 30_000;
const GATEWAY_KEY = /^[0-9a-f]{64}$/i;

/** The key the launcher shares with this server for its gateway's tickets: 32 bytes. */
export type GatewayKey = Buffer & { readonly __gatewayKey: unique symbol };

/**
 * The gateway's key when this server stands behind the launcher: it listens on the launcher's unix socket
 * (OVIS_LISTEN_UNIX) and was handed a 64-hex OVIS_TERMINAL_GATEWAY_KEY. Never on Windows, where the launcher does not
 * stand in front. Anything else is no direct terminal: every pane then streams through /ws as before.
 */
export function gatewayKey(key: string | undefined, behindLauncher: boolean, platform: NodeJS.Platform): GatewayKey | null {
  if (platform === "win32" || !behindLauncher || key === undefined || !GATEWAY_KEY.test(key)) return null;
  return Buffer.from(key, "hex") as GatewayKey;
}

/**
 * The peer the launcher names in `x-ovis-peer` ("ip:port", "[v6]:port"), which it writes over whatever a client sent.
 * Null for a request without one or with one that names no address: such a request is from nobody known, never from
 * this PC itself.
 */
export function launcherPeer(headers: Headers): { address: string; port: number } | null {
  const match = /^(?:\[([^\]]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(headers.get("x-ovis-peer") ?? "");
  if (match === null) return null;
  const address = match[1] ?? match[2]!;
  const port = Number(match[3]);
  if (port > 65_535 || isIP(address) !== (match[1] === undefined ? 4 : 6)) return null;
  return { address, port };
}

/** What a ticket lets its socket do: stream `terminal` from the core on `socket`, typing and resizing unless `observe`. */
export interface TicketGrant { terminal: string; socket: string; observe: boolean }

/** What let a ticket's asker in, by `name` (a device, the open LAN), and `until`, which calls back once that ends. */
export interface Authority { name: string; until: (ended: () => void) => unknown }

/** `base64url(json) + "." + base64url(HMAC-SHA256(key, base64url(json)))`, good for TICKET_LIFETIME_MS from `now`, used once. */
export function mintTicket(key: GatewayKey, grant: TicketGrant, now: number): string {
  const json = JSON.stringify({ v: 1, terminal: grant.terminal, socket: grant.socket, observe: grant.observe, exp: now + TICKET_LIFETIME_MS, nonce: randomBytes(16).toString("hex") });
  const body = Buffer.from(json).toString("base64url");
  return `${body}.${createHmac("sha256", key).update(body).digest("base64url")}`;
}

/**
 * POST DIRECT_TERMINAL_PATH `{pane_id, observe?}`: the gateway's URL for the pane's terminal, which observes when asked to
 * or when the device only watches. 409 `direct_unavailable` for a request that did not come through the launcher (the
 * relay's among them) and for a pane the gateway cannot stream (one not on herdr-core): the client attaches over /ws.
 */
export async function handleDirectTerminalRequest(request: Request, asker: { key: GatewayKey | null; viaLauncher: boolean; watchOnly: boolean; authority?: Authority }): Promise<Response> {
  if (request.method !== "POST") return badRequest("method_not_allowed", "Use POST.");
  const body = await readJsonObject(request);
  if (body instanceof Response) return body;
  if (typeof body.pane_id !== "string") return badRequest("missing_pane_id", "pane_id is required.");
  if (body.observe !== undefined && typeof body.observe !== "boolean") return badRequest("invalid_observe", "observe is true or false.");
  if (asker.key === null || !asker.viaLauncher || capabilities().attach !== "hc") return conflictResponse("direct_unavailable", "This terminal streams over the app's connection.");
  let terminal: string;
  try { terminal = (await terminalInfoFor(body.pane_id)).terminalId; } catch (error) { return errorResponse(error); }
  if (asker.authority) revokeWhenEnded(asker.authority);
  const ticket = mintTicket(asker.key, { terminal, socket: coreSocketPath(), observe: body.observe === true || asker.watchOnly }, Date.now());
  return jsonResponse({ url: `/ws/terminal?ticket=${ticket}` }, 200, { "cache-control": "no-store" });
}

let revokeTold = false;
const watchedAuthorities = new Set<string>();

/**
 * Closes every direct socket when `authority` ends (a device revoked or demoted, the gate closing on the open LAN),
 * whether or not a page of it still has a /ws connection: a socket outlives the page's connection that asked for its
 * ticket. Each is watched once, from its first ticket on, and again from its next ticket after it ended.
 */
export function revokeWhenEnded(authority: Authority, revoke: () => void = revokeDirectTerminals): void {
  if (watchedAuthorities.has(authority.name)) return;
  watchedAuthorities.add(authority.name);
  authority.until(() => {
    watchedAuthorities.delete(authority.name);
    revoke();
  });
}

/**
 * Has the launcher's gateway close every direct socket (4401): a device that lost its access cannot get the new ticket
 * the others ask for. The revocations of one turn (several connections of one device, Revoke all) are told once.
 */
export function revokeDirectTerminals(): void {
  if (!LAUNCHED_BY_RUST || revokeTold) return;
  revokeTold = true;
  queueMicrotask(() => {
    revokeTold = false;
    process.send?.({ type: "terminal-revoke" });
  });
}
