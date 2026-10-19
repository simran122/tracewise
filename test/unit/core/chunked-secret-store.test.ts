import { describe, expect, it } from "vitest";
import { ChunkedSecretStore } from "../../../src/server/core/chunked-secret-store.js";
import { MemorySecretStore, type SecretStore } from "../../../src/server/core/keychain.js";

/** A memory store that also records what is in it, so tests can see every chunk. */
class InspectableStore extends MemorySecretStore {
  readonly accounts = new Set<string>();

  override async set(account: string, value: string): Promise<void> {
    this.accounts.add(account);
    await super.set(account, value);
  }

  override async delete(account: string): Promise<void> {
    this.accounts.delete(account);
    await super.delete(account);
  }
}

const TOKENS = JSON.stringify({ access_token: "a".repeat(4723), refresh_token: "r".repeat(4040), scope: "x y" });

describe("ChunkedSecretStore", () => {
  it("round-trips a value over 4 KB through chunks that each stay small", async () => {
    const inner = new InspectableStore();
    const store = new ChunkedSecretStore(inner);
    await store.set("integrations/atlassian-mcp/tokens", TOKENS);

    expect(await store.get("integrations/atlassian-mcp/tokens")).toBe(TOKENS);
    expect(inner.accounts.size).toBeGreaterThan(3);
    for (const account of inner.accounts) expect((await inner.get(account))?.length ?? 0).toBeLessThanOrEqual(3000);
  });

  it("stores small values unchanged, so secrets saved before it read the same", async () => {
    const inner = new InspectableStore();
    await inner.set("legacy", "old-secret");
    const store = new ChunkedSecretStore(inner);
    expect(await store.get("legacy")).toBe("old-secret");
    await store.set("small", "s3cret");
    expect(await inner.get("small")).toBe("s3cret");
  });

  it("deletes every chunk", async () => {
    const inner = new InspectableStore();
    const store = new ChunkedSecretStore(inner);
    await store.set("big", TOKENS);
    await store.delete("big");
    expect(inner.accounts.size).toBe(0);
    expect(await store.get("big")).toBeNull();
  });

  it("replacing a big value leaves only the new generation's chunks", async () => {
    const inner = new InspectableStore();
    const store = new ChunkedSecretStore(inner);
    await store.set("big", TOKENS);
    const before = inner.accounts.size;
    await store.set("big", TOKENS.replace("x y", "x z"));
    expect(inner.accounts.size).toBe(before);
    await store.set("big", "now small");
    expect([...inner.accounts]).toEqual(["big"]);
    expect(await store.get("big")).toBe("now small");
  });

  it("never reads a half-written or damaged value as valid", async () => {
    const inner = new InspectableStore();
    const store = new ChunkedSecretStore(inner);
    await store.set("big", TOKENS);
    const chunk = [...inner.accounts].find((account) => account.includes("#chunk/"));
    await inner.set(chunk ?? "", "AAAA");
    expect(await store.get("big")).toBeNull();
    await inner.delete(chunk ?? "");
    expect(await store.get("big")).toBeNull();
  });

  it("a plain value shaped like a manifest is chunked, not misread", async () => {
    const store: SecretStore = new ChunkedSecretStore(new MemorySecretStore());
    const tricky = `tracewise-chunks:v1:1:${"0".repeat(64)}`;
    await store.set("x", tricky);
    expect(await store.get("x")).toBe(tricky);
  });
});
