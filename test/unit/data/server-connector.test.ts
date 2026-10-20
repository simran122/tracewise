import { describe, expect, it, vi } from "vitest";

// A fake ssh2 whose connection is lost and then emits 'error' a second time on socket teardown — the case that
// used to crash the whole process (Node throws on an unhandled 'error' once the connect promise's once() is spent).
vi.mock("ssh2", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeClient extends EventEmitter {
    connect(): this {
      setImmediate(() => {
        this.emit("error", new Error("Connection lost before handshake"));
        // Second emit on a later tick, after the connect promise already rejected and its once() is gone.
        setImmediate(() => {
          this.emit("error", new Error("read ECONNRESET"));
        });
      });
      return this;
    }
    end(): void {
      /* no-op */
    }
  }
  return { Client: FakeClient, default: { Client: FakeClient } };
});

const { serverConnector } = await import("../../../src/server/data/connectors/server.js");

const source = {
  id: "box",
  name: "Box",
  environment: "staging",
  hostKey: null,
  networkHint: null,
  ready: true,
  credentials: {},
  config: {
    kind: "server",
    settings: { host: "10.0.0.9", port: 22, username: "x", sshKeyId: null, maskPii: false, piiFields: [] },
  },
} as unknown as Parameters<typeof serverConnector.open>[0];

describe("serverConnector (unreachable host)", () => {
  it("rejects, and a second teardown error doesn't crash the process", async () => {
    await expect(serverConnector.open(source, {}, { environment: "staging" })).rejects.toThrow(
      /Connection lost/,
    );
    // Let the second ('error') emit fire. With the permanent listener it's swallowed; without it, this tick would
    // raise an uncaughtException and fail the test.
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
});
