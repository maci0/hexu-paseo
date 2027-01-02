import { expect, it, vi } from "vitest";
import { exportPublicKey, generateKeyPair } from "./crypto.js";
import { createClientChannel, type Transport } from "./encrypted-channel.js";
import { openClientSecureChannel } from "./secure-channel.js";

/** A socket whose peer never acknowledges the close handshake. */
class UnresponsiveTransport implements Transport {
  onmessage: Transport["onmessage"] = null;
  onclose: Transport["onclose"] = null;
  onerror: Transport["onerror"] = null;
  sends = 0;
  closing = false;

  send(): void {
    this.sends += 1;
    if (this.closing) throw new Error("WebSocket not open (readyState=2)");
  }

  close(): void {
    this.closing = true;
  }
}

it.each(["client close", "handshake rejection"] as const)(
  "stops handshake retries after %s without a socket acknowledgment",
  async (trigger) => {
    vi.useFakeTimers();
    const transport = new UnresponsiveTransport();
    const errors: Error[] = [];
    let closed = 0;
    try {
      const channel = await openClientSecureChannel(transport, {
        daemonPublicKeyB64: exportPublicKey(generateKeyPair().publicKey),
        minimumMode: "protected",
        events: { onerror: (error) => errors.push(error) },
      });
      channel.onClose(() => closed++);

      // The handshake still retries while the connection is wanted (first retry <= 1 s, second <= 3 s).
      await vi.advanceTimersByTimeAsync(3_100);
      const sendsBeforeStop = transport.sends;
      expect(sendsBeforeStop).toBeGreaterThanOrEqual(3);
      if (trigger === "client close") {
        channel.close();
      } else {
        transport.onmessage?.({ data: JSON.stringify({ type: "e2ee_ready" }), isBinary: false });
      }
      await vi.advanceTimersByTimeAsync(15_000);

      expect(transport.sends).toBe(sendsBeforeStop);
      expect(errors).toHaveLength(trigger === "client close" ? 0 : 1);
      expect(closed).toBe(1);
      // A late socket acknowledgment does not close the channel a second time.
      transport.onclose?.(1000, "Normal closure");
      expect(closed).toBe(1);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  },
);

it.each(["secure-channel", "encrypted-channel"] as const)(
  "backs off stalled %s handshake retries exponentially (1->2->4->8 s) with jitter",
  async (variant) => {
    vi.useFakeTimers();
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(1);
    const transport = new UnresponsiveTransport();
    try {
      const daemonPublicKeyB64 = exportPublicKey(generateKeyPair().publicKey);
      const channel =
        variant === "secure-channel"
          ? await openClientSecureChannel(transport, {
              daemonPublicKeyB64,
              minimumMode: "protected",
            })
          : await createClientChannel(transport, daemonPublicKeyB64);

      expect(transport.sends).toBe(1);

      // First retry fires within 1 s for fast recovery on initial packet loss.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(transport.sends).toBe(2);

      // Within a 12 s handshake budget: 1 initial + retries at 1 s, 3 s, 7 s = 4 sends (vs 13 at 1 Hz).
      await vi.advanceTimersByTimeAsync(11_000);
      expect(transport.sends).toBe(4);

      // Over a 60 s stalled socket: <= 11 sends instead of 61 at fixed 1 Hz (-82%+ overall, -87.5% steady).
      await vi.advanceTimersByTimeAsync(48_000);
      expect(transport.sends).toBeLessThanOrEqual(11);

      // Closing stops all further retries (0 Hz).
      const sendsAtClose = transport.sends;
      channel.close();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(transport.sends).toBe(sendsAtClose);
    } finally {
      randomSpy.mockRestore();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  },
);
