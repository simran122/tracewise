import { describe, expect, it } from "vitest";
import { Redactor, tokenScrubber } from "../../../src/server/data/redactor.js";

describe("Redactor", () => {
  it("removes exact secret values, longest first", () => {
    const redactor = new Redactor(["postgres://app:s3cretPass@db.internal:5432/shop", "s3cretPass", "abc"]);
    expect(redactor.redact("failed: postgres://app:s3cretPass@db.internal:5432/shop timed out")).toBe(
      "failed: [redacted] timed out",
    );
    expect(redactor.redact("password was s3cretPass")).toBe("password was [redacted]");
    // Values shorter than 6 characters are not matched literally (they'd mask ordinary words).
    expect(redactor.redact("abcdef")).toBe("abcdef");
  });

  it("removes credential shapes it doesn't know the value of", () => {
    const redactor = new Redactor([]);
    expect(redactor.redact("mongodb+srv://user:hunter22@cluster.net/db")).toBe(
      "mongodb+srv://[redacted]@cluster.net/db",
    );
    expect(redactor.redact("ssh as root:hunter22@10.0.0.5 failed")).toBe("ssh as [redacted]@10.0.0.5 failed");
    expect(redactor.redact("mail me at someone@example.com")).toBe("mail me at someone@example.com");
    expect(redactor.redact('password="p@ss w0rd" token: abc.def.ghi')).toBe(
      "password=[redacted] token: [redacted]",
    );
    expect(redactor.redact("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload")).toBe(
      "Authorization: Bearer [redacted]",
    );
    expect(
      redactor.redact("-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----"),
    ).toBe("[redacted]");
  });
});

describe("tokenScrubber", () => {
  it("scrubs every secret raw, URL-, form- and JSON-encoded", () => {
    const password = 'p@ss "w/rd"+1';
    const scrub = tokenScrubber("tok-123", password, "");
    const echoed = JSON.stringify({
      raw: `${password} tok-123`,
      url: encodeURIComponent(password),
      form: new URLSearchParams({ p: password }).toString(),
    });
    expect(scrub(echoed)).toBe(JSON.stringify({ raw: "[REDACTED] [REDACTED]", url: "[REDACTED]", form: "p=[REDACTED]" }));
  });
});
