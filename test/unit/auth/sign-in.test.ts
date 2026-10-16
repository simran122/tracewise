import { describe, expect, it } from "vitest";
import { ScryptPasswordHasher } from "../../../src/server/auth/password-hasher.js";
import { SignInThrottle } from "../../../src/server/auth/sign-in-throttle.js";
import { FixedClock } from "../../support/fakes.js";

describe("ScryptPasswordHasher", () => {
  const hasher = new ScryptPasswordHasher({ N: 1024, r: 8, p: 1 });

  it("verifies the right password only, with a salted, self-describing hash", async () => {
    const first = await hasher.hash("correct horse battery");
    const second = await hasher.hash("correct horse battery");
    expect(first).toMatch(/^scrypt\$1024\$8\$1\$[\w-]+\$[\w-]+$/);
    expect(first).not.toBe(second);
    expect(await hasher.verify("correct horse battery", first)).toBe(true);
    expect(await hasher.verify("correct horse batterY", first)).toBe(false);
    expect(await hasher.verify("anything", "not-a-hash")).toBe(false);
  });
});

describe("SignInThrottle", () => {
  it("locks after five failures for one minute, doubling, and resets on success", () => {
    const clock = new FixedClock();
    const throttle = new SignInThrottle(clock);
    for (let i = 0; i < 4; i++) throttle.recordFailure();
    expect(throttle.lockedFor()).toBe(0);
    throttle.recordFailure();
    expect(throttle.lockedFor()).toBe(60);
    clock.advance(60_000);
    expect(throttle.lockedFor()).toBe(0);
    throttle.recordFailure();
    expect(throttle.lockedFor()).toBe(120);
    throttle.recordSuccess();
    expect(throttle.lockedFor()).toBe(0);
  });
});
