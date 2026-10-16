import { describe, expect, it } from "vitest";
import { UnsafeMongoError, checkMongo } from "../../../src/server/data/connectors/mongo-guard.js";
import { PiiMasker } from "../../../src/server/data/pii-masker.js";
import { RunConnections } from "../../../src/server/data/run-connections.js";
import { FixedClock } from "../../support/fakes.js";

describe("PiiMasker", () => {
  const masker = new PiiMasker(["address", "user.phone"]);

  it("masks built-in detections inside any string", () => {
    expect(masker.mask("contact buyer@example.com or +91 98765 43210")).toBe("contact [pii] or [pii]");
    expect(masker.mask("card 4111 1111 1111 1111 on file")).toBe("card [pii] on file");
    expect(masker.mask("token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl")).toBe("token [pii]");
    expect(masker.mask("key sk_live_abcdefghij1234567890")).toBe("key [pii]");
  });

  it("leaves ordinary values alone (ids, timestamps, non-card digit runs)", () => {
    expect(masker.mask({ id: 1234567890123, at: "2026-10-16T10:00:00Z", order: "ORD-12345" })).toEqual({
      id: 1234567890123,
      at: "2026-10-16T10:00:00Z",
      order: "ORD-12345",
    });
    expect(masker.mask("ref 1234567890123456")).toBe("ref 1234567890123456"); // fails Luhn
    expect(masker.mask("released 2026-10-16 at 10:30, build 4.12.3")).toBe(
      "released 2026-10-16 at 10:30, build 4.12.3",
    );
    expect(masker.mask("call (020) 2612-3456")).toBe("call [pii]");
  });

  it("leaves log timestamps and IP addresses alone", () => {
    const line = "2026-10-16 12:00:01.123 ERROR upstream 192.168.10.155:5432 timed out (16.10.2026 12:00)";
    expect(masker.mask(line)).toBe(line);
    expect(masker.mask("2026/10/16 09:15:42 call +91 98765 43210")).toBe("2026/10/16 09:15:42 call [pii]");
  });

  it("masks listed fields and dotted paths whole, in nested objects and arrays", () => {
    expect(
      masker.mask([{ user: { phone: "x", name: "Ann" }, address: { city: "Pune" }, note: null }]),
    ).toEqual([{ user: { phone: "[pii]", name: "Ann" }, address: "[pii]", note: null }]);
  });
});

describe("RunConnections", () => {
  it("opens once per source per run, closes on release, and retries after a failed connect", async () => {
    const connections = new RunConnections(new FixedClock());
    let opened = 0;
    let closed = 0;
    const open = () => {
      opened += 1;
      return Promise.resolve({ handle: `conn-${opened}`, close: () => Promise.resolve(void (closed += 1)) });
    };
    expect(await connections.use("run-1", "db", open)).toBe("conn-1");
    expect(await connections.use("run-1", "db", open)).toBe("conn-1");
    expect(await connections.use("run-2", "db", open)).toBe("conn-2");
    await connections.releaseRun("run-1");
    expect(closed).toBe(1);
    expect(await connections.use("run-1", "db", open)).toBe("conn-3");

    await expect(connections.use("run-3", "db", () => Promise.reject(new Error("down")))).rejects.toThrow(
      "down",
    );
    expect(await connections.use("run-3", "db", open)).toBe("conn-4");
    await connections.closeAll();
    expect(closed).toBe(4);
  });
});

describe("checkMongo", () => {
  it("refuses write stages and JavaScript anywhere, allows normal reads", () => {
    expect(() => {
      checkMongo([
        { $match: { plan: "pro" } },
        { $group: { _id: "$plan" } },
        { $lookup: { from: "orders", as: "o" } },
      ]);
    }).not.toThrow();
    expect(() => {
      checkMongo({ $or: [{ a: 1 }, { $where: "1" }] });
    }).toThrow(UnsafeMongoError);
    expect(() => {
      checkMongo([{ $facet: { x: [{ $out: "t" }] } }], "pipeline");
    }).toThrow(/pipeline\[0\]\.\$facet\.x\[0\]: \$out/);
  });
});
