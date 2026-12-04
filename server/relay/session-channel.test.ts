import { describe, expect, it } from "bun:test";
import type { SecureChannel } from "../../shared/relay-e2ee.ts";
import { decodeFrame, encodeFrame, FrameType, RELAY_PROTOCOL, toFrameArrayBuffer } from "../../shared/relay-mux.ts";
import type { RequestServices } from "../dispatch.ts";
import { RelaySession } from "./session.ts";

describe("RelaySession channel buffer boundary", () => {
  it("preserves queued frames when a pluggable channel detaches the ArrayBuffer passed to outboundWireByteLength", async () => {
    const sent: Uint8Array[] = [];
    const measured: number[] = [];
    let open = true;
    const channel: SecureChannel = {
      isOpen: () => open,
      securityMode: () => "protected",
      outboundWireByteLength: (data: string | ArrayBuffer) => {
        if (typeof data === "string") return Buffer.byteLength(data);
        const len = data.byteLength;
        measured.push(len);
        // Transfer/detach the buffer given to the sizing callback to verify RelaySession isolated it.
        structuredClone(data, { transfer: [data] });
        return len + 24;
      },
      send: async (data: string | ArrayBuffer) => {
        if (typeof data === "string") throw new Error("expected binary frame");
        expect(data.byteLength).toBeGreaterThan(0);
        sent.push(new Uint8Array(data));
      },
      close: () => { open = false; },
      onClose: () => () => {},
    } as unknown as SecureChannel;

    const services = {
      devices: { opensAll: () => false, accountPolicyActive: () => false, readdRequired: () => false },
      checkAccountFreshness: () => {},
      relay: { approvals: { windowOpen: () => false, releaseVouched: () => {} } },
    } as unknown as RequestServices;

    const session = new RelaySession({
      channel,
      services,
      port: 7319,
      serverId: "a".repeat(32),
      serverVersion: "0.5.14",
      minSupportedClient: "0.4.20",
      routingOverhead: 0,
      maxWireMessageBytes: 65536,
    });

    try {
      const hello = encodeFrame({
        type: FrameType.HELLO,
        flags: 0,
        stream_id: 0,
        payload: { protocol: "ovis-mux", versions: [RELAY_PROTOCOL], features: [], required_features: [] },
      });
      session.receive(toFrameArrayBuffer(hello));
      await session.mux.flush();

      expect(measured.length).toBeGreaterThan(1);
      expect(sent.length).toBeGreaterThanOrEqual(1);
      const welcome = sent.map((bytes) => decodeFrame(bytes)).find((frame) => frame.type === FrameType.WELCOME);
      expect(welcome?.type).toBe(FrameType.WELCOME);
    } finally {
      session.close();
    }
  });
});
