import { describe, expect, it } from "vitest";
import { ApiError } from "../../shared/api/http.js";
import { passkeyErrorText, signInErrorText } from "./messages.js";

const named = (name: string, message = "x"): Error => Object.assign(new Error(message), { name });

describe("Touch ID messages", () => {
  it("says nothing when you cancel the prompt or let it time out", () => {
    expect(passkeyErrorText(named("NotAllowedError"))).toBeNull();
    expect(passkeyErrorText(named("AbortError"))).toBeNull();
  });

  it("explains real failures", () => {
    expect(passkeyErrorText(new Error("This passkey is registered already"))).toBe(
      "This passkey is registered already",
    );
    expect(signInErrorText(new ApiError(401, "UNAUTHENTICATED", "nope"))).toBe(
      "That didn't match. Check your username and password.",
    );
  });
});
